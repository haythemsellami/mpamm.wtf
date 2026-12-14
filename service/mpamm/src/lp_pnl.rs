//! LP PnL of closed UTC days: after each midnight, every venue that reports
//! it (`Venue::lp_pnl_usd`) is asked for the day just closed, read at the
//! first block of that day's midnight and of the next, and priced as of the
//! close. The answer is stored beside the day's volume and never rewritten
//! (a restart skips venues already stored for the day). A day the service
//! was down over is not filled in later.

use std::{collections::HashSet, sync::Arc, time::Duration};

use mpamm_chain::Rpc;
use mpamm_core::{DayCx, Venue};
use mpamm_history::exec::{day_start_s, first_block_at};
use mpamm_pricing::Prices;
use mpamm_registry::Registry;
use mpamm_store::writer::Writer;
use mpamm_types::utc_day;

/// Between checks for a newly closed day.
pub const EVERY: Duration = Duration::from_secs(600);

pub async fn run(
    venues: Vec<Arc<dyn Venue>>,
    rpc: Rpc,
    registry: &'static Registry,
    prices: Arc<Prices>,
    writer: Writer,
    on_changed: impl Fn() + Send + 'static,
) {
    let mut done: HashSet<String> = HashSet::new();
    // The check a day was left on (venues that failed, or no answer at all):
    // once midnight passes, that day cannot be retried and is dropped.
    let mut pending: Option<(String, String)> = None;
    let mut every = tokio::time::interval(EVERY);
    loop {
        every.tick().await;
        let today = utc_day(mpamm_ring::live::now_ms() as f64);
        if done.contains(&today) {
            continue;
        }
        let Some(close_s) = day_start_s(&today) else { continue };
        let day = utc_day((close_s - 86_400) as f64 * 1000.0);
        if let Some((dropped, why)) = pending.take().filter(|(d, _)| *d != day) {
            tracing::warn!("LP PnL {dropped}: {why} (dropped at midnight)");
        }
        match day_pnl(&venues, &rpc, registry, &prices, &writer, &day, close_s).await {
            Ok((n, failed)) => {
                if n > 0 {
                    on_changed();
                }
                if failed.is_empty() {
                    done.insert(today);
                    pending = None;
                } else {
                    let why = failed.join("; ");
                    tracing::warn!("LP PnL {day}: {why} (retrying)");
                    pending = Some((day, why));
                }
            }
            Err(e) => {
                tracing::warn!("LP PnL {day}: {e} (retrying)");
                pending = Some((day, e));
            }
        }
    }
}

/// Stores `day`'s LP PnL for every venue that reports it: how many did, and
/// the venues that failed (to retry).
async fn day_pnl(
    venues: &[Arc<dyn Venue>],
    rpc: &Rpc,
    registry: &'static Registry,
    prices: &Prices,
    writer: &Writer,
    day: &str,
    close_s: u64,
) -> Result<(usize, Vec<String>), String> {
    let head = rpc.block_number().await.map_err(|e| e.to_string())?;
    let at = |n: u64| async move {
        match rpc.block_header(n).await {
            Ok(Some(h)) => Ok(h.timestamp),
            Ok(None) => Err(format!("no block {n}")),
            Err(e) => Err(e.to_string()),
        }
    };
    let close = first_block_at(at, close_s, 0, head).await?;
    if close > head {
        return Err("the close block is not out yet".into());
    }
    let open = first_block_at(at, close_s - 86_400, 0, close).await?;
    let pricer = prices.closed_at(close_s as f64 * 1000.0);
    let cx = DayCx { rpc, registry, pricer: &pricer, open, close };
    let (mut n, mut failed) = (0, Vec::new());
    for v in venues {
        let (d, id) = (day.to_string(), v.id().to_string());
        if writer.run(move |s| s.lp_pnl(&d, &id)).await.map_err(|e| e.to_string())?.is_some() {
            continue;
        }
        match v.lp_pnl_usd(&cx).await {
            Ok(Some(usd)) if usd.is_finite() => {
                let (day, id) = (day.to_string(), v.id().to_string());
                writer.run(move |s| s.set_lp_pnl(&day, &id, usd)).await.map_err(|e| e.to_string())?;
                n += 1;
            }
            Ok(_) => {}
            Err(e) => failed.push(format!("{}: {e}", v.id())),
        }
    }
    tracing::info!("LP PnL {day}: {n} venue(s), blocks {open}..{close}");
    // A failed venue (a chain read, or a moved leg not priced yet) keeps the
    // day open: the next check retries it (stored venues are skipped), since
    // nothing fills in a day later and the node prunes old state. What did
    // succeed still reaches the store and the pages.
    Ok((n, failed))
}
