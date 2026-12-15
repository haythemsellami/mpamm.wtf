//! `ts-specs.json` pins every venue's history-revision definitions (the text
//! of its applied marker) and first day of history. A database migrated from
//! the TypeScript service this one replaced carries those markers, and a
//! revision is adopted only when its marker holds exactly the same text, so a
//! Rust definition that reads differently would be applied again. Adding a
//! revision or a venue means adding its line or entry by hand: no generator.

use std::collections::BTreeMap;

use mpamm_history::plan::revision_spec;
use serde_json::Value;

/// Pinned revisions this build doesn't ship yet (spec key prefixes, such as
/// `history_revision_btr_swap14-fills`), each with the change that will.
/// None today.
const UNPORTED: &[&str] = &[];

/// A venue's pinned specs, less the unported ones.
fn todays(v: &Value) -> Vec<String> {
    v["specs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s.as_str().unwrap().to_string())
        .filter(|s| !UNPORTED.iter().any(|u| s.split_once('=').is_some_and(|(k, _)| k == *u)))
        .collect()
}

#[test]
fn every_revision_spec_and_first_day_matches_todays() {
    let ts: BTreeMap<String, Value> = serde_json::from_str(include_str!("ts-specs.json")).unwrap();
    let venues = mpamm_venues::all();
    assert_eq!(venues.len(), ts.len(), "the same venues on both sides");
    for v in &venues {
        let vid = v.id();
        let want = &ts[vid];
        assert_eq!(v.history_from_utc(), want["fromUtc"].as_str(), "{vid}: first day of history");
        let got: Vec<String> = v
            .history_revisions()
            .iter()
            .map(|r| format!("history_revision_{vid}_{}={}", r.id, revision_spec(vid, r).unwrap()))
            .collect();
        assert_eq!(got, todays(want), "{vid}: revisions");
    }
    // Each unported entry is still pinned: drop it once it ships.
    for u in UNPORTED {
        let known =
            ts.values().flat_map(|v| v["specs"].as_array().unwrap()).any(|s| s.as_str().unwrap().starts_with(u));
        assert!(known, "{u} is no longer one of today's revisions");
    }
}

/// A database migrated from the TypeScript service (every revision's marker and
/// every finished lifetime in `v1:`) runs nothing: all of it is adopted.
#[test]
fn a_migrated_database_adopts_every_repair_and_runs_none() {
    let ts: BTreeMap<String, Value> = serde_json::from_str(include_str!("ts-specs.json")).unwrap();
    let mut v1: BTreeMap<String, String> = BTreeMap::new();
    for (vid, v) in &ts {
        if v["fromUtc"].is_string() {
            v1.insert(format!("backfill_done_{vid}"), "1".into());
        }
        for s in todays(v) {
            let (k, spec) = s.split_once('=').unwrap();
            v1.insert(k.to_string(), spec.to_string());
        }
    }
    let venues: Vec<mpamm_history::VenueHistory> = mpamm_venues::all()
        .iter()
        .map(|v| mpamm_history::VenueHistory {
            id: v.id().to_string(),
            revisions: v.history_revisions(),
            from_utc: v.history_from_utc().map(str::to_string),
        })
        .collect();
    let p = mpamm_history::plan(&venues, &[], "2026-11-28", "2026-10-27", |_, _| false, |k| v1.get(k).cloned());
    assert!(p.jobs.is_empty(), "{:?}", p.jobs);
    assert!(p.invalid.is_empty() && p.refused.is_empty(), "{p:?}");
    let revisions: usize = ts.values().map(|v| todays(v).len()).sum();
    let lifetimes = ts.values().filter(|v| v["fromUtc"].is_string()).count();
    assert_eq!(p.adopt.len(), revisions + lifetimes);
}
