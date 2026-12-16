//! The state quotes read, followed from the execution-event ring
//! (docs/architecture.md → In-process quoting).
//!
//! - The base: the newest final block, holding the value at its hash of each
//!   account and slot a quote has read. Only a final block ever seeds it,
//!   read pinned to that block's hash; a final block's changes update the
//!   entries the base holds, and an entry it doesn't hold is read at the base
//!   when a quote needs it. So every entry is the value at the base's hash.
//! - An overlay per proposal that finished executing: its watched changes,
//!   keyed by consensus block id and linked to its parent by hash. A view at a
//!   proposal is its chain of overlays down to the base; a fork is another
//!   chain, and a proposal that lost its height is dropped.
//! - Code by hash (immutable, kept across invalidations) and the hashes of
//!   the last 256 final blocks, for `BLOCKHASH`.
//!
//! The mirror serves an account or slot only once the ring copies its changes
//! into every block a view spans. A quote that reads one it doesn't follow
//! yet goes unanswered (`NotReady`), and the key is added to the reader's
//! watch set (`mpamm_ring::grow`, generation G): blocks read with generation
//! G or later carry its changes, so it is served from the first base at or
//! past G. To find every such key in one pass, a call reads them at its own
//! block, each at most once per view and thread, and only the view keeps
//! them: never the base.
//! Anything lost (a ring gap, a record error, a final block the ring
//! couldn't deliver, fallback mode) invalidates the mirror: no quote is
//! answered until the next final block seeds a new base.
//!
//! The ring streams changes, not the state before them: the node is read
//! only to hydrate the mirror (at a final block's hash for the base, at a
//! view's block for a key not followed yet), never to answer a quote.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};

use alloy_primitives::{keccak256, Address, B256, KECCAK256_EMPTY, U256};
use arc_swap::ArcSwap;
use evm2::bytecode::Bytecode;
use mpamm_core::BlockRef;
use mpamm_ring::{AccessAt, Block, BlockEnv, Executed, Output, StateDiff, StateFilter, WatchSet};
use parking_lot::{Mutex, RwLock};
use serde::Serialize;

use crate::fetch::{Fetch, Fetched};

/// Proposals a view may span above the base (Monad finalizes 2–3 behind).
const MAX_CHAIN: usize = 32;

/// The next view's id: never 0, never reused in the process.
static NEXT_VIEW: AtomicU64 = AtomicU64::new(1);

/// An account as contracts see it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Header {
    pub balance: U256,
    pub nonce: u64,
    pub code_hash: B256,
}

impl Header {
    /// `None` for an empty account: EIP-161 reads it as absent.
    fn live(self) -> Option<Self> {
        (!(self.balance.is_zero() && self.nonce == 0 && self.code_hash == KECCAK256_EMPTY)).then_some(self)
    }

    fn of(f: &Fetched) -> Option<Self> {
        let code_hash = if f.code.is_empty() { KECCAK256_EMPTY } else { keccak256(&f.code) };
        Header { balance: f.balance, nonce: f.nonce, code_hash }.live()
    }
}

/// What a call reads: an account, or one storage slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Key {
    Account(Address),
    Slot(Address, U256),
}

/// Why a view can't answer a read.
#[derive(Debug, Clone)]
pub(crate) enum Miss {
    /// The mirror doesn't follow the key over the whole view yet.
    Cold(Key),
    /// Anything else: a read of the node failed, the view went stale, an
    /// account's code changed in a block not yet final.
    Failed(String),
}

/// An account after a proposal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum After {
    Known(Option<Header>),
    /// Its code may have changed (a creation, an EIP-7702 authorization) and
    /// the ring doesn't say to what: read again once final.
    CodeUnknown,
}

struct Overlay {
    id: B256,
    number: u64,
    hash: B256,
    parent_hash: B256,
    watch_gen: u64,
    env: BlockEnv,
    storage: HashMap<(Address, U256), U256>,
    accounts: HashMap<Address, After>,
}

impl Overlay {
    fn new(
        id: [u8; 32],
        number: u64,
        hash: [u8; 32],
        parent_hash: [u8; 32],
        watch_gen: u64,
        env: BlockEnv,
        diff: &StateDiff,
    ) -> Self {
        // The diff is in block order: the last change to a slot or account
        // is its state after the block.
        let storage = diff
            .storage
            .iter()
            .map(|w| ((Address::from(w.address), U256::from_be_bytes(w.key)), U256::from_be_bytes(w.end)))
            .collect();
        let mut accounts: HashMap<Address, (AccessAt, After)> = HashMap::new();
        for a in &diff.accounts {
            // An account without nonce or code whose nonce moved was created
            // (or sent its first transaction), funded or not: the ring names
            // only the code it had before, so its code is unknown until a
            // later access names it.
            let fresh = a.prestate_nonce == 0 && B256::from(a.code_hash) == KECCAK256_EMPTY;
            let after = if fresh && a.nonce.is_some() {
                After::CodeUnknown
            } else {
                After::Known(
                    Header {
                        balance: U256::from_be_bytes(a.balance.unwrap_or(a.prestate_balance)),
                        nonce: a.nonce.unwrap_or(a.prestate_nonce),
                        code_hash: B256::from(a.code_hash),
                    }
                    .live(),
                )
            };
            accounts.insert(Address::from(a.address), (a.at, after));
        }
        // An authorization may set the authority's code from its transaction
        // on; an access in a later transaction names the code it left.
        for auth in &diff.authorizations {
            let at = AccessAt {
                context: AccessAt::TRANSACTION,
                txn: Some(auth.txn_index),
                account: u32::MAX,
                index: u32::MAX,
            };
            let e = accounts.entry(Address::from(auth.authority)).or_insert((at, After::CodeUnknown));
            if e.0 <= at {
                *e = (at, After::CodeUnknown);
            }
        }
        Self {
            id: B256::from(id),
            number,
            hash: B256::from(hash),
            parent_hash: B256::from(parent_hash),
            watch_gen,
            env,
            storage,
            accounts: accounts.into_iter().map(|(a, (_, after))| (a, after)).collect(),
        }
    }
}

struct Base {
    number: u64,
    hash: B256,
    watch_gen: u64,
    env: BlockEnv,
    accounts: HashMap<Address, Option<Header>>,
    storage: HashMap<(Address, U256), U256>,
}

impl Base {
    /// A new base at a final block, holding nothing yet: every entry is read
    /// at its hash when first needed.
    fn at(o: &Overlay) -> Self {
        Self {
            number: o.number,
            hash: o.hash,
            watch_gen: o.watch_gen,
            env: o.env,
            accounts: HashMap::new(),
            storage: HashMap::new(),
        }
    }

    /// The next final block: its changes to what the base holds.
    fn fold(&mut self, o: &Overlay) {
        for (k, v) in &o.storage {
            if let Some(x) = self.storage.get_mut(k) {
                *x = *v;
            }
        }
        for (a, after) in &o.accounts {
            match after {
                After::Known(h) => {
                    if let Some(x) = self.accounts.get_mut(a) {
                        *x = *h;
                    }
                }
                After::CodeUnknown => {
                    self.accounts.remove(a);
                }
            }
        }
        (self.number, self.hash, self.watch_gen, self.env) = (o.number, o.hash, o.watch_gen, o.env);
    }
}

/// What the ring copies for the mirror, by the watch generation it started
/// copying from.
#[derive(Default)]
struct Cover {
    /// Accounts followed, and whether every slot is (else only `slots`).
    accounts: HashMap<Address, (u64, bool)>,
    slots: HashMap<(Address, U256), u64>,
}

impl Cover {
    fn since(&self, key: &Key) -> Option<u64> {
        match key {
            Key::Account(a) => self.accounts.get(a).map(|(g, _)| *g),
            Key::Slot(a, k) => match self.accounts.get(a)? {
                (g, true) => Some(*g),
                (g, false) => self.slots.get(&(*a, *k)).map(|s| (*s).max(*g)),
            },
        }
    }
}

struct Inner {
    /// Bumped whenever the base is dropped or replaced: a value read for an
    /// older base is never kept.
    epoch: u64,
    base: Option<Base>,
    /// By consensus block id.
    overlays: HashMap<B256, Arc<Overlay>>,
    cover: Cover,
}

/// The hashes of recent final blocks, by number modulo 256.
struct Hashes(Vec<(u64, B256)>);

impl Hashes {
    fn put(&mut self, number: u64, hash: B256) {
        self.0[(number % 256) as usize] = (number, hash);
    }

    fn get(&self, number: u64) -> Option<B256> {
        let (n, h) = self.0[(number % 256) as usize];
        (n == number && !h.is_zero()).then_some(h)
    }
}

#[derive(Default)]
struct Stats {
    folded: AtomicU64,
    seeded: AtomicU64,
    invalidations: AtomicU64,
    base_reads: AtomicU64,
    unfollowed_reads: AtomicU64,
    code_rereads: AtomicU64,
    last_invalidation: Mutex<Option<String>>,
}

/// The mirror on the health endpoint.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MirrorView {
    /// The final block the base is at (none: invalidated or not seeded yet).
    pub base_block: Option<u64>,
    pub base_watch_gen: Option<u64>,
    pub proposals: usize,
    /// What the base holds.
    pub accounts: usize,
    pub slots: usize,
    pub code: usize,
    /// What the ring copies for the mirror.
    pub followed_accounts: usize,
    pub followed_slots: usize,
    pub folded: u64,
    pub seeded: u64,
    pub invalidations: u64,
    pub last_invalidation: Option<String>,
    /// Accounts and slots read from the node at the base's hash.
    pub base_reads: u64,
    /// Accounts and slots not followed yet, read from the node at a view's
    /// block (each at most once per view and thread). Both stay flat once
    /// every venue is warm.
    pub unfollowed_reads: u64,
    /// Accounts read again because a block saw another code hash.
    pub code_rereads: u64,
}

pub struct StateMirror {
    inner: RwLock<Inner>,
    code: RwLock<HashMap<B256, Bytecode>>,
    hashes: Mutex<Hashes>,
    /// The reader's watch set, which the mirror grows.
    watch: Arc<ArcSwap<WatchSet>>,
    fetch: Arc<dyn Fetch>,
    /// Contracts followed by slot: every transfer on Monad writes them.
    shared: HashSet<Address>,
    stats: Stats,
}

impl StateMirror {
    /// `shared` (the registry's tokens) and any contract the watch set
    /// already follows by slot are followed by slot; other contracts whole.
    /// What the watch set copies already is followed from its generation.
    pub fn new(
        watch: Arc<ArcSwap<WatchSet>>,
        fetch: Arc<dyn Fetch>,
        shared: impl IntoIterator<Item = [u8; 20]>,
    ) -> Arc<Self> {
        let watching = watch.load_full();
        let mut cover = Cover::default();
        for (a, filter) in &watching.state {
            let a = Address::from(*a);
            let by_slot = match filter {
                StateFilter::AllSlots => false,
                StateFilter::Slots(slots) => {
                    cover.slots.extend(slots.iter().map(|k| ((a, U256::from_be_bytes(*k)), watching.watch_gen)));
                    true
                }
            };
            cover.accounts.insert(a, (watching.watch_gen, !by_slot));
        }
        Arc::new(Self {
            inner: RwLock::new(Inner { epoch: 0, base: None, overlays: HashMap::new(), cover }),
            code: RwLock::new(HashMap::new()),
            hashes: Mutex::new(Hashes(vec![(u64::MAX, B256::ZERO); 256])),
            watch,
            fetch,
            shared: shared.into_iter().map(Address::from).collect(),
            stats: Stats::default(),
        })
    }

    /// Follows one output of the ring's tracker. The reader calls it for
    /// every output before handing the block on, so a proposal is in the
    /// mirror before anything quotes it.
    pub fn apply(&self, o: &Output) {
        match o {
            Output::Executed(e) => self.executed(e),
            Output::Final(b) => self.finalized(b),
            Output::Abandoned(b) => {
                self.inner.write().overlays.remove(&B256::from(b.start.id));
            }
            Output::Lost => self.invalidate("the ring reader lost events"),
            Output::Missing { number, reason } => {
                self.invalidate(&format!("final block {number} unusable from the ring ({reason:?})"))
            }
            Output::Voted { .. } | Output::Verified { .. } => {}
        }
    }

    /// Forgets every state the mirror holds (code aside): no quote is
    /// answered until the next final block seeds a new base.
    pub fn invalidate(&self, why: &str) {
        let mut inner = self.inner.write();
        let held = inner.base.is_some() || !inner.overlays.is_empty();
        inner.epoch += 1;
        inner.base = None;
        inner.overlays.clear();
        drop(inner);
        self.stats.invalidations.fetch_add(1, Ordering::Relaxed);
        *self.stats.last_invalidation.lock() = Some(why.to_string());
        // What caused it has its own note (a ring gap, fallback mode).
        if held {
            tracing::info!(target: "evm", "state mirror invalidated: {why}; quotes wait for the next final block");
        }
    }

    fn executed(&self, e: &Executed) {
        // A view through an incomplete proposal never resolves: no quote of
        // it is answered.
        if !e.complete {
            return;
        }
        let o = Overlay::new(e.id, e.number, e.hash, e.parent_hash, e.watch_gen, e.env, &e.diff);
        let mut inner = self.inner.write();
        if let Some(base) = inner.base.as_mut() {
            if o.number <= base.number {
                return;
            }
            // A code hash the block found that the base's header disagrees
            // with: the header is read again at the base.
            for a in &e.diff.accounts {
                let addr = Address::from(a.address);
                let held = base.accounts.get(&addr).map(|h| h.map_or(KECCAK256_EMPTY, |h| h.code_hash));
                if held.is_some_and(|c| c != B256::from(a.code_hash)) {
                    base.accounts.remove(&addr);
                    self.stats.code_rereads.fetch_add(1, Ordering::Relaxed);
                }
            }
        }
        inner.overlays.insert(o.id, Arc::new(o));
    }

    fn finalized(&self, b: &Block) {
        let Some(end) = b.end else { return };
        let s = &b.start;
        let mut inner = self.inner.write();
        let o = inner.overlays.remove(&B256::from(s.id)).unwrap_or_else(|| {
            Arc::new(Overlay::new(s.id, s.number, end.hash, s.parent_hash, s.watch_gen, s.env(), &b.diff))
        });
        match inner.base.as_mut() {
            Some(base) if base.hash == o.parent_hash => {
                base.fold(&o);
                self.stats.folded.fetch_add(1, Ordering::Relaxed);
            }
            // The first final block, or one that doesn't build on the base (a
            // final block was lost): a new base, read at this block's hash.
            _ => {
                inner.epoch += 1;
                inner.base = Some(Base::at(&o));
                self.stats.seeded.fetch_add(1, Ordering::Relaxed);
            }
        }
        inner.overlays.retain(|_, x| x.number > o.number);
        drop(inner);
        let mut hashes = self.hashes.lock();
        hashes.put(o.number, o.hash);
        if let Some(parent) = o.number.checked_sub(1) {
            hashes.put(parent, o.parent_hash);
        }
    }

    fn is_shared(&self, watching: &WatchSet, a: &Address) -> bool {
        self.shared.contains(a) || matches!(watching.state.get(&a.into_array()), Some(StateFilter::Slots(_)))
    }

    /// Adds keys a call read and the mirror doesn't follow to the reader's
    /// watch set. Returns the generation from which the ring copies all of
    /// them: a view whose blocks were all read with it serves them.
    pub(crate) fn follow(&self, keys: &[Key]) -> u64 {
        let watching = self.watch.load_full();
        let mut add = WatchSet::default();
        let mut shared = HashMap::new();
        for key in keys {
            let (a, slot) = match *key {
                Key::Account(a) => (a, None),
                Key::Slot(a, k) => (a, Some(k)),
            };
            let by_slot = *shared.entry(a).or_insert_with(|| self.is_shared(&watching, &a));
            let filter = if by_slot {
                StateFilter::Slots(slot.map(|k| HashSet::from([k.to_be_bytes::<32>()])).unwrap_or_default())
            } else {
                StateFilter::AllSlots
            };
            add.merge(&WatchSet { state: HashMap::from([(a.into_array(), filter)]), ..WatchSet::default() });
        }
        let (since, _) = mpamm_ring::grow(&self.watch, &add);
        let mut inner = self.inner.write();
        let cover = &mut inner.cover;
        for key in keys {
            let (a, slot) = match *key {
                Key::Account(a) => (a, None),
                Key::Slot(a, k) => (a, Some(k)),
            };
            let whole = !shared[&a];
            let followed = cover.accounts.entry(a).or_insert((since, whole));
            // Followed by slot until the watch set took every slot of it (a
            // filter only widens): from `since` the ring copies them all.
            if whole && !followed.1 {
                *followed = (since, true);
            }
            if let (Some(k), false) = (slot, whole) {
                cover.slots.entry((a, k)).or_insert(since);
            }
        }
        keys.iter().filter_map(|k| cover.since(k)).max().unwrap_or(since)
    }

    /// The state at a block the ring delivered: a proposal that finished
    /// executing, or the base itself. `None` while the mirror has no base or
    /// the block doesn't chain to it.
    pub(crate) fn view(self: &Arc<Self>, block: &BlockRef) -> Option<View> {
        let inner = self.inner.read();
        let base = inner.base.as_ref()?;
        let hash = B256::from(block.hash);
        let mut chain: Vec<Arc<Overlay>> = Vec::new();
        if hash != base.hash {
            let mut cur = inner.overlays.get(&B256::from(block.id)).filter(|o| o.hash == hash)?.clone();
            loop {
                let parent = cur.parent_hash;
                chain.push(cur);
                if parent == base.hash {
                    break;
                }
                if chain.len() >= MAX_CHAIN {
                    return None;
                }
                cur = inner.overlays.values().find(|o| o.hash == parent)?.clone();
            }
        }
        let (number, env) = chain.first().map_or((base.number, base.env), |o| (o.number, o.env));
        let watch_gen = chain.iter().map(|o| o.watch_gen).fold(base.watch_gen, u64::min);
        let mut bases: Vec<B256> = chain.iter().map(|o| o.hash).collect();
        bases.push(base.hash);
        Some(View {
            id: NEXT_VIEW.fetch_add(1, Ordering::Relaxed),
            mirror: self.clone(),
            epoch: inner.epoch,
            chain,
            bases,
            number,
            hash,
            env,
            watch_gen,
            scratch_accounts: Mutex::default(),
            scratch_slots: Mutex::default(),
        })
    }

    /// Why there is no view of `block`: the reason its batch is unanswered.
    pub(crate) fn no_view(&self, block: &BlockRef) -> String {
        let at = format!("state mirror has no view of block {}", block.number);
        let inner = self.inner.read();
        match &inner.base {
            Some(b) => format!("{at}: neither the base (block {}) nor a proposal on it the ring delivered", b.number),
            None => match self.stats.last_invalidation.lock().as_deref() {
                Some(why) => format!("{at}: invalidated ({why}), waiting for the next final block"),
                None => format!("{at}: no final block yet"),
            },
        }
    }

    /// Records code read from the node under its hash; returns the account.
    fn learn(&self, f: &Fetched) -> Option<Header> {
        let header = Header::of(f);
        if let Some(h) = header.filter(|h| h.code_hash != KECCAK256_EMPTY) {
            self.code.write().entry(h.code_hash).or_insert_with(|| Bytecode::from_stored(f.code.clone()));
        }
        header
    }

    /// Keeps an entry read at the base numbered `number` if the base is
    /// still that block: every entry is the value at the base's hash.
    fn keep(&self, epoch: u64, number: u64, put: impl FnOnce(&mut Base)) {
        let mut inner = self.inner.write();
        if inner.epoch == epoch {
            if let Some(base) = inner.base.as_mut().filter(|b| b.number == number) {
                put(base);
            }
        }
    }

    pub fn view_stats(&self) -> MirrorView {
        let inner = self.inner.read();
        let base = inner.base.as_ref();
        MirrorView {
            base_block: base.map(|b| b.number),
            base_watch_gen: base.map(|b| b.watch_gen),
            proposals: inner.overlays.len(),
            accounts: base.map_or(0, |b| b.accounts.len()),
            slots: base.map_or(0, |b| b.storage.len()),
            code: self.code.read().len(),
            followed_accounts: inner.cover.accounts.len(),
            followed_slots: inner.cover.slots.len(),
            folded: self.stats.folded.load(Ordering::Relaxed),
            seeded: self.stats.seeded.load(Ordering::Relaxed),
            invalidations: self.stats.invalidations.load(Ordering::Relaxed),
            last_invalidation: self.stats.last_invalidation.lock().clone(),
            base_reads: self.stats.base_reads.load(Ordering::Relaxed),
            unfollowed_reads: self.stats.unfollowed_reads.load(Ordering::Relaxed),
            code_rereads: self.stats.code_rereads.load(Ordering::Relaxed),
        }
    }
}

/// The state at one block, as a call executes against it.
pub(crate) struct View {
    /// This view's own, in the whole process: what an EVM thread read of
    /// it is kept for that view's calls only.
    pub id: u64,
    mirror: Arc<StateMirror>,
    epoch: u64,
    /// The proposals from the block down to the base, newest first.
    chain: Vec<Arc<Overlay>>,
    /// The hashes the base may have while the view holds: its own when the
    /// view was taken, or a proposal of the chain that finalized since.
    bases: Vec<B256>,
    pub number: u64,
    pub hash: B256,
    pub env: BlockEnv,
    /// The oldest watch generation among the blocks the view spans: a key
    /// followed since then is whole in it.
    pub watch_gen: u64,
    /// What calls read at this block of state the mirror doesn't follow, so
    /// a pass reads each such key once (a 1,224-call warming pass reads the
    /// same slots over and over), or once per thread that misses it at the
    /// same moment: the node isn't read under the lock. Dropped with the
    /// view and never written to the base: the block may not be final.
    scratch_accounts: Mutex<HashMap<Address, Option<Header>>>,
    scratch_slots: Mutex<HashMap<(Address, U256), U256>>,
}

impl View {
    fn base<'i>(&self, inner: &'i Inner) -> Result<&'i Base, Miss> {
        inner
            .base
            .as_ref()
            .filter(|b| inner.epoch == self.epoch && self.bases.contains(&b.hash))
            .ok_or_else(|| Miss::Failed(format!("the mirror moved past block {}", self.number)))
    }

    fn covered(&self, inner: &Inner, key: Key) -> Result<(), Miss> {
        match inner.cover.since(&key) {
            Some(g) if g <= self.watch_gen => Ok(()),
            _ => Err(Miss::Cold(key)),
        }
    }

    /// The base's hash and number, if `key` is followed and the base doesn't
    /// hold it; its value if the base holds it.
    fn at_base<T: Copy>(
        &self,
        key: Key,
        held: impl FnOnce(&Base) -> Option<T>,
    ) -> Result<Result<T, (B256, u64)>, Miss> {
        let inner = self.mirror.inner.read();
        let base = self.base(&inner)?;
        self.covered(&inner, key)?;
        Ok(held(base).ok_or((base.hash, base.number)))
    }

    /// An account at the view's block: from its proposals, else from the
    /// base (read at the base's hash the first time). Only an account the
    /// mirror follows over the whole view is served, even one a proposal
    /// changed: a call served that way would never find it unfollowed, and
    /// would wait for it to warm for ever.
    pub fn account(&self, a: Address) -> Result<Option<Header>, Miss> {
        let held = self.at_base(Key::Account(a), |b| b.accounts.get(&a).copied())?;
        for o in &self.chain {
            match o.accounts.get(&a) {
                Some(After::Known(h)) => return Ok(*h),
                Some(After::CodeUnknown) => {
                    return Err(Miss::Failed(format!("the code of {a} changed at block {}, not yet final", o.number)))
                }
                None => {}
            }
        }
        let (at, number) = match held {
            Ok(h) => return Ok(h),
            Err(at) => at,
        };
        self.mirror.stats.base_reads.fetch_add(1, Ordering::Relaxed);
        let f = self.mirror.fetch.accounts(&[a], at).map_err(Miss::Failed)?;
        let header = self.mirror.learn(&f[0]);
        self.mirror.keep(self.epoch, number, |b| {
            b.accounts.entry(a).or_insert(header);
        });
        Ok(header)
    }

    /// A storage slot at the view's block (followed, as an account is).
    pub fn storage(&self, a: Address, k: U256) -> Result<U256, Miss> {
        let held = self.at_base(Key::Slot(a, k), |b| b.storage.get(&(a, k)).copied())?;
        for o in &self.chain {
            if let Some(v) = o.storage.get(&(a, k)) {
                return Ok(*v);
            }
        }
        let (at, number) = match held {
            Ok(v) => return Ok(v),
            Err(at) => at,
        };
        self.mirror.stats.base_reads.fetch_add(1, Ordering::Relaxed);
        let v = self.mirror.fetch.storage(&[(a, k)], at).map_err(Miss::Failed)?[0];
        self.mirror.keep(self.epoch, number, |b| {
            b.storage.entry((a, k)).or_insert(v);
        });
        Ok(v)
    }

    /// Reads at the base, in one batch per kind, every followed key in
    /// `keys` the view would read from the base and the base doesn't hold:
    /// a call's first run after its keys became followed reads them at once.
    pub fn prefetch(&self, keys: &[Key]) {
        let in_chain = |k: &Key| match k {
            Key::Account(a) => self.chain.iter().any(|o| o.accounts.contains_key(a)),
            Key::Slot(a, s) => self.chain.iter().any(|o| o.storage.contains_key(&(*a, *s))),
        };
        let (at, number, accounts, slots) = {
            let inner = self.mirror.inner.read();
            let Ok(base) = self.base(&inner) else { return };
            let (mut accounts, mut slots) = (Vec::new(), Vec::new());
            for k in keys {
                if in_chain(k) || self.covered(&inner, *k).is_err() {
                    continue;
                }
                match *k {
                    Key::Account(a) if !base.accounts.contains_key(&a) => accounts.push(a),
                    Key::Slot(a, s) if !base.storage.contains_key(&(a, s)) => slots.push((a, s)),
                    _ => {}
                }
            }
            (base.hash, base.number, accounts, slots)
        };
        let stats = &self.mirror.stats;
        if !accounts.is_empty() {
            stats.base_reads.fetch_add(accounts.len() as u64, Ordering::Relaxed);
            if let Ok(fs) = self.mirror.fetch.accounts(&accounts, at) {
                let headers: Vec<Option<Header>> = fs.iter().map(|f| self.mirror.learn(f)).collect();
                self.mirror.keep(self.epoch, number, |b| {
                    for (a, h) in accounts.iter().zip(headers) {
                        b.accounts.entry(*a).or_insert(h);
                    }
                });
            }
        }
        if !slots.is_empty() {
            stats.base_reads.fetch_add(slots.len() as u64, Ordering::Relaxed);
            if let Ok(vs) = self.mirror.fetch.storage(&slots, at) {
                self.mirror.keep(self.epoch, number, |b| {
                    for (k, v) in slots.iter().zip(vs) {
                        b.storage.entry(*k).or_insert(v);
                    }
                });
            }
        }
    }

    /// Each key in `keys` the mirror follows over the whole view, under one
    /// lock and without reading the node: what the view holds for it, or
    /// `None` where the base reads it first. A key it doesn't follow yet is
    /// left out: a call that read one is still warming, and has no answer.
    /// An answer is reused only if every key it read still holds what it
    /// read.
    pub fn peek_all(&self, keys: impl IntoIterator<Item = Key>) -> HashMap<Key, Option<Seen>> {
        let inner = self.mirror.inner.read();
        let Ok(base) = self.base(&inner) else { return HashMap::new() };
        keys.into_iter().filter(|k| self.covered(&inner, *k).is_ok()).map(|k| (k, self.held(base, k))).collect()
    }

    /// What the view holds for a followed key: its proposals' last change,
    /// else the base's entry.
    fn held(&self, base: &Base, key: Key) -> Option<Seen> {
        for o in &self.chain {
            match key {
                Key::Account(a) => match o.accounts.get(&a) {
                    Some(After::Known(h)) => return Some(Seen::Account(*h)),
                    Some(After::CodeUnknown) => return None,
                    None => {}
                },
                Key::Slot(a, k) => {
                    if let Some(v) = o.storage.get(&(a, k)) {
                        return Some(Seen::Slot(*v));
                    }
                }
            }
        }
        match key {
            Key::Account(a) => base.accounts.get(&a).map(|h| Seen::Account(*h)),
            Key::Slot(a, k) => base.storage.get(&(a, k)).map(|v| Seen::Slot(*v)),
        }
    }

    /// The account's code: by hash, read from the node the first time. Code
    /// is keyed by its hash, so the base's or this block's will do, and a
    /// read that fails at one is made at the other.
    pub fn code(&self, a: Address, h: &Header) -> Result<Bytecode, String> {
        if h.code_hash == KECCAK256_EMPTY {
            return Ok(Bytecode::new());
        }
        if let Some(c) = self.mirror.code.read().get(&h.code_hash) {
            return Ok(c.clone());
        }
        let base = self.mirror.inner.read().base.as_ref().map(|b| b.hash);
        let mut why = String::new();
        for at in base.into_iter().filter(|b| *b != self.hash).chain([self.hash]) {
            why = match self.mirror.fetch.accounts(&[a], at) {
                Ok(f) => {
                    self.mirror.learn(&f[0]);
                    if let Some(c) = self.mirror.code.read().get(&h.code_hash) {
                        return Ok(c.clone());
                    }
                    format!("no code of {a} hashes to {}", h.code_hash)
                }
                Err(e) => e,
            };
        }
        Err(why)
    }

    pub fn code_by_hash(&self, hash: &B256) -> Option<Bytecode> {
        if *hash == KECCAK256_EMPTY {
            return Some(Bytecode::new());
        }
        self.mirror.code.read().get(hash).cloned()
    }

    /// The hash of block `number`, below the view's block.
    pub fn block_hash(&self, number: u64) -> Result<B256, String> {
        if let Some(o) = self.chain.iter().find(|o| o.number == number + 1) {
            return Ok(o.parent_hash);
        }
        self.mirror.hashes.lock().get(number).ok_or_else(|| format!("the hash of block {number} is not known"))
    }

    /// Reads at this block an account the mirror doesn't follow: what a call
    /// that can't be served reads to find everything else it would read.
    /// Kept for the view's other calls only (the block may not be final).
    pub fn unfollowed_account(&self, a: Address) -> Result<Option<Header>, String> {
        if let Some(h) = self.scratch_accounts.lock().get(&a) {
            return Ok(*h);
        }
        self.mirror.stats.unfollowed_reads.fetch_add(1, Ordering::Relaxed);
        let f = self.mirror.fetch.accounts(&[a], self.hash)?;
        let header = self.mirror.learn(&f[0]);
        self.scratch_accounts.lock().insert(a, header);
        Ok(header)
    }

    /// A slot the mirror doesn't follow, read at this block (kept as an
    /// account is).
    pub fn unfollowed_storage(&self, a: Address, k: U256) -> Result<U256, String> {
        if let Some(v) = self.scratch_slots.lock().get(&(a, k)) {
            return Ok(*v);
        }
        self.mirror.stats.unfollowed_reads.fetch_add(1, Ordering::Relaxed);
        let v = self.mirror.fetch.storage(&[(a, k)], self.hash)?[0];
        self.scratch_slots.lock().insert((a, k), v);
        Ok(v)
    }
}

/// A value a call read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Seen {
    Account(Option<Header>),
    Slot(U256),
}
