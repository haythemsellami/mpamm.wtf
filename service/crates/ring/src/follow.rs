//! Following the node's ring for the service (Linux): the reader thread's
//! whole loop. It never waits on anything downstream: outputs go to `sink`,
//! which must not block (an unbounded channel).
//!
//! Reopens a recreated ring (node restart), positions itself for the
//! tracker's next height on every (re)open, applies a newly published watch
//! set at the next `BLOCK_START` (never mid-block: a block is copied with one
//! set, whose generation it carries), and keeps live numbers in
//! `FollowStats`.

use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use arc_swap::ArcSwap;

pub use crate::live::{now_ms, FollowStats, FollowView};
use crate::{
    sdk::{self, Polled, Reader, Ring},
    Output, Tracker, WatchSet,
};

pub struct FollowConfig {
    pub ring: PathBuf,
    /// No event for this long counts as a stall (and prompts a check for a
    /// recreated ring).
    pub stall: Duration,
}

fn position<'r>(ring: &'r Ring, next: Option<u64>) -> Reader<'r> {
    let Some(n) = next else { return ring.reader_at_newest_block() };
    if let Some(r) = ring.reader_before(n) {
        return r;
    }
    if let Some((r, oldest)) = ring.newest_block().and_then(|newest| ring.reader_at_oldest(newest)) {
        tracing::warn!(target: "ring", "height {n} has left the ring; replaying from {oldest}, the rest over RPC");
        return r;
    }
    ring.reader_at_newest_block()
}

/// Follows the ring until `stop` is set or `sink` returns false.
pub fn follow(
    cfg: &FollowConfig,
    mut tracker: Tracker,
    watch: &ArcSwap<WatchSet>,
    stats: &FollowStats,
    stop: &AtomicBool,
    mut sink: impl FnMut(Output) -> bool,
) {
    let mut applied: Arc<WatchSet> = watch.load_full();
    sdk::set_watch(applied.clone());
    let mut opened_once = false;
    let mut last_error_log: Option<Instant> = None;
    let mut alive = true;

    'outer: while alive && !stop.load(Ordering::Relaxed) {
        let ring = match Ring::open(&cfg.ring) {
            Ok(r) => r,
            Err(e) => {
                stats.ring_open.store(false, Ordering::Relaxed);
                if last_error_log.is_none_or(|t| t.elapsed() > Duration::from_secs(60)) {
                    tracing::error!(target: "ring", "cannot open the ring: {e}; retrying every second");
                    last_error_log = Some(Instant::now());
                }
                tracker.tick(now_ms() * 1_000_000);
                for o in tracker.take() {
                    alive &= sink(o);
                }
                std::thread::sleep(Duration::from_secs(1));
                continue;
            }
        };
        if opened_once {
            stats.reopens.fetch_add(1, Ordering::Relaxed);
        }
        opened_once = true;
        last_error_log = None;
        stats.ring_open.store(true, Ordering::Relaxed);
        let mut reader = position(&ring, tracker.next_final());
        let mut last_seqno = 0u64;
        let mut last_event = Instant::now();
        let mut stalled = false;
        let mut tick_at = Instant::now();
        let mut second_at = Instant::now();

        loop {
            let before = Arc::as_ptr(&applied);
            let polled = sdk::poll_watched(&mut reader, watch, &mut applied);
            if !std::ptr::eq(before, Arc::as_ptr(&applied)) {
                tracing::info!(
                    target: "ring",
                    "watch set {} from this block: {} log address(es), {} state account(s)",
                    applied.watch_gen,
                    applied.logs.len(),
                    applied.state.len()
                );
            }
            match polled {
                Polled::Event { seqno, t_ns, event } => {
                    last_seqno = seqno;
                    stats.saw(seqno);
                    last_event = Instant::now();
                    stalled = false;
                    if let crate::Event::BlockStart(s) = &event {
                        stats.newest_block.fetch_max(s.number, Ordering::Relaxed);
                    }
                    tracker.handle(event, t_ns);
                    for o in tracker.take() {
                        alive &= sink(o);
                    }
                }
                Polled::Skipped { seqno } => {
                    last_seqno = seqno;
                    stats.saw(seqno);
                    last_event = Instant::now();
                    stalled = false;
                }
                Polled::Gap => {
                    alive &= lost(&mut tracker, &mut sink);
                    stats.gaps.fetch_add(1, Ordering::Relaxed);
                    tracing::warn!(target: "ring", "sequence gap after seqno {last_seqno}; the lost heights will be read over RPC");
                    last_seqno = 0;
                }
                Polled::Expired { seqno } => {
                    alive &= lost(&mut tracker, &mut sink);
                    stats.expired.fetch_add(1, Ordering::Relaxed);
                    tracing::warn!(target: "ring", "payload of seqno {seqno} expired while read");
                    last_seqno = 0;
                }
                Polled::Idle => {
                    if !stalled && last_event.elapsed() > cfg.stall {
                        stalled = true;
                        stats.stalls.fetch_add(1, Ordering::Relaxed);
                        tracing::warn!(target: "ring", "no events for {:?}; execution may be stalled", cfg.stall);
                    }
                    std::thread::sleep(Duration::from_micros(20));
                }
            }

            if tick_at.elapsed() >= Duration::from_millis(10) {
                tick_at = Instant::now();
                tracker.tick(now_ms() * 1_000_000);
                for o in tracker.take() {
                    alive &= sink(o);
                }
                if !alive || stop.load(Ordering::Relaxed) {
                    break 'outer;
                }
            }

            if second_at.elapsed() >= Duration::from_secs(1) {
                second_at = Instant::now();
                let header = ring.header();
                if let Some(h) = header {
                    stats.writer_seqno.store(h.last_seqno, Ordering::Relaxed);
                }
                let restarted = header.is_some_and(|h| last_seqno != 0 && h.last_seqno < last_seqno);
                if stalled && (ring.replaced() || restarted) {
                    tracing::warn!(target: "ring", "the ring was recreated (node restart); reopening");
                    // A sink that is done ends the loop here, not after a reopen.
                    alive &= lost(&mut tracker, &mut sink);
                    continue 'outer;
                }
            }
        }
    }
    stats.ring_open.store(false, Ordering::Relaxed);
}

/// Events were lost: the tracker marks what was in flight, and `Output::Lost`
/// goes out at once, so the state mirror stops serving before the reader
/// does anything else (a reopen's retries included). Returns whether the sink
/// still wants outputs.
fn lost(tracker: &mut Tracker, sink: &mut impl FnMut(Output) -> bool) -> bool {
    tracker.gap();
    let mut alive = true;
    for o in tracker.take() {
        alive &= sink(o);
    }
    alive
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{BlockStart, Config, Event};

    #[test]
    fn lost_events_reach_the_sink_before_the_next_read() {
        let mut tracker = Tracker::new(Config { finalize_wait_ns: 1, require_headers: false }, None);
        let start = BlockStart {
            id: [1; 32],
            number: 10,
            round: 10,
            epoch: 1,
            proposal_ns: 0,
            author: [2; 33],
            parent_hash: [9; 32],
            timestamp: 1_700_000_000,
            base_fee: 100,
            gas_limit: 30_000_000,
            txn_count: 1,
            beneficiary: [5; 20],
            prev_randao: [6; 32],
            watch_gen: 0,
        };
        tracker.handle(Event::BlockStart(Box::new(start)), 0);
        assert!(tracker.take().is_empty());
        let mut got = Vec::new();
        assert!(lost(&mut tracker, &mut |o| {
            got.push(o);
            true
        }));
        assert!(matches!(got.as_slice(), [Output::Lost]), "{got:?}");
        assert!(tracker.take().is_empty(), "nothing left for the next poll to deliver");
        // A sink that is done stops the reader, even on a loss.
        assert!(!lost(&mut tracker, &mut |_| false));
    }
}
