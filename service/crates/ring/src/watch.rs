//! What the reader copies out of the ring. Everything else is skipped without
//! an allocation: at 10k transactions a second the reader has about 10 µs per
//! event, so the filter runs on the payload head before any copy.
//!
//! Two publishers grow the set the reader copies with: the pipeline's venue
//! discovery (logs, transactions) and the state mirror (accounts and slots it
//! executes against). Both go through [`grow`], so neither loses the other's
//! additions, and every growth takes a new `watch_gen`. The reader swaps sets
//! only at a `BLOCK_START` and stamps the generation on the block, so a block
//! either has everything a generation watches or was read with an older one.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use arc_swap::ArcSwap;

use crate::event::{Addr, B32};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TopicFilter {
    /// Every log from the address.
    Any,
    /// Logs whose topic0 is in the set.
    Topics(HashSet<B32>),
}

/// Which storage writes of a mirrored account are copied. Its account
/// changes (balance, nonce, code hash) are copied either way.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StateFilter {
    /// Every slot: a venue's own pools, oracles, vaults and factories. Their
    /// writes are few, and a slot nobody read before (a newly crossed tick
    /// or bin) is already followed when a quote first reads it.
    AllSlots,
    /// Only these slots: contracts shared with the whole chain (`USDC`,
    /// `USDT0`, `WMON`, Uniswap v4's `PoolManager`), whose other writes
    /// (every transfer on Monad) the reader would otherwise copy.
    Slots(HashSet<B32>),
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WatchSet {
    /// Logs to copy, by emitting address.
    pub logs: HashMap<Addr, TopicFilter>,
    /// Copy every log (capture tools and tests; never the live service).
    pub all_logs: bool,
    /// Copy every transaction's header (hash, sender, `to`, fees). Needed by
    /// anything that names a transaction: trade ids, gas, attribution.
    pub txn_headers: bool,
    /// Transactions whose calldata is copied too, by `to`.
    pub txn_input: HashSet<Addr>,
    /// Accounts the state mirror follows: their account changes, the storage
    /// writes their filter keeps, and EIP-7702 authorizations they sign.
    pub state: HashMap<Addr, StateFilter>,
    /// Copy every account change and storage write (tests; never the live
    /// service).
    pub all_state: bool,
    /// The set's generation: [`grow`] takes a new one whenever the set grows,
    /// and the reader stamps the generation it copied a block with on the
    /// block. A block with `watch_gen >= g` has every change generation `g`
    /// watches.
    pub watch_gen: u64,
}

impl WatchSet {
    pub fn wants_log(&self, address: &Addr, topic0: Option<&B32>) -> bool {
        if self.all_logs {
            return true;
        }
        match self.logs.get(address) {
            None => false,
            Some(TopicFilter::Any) => true,
            Some(TopicFilter::Topics(set)) => topic0.is_some_and(|t| set.contains(t)),
        }
    }

    pub fn wants_input(&self, to: Option<&Addr>) -> bool {
        to.is_some_and(|a| self.txn_input.contains(a))
    }

    /// Whether an account's changes (and the authorizations it signs) are
    /// copied.
    pub fn wants_account(&self, address: &Addr) -> bool {
        self.all_state || self.state.contains_key(address)
    }

    /// Whether a write to this slot is copied.
    pub fn wants_slot(&self, address: &Addr, key: &B32) -> bool {
        if self.all_state {
            return true;
        }
        match self.state.get(address) {
            None => false,
            Some(StateFilter::AllSlots) => true,
            Some(StateFilter::Slots(set)) => set.contains(key),
        }
    }

    /// Adds `other` to this set. Discovery only ever grows the watch set: a
    /// failed read must never stop watching a market that exists. The
    /// generation is the newer of the two; [`grow`] takes a new one.
    pub fn merge(&mut self, other: &WatchSet) {
        for (addr, filter) in &other.logs {
            match (self.logs.get_mut(addr), filter) {
                (None, f) => {
                    self.logs.insert(*addr, f.clone());
                }
                (Some(TopicFilter::Any), _) => {}
                (Some(slot), TopicFilter::Any) => *slot = TopicFilter::Any,
                (Some(TopicFilter::Topics(mine)), TopicFilter::Topics(theirs)) => mine.extend(theirs.iter().copied()),
            }
        }
        for (addr, filter) in &other.state {
            match (self.state.get_mut(addr), filter) {
                (None, f) => {
                    self.state.insert(*addr, f.clone());
                }
                (Some(StateFilter::AllSlots), _) => {}
                (Some(slot), StateFilter::AllSlots) => *slot = StateFilter::AllSlots,
                (Some(StateFilter::Slots(mine)), StateFilter::Slots(theirs)) => mine.extend(theirs.iter().copied()),
            }
        }
        self.all_logs |= other.all_logs;
        self.txn_headers |= other.txn_headers;
        self.txn_input.extend(other.txn_input.iter().copied());
        self.all_state |= other.all_state;
        self.watch_gen = self.watch_gen.max(other.watch_gen);
    }

    /// Whether this set already copies everything `other` copies (the
    /// generations aside).
    pub fn covers(&self, other: &WatchSet) -> bool {
        let logs = other.logs.iter().all(|(addr, theirs)| {
            self.all_logs
                || match (self.logs.get(addr), theirs) {
                    (None, _) => false,
                    (Some(TopicFilter::Any), _) => true,
                    (Some(TopicFilter::Topics(_)), TopicFilter::Any) => false,
                    (Some(TopicFilter::Topics(mine)), TopicFilter::Topics(t)) => t.is_subset(mine),
                }
        });
        let state = other.state.iter().all(|(addr, theirs)| {
            self.all_state
                || match (self.state.get(addr), theirs) {
                    (None, _) => false,
                    (Some(StateFilter::AllSlots), _) => true,
                    (Some(StateFilter::Slots(_)), StateFilter::AllSlots) => false,
                    (Some(StateFilter::Slots(mine)), StateFilter::Slots(s)) => s.is_subset(mine),
                }
        });
        logs && state
            && (self.all_logs || !other.all_logs)
            && (self.txn_headers || !other.txn_headers)
            && other.txn_input.is_subset(&self.txn_input)
            && (self.all_state || !other.all_state)
    }
}

/// Publishes `add` into the set the reader copies with, if it copies
/// anything the published set doesn't, as one atomic step: two publishers
/// never lose each other's additions. Returns the generation that covers
/// `add` (the new one, or the published one when nothing grew) and whether
/// this call grew the set.
pub fn grow(watch: &ArcSwap<WatchSet>, add: &WatchSet) -> (u64, bool) {
    let mut grown = (0, false);
    watch.rcu(|current| {
        if current.covers(add) {
            grown = (current.watch_gen, false);
            return Arc::clone(current);
        }
        let mut next = WatchSet::clone(current);
        next.merge(add);
        next.watch_gen = current.watch_gen + 1;
        grown = (next.watch_gen, true);
        Arc::new(next)
    });
    grown
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: Addr = [1; 20];
    const B: Addr = [2; 20];
    const T1: B32 = [10; 32];
    const T2: B32 = [11; 32];

    #[test]
    fn matches_by_address_and_topic0() {
        let mut w = WatchSet::default();
        w.logs.insert(A, TopicFilter::Topics([T1].into()));
        w.logs.insert(B, TopicFilter::Any);
        assert!(w.wants_log(&A, Some(&T1)));
        assert!(!w.wants_log(&A, Some(&T2)));
        assert!(!w.wants_log(&A, None));
        assert!(w.wants_log(&B, None));
        assert!(w.wants_log(&B, Some(&T2)));
        assert!(!w.wants_log(&[3; 20], Some(&T1)));
    }

    #[test]
    fn merge_only_grows() {
        let mut w = WatchSet::default();
        w.logs.insert(A, TopicFilter::Topics([T1].into()));
        let mut other = WatchSet::default();
        other.logs.insert(A, TopicFilter::Topics([T2].into()));
        other.logs.insert(B, TopicFilter::Topics([T1].into()));
        other.txn_headers = true;
        other.txn_input.insert(B);
        w.merge(&other);
        assert!(w.wants_log(&A, Some(&T1)) && w.wants_log(&A, Some(&T2)));
        assert!(w.wants_log(&B, Some(&T1)));
        assert!(w.txn_headers && w.wants_input(Some(&B)));

        // An empty set merged in removes nothing, and Any is never narrowed.
        let mut any = WatchSet::default();
        any.logs.insert(A, TopicFilter::Any);
        w.merge(&any);
        w.merge(&other);
        w.merge(&WatchSet::default());
        assert_eq!(w.logs.get(&A), Some(&TopicFilter::Any));
        assert!(w.txn_headers);
    }

    #[test]
    fn state_filters_keep_every_slot_or_only_theirs_and_only_grow() {
        let mut w = WatchSet::default();
        w.state.insert(A, StateFilter::AllSlots);
        w.state.insert(B, StateFilter::Slots([T1].into()));
        assert!(w.wants_account(&A) && w.wants_account(&B) && !w.wants_account(&[3; 20]));
        assert!(w.wants_slot(&A, &T1) && w.wants_slot(&A, &T2));
        assert!(w.wants_slot(&B, &T1) && !w.wants_slot(&B, &T2));
        assert!(!w.wants_slot(&[3; 20], &T1));

        // Slots widen; AllSlots is never narrowed back to a list.
        let mut more = WatchSet::default();
        more.state.insert(A, StateFilter::Slots([T1].into()));
        more.state.insert(B, StateFilter::Slots([T2].into()));
        w.merge(&more);
        assert_eq!(w.state[&A], StateFilter::AllSlots);
        assert_eq!(w.state[&B], StateFilter::Slots([T1, T2].into()));
        let mut all = WatchSet::default();
        all.state.insert(B, StateFilter::AllSlots);
        w.merge(&all);
        assert_eq!(w.state[&B], StateFilter::AllSlots);
        assert!(WatchSet { all_state: true, ..WatchSet::default() }.wants_slot(&[3; 20], &T2));
    }

    #[test]
    fn covers_is_merge_changing_nothing() {
        let mut w = WatchSet { txn_headers: true, ..WatchSet::default() };
        w.logs.insert(A, TopicFilter::Topics([T1].into()));
        w.state.insert(B, StateFilter::Slots([T1].into()));
        let cases: Vec<(WatchSet, bool)> = vec![
            (WatchSet::default(), true),
            (WatchSet { watch_gen: 99, ..WatchSet::default() }, true),
            (WatchSet { logs: [(A, TopicFilter::Topics([T1].into()))].into(), ..WatchSet::default() }, true),
            (WatchSet { logs: [(A, TopicFilter::Topics([T2].into()))].into(), ..WatchSet::default() }, false),
            (WatchSet { logs: [(A, TopicFilter::Any)].into(), ..WatchSet::default() }, false),
            (WatchSet { state: [(B, StateFilter::Slots([T1].into()))].into(), ..WatchSet::default() }, true),
            (WatchSet { state: [(B, StateFilter::Slots([T2].into()))].into(), ..WatchSet::default() }, false),
            (WatchSet { state: [(B, StateFilter::AllSlots)].into(), ..WatchSet::default() }, false),
            (WatchSet { state: [(A, StateFilter::Slots(HashSet::new()))].into(), ..WatchSet::default() }, false),
            (WatchSet { txn_input: [A].into(), ..WatchSet::default() }, false),
            (WatchSet { all_state: true, ..WatchSet::default() }, false),
        ];
        for (other, covered) in cases {
            assert_eq!(w.covers(&other), covered, "{other:?}");
            let mut merged = w.clone();
            merged.merge(&other);
            merged.watch_gen = w.watch_gen;
            assert_eq!(merged == w, covered, "covers agrees with merge for {other:?}");
        }
    }

    /// Two publishers growing the set at once: each addition lands, each
    /// growth takes the next generation, and a covered one takes none.
    #[test]
    fn grow_is_atomic_and_numbers_each_growth() {
        let watch = Arc::new(ArcSwap::from_pointee(WatchSet { txn_headers: true, ..WatchSet::default() }));
        let threads: Vec<_> = (0..8u8)
            .map(|t| {
                let watch = watch.clone();
                std::thread::spawn(move || {
                    (0..50u8)
                        .map(|i| {
                            let mut add = WatchSet::default();
                            add.state.insert([t; 20], StateFilter::Slots([[i; 32]].into()));
                            let (generation, grew) = grow(&watch, &add);
                            assert!(grew);
                            generation
                        })
                        .collect::<Vec<u64>>()
                })
            })
            .collect();
        let mut gens: Vec<u64> = threads.into_iter().flat_map(|t| t.join().unwrap()).collect();
        let w = watch.load_full();
        for t in 0..8u8 {
            for i in 0..50u8 {
                assert!(w.wants_slot(&[t; 20], &[i; 32]));
            }
        }
        gens.sort();
        assert_eq!(gens, (1..=400).collect::<Vec<u64>>(), "one new generation per growth");
        assert_eq!(w.watch_gen, 400);
        // Nothing new: no new generation, and the very same set stays published.
        let before = watch.load_full();
        let mut again = WatchSet::default();
        again.state.insert([3; 20], StateFilter::Slots([[7; 32]].into()));
        assert_eq!(grow(&watch, &again), (400, false));
        assert!(Arc::ptr_eq(&before, &watch.load_full()));
    }
}
