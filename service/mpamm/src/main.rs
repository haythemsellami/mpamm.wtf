//! The mpamm.wtf service (docs/architecture.md → Architecture): one process
//! beside its Monad node. The ring reader owns a pinned core and never waits
//! on anything; the trade pipeline and the API run on the async runtime; one
//! thread writes SQLite.
//!
//! `run` wires the crates together; beside it live settings, fallback mode,
//! history repairs, markouts after the fact, replication, health, notes and
//! the source the API serves.
#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

mod fallback;
mod health;
mod history;
mod marks;
mod notes;
mod reads;
mod reference_notes;
mod replication;
#[cfg(target_os = "linux")]
mod run;
mod settings;
mod source;

use std::{process::ExitCode, sync::LazyLock};

use clap::Parser;
use tracing_subscriber::prelude::*;

/// The release this build is (its tag) and the commit it was built from, set
/// by the release workflow; any other build is `dev`. `/api/health` reports
/// both, and deploy.sh's gate waits for the release it installed.
const VERSION: &str = match option_env!("MPAMM_VERSION") {
    Some(v) => v,
    None => "dev",
};
const COMMIT: Option<&str> = option_env!("MPAMM_COMMIT");

/// What `mpamm --version` prints after the name, and the log at boot.
static VERSION_TEXT: LazyLock<String> = LazyLock::new(|| match COMMIT {
    Some(c) => format!("{VERSION} ({c})"),
    None => VERSION.to_string(),
});

fn main() -> ExitCode {
    // The log, and the notes window `/api/markets` serves (every warning).
    let notes = notes::NoteBuffer::new();
    tracing_subscriber::registry()
        .with(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .with(
            tracing_subscriber::fmt::layer()
                .with_ansi(std::io::IsTerminal::is_terminal(&std::io::stderr()))
                .with_writer(std::io::stderr),
        )
        .with(notes.layer())
        .init();
    let cli = settings::Cli::parse();
    tracing::info!("mpamm {}", *VERSION_TEXT);
    let settings = match settings::Settings::load(cli, |k| std::env::var(k).ok()) {
        Ok(s) => s,
        Err(e) => {
            tracing::error!("{e}");
            return ExitCode::FAILURE;
        }
    };
    #[cfg(target_os = "linux")]
    {
        run::run(settings, notes)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (settings, notes);
        tracing::error!("mpamm maps the node's event ring and runs on Linux only (see service/README.md)");
        ExitCode::from(2)
    }
}
