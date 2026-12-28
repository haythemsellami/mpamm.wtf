//! Settings: command-line flags, then the `[service]` table of
//! `/var/lib/mpamm/mpamm.toml`, then defaults. Secrets (hosted RPC URLs)
//! come only from the environment, by the variable names configured here,
//! and are never printed.

use std::{
    net::SocketAddr,
    path::{Path, PathBuf},
};

use clap::Parser;
use mpamm_pricing::Fees;
use serde::Deserialize;

#[derive(Debug, Parser)]
#[command(
    name = "mpamm",
    version = crate::VERSION_TEXT.as_str(),
    about = "The mpamm.wtf service: event reader, trade pipeline, store and API"
)]
pub struct Cli {
    /// Settings file; its `[service]` table fills in any flag not given.
    #[arg(long, env = "MPAMM_CONFIG", default_value = "/var/lib/mpamm/mpamm.toml")]
    pub config: PathBuf,
    /// SQLite database.
    #[arg(long)]
    pub db: Option<PathBuf>,
    /// Event ring file written by monad-execution.
    #[arg(long)]
    pub ring: Option<PathBuf>,
    /// The local node's JSON-RPC.
    #[arg(long)]
    pub rpc_url: Option<String>,
    /// Environment variable holding the hosted archive RPC URL.
    #[arg(long)]
    pub archive_url_env: Option<String>,
    /// Environment variable holding the backup archive RPC URL.
    #[arg(long)]
    pub archive_backup_url_env: Option<String>,
    /// Environment variable holding the hosted hot node's RPC URL (fallback
    /// mode; unset: no fallback).
    #[arg(long)]
    pub hot_url_env: Option<String>,
    /// Archive requests in flight (the primary refuses about 8).
    #[arg(long)]
    pub archive_concurrency: Option<usize>,
    /// Blocks per archive `eth_getLogs` (the archives' own limit or less).
    #[arg(long)]
    pub archive_chunk: Option<u64>,
    /// Operator replays, today's `BACKFILL_RESET` grammar:
    /// `venue[:from][@nonce]`, comma-separated; each runs once.
    #[arg(long, env = "MPAMM_HISTORY_RESET")]
    pub history_reset: Option<String>,
    /// Pin the ring reader thread to this CPU.
    #[arg(long)]
    pub reader_cpu: Option<usize>,
    /// Address the API (REST, stream, health) listens on.
    #[arg(long)]
    pub http: Option<SocketAddr>,
    /// The built dashboard (`web/dist`), served beside the API.
    #[arg(long, env = "WEB_DIST")]
    pub web_dist: Option<PathBuf>,
    #[arg(long)]
    pub finalize_wait_ms: Option<u64>,
    #[arg(long)]
    pub stall_secs: Option<u64>,
    /// Each venue's deadline per job, in either phase of a block (ms).
    #[arg(long)]
    pub quote_deadline_ms: Option<u64>,
    /// The interval each depth pass starts (ms): a block executed inside it
    /// waits, and past it a pass waits for the next block; 0 follows every
    /// block. Between 500 and 1,000 a longer interval doesn't lower the rate
    /// much (900 passes more often than 600); 1,000 passes once a second.
    #[arg(long)]
    pub depth_min_interval_ms: Option<u64>,
    /// Where the exchanges' archives are cached (markouts after the fact).
    #[arg(long)]
    pub archive_cache: Option<PathBuf>,
    /// The Litestream binary; set, the service runs it to copy the database
    /// off the host (replication).
    #[arg(long)]
    pub litestream: Option<PathBuf>,
    /// Litestream's config (`service/deploy/litestream.yml`).
    #[arg(long)]
    pub litestream_config: Option<PathBuf>,
    /// Litestream's metrics listener; the service passes it to the config.
    #[arg(long)]
    pub litestream_addr: Option<SocketAddr>,
    /// Environment variable holding the replica URL (the bucket).
    #[arg(long)]
    pub replica_url_env: Option<String>,
    /// The fraction of in-process quote batches the local node answers too,
    /// compared read by read (0 to 1; a diagnostic, 0 by default: no
    /// `eth_call` reaches the node).
    #[arg(long)]
    pub evm_shadow_sample: Option<f64>,
    /// The in-process EVM's threads, all of them, shared by every venue:
    /// half run long quote batches (bulk), a sixth (one at least) depth
    /// passes, the rest every other batch (fast); 6 runs 2 fast, 3 bulk and
    /// 1 depth. Below 3, one pool runs everything. They share the node's
    /// cores.
    #[arg(long)]
    pub evm_threads: Option<usize>,
}

#[derive(Debug, Default, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ServiceFile {
    pub db: Option<PathBuf>,
    pub ring: Option<PathBuf>,
    pub rpc_url: Option<String>,
    pub archive_url_env: Option<String>,
    pub archive_backup_url_env: Option<String>,
    pub hot_url_env: Option<String>,
    pub archive_concurrency: Option<usize>,
    pub archive_chunk: Option<u64>,
    pub history_reset: Option<String>,
    pub reader_cpu: Option<usize>,
    pub http: Option<SocketAddr>,
    pub web_dist: Option<PathBuf>,
    pub finalize_wait_ms: Option<u64>,
    pub stall_secs: Option<u64>,
    pub quote_deadline_ms: Option<u64>,
    pub depth_min_interval_ms: Option<u64>,
    pub archive_cache: Option<PathBuf>,
    pub litestream: Option<PathBuf>,
    pub litestream_config: Option<PathBuf>,
    pub litestream_addr: Option<SocketAddr>,
    pub replica_url_env: Option<String>,
    pub evm_shadow_sample: Option<f64>,
    pub evm_threads: Option<usize>,
    /// The file alone sets these: they have no flag.
    pub taker_fees_bps: Option<Fees>,
}

#[derive(Debug, Default, Deserialize)]
struct FileConfig {
    #[serde(default)]
    service: ServiceFile,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Settings {
    pub db: PathBuf,
    pub ring: PathBuf,
    pub rpc_url: String,
    pub archive_url_env: String,
    /// The archive URL itself, from the environment (never printed).
    pub archive_url: Option<String>,
    pub archive_backup_url_env: String,
    pub archive_backup_url: Option<String>,
    pub hot_url_env: String,
    /// The hosted hot node's URL, from the environment (never printed).
    pub hot_url: Option<String>,
    pub archive_concurrency: usize,
    pub archive_chunk: u64,
    pub history_reset: String,
    pub reader_cpu: Option<usize>,
    pub http: SocketAddr,
    pub web_dist: Option<PathBuf>,
    pub finalize_wait_ms: u64,
    pub stall_secs: u64,
    pub quote_deadline_ms: u64,
    pub depth_min_interval_ms: u64,
    pub archive_cache: PathBuf,
    pub litestream: Option<PathBuf>,
    pub litestream_config: PathBuf,
    pub litestream_addr: SocketAddr,
    pub replica_url_env: String,
    /// The replica URL, from the environment (it can name the bucket; never
    /// printed).
    pub replica_url: Option<String>,
    /// The fraction of in-process batches the node answers too and the
    /// shadow check compares (none by default). Every venue quotes in
    /// process; this only adds `eth_call`s to check it.
    pub evm_shadow_sample: f64,
    pub evm_threads: usize,
    /// What each exchange charges the taker its rows are walked as, in bps.
    pub taker_fees_bps: Fees,
}

pub const DEFAULT_RING: &str = "/var/lib/hugetlbfs/user/monad/pagesize-2MB/event-rings/monad-exec-events";

fn read_file(path: &Path) -> Result<ServiceFile, String> {
    match std::fs::read_to_string(path) {
        Ok(s) => toml::from_str::<FileConfig>(&s).map(|f| f.service).map_err(|e| format!("{}: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(ServiceFile::default()),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

impl Settings {
    pub fn load(cli: Cli, env: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let f = read_file(&cli.config)?;
        let archive_url_env =
            cli.archive_url_env.or(f.archive_url_env).unwrap_or_else(|| "MPAMM_ARCHIVE_RPC_URL".into());
        let archive_backup_url_env = cli
            .archive_backup_url_env
            .or(f.archive_backup_url_env)
            .unwrap_or_else(|| "MPAMM_ARCHIVE_RPC_BACKUP_URL".into());
        let hot_url_env = cli.hot_url_env.or(f.hot_url_env).unwrap_or_else(|| "MPAMM_HOT_RPC_URL".into());
        let replica_url_env = cli.replica_url_env.or(f.replica_url_env).unwrap_or_else(|| "MPAMM_REPLICA_URL".into());
        let evm_shadow_sample = cli.evm_shadow_sample.or(f.evm_shadow_sample).unwrap_or(0.0);
        if !(0.0..=1.0).contains(&evm_shadow_sample) {
            return Err(format!("evm_shadow_sample is {evm_shadow_sample}: a fraction, 0 to 1"));
        }
        let taker_fees_bps = f.taker_fees_bps.unwrap_or_default();
        let Fees { bybit, binance, kraken } = taker_fees_bps;
        if ![bybit, binance, kraken].iter().all(|bps| (0.0..=100.0).contains(bps)) {
            return Err(format!("taker_fees_bps is {taker_fees_bps:?}: each in bps, 0 to 100"));
        }
        Ok(Self {
            db: cli.db.or(f.db).unwrap_or_else(|| "/var/lib/mpamm/data/mpamm.db".into()),
            ring: cli.ring.or(f.ring).unwrap_or_else(|| DEFAULT_RING.into()),
            rpc_url: cli.rpc_url.or(f.rpc_url).unwrap_or_else(|| "http://127.0.0.1:8080".into()),
            archive_url: env(&archive_url_env).filter(|u| !u.is_empty()),
            archive_url_env,
            archive_backup_url: env(&archive_backup_url_env).filter(|u| !u.is_empty()),
            archive_backup_url_env,
            hot_url: env(&hot_url_env).filter(|u| !u.is_empty()),
            hot_url_env,
            archive_concurrency: cli.archive_concurrency.or(f.archive_concurrency).unwrap_or(4).max(1),
            archive_chunk: cli.archive_chunk.or(f.archive_chunk).unwrap_or(1000).max(1),
            history_reset: cli.history_reset.or(f.history_reset).unwrap_or_default(),
            reader_cpu: cli.reader_cpu.or(f.reader_cpu),
            http: cli.http.or(f.http).unwrap_or_else(|| "127.0.0.1:8787".parse().unwrap()),
            web_dist: cli.web_dist.or(f.web_dist),
            finalize_wait_ms: cli.finalize_wait_ms.or(f.finalize_wait_ms).unwrap_or(2000),
            stall_secs: cli.stall_secs.or(f.stall_secs).unwrap_or(5),
            quote_deadline_ms: cli.quote_deadline_ms.or(f.quote_deadline_ms).unwrap_or(150),
            depth_min_interval_ms: cli.depth_min_interval_ms.or(f.depth_min_interval_ms).unwrap_or(0),
            archive_cache: cli.archive_cache.or(f.archive_cache).unwrap_or_else(|| "/var/lib/mpamm/archives".into()),
            litestream: cli.litestream.or(f.litestream),
            litestream_config: cli
                .litestream_config
                .or(f.litestream_config)
                .unwrap_or_else(|| "/var/lib/mpamm/litestream.yml".into()),
            litestream_addr: cli
                .litestream_addr
                .or(f.litestream_addr)
                .unwrap_or_else(|| "127.0.0.1:9091".parse().unwrap()),
            replica_url: env(&replica_url_env).filter(|u| !u.is_empty()),
            replica_url_env,
            evm_shadow_sample,
            evm_threads: cli.evm_threads.or(f.evm_threads).unwrap_or(4).max(1),
            taker_fees_bps,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cli(args: &[&str]) -> Cli {
        Cli::parse_from(std::iter::once("mpamm").chain(args.iter().copied()))
    }

    #[test]
    fn flags_beat_the_file_and_the_file_beats_defaults() {
        let dir = std::env::temp_dir().join(format!("mpamm-settings-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("mpamm.toml");
        std::fs::write(&p, "[reader]\ncpu = 0\n\n[service]\nreader_cpu = 3\nhttp = \"127.0.0.1:9000\"\narchive_url_env = \"ARCHIVE\"\n").unwrap();
        let env = |k: &str| (k == "ARCHIVE").then(|| "https://key.example/".to_string());
        let s = Settings::load(cli(&["--config", p.to_str().unwrap(), "--reader-cpu", "5"]), env).unwrap();
        assert_eq!(s.reader_cpu, Some(5));
        assert_eq!(s.http, "127.0.0.1:9000".parse().unwrap());
        assert_eq!(s.archive_url.as_deref(), Some("https://key.example/"));
        assert_eq!(s.db, PathBuf::from("/var/lib/mpamm/data/mpamm.db"));
        assert_eq!(s.rpc_url, "http://127.0.0.1:8080");
        assert_eq!(s.web_dist, None);
        assert_eq!(s.depth_min_interval_ms, 0, "depth follows every block by default");
        assert_eq!(s.archive_cache, PathBuf::from("/var/lib/mpamm/archives"));
        assert_eq!((s.archive_backup_url.as_deref(), s.archive_concurrency, s.archive_chunk), (None, 4, 1000));
        assert_eq!(s.history_reset, "");
        assert_eq!((s.hot_url_env.as_str(), s.hot_url.as_deref()), ("MPAMM_HOT_RPC_URL", None));
        assert_eq!((s.litestream.as_ref(), s.replica_url.as_ref()), (None, None), "replication off by default");
        assert_eq!(s.litestream_config, PathBuf::from("/var/lib/mpamm/litestream.yml"));
        assert_eq!(
            (s.litestream_addr, s.replica_url_env.as_str()),
            ("127.0.0.1:9091".parse().unwrap(), "MPAMM_REPLICA_URL")
        );
        assert_eq!((s.evm_shadow_sample, s.evm_threads), (0.0, 4), "no shadow eth_call by default");
        let backup = |k: &str| (k == "MPAMM_ARCHIVE_RPC_BACKUP_URL").then(|| "https://b.example/".to_string());
        let s = Settings::load(cli(&["--config", p.to_str().unwrap(), "--history-reset", "poe:2026-11-01"]), backup)
            .unwrap();
        assert_eq!(
            (s.archive_backup_url.as_deref(), s.history_reset.as_str()),
            (Some("https://b.example/"), "poe:2026-11-01")
        );
        std::fs::write(&p, "[service]\narchive_chunk = 10000\n").unwrap();
        let chunk = |args: &[&str]| {
            let mut a = vec!["--config", p.to_str().unwrap()];
            a.extend_from_slice(args);
            Settings::load(cli(&a), |_| None).unwrap().archive_chunk
        };
        assert_eq!((chunk(&[]), chunk(&["--archive-chunk", "500"]), chunk(&["--archive-chunk", "0"])), (10000, 500, 1));

        std::fs::write(&p, "[service]\nevm_shadow_sample = 0.25\nevm_threads = 6\n").unwrap();
        let evm = |args: &[&str]| {
            let mut a = vec!["--config", p.to_str().unwrap()];
            a.extend_from_slice(args);
            Settings::load(cli(&a), |_| None).map(|s| (s.evm_shadow_sample, s.evm_threads))
        };
        assert_eq!(evm(&[]).unwrap(), (0.25, 6));
        assert_eq!(evm(&["--evm-shadow-sample", "0", "--evm-threads", "2"]).unwrap(), (0.0, 2));
        for bad in ["1.5", "-0.1", "NaN"] {
            let flag = format!("--evm-shadow-sample={bad}");
            assert!(evm(&[&flag]).unwrap_err().contains("evm_shadow_sample"), "{bad}");
        }
        assert_eq!(s.taker_fees_bps, Fees::default());
        let fees = |table: &str| {
            std::fs::write(&p, format!("[service]\ntaker_fees_bps = {table}\n")).unwrap();
            Settings::load(cli(&["--config", p.to_str().unwrap()]), |_| None).map(|s| s.taker_fees_bps)
        };
        assert_eq!(fees("{ binance = 1.5, bybit = 0 }").unwrap(), Fees { bybit: 0.0, binance: 1.5, kraken: 2.5 });
        for (bad, named) in [("{ bybit = -1 }", "bybit: -1"), ("{ kraken = nan }", "NaN"), ("{ okx = 5 }", "okx")] {
            assert!(fees(bad).unwrap_err().contains(named), "{bad}");
        }
        // Every venue quotes in process: there is no list of them to set.
        std::fs::write(&p, "[service]\nevm_venues = []\n").unwrap();
        assert!(evm(&[]).unwrap_err().contains("evm_venues"));

        std::fs::write(&p, "[service]\nreader_cpus = 3\n").unwrap();
        assert!(Settings::load(cli(&["--config", p.to_str().unwrap()]), |_| None).unwrap_err().contains("reader_cpus"));
        let s = Settings::load(cli(&["--config", dir.join("absent.toml").to_str().unwrap()]), |_| None).unwrap();
        assert_eq!((s.reader_cpu, s.archive_url), (None, None));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_deployed_settings_file_parses() {
        // deploy.sh installs it as /var/lib/mpamm/mpamm.toml; an unknown key
        // would stop the service at boot.
        let f: FileConfig = toml::from_str(include_str!("../../deploy/mpamm.toml")).unwrap();
        assert_eq!(f.service.litestream, Some(PathBuf::from("/var/lib/mpamm/bin/litestream")));
        assert_eq!(f.service.reader_cpu, Some(0));
        assert_eq!((f.service.evm_threads, f.service.evm_shadow_sample), (Some(6), Some(0.0)));
        assert_eq!(f.service.depth_min_interval_ms, Some(500), "about every other block (docs/architecture.md)");
        assert_eq!(f.service.taker_fees_bps, Some(Fees::default()), "the fees the tools price with");
    }
}
