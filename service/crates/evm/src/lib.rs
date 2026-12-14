//! Quote reads in process (docs/architecture.md → State mirror and
//! `monad-evm2`, M17): the state the venues' quoters read, followed from the
//! execution-event ring (`StateMirror`), and their calls executed on
//! Category Labs' `monad-evm2` against it (`EvmExecutor`) instead of on the
//! local node. Venues are routed here one by one (`evm_venues`); anything
//! the mirror can't serve, and every venue in fallback mode, reads the node.

mod exec;
mod fetch;
mod mirror;

pub use exec::{Evm, EvmConfig, EvmExecutor, EvmView, Mismatch, VenueView};
pub use fetch::{Fetch, Fetched, RpcFetch};
pub use mirror::{MirrorView, StateMirror};

#[cfg(test)]
mod tests;
