//! Store reads off the writer thread, and requests that share one read.
//!
//! `Reads`: read-only connections (WAL lets them run beside the writer's
//! commits), opened once and reused, each read on a blocking thread, at most
//! `size` at a time. A burst of requests queues here instead of opening a
//! connection and a thread each; the writer, which commits every final block,
//! never runs a scan for anyone else.
//!
//! `Flights`: singleflight. Concurrent asks for the same answer (a reconnect
//! wave asking every window's leaderboard at once) wait on one computation
//! instead of each running it.

use std::{collections::HashMap, hash::Hash, path::PathBuf, sync::Arc};

use mpamm_api::SourceError;
use mpamm_store::Store;
use parking_lot::Mutex;
use tokio::sync::{OnceCell, Semaphore};

pub struct Reads {
    db: PathBuf,
    idle: Arc<Mutex<Vec<Store>>>,
    permits: Arc<Semaphore>,
}

impl Reads {
    pub fn new(db: PathBuf, size: usize) -> Self {
        Self { db, idle: Arc::default(), permits: Arc::new(Semaphore::new(size.max(1))) }
    }

    /// Runs `f` on a pooled read-only connection, on a blocking thread. The
    /// permit and the connection go with the blocking work, so a caller that
    /// gives up (a client gone) never lets more than `size` run at once.
    pub async fn run<T: Send + 'static>(
        &self,
        f: impl FnOnce(&Store) -> mpamm_store::Result<T> + Send + 'static,
    ) -> Result<T, SourceError> {
        let permit = self.permits.clone().acquire_owned().await?;
        let (db, idle) = (self.db.clone(), self.idle.clone());
        tokio::task::spawn_blocking(move || -> Result<T, SourceError> {
            let _permit = permit;
            let store = match idle.lock().pop() {
                Some(s) => s,
                None => Store::open_readonly(&db)?,
            };
            let out = f(&store);
            idle.lock().push(store);
            Ok(out?)
        })
        .await?
    }
}

/// Singleflight by key. An answer is shared only by asks that overlap its
/// computation; the next ask after it ends computes again (callers keep
/// their own caches).
pub struct Flights<K, V> {
    inflight: Mutex<HashMap<K, Flight<V>>>,
}

/// One computation's answer, shared by the asks that wait on it.
type Flight<V> = Arc<OnceCell<Result<V, String>>>;

impl<K, V> Default for Flights<K, V> {
    fn default() -> Self {
        Self { inflight: Mutex::new(HashMap::new()) }
    }
}

impl<K: Eq + Hash + Clone, V: Clone> Flights<K, V> {
    /// `f`'s answer, or the answer of the flight for `key` already running.
    /// If the ask running `f` is dropped, a waiting one runs it instead.
    pub async fn run<F, Fut>(&self, key: K, f: F) -> Result<V, SourceError>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<V, SourceError>>,
    {
        let cell = self.inflight.lock().entry(key.clone()).or_default().clone();
        let out = cell.get_or_init(|| async { f().await.map_err(|e| e.to_string()) }).await.clone();
        let mut inflight = self.inflight.lock();
        if inflight.get(&key).is_some_and(|c| Arc::ptr_eq(c, &cell)) {
            inflight.remove(&key);
        }
        out.map_err(SourceError::from)
    }
}

#[cfg(test)]
mod tests {
    use std::{
        sync::atomic::{AtomicUsize, Ordering},
        time::Duration,
    };

    use super::*;

    #[tokio::test]
    async fn overlapping_asks_share_one_computation_and_later_ones_compute_again() {
        let flights: Arc<Flights<u32, u64>> = Arc::default();
        let runs = Arc::new(AtomicUsize::new(0));
        let ask = |key: u32| {
            let (flights, runs) = (flights.clone(), runs.clone());
            tokio::spawn(async move {
                flights
                    .run(key, || async move {
                        runs.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        Ok(u64::from(key) * 10)
                    })
                    .await
                    .unwrap()
            })
        };
        let asks: Vec<_> = (0..20).map(|i| ask(if i % 2 == 0 { 1 } else { 7 })).collect();
        let mut got = Vec::new();
        for a in asks {
            got.push(a.await.unwrap());
        }
        assert_eq!(runs.load(Ordering::SeqCst), 2, "one computation per key");
        assert!(got.iter().enumerate().all(|(i, v)| *v == if i % 2 == 0 { 10 } else { 70 }));
        assert_eq!(ask(1).await.unwrap(), 10);
        assert_eq!(runs.load(Ordering::SeqCst), 3, "a later ask computes again");
        assert!(flights.inflight.lock().is_empty());
    }

    #[tokio::test]
    async fn an_abandoned_flight_is_taken_over_and_an_error_is_shared() {
        let flights: Arc<Flights<u32, u64>> = Arc::default();
        let leader = {
            let flights = flights.clone();
            tokio::spawn(async move {
                flights
                    .run(1, || async {
                        tokio::time::sleep(Duration::from_secs(60)).await;
                        Ok(1)
                    })
                    .await
            })
        };
        tokio::time::sleep(Duration::from_millis(20)).await;
        let follower = {
            let flights = flights.clone();
            tokio::spawn(async move { flights.run(1, || async { Ok(2) }).await.unwrap() })
        };
        tokio::time::sleep(Duration::from_millis(20)).await;
        leader.abort();
        assert_eq!(follower.await.unwrap(), 2, "the waiting ask ran it");
        let err = flights.run(3, || async { Err::<u64, SourceError>("archive down".into()) }).await.unwrap_err();
        assert_eq!(err.to_string(), "archive down");
    }

    #[tokio::test]
    async fn reads_reuse_their_connections_and_never_run_more_than_their_size() {
        let dir = std::env::temp_dir().join(format!("mpamm-reads-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let db = dir.join("t.db");
        drop(Store::open(&db).unwrap());
        let reads = Arc::new(Reads::new(db, 2));
        let (now, peak) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let jobs: Vec<_> = (0..8)
            .map(|_| {
                let (reads, now, peak) = (reads.clone(), now.clone(), peak.clone());
                tokio::spawn(async move {
                    reads
                        .run(move |s| {
                            let n = now.fetch_add(1, Ordering::SeqCst) + 1;
                            peak.fetch_max(n, Ordering::SeqCst);
                            std::thread::sleep(Duration::from_millis(20));
                            now.fetch_sub(1, Ordering::SeqCst);
                            s.cursor(mpamm_store::FINAL_CURSOR)
                        })
                        .await
                        .unwrap()
                })
            })
            .collect();
        for j in jobs {
            assert_eq!(j.await.unwrap(), None);
        }
        assert_eq!(peak.load(Ordering::SeqCst), 2);
        assert!(reads.idle.lock().len() <= 2, "at most one connection per permit");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
