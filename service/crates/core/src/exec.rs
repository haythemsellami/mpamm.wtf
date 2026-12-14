//! Quote reads (docs/architecture.md → Reads (`CallExecutor`)): a venue's
//! `quote()` reads the chain only through `QuoteCx.exec`, so it never knows
//! whether its calls ran on a node over JSON-RPC or in process. [`Routes`]
//! picks each venue's executor.

use std::{collections::HashMap, sync::Arc};

use async_trait::async_trait;
use mpamm_chain::RpcExecutor;
pub use mpamm_chain::{CallOutcome, CallSpec};
use parking_lot::RwLock;

use crate::{BlockRef, VenueError};

/// Which executor runs each venue's quote reads. One is shared by the quote
/// engine and depth, so fallback mode moves both at once and leaving it
/// restores exactly the configured routing. A job takes its venue's executor
/// once, when it starts.
pub struct Routes {
    /// Every venue not routed elsewhere: the local node.
    default: Arc<dyn CallExecutor>,
    /// The configured exceptions (venues quoted in process).
    venues: HashMap<String, Arc<dyn CallExecutor>>,
    /// Fallback mode: every venue on the hosted node.
    fallback: RwLock<Option<Arc<dyn CallExecutor>>>,
}

impl Routes {
    pub fn new(default: Arc<dyn CallExecutor>) -> Self {
        Self { default, venues: HashMap::new(), fallback: RwLock::new(None) }
    }

    /// Routes `venue`'s reads to `exec`.
    pub fn with_venue(mut self, venue: &str, exec: Arc<dyn CallExecutor>) -> Self {
        self.venues.insert(venue.to_string(), exec);
        self
    }

    /// The executor for a job of `venue` starting now.
    pub fn exec_for(&self, venue: &str) -> Arc<dyn CallExecutor> {
        if let Some(f) = &*self.fallback.read() {
            return f.clone();
        }
        self.venues.get(venue).unwrap_or(&self.default).clone()
    }

    /// Fallback mode: every venue's reads go to `exec` from the next job on.
    pub fn enter_fallback(&self, exec: Arc<dyn CallExecutor>) {
        *self.fallback.write() = Some(exec);
    }

    /// Back to the configured routing.
    pub fn exit_fallback(&self) {
        *self.fallback.write() = None;
    }

    /// What the default reads go to now (`local`, or `hot` in fallback mode).
    pub fn label(&self) -> String {
        match &*self.fallback.read() {
            Some(f) => f.label().to_string(),
            None => self.default.label().to_string(),
        }
    }
}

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

#[cfg(test)]
mod tests {
    use super::*;

    struct Named(&'static str);

    #[async_trait]
    impl CallExecutor for Named {
        async fn call_batch(&self, _: &[CallSpec], _: BlockRef) -> Result<Vec<CallOutcome>, VenueError> {
            Ok(Vec::new())
        }

        async fn storage_batch(
            &self,
            _: &[([u8; 20], [u8; 32])],
            _: BlockRef,
        ) -> Result<Vec<Result<[u8; 32], String>>, VenueError> {
            Ok(Vec::new())
        }

        fn label(&self) -> &str {
            self.0
        }
    }

    #[test]
    fn routes_by_venue_and_leaving_fallback_restores_the_configured_routing() {
        let local: Arc<dyn CallExecutor> = Arc::new(Named("local"));
        let evm: Arc<dyn CallExecutor> = Arc::new(Named("evm"));
        let routes = Routes::new(local.clone()).with_venue("thogamm", evm.clone());
        let is = |venue: &str, want: &Arc<dyn CallExecutor>| Arc::ptr_eq(&routes.exec_for(venue), want);
        assert!(is("thogamm", &evm) && is("poe", &local));
        assert_eq!(routes.label(), "local");

        let hot: Arc<dyn CallExecutor> = Arc::new(Named("hot"));
        routes.enter_fallback(hot.clone());
        assert!(is("thogamm", &hot) && is("poe", &hot), "fallback mode moves every venue");
        assert_eq!(routes.label(), "hot");
        routes.exit_fallback();
        assert!(is("thogamm", &evm) && is("poe", &local), "the very executors configured, not new ones");
    }
}
