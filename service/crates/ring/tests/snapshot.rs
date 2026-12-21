//! The ring adapter (`sdk.rs`) and the tracker against a real recorded ring:
//! the SDK's own test snapshot (31 Ethereum mainnet blocks re-executed by
//! Monad, 8,582 logs), checked against the SDK's expected block output. This
//! is what proves the block-level log index, transaction headers and log
//! payloads come out of the ring exactly as RPC would report them. The same
//! replay checks state diffs (its blocks carry every storage and account
//! access) and the reader's watch-set swap on real events.
#![cfg(target_os = "linux")]

use std::{
    collections::HashMap,
    io::Read,
    path::{Path, PathBuf},
    sync::Arc,
};

use arc_swap::ArcSwap;
use monad_event_ring::{DecodedEventRing, EventRingPath, SnapshotEventRing};
use monad_exec_events::ExecEventDecoder;
use mpamm_ring::{
    grow, hex,
    sdk::{self, Polled},
    AccessAt, Addr, Block, Config, Event, Output, Tracker, WatchSet, B32,
};
use serde_json::Value;

/// The SDK's test data, from the cargo git checkout of the pinned Monad repo.
fn sdk_test_data(name: &str) -> PathBuf {
    let home = std::env::var_os("CARGO_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(std::env::var_os("HOME").expect("HOME")).join(".cargo"));
    let checkouts = home.join("git").join("checkouts");
    for repo in std::fs::read_dir(&checkouts).expect("cargo git checkouts").flatten() {
        if !repo.file_name().to_string_lossy().starts_with("monad-") {
            continue;
        }
        for rev in std::fs::read_dir(repo.path()).into_iter().flatten().flatten() {
            let dir = rev.path().join("rust/crates/monad-exec-events/test/data").join(name);
            if dir.join("snapshot.zst").exists() {
                return dir;
            }
        }
    }
    panic!("SDK test data {name} not found under {}", checkouts.display());
}

fn expected(dir: &Path) -> Vec<Value> {
    let mut json = String::new();
    zstd::Decoder::new(std::fs::File::open(dir.join("expected.json.zst")).unwrap())
        .unwrap()
        .read_to_string(&mut json)
        .unwrap();
    serde_json::from_str(&json).unwrap()
}

fn h(v: &Value) -> String {
    v.as_str().unwrap().trim_start_matches("0x").to_lowercase()
}

#[test]
fn snapshot_replays_into_final_blocks_matching_the_sdk() {
    let dir = sdk_test_data("exec-events-emn-30b-15m");
    let path = EventRingPath::resolve(dir.join("snapshot.zst")).unwrap();
    let snapshot = SnapshotEventRing::<ExecEventDecoder>::new_from_zstd_path(&path, None).unwrap();

    sdk::set_watch(Arc::new(WatchSet { all_logs: true, txn_headers: true, ..WatchSet::default() }));
    let mut reader = snapshot.create_reader();
    let mut tracker = Tracker::new(Config { require_headers: true, ..Config::default() }, None);
    let mut finals = Vec::new();
    let mut missing = Vec::new();
    loop {
        match sdk::poll(&mut reader) {
            Polled::Event { t_ns, event, .. } => tracker.handle(event, t_ns),
            Polled::Skipped { .. } => {}
            Polled::Idle => break,
            other => panic!("a snapshot cannot gap: {other:?}"),
        }
        for o in tracker.take() {
            match o {
                Output::Final(b) => finals.push(b),
                Output::Missing { number, reason } => missing.push((number, reason)),
                _ => {}
            }
        }
    }
    assert!(missing.is_empty(), "missing heights: {missing:?}");

    let executed: Vec<&Value> =
        expected(&dir).iter().filter_map(|x| x.get("Executed")).cloned().collect::<Vec<_>>().leak().iter().collect();
    assert!(finals.len() >= 25, "only {} final blocks", finals.len());
    let mut logs_checked = 0;
    for b in &finals {
        let want = executed
            .iter()
            .find(|e| e["block_tag"]["block_number"].as_u64() == Some(b.start.number))
            .unwrap_or_else(|| panic!("block {} not in the expected output", b.start.number));
        assert_eq!(hex(&b.end.unwrap().hash), h(&want["eth_block_hash"]), "hash of {}", b.start.number);
        let txns = want["transactions"].as_array().unwrap();
        assert_eq!(b.txns.len(), txns.len(), "transactions in {}", b.start.number);

        // Headers: hash, sender, `to`.
        for (t, w) in b.txns.iter().zip(txns) {
            let hdr = t.header.as_ref().expect("header");
            assert_eq!(hex(&hdr.hash), h(&w["txn_envelope"]["hash"]));
            assert_eq!(hex(&hdr.sender), h(&w["sender"]));
            match w["txn_envelope"]["to"].as_str() {
                Some(to) => assert_eq!(hdr.to.map(|a| hex(&a)), Some(h(&Value::from(to)))),
                None => assert_eq!(hdr.to, None),
            }
        }

        // Logs, flattened in block order: the position is RPC's `logIndex`.
        let want_logs: Vec<&Value> =
            txns.iter().flat_map(|t| t["receipt"]["logs"].as_array().unwrap().iter()).collect();
        assert_eq!(b.log_count as usize, want_logs.len(), "log count of {}", b.start.number);
        assert_eq!(b.logs.len(), want_logs.len(), "copied logs of {}", b.start.number);
        for (i, (log, idx)) in b.logs.iter().zip(&b.log_index).enumerate() {
            assert_eq!(*idx as usize, i, "block-level index in {}", b.start.number);
            let w = want_logs[i];
            assert_eq!(hex(&log.address), h(&w["address"]));
            let topics: Vec<String> = log.topics.iter().map(|t| hex(t)).collect();
            let want_topics: Vec<String> = w["topics"].as_array().unwrap().iter().map(h).collect();
            assert_eq!(topics, want_topics);
            assert_eq!(hex(&log.data), h(&w["data"]));
            logs_checked += 1;
        }
    }
    assert!(logs_checked > 5_000, "only {logs_checked} logs checked");
}

fn snapshot() -> SnapshotEventRing<ExecEventDecoder> {
    let dir = sdk_test_data("exec-events-emn-30b-15m");
    let path = EventRingPath::resolve(dir.join("snapshot.zst")).unwrap();
    SnapshotEventRing::<ExecEventDecoder>::new_from_zstd_path(&path, None).unwrap()
}

/// Replays the snapshot the way the live reader follows the ring
/// (`poll_watched`), calling `after_start(k, watch)` once the `k`-th
/// `BLOCK_START` has been read. Returns the final blocks.
fn replay(first: WatchSet, mut after_start: impl FnMut(usize, &ArcSwap<WatchSet>)) -> Vec<Block> {
    let snapshot = snapshot();
    let watch = ArcSwap::from_pointee(first);
    let mut applied = watch.load_full();
    sdk::set_watch(applied.clone());
    let mut reader = snapshot.create_reader();
    let mut tracker = Tracker::new(Config { require_headers: true, ..Config::default() }, None);
    let mut finals = Vec::new();
    let mut starts = 0;
    loop {
        match sdk::poll_watched(&mut reader, &watch, &mut applied) {
            Polled::Event { t_ns, event, .. } => {
                let started = matches!(event, Event::BlockStart(_));
                tracker.handle(event, t_ns);
                if started {
                    starts += 1;
                    after_start(starts, &watch);
                }
            }
            Polled::Skipped { .. } => {}
            Polled::Idle => break,
            other => panic!("a snapshot cannot gap: {other:?}"),
        }
        for o in tracker.take() {
            match o {
                Output::Final(b) => finals.push(*b),
                Output::Missing { number, reason } => panic!("missing {number}: {reason:?}"),
                _ => {}
            }
        }
    }
    finals
}

/// A set published while a block executes applies from the next block: the
/// block it was published in is copied entirely with the old set (here: no
/// logs, no state) and carries the old generation; every later block has
/// all of the new set's events.
#[test]
fn a_watch_set_published_mid_block_applies_from_the_next_block_start() {
    let finals = replay(WatchSet { txn_headers: true, watch_gen: 1, ..WatchSet::default() }, |k, watch| {
        if k == 5 {
            let (generation, grew) = grow(watch, &WatchSet { all_logs: true, all_state: true, ..WatchSet::default() });
            assert_eq!((generation, grew), (2, true));
        }
    });
    assert!(finals.len() >= 25, "only {} final blocks", finals.len());
    for (i, b) in finals.iter().enumerate() {
        let n = b.start.number;
        if i < 5 {
            assert_eq!(b.start.watch_gen, 1, "block {n}");
            assert!(b.logs.is_empty() && b.diff.is_empty(), "block {n} was copied with the old set only");
        } else {
            assert_eq!(b.start.watch_gen, 2, "block {n}");
            assert_eq!(b.logs.len() as u64, b.log_count, "block {n} has every log");
            assert!(b.txns.is_empty() || !b.diff.storage.is_empty(), "block {n} has its storage writes");
        }
    }
    assert!(finals[4].log_count > 0, "the block the set was published in had logs to miss");
}

/// The state diffs of real blocks, in the order the tracker sorts them:
/// every write starts from the value the previous write of its slot left,
/// within a block and across consecutive blocks, and every account access
/// finds the balance and nonce the previous one left. A lost or misordered
/// write breaks a chain.
#[test]
fn real_state_diffs_chain_slot_by_slot_in_block_order() {
    let finals = replay(WatchSet { txn_headers: true, all_state: true, ..WatchSet::default() }, |_, _| {});
    assert!(finals.len() >= 25, "only {} final blocks", finals.len());
    let mut slots: HashMap<(Addr, B32), B32> = HashMap::new();
    let mut accounts: HashMap<Addr, (B32, u64)> = HashMap::new();
    let (mut writes, mut account_reads, mut chained) = (0, 0, 0);
    for b in &finals {
        let n = b.start.number;
        assert!(b.is_complete(), "block {n}");
        for w in &b.diff.storage {
            assert_ne!(w.start, w.end, "block {n}: only writes that changed a slot are copied");
            assert_eq!(w.at.txn.is_some(), w.at.context == AccessAt::TRANSACTION, "block {n}: {:?}", w.at);
            if let Some(prev) = slots.insert((w.address, w.key), w.end) {
                assert_eq!(w.start, prev, "block {n}: write {:?} of {}:{}", w.at, hex(&w.address), hex(&w.key));
                chained += 1;
            }
            writes += 1;
        }
        for a in &b.diff.accounts {
            let found = (a.prestate_balance, a.prestate_nonce);
            let left = (a.balance.unwrap_or(a.prestate_balance), a.nonce.unwrap_or(a.prestate_nonce));
            if let Some(prev) = accounts.insert(a.address, left) {
                assert_eq!(found, prev, "block {n}: account {} at {:?}", hex(&a.address), a.at);
            }
            account_reads += 1;
        }
    }
    eprintln!(
        "{} blocks: {writes} storage writes ({chained} chained to an earlier write), {account_reads} account accesses",
        finals.len()
    );
    assert!(writes > 1_000 && chained > 100, "{writes} writes, {chained} chained");
}
