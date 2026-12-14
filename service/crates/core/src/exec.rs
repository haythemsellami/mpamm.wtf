//! Quote reads (docs/architecture.md → Reads (`CallExecutor`)): a venue's
//! `quote()` reads the chain only through `QuoteCx.exec`, so it never knows
//! whether its calls ran on a node over JSON-RPC or in process.

use async_trait::async_trait;
use mpamm_chain::RpcExecutor;
pub use mpamm_chain::{CallOutcome, CallSpec};

use crate::{BlockRef, VenueError};

/// Runs a quote job's reads at one block.
#[async_trait]
pub trait CallExecutor: Send + Sync {
    /// Every call at `block`, each outcome in order. An `Err` fails the batch
    /// as a whole (the node unreachable, an answer that isn't one).
    async fn call_batch(&self, calls: &[CallSpec], block: BlockRef) -> Result<Vec<CallOutcome>, VenueError>;

    /// The storage word of each (contract, slot) at `block`, in order, each
    /// read with its own failure.
    async fn storage_batch(
        &self,
        reads: &[([u8; 20], [u8; 32])],
        block: BlockRef,
    ) -> Result<Vec<Result<[u8; 32], String>>, VenueError>;

    /// Who runs the reads, for logs (`local`, `hot`).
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
