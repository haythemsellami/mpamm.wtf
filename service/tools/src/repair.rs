//! `mpamm-tools repair`: a database's history repairs, run outside the
//! service, exactly as the service runs them (mpamm-history), on a copy of
//! the database: rehearsing a revision or an operator replay before it ships,
//! or proving one against production. `b0` is the database's cursor.
//!
//! A copy's cursor never moves, so a gas job (which waits for its last day to
//! be committed through) stops at the copy's last whole day instead: its `b0`
//! is the last block of the day before the cursor's. `--gas venue:day` adds
//! one (a rehearsal: re-costing a day that is already exact must change
//! nothing).
//!
//! Archive URLs come from the environment by name (they carry keys), or as
//! `--archive-url` for one that carries none (the local node, for days it
//! still holds).

use std::{sync::Arc, time::Duration};

use mpamm_chain::Rpc;
use mpamm_history::{
    boot::{prepare, run_jobs},
    exec::{day_start_s, first_block_at, Executor, Sink, Stats},
    plan::is_day,
    ArchivePool, Kind, PoolConfig,
};
use mpamm_pricing::{
    archives::{closed_day::ClosedDayPrices, ArchiveConfig, Archives},
    Endpoints, Fees, Prices,
};
use mpamm_registry::Registry;
use mpamm_store::{history::DayOutcome, writer::Writer, Store, FINAL_CURSOR};
use mpamm_types::utc_day;

struct Print;

impl Sink for Print {
    fn note(&self, warn: bool, code: &str, venue: &str, msg: &str) {
        eprintln!("{} {code} {venue}: {msg}", if warn { "WARN" } else { "info" });
    }
    fn written(&self, venue: &str, day: &str, o: &DayOutcome) {
        eprintln!(
            "{venue} {day}: ${:.2}/{} → ${:.2}/{}{}",
            o.before.usd,
            o.before.swaps,
            o.after.usd,
            o.after.swaps,
            if o.through_trades { format!(" ({} new, {} gone)", o.inserted.len(), o.removed) } else { String::new() }
        );
    }
    fn gas_written(&self, venue: &str, day: &str, o: &mpamm_store::history::GasDayOutcome) {
        eprintln!("{}", crate::repair::gas_line(venue, day, o));
    }
}

pub(crate) fn gas_line(venue: &str, day: &str, o: &mpamm_store::history::GasDayOutcome) -> String {
    let before = match &o.before {
        Some((g, m)) => format!("{} txs {:.6} MON ({})", g.txs, g.mon, m.as_str()),
        None => "no row".into(),
    };
    format!("{venue} {day} gas: {before} → {} txs {:.6} MON (exact)", o.after.txs, o.after.mon)
}

pub struct Args {
    pub db: std::path::PathBuf,
    pub resets: String,
    pub archive_urls: Vec<String>,
    pub rpc: String,
    pub chunk: u64,
    pub concurrency: usize,
    pub cache: std::path::PathBuf,
    pub live_prices_secs: u64,
    pub plan_only: bool,
    /// `venue:YYYY-MM-DD` gas re-costings to add.
    pub gas: Vec<String>,
}

pub async fn repair(a: Args) -> Result<(), String> {
    let registry = Registry::get();
    let store = Store::open(&a.db).map_err(|e| e.to_string())?;
    let b0 = store
        .cursor(FINAL_CURSOR)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("{} has no cursor: repairs replay up to it", a.db.display()))?
        .block;
    let writer = Writer::spawn(store);
    let pool = Arc::new(ArchivePool::new(
        a.archive_urls
            .iter()
            .enumerate()
            .map(|(i, u)| {
                Rpc::new(
                    if i == 0 { "archive".to_string() } else { format!("archive-{i}") },
                    u,
                    Duration::from_secs(60),
                )
            })
            .collect(),
        PoolConfig { chunk: a.chunk, concurrency: a.concurrency, ..PoolConfig::default() },
    ));
    let venues = mpamm_venues::all();
    let now = || mpamm_ring::live::now_ms() as i64;
    let today = utc_day(now() as f64);
    let sink: Arc<dyn Sink> = Arc::new(Print);
    let mut prepared = prepare(&writer, &pool, &venues, &a.resets, &today, false, now(), &*sink).await?;
    for g in &a.gas {
        let (venue, from) = g.split_once(':').ok_or_else(|| format!("--gas {g:?}: venue:YYYY-MM-DD"))?;
        if !is_day(from) || !venues.iter().any(|v| v.id() == venue) {
            return Err(format!("--gas {g:?}: venue:YYYY-MM-DD, with a venue of this build"));
        }
        prepared.plan.jobs.push(mpamm_history::Planned {
            venue: venue.into(),
            spec: format!("{venue}#rehearsal:gas:{from}"),
            kind: Kind::Gas,
            from: from.into(),
            until: None,
            covers: vec![],
            what: format!("gas re-costing from {from}"),
        });
    }
    let p = &prepared.plan;
    eprintln!(
        "b0 {b0}; trades stored from {}; {} adopted, {} refused; {} repair(s) to run",
        prepared.trades_from,
        p.adopt.len(),
        p.refused.len(),
        p.jobs.len()
    );
    for j in &p.jobs {
        eprintln!(
            "  {} {} ({}): {} → {}",
            j.venue,
            j.what,
            j.kind.as_str(),
            j.from,
            j.until.clone().unwrap_or_else(|| format!("block {b0}"))
        );
    }
    if a.plan_only || p.jobs.is_empty() {
        return Ok(());
    }
    if pool.is_empty() {
        return Err("no archive: set --archive-url-env (or --archive-url for a node without a key)".into());
    }
    // Live prices stand in where no archive answers (today's crypto-quoted
    // trades), as in the service.
    let prices = Prices::new(registry, Fees::default());
    if a.live_prices_secs > 0 {
        let (stop_tx, stop) = tokio::sync::watch::channel(false);
        prices.spawn(Rpc::new("local", a.rpc.clone(), Duration::from_secs(10)), Endpoints::default(), stop);
        tokio::time::sleep(Duration::from_secs(a.live_prices_secs)).await;
        std::mem::forget(stop_tx);
    }
    let archives = Archives::new(registry, ArchiveConfig::new(a.cache.clone()));
    let exec = Executor {
        pool: pool.clone(),
        writer,
        registry,
        closed: Arc::new(ClosedDayPrices::new(registry, archives)),
        prices,
        local: Rpc::new("local", a.rpc.clone(), Duration::from_secs(10)),
        venues,
        committed: prepared.committed.clone(),
        trades_from: prepared.trades_from.clone(),
        sink,
        stats: Arc::new(Stats::default()),
        now_ms: || mpamm_ring::live::now_ms() as i64,
        day_wait: Duration::from_secs(60),
    };
    let started = std::time::Instant::now();
    let (gas, history): (Vec<_>, Vec<_>) = p.jobs.iter().cloned().partition(|j| j.kind == Kind::Gas);
    run_jobs(&exec, &history, b0, None).await?;
    if !gas.is_empty() {
        let at = |n: u64| {
            let pool = pool.clone();
            async move { Ok(pool.timestamps(&[n]).await.map_err(|e| e.to_string())?[0]) }
        };
        let day = utc_day(at(b0).await? as f64 * 1000.0);
        let gas_b0 = first_block_at(at, day_start_s(&day).expect("a day"), 1, b0).await? - 1;
        eprintln!(
            "gas jobs through {} (block {gas_b0}): the copy's cursor is in {day}",
            utc_day(at(gas_b0).await? as f64 * 1000.0)
        );
        run_jobs(&exec, &gas, gas_b0, None).await?;
    }
    for n in pool.stats() {
        eprintln!("{}: {} ok, {} failed", n.label, n.ok, n.failed);
    }
    eprintln!("done in {:.0} s", started.elapsed().as_secs_f64());
    Ok(())
}
