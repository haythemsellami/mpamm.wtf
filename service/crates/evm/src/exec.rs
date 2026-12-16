//! `EvmExecutor`: a venue's quote reads run on `monad-evm2` over the state
//! mirror, as monad-rpc's `eth_call` runs them, on a pool of threads of
//! their own so the EVM never holds up the async runtime. Every venue's
//! quotes and depth curves read here, and none is answered over RPC.
//!
//! - A batch the mirror can't answer whole fails `NotReady`, and the venue
//!   misses that block: no view of its block (not seeded yet, invalidated,
//!   a proposal it never got), a read that failed, or state the mirror
//!   doesn't follow yet. A call that reads unfollowed state still runs to
//!   its end on reads of the node at its block (each key at most once per
//!   pass and thread), so one pass finds everything it reads, and that
//!   state is followed from then on: a final block copied with it serves
//!   the call.
//! - A call whose reads, and the block fields it read, are what they were
//!   on its last run reuses that run's answer.
//! - A diagnostic, off unless a node and a sample are given: a sample of
//!   answered batches is asked of the node too and compared read by read,
//!   one check per venue at a time. A difference is kept for the health
//!   endpoint and the venue's first is reported; quotes stay in process.
//! - The threads are shared by every venue, and a call that reads unfollowed
//!   state waits on the node for each read: a pass whose caller stopped
//!   waiting (a quote deadline) stops at its next call or read, and one pass
//!   per venue at a time reads unfollowed state.
//! - Three pools, by the kind of batch and never by venue, splitting the
//!   threads the service is given (`pool_sizes`): every quote batch starts
//!   on the fast threads (its look-up of last answers, storage reads) and a
//!   short one runs there whole; a long one (more than
//!   `BULK_HANDOFF_THRESHOLD` calls) hands its calls to the bulk threads, so
//!   one venue's 500-call batch never holds up everyone else's 8 to 40.
//!   Depth passes run on threads of their own, with their venue's answers
//!   and stats, so neither waits behind the other. The quotes a block's
//!   frame waits for (the watched lane) run whole on the fast threads,
//!   however long, so they never queue behind a long batch.
//! - Each EVM thread keeps its host from call to call (`Worker`), and what
//!   its calls read of a view for that view's later calls (`Local`): every
//!   key a call reads is still logged, so answers are reused exactly as if
//!   each call had its own host.

use std::{
    cell::Cell,
    collections::{HashMap, HashSet, VecDeque},
    panic::AssertUnwindSafe,
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};

use alloy_consensus::{transaction::Recovered, TxLegacy};
use alloy_primitives::{hex, Address, Bytes, TxKind, B256, U256};
use async_trait::async_trait;
use evm2::{
    bytecode::Bytecode,
    evm::{Database, Db},
    interpreter::{op, InstrStop, Interpreter},
    AccountInfo, EvmFeatures, Inspector, InspectorConfig, Version,
};
use monad_evm2::{
    MonadBlockEnv, MonadEvmFactory, MonadEvmTypes, MonadHardfork, MonadHost, MonadTxEnvelope, MONAD_MAINNET_CHAIN_ID,
};
use mpamm_chain::RpcError;
use mpamm_core::{BlockRef, CallExecutor, CallOutcome, CallSpec, VenueError};
use mpamm_ring::BlockEnv;
use parking_lot::Mutex;
use rayon::prelude::*;
use serde::Serialize;

use crate::mirror::{Header, Key, MirrorView, Miss, Seen, StateMirror, View};

/// An answer not asked for again within this many blocks is dropped (a
/// depth grid nobody watches any more).
const CACHE_BLOCKS: u64 = 64;
/// An answer that read the block's number or a block hash
/// (`EnvProbe::BLOCK`) holds at its own block only: it is kept just long
/// enough for its keys to serve the call's next run. Kept 64 blocks, a
/// venue pricing ~600 legs a block by their age left ~35,000 dead entries
/// for each of its batches to sweep under its cache's lock.
const BLOCK_CACHE_BLOCKS: u64 = 2;
/// A batch with more calls than this to run hands them to the bulk threads.
const BULK_HANDOFF_THRESHOLD: usize = 64;
/// Code an EVM thread keeps by hash across views (dropped all at once past
/// it; the mirror keeps every contract's anyway).
const CODE_KEPT: usize = 2_048;
/// Shadow differences kept for the health endpoint.
const MISMATCHES_KEPT: usize = 20;
/// Each EVM thread's stack: evm2 runs a nested call on the native stack.
const STACK_BYTES: usize = 16 << 20;

pub struct EvmConfig {
    /// The EVM's threads, all of them: they share the host's cores with the
    /// node (`pool_sizes`).
    pub threads: usize,
    /// The fraction of batches answered in process that the shadow check
    /// asks the node too (0 to 1; none without a node).
    pub shadow_sample: f64,
}

/// The fast, bulk and depth pools' threads for `threads` EVM threads, which
/// they add up to: the bulk pool takes half (rounded down), depth passes a
/// sixth (one at least) and the fast pool the rest, so 6 runs 2, 3 and 1.
/// Below 3 there are too few to split: the fast pool takes them all and runs
/// every batch, long or depth, as one pool did before the split.
fn pool_sizes(threads: usize) -> [usize; 3] {
    if threads < 3 {
        return [threads.max(1), 0, 0];
    }
    let (bulk, depth) = (threads / 2, (threads / 6).max(1));
    [threads - bulk - depth, bulk, depth]
}

/// What every venue's executor shares: the mirror, the threads, and the
/// shadow check's node, if any.
pub struct Evm {
    mirror: Arc<StateMirror>,
    /// What the shadow check asks; it never answers a quote.
    node: Option<Arc<dyn CallExecutor>>,
    /// Where every quote batch starts (its look-up of last answers, storage
    /// reads), and where a short one runs whole; below 3 threads, every
    /// batch.
    fast: Pool,
    /// The calls of a long quote batch (none below 3 threads).
    bulk: Option<Pool>,
    /// Depth passes, whole (none below 3 threads).
    depth: Option<Pool>,
    /// Passes on the threads now, in every pool.
    passes: AtomicUsize,
    /// Set at shutdown: every pass stops, and later batches fail `NotReady`.
    stopping: Arc<AtomicBool>,
    /// 0 without a node.
    shadow_sample: f64,
    shadow_seq: AtomicU64,
    venues: Mutex<Vec<Arc<VenueState>>>,
    mismatches: Mutex<VecDeque<Mismatch>>,
    on_mismatch: Box<dyn Fn(&Mismatch) + Send + Sync>,
}

/// A read whose in-process answer differed from the node's.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Mismatch {
    pub venue: String,
    pub block: u64,
    pub block_hash: String,
    /// The contract read.
    pub to: String,
    /// What was read of it: `call` and the selector, or `slot` and the key.
    pub read: String,
    pub evm: String,
    pub node: String,
    /// Reads of the batch that differed.
    pub differing: usize,
}

impl Mismatch {
    pub fn describe(&self) -> String {
        format!(
            "block {} {} at {}: in process {}, the node {} ({} read(s) of the batch differ)",
            self.block, self.read, self.to, self.evm, self.node, self.differing
        )
    }
}

#[derive(Default)]
struct VenueStats {
    executed: AtomicU64,
    reused: AtomicU64,
    unserved: AtomicU64,
    cold: AtomicU64,
    shadowed: AtomicU64,
    mismatched: AtomicU64,
}

struct VenueState {
    id: String,
    /// A shadow check found its answers differing (reported once).
    mismatched: AtomicBool,
    /// A pass is reading state the mirror doesn't follow (`Warming`).
    warming: AtomicBool,
    /// A shadow check is waiting on the node.
    shadowing: AtomicBool,
    cache: Mutex<HashMap<CallSpec, Entry>>,
    stats: VenueStats,
}

/// What the last run of a call left.
struct Entry {
    /// Every key it read: read at once before its next run.
    keys: Vec<Key>,
    /// Its answer, if it had one, and what the answer depends on.
    answer: Option<Answer>,
    /// The block it was last asked at.
    used: u64,
}

impl Entry {
    /// Blocks it is kept after its call was last asked for.
    fn kept(&self) -> u64 {
        match &self.answer {
            Some(a) if a.env_use & EnvProbe::BLOCK != 0 => BLOCK_CACHE_BLOCKS,
            _ => CACHE_BLOCKS,
        }
    }
}

struct Answer {
    outcome: CallOutcome,
    reads: Vec<(Key, Seen)>,
    /// The block fields it read (`EnvProbe`), and the block it ran at.
    env_use: u8,
    env: BlockEnv,
    hash: B256,
    spec: MonadHardfork,
}

impl Answer {
    /// Whether every block field the call read is the same at `view`, under
    /// the same hardfork. Checked before its reads: an answer that read the
    /// block's number fails here at every other block, whatever it read.
    fn env_holds(&self, view: &View, spec: MonadHardfork) -> bool {
        let (was, is, used) = (&self.env, &view.env, |f: u8| self.env_use & f != 0);
        spec == self.spec
            && (!used(EnvProbe::TIMESTAMP) || was.timestamp == is.timestamp)
            && (!used(EnvProbe::BLOCK) || (was.number == is.number && self.hash == view.hash))
            && (!used(EnvProbe::COINBASE) || was.beneficiary == is.beneficiary)
            && (!used(EnvProbe::PREVRANDAO) || was.prev_randao == is.prev_randao)
            && (!used(EnvProbe::GASLIMIT) || was.gas_limit == is.gas_limit)
    }

    /// Whether every key it read holds what it read (`now`, from
    /// `View::peek_all`).
    fn reads_hold(&self, now: &HashMap<Key, Option<Seen>>) -> bool {
        self.reads.iter().all(|(k, v)| now.get(k) == Some(&Some(*v)))
    }
}

/// One of the EVM's thread pools, and the calls run on it.
struct Pool {
    threads: rayon::ThreadPool,
    calls: AtomicU64,
}

impl Pool {
    fn new(name: &'static str, threads: usize) -> Self {
        let threads = rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .thread_name(move |i| format!("evm-{name}-{i}"))
            .stack_size(STACK_BYTES)
            .panic_handler(|_| tracing::error!(target: "evm", "an EVM thread panicked"))
            .build()
            .expect("EVM thread pool");
        Self { threads, calls: AtomicU64::new(0) }
    }

    fn view(&self) -> PoolView {
        PoolView { threads: self.threads.current_num_threads(), calls: self.calls.load(Ordering::Relaxed) }
    }
}

/// Per venue, on the health endpoint.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VenueView {
    pub venue: String,
    /// Calls run in process to an answer or their last answer reused, and
    /// storage words read (counted in a batch that failed too: an answer is
    /// kept for the call's next run).
    pub executed: u64,
    pub reused: u64,
    /// Reads left without an answer, each failing its batch `NotReady`: no
    /// view of their block, state not followed yet (`cold` of them found
    /// some), a failed read, or a pass cut short. Nothing else answers them.
    pub unserved: u64,
    pub cold: u64,
    /// Reads the shadow check compared, and those that differed.
    pub shadowed: u64,
    pub mismatched: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EvmView {
    /// Threads in every pool (`EvmConfig::threads`).
    pub threads: usize,
    pub pools: EvmPools,
    /// The shadow check's sample (0 without a node: nothing is checked).
    pub shadow_sample: f64,
    pub mirror: MirrorView,
    pub venues: Vec<VenueView>,
    /// The latest shadow differences, oldest first.
    pub mismatches: Vec<Mismatch>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EvmPools {
    /// Where every quote batch starts, and where a short one runs; below 3
    /// threads, the one pool.
    pub fast: PoolView,
    /// The calls of quote batches longer than `BULK_HANDOFF_THRESHOLD` (0
    /// threads below 3: the fast pool runs them).
    pub bulk: PoolView,
    /// Depth passes (0 threads below 3, as `bulk`).
    pub depth: PoolView,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolView {
    pub threads: usize,
    /// Calls run on it (answered or not).
    pub calls: u64,
}

impl Evm {
    /// `node`, if given, is asked by the shadow check only, for a sample of
    /// the batches answered in process; `on_mismatch` is told of each
    /// venue's first difference.
    pub fn new(
        mirror: Arc<StateMirror>,
        node: Option<Arc<dyn CallExecutor>>,
        config: EvmConfig,
        on_mismatch: impl Fn(&Mismatch) + Send + Sync + 'static,
    ) -> Arc<Self> {
        let [fast, bulk, depth] = pool_sizes(config.threads);
        let shadow_sample = if node.is_some() { config.shadow_sample.clamp(0.0, 1.0) } else { 0.0 };
        Arc::new(Self {
            mirror,
            node,
            fast: Pool::new("fast", fast),
            bulk: (bulk > 0).then(|| Pool::new("bulk", bulk)),
            depth: (depth > 0).then(|| Pool::new("depth", depth)),
            passes: AtomicUsize::new(0),
            stopping: Arc::new(AtomicBool::new(false)),
            shadow_sample,
            shadow_seq: AtomicU64::new(0),
            venues: Mutex::new(Vec::new()),
            mismatches: Mutex::new(VecDeque::new()),
            on_mismatch: Box::new(on_mismatch),
        })
    }

    pub fn mirror(&self) -> &Arc<StateMirror> {
        &self.mirror
    }

    /// The executor of one venue's quote reads (asked again, the same
    /// venue's).
    pub fn executor(self: &Arc<Self>, venue: &str) -> Arc<EvmExecutor> {
        Arc::new(EvmExecutor { evm: self.clone(), venue: self.venue(venue), lane: Lane::Quote })
    }

    /// The executor of one venue's depth passes: the venue's answers,
    /// warming and stats are its quotes' (`executor`), and its batches run
    /// on threads of their own, so neither waits for the other.
    pub fn depth_executor(self: &Arc<Self>, venue: &str) -> Arc<EvmExecutor> {
        Arc::new(EvmExecutor { evm: self.clone(), venue: self.venue(venue), lane: Lane::Depth })
    }

    /// The executor of the quotes a block's frame waits for (the watched
    /// selections): the venue's answers, warming and stats are its quotes'
    /// (`executor`), and every batch runs whole on the fast threads, never
    /// behind a long batch on the bulk threads.
    pub fn watched_executor(self: &Arc<Self>, venue: &str) -> Arc<EvmExecutor> {
        Arc::new(EvmExecutor { evm: self.clone(), venue: self.venue(venue), lane: Lane::Watched })
    }

    fn venue(&self, venue: &str) -> Arc<VenueState> {
        let mut venues = self.venues.lock();
        if let Some(v) = venues.iter().find(|v| v.id == venue) {
            return v.clone();
        }
        let v = Arc::new(VenueState {
            id: venue.to_string(),
            mismatched: AtomicBool::new(false),
            warming: AtomicBool::new(false),
            shadowing: AtomicBool::new(false),
            cache: Mutex::new(HashMap::new()),
            stats: VenueStats::default(),
        });
        venues.push(v.clone());
        v
    }

    /// Where a lane's batches start.
    fn pool(&self, lane: Lane) -> &Pool {
        match lane {
            Lane::Quote | Lane::Watched => &self.fast,
            Lane::Depth => self.depth.as_ref().unwrap_or(&self.fast),
        }
    }

    /// Where a long quote batch's calls run.
    fn bulk(&self) -> &Pool {
        self.bulk.as_ref().unwrap_or(&self.fast)
    }

    /// Stops every pass at its next call or read and waits, up to `wait`,
    /// for the threads of every pool to finish: their reads of the node
    /// block on the runtime, which must outlive them. Later batches fail
    /// `NotReady`.
    pub async fn shutdown(&self, wait: Duration) {
        self.stopping.store(true, Ordering::Release);
        let until = tokio::time::Instant::now() + wait;
        while self.passes.load(Ordering::Acquire) > 0 && tokio::time::Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    /// Venues whose answers a shadow check found differing, each with its
    /// latest difference still kept.
    pub fn mismatched(&self) -> Vec<(String, Option<Mismatch>)> {
        let mismatches: Vec<Mismatch> = self.mismatches.lock().iter().cloned().collect();
        let venues = self.venues.lock().clone();
        venues
            .iter()
            .filter(|v| v.mismatched.load(Ordering::Acquire))
            .map(|v| (v.id.clone(), mismatches.iter().rev().find(|m| m.venue == v.id).cloned()))
            .collect()
    }

    pub fn view(&self) -> EvmView {
        let load = |c: &AtomicU64| c.load(Ordering::Relaxed);
        let mismatches = self.mismatches.lock().iter().cloned().collect();
        let venues = self
            .venues
            .lock()
            .iter()
            .map(|v| VenueView {
                venue: v.id.clone(),
                executed: load(&v.stats.executed),
                reused: load(&v.stats.reused),
                unserved: load(&v.stats.unserved),
                cold: load(&v.stats.cold),
                shadowed: load(&v.stats.shadowed),
                mismatched: load(&v.stats.mismatched),
            })
            .collect();
        let view = |p: &Option<Pool>| p.as_ref().map_or(PoolView { threads: 0, calls: 0 }, Pool::view);
        let pools = EvmPools { fast: self.fast.view(), bulk: view(&self.bulk), depth: view(&self.depth) };
        EvmView {
            threads: pools.fast.threads + pools.bulk.threads + pools.depth.threads,
            pools,
            shadow_sample: self.shadow_sample,
            mirror: self.mirror.view_stats(),
            venues,
            mismatches,
        }
    }

    /// Whether the shadow check asks the node this batch too: the given
    /// fraction of batches, spread evenly (a Weyl sequence).
    fn sampled(&self) -> bool {
        match self.shadow_sample {
            p if p >= 1.0 => true,
            p if p <= 0.0 => false,
            p => {
                let x = self.shadow_seq.fetch_add(1, Ordering::Relaxed).wrapping_mul(0x9E37_79B9_7F4A_7C15);
                (x as f64) < p * u64::MAX as f64
            }
        }
    }

    /// A batch on the thread it starts on: every call's answer, or why some
    /// have none; or, for a quote batch with more than
    /// `BULK_HANDOFF_THRESHOLD` calls to run, those calls, for the bulk
    /// threads to `finish`.
    fn start(
        &self,
        lane: Lane,
        venue: &Arc<VenueState>,
        calls: Vec<CallSpec>,
        block: &BlockRef,
        stop: Stop,
    ) -> Result<Step, String> {
        let plan = self.plan(venue, calls, block)?;
        match lane {
            Lane::Quote if self.bulk.is_some() && plan.todo.len() > BULK_HANDOFF_THRESHOLD => {
                Ok(Step::Bulk(Box::new(plan)))
            }
            _ => self.finish(self.pool(lane), venue, plan, stop).map(Step::Answered),
        }
    }

    /// Which calls of a batch reuse their last answer, which run, and which
    /// are still warming, under the venue's lock, before any call runs.
    fn plan(&self, venue: &VenueState, calls: Vec<CallSpec>, block: &BlockRef) -> Result<Plan, String> {
        let stats = &venue.stats;
        let Some(view) = self.mirror.view(block) else {
            stats.unserved.fetch_add(calls.len() as u64, Ordering::Relaxed);
            return Err(self.mirror.no_view(block));
        };
        let setup = Setup::new(&view);
        let mut out: Vec<Option<CallOutcome>> = vec![None; calls.len()];
        let mut why = Unanswered::default();
        let mut todo: Vec<usize> = Vec::new();
        let mut prefetch: HashSet<Key> = HashSet::new();
        {
            let mut cache = venue.cache.lock();
            // Every cached call's keys, those of an answer that can't hold
            // too: they say whether the call can run yet, and what to read
            // before it does.
            let keys: HashSet<Key> =
                calls.iter().filter_map(|c| cache.get(c)).flat_map(|e| e.keys.iter().copied()).collect();
            let now = view.peek_all(keys);
            for (i, call) in calls.iter().enumerate() {
                let Some(e) = cache.get_mut(call) else {
                    todo.push(i);
                    continue;
                };
                e.used = view.number;
                if let Some(a) = e.answer.as_ref().filter(|a| a.env_holds(&view, setup.spec) && a.reads_hold(&now)) {
                    out[i] = Some(a.outcome.clone());
                    stats.reused.fetch_add(1, Ordering::Relaxed);
                } else if e.keys.iter().all(|k| now.contains_key(k)) {
                    prefetch.extend(e.keys.iter().filter(|k| now[*k].is_none()));
                    todo.push(i);
                } else {
                    // Still warming: its state is followed from a block the
                    // view doesn't reach yet.
                    why.warming += 1;
                }
            }
        }
        Ok(Plan { view, setup, calls, out, why, todo, prefetch: prefetch.into_iter().collect() })
    }

    /// A batch's calls that run, on `pool`'s threads (this one's): every
    /// call's answer, or why some have none. Either way, what its calls
    /// found unfollowed is followed from now on: warming goes on across
    /// unanswered batches and deadlines.
    fn finish(&self, pool: &Pool, venue: &Arc<VenueState>, plan: Plan, stop: Stop) -> Result<Vec<CallOutcome>, String> {
        let Plan { view, setup, calls, mut out, mut why, todo, prefetch } = plan;
        let stats = &venue.stats;
        if !stop.now() {
            view.prefetch(&prefetch);
        }
        let pass = Arc::new(Pass { view, setup, stop, warming: Warming::new(venue.clone()) });
        let ran: Vec<(usize, Ran, Log, u8)> = todo
            .par_iter()
            .filter(|_| !pass.stop.now())
            .map(|&i| {
                let (ran, log, env_use) = execute(&pass, &calls[i]);
                (i, ran, log, env_use)
            })
            .collect();
        pool.calls.fetch_add(ran.len() as u64, Ordering::Relaxed);
        let (view, spec) = (&pass.view, pass.setup.spec);
        let mut cold: Vec<Key> = Vec::new();
        let mut cache = venue.cache.lock();
        for (i, ran, log, env_use) in ran {
            let mut seen = HashSet::new();
            let keys: Vec<Key> = log.reads.iter().map(|(k, _)| *k).filter(|k| seen.insert(*k)).collect();
            if !log.cold.is_empty() {
                stats.cold.fetch_add(1, Ordering::Relaxed);
                cold.extend(log.cold);
            }
            let answer = match ran {
                Ran::Answer(outcome) => {
                    out[i] = Some(outcome.clone());
                    stats.executed.fetch_add(1, Ordering::Relaxed);
                    Some(Answer { outcome, reads: log.reads, env_use, env: view.env, hash: view.hash, spec })
                }
                Ran::Cold => {
                    why.warming += 1;
                    None
                }
                Ran::Failed(e) => {
                    tracing::debug!(target: "evm", "{}: a call at block {} has no answer: {e}", venue.id, view.number);
                    why.fail(e);
                    None
                }
                // Stopped midway: its next run starts over, from what it
                // found unfollowed followed meanwhile.
                Ran::Stopped => continue,
            };
            cache.insert(calls[i].clone(), Entry { keys, answer, used: view.number });
        }
        cache.retain(|_, e| e.used + e.kept() >= view.number);
        drop(cache);
        if !cold.is_empty() {
            self.mirror.follow(&cold);
        }
        why.finish(out, stats, view.number)
    }

    /// Storage reads on an EVM thread: every word, or why some have none
    /// (an unfollowed slot is followed from now on).
    fn slots(
        &self,
        venue: &VenueState,
        reads: &[([u8; 20], [u8; 32])],
        block: &BlockRef,
        stop: Stop,
    ) -> Result<Vec<[u8; 32]>, String> {
        let stats = &venue.stats;
        let Some(view) = self.mirror.view(block) else {
            stats.unserved.fetch_add(reads.len() as u64, Ordering::Relaxed);
            return Err(self.mirror.no_view(block));
        };
        let keys: Vec<(Address, U256)> =
            reads.iter().map(|(a, k)| (Address::from(*a), U256::from_be_bytes(*k))).collect();
        if !stop.now() {
            view.prefetch(&keys.iter().map(|&(a, k)| Key::Slot(a, k)).collect::<Vec<_>>());
        }
        let mut why = Unanswered::default();
        let mut cold = Vec::new();
        let words = keys
            .iter()
            .map(|&(a, k)| {
                if stop.now() {
                    return None;
                }
                match view.storage(a, k) {
                    Ok(v) => {
                        stats.executed.fetch_add(1, Ordering::Relaxed);
                        Some(v.to_be_bytes::<32>())
                    }
                    Err(Miss::Cold(key)) => {
                        stats.cold.fetch_add(1, Ordering::Relaxed);
                        why.warming += 1;
                        cold.push(key);
                        None
                    }
                    Err(Miss::Failed(e)) => {
                        why.fail(e);
                        None
                    }
                }
            })
            .collect();
        if !cold.is_empty() {
            self.mirror.follow(&cold);
        }
        why.finish(words, stats, block.number)
    }

    /// The node answers the same reads at `block` too; a difference is kept
    /// and the venue's first is reported, and its quotes stay in process.
    /// One check per venue at a time: a sample taken while one waits on the
    /// node is dropped, so even a full sample never stacks batches on it.
    fn shadow(self: &Arc<Self>, venue: &Arc<VenueState>, reads: Shadow, block: BlockRef) {
        let Some(node) = self.node.clone() else { return };
        if venue.shadowing.swap(true, Ordering::AcqRel) {
            return;
        }
        let (evm, venue) = (self.clone(), venue.clone());
        tokio::spawn(async move {
            let answered = {
                let _shadowing = OnDrop(&venue.shadowing, false);
                reads.compare(&*node, block).await
            };
            let Some((compared, differ)) = answered else { return };
            venue.stats.shadowed.fetch_add(compared as u64, Ordering::Relaxed);
            let Some(first) = differ.first() else { return };
            venue.stats.mismatched.fetch_add(differ.len() as u64, Ordering::Relaxed);
            let m = Mismatch {
                venue: venue.id.clone(),
                block: block.number,
                block_hash: hex::encode_prefixed(block.hash),
                to: hex::encode_prefixed(first.to),
                read: first.read.clone(),
                evm: first.ours.clone(),
                node: first.theirs.clone(),
                differing: differ.len(),
            };
            {
                let mut kept = evm.mismatches.lock();
                kept.push_back(m.clone());
                while kept.len() > MISMATCHES_KEPT {
                    kept.pop_front();
                }
            }
            // The venue's first difference is logged and the service raises
            // its note; later ones are counted and kept.
            if venue.mismatched.swap(true, Ordering::AcqRel) {
                tracing::debug!(target: "evm", "{}: {}", m.venue, m.describe());
            } else {
                tracing::warn!(target: "evm", "{}: {}", m.venue, m.describe());
                (evm.on_mismatch)(&m);
            }
        });
    }
}

#[cfg(test)]
impl Evm {
    /// The calls a venue keeps the last run of, with what each read if it
    /// was answered.
    pub(crate) fn cached(&self, venue: &str) -> HashMap<CallSpec, Option<Vec<(Key, Seen)>>> {
        let venue = self.venue(venue);
        let cache = venue.cache.lock();
        cache.iter().map(|(c, e)| (c.clone(), e.answer.as_ref().map(|a| a.reads.clone()))).collect()
    }
}

/// Why a pass left reads without an answer: its batch's `NotReady`.
#[derive(Default)]
struct Unanswered {
    /// Reads of state the mirror doesn't follow over the view yet.
    warming: usize,
    /// Reads that failed, and the first one's reason.
    failed: usize,
    first_failure: Option<String>,
}

impl Unanswered {
    fn fail(&mut self, why: String) {
        self.failed += 1;
        self.first_failure.get_or_insert(why);
    }

    /// Every answer, or why some are missing (each counted `unserved`);
    /// those neither warming nor failed were cut short by a stop.
    fn finish<T>(self, out: Vec<Option<T>>, stats: &VenueStats, block: u64) -> Result<Vec<T>, String> {
        let missing = out.iter().filter(|o| o.is_none()).count();
        if missing == 0 {
            return Ok(out.into_iter().flatten().collect());
        }
        stats.unserved.fetch_add(missing as u64, Ordering::Relaxed);
        let mut parts = Vec::new();
        if self.warming > 0 {
            parts.push(format!("{} read state it doesn't follow yet", self.warming));
        }
        if let Some(first) = &self.first_failure {
            parts.push(format!("{} failed: {first}", self.failed));
        }
        let cut = missing.saturating_sub(self.warming + self.failed);
        if cut > 0 {
            parts.push(format!("{cut} cut short"));
        }
        let mirror = if self.warming > 0 { "state mirror warming" } else { "state mirror" };
        Err(format!("{mirror} at block {block}: {missing} of {} read(s) unanswered ({})", out.len(), parts.join("; ")))
    }
}

/// Reads answered in process that a shadow check asks the node too, with
/// our answers.
enum Shadow {
    Calls(Vec<CallSpec>, Vec<CallOutcome>),
    Slots(Vec<([u8; 20], [u8; 32])>, Vec<[u8; 32]>),
}

/// One read the node answered otherwise.
struct Difference {
    to: [u8; 20],
    read: String,
    ours: String,
    theirs: String,
}

impl Shadow {
    /// How many reads the node answered too, and those it answered
    /// otherwise; `None` if it failed the batch.
    async fn compare(self, node: &dyn CallExecutor, block: BlockRef) -> Option<(usize, Vec<Difference>)> {
        match self {
            Shadow::Calls(calls, ours) => {
                let theirs = node.call_batch(&calls, block).await.ok()?;
                let differ = calls
                    .iter()
                    .zip(ours.iter().zip(&theirs))
                    .filter(|(_, (o, t))| differs(o, t))
                    .map(|(c, (o, t))| Difference {
                        to: c.to,
                        read: format!("call {}", hex::encode_prefixed(&c.data[..c.data.len().min(4)])),
                        ours: describe(o),
                        theirs: describe(t),
                    })
                    .collect();
                Some((calls.len(), differ))
            }
            Shadow::Slots(reads, ours) => {
                let theirs = node.storage_batch(&reads, block).await.ok()?;
                // A read the node failed has nothing to compare.
                let differ = reads
                    .iter()
                    .zip(ours.iter().zip(&theirs))
                    .filter_map(|((to, slot), (o, t))| Some((to, slot, o, t.as_ref().ok()?)))
                    .filter(|(_, _, o, t)| o != t)
                    .map(|(to, slot, o, t)| Difference {
                        to: *to,
                        read: format!("slot {:#x}", U256::from_be_bytes(*slot)),
                        ours: format!("held {}", hex::encode_prefixed(o)),
                        theirs: format!("held {}", hex::encode_prefixed(t)),
                    })
                    .collect();
                Some((reads.len(), differ))
            }
        }
    }
}

/// Whether two answers to one call differ in what a quote is made of. Ours
/// are all compared: a failed read or EVM error leaves a batch unanswered,
/// so the only error answered in process is running out of gas. The node's
/// errors carry no data to compare (a revert it words its own way, a read
/// it failed), except running out of gas, which is an answer too.
fn differs(ours: &CallOutcome, theirs: &CallOutcome) -> bool {
    let unanswered = matches!(theirs, CallOutcome::Error(e) if !e.contains("out of gas"));
    !unanswered && ours != theirs
}

fn describe(o: &CallOutcome) -> String {
    let data = |d: &[u8]| {
        let shown = hex::encode_prefixed(&d[..d.len().min(36)]);
        if d.len() > 36 {
            format!("{shown}… ({} bytes)", d.len())
        } else {
            shown
        }
    };
    match o {
        CallOutcome::Return(d) => format!("returned {}", data(d)),
        CallOutcome::Revert(d) => format!("reverted {}", data(d)),
        CallOutcome::Error(e) => format!("failed: {e}"),
    }
}

/// Whose batches an executor runs: a venue's quotes, the quotes a frame
/// waits for, or its depth passes.
#[derive(Clone, Copy)]
enum Lane {
    Quote,
    Watched,
    Depth,
}

/// How a batch's first part (`Evm::start`) ended.
enum Step {
    Answered(Vec<CallOutcome>),
    /// Too many calls to run for the fast threads: the bulk threads run
    /// them.
    Bulk(Box<Plan>),
}

/// A batch between its look-up of last answers and its calls' run.
struct Plan {
    view: View,
    setup: Setup,
    calls: Vec<CallSpec>,
    out: Vec<Option<CallOutcome>>,
    why: Unanswered,
    /// The calls that run.
    todo: Vec<usize>,
    /// Followed keys of theirs the base doesn't hold yet: read at once
    /// before they run.
    prefetch: Vec<Key>,
}

/// One venue's reads, in process: its quotes', or its depth passes'.
pub struct EvmExecutor {
    evm: Arc<Evm>,
    venue: Arc<VenueState>,
    lane: Lane,
}

impl EvmExecutor {
    /// Runs `job`, which answers `reads` reads, on a thread of `pool`. What
    /// it can't answer, a panic, or the service stopping fails the batch
    /// `NotReady`. Dropping the future (a quote deadline) tells the job to
    /// stop.
    async fn on_pool<T: Send + 'static>(
        &self,
        pool: &Pool,
        reads: usize,
        job: impl FnOnce(Stop) -> Result<T, String> + Send + 'static,
    ) -> Result<T, VenueError> {
        let unserved = |why: &str| {
            self.venue.stats.unserved.fetch_add(reads as u64, Ordering::Relaxed);
            VenueError::NotReady(why.into())
        };
        if self.evm.stopping.load(Ordering::Acquire) {
            return Err(unserved("in-process quoting is stopping"));
        }
        let dropped = Arc::new(AtomicBool::new(false));
        let _tell = OnDrop(&dropped, true);
        let stop = Stop { dropped: dropped.clone(), stopping: self.evm.stopping.clone() };
        let evm = self.evm.clone();
        let (tx, rx) = tokio::sync::oneshot::channel();
        evm.passes.fetch_add(1, Ordering::AcqRel);
        pool.threads.spawn(move || {
            let done = std::panic::catch_unwind(AssertUnwindSafe(|| job(stop)));
            evm.passes.fetch_sub(1, Ordering::AcqRel);
            let _ = tx.send(done);
        });
        match rx.await {
            Ok(Ok(answered)) => answered.map_err(VenueError::NotReady),
            Ok(Err(_)) => {
                tracing::error!(target: "evm", "{}: in-process execution panicked", self.venue.id);
                Err(unserved("in-process execution panicked"))
            }
            Err(_) => Err(unserved("in-process execution ended without an answer")),
        }
    }
}

#[async_trait]
impl CallExecutor for EvmExecutor {
    async fn call_batch(&self, calls: &[CallSpec], block: BlockRef) -> Result<Vec<CallOutcome>, VenueError> {
        if calls.is_empty() {
            return Ok(Vec::new());
        }
        let (evm, venue, owned, lane) = (self.evm.clone(), self.venue.clone(), calls.to_vec(), self.lane);
        let pool = self.evm.pool(lane);
        let step = self.on_pool(pool, calls.len(), move |stop| evm.start(lane, &venue, owned, &block, stop)).await?;
        let out = match step {
            Step::Answered(out) => out,
            // Not waited for on a fast thread: that thread would run other
            // batches meanwhile, and return this one's answer only once
            // they ended.
            Step::Bulk(plan) => {
                let (evm, venue) = (self.evm.clone(), self.venue.clone());
                self.on_pool(self.evm.bulk(), calls.len(), move |stop| evm.finish(evm.bulk(), &venue, *plan, stop))
                    .await?
            }
        };
        if self.evm.sampled() {
            self.evm.shadow(&self.venue, Shadow::Calls(calls.to_vec(), out.clone()), block);
        }
        Ok(out)
    }

    async fn storage_batch(
        &self,
        reads: &[([u8; 20], [u8; 32])],
        block: BlockRef,
    ) -> Result<Vec<Result<[u8; 32], String>>, VenueError> {
        if reads.is_empty() {
            return Ok(Vec::new());
        }
        let (evm, venue, owned) = (self.evm.clone(), self.venue.clone(), reads.to_vec());
        let pool = self.evm.pool(self.lane);
        let words = self.on_pool(pool, reads.len(), move |stop| evm.slots(&venue, &owned, &block, stop)).await?;
        if self.evm.sampled() {
            self.evm.shadow(&self.venue, Shadow::Slots(reads.to_vec(), words.clone()), block);
        }
        Ok(words.into_iter().map(Ok).collect())
    }

    fn label(&self) -> &str {
        "evm"
    }
}

/// What every call of a batch runs with: its block's hardfork and fields,
/// under `eth_call`'s rules.
struct Setup {
    spec: MonadHardfork,
    version: Version,
    block: MonadBlockEnv,
}

impl Setup {
    fn new(view: &View) -> Self {
        let env = &view.env;
        let spec = MonadHardfork::from_chain_and_timestamp(MONAD_MAINNET_CHAIN_ID, env.timestamp).unwrap_or_default();
        let mut version = MonadEvmFactory.version(spec, MONAD_MAINNET_CHAIN_ID);
        // A read: the caller is neither checked nor charged (any nonce, any
        // balance, code or not), the block's gas limit doesn't bind it, and
        // its logs are never looked at.
        for f in [
            EvmFeatures::NONCE_CHECK,
            EvmFeatures::BALANCE_CHECK,
            EvmFeatures::BALANCE_TOP_UP,
            EvmFeatures::EIP3607,
            EvmFeatures::BASE_FEE_CHECK,
            EvmFeatures::PRIORITY_FEE_CHECK,
            EvmFeatures::BLOB_BASE_FEE_CHECK,
            EvmFeatures::BLOCK_GAS_LIMIT_CHECK,
            EvmFeatures::FEE_CHARGE,
            EvmFeatures::LOG_COLLECTION,
        ] {
            version.features.remove(f);
        }
        let block = MonadBlockEnv {
            number: U256::from(env.number),
            beneficiary: Address::from(env.beneficiary),
            timestamp: U256::from(env.timestamp),
            gas_limit: U256::from(env.gas_limit),
            // monad-rpc runs a call without a gas price at base fee zero
            // (BASEFEE and GASPRICE read 0), as geth does.
            basefee: U256::ZERO,
            prevrandao: U256::from_be_bytes(env.prev_randao),
            ..Default::default()
        };
        Self { spec, version, block }
    }
}

/// How one call's run ended.
enum Ran {
    Answer(CallOutcome),
    /// It read state the mirror doesn't follow yet: no answer.
    Cold,
    /// A read failed, or the EVM couldn't run it: no answer.
    Failed(String),
    /// Its pass was told to stop (`Stop`) before it ended.
    Stopped,
}

/// Whether a pass should stop: nobody waits for its answers any more (a
/// quote deadline dropped the future), or the service is stopping. Checked
/// before each call and each read of state, so such a pass frees its thread
/// within one read of the node.
#[derive(Clone)]
struct Stop {
    dropped: Arc<AtomicBool>,
    stopping: Arc<AtomicBool>,
}

impl Stop {
    fn now(&self) -> bool {
        self.dropped.load(Ordering::Relaxed) || self.stopping.load(Ordering::Relaxed)
    }
}

/// Stores a value in a flag when dropped, whatever ends its scope.
struct OnDrop<'a>(&'a AtomicBool, bool);

impl Drop for OnDrop<'_> {
    fn drop(&mut self) {
        self.0.store(self.1, Ordering::Release);
    }
}

/// A venue's right to read state the mirror doesn't follow, each read a
/// wait on the node: a pass takes it at its first such read and holds it to
/// its end. A call of another pass that reads such state meanwhile (a quote
/// job and a depth pass at one block, or a pass past its deadline) ends
/// there without an answer, so two passes never wait on the same reads; it
/// finds the rest on a later run.
struct Warming {
    venue: Arc<VenueState>,
    held: Mutex<Option<bool>>,
}

impl Warming {
    fn new(venue: Arc<VenueState>) -> Self {
        Self { venue, held: Mutex::new(None) }
    }

    /// Whether the pass holds the right, taking it if no pass does.
    fn take(&self) -> bool {
        *self.held.lock().get_or_insert_with(|| !self.venue.warming.swap(true, Ordering::AcqRel))
    }
}

impl Drop for Warming {
    fn drop(&mut self) {
        if *self.held.get_mut() == Some(true) {
            self.venue.warming.store(false, Ordering::Release);
        }
    }
}

/// What every call of one pass runs with. The EVM threads' hosts each
/// hold it for one call at a time (`Reads::pass`), and nothing holds it
/// once the pass ends: its `Warming` is released then.
struct Pass {
    view: View,
    setup: Setup,
    stop: Stop,
    warming: Warming,
}

thread_local! {
    /// This EVM thread's host, kept from call to call.
    static WORKER: Cell<Option<Box<Worker>>> = const { Cell::new(None) };
}

/// One call, as `eth_call` runs it: from `spec.from` (origin and caller,
/// the zero address by default) with its own gas limit, on this thread's
/// host, so every key it reads reaches the log.
fn execute(pass: &Arc<Pass>, spec: &CallSpec) -> (Ran, Log, u8) {
    WORKER.with(|slot| {
        // Out of its slot for the call: a call that panics drops the host
        // with whatever it left in it, and the thread's next call makes
        // another.
        let mut worker =
            slot.take().filter(|w| w.spec == pass.setup.spec).unwrap_or_else(|| Box::new(Worker::new(&pass.setup)));
        let ran = worker.call(pass, spec);
        slot.set(Some(worker));
        ran
    })
}

/// An EVM thread's host. Made per call, a host cost each call its own
/// allocations (the interpreter's frames, the precompiles' and
/// transactions' tables, the state's maps); kept, it runs each call as a
/// new host would: the transaction's state is discarded after each, and
/// what the host cached of the state is forgotten before the next but code
/// (`call`). Its frames keep the memory they grew to, which Monad caps at
/// 8 MiB a transaction.
struct Worker {
    host: MonadHost<'static>,
    /// The hardfork it runs (its version follows from it).
    spec: MonadHardfork,
}

impl Worker {
    fn new(setup: &Setup) -> Self {
        let db = Db::new(Reads::default());
        Self { host: MonadEvmFactory.create_evm(setup.spec, setup.version, setup.block, db), spec: setup.spec }
    }

    fn reads(&mut self) -> &mut Reads {
        self.host.database_as_mut::<Db<Reads>>().expect("an EVM thread's host reads through `Reads`").inner_mut()
    }

    fn call(&mut self, pass: &Arc<Pass>, spec: &CallSpec) -> (Ran, Log, u8) {
        let mut probe = EnvProbe::default();
        let tx = Recovered::new_unchecked(
            MonadTxEnvelope::Legacy(TxLegacy {
                chain_id: Some(MONAD_MAINNET_CHAIN_ID),
                gas_limit: spec.gas_limit,
                to: TxKind::Call(Address::from(spec.to)),
                input: Bytes::copy_from_slice(&spec.data),
                ..Default::default()
            }),
            Address::from(spec.from.unwrap_or_default()),
        );
        self.host.set_block(pass.setup.block);
        // Accounts and slots the last call read would be served without
        // reaching `Reads`, and so without being logged; code is the same
        // wherever its hash is.
        let cache = &mut self.host.overlay_db_mut().cache;
        if cache.contracts.len() > CODE_KEPT {
            *cache = Default::default();
        } else {
            cache.accounts.clear();
            cache.storage.clear();
            cache.block_hashes.clear();
        }
        self.reads().begin(pass);
        let result = self.host.transact_with_inspector(&tx, &mut probe).map(|executed| executed.discard());
        let log = self.reads().end();
        let ran = match (&log.failed, log.cold.is_empty(), result) {
            _ if log.stopped => Ran::Stopped,
            (Some(why), _, _) => Ran::Failed(why.clone()),
            (None, false, _) => Ran::Cold,
            (None, true, Ok(r)) => outcome(r.stop, r.output),
            (None, true, Err(e)) => Ran::Failed(e.to_string()),
        };
        (ran, log, probe.0)
    }
}

/// The answer monad-rpc gives for how a call stopped.
fn outcome(stop: InstrStop, output: Bytes) -> Ran {
    if stop.is_success() {
        Ran::Answer(CallOutcome::Return(output.to_vec()))
    } else if stop.is_revert() {
        Ran::Answer(CallOutcome::Revert(output.to_vec()))
    } else if stop.is_out_of_gas() {
        // An error without data, not a revert.
        Ran::Answer(CallOutcome::Error(
            RpcError::Rpc { code: -32603, message: "out of gas".into(), data: None }.to_string(),
        ))
    } else if stop.is_fatal() {
        Ran::Failed("the EVM's host failed".into())
    } else {
        // Any other halt (an invalid opcode, a bad jump) is a bare
        // `execution reverted`.
        Ran::Answer(CallOutcome::Revert(Vec::new()))
    }
}

/// The block fields a call read: its answer holds at another block only
/// where those are the same.
#[derive(Default)]
struct EnvProbe(u8);

impl EnvProbe {
    const TIMESTAMP: u8 = 1;
    /// NUMBER or BLOCKHASH: the answer holds at its own block only.
    const BLOCK: u8 = 2;
    const COINBASE: u8 = 4;
    const PREVRANDAO: u8 = 8;
    const GASLIMIT: u8 = 16;
}

impl Inspector<MonadEvmTypes> for EnvProbe {
    fn inspector_config(&self) -> InspectorConfig {
        let steps = [op::TIMESTAMP, op::NUMBER, op::BLOCKHASH, op::COINBASE, op::DIFFICULTY, op::GASLIMIT];
        InspectorConfig::without_steps().with_steps(steps.into_iter().collect())
    }

    fn step(&mut self, interp: &mut Interpreter<'_, '_, MonadEvmTypes>) {
        self.0 |= match interp.opcode() {
            op::TIMESTAMP => Self::TIMESTAMP,
            op::NUMBER | op::BLOCKHASH => Self::BLOCK,
            op::COINBASE => Self::COINBASE,
            op::DIFFICULTY => Self::PREVRANDAO,
            op::GASLIMIT => Self::GASLIMIT,
            _ => 0,
        };
    }
}

/// What a call read.
#[derive(Default)]
struct Log {
    /// Every account and slot, with what it held, in order.
    reads: Vec<(Key, Seen)>,
    /// Those the mirror doesn't follow yet (read from the node at the block).
    cold: Vec<Key>,
    /// Why a read failed, if one did: the call's answer isn't used then,
    /// even if the contract caught the failure.
    failed: Option<String>,
    /// A read was refused because the pass was told to stop.
    stopped: bool,
}

#[derive(Debug)]
struct ReadFailed(String);

impl std::fmt::Display for ReadFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ReadFailed {}

impl Log {
    fn fail(&mut self, why: String) -> ReadFailed {
        self.failed.get_or_insert_with(|| why.clone());
        ReadFailed(why)
    }

    /// Before each read that may wait on the node.
    fn go_on(&mut self, pass: &Pass) -> Result<(), ReadFailed> {
        if pass.stop.now() {
            self.stopped = true;
            return Err(ReadFailed("stopped".into()));
        }
        Ok(())
    }

    /// A key the mirror doesn't follow: logged, and read at the block if the
    /// pass may wait on such reads (`Warming`); else the call ends here,
    /// cold.
    fn cold(&mut self, pass: &Pass, key: Key) -> Result<(), ReadFailed> {
        self.cold.push(key);
        if pass.warming.take() {
            Ok(())
        } else {
            Err(ReadFailed("another pass of the venue reads unfollowed state".into()))
        }
    }
}

/// An EVM thread's state: the pass's view while a call runs, every read
/// logged, and what the thread read of the view for its other calls.
#[derive(Default)]
struct Reads {
    /// The running call's pass: held from `begin` to `end` only.
    pass: Option<Arc<Pass>>,
    log: Log,
    local: Local,
}

/// What an EVM thread read of one view (`View::id`), served to its other
/// calls of the view without the mirror's lock: a batch's calls read mostly
/// the same accounts and slots. Only what the mirror follows over the view,
/// which holds the same for the view's whole life; a read of the node for
/// a call still warming stays the view's own (`View::unfollowed_storage`).
/// Code is kept across views: it is the same wherever its hash is.
#[derive(Default)]
struct Local {
    view: u64,
    accounts: HashMap<Address, Option<Header>>,
    slots: HashMap<(Address, U256), U256>,
    code: HashMap<B256, Bytecode>,
}

impl Local {
    fn forget(&mut self) {
        self.accounts.clear();
        self.slots.clear();
    }

    fn keep_code(&mut self, hash: B256, code: &Bytecode) {
        if self.code.len() >= CODE_KEPT {
            self.code.clear();
        }
        self.code.insert(hash, code.clone());
    }
}

impl Reads {
    fn begin(&mut self, pass: &Arc<Pass>) {
        if self.local.view != pass.view.id {
            self.local.forget();
            self.local.view = pass.view.id;
        }
        self.pass = Some(pass.clone());
        self.log = Log::default();
    }

    /// The call's log. A call left without an answer (state not followed
    /// yet, a failed read) leaves nothing for the next: they read the
    /// mirror again, as if they ran on a thread of their own.
    fn end(&mut self) -> Log {
        self.pass = None;
        let log = std::mem::take(&mut self.log);
        if !log.cold.is_empty() || log.failed.is_some() {
            self.local.forget();
        }
        log
    }
}

/// Only while a call runs (`Reads::begin`).
fn running(pass: &Option<Arc<Pass>>) -> Result<&Pass, ReadFailed> {
    pass.as_deref().ok_or_else(|| ReadFailed("a read outside a call".into()))
}

impl Database for Reads {
    type Error = ReadFailed;

    fn get_account(&mut self, address: &Address) -> Result<Option<AccountInfo>, ReadFailed> {
        let Reads { pass, log, local } = self;
        let pass = running(pass)?;
        log.go_on(pass)?;
        let view = &pass.view;
        let header = match local.accounts.get(address) {
            Some(h) => *h,
            None => match view.account(*address) {
                Ok(h) => *local.accounts.entry(*address).or_insert(h),
                Err(Miss::Cold(key)) => {
                    log.cold(pass, key)?;
                    view.unfollowed_account(*address).map_err(|e| log.fail(e))?
                }
                Err(Miss::Failed(e)) => return Err(log.fail(e)),
            },
        };
        log.reads.push((Key::Account(*address), Seen::Account(header)));
        let Some(h) = header else { return Ok(None) };
        let code = match local.code.get(&h.code_hash) {
            Some(c) => c.clone(),
            None => {
                let c = view.code(*address, &h).map_err(|e| log.fail(e))?;
                local.keep_code(h.code_hash, &c);
                c
            }
        };
        Ok(Some(AccountInfo::new(h.balance, h.nonce, h.code_hash, Some(code))))
    }

    fn get_code_by_hash(&mut self, code_hash: &B256) -> Result<Bytecode, ReadFailed> {
        let Reads { pass, log, local } = self;
        if let Some(c) = local.code.get(code_hash) {
            return Ok(c.clone());
        }
        let code = running(pass)?
            .view
            .code_by_hash(code_hash)
            .ok_or_else(|| log.fail(format!("no code known by hash {code_hash}")))?;
        local.keep_code(*code_hash, &code);
        Ok(code)
    }

    fn get_storage(&mut self, address: &Address, key: &U256) -> Result<U256, ReadFailed> {
        let Reads { pass, log, local } = self;
        let pass = running(pass)?;
        log.go_on(pass)?;
        let view = &pass.view;
        let value = match local.slots.get(&(*address, *key)) {
            Some(v) => *v,
            None => match view.storage(*address, *key) {
                Ok(v) => *local.slots.entry((*address, *key)).or_insert(v),
                Err(Miss::Cold(k)) => {
                    log.cold(pass, k)?;
                    view.unfollowed_storage(*address, *key).map_err(|e| log.fail(e))?
                }
                Err(Miss::Failed(e)) => return Err(log.fail(e)),
            },
        };
        log.reads.push((Key::Slot(*address, *key), Seen::Slot(value)));
        Ok(value)
    }

    fn get_block_hash(&mut self, number: &U256) -> Result<B256, ReadFailed> {
        let Reads { pass, log, .. } = self;
        let view = &running(pass)?.view;
        let n = u64::try_from(*number).map_err(|_| log.fail(format!("block {number}")))?;
        view.block_hash(n).map_err(|e| log.fail(e))
    }
}
