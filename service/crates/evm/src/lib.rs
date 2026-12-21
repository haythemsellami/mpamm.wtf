//! Quote reads in process (docs/architecture.md → State mirror and
//! `monad-evm2`): the state the venues' quoters read, followed from the
//! execution-event ring (`StateMirror`), and their calls executed on
//! Category Labs' `monad-evm2` against it (`EvmExecutor`). Every venue
//! quotes here and none over RPC: a batch the mirror can't answer yet fails
//! `NotReady`, and the node is read only to hydrate the mirror (and by the
//! optional shadow check).

mod exec;
mod fetch;
mod mirror;

pub use exec::{Evm, EvmConfig, EvmExecutor, EvmPools, EvmView, Mismatch, PoolView, VenueView};
pub use fetch::{Fetch, Fetched, RpcFetch};
pub use mirror::{MirrorView, StateMirror};

#[cfg(test)]
mod tests;
