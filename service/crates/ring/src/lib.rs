//! The execution-event ring, as the service sees it: its own event model
//! (`event`), what to copy out of the ring (`watch`), and block assembly with
//! commit states (`tracker`). `sdk` reads the node's ring on Linux.

pub mod event;
pub mod live;
pub mod tracker;
pub mod watch;

#[cfg(target_os = "linux")]
pub mod follow;
#[cfg(target_os = "linux")]
pub mod sdk;

pub use event::{
    hex, AccessAt, AccountChange, Addr, Authorization, BlockEnv, BlockStart, Event, Log, StateDiff, StorageWrite,
    TxnHeader, TxnOutput, B32,
};
pub use tracker::{Block, Config, Executed, MissingReason, Output, Stats, Tracker};
pub use watch::{grow, StateFilter, TopicFilter, WatchSet};
