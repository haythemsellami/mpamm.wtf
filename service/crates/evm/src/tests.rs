//! The mirror and the executor against a fake chain: a world per block hash
//! (what the node would read there), proposals and final blocks handed to
//! the mirror as the ring's tracker hands them, each diff holding only what
//! the watch set copied when the block started. Calls run on the real
//! `monad-evm2`, over small hand-assembled contracts.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};

use alloy_primitives::{hex, keccak256, Address, Bytes, B256, U256};
use arc_swap::ArcSwap;
use async_trait::async_trait;
use mpamm_chain::{call_outcome, RpcError};
use mpamm_core::{BlockRef, CallExecutor, CallOutcome, CallSpec, VenueError};
use mpamm_ring::{
    tracker::BlockEnd, AccessAt, AccountChange, Authorization, Block, BlockStart, Executed, MissingReason, Output,
    StateDiff, StateFilter, StorageWrite, WatchSet,
};
use parking_lot::Mutex;

use crate::{mirror::Key, Evm, EvmConfig, EvmExecutor, Fetch, Fetched, Mismatch, StateMirror};

// Contracts.

/// Returns the word in the slot its calldata names.
const SLOT_OF_ARG: &[u8] = &[0x5f, 0x35, 0x54, 0x5f, 0x52, 0x60, 0x20, 0x5f, 0xf3];
/// Returns CALLER, then ORIGIN.
const WHO: &[u8] = &[0x33, 0x5f, 0x52, 0x32, 0x60, 0x20, 0x52, 0x60, 0x40, 0x5f, 0xf3];
/// Returns TIMESTAMP.
const CLOCK: &[u8] = &[0x42, 0x5f, 0x52, 0x60, 0x20, 0x5f, 0xf3];
/// Returns BLOCKHASH(NUMBER - 1).
const PARENT: &[u8] = &[0x60, 0x01, 0x43, 0x03, 0x40, 0x5f, 0x52, 0x60, 0x20, 0x5f, 0xf3];
/// Jumps to itself until out of gas.
const SPIN: &[u8] = &[0x5b, 0x5f, 0x56];
/// INVALID.
const BAD: &[u8] = &[0xfe];
/// STATICCALLs the contract its slot 0 names with its own calldata, and
/// returns the first word of the answer.
const PROXY: &[u8] =
    &[0x36, 0x5f, 0x5f, 0x37, 0x60, 0x20, 0x5f, 0x36, 0x5f, 0x5f, 0x54, 0x5a, 0xfa, 0x50, 0x60, 0x20, 0x5f, 0xf3];
/// Returns its slot 0, then writes 99 to it.
const SWAP: &[u8] = &[0x5f, 0x54, 0x60, 0x63, 0x5f, 0x55, 0x5f, 0x52, 0x60, 0x20, 0x5f, 0xf3];
/// Returns its slot 0, having read NUMBER: its answer holds at its own
/// block only.
const AGED: &[u8] = &[0x5f, 0x54, 0x43, 0x50, 0x5f, 0x52, 0x60, 0x20, 0x5f, 0xf3];
/// Returns the gas left after reading its slot 0 and the balance of account
/// 0x77: a host that remembered either as warm leaves it more.
const GAS_LEFT: &[u8] = &[0x5f, 0x54, 0x50, 0x60, 0x77, 0x31, 0x50, 0x5a, 0x5f, 0x52, 0x60, 0x20, 0x5f, 0xf3];

/// `revert(data)` for data shorter than 256 bytes.
fn reverting(data: &[u8]) -> Vec<u8> {
    let len = u8::try_from(data.len()).unwrap();
    let mut code = vec![0x60, len, 0x60, 10, 0x5f, 0x39, 0x60, len, 0x5f, 0xfd];
    code.extend_from_slice(data);
    code
}

/// `Error(string)` revert data.
fn error_string(reason: &str) -> Vec<u8> {
    let mut d = vec![0x08, 0xc3, 0x79, 0xa0];
    d.extend(word(32));
    d.extend(word(reason.len() as u64));
    let mut text = reason.as_bytes().to_vec();
    text.resize(reason.len().div_ceil(32) * 32, 0);
    d.extend(text);
    d
}

fn word(v: u64) -> [u8; 32] {
    U256::from(v).to_be_bytes()
}

fn a(n: u8) -> Address {
    Address::repeat_byte(n)
}

fn call(to: Address, data: &[u8]) -> CallSpec {
    CallSpec { from: None, to: to.into_array(), data: data.to_vec(), gas_limit: 8_000_000 }
}

fn slot_call(to: Address, slot: u64) -> CallSpec {
    call(to, &word(slot))
}

fn returns(w: impl AsRef<[u8]>) -> CallOutcome {
    CallOutcome::Return(w.as_ref().to_vec())
}

/// What the fake node answers when it isn't told otherwise: never a quote's
/// answer.
fn node_answer() -> CallOutcome {
    returns(b"node")
}

/// The reason a batch the mirror couldn't answer whole gave, which names
/// `cause`.
#[track_caller]
fn not_ready<T: std::fmt::Debug>(r: Result<T, VenueError>, cause: &str) -> String {
    match r {
        Err(VenueError::NotReady(why)) if why.contains(cause) => why,
        other => panic!("expected NotReady naming {cause:?}, got {other:?}"),
    }
}

// The chain.

#[derive(Clone, Default)]
struct World {
    accounts: HashMap<Address, Fetched>,
    storage: HashMap<(Address, U256), U256>,
}

impl World {
    fn deploy(&mut self, at: Address, code: &[u8]) {
        self.accounts.insert(at, Fetched { balance: U256::ZERO, nonce: 1, code: Bytes::copy_from_slice(code) });
    }
}

/// What a read of the chain asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Read {
    Account(Address),
    Slot(Address, U256),
}

#[derive(Default)]
struct Chain {
    worlds: Mutex<HashMap<B256, World>>,
    /// Every read, with the block hash it was pinned to.
    reads: Mutex<Vec<(B256, Read)>>,
    /// Blocks whose accounts the node can't read.
    failing: Mutex<HashSet<B256>>,
    /// How long each read of the node takes.
    pause: Mutex<Duration>,
    /// Reads of the node, each one batch.
    batches: AtomicUsize,
}

impl Chain {
    fn world(&self, at: B256) -> World {
        self.worlds.lock().get(&at).cloned().unwrap_or_default()
    }

    fn wait(&self) {
        let pause = *self.pause.lock();
        if !pause.is_zero() {
            std::thread::sleep(pause);
        }
        self.batches.fetch_add(1, Ordering::Relaxed);
    }
}

impl Fetch for Chain {
    fn accounts(&self, addrs: &[Address], at: B256) -> Result<Vec<Fetched>, String> {
        self.wait();
        if self.failing.lock().contains(&at) {
            return Err("the node can't read that block".into());
        }
        let w = self.worlds.lock().get(&at).cloned().ok_or("no such block")?;
        let mut reads = self.reads.lock();
        Ok(addrs
            .iter()
            .map(|x| {
                reads.push((at, Read::Account(*x)));
                w.accounts.get(x).cloned().unwrap_or(Fetched { balance: U256::ZERO, nonce: 0, code: Bytes::new() })
            })
            .collect())
    }

    fn storage(&self, slots: &[(Address, U256)], at: B256) -> Result<Vec<U256>, String> {
        self.wait();
        let w = self.worlds.lock().get(&at).cloned().ok_or("no such block")?;
        let mut reads = self.reads.lock();
        Ok(slots
            .iter()
            .map(|(x, k)| {
                reads.push((at, Read::Slot(*x, *k)));
                w.storage.get(&(*x, *k)).copied().unwrap_or_default()
            })
            .collect())
    }
}

type Answer = Box<dyn Fn(&World, &CallSpec, &BlockRef) -> CallOutcome + Send + Sync>;

/// The local node: answers what it's asked from the world at the block.
struct Node {
    chain: Arc<Chain>,
    answer: Answer,
    calls: Mutex<Vec<(u64, CallSpec)>>,
    storage_reads: AtomicUsize,
    /// How long it takes to answer.
    delay: Mutex<Duration>,
    /// A height at which it reads every slot one higher.
    skewed: Mutex<Option<u64>>,
}

#[async_trait]
impl CallExecutor for Node {
    async fn call_batch(&self, calls: &[CallSpec], block: BlockRef) -> Result<Vec<CallOutcome>, VenueError> {
        let delay = *self.delay.lock();
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }
        let w = self.chain.world(B256::from(block.hash));
        self.calls.lock().extend(calls.iter().map(|c| (block.number, c.clone())));
        Ok(calls.iter().map(|c| (self.answer)(&w, c, &block)).collect())
    }

    async fn storage_batch(
        &self,
        reads: &[([u8; 20], [u8; 32])],
        block: BlockRef,
    ) -> Result<Vec<Result<[u8; 32], String>>, VenueError> {
        let w = self.chain.world(B256::from(block.hash));
        self.storage_reads.fetch_add(reads.len(), Ordering::Relaxed);
        let skew = U256::from(u8::from(*self.skewed.lock() == Some(block.number)));
        Ok(reads
            .iter()
            .map(|(x, k)| {
                let v = w.storage.get(&(Address::from(*x), U256::from_be_bytes(*k))).copied().unwrap_or_default();
                Ok((v + skew).to_be_bytes())
            })
            .collect())
    }

    fn label(&self) -> &str {
        "local"
    }
}

/// A change a block makes.
enum W {
    Slot(Address, u64, u64),
    /// The account's code becomes this, by a path the ring doesn't report
    /// (a later access names the new code hash).
    Code(Address, &'static [u8]),
    /// An EIP-7702 authorization by the account, delegating to the other.
    Delegate(Address, Address),
}

fn id(n: u8) -> [u8; 32] {
    [n; 32]
}

/// A block's hash, unlike its consensus id.
fn hash(n: u8) -> B256 {
    let mut h = [n; 32];
    h[0] = 0xee;
    B256::from(h)
}

struct Net {
    chain: Arc<Chain>,
    watch: Arc<ArcSwap<WatchSet>>,
    mirror: Arc<StateMirror>,
    node: Arc<Node>,
    evm: Arc<Evm>,
    blocks: Mutex<HashMap<u8, (BlockStart, Arc<StateDiff>)>>,
    finals: Mutex<HashSet<B256>>,
    /// The differences the executor reported.
    mismatches: Arc<Mutex<Vec<Mismatch>>>,
}

impl Net {
    /// Block 1 (height 100, timestamp 1000) holds `genesis` and is final.
    fn new(genesis: World, shared: &[Address], sample: f64, answer: Answer) -> Self {
        Self::watching(&[], genesis, shared, sample, answer)
    }

    /// As `new`, with the reader already copying `state` (another publisher
    /// declared it) when the mirror is made.
    fn watching(
        state: &[(Address, StateFilter)],
        genesis: World,
        shared: &[Address],
        sample: f64,
        answer: Answer,
    ) -> Self {
        let chain = Arc::new(Chain::default());
        let state = state.iter().map(|(x, f)| (x.into_array(), f.clone())).collect();
        let watch = Arc::new(ArcSwap::from_pointee(WatchSet { txn_headers: true, state, ..WatchSet::default() }));
        let mirror = StateMirror::new(watch.clone(), chain.clone(), shared.iter().map(|x| x.into_array()));
        let node = Arc::new(Node {
            chain: chain.clone(),
            answer,
            calls: Mutex::default(),
            storage_reads: AtomicUsize::new(0),
            delay: Mutex::default(),
            skewed: Mutex::default(),
        });
        let mismatches = Arc::new(Mutex::new(Vec::new()));
        let seen = mismatches.clone();
        // The node is given at any sample: it must never answer a quote, and
        // only the shadow check asks it (none at sample 0).
        let evm = Evm::new(
            mirror.clone(),
            Some(node.clone() as Arc<dyn CallExecutor>),
            // One thread a pool.
            EvmConfig { threads: 3, shadow_sample: sample },
            move |m| seen.lock().push(m.clone()),
        );
        let net =
            Self { chain, watch, mirror, node, evm, blocks: Mutex::default(), finals: Mutex::default(), mismatches };
        net.chain.worlds.lock().insert(hash(1), genesis);
        net.add(1, 100, B256::ZERO, 1000, StateDiff::default(), 0);
        net.finalize(1);
        net
    }

    /// Hands the mirror proposal `n` (its world already recorded).
    fn add(&self, n: u8, number: u64, parent: B256, ts: u64, diff: StateDiff, txns: u32) -> BlockRef {
        let start = BlockStart {
            id: id(n),
            number,
            round: number,
            epoch: 1,
            proposal_ns: 0,
            author: [0; 33],
            parent_hash: parent.0,
            timestamp: ts,
            base_fee: 100_000_000_000,
            gas_limit: 200_000_000,
            txn_count: txns,
            beneficiary: [0xbe; 20],
            prev_randao: [0x77; 32],
            // As the reader stamps it: the set it copies the block with.
            watch_gen: self.watch.load().watch_gen,
        };
        let diff = Arc::new(diff);
        self.blocks.lock().insert(n, (start.clone(), diff.clone()));
        self.mirror.apply(&Output::Executed(Box::new(Executed {
            id: start.id,
            number,
            hash: hash(n).0,
            parent_hash: parent.0,
            proposal_ns: 0,
            start_ns: 0,
            end_ns: 0,
            complete: true,
            watch_gen: start.watch_gen,
            env: start.env(),
            diff,
        })));
        BlockRef { number, id: id(n), hash: hash(n).0 }
    }

    /// Proposal `n` on `parent` making `writes`, its diff what the watch
    /// set copies now.
    fn propose(&self, n: u8, parent: u8, ts: u64, writes: &[W]) -> BlockRef {
        let number = self.blocks.lock()[&parent].0.number + 1;
        let mut world = self.chain.world(hash(parent));
        let watching = self.watch.load();
        let mut diff = StateDiff::default();
        for (txn, w) in writes.iter().enumerate() {
            let at = AccessAt { context: AccessAt::TRANSACTION, txn: Some(txn as u32), account: 0, index: 0 };
            match *w {
                W::Slot(x, k, v) => {
                    let (key, end) = (U256::from(k), U256::from(v));
                    let start = world.storage.insert((x, key), end).unwrap_or_default();
                    if watching.wants_slot(&x.into_array(), &key.to_be_bytes()) {
                        diff.storage.push(StorageWrite {
                            at,
                            address: x.into_array(),
                            key: key.to_be_bytes(),
                            start: start.to_be_bytes(),
                            end: end.to_be_bytes(),
                        });
                    }
                }
                W::Code(x, code) => {
                    let acct = world.accounts.entry(x).or_insert(Fetched {
                        balance: U256::ZERO,
                        nonce: 1,
                        code: Bytes::new(),
                    });
                    acct.code = Bytes::from_static(code);
                    if watching.wants_account(&x.into_array()) {
                        diff.accounts.push(AccountChange {
                            at,
                            address: x.into_array(),
                            prestate_nonce: acct.nonce,
                            prestate_balance: acct.balance.to_be_bytes(),
                            code_hash: keccak256(code).0,
                            balance: None,
                            nonce: None,
                        });
                    }
                }
                W::Delegate(x, to) => {
                    let acct = world.accounts.entry(x).or_insert(Fetched {
                        balance: U256::ZERO,
                        nonce: 0,
                        code: Bytes::new(),
                    });
                    acct.nonce += 1;
                    acct.code = [&[0xef, 0x01, 0x00][..], to.as_slice()].concat().into();
                    if watching.wants_account(&x.into_array()) {
                        diff.authorizations.push(Authorization {
                            txn_index: txn as u32,
                            index: 0,
                            authority: x.into_array(),
                            delegate: to.into_array(),
                        });
                    }
                }
            }
        }
        self.chain.worlds.lock().insert(hash(n), world);
        self.add(n, number, hash(parent), ts, diff, writes.len() as u32)
    }

    /// Proposal `n` on `parent`, writing nothing, at height `number`: no
    /// view needs the heights between.
    fn propose_at(&self, n: u8, parent: u8, number: u64, ts: u64) -> BlockRef {
        let world = self.chain.world(hash(parent));
        self.chain.worlds.lock().insert(hash(n), world);
        self.add(n, number, hash(parent), ts, StateDiff::default(), 0)
    }

    fn block(&self, n: u8) -> Block {
        let (start, diff) = self.blocks.lock()[&n].clone();
        Block {
            start,
            start_ns: 0,
            end: Some(BlockEnd { hash: hash(n).0, gas_used: 0, end_ns: 0 }),
            qc_ns: None,
            finalized_ns: None,
            rejected: false,
            incomplete: false,
            txns: Vec::new(),
            logs: Vec::new(),
            log_index: Vec::new(),
            log_count: 0,
            diff,
        }
    }

    fn finalize(&self, n: u8) {
        self.finals.lock().insert(hash(n));
        self.mirror.apply(&Output::Final(Box::new(self.block(n))));
    }

    fn abandon(&self, n: u8) {
        self.mirror.apply(&Output::Abandoned(Box::new(self.block(n))));
    }

    fn at(&self, n: u8) -> BlockRef {
        let number = self.blocks.lock()[&n].0.number;
        BlockRef { number, id: id(n), hash: hash(n).0 }
    }

    fn venue(&self, name: &str) -> Arc<EvmExecutor> {
        self.evm.executor(name)
    }

    fn depth(&self, name: &str) -> Arc<EvmExecutor> {
        self.evm.depth_executor(name)
    }

    fn node_calls(&self) -> usize {
        self.node.calls.lock().len()
    }

    fn reads(&self) -> usize {
        self.chain.reads.lock().len()
    }

    fn reads_since(&self, from: usize) -> Vec<(B256, Read)> {
        self.chain.reads.lock()[from..].to_vec()
    }

    fn stat(&self, venue: &str, f: impl Fn(&crate::VenueView) -> u64) -> u64 {
        self.evm.view().venues.iter().find(|v| v.venue == venue).map(f).unwrap_or(0)
    }

    /// Runs `calls` once at block 1: they find their state unfollowed, so
    /// the batch is unanswered and that state is followed from then on, and
    /// nothing is asked of the node. Then makes block `n` on it, copied with
    /// the grown watch set, final: from there the mirror serves them.
    async fn warm(&self, exec: &EvmExecutor, calls: &[CallSpec], n: u8) -> BlockRef {
        let asked = self.node_calls();
        not_ready(exec.call_batch(calls, self.at(1)).await, "warming");
        assert_eq!(self.node_calls(), asked, "unfollowed state: nothing asked of the node");
        self.propose(n, 1, 1001, &[]);
        self.finalize(n);
        self.at(n)
    }
}

fn default_answer() -> Answer {
    Box::new(|_, _, _| node_answer())
}

async fn eventually(what: &str, mut done: impl FnMut() -> bool) {
    for _ in 0..200 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn runs_calls_as_monad_rpc_runs_eth_call() {
    let mut g = World::default();
    let reason = error_string("maker: balance");
    let reverts = reverting(&reason);
    for (n, code) in [(0x11, SLOT_OF_ARG), (0x12, WHO), (0x13, CLOCK), (0x14, PARENT), (0x15, SPIN), (0x16, BAD)] {
        g.deploy(a(n), code);
    }
    g.deploy(a(0x17), &reverts);
    g.storage.insert((a(0x11), U256::from(0)), U256::from(7));
    g.storage.insert((a(0x11), U256::from(5)), U256::from(9));
    let net = Net::new(g, &[], 0.0, default_answer());
    let exec = net.venue("v");
    let caller = [0x42; 20];
    let calls = vec![
        slot_call(a(0x11), 0),
        slot_call(a(0x11), 5),
        call(a(0x12), &[]),
        CallSpec { from: Some(caller), ..call(a(0x12), &[]) },
        call(a(0x13), &[]),
        call(a(0x14), &[]),
        call(a(0x15), &[]),
        call(a(0x16), &[]),
        call(a(0x17), &[]),
        // No code there: an empty answer.
        call(a(0x18), &[1, 2, 3]),
    ];
    net.warm(&exec, &calls, 2).await;
    let p = net.propose(3, 2, 1234, &[]);
    let asked = net.node_calls();
    let got = exec.call_batch(&calls, p).await.unwrap();
    assert_eq!(net.node_calls(), asked, "every call in process");
    assert_eq!(exec.label(), "evm");

    let pair = |x: [u8; 32], y: [u8; 32]| [x, y].concat();
    let mut caller_word = [0u8; 32];
    caller_word[12..].copy_from_slice(&caller);
    let out_of_gas = call_outcome(Err(RpcError::Rpc { code: -32603, message: "out of gas".into(), data: None }));
    let worded = |message: &str, data: &[u8]| {
        call_outcome(Err(RpcError::Rpc { code: 3, message: message.into(), data: Some(hex::encode_prefixed(data)) }))
    };
    let want = vec![
        returns(word(7)),
        returns(word(9)),
        // The zero address is caller and origin by default.
        returns(pair([0; 32], [0; 32])),
        returns(pair(caller_word, caller_word)),
        returns(word(1234)),
        returns(hash(2)),
        out_of_gas,
        // As monad-rpc words any other halt.
        worded("execution reverted", &[]),
        worded("execution reverted: maker: balance", &reason),
        returns([]),
    ];
    assert_eq!(got, want);
    // A venue's error text is the node's, whoever ran the call.
    assert_eq!(got[8].clone().into_result(), worded("execution reverted: maker: balance", &reason).into_result());
    assert_eq!(
        got[8].clone().into_result().unwrap_err(),
        "rpc error 3: execution reverted: maker: balance (reverted: maker: balance)"
    );

    // At the final block itself, BLOCKHASH reads the recorded hashes.
    assert_eq!(exec.call_batch(&[call(a(0x14), &[])], net.at(2)).await.unwrap(), vec![returns(hash(1))]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn storage_reads_come_from_the_mirror() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    g.storage.insert((a(0x11), U256::from(3)), U256::from(30));
    g.storage.insert((a(0x11), U256::from(5)), U256::from(50));
    let net = Net::new(g, &[], 0.0, default_answer());
    let exec = net.venue("v");
    let reads = [3, 4, 5].map(|k| (a(0x11).into_array(), word(k)));
    // Unfollowed: unanswered, nothing asked of the node, and the slots are
    // followed from now on.
    not_ready(exec.storage_batch(&reads, net.at(1)).await, "3 of 3 read(s) unanswered");
    assert_eq!(net.node.storage_reads.load(Ordering::Relaxed), 0);
    assert_eq!((net.stat("v", |v| v.unserved), net.stat("v", |v| v.cold)), (3, 3));
    net.propose(2, 1, 1001, &[]);
    net.finalize(2);
    let p = net.propose(3, 2, 1002, &[W::Slot(a(0x11), 4, 44)]);
    let (batches, reads_from) = (net.chain.batches.load(Ordering::Relaxed), net.reads());
    let got = exec.storage_batch(&reads, p).await.unwrap();
    assert_eq!(got, vec![Ok(word(30)), Ok(word(44)), Ok(word(50))], "the proposal's own write");
    assert_eq!(net.node.storage_reads.load(Ordering::Relaxed), 0, "no read of the node's");
    assert_eq!(net.stat("v", |v| v.executed), 3);
    // The slots the proposal didn't write, read at the base in one batch.
    assert_eq!(net.chain.batches.load(Ordering::Relaxed), batches + 1);
    let at_base = [3, 5].map(|k| (hash(2), Read::Slot(a(0x11), U256::from(k))));
    assert_eq!(net.reads_since(reads_from), at_base);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn views_follow_forks_and_drop_abandoned_proposals() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    g.storage.insert((a(0x11), U256::ZERO), U256::from(1));
    let net = Net::new(g, &[], 0.0, default_answer());
    let exec = net.venue("v");
    let slot0 = [slot_call(a(0x11), 0)];
    net.warm(&exec, &slot0, 2).await;
    let reads_from = net.reads();
    let left = net.propose(3, 2, 1002, &[W::Slot(a(0x11), 0, 11)]);
    let right = net.propose(4, 2, 1002, &[W::Slot(a(0x11), 0, 22)]);
    let on_left = net.propose(5, 3, 1003, &[]);
    let asked = net.node_calls();
    assert_eq!(exec.call_batch(&slot0, left).await.unwrap(), vec![returns(word(11))]);
    assert_eq!(exec.call_batch(&slot0, right).await.unwrap(), vec![returns(word(22))]);
    assert_eq!(exec.call_batch(&slot0, on_left).await.unwrap(), vec![returns(word(11))], "inherits its parent");
    assert_eq!(net.node_calls(), asked);

    // The right one lost its height: nothing is served at it any more, and
    // nothing is asked of the node instead.
    net.abandon(4);
    not_ready(exec.call_batch(&slot0, right).await, "no view of block 102");
    not_ready(exec.storage_batch(&[(a(0x11).into_array(), word(0))], right).await, "no view of block 102");
    assert_eq!((net.node_calls(), net.node.storage_reads.load(Ordering::Relaxed)), (0, 0));
    net.finalize(3);
    assert_eq!(exec.call_batch(&slot0, on_left).await.unwrap(), vec![returns(word(11))]);
    let next = net.propose(6, 5, 1004, &[]);
    assert_eq!(exec.call_batch(&slot0, next).await.unwrap(), vec![returns(word(11))]);
    let finals = net.finals.lock().clone();
    for (at, read) in net.reads_since(reads_from) {
        assert!(finals.contains(&at), "{read:?} read at a proposal");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn state_is_served_only_from_a_final_block_copied_while_watching_it() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    g.storage.insert((a(0x11), U256::ZERO), U256::from(1));
    let net = Net::new(g, &[], 0.0, default_answer());
    let exec = net.venue("v");
    let slot0 = [slot_call(a(0x11), 0)];
    // Block 2 rewrites the slot before anything watches it.
    let b2 = net.propose(2, 1, 1001, &[W::Slot(a(0x11), 0, 3)]);
    let gen0 = net.watch.load().watch_gen;
    let reads_from = net.reads();
    not_ready(exec.call_batch(&slot0, b2).await, "warming");
    // The call ran once on reads at its own block, to find what it reads;
    // none of them is kept.
    let found = net.reads_since(reads_from);
    assert!(!found.is_empty() && found.iter().all(|(at, _)| *at == hash(2)), "{found:?}");
    let w = net.watch.load();
    assert!(w.watch_gen > gen0);
    assert_eq!(w.state.get(&a(0x11).into_array()), Some(&StateFilter::AllSlots));
    drop(w);

    // Block 3 is copied with the new set; blocks 1 and 2 weren't.
    net.propose(3, 2, 1002, &[W::Slot(a(0x11), 9, 4)]);
    let b4 = net.propose(4, 3, 1003, &[]);
    let reads_from = net.reads();
    // The base predates the watch, then so does block 2.
    not_ready(exec.call_batch(&slot0, b4).await, "warming");
    net.finalize(2);
    not_ready(exec.call_batch(&slot0, b4).await, "warming");
    assert!(net.reads_since(reads_from).is_empty(), "a warming call isn't run at all");
    net.finalize(3);
    let asked = net.node_calls();
    // Read at block 3, a final block copied with the new set: block 2's
    // write, which the ring never copied, is in it.
    assert_eq!(exec.call_batch(&slot0, b4).await.unwrap(), vec![returns(word(3))]);
    assert_eq!(net.node_calls(), asked);
    let read = net.reads_since(reads_from);
    assert!(read.contains(&(hash(3), Read::Slot(a(0x11), U256::ZERO))), "{read:?}");
    assert!(read.iter().all(|(at, _)| *at == hash(3)), "{read:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_new_slot_is_read_at_once_unless_the_contract_is_followed_by_slot() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    // A token: every transfer on the chain writes it.
    g.deploy(a(0x21), SLOT_OF_ARG);
    for k in [0, 9] {
        g.storage.insert((a(0x11), U256::from(k)), U256::from(100 + k));
        g.storage.insert((a(0x21), U256::from(k)), U256::from(200 + k));
    }
    let net = Net::new(g, &[a(0x21)], 0.0, default_answer());
    let exec = net.venue("v");
    net.warm(&exec, &[slot_call(a(0x11), 0), slot_call(a(0x21), 0)], 2).await;
    let w = net.watch.load();
    assert_eq!(w.state.get(&a(0x11).into_array()), Some(&StateFilter::AllSlots));
    assert_eq!(w.state.get(&a(0x21).into_array()), Some(&StateFilter::Slots(HashSet::from([word(0)]))));
    drop(w);

    let p = net.propose(3, 2, 1002, &[]);
    let got = exec.call_batch(&[slot_call(a(0x11), 0), slot_call(a(0x21), 0)], p).await.unwrap();
    assert_eq!(got, vec![returns(word(100)), returns(word(200))]);
    let (asked, reads_from) = (net.node_calls(), net.reads());
    // Every slot of the pool is copied already: slot 9 is read at the base.
    assert_eq!(exec.call_batch(&[slot_call(a(0x11), 9)], p).await.unwrap(), vec![returns(word(109))]);
    assert_eq!(net.node_calls(), asked);
    assert_eq!(net.reads_since(reads_from), vec![(hash(2), Read::Slot(a(0x11), U256::from(9)))]);
    // The token's slot 9 isn't: unanswered, and it is followed now.
    not_ready(exec.call_batch(&[slot_call(a(0x21), 9)], p).await, "warming");
    assert_eq!(
        net.watch.load().state.get(&a(0x21).into_array()),
        Some(&StateFilter::Slots(HashSet::from([word(0), word(9)])))
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_code_change_is_never_served_stale() {
    let mut g = World::default();
    g.deploy(a(0x13), CLOCK);
    let net = Net::new(g, &[], 0.0, default_answer());
    let exec = net.venue("v");
    let clock = [call(a(0x13), &[])];
    // An account with no code yet, later delegated (EIP-7702) to the clock.
    let eoa = [call(a(0x31), &[])];
    net.warm(&exec, &[clock[0].clone(), eoa[0].clone()], 2).await;
    let p3 = net.propose(3, 2, 1002, &[]);
    assert_eq!(exec.call_batch(&clock, p3).await.unwrap(), vec![returns(word(1002))]);
    assert_eq!(exec.call_batch(&eoa, p3).await.unwrap(), vec![returns([])]);

    // A block finds the contract with other code than the base holds.
    let p4 = net.propose(4, 3, 1003, &[W::Code(a(0x13), WHO)]);
    let asked = net.node_calls();
    assert_eq!(exec.call_batch(&clock, p4).await.unwrap(), vec![returns([0u8; 64])], "the new code runs");
    assert_eq!(net.node_calls(), asked);
    assert_eq!(net.mirror.view_stats().code_rereads, 1, "the base's header is read again");

    // An authorization: the code after it is unknown until final.
    let p5 = net.propose(5, 4, 1004, &[W::Delegate(a(0x31), a(0x13))]);
    not_ready(exec.call_batch(&eoa, p5).await, "not yet final");
    net.finalize(3);
    net.finalize(4);
    net.finalize(5);
    let p6 = net.propose(6, 5, 1005, &[]);
    let asked = net.node_calls();
    // Read again at block 5: delegated to the contract, now WHO's code.
    assert_eq!(exec.call_batch(&eoa, p6).await.unwrap(), vec![returns([0u8; 64])]);
    assert_eq!(exec.call_batch(&clock, p6).await.unwrap(), vec![returns([0u8; 64])]);
    assert_eq!(net.node_calls(), asked);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn state_the_reader_already_copies_is_followed_from_the_start() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    g.deploy(a(0x21), SLOT_OF_ARG);
    g.storage.insert((a(0x11), U256::from(9)), U256::from(19));
    g.storage.insert((a(0x21), U256::ZERO), U256::from(20));
    g.storage.insert((a(0x21), U256::from(9)), U256::from(29));
    // Declared before the mirror was made: the caller and a pool whole, one
    // slot of a token.
    let state = [
        (Address::ZERO, StateFilter::AllSlots),
        (a(0x11), StateFilter::AllSlots),
        (a(0x21), StateFilter::Slots(HashSet::from([word(0)]))),
    ];
    let net = Net::watching(&state, g, &[], 0.0, default_answer());
    let exec = net.venue("v");
    let got = exec.call_batch(&[slot_call(a(0x11), 9), slot_call(a(0x21), 0)], net.at(1)).await.unwrap();
    assert_eq!(got, vec![returns(word(19)), returns(word(20))]);
    assert_eq!(net.node_calls(), 0, "served from the first final block");
    // The token's other slots aren't copied.
    not_ready(exec.call_batch(&[slot_call(a(0x21), 9)], net.at(1)).await, "warming");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn state_a_proposal_changed_is_served_only_once_the_mirror_follows_it() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    // The caller is followed already.
    let net = Net::watching(&[(Address::ZERO, StateFilter::AllSlots)], g, &[], 0.0, default_answer());
    let exec = net.venue("v");
    let slot0 = [slot_call(a(0x11), 0)];
    // Another publisher has the reader copy the pool before any quote reads
    // it, and the next proposal changes the account and the slot.
    let pool =
        WatchSet { state: HashMap::from([(a(0x11).into_array(), StateFilter::AllSlots)]), ..WatchSet::default() };
    mpamm_ring::grow(&net.watch, &pool);
    let p2 = net.propose(2, 1, 1001, &[W::Code(a(0x11), SLOT_OF_ARG), W::Slot(a(0x11), 0, 5)]);
    // The base predates the copy.
    not_ready(exec.call_batch(&slot0, p2).await, "warming");
    // Once final, the base holds neither: they are read at it.
    net.finalize(2);
    let p3 = net.propose(3, 2, 1002, &[]);
    let asked = net.node_calls();
    assert_eq!(exec.call_batch(&slot0, p3).await.unwrap(), vec![returns(word(5))]);
    assert_eq!(net.node_calls(), asked);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_contract_followed_by_slot_then_whole_serves_every_slot() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    g.storage.insert((a(0x11), U256::from(7)), U256::from(107));
    // Another publisher copies one of its slots: the mirror follows it by
    // slot.
    let net = Net::watching(&[(a(0x11), StateFilter::Slots(HashSet::from([word(0)])))], g, &[], 0.0, default_answer());
    let exec = net.venue("v");
    net.warm(&exec, &[slot_call(a(0x11), 0)], 2).await;
    // Then widens it to every slot.
    let whole =
        WatchSet { state: HashMap::from([(a(0x11).into_array(), StateFilter::AllSlots)]), ..WatchSet::default() };
    mpamm_ring::grow(&net.watch, &whole);
    let slot7 = [slot_call(a(0x11), 7)];
    // Not followed yet.
    not_ready(exec.call_batch(&slot7, net.at(2)).await, "warming");
    net.propose(3, 2, 1002, &[]);
    net.finalize(3);
    let p4 = net.propose(4, 3, 1003, &[]);
    let asked = net.node_calls();
    assert_eq!(exec.call_batch(&slot7, p4).await.unwrap(), vec![returns(word(107))]);
    assert_eq!(net.node_calls(), asked);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn code_is_read_at_the_block_when_the_base_cant_be_read() {
    let mut g = World::default();
    g.deploy(a(0x13), CLOCK);
    let net = Net::new(g, &[], 0.0, default_answer());
    let exec = net.venue("v");
    let clock = [call(a(0x13), &[])];
    net.warm(&exec, &clock, 2).await;
    // The base holds the caller and the clock's header.
    assert_eq!(exec.call_batch(&clock, net.at(2)).await.unwrap(), vec![returns(word(1001))]);
    let p3 = net.propose(3, 2, 1002, &[W::Code(a(0x13), WHO)]);
    net.chain.failing.lock().insert(hash(2));
    let asked = net.node_calls();
    assert_eq!(exec.call_batch(&clock, p3).await.unwrap(), vec![returns([0u8; 64])], "the new code, read at block 3");
    assert_eq!(net.node_calls(), asked);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn losing_ring_events_leaves_every_call_unanswered_until_a_final_block() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    g.storage.insert((a(0x11), U256::ZERO), U256::from(1));
    let net = Net::new(g, &[], 0.0, default_answer());
    let exec = net.venue("v");
    let slot0 = [slot_call(a(0x11), 0)];
    let slot0_word = [(a(0x11).into_array(), word(0))];
    net.warm(&exec, &slot0, 2).await;
    let p3 = net.propose(3, 2, 1002, &[W::Slot(a(0x11), 0, 5)]);
    assert_eq!(exec.call_batch(&slot0, p3).await.unwrap(), vec![returns(word(5))]);

    let missing = Output::Missing { number: 103, reason: MissingReason::Timeout };
    let lost = [
        (Output::Lost, "invalidated (the ring reader lost events)"),
        (missing, "invalidated (final block 103 unusable from the ring"),
    ];
    for (lost, why) in lost {
        net.mirror.apply(&lost);
        not_ready(exec.call_batch(&slot0, p3).await, why);
        not_ready(exec.storage_batch(&slot0_word, p3).await, why);
    }
    net.mirror.invalidate("fallback mode");
    not_ready(exec.call_batch(&slot0, p3).await, "invalidated (fallback mode)");
    assert_eq!((net.node_calls(), net.node.storage_reads.load(Ordering::Relaxed)), (0, 0), "nothing asked of the node");

    // The next final block seeds a new base, read again from scratch.
    let p4 = net.propose(4, 3, 1003, &[]);
    net.finalize(3);
    let reads_from = net.reads();
    assert_eq!(exec.call_batch(&slot0, p4).await.unwrap(), vec![returns(word(5))]);
    assert!(net.reads_since(reads_from).iter().all(|(at, _)| *at == hash(3)));
    assert!(net.mirror.view_stats().invalidations >= 3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unchanged_reads_reuse_the_last_answer() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    g.deploy(a(0x13), CLOCK);
    g.deploy(a(0x19), PROXY);
    g.storage.insert((a(0x11), U256::ZERO), U256::from(1));
    // The proxy forwards to the pool.
    g.storage.insert((a(0x19), U256::ZERO), U256::from_be_slice(a(0x11).as_slice()));
    let net = Net::new(g, &[], 0.0, default_answer());
    let exec = net.venue("v");
    let calls = [slot_call(a(0x11), 0), call(a(0x13), &[]), slot_call(a(0x19), 0)];
    net.warm(&exec, &calls, 2).await;
    let stat = |f: fn(&crate::VenueView) -> u64| net.stat("v", f);

    let p3 = net.propose(3, 2, 1002, &[]);
    let got = exec.call_batch(&calls, p3).await.unwrap();
    assert_eq!(got, vec![returns(word(1)), returns(word(1002)), returns(word(1))]);
    assert_eq!((stat(|v| v.executed), stat(|v| v.reused)), (3, 0));

    // Same timestamp, a slot nobody read written: every answer holds.
    let p4 = net.propose(4, 3, 1002, &[W::Slot(a(0x11), 5, 50)]);
    assert_eq!(exec.call_batch(&calls, p4).await.unwrap(), got);
    assert_eq!((stat(|v| v.executed), stat(|v| v.reused)), (3, 3));

    // A new timestamp: only the clock runs again.
    let p5 = net.propose(5, 4, 1003, &[]);
    let got = exec.call_batch(&calls, p5).await.unwrap();
    assert_eq!(got, vec![returns(word(1)), returns(word(1003)), returns(word(1))]);
    assert_eq!((stat(|v| v.executed), stat(|v| v.reused)), (4, 5));

    // The pool's slot written: the pool and the proxy that reads it run.
    let p6 = net.propose(6, 5, 1003, &[W::Slot(a(0x11), 0, 42)]);
    let got = exec.call_batch(&calls, p6).await.unwrap();
    assert_eq!(got, vec![returns(word(42)), returns(word(1003)), returns(word(42))]);
    assert_eq!((stat(|v| v.executed), stat(|v| v.reused)), (6, 6));

    // A fork from before that write: its own state, not the last answer.
    let fork = net.propose(7, 5, 1003, &[W::Slot(a(0x11), 0, 77)]);
    let got = exec.call_batch(&calls, fork).await.unwrap();
    assert_eq!(got, vec![returns(word(77)), returns(word(1003)), returns(word(77))]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_shadow_difference_is_reported_once_and_quotes_stay_in_process() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    g.deploy(a(0x15), SPIN);
    let reverts = reverting(&error_string("maker: balance"));
    g.deploy(a(0x17), &reverts);
    g.storage.insert((a(0x11), U256::ZERO), U256::from(1));
    // The node answers as the EVM does (out of gas as monad-rpc words it),
    // but: the revert is an error it words its own way, and at height 103 it
    // reads slot 0 wrong.
    let answer: Answer = Box::new(|w, c, b| match c.to[0] {
        0x11 => {
            let v = w.storage.get(&(a(0x11), U256::from_be_slice(&c.data))).copied().unwrap_or_default();
            returns(if b.number == 103 { v + U256::from(1) } else { v }.to_be_bytes::<32>())
        }
        0x15 => CallOutcome::Error("rpc error -32603: out of gas".into()),
        _ => CallOutcome::Error("rpc error 3: execution reverted: a reason too long to word".into()),
    });
    let net = Net::new(g, &[], 1.0, answer);
    let exec = net.venue("v");
    let other = net.venue("w");
    let calls = [slot_call(a(0x11), 0), call(a(0x15), &[]), call(a(0x17), &[])];
    // Unfollowed: unanswered, so nothing to compare, and nothing asked.
    not_ready(exec.call_batch(&calls, net.at(1)).await, "warming");
    not_ready(other.call_batch(&calls[..1], net.at(1)).await, "warming");
    assert_eq!(net.node_calls(), 0);
    net.propose(2, 1, 1001, &[]);
    net.finalize(2);

    let p3 = net.propose(3, 2, 1002, &[]);
    let got = exec.call_batch(&calls, p3).await.unwrap();
    assert_eq!(got[0], returns(word(1)));
    assert!(matches!(&got[1], CallOutcome::Error(e) if e.contains("out of gas")));
    assert!(matches!(got[2], CallOutcome::Revert(_)));
    eventually("the shadow check", || net.stat("v", |v| v.shadowed) == 3).await;
    assert_eq!(
        net.stat("v", |v| v.mismatched),
        0,
        "out of gas on both sides agrees; the node's other errors aren't compared"
    );
    assert!(net.evm.mismatched().is_empty());

    let p4 = net.propose(4, 3, 1003, &[]);
    assert_eq!(exec.call_batch(&calls, p4).await.unwrap()[0], returns(word(1)));
    eventually("the difference", || !net.evm.mismatched().is_empty()).await;
    let reported = net.mismatches.lock().clone();
    assert_eq!(reported.len(), 1);
    let m = &reported[0];
    assert_eq!((m.venue.as_str(), m.block, m.differing), ("v", 103, 1));
    assert_eq!((m.to.as_str(), m.read.as_str()), (hex::encode_prefixed(a(0x11)).as_str(), "call 0x00000000"));
    assert_eq!(m.evm, format!("returned {}", hex::encode_prefixed(word(1))));
    assert_eq!(m.node, format!("returned {}", hex::encode_prefixed(word(2))));
    assert_eq!(net.evm.mismatched(), vec![("v".to_string(), Some(m.clone()))]);

    // The venue still quotes in process: its own answer, not the node's. A
    // later difference is kept and counted, not reported again.
    assert_eq!(exec.call_batch(&calls, p4).await.unwrap()[0], returns(word(1)));
    assert_eq!(exec.label(), "evm");
    eventually("the next difference", || net.evm.view().mismatches.len() == 2).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!((net.mismatches.lock().len(), net.stat("v", |v| v.mismatched)), (1, 2));
    let p5 = net.propose(5, 4, 1004, &[]);
    assert_eq!(other.call_batch(&calls[..1], p5).await.unwrap(), vec![returns(word(1))]);
    eventually("the other venue's check", || net.stat("w", |v| v.shadowed) == 1).await;
    assert_eq!(net.evm.mismatched().len(), 1, "only the venue that differed");
    // Every call the node was asked, the shadow check asked.
    let shadowed = net.stat("v", |v| v.shadowed) + net.stat("w", |v| v.shadowed);
    assert_eq!((net.node_calls() as u64, shadowed), (10, 10));
    // A venue named twice is one venue.
    net.venue("v");
    assert_eq!(net.evm.view().venues.iter().map(|v| v.venue.as_str()).collect::<Vec<_>>(), ["v", "w"]);
}

/// The node's answer to a call to `SLOT_OF_ARG`, as the EVM gives it.
fn reads_slots() -> Answer {
    Box::new(|w, c, _| {
        let v = w.storage.get(&(Address::from(c.to), U256::from_be_slice(&c.data))).copied().unwrap_or_default();
        returns(v.to_be_bytes::<32>())
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn running_out_of_gas_on_one_side_only_is_a_difference() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    g.deploy(a(0x15), SPIN);
    // The node: the spin returns, and the slot read runs out of gas.
    let answer: Answer = Box::new(|_, c, _| match c.to[0] {
        0x15 => returns(word(1)),
        _ => CallOutcome::Error("rpc error -32603: out of gas".into()),
    });
    let net = Net::new(g, &[], 1.0, answer);
    let (spin, slot) = (net.venue("spin"), net.venue("slot"));
    let (spins, reads) = ([call(a(0x15), &[])], [slot_call(a(0x11), 0)]);
    not_ready(spin.call_batch(&spins, net.at(1)).await, "warming");
    not_ready(slot.call_batch(&reads, net.at(1)).await, "warming");
    net.propose(2, 1, 1001, &[]);
    net.finalize(2);
    let p3 = net.propose(3, 2, 1002, &[]);
    let ran_out = spin.call_batch(&spins, p3).await.unwrap();
    assert!(matches!(&ran_out[0], CallOutcome::Error(e) if e.contains("out of gas")), "{ran_out:?}");
    assert_eq!(slot.call_batch(&reads, p3).await.unwrap(), vec![returns(word(0))]);
    eventually("both differences", || net.evm.mismatched().len() == 2).await;
    let reported = net.mismatches.lock().clone();
    let of = |v: &str| reported.iter().find(|m| m.venue == v).map(|m| (m.evm.clone(), m.node.clone())).unwrap();
    let out_of_gas = "failed: rpc error -32603: out of gas".to_string();
    assert_eq!(of("spin"), (out_of_gas.clone(), format!("returned {}", hex::encode_prefixed(word(1)))));
    assert_eq!(of("slot"), (format!("returned {}", hex::encode_prefixed(word(0))), out_of_gas));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_storage_read_the_node_reads_otherwise_is_a_difference() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    g.storage.insert((a(0x11), U256::from(3)), U256::from(30));
    let net = Net::new(g, &[], 1.0, default_answer());
    let exec = net.venue("v");
    let reads = [(a(0x11).into_array(), word(3))];
    not_ready(exec.storage_batch(&reads, net.at(1)).await, "warming");
    assert_eq!(net.node.storage_reads.load(Ordering::Relaxed), 0);
    net.propose(2, 1, 1001, &[]);
    net.finalize(2);
    let p3 = net.propose(3, 2, 1002, &[]);
    assert_eq!(exec.storage_batch(&reads, p3).await.unwrap(), vec![Ok(word(30))]);
    eventually("the shadow check", || net.stat("v", |v| v.shadowed) == 1).await;
    assert!(net.evm.mismatched().is_empty());

    // At height 103 the node reads every slot one higher.
    *net.node.skewed.lock() = Some(103);
    let p4 = net.propose(4, 3, 1003, &[]);
    assert_eq!(exec.storage_batch(&reads, p4).await.unwrap(), vec![Ok(word(30))]);
    eventually("the difference", || !net.evm.mismatched().is_empty()).await;
    let m = net.mismatches.lock()[0].clone();
    assert_eq!((m.block, m.read.as_str(), m.differing), (103, "slot 0x3", 1));
    let held = |w: [u8; 32]| format!("held {}", hex::encode_prefixed(w));
    assert_eq!((m.evm, m.node), (held(word(30)), held(word(31))));
    // Still the mirror's word: the node is asked by the shadow check only.
    assert_eq!(exec.storage_batch(&reads, p4).await.unwrap(), vec![Ok(word(30))]);
    eventually("the next check", || net.stat("v", |v| v.shadowed) == 3).await;
    assert_eq!(net.node.storage_reads.load(Ordering::Relaxed), 3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_shadow_check_per_venue_waits_on_the_node_at_a_time() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    g.storage.insert((a(0x11), U256::ZERO), U256::from(7));
    let net = Net::new(g, &[], 1.0, reads_slots());
    let exec = net.venue("v");
    let slot0 = [slot_call(a(0x11), 0)];
    not_ready(exec.call_batch(&slot0, net.at(1)).await, "warming");
    net.propose(2, 1, 1001, &[]);
    net.finalize(2);
    let p3 = net.propose(3, 2, 1002, &[]);
    // Every batch is sampled, and the node takes 300 ms to answer one.
    *net.node.delay.lock() = Duration::from_millis(300);
    let asked = net.node_calls();
    for _ in 0..5 {
        assert_eq!(exec.call_batch(&slot0, p3).await.unwrap(), vec![returns(word(7))]);
    }
    eventually("the first check", || net.stat("v", |v| v.shadowed) > 0).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!((net.node_calls(), net.stat("v", |v| v.shadowed)), (asked + 1, 1), "the other samples were dropped");
    // Once the node answered, the next batch is checked.
    exec.call_batch(&slot0, p3).await.unwrap();
    eventually("the next check", || net.stat("v", |v| v.shadowed) == 2).await;
    assert!(net.evm.mismatched().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_pass_of_a_venue_at_a_time_reads_unfollowed_state() {
    let mut g = World::default();
    for n in 0x40..0x48 {
        g.deploy(a(n), SLOT_OF_ARG);
    }
    let net = Net::new(g, &[], 0.0, default_answer());
    let (exec, depth) = (net.venue("v"), net.depth("v"));
    let calls: Vec<CallSpec> = (0x40..0x48).map(|n| slot_call(a(n), 1)).collect();
    let p2 = net.propose(2, 1, 1001, &[]);
    *net.chain.pause.lock() = Duration::from_millis(100);
    // Two jobs of one venue, a quote and a depth pass: the first reads
    // unfollowed state at block 1, a read each 100 ms; the second, started
    // meanwhile on the depth threads, reads none of it.
    let first = exec.call_batch(&calls[..1], net.at(1));
    let second = async {
        eventually("the first job's reads", || net.reads() > 0).await;
        let t = std::time::Instant::now();
        let got = depth.call_batch(&calls, p2).await;
        (got, t.elapsed())
    };
    let (first, (second, took)) = tokio::join!(first, second);
    not_ready(first, "warming");
    not_ready(second, "warming");
    assert!(took < Duration::from_millis(100), "the second gave up at once: {took:?}");
    assert_eq!(net.node_calls(), 0);
    let read = net.reads_since(0);
    assert!(!read.is_empty() && read.iter().all(|(at, _)| *at == hash(1)), "{read:?}");
    // The first found what its call reads, and the second what it reads first.
    let w = net.watch.load();
    assert!(w.state.contains_key(&a(0x40).into_array()) && w.state.contains_key(&Address::ZERO.into_array()));
    drop(w);
    assert_eq!(net.stat("v", |v| v.cold), 9);
    // Once both ended, a pass on the other threads reads what it finds
    // unfollowed: the first pass's right to such reads ended with it,
    // though its thread keeps its host.
    *net.chain.pause.lock() = Duration::ZERO;
    let from = net.reads();
    not_ready(depth.call_batch(&calls[2..3], p2).await, "warming");
    let read = net.reads_since(from);
    assert!(!read.is_empty() && read.iter().all(|(at, _)| *at == hash(2)), "{read:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pass_stops_at_its_next_read_once_nobody_waits_or_the_service_stops() {
    let mut g = World::default();
    for n in 0x40..0x50 {
        g.deploy(a(n), SLOT_OF_ARG);
    }
    let net = Net::new(g, &[], 0.0, default_answer());
    let exec = net.venue("v");
    // 16 calls reading unfollowed state, each read of the node 40 ms: the
    // whole pass (33 reads, the caller's shared) would take over a second
    // on the fast thread.
    *net.chain.pause.lock() = Duration::from_millis(40);
    let calls: Vec<CallSpec> = (0x40..0x50).map(|n| slot_call(a(n), 1)).collect();
    let gen0 = net.watch.load().watch_gen;
    let late = tokio::time::timeout(Duration::from_millis(100), exec.call_batch(&calls, net.at(1))).await;
    assert!(late.is_err(), "past its deadline");
    // Within one read of the node, the threads are free.
    tokio::time::sleep(Duration::from_millis(150)).await;
    let read = net.chain.batches.load(Ordering::Relaxed);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(net.chain.batches.load(Ordering::Relaxed), read, "stopped");
    assert!(read < 16, "{read} reads of the pass's 33");
    // What it found unfollowed is followed: warming goes on across deadlines.
    let w = net.watch.load();
    assert!(w.watch_gen > gen0 && w.state.contains_key(&Address::ZERO.into_array()), "{:?}", w.state.keys());
    drop(w);

    // At shutdown a pass stops the same way, and later batches are
    // unanswered at once.
    let running = {
        let (exec, calls, at) = (exec.clone(), calls.clone(), net.at(1));
        tokio::spawn(async move { exec.call_batch(&calls, at).await })
    };
    eventually("the next pass's reads", || net.chain.batches.load(Ordering::Relaxed) > read).await;
    let t = std::time::Instant::now();
    net.evm.shutdown(Duration::from_secs(5)).await;
    assert!(t.elapsed() < Duration::from_millis(500), "{:?}", t.elapsed());
    not_ready(running.await.unwrap(), "cut short");
    let batches = net.chain.batches.load(Ordering::Relaxed);
    not_ready(exec.call_batch(&calls[..1], net.at(1)).await, "stopping");
    assert_eq!((net.chain.batches.load(Ordering::Relaxed), net.node_calls()), (batches, 0));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_warming_pass_reads_each_unfollowed_key_once_and_never_keeps_it() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    g.storage.insert((a(0x11), U256::ZERO), U256::from(1));
    // 40 proxies, all reading the pool's slot 0.
    let proxies: Vec<Address> = (0x40..0x68).map(a).collect();
    for p in &proxies {
        g.deploy(*p, PROXY);
        g.storage.insert((*p, U256::ZERO), U256::from_be_slice(a(0x11).as_slice()));
    }
    let net = Net::new(g, &[], 0.0, default_answer());
    let exec = net.venue("v");
    let calls: Vec<CallSpec> = proxies.iter().map(|p| slot_call(*p, 0)).collect();
    // Block 2, not final, writes the pool's slot before anything follows it.
    let b2 = net.propose(2, 1, 1001, &[W::Slot(a(0x11), 0, 5)]);
    not_ready(exec.call_batch(&calls, b2).await, "40 of 40 read(s) unanswered");
    // Each key once (or once per thread that missed it at the same moment),
    // not once per call: 5 reads a call, 83 keys.
    let read = net.reads_since(0);
    assert!(read.iter().all(|(at, _)| *at == hash(2)), "{read:?}");
    let times = |r: &Read| read.iter().filter(|(_, x)| x == r).count();
    assert!((83..=86).contains(&read.len()), "{} reads", read.len());
    assert!(read.iter().all(|(_, r)| times(r) <= 2), "{read:?}");
    assert!(times(&Read::Slot(a(0x11), U256::ZERO)) >= 1);
    let m = net.mirror.view_stats();
    assert_eq!((m.unfollowed_reads, m.base_reads), (read.len() as u64, 0));
    // Nothing read at the proposal is in the base, which holds final values
    // only; nothing was asked of the node.
    assert_eq!((m.base_block, m.accounts, m.slots), (Some(100), 0, 0));
    assert_eq!((net.node_calls(), net.node.storage_reads.load(Ordering::Relaxed)), (0, 0));

    // Block 3 on it is copied with the grown set: once both are final, the
    // base reads everything at block 3's hash, block 2's write included.
    let b3 = net.propose(3, 2, 1002, &[]);
    net.finalize(2);
    net.finalize(3);
    let reads_from = net.reads();
    let got = exec.call_batch(&calls, b3).await.unwrap();
    assert!(got.iter().all(|o| *o == returns(word(5))), "{got:?}");
    let read = net.reads_since(reads_from);
    assert!(read.iter().all(|(at, _)| *at == hash(3)), "{read:?}");
    let warm = net.mirror.view_stats();
    assert_eq!((warm.unfollowed_reads, warm.base_reads, warm.slots), (m.unfollowed_reads, 83, 41));
    // Warm: the next block reads nothing at all.
    let p4 = net.propose(4, 3, 1003, &[]);
    let reads_from = net.reads();
    assert_eq!(exec.call_batch(&calls, p4).await.unwrap(), got);
    assert!(net.reads_since(reads_from).is_empty());
    assert_eq!(net.node_calls(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn without_a_node_quotes_are_answered_and_nothing_is_shadowed() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    g.storage.insert((a(0x11), U256::ZERO), U256::from(7));
    let net = Net::new(g, &[], 0.0, reads_slots());
    // As the service makes it without a shadow sample: no node, so even a
    // full sample checks nothing.
    let evm = Evm::new(net.mirror.clone(), None, EvmConfig { threads: 1, shadow_sample: 1.0 }, |_| {});
    let exec = evm.executor("v");
    let slot0 = [slot_call(a(0x11), 0)];
    let p = net.warm(&exec, &slot0, 2).await;
    assert_eq!(exec.call_batch(&slot0, p).await.unwrap(), vec![returns(word(7))]);
    tokio::time::sleep(Duration::from_millis(50)).await;
    let v = evm.view();
    assert_eq!((v.shadow_sample, v.venues[0].executed, v.venues[0].shadowed), (0.0, 1, 0));
    assert_eq!(net.node_calls(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn calls_on_a_kept_host_answer_and_log_every_read_as_on_hosts_of_their_own() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    g.deploy(a(0x12), SWAP);
    g.storage.insert((a(0x11), U256::ZERO), U256::from(1));
    g.storage.insert((a(0x12), U256::ZERO), U256::from(5));
    // 40 proxies forwarding to the pool: on the batch's one thread, every
    // call after the first finds the pool, its slot and the caller read.
    let proxies: Vec<Address> = (0x40..0x68).map(a).collect();
    for p in &proxies {
        g.deploy(*p, PROXY);
        g.storage.insert((*p, U256::ZERO), U256::from_be_slice(a(0x11).as_slice()));
    }
    let net = Net::new(g, &[], 0.0, default_answer());
    let exec = net.venue("v");
    let mut calls: Vec<CallSpec> = proxies.iter().map(|p| slot_call(*p, 0)).collect();
    // Two calls that write what they read, told apart by their gas: neither
    // sees the other's write.
    let swap = call(a(0x12), &[]);
    calls.extend([CallSpec { gas_limit: 7_000_000, ..swap.clone() }, swap]);
    net.warm(&exec, &calls, 2).await;
    let stat = |f: fn(&crate::VenueView) -> u64| net.stat("v", f);
    let answers = |pool: u64| [vec![returns(word(pool)); 40], vec![returns(word(5)); 2]].concat();

    let p3 = net.propose(3, 2, 1002, &[]);
    assert_eq!(exec.call_batch(&calls, p3).await.unwrap(), answers(1));
    assert_eq!((stat(|v| v.executed), stat(|v| v.reused)), (42, 0));
    // Each call logged what it logs alone, as the first call of a view of
    // its own (another venue's, so nothing is reused): the caller, the
    // pool's account and slot, whichever call read them first.
    let alone = net.venue("alone");
    for c in &calls {
        assert_eq!(alone.call_batch(std::slice::from_ref(c), p3).await.unwrap().len(), 1);
    }
    let (batch, solo) = (net.evm.cached("v"), net.evm.cached("alone"));
    for c in &calls {
        assert_eq!(batch[c], solo[c], "{c:?}");
    }
    let last = batch[&calls[39]].as_ref().unwrap();
    for k in [Key::Account(Address::ZERO), Key::Account(a(0x11)), Key::Slot(a(0x11), U256::ZERO)] {
        assert!(last.iter().any(|(read, _)| *read == k), "{k:?} in {last:?}");
    }
    // A slot no call read: every answer holds.
    let p4 = net.propose(4, 3, 1003, &[W::Slot(a(0x11), 9, 9)]);
    assert_eq!(exec.call_batch(&calls, p4).await.unwrap(), answers(1));
    assert_eq!((stat(|v| v.executed), stat(|v| v.reused)), (42, 42));
    // The pool's slot: every proxy's call logged it, whichever call read it
    // first on the thread, and runs again.
    let p5 = net.propose(5, 4, 1004, &[W::Slot(a(0x11), 0, 42)]);
    assert_eq!(exec.call_batch(&calls, p5).await.unwrap(), answers(42));
    assert_eq!((stat(|v| v.executed), stat(|v| v.reused)), (82, 44));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_call_on_a_kept_host_pays_for_its_first_reads_as_on_a_host_of_its_own() {
    let mut g = World::default();
    g.deploy(a(0x16), GAS_LEFT);
    let net = Net::new(g, &[], 0.0, default_answer());
    let exec = net.venue("v");
    // Three times in one batch, on its one thread: each call runs on the
    // host the last one ran on.
    let calls = vec![call(a(0x16), &[]); 3];
    net.warm(&exec, &calls, 2).await;
    let got = exec.call_batch(&calls, net.propose(3, 2, 1002, &[])).await.unwrap();
    let CallOutcome::Return(left) = &got[0] else { panic!("{got:?}") };
    // The transaction's 21,000, the slot and the account read cold (8,100
    // and 10,100 on Monad; 100 each, warm), and 11 for the rest.
    assert_eq!(8_000_000 - U256::from_be_slice(left).to::<u64>(), 21_000 + 8_100 + 10_100 + 11);
    assert_eq!(got, vec![got[0].clone(); 3]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_a_thread_read_of_one_view_never_serves_another() {
    let mut g = World::default();
    g.deploy(a(0x15), AGED);
    g.storage.insert((a(0x15), U256::ZERO), U256::from(1));
    let net = Net::new(g, &[], 0.0, default_answer());
    let exec = net.venue("v");
    let aged = [call(a(0x15), &[])];
    net.warm(&exec, &aged, 2).await;
    // Two proposals at one height: the call runs at each (it read the
    // block's number), on the same thread, and reads its own fork.
    let left = net.propose(3, 2, 1002, &[W::Slot(a(0x15), 0, 11)]);
    let right = net.propose(4, 2, 1002, &[W::Slot(a(0x15), 0, 22)]);
    for _ in 0..2 {
        assert_eq!(exec.call_batch(&aged, left).await.unwrap(), vec![returns(word(11))]);
        assert_eq!(exec.call_batch(&aged, right).await.unwrap(), vec![returns(word(22))]);
    }
    assert_eq!(exec.call_batch(&aged, net.at(2)).await.unwrap(), vec![returns(word(1))]);
    assert_eq!((net.stat("v", |v| v.executed), net.stat("v", |v| v.reused)), (5, 0));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_read_left_without_an_answer_leaves_every_call_of_it_without_one() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    g.deploy(a(0x13), CLOCK);
    g.deploy(a(0x21), SLOT_OF_ARG);
    // A token, followed by slot.
    g.deploy(a(0x22), SLOT_OF_ARG);
    g.storage.insert((a(0x11), U256::ZERO), U256::from(1));
    g.storage.insert((a(0x21), U256::ZERO), U256::from(2));
    g.storage.insert((a(0x22), U256::from(9)), U256::from(3));
    let net = Net::new(g, &[a(0x22)], 0.0, default_answer());
    let exec = net.venue("v");
    // Each read twice, told apart by its gas, after a call of the pool, on
    // the batch's one thread.
    let twice = |c: CallSpec| vec![CallSpec { gas_limit: 7_000_000, ..c.clone() }, c];
    let (pool, eoa, token) = (slot_call(a(0x11), 0), call(a(0x31), &[]), slot_call(a(0x22), 9));
    net.warm(&exec, &[pool.clone(), eoa.clone(), call(a(0x13), &[]), slot_call(a(0x22), 0)], 2).await;
    let cold = || net.stat("v", |v| v.cold);

    // A contract nobody follows yet, and a slot nobody follows of a token
    // followed by slot: both calls of each are warming, the second as the
    // first, though the first read it at the block.
    let p3 = net.propose(3, 2, 1002, &[]);
    let (calls, from) = ([vec![pool.clone()], twice(slot_call(a(0x21), 0)), twice(token.clone())].concat(), cold());
    let why = not_ready(exec.call_batch(&calls, p3).await, "4 of 5 read(s) unanswered");
    assert!(why.contains("4 read state it doesn't follow yet"), "{why}");
    assert_eq!(cold() - from, 4);

    // An account a proposal delegated (EIP-7702), its code unknown until
    // final: both calls of it fail.
    let p4 = net.propose(4, 3, 1003, &[W::Delegate(a(0x31), a(0x13))]);
    let calls = [vec![pool.clone()], twice(eoa.clone())].concat();
    let why = not_ready(exec.call_batch(&calls, p4).await, "2 of 3 read(s) unanswered");
    assert!(why.contains("2 failed: the code of"), "{why}");

    // Once final, every call is answered.
    net.finalize(3);
    net.finalize(4);
    let p5 = net.propose(5, 4, 1004, &[]);
    let calls = [vec![pool], twice(slot_call(a(0x21), 0)), twice(eoa), twice(token)].concat();
    assert_eq!(exec.call_batch(&calls, p5).await.unwrap(), [1, 2, 2, 1004, 1004, 3, 3].map(|w| returns(word(w))));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_answer_that_read_the_block_number_is_kept_two_blocks_and_others_sixty_four() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    g.deploy(a(0x15), AGED);
    let net = Net::new(g, &[], 0.0, default_answer());
    let exec = net.venue("v");
    // `sweep` is asked at every block below, and the venue's last runs
    // swept there.
    let (aged, slot, sweep) = (call(a(0x15), &[]), slot_call(a(0x11), 0), slot_call(a(0x11), 1));
    let all = [aged.clone(), slot.clone(), sweep.clone()];
    net.warm(&exec, &all, 2).await;
    // All answered at height 102.
    exec.call_batch(&all, net.propose(3, 2, 1002, &[])).await.unwrap();
    for (n, height, kept) in
        [(4, 104, [true, true]), (5, 105, [false, true]), (6, 166, [false, true]), (7, 167, [false; 2])]
    {
        exec.call_batch(std::slice::from_ref(&sweep), net.propose_at(n, 2, height, 1003)).await.unwrap();
        let cached = net.evm.cached("v");
        assert_eq!([&aged, &slot].map(|c| cached.contains_key(c)), kept, "at height {height}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_quote_batch_with_more_than_64_calls_to_run_runs_them_on_the_bulk_threads() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    let net = Net::new(g, &[], 0.0, default_answer());
    let exec = net.venue("v");
    net.warm(&exec, &[slot_call(a(0x11), 0)], 2).await;
    let p3 = net.propose(3, 2, 1002, &[]);
    let ran = || {
        let p = net.evm.view().pools;
        (p.fast.calls, p.bulk.calls, p.depth.calls)
    };
    // Every slot of the pool is followed: one no call read runs at once.
    let slots = |from: u64, n: u64| (from..from + n).map(|k| slot_call(a(0x11), k)).collect::<Vec<_>>();
    let (fast, bulk, depth) = ran();
    assert_eq!(exec.call_batch(&slots(100, 64), p3).await.unwrap(), vec![returns(word(0)); 64]);
    assert_eq!(ran(), (fast + 64, bulk, depth));
    let long = slots(200, 65);
    assert_eq!(exec.call_batch(&long, p3).await.unwrap(), vec![returns(word(0)); 65]);
    assert_eq!(ran(), (fast + 64, bulk + 65, depth));
    // As long, but 64 of its calls reuse their answers: the one that runs
    // does on the fast thread.
    let mut again = long;
    again[0] = slot_call(a(0x11), 300);
    let p4 = net.propose(4, 3, 1003, &[]);
    assert_eq!(exec.call_batch(&again, p4).await.unwrap(), vec![returns(word(0)); 65]);
    assert_eq!(ran(), (fast + 65, bulk + 65, depth));
    // The quotes a frame waits for run whole on the fast threads, however
    // long, with the venue's answers: its quotes reuse them.
    let watched = net.evm.watched_executor("v");
    assert_eq!(watched.call_batch(&slots(600, 65), p4).await.unwrap(), vec![returns(word(0)); 65]);
    assert_eq!(ran(), (fast + 130, bulk + 65, depth));
    assert_eq!(exec.call_batch(&slots(600, 65), p4).await.unwrap(), vec![returns(word(0)); 65]);
    assert_eq!(ran(), (fast + 130, bulk + 65, depth));
    assert_eq!(net.evm.view().venues.len(), 1, "one venue, one cache");

    // Below 3 threads, one pool runs every batch: a long one, and a depth
    // pass.
    let one = Evm::new(net.mirror.clone(), None, EvmConfig { threads: 2, shadow_sample: 0.0 }, |_| {});
    assert_eq!(one.executor("v").call_batch(&slots(400, 65), p4).await.unwrap(), vec![returns(word(0)); 65]);
    assert_eq!(one.depth_executor("v").call_batch(&slots(500, 3), p4).await.unwrap(), vec![returns(word(0)); 3]);
    let p = one.view().pools;
    assert_eq!([p.fast.calls, p.bulk.calls, p.depth.calls], [68, 0, 0]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_long_batch_on_the_bulk_threads_never_holds_up_a_short_one() {
    let mut g = World::default();
    g.deploy(a(0x13), CLOCK);
    for n in 0x40..0x81 {
        g.deploy(a(n), SLOT_OF_ARG);
    }
    let net = Net::new(g, &[], 0.0, default_answer());
    let (long, short) = (net.venue("long"), net.venue("short"));
    let clock = [call(a(0x13), &[])];
    net.warm(&short, &clock, 2).await;
    // The base holds what the clock reads from here on.
    short.call_batch(&clock, net.propose(3, 2, 1002, &[])).await.unwrap();
    let p4 = net.propose(4, 3, 1003, &[]);
    // 65 calls reading state nobody follows yet, each read of the node
    // 50 ms: the bulk thread is taken for seconds.
    *net.chain.pause.lock() = Duration::from_millis(50);
    let calls: Vec<CallSpec> = (0x40..0x81).map(|n| slot_call(a(n), 1)).collect();
    let read = net.chain.batches.load(Ordering::Relaxed);
    let running = tokio::spawn(async move { long.call_batch(&calls, p4).await });
    eventually("the long batch's reads", || net.chain.batches.load(Ordering::Relaxed) > read).await;
    let t = std::time::Instant::now();
    assert_eq!(short.call_batch(&clock, p4).await.unwrap(), vec![returns(word(1003))]);
    assert!(t.elapsed() < Duration::from_millis(200), "{:?}", t.elapsed());
    assert!(!running.is_finished());
    // Past its deadline, the long batch stops at its next read.
    running.abort();
    eventually("the long batch's calls", || net.evm.view().pools.bulk.calls > 0).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn depth_passes_share_their_venues_answers_on_threads_of_their_own() {
    let mut g = World::default();
    g.deploy(a(0x11), SLOT_OF_ARG);
    g.storage.insert((a(0x11), U256::ZERO), U256::from(1));
    for n in 0x40..0x50 {
        g.deploy(a(n), SLOT_OF_ARG);
    }
    let net = Net::new(g, &[], 0.0, default_answer());
    let (quotes, depth) = (net.venue("v"), net.depth("v"));
    // A grid of 80 calls, more than a quote batch runs on the fast threads:
    // all on the depth thread.
    let grid: Vec<CallSpec> = (0..80).map(|k| slot_call(a(0x11), k)).collect();
    net.warm(&depth, &grid, 2).await;
    let p3 = net.propose(3, 2, 1002, &[]);
    let ran = || {
        let p = net.evm.view().pools;
        (p.fast.calls, p.bulk.calls, p.depth.calls)
    };
    let (fast, bulk, threads) = ran();
    let got = depth.call_batch(&grid, p3).await.unwrap();
    assert_eq!(got[..2], [returns(word(1)), returns(word(0))]);
    assert_eq!(ran(), (fast, bulk, threads + 80));
    // The venue's quotes reuse the depth pass's answers: one venue, one
    // cache, one set of stats.
    assert_eq!(quotes.call_batch(&grid[..8], p3).await.unwrap(), got[..8]);
    assert_eq!(ran(), (fast, bulk, threads + 80));
    let v = net.evm.view();
    assert_eq!(v.venues.len(), 1);
    assert_eq!((v.venues[0].executed, v.venues[0].reused), (80, 8));

    // At shutdown a depth pass stops at its next read as a quote's does,
    // and is waited for.
    *net.chain.pause.lock() = Duration::from_millis(40);
    let cold: Vec<CallSpec> = (0x40..0x50).map(|n| slot_call(a(n), 1)).collect();
    let read = net.chain.batches.load(Ordering::Relaxed);
    let running = {
        let depth = depth.clone();
        tokio::spawn(async move { depth.call_batch(&cold, p3).await })
    };
    eventually("the depth pass's reads", || net.chain.batches.load(Ordering::Relaxed) > read).await;
    let t = std::time::Instant::now();
    net.evm.shutdown(Duration::from_secs(5)).await;
    assert!(t.elapsed() < Duration::from_millis(500), "{:?}", t.elapsed());
    not_ready(running.await.unwrap(), "cut short");
    not_ready(depth.call_batch(&grid[..1], p3).await, "stopping");
    not_ready(quotes.call_batch(&grid[..1], p3).await, "stopping");
}

#[test]
fn the_threads_given_split_between_the_three_pools_and_below_3_make_one() {
    let net = Net::new(World::default(), &[], 0.0, default_answer());
    for (threads, pools) in [
        (1, [1, 0, 0]),
        (2, [2, 0, 0]),
        (3, [1, 1, 1]),
        (4, [1, 2, 1]),
        (5, [2, 2, 1]),
        (6, [2, 3, 1]),
        (8, [3, 4, 1]),
        (12, [4, 6, 2]),
    ] {
        let evm = Evm::new(net.mirror.clone(), None, EvmConfig { threads, shadow_sample: 0.0 }, |_| {});
        let v = evm.view();
        assert_eq!([v.pools.fast.threads, v.pools.bulk.threads, v.pools.depth.threads], pools, "{threads}");
        assert_eq!(v.threads, threads);
    }
}
