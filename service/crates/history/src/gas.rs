//! Running a gas revision (`Kind::Gas`): a venue's quote-update gas
//! re-costed from blocks with this build's rules, a whole UTC day at a time,
//! from the job's first day through the last day an earlier build committed
//! blocks of (`b0`'s). Later days were costed by this build as it committed
//! them.
//!
//! - The rules are the live pipeline's (`GasRules`), for this venue alone, on
//!   a module instance of the repair's own: discovered at the chain's current
//!   state (every destination it ever had) and warmed up on the committed
//!   venue state, as the pipeline is before its first block (WOOFi loads its
//!   oracles, a gas source, in decode).
//! - Rules on `to` (destinations, relays) need every transaction, so every
//!   block of the day is read in full; log rules alone need only the blocks
//!   holding those logs.
//! - The live pipeline adds each block's gas to its day as it commits and
//!   never touches a day again once the cursor has passed it. So a day is
//!   re-costed only when the next day's first block is committed (the store
//!   checks the cursor again in the write); `b0`'s day waits for that.
//! - A day goes to the store with the job's cursor in one transaction
//!   (`replace_gas_day`): a failure writes nothing of the day and the job
//!   resumes there.

use std::{collections::HashSet, sync::Arc};

use futures_util::{stream, StreamExt};
use mpamm_core::{DecodeCx, FinalBlock, NoPrices, Origin, Venue, VenueState};
use mpamm_pipeline::gas::GasRules;
use mpamm_ring::{hex, TopicFilter, WatchSet};
use mpamm_store::{history::GasDayRepair, FINAL_CURSOR};
use mpamm_types::{utc_day, VenueGasDaily};
use serde_json::Value;

use crate::{
    exec::{day_start_s, Executor, Progress},
    plan::Planned,
};

/// Blocks kept behind the commit cursor when looking for the next day's
/// first block: the archive nodes trail the local node by a block or two.
const TIP_MARGIN: u64 = 10;

fn next_day(day: &str) -> Option<String> {
    Some(utc_day((day_start_s(day)? + 86_400) as f64 * 1000.0))
}

impl Executor {
    pub(crate) async fn recost(&self, job: &Planned, b0: u64) -> Result<(), String> {
        let venue = self.venue(&job.venue)?;
        let gas_id = venue.meta().first().map(|m| m.id.clone()).unwrap_or_else(|| venue.id().to_string());
        if gas_id != job.venue {
            return Err(format!("{}: its gas is booked under {gas_id}", job.venue));
        }
        self.discover(&venue).await?;
        let now = (self.now_ms)();
        let (vid, spec) = (job.venue.clone(), job.spec.clone());
        let stored = self
            .writer
            .run(move |s| s.start_history_job(&vid, &spec, "gas", b0, now))
            .await
            .map_err(|e| e.to_string())?;
        let first_ts = day_start_s(&job.from).ok_or_else(|| format!("{}: bad day {}", job.what, job.from))?;
        let ts =
            |n: u64| async move { Ok::<_, String>(self.pool.timestamps(&[n]).await.map_err(|e| e.to_string())?[0]) };
        let last_day = utc_day(ts(stored.b0).await? as f64 * 1000.0);
        let mut start = match stored.cursor {
            Some(c) => c + 1,
            None => self.first_block_at(first_ts, 1, stored.b0).await?,
        };
        let rules = self.gas_rules(&venue, start)?;
        let watch = mpamm_pipeline::watch_of(std::slice::from_ref(&venue)).map_err(|e| e.to_string())?;
        let mut day = utc_day(ts(start).await? as f64 * 1000.0);
        if day <= last_day && stored.cursor.is_none() {
            self.sink.note(
                false,
                "history.start",
                &job.venue,
                &format!("{}: re-costing gas from {day} through {last_day}", job.what),
            );
        }
        let mut waited = false;
        while day <= last_day {
            let next = next_day(&day).ok_or_else(|| format!("bad day {day}"))?;
            *self.stats.current.lock() = Some(Progress {
                venue: job.venue.clone(),
                what: job.what.clone(),
                day: day.clone(),
                cursor: start.checked_sub(1),
                b0: stored.b0,
            });
            // Days before b0's end before b0; b0's own needs the cursor past it.
            let hi = if day < last_day { stored.b0 } else { self.committed().await?.saturating_sub(TIP_MARGIN) };
            let next_first = self.first_block_at(day_start_s(&next).expect("a day"), start, hi.max(start)).await?;
            if next_first > hi {
                if !waited {
                    self.sink.note(
                        false,
                        "history.waiting",
                        &job.venue,
                        &format!("{}: {day} is re-costed once its last block is committed", job.what),
                    );
                    waited = true;
                }
                tokio::time::sleep(self.day_wait).await;
                continue;
            }
            let day_end = next_first - 1;
            let gas = self.recount(&rules, &watch, &gas_id, start, day_end).await?;
            let repair = GasDayRepair {
                venue_id: gas_id.clone(),
                spec: job.spec.clone(),
                day: day.clone(),
                from: start,
                to: day_end,
                gas,
            };
            let out =
                self.writer.run(move |s| s.replace_gas_day(&repair)).await.map_err(|e| format!("write {day}: {e}"))?;
            self.stats.days_written.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            self.sink.gas_written(&job.venue, &day, &out);
            start = next_first;
            day = next;
        }
        let (vid, spec, covers) = (job.venue.clone(), job.spec.clone(), job.covers.clone());
        let done = (self.now_ms)();
        self.writer.run(move |s| s.finish_job(&vid, &spec, "gas", &covers, done)).await.map_err(|e| e.to_string())?;
        self.sink.note(false, "history.done", &job.venue, &format!("{}: gas re-costed through {last_day}", job.what));
        self.sink.done(&job.venue);
        Ok(())
    }

    async fn committed(&self) -> Result<u64, String> {
        let c = self.writer.run(|s| s.cursor(FINAL_CURSOR)).await.map_err(|e| e.to_string())?;
        Ok(c.map_or(0, |c| c.block))
    }

    /// The venue's rules as the pipeline builds them, after decoding an
    /// empty block on the committed state (a source loaded in decode).
    fn gas_rules(&self, venue: &Arc<dyn Venue>, at: u64) -> Result<GasRules, String> {
        let state = VenueState::new(self.committed.clone());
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
        let _ = venue.decode(&DecodeCx { registry: self.registry, pricer: &NoPrices, state: &state }, &empty);
        state.take_pending();
        GasRules::of(std::slice::from_ref(venue)).map_err(|e| format!("gas rules: {e}"))
    }

    /// The venue's quote-update gas over `from..=to`, block by block in
    /// order, as the pipeline sums it.
    async fn recount(
        &self,
        rules: &GasRules,
        watch: &WatchSet,
        gas_id: &str,
        from: u64,
        to: u64,
    ) -> Result<VenueGasDaily, String> {
        let log_rules = rules.log_rules();
        let logs = if log_rules.is_empty() {
            Default::default()
        } else {
            let mut by_log = WatchSet::default();
            for (a, t) in &log_rules {
                match by_log.logs.entry(*a).or_insert_with(|| TopicFilter::Topics(HashSet::new())) {
                    TopicFilter::Topics(set) => {
                        set.insert(*t);
                    }
                    TopicFilter::Any => {}
                }
            }
            let addresses: Vec<String> = by_log.logs.keys().map(|a| format!("0x{}", hex(a))).collect();
            self.logs(&by_log, &addresses, from, to).await?
        };
        let wanted: Vec<u64> =
            if rules.needs_every_transaction() { (from..=to).collect() } else { logs.keys().copied().collect() };
        let pool = self.pool.clone();
        let batches: Vec<Vec<u64>> = wanted.chunks(self.pool.config().batch.max(1)).map(<[u64]>::to_vec).collect();
        let mut bodies = stream::iter(batches)
            .map(move |c| {
                let pool = pool.clone();
                async move { pool.blocks(&c).await.map(|b| (c, b)).map_err(|e| e.to_string()) }
            })
            .buffered(self.pool.config().concurrency.max(1));
        let mut total = VenueGasDaily::default();
        while let Some(batch) = bodies.next().await {
            let (numbers, blocks) = batch?;
            for (n, body) in numbers.iter().zip(&blocks) {
                let block_logs = Value::Array(logs.get(n).cloned().unwrap_or_default());
                let block =
                    FinalBlock::from_rpc(body, &block_logs, watch, "archive").map_err(|e| format!("block {n}: {e}"))?;
                for a in rules.accrue(&block).into_iter().filter(|a| a.venue_id == gas_id) {
                    total.mon += a.mon;
                    total.txs += a.txs;
                }
            }
        }
        Ok(total)
    }
}
