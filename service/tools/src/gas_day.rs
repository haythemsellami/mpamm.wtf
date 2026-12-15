//! `gas-day`: one UTC day's quote-update gas per venue, recounted from the
//! node's receipts and set beside what a database stored for that day (the
//! M6 / M8 gate: exact gas equal to an independent chain recount).
//!
//! The pipeline costs a transaction from its header while it commits (gas
//! limit × the price its type pays, `FinalTxn::cost_wei`). The recount reads
//! every receipt of the day instead: `gasUsed × effectiveGasPrice` (Monad
//! reports the limit as `gasUsed`), `to` and logs from the receipt, a relay's
//! target from the transaction's calldata. Both sides take the venue's own
//! gas sources, so this checks the costing and the matching, not the choice
//! of contracts (verify-venue and the TypeScript parity cover that).
//!
//! The day is the blocks whose header timestamp falls in it (the store's
//! rule). Every venue decodes every block in order, its state writes applied,
//! because a venue can gain gas sources as it decodes (Capricorn's
//! `PoolCreated`, WOOFi's oracles); the rules are re-read after each block.
//! `gas-check` is the same walk for one venue over a block range.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

use futures_util::StreamExt;
use mpamm_chain::{parse_quantity_u128, quantity, Rpc};
use mpamm_core::{ChainCx, DecodeCx, FinalBlock, Origin, Venue, VenueState};
use mpamm_pipeline::gas::GasRules;
use mpamm_registry::Registry;
use mpamm_ring::hex;
use serde_json::{json, Value};

/// Every token at $1 and every pair at 1: decode runs only for the state it
/// keeps (sources a venue gains as it decodes), and a venue that values its
/// trades refuses a block it can't price; the USD it computes is dropped.
struct FlatPrices;

impl mpamm_core::Pricer for FlatPrices {
    fn usd_per_token(&self, _: &str) -> f64 {
        1.0
    }
    fn usd_for_token(&self, _: &str, amount: f64) -> f64 {
        amount
    }
    fn pair_mid(&self, _: &str) -> f64 {
        1.0
    }
}

/// Blocks per batch request (blocks and receipts are one batch each).
const BATCH: u64 = 25;
/// Read attempts per batch before the run stops.
const ATTEMPTS: usize = 4;

/// One venue's side of the recount.
#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub struct Tally {
    pub mon: f64,
    pub txs: u64,
}

impl Tally {
    fn add(&mut self, mon: f64, txs: u64) {
        self.mon += mon;
        self.txs += txs;
    }

    /// Same transactions, and MON equal up to summation order.
    pub fn matches(&self, other: &Tally) -> bool {
        self.txs == other.txs && (self.mon - other.mon).abs() <= 1e-9 * self.mon.abs().max(other.mon.abs()).max(1e-9)
    }
}

/// Per venue: the pipeline's rules over the rebuilt block, the receipts
/// recount, and the blocks where those two differed.
#[derive(Debug, Default, Clone)]
pub struct Recounted {
    pub pipeline: Tally,
    pub receipts: Tally,
    pub blocks_differing: u64,
    pub decode_errors: u64,
}

/// The receipts side's matching, from the venues' gas sources as lowercase
/// hex text: a transaction is a venue's when it is sent to one of its
/// destinations, to a call rule's contract with calldata opening with its
/// selector, through a relay naming one of the relay's targets in its head
/// word, or when its receipt holds one of the venue's gas logs; first match
/// wins in that order, and a venue claiming a contract another already owns
/// is skipped (the pipeline's rules).
#[derive(Default)]
struct Matcher {
    by_dest: HashMap<String, String>,
    by_call: HashMap<(String, String), String>,
    relays: Vec<(String, String, usize, HashSet<String>, String)>,
    by_log: HashMap<(String, String), String>,
}

impl Matcher {
    fn of(venues: &[Arc<dyn Venue>]) -> Result<Self, String> {
        let mut m = Self::default();
        for v in venues {
            let Some(g) = v.gas_sources().map_err(|e| format!("{}: {e}", v.id()))? else { continue };
            let id = v.meta().first().map(|x| x.id.clone()).unwrap_or_else(|| v.id().to_string());
            let dests: Vec<String> = g.destinations.iter().map(|d| format!("0x{}", hex(d))).collect();
            let calls: Vec<(String, String)> =
                g.calls.iter().map(|(a, s)| (format!("0x{}", hex(a)), format!("0x{}", hex(s)))).collect();
            let owner =
                |a: &String| m.by_dest.get(a).or_else(|| m.by_call.iter().find(|((to, _), _)| to == a).map(|(_, v)| v));
            if dests.iter().chain(calls.iter().map(|(a, _)| a)).any(|a| owner(a).is_some_and(|o| o != &id)) {
                continue;
            }
            for d in &dests {
                m.by_dest.insert(d.clone(), id.clone());
            }
            for c in calls {
                m.by_call.insert(c, id.clone());
            }
            for r in &g.relays {
                let targets = if r.targets.is_empty() { &g.destinations } else { &r.targets };
                m.relays.push((
                    format!("0x{}", hex(&r.address)),
                    format!("0x{}", hex(&r.selector)),
                    r.target_word,
                    targets.iter().map(|t| hex(t)).collect(),
                    id.clone(),
                ));
            }
            for (a, t) in &g.logs {
                m.by_log.insert((format!("0x{}", hex(a)), format!("0x{}", hex(t))), id.clone());
            }
        }
        Ok(m)
    }

    fn owner(&self, tx: &Value, receipt: &Value) -> Option<&str> {
        let to = receipt["to"].as_str().unwrap_or("").to_ascii_lowercase();
        if let Some(v) = self.by_dest.get(&to) {
            return Some(v);
        }
        let input = tx["input"].as_str().unwrap_or("").to_ascii_lowercase();
        if let Some(v) = input.get(..10).and_then(|sel| self.by_call.get(&(to.clone(), sel.to_string()))) {
            return Some(v);
        }
        for (addr, sel, word, targets, venue) in &self.relays {
            let at = 10 + 64 * word; // "0x" + selector, then 32-byte words
            if *addr == to
                && input.starts_with(sel.as_str())
                && input.get(at..at + 24).is_some_and(|z| z.bytes().all(|b| b == b'0'))
                && input.get(at + 24..at + 64).is_some_and(|a| targets.contains(a))
            {
                return Some(venue);
            }
        }
        receipt["logs"].as_array()?.iter().find_map(|l| {
            let addr = l["address"].as_str().unwrap_or("").to_ascii_lowercase();
            let t0 = l["topics"][0].as_str().unwrap_or("").to_ascii_lowercase();
            self.by_log.get(&(addr, t0)).map(String::as_str)
        })
    }
}

/// One block and its receipts, read alone with retries: under concurrent
/// batches the node can answer `result: null` (no error) for a block it
/// holds, so a null is retried before it is believed.
async fn fetch_one(rpc: &Rpc, n: u64) -> Result<(Value, Value), String> {
    let mut last = String::new();
    for attempt in 0..ATTEMPTS {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(250 << attempt)).await;
        }
        let read = tokio::try_join!(
            rpc.call("eth_getBlockByNumber", json!([quantity(n), true])),
            rpc.call("eth_getBlockReceipts", json!([quantity(n)])),
        );
        match read {
            Ok((b, r)) if !b.is_null() && r.is_array() => return Ok((b, r)),
            Ok(_) => last = format!("block {n}: not on this node"),
            Err(e) => last = format!("block {n}: {e}"),
        }
    }
    Err(last)
}

async fn fetch(rpc: &Rpc, from: u64, to: u64) -> Result<Vec<(u64, Value, Value)>, String> {
    let nums: Vec<u64> = (from..=to).collect();
    let blocks: Vec<(&str, Value)> =
        nums.iter().map(|b| ("eth_getBlockByNumber", json!([quantity(*b), true]))).collect();
    let receipts: Vec<(&str, Value)> = nums.iter().map(|b| ("eth_getBlockReceipts", json!([quantity(*b)]))).collect();
    // A batch that failed as a whole is every block read again alone.
    let (bs, rs) = tokio::try_join!(rpc.batch(&blocks), rpc.batch(&receipts)).unwrap_or_default();
    let mut out = Vec::with_capacity(nums.len());
    for (i, n) in nums.iter().enumerate() {
        match (bs.get(i), rs.get(i)) {
            (Some(Ok(b)), Some(Ok(r))) if !b.is_null() && r.is_array() => out.push((*n, b.clone(), r.clone())),
            _ => {
                let (b, r) = fetch_one(rpc, *n).await?;
                out.push((*n, b, r));
            }
        }
    }
    Ok(out)
}

/// Walks `from..=to` once for every venue (discovered and warmed up by the
/// caller), `inflight` batches read ahead and decoded in order. `progress`
/// gets each finished block number.
pub async fn recount(
    rpc: &Rpc,
    venues: &[Arc<dyn Venue>],
    from: u64,
    to: u64,
    inflight: usize,
    mut progress: impl FnMut(u64),
) -> Result<BTreeMap<String, Recounted>, String> {
    let registry = Registry::get();
    let mut state = VenueState::new(HashMap::new());
    warm_up(venues, &mut state, from);
    let mut out: BTreeMap<String, Recounted> = BTreeMap::new();
    let ranges: Vec<(u64, u64)> = (from..=to).step_by(BATCH as usize).map(|a| (a, (a + BATCH - 1).min(to))).collect();
    let mut batches = futures_util::stream::iter(ranges).map(|(a, b)| fetch(rpc, a, b)).buffered(inflight.max(1));
    while let Some(batch) = batches.next().await {
        for (num, b, r) in batch? {
            let all_logs: Vec<Value> = r
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|rc| rc["logs"].as_array().cloned().unwrap_or_default())
                .collect();
            let watch = mpamm_pipeline::watch_of(venues).map_err(|e| format!("block {num}: watch set: {e}"))?;
            let block = FinalBlock::from_rpc(&b, &Value::Array(all_logs), &watch, "node")
                .map_err(|e| format!("block {num}: {e}"))?;
            let cx = DecodeCx { registry, pricer: &FlatPrices, state: &state };
            for v in venues {
                let prepared = v.prepare(&ChainCx { rpc, registry }, &block).await;
                if prepared.is_err() || v.decode(&cx, &block).is_err() {
                    out.entry(v.id().to_string()).or_default().decode_errors += 1;
                }
            }
            let writes = state.take_pending();
            state.apply(&writes);

            let rules = GasRules::of(venues).map_err(|e| format!("block {num}: gas rules: {e}"))?;
            let mut pipeline: HashMap<String, Tally> = HashMap::new();
            for a in rules.accrue(&block) {
                pipeline.entry(a.venue_id).or_default().add(a.mon, a.txs);
            }
            let matcher = Matcher::of(venues)?;
            let mut receipts: HashMap<String, Tally> = HashMap::new();
            let txs = b["transactions"].as_array().ok_or(format!("block {num}: transactions"))?;
            for (i, rc) in r.as_array().unwrap().iter().enumerate() {
                let Some(owner) = txs.get(i).and_then(|tx| matcher.owner(tx, rc)) else { continue };
                let used = parse_quantity_u128(&rc["gasUsed"]).ok_or(format!("block {num}: gasUsed"))?;
                let price = parse_quantity_u128(&rc["effectiveGasPrice"]).ok_or(format!("block {num}: price"))?;
                receipts.entry(owner.to_string()).or_default().add((used * price) as f64 / 1e18, 1);
            }
            let ids: HashSet<&String> = pipeline.keys().chain(receipts.keys()).collect();
            for id in ids {
                let (p, q) =
                    (pipeline.get(id).copied().unwrap_or_default(), receipts.get(id).copied().unwrap_or_default());
                let e = out.entry(id.clone()).or_default();
                e.pipeline.add(p.mon, p.txs);
                e.receipts.add(q.mon, q.txs);
                if !p.matches(&q) {
                    e.blocks_differing += 1;
                    if e.blocks_differing <= 5 {
                        eprintln!(
                            "{id} block {num}: headers {} txs {} MON; receipts {} txs {} MON",
                            p.txs, p.mon, q.txs, q.mon
                        );
                    }
                }
            }
            progress(num);
        }
    }
    Ok(out)
}

/// As the pipeline does before its first block: a venue may load a gas
/// source in decode (WOOFi's persisted oracles), so one empty block is
/// decoded before any source is read.
fn warm_up(venues: &[Arc<dyn Venue>], state: &mut VenueState, at: u64) {
    let empty = FinalBlock {
        number: at,
        hash: [0; 32],
        parent_hash: [0; 32],
        timestamp: 0,
        proposal_ns: None,
        base_fee: 0,
        txns: vec![],
        logs: vec![],
        origin: Origin::Rpc("warm-up".into()),
    };
    let cx = DecodeCx { registry: Registry::get(), pricer: &FlatPrices, state };
    for v in venues {
        let _ = v.decode(&cx, &empty);
    }
    let writes = state.take_pending();
    state.apply(&writes);
}

/// Discovers each venue (all of them when `only` is empty) on `rpc`.
pub async fn venues(rpc: &Rpc, only: &[String]) -> Result<Vec<Arc<dyn Venue>>, String> {
    let registry = Registry::get();
    let mut out = Vec::new();
    for v in mpamm_venues::all() {
        if !only.is_empty() && !only.iter().any(|o| o == v.id()) {
            continue;
        }
        v.discover(&ChainCx { rpc, registry }).await.map_err(|e| format!("{}: discovery: {e}", v.id()))?;
        out.push(v);
    }
    if out.is_empty() {
        return Err(format!("no venue among {only:?}"));
    }
    Ok(out)
}

/// The day's blocks on `rpc`: the first whose timestamp is in the day, to
/// the last. Errs unless the day is closed on this node.
pub async fn day_blocks(rpc: &Rpc, day: &str) -> Result<(u64, u64), String> {
    let start = mpamm_history::exec::day_start_s(day).ok_or(format!("not a day: {day}"))?;
    let head = rpc.block_number().await.map_err(|e| e.to_string())?;
    let at = |n: u64| async move {
        rpc.block_header(n)
            .await
            .map_err(|e| format!("block {n}: {e}"))?
            .map(|h| h.timestamp)
            .ok_or(format!("block {n}: not on this node"))
    };
    let from = mpamm_history::exec::first_block_at(at, start, 1, head).await?;
    let next = mpamm_history::exec::first_block_at(at, start + 86_400, from, head).await?;
    if next > head {
        return Err(format!("{day} is not over on this node (head {head})"));
    }
    Ok((from, next - 1))
}

/// The stored side: each venue's row for `day` in a database, read-only.
fn stored(db: &Path, day: &str) -> Result<BTreeMap<String, (Tally, String)>, String> {
    let conn = rusqlite::Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("{}: {e}", db.display()))?;
    let mut q = conn
        .prepare("SELECT venue_id, mon, txs, method FROM daily_gas WHERE utc_day = ?1")
        .map_err(|e| e.to_string())?;
    let rows = q
        .query_map([day], |r| {
            Ok((
                r.get::<_, String>(0)?,
                Tally { mon: r.get(1)?, txs: r.get::<_, i64>(2)? as u64 },
                r.get::<_, String>(3)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    rows.map(|r| r.map(|(v, t, m)| (v, (t, m))).map_err(|e| e.to_string())).collect()
}

pub async fn run(day: &str, rpc_url: &str, db: Option<&Path>, only: &[String], inflight: usize) -> Result<(), String> {
    let rpc = Rpc::new("node", rpc_url, Duration::from_secs(60));
    let (from, to) = day_blocks(&rpc, day).await?;
    let venues = venues(&rpc, only).await?;
    eprintln!("{day}: blocks {from}..={to} ({} blocks), {} venue(s)", to - from + 1, venues.len());
    let started = Instant::now();
    let mut last = Instant::now();
    let total = to - from + 1;
    let got = recount(&rpc, &venues, from, to, inflight, |n| {
        if last.elapsed() >= Duration::from_secs(30) {
            last = Instant::now();
            let done = n - from + 1;
            let rate = done as f64 / started.elapsed().as_secs_f64();
            eprintln!("  {done}/{total} blocks, {rate:.0}/s, ~{:.0} min left", (total - done) as f64 / rate / 60.0);
        }
    })
    .await?;
    let stored = match db {
        Some(p) => stored(p, day)?,
        None => BTreeMap::new(),
    };
    let ids: std::collections::BTreeSet<&String> = got.keys().chain(stored.keys()).collect();
    let mut bad = 0;
    println!("{day} blocks {from}..={to}");
    println!(
        "{:<12} {:>8} {:>20} {:>8} {:>20} {:>8} {:>20}  verdict",
        "venue", "stored", "MON", "headers", "MON", "receipts", "MON"
    );
    for id in ids {
        let r = got.get(id).cloned().unwrap_or_default();
        let (s, method) = stored.get(id).cloned().unwrap_or((Tally::default(), "-".into()));
        let mut why = Vec::new();
        if r.blocks_differing > 0 {
            why.push(format!("headers ≠ receipts in {} block(s)", r.blocks_differing));
        }
        if db.is_some() && !s.matches(&r.receipts) {
            why.push(format!(
                "stored ≠ receipts by {} txs, {:+.9} MON",
                s.txs as i64 - r.receipts.txs as i64,
                s.mon - r.receipts.mon
            ));
        }
        if db.is_some() && method != "exact" && method != "-" {
            why.push(format!("stored as {method}"));
        }
        if r.decode_errors > 0 {
            why.push(format!("{} block(s) failed to decode", r.decode_errors));
        }
        let verdict = if why.is_empty() { "exact".to_string() } else { why.join("; ") };
        bad += usize::from(!why.is_empty());
        println!(
            "{id:<12} {:>8} {:>20.12} {:>8} {:>20.12} {:>8} {:>20.12}  {verdict}",
            s.txs, s.mon, r.pipeline.txs, r.pipeline.mon, r.receipts.txs, r.receipts.mon
        );
    }
    eprintln!("{} blocks in {:.0} s", total, started.elapsed().as_secs_f64());
    if bad > 0 {
        return Err(format!("{bad} venue(s) differ"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tallies_match_up_to_summation_order() {
        let a = Tally { mon: 0.1 + 0.2 + 0.3, txs: 3 };
        let b = Tally { mon: 0.3 + 0.2 + 0.1, txs: 3 };
        assert!(a.matches(&b));
        assert!(!a.matches(&Tally { txs: 4, ..b }));
        assert!(!a.matches(&Tally { mon: 0.61, ..b }));
        assert!(Tally::default().matches(&Tally::default()));
    }

    #[test]
    fn the_receipt_side_matches_destinations_calls_relays_then_logs() {
        let m = Matcher {
            by_dest: [("0xaa".to_string(), "a".to_string())].into(),
            by_call: [(("0xpp".to_string(), "0x013b6436".to_string()), "d".to_string())].into(),
            relays: vec![("0xrr".into(), "0x12345678".into(), 0, ["bb".repeat(20)].into_iter().collect(), "b".into())],
            by_log: [(("0xcc".to_string(), "0xtt".to_string()), "c".to_string())].into(),
        };
        let none = json!({ "input": "0x" });
        assert_eq!(m.owner(&none, &json!({ "to": "0xAA", "logs": [] })), Some("a"));
        // A call rule: the contract and the selector its calldata opens with.
        let push = json!({ "input": format!("0x013B6436{}", "0".repeat(64)) });
        assert_eq!(m.owner(&push, &json!({ "to": "0xPP", "logs": [] })), Some("d"));
        let swap = json!({ "input": format!("0xa9059cbb{}", "0".repeat(64)) });
        assert_eq!(m.owner(&swap, &json!({ "to": "0xpp", "logs": [] })), None);
        assert_eq!(m.owner(&json!({ "input": "0x013b64" }), &json!({ "to": "0xpp", "logs": [] })), None);
        assert_eq!(m.owner(&push, &json!({ "to": "0xrr", "logs": [] })), None);
        let relayed = json!({ "input": format!("0x12345678{}{}", "0".repeat(24), "bb".repeat(20)) });
        assert_eq!(m.owner(&relayed, &json!({ "to": "0xrr", "logs": [] })), Some("b"));
        let dirty = json!({ "input": format!("0x12345678{}{}", "1".repeat(24), "bb".repeat(20)) });
        assert_eq!(m.owner(&dirty, &json!({ "to": "0xrr", "logs": [] })), None);
        let logged = json!({ "to": "0xdd", "logs": [{ "address": "0xCC", "topics": ["0xTT"] }] });
        assert_eq!(m.owner(&none, &logged), Some("c"));
        assert_eq!(m.owner(&none, &json!({ "to": "0xdd", "logs": [] })), None);
    }
}
