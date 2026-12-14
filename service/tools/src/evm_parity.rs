//! `evm-parity`: venues quoted at one final block both ways, in process
//! (`mpamm-evm`: a state mirror read at that block's hash, every call run on
//! `monad-evm2`) and on the node, compared call by call (return and revert
//! bytes, errors as worded) and row by row. The check a venue passes before
//! it goes into `evm_venues`. Every read is pinned to the block's hash, so
//! any node that holds the block serves, but warming reads one key at a time:
//! a public endpoint's rate limit makes that slow.
//!
//! Without the ring nothing moves the mirror past the block, so it is seeded
//! again at the same block once the first quote has grown its watch set (as
//! the next final block would live), until every call is answered in process.
//! Each venue is discovered fresh for each quote, so a cooldown one quote
//! sets can't change the other's calls.

use std::{
    collections::HashMap,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

use alloy_primitives::{Address, B256, U256};
use arc_swap::ArcSwap;
use async_trait::async_trait;
use mpamm_chain::{parse_b32, parse_quantity, parse_quantity_u128, Rpc, RpcExecutor};
use mpamm_core::{BlockRef, CallExecutor, CallOutcome, CallSpec, ChainCx, QuoteCx, Venue, VenueError};
use mpamm_evm::{Evm, EvmConfig, Fetch, Fetched, RpcFetch, StateMirror};
use mpamm_registry::Registry;
use mpamm_ring::{hex, tracker::BlockEnd, Block, BlockStart, Output, WatchSet};
use parking_lot::Mutex;
use serde_json::{json, Value};

pub struct Args<'a> {
    pub venues: &'a [String],
    /// 0: the node's newest final block.
    pub block: u64,
    pub prices: &'a Path,
    pub rpc: &'a str,
}

/// The block as the ring would describe it.
struct Header {
    number: u64,
    hash: [u8; 32],
    parent_hash: [u8; 32],
    timestamp: u64,
    beneficiary: [u8; 20],
    prev_randao: [u8; 32],
    base_fee: u128,
    gas_limit: u64,
}

impl Header {
    fn at(&self) -> BlockRef {
        BlockRef { number: self.number, id: self.hash, hash: self.hash }
    }

    /// The block final, copied with watch generation `watch_gen`: it seeds
    /// the mirror's base at its hash.
    fn finalized(&self, watch_gen: u64) -> Output {
        let start = BlockStart {
            id: self.hash,
            number: self.number,
            round: 0,
            epoch: 0,
            proposal_ns: 0,
            author: [0; 33],
            parent_hash: self.parent_hash,
            timestamp: self.timestamp,
            base_fee: self.base_fee,
            gas_limit: self.gas_limit,
            txn_count: 0,
            beneficiary: self.beneficiary,
            prev_randao: self.prev_randao,
            watch_gen,
        };
        Output::Final(Box::new(Block {
            start,
            start_ns: 0,
            end: Some(BlockEnd { hash: self.hash, gas_used: 0, end_ns: 0 }),
            qc_ns: None,
            finalized_ns: None,
            rejected: false,
            incomplete: false,
            txns: Vec::new(),
            logs: Vec::new(),
            log_index: Vec::new(),
            log_count: 0,
            diff: Arc::default(),
        }))
    }
}

async fn header(rpc: &Rpc, block: u64) -> Result<Header, String> {
    let tag = if block == 0 { json!("finalized") } else { json!(format!("0x{block:x}")) };
    let b = rpc.call("eth_getBlockByNumber", json!([tag, false])).await.map_err(|e| e.to_string())?;
    let field = |k: &str| b.get(k).ok_or_else(|| format!("block {block}: no {k}"));
    let addr = |v: &Value| -> Option<[u8; 20]> { mpamm_registry::parse_address(v.as_str()?) };
    Ok(Header {
        number: parse_quantity(field("number")?).ok_or("number")?,
        hash: parse_b32(field("hash")?).ok_or("hash")?,
        parent_hash: parse_b32(field("parentHash")?).ok_or("parentHash")?,
        timestamp: parse_quantity(field("timestamp")?).ok_or("timestamp")?,
        beneficiary: addr(field("miner")?).ok_or("miner")?,
        prev_randao: parse_b32(field("mixHash")?).ok_or("mixHash")?,
        base_fee: parse_quantity_u128(field("baseFeePerGas")?).ok_or("baseFeePerGas")?,
        gas_limit: parse_quantity(field("gasLimit")?).ok_or("gasLimit")?,
    })
}

/// The mirror's reads of the node, each asked once: every read here is at
/// one block, which the mirror reads again each time it is seeded, and a
/// warming call's reads (one key at a time) aren't kept.
struct Memo {
    inner: RpcFetch,
    accounts: Mutex<HashMap<(Address, B256), Fetched>>,
    slots: Mutex<HashMap<(Address, U256, B256), U256>>,
}

impl Fetch for Memo {
    fn accounts(&self, addrs: &[Address], at: B256) -> Result<Vec<Fetched>, String> {
        let missing: Vec<Address> = {
            let known = self.accounts.lock();
            addrs.iter().filter(|a| !known.contains_key(&(**a, at))).copied().collect()
        };
        if !missing.is_empty() {
            let got = self.inner.accounts(&missing, at)?;
            self.accounts.lock().extend(missing.into_iter().map(|a| (a, at)).zip(got));
        }
        let known = self.accounts.lock();
        Ok(addrs.iter().map(|a| known[&(*a, at)].clone()).collect())
    }

    fn storage(&self, slots: &[(Address, U256)], at: B256) -> Result<Vec<U256>, String> {
        let missing: Vec<(Address, U256)> = {
            let known = self.slots.lock();
            slots.iter().filter(|(a, k)| !known.contains_key(&(*a, *k, at))).copied().collect()
        };
        if !missing.is_empty() {
            let got = self.inner.storage(&missing, at)?;
            self.slots.lock().extend(missing.into_iter().map(|(a, k)| (a, k, at)).zip(got));
        }
        let known = self.slots.lock();
        Ok(slots.iter().map(|(a, k)| known[&(*a, *k, at)]).collect())
    }
}

/// A storage read and its answer.
type SlotRead = (([u8; 20], [u8; 32]), Result<[u8; 32], String>);

/// An executor that keeps every call and storage read it answered.
struct Recording {
    inner: Arc<dyn CallExecutor>,
    calls: Mutex<Vec<(CallSpec, CallOutcome)>>,
    slots: Mutex<Vec<SlotRead>>,
}

impl Recording {
    fn new(inner: Arc<dyn CallExecutor>) -> Self {
        Self { inner, calls: Mutex::default(), slots: Mutex::default() }
    }
}

#[async_trait]
impl CallExecutor for Recording {
    async fn call_batch(&self, calls: &[CallSpec], block: BlockRef) -> Result<Vec<CallOutcome>, VenueError> {
        let out = self.inner.call_batch(calls, block).await?;
        self.calls.lock().extend(calls.iter().cloned().zip(out.iter().cloned()));
        Ok(out)
    }

    async fn storage_batch(
        &self,
        reads: &[([u8; 20], [u8; 32])],
        block: BlockRef,
    ) -> Result<Vec<Result<[u8; 32], String>>, VenueError> {
        let out = self.inner.storage_batch(reads, block).await?;
        self.slots.lock().extend(reads.iter().copied().zip(out.iter().cloned()));
        Ok(out)
    }

    fn label(&self) -> &str {
        self.inner.label()
    }
}

fn describe(o: &CallOutcome) -> String {
    match o {
        CallOutcome::Return(d) => format!("return {} bytes {}", d.len(), hex(&d[..d.len().min(40)])),
        CallOutcome::Revert(d) => format!("revert {} bytes {}", d.len(), hex(&d[..d.len().min(40)])),
        CallOutcome::Error(e) => format!("error {e}"),
    }
}

async fn discovered(id: &str, rpc: &Rpc, registry: &'static Registry) -> Result<Arc<dyn Venue>, String> {
    let v = mpamm_venues::all().into_iter().find(|v| v.id() == id).ok_or(format!("no venue {id}"))?;
    v.discover(&ChainCx { rpc, registry }).await.map_err(|e| format!("discover {id}: {e}"))?;
    Ok(v)
}

/// One venue's rows, sorted, as JSON; without `ts`, the clock when the
/// venue made them.
async fn rows(v: &dyn Venue, cx: &QuoteCx<'_>, sizes: &[f64]) -> Value {
    match v.quote(cx, sizes).await {
        Ok(mut rows) => {
            rows.sort_by(|a, b| {
                (a.market.as_str(), a.size_usd.to_bits()).cmp(&(b.market.as_str(), b.size_usd.to_bits()))
            });
            for r in &mut rows {
                r.ts = 0.0;
            }
            serde_json::to_value(rows).unwrap()
        }
        Err(e) => json!({ "error": e.to_string() }),
    }
}

/// Venue by venue, in order: a report each; fails if anything differed.
pub async fn run(a: Args<'_>) -> Result<(), String> {
    let registry = Registry::get();
    let rpc = Rpc::new("node", a.rpc, Duration::from_secs(30));
    let pricer = crate::depth::frozen_frame(registry, a.prices)?;
    let h = header(&rpc, a.block).await?;
    eprintln!("block {} ({}), timestamp {}", h.number, hex(&h.hash), h.timestamp);
    let watch = Arc::new(ArcSwap::from_pointee(WatchSet::default()));
    let fetch = Memo {
        inner: RpcFetch::new(Rpc::new("node", a.rpc, Duration::from_secs(30)), tokio::runtime::Handle::current()),
        accounts: Mutex::default(),
        slots: Mutex::default(),
    };
    let mirror = StateMirror::new(watch.clone(), Arc::new(fetch), registry.tokens.values().map(|t| t.address_bytes()));
    let node: Arc<dyn CallExecutor> = Arc::new(RpcExecutor::new(rpc.clone()));
    let evm = Evm::new(mirror.clone(), node.clone(), EvmConfig { threads: 4, shadow_sample: 0.0 }, |_| {});
    let seed = || mirror.apply(&h.finalized(watch.load().watch_gen));
    seed();
    let ids: Vec<String> = if a.venues.is_empty() {
        mpamm_venues::all().iter().map(|v| v.id().to_string()).collect()
    } else {
        a.venues.to_vec()
    };
    let block = h.at();
    let sizes = &registry.sizes_usd;
    let stat = |id: &str| evm.view().venues.into_iter().find(|v| v.venue == id);
    let mut failed = Vec::new();
    for id in &ids {
        let exec: Arc<dyn CallExecutor> = evm.executor(id);
        // What the venue reads: its first quote, answered by the node, has the
        // mirror follow all of it.
        let warm = Recording::new(exec.clone());
        let v = discovered(id, &rpc, registry).await?;
        let _ = v.quote(&QuoteCx { exec: &warm, registry, pricer: &pricer, block }, sizes).await;
        let specs: Vec<CallSpec> = warm.calls.lock().iter().map(|(s, _)| s.clone()).collect();
        let slots: Vec<([u8; 20], [u8; 32])> = warm.slots.lock().iter().map(|(r, _)| *r).collect();
        // Seeded again at the block with the grown set, until every call
        // and storage read is answered in process.
        let mut rounds = 0;
        let run_ms = loop {
            seed();
            rounds += 1;
            let before = stat(id).map_or(0, |s| s.by_node);
            let t = Instant::now();
            exec.call_batch(&specs, block).await.map_err(|e| format!("{id}: {e}"))?;
            let ms = t.elapsed().as_secs_f64() * 1e3;
            exec.storage_batch(&slots, block).await.map_err(|e| format!("{id}: {e}"))?;
            if stat(id).map_or(0, |s| s.by_node) == before || rounds == 5 {
                break ms;
            }
        };
        let by_node_before = stat(id).map_or(0, |s| s.by_node);
        let ours = exec.call_batch(&specs, block).await.map_err(|e| format!("{id}: {e}"))?;
        let in_process = stat(id).map_or(0, |s| s.by_node) == by_node_before;
        let theirs = node.call_batch(&specs, block).await.map_err(|e| format!("{id}: node: {e}"))?;
        let differ: Vec<Value> = specs
            .iter()
            .zip(ours.iter().zip(&theirs))
            .filter(|(_, (o, t))| o != t)
            .take(5)
            .map(|(s, (o, t))| {
                json!({ "to": hex(&s.to), "selector": hex(&s.data[..s.data.len().min(4)]), "evm": describe(o), "node": describe(t) })
            })
            .collect();
        let differing = ours.iter().zip(&theirs).filter(|(o, t)| o != t).count();
        let kinds = |all: &[CallOutcome]| {
            let n = |f: fn(&CallOutcome) -> bool| all.iter().filter(|o| f(o)).count();
            json!({
                "return": n(|o| matches!(o, CallOutcome::Return(_))),
                "revert": n(|o| matches!(o, CallOutcome::Revert(_))),
                "error": n(|o| matches!(o, CallOutcome::Error(_))),
            })
        };
        // Rows: one fresh instance quoted in process, every read of it
        // answered there, another on the node.
        let in_evm = Recording::new(exec.clone());
        let on_node = Recording::new(node.clone());
        let c = discovered(id, &rpc, registry).await?;
        let by_node_before = stat(id).map_or(0, |s| s.by_node);
        let evm_rows = rows(c.as_ref(), &QuoteCx { exec: &in_evm, registry, pricer: &pricer, block }, sizes).await;
        let quote_in_process = stat(id).map_or(0, |s| s.by_node) == by_node_before;
        let b = discovered(id, &rpc, registry).await?;
        let node_rows = rows(b.as_ref(), &QuoteCx { exec: &on_node, registry, pricer: &pricer, block }, sizes).await;
        let slots_equal = *in_evm.slots.lock() == *on_node.slots.lock();
        let calls_equal = *in_evm.calls.lock() == *on_node.calls.lock();
        let s = stat(id);
        let report = json!({
            "venue": id,
            "calls": specs.len(),
            "outcomes": kinds(&ours),
            "rounds": rounds,
            "inProcess": in_process,
            "evmRunMs": (run_ms * 100.0).round() / 100.0,
            "differing": differing,
            "differ": differ,
            "storageReads": in_evm.slots.lock().len(),
            "storageEqual": slots_equal,
            "quoteCallsEqual": calls_equal,
            "quoteInProcess": quote_in_process,
            "rows": evm_rows.as_array().map_or(0, Vec::len),
            "rowsEqual": evm_rows == node_rows,
            "executed": s.as_ref().map_or(0, |s| s.executed),
            "reused": s.as_ref().map_or(0, |s| s.reused),
            "byNode": s.as_ref().map_or(0, |s| s.by_node),
        });
        println!("{report}");
        if differing > 0 || !in_process || !quote_in_process || !slots_equal || !calls_equal || evm_rows != node_rows {
            if evm_rows != node_rows {
                eprintln!("{id}: rows differ\n  evm:  {evm_rows}\n  node: {node_rows}");
            }
            failed.push(id.clone());
        }
    }
    let m = mirror.view_stats();
    eprintln!(
        "mirror: {} account(s), {} slot(s), {} code(s) read at block {}; following {} account(s), {} slot(s) by slot",
        m.accounts, m.slots, m.code, h.number, m.followed_accounts, m.followed_slots
    );
    if failed.is_empty() {
        eprintln!("{} venue(s): every call and row identical in process and on the node", ids.len());
        Ok(())
    } else {
        Err(format!("differences: {}", failed.join(", ")))
    }
}
