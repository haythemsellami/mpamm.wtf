//! Quote reads (docs/architecture.md → Reads (`CallExecutor`)): a venue's
//! `quote()` reads the chain only through `QuoteCx.exec`, so it never knows
//! whether its calls ran on a node over JSON-RPC or in process. [`Routes`]
//! picks each venue's executor.

use std::sync::Arc;

use async_trait::async_trait;
use mpamm_chain::RpcExecutor;
pub use mpamm_chain::{CallOutcome, CallSpec};

use crate::{BlockRef, VenueError};

/// Which executor runs each venue's quote reads, shared by the quote engine
/// and depth. The service runs every venue in process (`mpamm-evm`), each on
/// its own executor; the tools read a node. A job takes its venue's executor
/// once, when it starts.
pub struct Routes {
    route: Box<Route>,
}

/// A venue's id to its executor.
type Route = dyn Fn(&str) -> Arc<dyn CallExecutor> + Send + Sync;

impl Routes {
    /// Every venue on `exec`.
    pub fn new(exec: Arc<dyn CallExecutor>) -> Self {
        Self::per_venue(move |_| exec.clone())
    }

    /// Each venue on the executor `route` gives its id.
    pub fn per_venue(route: impl Fn(&str) -> Arc<dyn CallExecutor> + Send + Sync + 'static) -> Self {
        Self { route: Box::new(route) }
    }

    /// The executor for a job of `venue` starting now.
    pub fn exec_for(&self, venue: &str) -> Arc<dyn CallExecutor> {
        (self.route)(venue)
    }
}

/// Runs a quote job's reads at one block.
#[async_trait]
pub trait CallExecutor: Send + Sync {
    /// Every call at `block`, each outcome in order. An `Err` fails the batch
    /// as a whole (the node unreachable, an answer that isn't one; in
    /// process, `NotReady` while the state mirror can't answer every call).
    async fn call_batch(&self, calls: &[CallSpec], block: BlockRef) -> Result<Vec<CallOutcome>, VenueError>;

    /// The storage word of each (contract, slot) at `block`, in order, each
    /// read with its own failure.
    async fn storage_batch(
        &self,
        reads: &[([u8; 20], [u8; 32])],
        block: BlockRef,
    ) -> Result<Vec<Result<[u8; 32], String>>, VenueError>;

    /// Who runs the reads, for logs (`local`, `hot`, `evm`).
    fn label(&self) -> &str;
}

/// Every read pinned to `block.hash` on the node.
#[async_trait]
impl CallExecutor for RpcExecutor {
    async fn call_batch(&self, calls: &[CallSpec], block: BlockRef) -> Result<Vec<CallOutcome>, VenueError> {
        self.eth_calls(calls, block.hash).await.map_err(|e| VenueError::Chain(e.to_string()))
    }

    async fn storage_batch(
        &self,
        reads: &[([u8; 20], [u8; 32])],
        block: BlockRef,
    ) -> Result<Vec<Result<[u8; 32], String>>, VenueError> {
        self.storage_at(reads, block.hash).await.map_err(|e| VenueError::Chain(e.to_string()))
    }

    fn label(&self) -> &str {
        RpcExecutor::label(self)
    }
}
