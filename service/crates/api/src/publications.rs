//! Content-addressed leaderboard artifacts (today's `AnalyticsPublications`):
//! `/api/leaderboard/publication` names the current artifact of a window and
//! `/api/analytics/<sha256>.json` serves it as immutable, so a CDN or browser
//! cache can keep it forever. A corrected markout gets a new revision; an
//! unchanged recomputation keeps the old one (its URL and its `generatedAt`),
//! so it never forces another download.
//!
//! A leaderboard the source keeps encoded is published as it is: its bytes,
//! revision and content hash were computed when it was built. One that only
//! exists as a struct is serialized and hashed here, and encoded only when
//! its content is new.

use std::collections::HashMap;
use std::sync::Arc;

use bytes::Bytes;
use indexmap::IndexMap;
use mpamm_types::LeaderboardResponse;
use parking_lot::Mutex;

use crate::encoded::{content_hash, EncodedSnapshot};
use crate::SourceError;

/// Artifacts kept beyond each window's current one.
const RETAINED: usize = 32;

pub(crate) struct Artifact {
    pub(crate) revision: String,
    pub(crate) json: Bytes,
    pub(crate) gzip: Bytes,
    pub(crate) br: Bytes,
    pub(crate) generated_at: f64,
}

#[derive(Default)]
struct State {
    artifacts: IndexMap<String, Arc<Artifact>>,
    /// window → (revision, hash of the content without `generatedAt`)
    current: HashMap<u32, (String, String)>,
}

impl State {
    /// The window's current artifact, when its content hashes to `hash`.
    fn unchanged(&self, days: u32, hash: &str) -> Option<Arc<Artifact>> {
        let (revision, current) = self.current.get(&days)?;
        if current != hash {
            return None;
        }
        self.artifacts.get(revision).cloned()
    }
}

#[derive(Default)]
pub(crate) struct Publications {
    state: Mutex<State>,
    /// One `publish` at a time per window, in request order (the lock is
    /// fair), while different windows encode concurrently.
    windows: Mutex<HashMap<u32, Arc<tokio::sync::Mutex<()>>>>,
}

impl Publications {
    pub(crate) async fn publish(&self, result: LeaderboardResponse) -> Result<Arc<Artifact>, SourceError> {
        let (days, generated_at) = (result.days, result.generated_at);
        let window = self.windows.lock().entry(days).or_default().clone();
        let _turn = window.lock().await;
        let (hash, json) = tokio::task::spawn_blocking(move || -> Result<_, SourceError> {
            let json = serde_json::to_vec(&result)?;
            Ok((content_hash(&json), json))
        })
        .await??;
        if let Some(existing) = self.state.lock().unchanged(days, &hash) {
            return Ok(existing);
        }
        let snap = tokio::task::spawn_blocking(move || EncodedSnapshot::of_json(json, generated_at)).await?;
        Ok(self.publish_encoded(days, Arc::new(snap)))
    }

    /// Publishes a window's leaderboard as its source encoded it: nothing is
    /// serialized, hashed or compressed here.
    pub(crate) fn publish_encoded(&self, days: u32, snap: Arc<EncodedSnapshot>) -> Arc<Artifact> {
        let mut state = self.state.lock();
        if let Some(existing) = state.unchanged(days, &snap.content_hash) {
            return existing;
        }
        let revision = snap.sha256.clone();
        let artifact = match state.artifacts.get(&revision) {
            Some(a) => a.clone(),
            None => Arc::new(Artifact {
                revision: revision.clone(),
                json: snap.json.clone(),
                gzip: snap.gzip.clone(),
                br: snap.br.clone(),
                generated_at: snap.generated_at,
            }),
        };
        state.artifacts.insert(revision.clone(), artifact.clone());
        state.current.insert(days, (revision, snap.content_hash.clone()));
        let current: Vec<String> = state.current.values().map(|(r, _)| r.clone()).collect();
        let mut i = 0;
        while state.artifacts.len() > RETAINED && i < state.artifacts.len() {
            if current.contains(state.artifacts.get_index(i).expect("in range").0) {
                i += 1;
            } else {
                state.artifacts.shift_remove_index(i);
            }
        }
        artifact
    }

    pub(crate) fn get(&self, revision: &str) -> Option<Arc<Artifact>> {
        self.state.lock().artifacts.get(revision).cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn result(days: u32, total_fills: u64, generated_at: f64) -> LeaderboardResponse {
        let groups = ["protocol", "pool", "to", "category"].iter().map(|g| (g.to_string(), BTreeMap::new())).collect();
        LeaderboardResponse { days, generated_at, total_fills, groups, top_swaps: BTreeMap::new(), outliers: vec![] }
    }

    #[tokio::test]
    async fn reuses_the_artifact_of_unchanged_content_and_keeps_old_revisions() {
        let p = Publications::default();
        let old = p.publish(result(1, 1, 100.0)).await.unwrap();
        let corrected = p.publish(result(1, 2, 101.0)).await.unwrap();
        assert_ne!(old.revision, corrected.revision);
        let unchanged = p.publish(result(1, 2, 102.0)).await.unwrap();
        assert!(Arc::ptr_eq(&unchanged, &corrected), "same content, same artifact and timestamp");
        assert_eq!(unchanged.generated_at, 101.0);
        assert!(p.get(&old.revision).is_some(), "an older revision stays fetchable");
        assert_eq!(old.revision.len(), 64);
        let week = p.publish(result(7, 2, 100.0)).await.unwrap();
        assert_ne!(week.revision, corrected.revision);
        let mut text = String::new();
        std::io::Read::read_to_string(&mut flate2::read::GzDecoder::new(&week.gzip[..]), &mut text).unwrap();
        assert_eq!(text.as_bytes(), &week.json[..]);
    }

    /// A snapshot publishes as its struct would: the same revision, its own
    /// bytes, and an unchanged rebuild keeps the artifact (and its
    /// `generatedAt`) whichever way either came.
    #[tokio::test]
    async fn an_encoded_leaderboard_publishes_as_its_struct_would() {
        let encoded = |total_fills, at| Arc::new(EncodedSnapshot::new(&result(1, total_fills, at), at));
        let p = Publications::default();
        let snap = encoded(1, 100.0);
        let a = p.publish_encoded(1, snap.clone());
        assert_eq!(a.revision, Publications::default().publish(result(1, 1, 100.0)).await.unwrap().revision);
        assert_eq!(a.json.as_ptr(), snap.json.as_ptr(), "the snapshot's own bytes");
        assert_eq!((&a.gzip, &a.br), (&snap.gzip, &snap.br));
        assert!(Arc::ptr_eq(&p.publish_encoded(1, encoded(1, 105.0)), &a));
        assert!(Arc::ptr_eq(&p.publish(result(1, 1, 106.0)).await.unwrap(), &a));
        let corrected = p.publish_encoded(1, encoded(2, 110.0));
        assert_ne!(corrected.revision, a.revision);
        let unchanged = p.publish(result(1, 2, 111.0)).await.unwrap();
        assert!(Arc::ptr_eq(&unchanged, &corrected));
        assert_eq!(unchanged.generated_at, 110.0);
        assert!(p.get(&a.revision).is_some(), "an older revision stays fetchable");
    }

    #[tokio::test]
    async fn retention_never_evicts_a_current_window() {
        let p = Publications::default();
        let week = p.publish(result(7, 0, 1.0)).await.unwrap();
        let month = p.publish_encoded(30, Arc::new(EncodedSnapshot::new(&result(30, 0, 1.0), 1.0)));
        let mut day = Vec::new();
        for n in 0..(RETAINED as u64 + 10) {
            day.push(match n % 2 {
                0 => p.publish(result(1, n, 1.0)).await.unwrap(),
                _ => p.publish_encoded(1, Arc::new(EncodedSnapshot::new(&result(1, n, 1.0), 1.0))),
            });
        }
        assert!(p.get(&week.revision).is_some() && p.get(&month.revision).is_some());
        assert!(p.get(&day.last().unwrap().revision).is_some());
        assert!(p.get(&day[0].revision).is_none(), "the oldest superseded artifact went");
        assert_eq!(p.state.lock().artifacts.len(), RETAINED);
    }
}
