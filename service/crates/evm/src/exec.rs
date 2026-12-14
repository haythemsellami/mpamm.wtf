//! `EvmExecutor`: a venue's quote reads run on `monad-evm2` over the state
//! mirror, as monad-rpc's `eth_call` runs them, on a pool of threads of
//! their own so the EVM never holds up the async runtime.
//!
//! - The node answers every call the mirror can't serve whole: no view of
//!   its block (not seeded yet, invalidated, a proposal it never got), a
//!   read that failed, or state the mirror doesn't follow yet. A call that
//!   reads unfollowed state runs to its end on reads of the node at its
//!   block, so one pass finds everything it reads, and that state is
//!   followed from then on.
//! - A call whose reads, and the block fields it read, are what they were
//!   on its last run reuses that run's answer.
//! - A sample of batches is answered by the node too and compared call by
//!   call; a venue whose answers differ goes back to the node until a
//!   restart.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    panic::AssertUnwindSafe,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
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
    MonadBlockEnv, MonadEvmFactory, MonadEvmTypes, MonadHardfork, MonadTxEnvelope, MONAD_MAINNET_CHAIN_ID,
};
use mpamm_chain::RpcError;
use mpamm_core::{BlockRef, CallExecutor, CallOutcome, CallSpec, VenueError};
use mpamm_ring::BlockEnv;
use parking_lot::Mutex;
use rayon::prelude::*;
use serde::Serialize;

use crate::mirror::{Key, MirrorView, Miss, Seen, StateMirror, View};

/// An answer not asked for again within this many blocks is dropped (a
/// depth grid nobody watches any more).
const CACHE_BLOCKS: u64 = 64;
/// Shadow differences kept for the health endpoint.
const MISMATCHES_KEPT: usize = 20;
/// Each EVM thread's stack: evm2 runs a nested call on the native stack.
const STACK_BYTES: usize = 16 << 20;

pub struct EvmConfig {
    pub threads: usize,
    /// The fraction of in-process batches the node answers too (0 to 1).
    pub shadow_sample: f64,
}

/// What every venue routed in process shares: the mirror, the node, and the
/// threads.
pub struct Evm {
    mirror: Arc<StateMirror>,
    /// The local node: what answers whatever the mirror can't, a demoted
    /// venue, and the shadow checks.
    node: Arc<dyn CallExecutor>,
    pool: rayon::ThreadPool,
    threads: usize,
    shadow_sample: f64,
    shadow_seq: AtomicU64,
    venues: Mutex<Vec<Arc<VenueState>>>,
    mismatches: Mutex<VecDeque<Mismatch>>,
    on_demote: Box<dyn Fn(&Mismatch) + Send + Sync>,
}

/// A call whose in-process answer differed from the node's.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Mismatch {
    pub venue: String,
    pub block: u64,
    pub block_hash: String,
    pub to: String,
    pub selector: String,
    pub evm: String,
    pub node: String,
    /// Calls of the batch that differed.
    pub calls: usize,
}

impl Mismatch {
    pub fn describe(&self) -> String {
        format!(
            "block {} call {} to {}: in process {}, the node {} ({} call(s) of the batch differ); quotes read the \
             node until a restart",
            self.block, self.selector, self.to, self.evm, self.node, self.calls
        )
    }
}

#[derive(Default)]
struct VenueStats {
    executed: AtomicU64,
    reused: AtomicU64,
    by_node: AtomicU64,
    cold: AtomicU64,
    shadowed: AtomicU64,
    mismatched: AtomicU64,
}

struct VenueState {
    id: String,
    /// Sent back to the node: its answers differed from the node's.
    demoted: AtomicBool,
    cache: Mutex<HashMap<CallSpec, Entry>>,
    stats: VenueStats,
}

/// What the last run of a call left.
struct Entry {
    /// Every key it read: read at once before its next run.
    keys: Vec<Key>,
    /// Its answer, if it ran in process, and what the answer depends on.
    answer: Option<Answer>,
    /// The block it was last asked at.
    used: u64,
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
    /// Whether the call would answer the same at `view`: every key it read
    /// holds what it read, and every block field it read is the same.
    fn holds(&self, view: &View, spec: MonadHardfork, now: &HashMap<Key, Seen>) -> bool {
        let (was, is, used) = (&self.env, &view.env, |f: u8| self.env_use & f != 0);
        spec == self.spec
            && (!used(EnvProbe::TIMESTAMP) || was.timestamp == is.timestamp)
            && (!used(EnvProbe::BLOCK) || (was.number == is.number && self.hash == view.hash))
            && (!used(EnvProbe::COINBASE) || was.beneficiary == is.beneficiary)
            && (!used(EnvProbe::PREVRANDAO) || was.prev_randao == is.prev_randao)
            && (!used(EnvProbe::GASLIMIT) || was.gas_limit == is.gas_limit)
            && self.reads.iter().all(|(k, v)| now.get(k) == Some(v))
    }
}

/// Per venue, on the health endpoint.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VenueView {
    pub venue: String,
    pub demoted: bool,
    /// Calls answered in process: run, or a run's answer reused.
    pub executed: u64,
    pub reused: u64,
    /// Calls the node answered: no view of their block, state not followed
    /// yet (`cold` of them found some), or a failed read.
    pub by_node: u64,
    pub cold: u64,
    /// Calls the shadow check compared, and those that differed.
    pub shadowed: u64,
    pub mismatched: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EvmView {
    pub threads: usize,
    pub shadow_sample: f64,
    pub mirror: MirrorView,
    pub venues: Vec<VenueView>,
    /// The latest shadow differences, oldest first.
    pub mismatches: Vec<Mismatch>,
}

impl Evm {
    /// `on_demote` is told of the difference that sends a venue back to the
    /// node.
    pub fn new(
        mirror: Arc<StateMirror>,
        node: Arc<dyn CallExecutor>,
        config: EvmConfig,
        on_demote: impl Fn(&Mismatch) + Send + Sync + 'static,
    ) -> Arc<Self> {
        let threads = config.threads.max(1);
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .thread_name(|i| format!("evm-{i}"))
            .stack_size(STACK_BYTES)
            .panic_handler(|_| tracing::error!(target: "evm", "an EVM thread panicked"))
            .build()
            .expect("EVM thread pool");
        Arc::new(Self {
            mirror,
            node,
            pool,
            threads,
            shadow_sample: config.shadow_sample.clamp(0.0, 1.0),
            shadow_seq: AtomicU64::new(0),
            venues: Mutex::new(Vec::new()),
            mismatches: Mutex::new(VecDeque::new()),
            on_demote: Box::new(on_demote),
        })
    }

    pub fn mirror(&self) -> &Arc<StateMirror> {
        &self.mirror
    }

    /// The executor of one venue's reads.
    pub fn executor(self: &Arc<Self>, venue: &str) -> Arc<EvmExecutor> {
        let state = Arc::new(VenueState {
            id: venue.to_string(),
            demoted: AtomicBool::new(false),
            cache: Mutex::new(HashMap::new()),
            stats: VenueStats::default(),
        });
        self.venues.lock().push(state.clone());
        Arc::new(EvmExecutor { evm: self.clone(), venue: state })
    }

    /// Venues sent back to the node, with the difference that did it.
    pub fn demoted(&self) -> Vec<(String, Option<Mismatch>)> {
        let mismatches: Vec<Mismatch> = self.mismatches.lock().iter().cloned().collect();
        let venues = self.venues.lock().clone();
        venues
            .iter()
            .filter(|v| v.demoted.load(Ordering::Acquire))
            .map(|v| (v.id.clone(), mismatches.iter().find(|m| m.venue == v.id).cloned()))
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
                demoted: v.demoted.load(Ordering::Acquire),
                executed: load(&v.stats.executed),
                reused: load(&v.stats.reused),
                by_node: load(&v.stats.by_node),
                cold: load(&v.stats.cold),
                shadowed: load(&v.stats.shadowed),
                mismatched: load(&v.stats.mismatched),
            })
            .collect();
        EvmView {
            threads: self.threads,
            shadow_sample: self.shadow_sample,
            mirror: self.mirror.view_stats(),
            venues,
            mismatches,
        }
    }

    /// Whether the node answers this batch too: the given fraction of
    /// batches, spread evenly (a Weyl sequence).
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

    /// One batch on an EVM thread: each call's answer, or `None` where the
    /// node must answer.
    fn run(&self, venue: &VenueState, calls: &[CallSpec], block: &BlockRef) -> Vec<Option<CallOutcome>> {
        let stats = &venue.stats;
        let mut out: Vec<Option<CallOutcome>> = vec![None; calls.len()];
        let Some(view) = self.mirror.view(block) else {
            stats.by_node.fetch_add(calls.len() as u64, Ordering::Relaxed);
            return out;
        };
        let setup = Setup::new(&view);
        let mut todo: Vec<usize> = Vec::new();
        let mut prefetch: HashSet<Key> = HashSet::new();
        {
            let mut cache = venue.cache.lock();
            let keys = calls
                .iter()
                .filter_map(|c| cache.get(c)?.answer.as_ref())
                .flat_map(|a| a.reads.iter().map(|(k, _)| *k))
                .collect::<HashSet<Key>>();
            let now = view.peek_all(keys);
            for (i, call) in calls.iter().enumerate() {
                let Some(e) = cache.get_mut(call) else {
                    todo.push(i);
                    continue;
                };
                e.used = view.number;
                if let Some(a) = e.answer.as_ref().filter(|a| a.holds(&view, setup.spec, &now)) {
                    out[i] = Some(a.outcome.clone());
                    stats.reused.fetch_add(1, Ordering::Relaxed);
                } else if view.covers(&e.keys) {
                    prefetch.extend(e.keys.iter().copied());
                    todo.push(i);
                } else {
                    // Still warming: its state is followed from a block the
                    // view doesn't reach yet.
                    stats.by_node.fetch_add(1, Ordering::Relaxed);
                }
            }
        }
        view.prefetch(&prefetch.into_iter().collect::<Vec<_>>());
        let ran: Vec<(usize, Ran, Log, u8)> = todo
            .par_iter()
            .map(|&i| {
                let (ran, log, env_use) = execute(&view, &setup, &calls[i]);
                (i, ran, log, env_use)
            })
            .collect();
        let mut cold: Vec<Key> = Vec::new();
        let mut cache = venue.cache.lock();
        for (i, ran, log, env_use) in ran {
            let mut seen = HashSet::new();
            let keys: Vec<Key> = log.reads.iter().map(|(k, _)| *k).filter(|k| seen.insert(*k)).collect();
            // Whatever ended the run, what it found unfollowed is followed
            // from now on.
            if !log.cold.is_empty() {
                stats.cold.fetch_add(1, Ordering::Relaxed);
                cold.extend(log.cold);
            }
            let answer = match ran {
                Ran::Answer(outcome) => {
                    out[i] = Some(outcome.clone());
                    stats.executed.fetch_add(1, Ordering::Relaxed);
                    Some(Answer {
                        outcome,
                        reads: log.reads,
                        env_use,
                        env: view.env,
                        hash: view.hash,
                        spec: setup.spec,
                    })
                }
                Ran::Cold => {
                    stats.by_node.fetch_add(1, Ordering::Relaxed);
                    None
                }
                Ran::Failed(why) => {
                    tracing::debug!(target: "evm", "{}: a call at block {} goes to the node: {why}", venue.id, block.number);
                    stats.by_node.fetch_add(1, Ordering::Relaxed);
                    None
                }
            };
            cache.insert(calls[i].clone(), Entry { keys, answer, used: view.number });
        }
        cache.retain(|_, e| e.used + CACHE_BLOCKS >= view.number);
        drop(cache);
        if !cold.is_empty() {
            self.mirror.follow(&cold);
        }
        out
    }

    /// The node answers `calls` at `block` too; a difference sends the venue
    /// back to the node.
    fn shadow(
        self: &Arc<Self>,
        venue: &Arc<VenueState>,
        calls: Vec<CallSpec>,
        ours: Vec<CallOutcome>,
        block: BlockRef,
    ) {
        let (evm, venue) = (self.clone(), venue.clone());
        tokio::spawn(async move {
            let Ok(theirs) = evm.node.call_batch(&calls, block).await else { return };
            venue.stats.shadowed.fetch_add(calls.len() as u64, Ordering::Relaxed);
            let differ: Vec<usize> =
                (0..calls.len()).filter(|&i| theirs.get(i).is_some_and(|t| differs(&ours[i], t))).collect();
            let Some(&i) = differ.first() else { return };
            venue.stats.mismatched.fetch_add(differ.len() as u64, Ordering::Relaxed);
            let m = Mismatch {
                venue: venue.id.clone(),
                block: block.number,
                block_hash: hex::encode_prefixed(block.hash),
                to: hex::encode_prefixed(calls[i].to),
                selector: hex::encode_prefixed(&calls[i].data[..calls[i].data.len().min(4)]),
                evm: describe(&ours[i]),
                node: describe(&theirs[i]),
                calls: differ.len(),
            };
            // The log's copy; the service raises its note on the demotion.
            tracing::info!(target: "evm", "{}: {}", m.venue, m.describe());
            {
                let mut kept = evm.mismatches.lock();
                kept.push_back(m.clone());
                while kept.len() > MISMATCHES_KEPT {
                    kept.pop_front();
                }
            }
            if !venue.demoted.swap(true, Ordering::AcqRel) {
                (evm.on_demote)(&m);
            }
        });
    }
}

/// Whether two answers to one call differ in what a quote is made of. An
/// error on either side (out of gas, a revert the node words its own way, a
/// read that failed) carries no data to compare.
fn differs(ours: &CallOutcome, theirs: &CallOutcome) -> bool {
    !matches!(ours, CallOutcome::Error(_)) && !matches!(theirs, CallOutcome::Error(_)) && ours != theirs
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

/// One venue's reads, in process.
pub struct EvmExecutor {
    evm: Arc<Evm>,
    venue: Arc<VenueState>,
}

impl EvmExecutor {
    pub fn demoted(&self) -> bool {
        self.venue.demoted.load(Ordering::Acquire)
    }

    /// Runs `job` on an EVM thread. A panic there is the node's to answer.
    async fn on_pool<T: Send + 'static>(&self, job: impl FnOnce() -> T + Send + 'static) -> Option<T> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.evm.pool.spawn(move || {
            let _ = tx.send(std::panic::catch_unwind(AssertUnwindSafe(job)));
        });
        match rx.await {
            Ok(Ok(v)) => Some(v),
            Ok(Err(_)) => {
                tracing::error!(target: "evm", "{}: in-process execution panicked; the node answers", self.venue.id);
                None
            }
            Err(_) => None,
        }
    }
}

#[async_trait]
impl CallExecutor for EvmExecutor {
    async fn call_batch(&self, calls: &[CallSpec], block: BlockRef) -> Result<Vec<CallOutcome>, VenueError> {
        if calls.is_empty() {
            return Ok(Vec::new());
        }
        if self.demoted() {
            return self.evm.node.call_batch(calls, block).await;
        }
        let (evm, venue, owned) = (self.evm.clone(), self.venue.clone(), calls.to_vec());
        let mut out =
            self.on_pool(move || evm.run(&venue, &owned, &block)).await.unwrap_or_else(|| vec![None; calls.len()]);
        let served: Vec<usize> = (0..calls.len()).filter(|&i| out[i].is_some()).collect();
        let asked: Vec<usize> = (0..calls.len()).filter(|&i| out[i].is_none()).collect();
        if !served.is_empty() && self.evm.sampled() {
            let ours = served.iter().filter_map(|&i| out[i].clone()).collect();
            let specs = served.iter().map(|&i| calls[i].clone()).collect();
            self.evm.shadow(&self.venue, specs, ours, block);
        }
        if !asked.is_empty() {
            let specs: Vec<CallSpec> = asked.iter().map(|&i| calls[i].clone()).collect();
            let answers = self.evm.node.call_batch(&specs, block).await?;
            for (&i, a) in asked.iter().zip(answers) {
                out[i] = Some(a);
            }
        }
        Ok(out.into_iter().map(|o| o.unwrap_or_else(|| CallOutcome::Error("the node gave no answer".into()))).collect())
    }

    async fn storage_batch(
        &self,
        reads: &[([u8; 20], [u8; 32])],
        block: BlockRef,
    ) -> Result<Vec<Result<[u8; 32], String>>, VenueError> {
        if reads.is_empty() {
            return Ok(Vec::new());
        }
        if self.demoted() {
            return self.evm.node.storage_batch(reads, block).await;
        }
        let (mirror, owned) = (self.evm.mirror.clone(), reads.to_vec());
        let read = move || {
            let Some(view) = mirror.view(&block) else { return vec![None; owned.len()] };
            let mut cold = Vec::new();
            let words = owned
                .iter()
                .map(|(a, k)| match view.storage(Address::from(*a), U256::from_be_bytes(*k)) {
                    Ok(v) => Some(v.to_be_bytes::<32>()),
                    Err(Miss::Cold(key)) => {
                        cold.push(key);
                        None
                    }
                    Err(Miss::Failed(_)) => None,
                })
                .collect();
            if !cold.is_empty() {
                mirror.follow(&cold);
            }
            words
        };
        let mut out = self.on_pool(read).await.unwrap_or_else(|| vec![None; reads.len()]);
        let asked: Vec<usize> = (0..reads.len()).filter(|&i| out[i].is_none()).collect();
        let mut node: HashMap<usize, Result<[u8; 32], String>> = HashMap::new();
        if !asked.is_empty() {
            let specs: Vec<([u8; 20], [u8; 32])> = asked.iter().map(|&i| reads[i]).collect();
            node = asked.iter().copied().zip(self.evm.node.storage_batch(&specs, block).await?).collect();
        }
        Ok((0..reads.len())
            .map(|i| match out[i].take() {
                Some(w) => Ok(w),
                None => node.remove(&i).unwrap_or_else(|| Err("the node gave no answer".into())),
            })
            .collect())
    }

    fn label(&self) -> &str {
        if self.demoted() {
            self.evm.node.label()
        } else {
            "evm"
        }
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
    /// It read state the mirror doesn't follow yet: the node answers.
    Cold,
    /// A read failed, or the EVM couldn't run it: the node answers.
    Failed(String),
}

/// One call, as `eth_call` runs it: from `spec.from` (origin and caller,
/// the zero address by default) with its own gas limit, on a host of its
/// own, so every key it reads reaches the log.
fn execute(view: &View, setup: &Setup, spec: &CallSpec) -> (Ran, Log, u8) {
    let mut log = Log::default();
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
    let result = {
        let db = Db::new(Reads { view, log: &mut log });
        let mut evm = MonadEvmFactory.create_evm(setup.spec, setup.version, setup.block, db);
        evm.transact_with_inspector(&tx, &mut probe).map(|executed| executed.discard())
    };
    let ran = match (&log.failed, log.cold.is_empty(), result) {
        (Some(why), _, _) => Ran::Failed(why.clone()),
        (None, false, _) => Ran::Cold,
        (None, true, Ok(r)) => outcome(r.stop, r.output),
        (None, true, Err(e)) => Ran::Failed(e.to_string()),
    };
    (ran, log, probe.0)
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
}

#[derive(Debug)]
struct ReadFailed(String);

impl std::fmt::Display for ReadFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ReadFailed {}

/// The EVM's state: the view, every read logged.
struct Reads<'v> {
    view: &'v View,
    log: &'v mut Log,
}

impl Reads<'_> {
    fn fail(&mut self, why: String) -> ReadFailed {
        self.log.failed.get_or_insert_with(|| why.clone());
        ReadFailed(why)
    }
}

impl Database for Reads<'_> {
    type Error = ReadFailed;

    fn get_account(&mut self, address: &Address) -> Result<Option<AccountInfo>, ReadFailed> {
        let view = self.view;
        let header = match view.account(*address) {
            Ok(h) => h,
            Err(Miss::Cold(key)) => {
                self.log.cold.push(key);
                view.unfollowed_account(*address).map_err(|e| self.fail(e))?
            }
            Err(Miss::Failed(e)) => return Err(self.fail(e)),
        };
        self.log.reads.push((Key::Account(*address), Seen::Account(header)));
        let Some(h) = header else { return Ok(None) };
        let code = view.code(*address, &h).map_err(|e| self.fail(e))?;
        Ok(Some(AccountInfo::new(h.balance, h.nonce, h.code_hash, Some(code))))
    }

    fn get_code_by_hash(&mut self, code_hash: &B256) -> Result<Bytecode, ReadFailed> {
        let view = self.view;
        view.code_by_hash(code_hash).ok_or_else(|| self.fail(format!("no code known by hash {code_hash}")))
    }

    fn get_storage(&mut self, address: &Address, key: &U256) -> Result<U256, ReadFailed> {
        let view = self.view;
        let value = match view.storage(*address, *key) {
            Ok(v) => v,
            Err(Miss::Cold(k)) => {
                self.log.cold.push(k);
                view.unfollowed_storage(*address, *key).map_err(|e| self.fail(e))?
            }
            Err(Miss::Failed(e)) => return Err(self.fail(e)),
        };
        self.log.reads.push((Key::Slot(*address, *key), Seen::Slot(value)));
        Ok(value)
    }

    fn get_block_hash(&mut self, number: &U256) -> Result<B256, ReadFailed> {
        let view = self.view;
        let n = u64::try_from(*number).map_err(|_| self.fail(format!("block {number}")))?;
        view.block_hash(n).map_err(|e| self.fail(e))
    }
}
