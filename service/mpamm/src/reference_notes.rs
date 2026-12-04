//! A reference that goes dark, on the record (today's
//! `checkReferenceStarvation` and `createWrapperRateReporter`, same codes and
//! messages). With no base mid an asset's pairs lose their reference rows,
//! their venue bps anchors and their markouts, and the dashboard just stops
//! showing them; the feeds swallow their own connection errors, so the mid is
//! the observable signal (a geo-blocked Binance feed once hid BTC/ETH in
//! production this way). `/api/health` already reports each feed's age and how
//! many pairs are priced; these are the events a maintainer reads afterwards.
//!
//! - `reference.starved` (warn) while an asset has no mid; cleared, and
//!   `reference.recovered` (info) raised, when it returns. A closed market
//!   (Kraken's hours) expects no mid, so it neither starts nor ends one; a
//!   wrapped xStock without a rate is `reference.parity`'s, not this.
//! - `reference.parity` (warn) while a wrapped-xStock pair has no fresh
//!   `convertToAssets` rate (its underlying book can't be converted into share
//!   units); cleared with a `reference.recovered` when the rate is back.
//!
//! Checked every second after a minute's warm-up (the feeds' cold start).

use std::collections::HashMap;

use mpamm_registry::Registry;
use mpamm_types::NoteLevel;

use crate::notes::NoteBuffer;

/// The feeds' cold start: no starvation is called before this.
pub const GRACE_MS: u64 = 60_000;

/// What the check reads from the live reference.
pub trait View {
    /// An asset's USD price (its book mid × its share rate); 0 when dark.
    fn asset_usd(&self, asset: &str) -> f64;
    /// The asset's market is in a closure (no mid expected).
    fn market_closed(&self, asset: &str) -> bool;
    /// A token's share rate: 1 for anything but a wrapper; 0 without a fresh
    /// positive rate.
    fn rate(&self, token: &str) -> f64;
}

impl<E: mpamm_pricing::reference::Exchanges, R: mpamm_pricing::reference::Rates> View
    for mpamm_pricing::reference::Reference<'_, E, R>
{
    fn asset_usd(&self, asset: &str) -> f64 {
        mpamm_pricing::reference::Reference::asset_usd(self, asset)
    }
    fn market_closed(&self, asset: &str) -> bool {
        mpamm_pricing::reference::Reference::market_closed(self, asset)
    }
    fn rate(&self, token: &str) -> f64 {
        self.rates.rate(token)
    }
}

pub struct ReferenceNotes {
    registry: &'static Registry,
    /// Asset key → when its mid went dark.
    starved_since: HashMap<String, u64>,
    /// Market → the `reference.parity` line on the record.
    parity: HashMap<String, String>,
}

impl ReferenceNotes {
    pub fn new(registry: &'static Registry) -> Self {
        Self { registry, starved_since: HashMap::new(), parity: HashMap::new() }
    }

    pub fn check(&mut self, view: &impl View, notes: &NoteBuffer, now_ms: u64) {
        let ts = now_ms as f64;
        for a in self.registry.assets.values() {
            if view.market_closed(&a.key) || view.rate(&a.token) <= 0.0 {
                continue;
            }
            let cex = a.cex.id();
            let warning = format!(
                "{cex} feed has no {} mid — {} pairs are hidden (reference/markouts unavailable)",
                a.cex_symbol, a.symbol
            );
            if view.asset_usd(&a.key) <= 0.0 {
                self.starved_since.entry(a.key.clone()).or_insert(now_ms);
                raise(notes, ts, NoteLevel::Warn, "reference.starved", &warning);
                continue;
            }
            let Some(since) = self.starved_since.remove(&a.key) else { continue };
            notes.drop("reference.starved", &warning);
            let mins = ((now_ms.saturating_sub(since)) as f64 / 60_000.0).round().max(1.0);
            let back = format!(
                "{cex} feed recovered: {} mid is back — {} pairs visible again (hidden for ~{mins}m)",
                a.cex_symbol, a.symbol
            );
            raise(notes, ts, NoteLevel::Info, "reference.recovered", &back);
        }
        for pair in &self.registry.pairs {
            let wrappers = self.wrappers_of(pair);
            if wrappers.is_empty() {
                continue;
            }
            let cex = self.registry.cex_for_base(&pair.base).id();
            let prev = self.parity.get(&pair.symbol).cloned();
            let dark = wrappers.iter().find(|t| view.rate(t) <= 0.0);
            let Some(token) = dark else {
                if let Some(prev) = prev {
                    self.parity.remove(&pair.symbol);
                    notes.drop("reference.parity", &prev);
                    let back = format!(
                        "{} has its {cex} reference again — the wrapper conversion rate is available",
                        pair.symbol
                    );
                    raise(notes, ts, NoteLevel::Info, "reference.recovered", &back);
                }
                continue;
            };
            let symbol = self.registry.tokens.get(*token).map_or(token.as_str(), |t| t.symbol.as_str());
            let msg = format!(
                "{} has no reference — {symbol} has no fresh positive convertToAssets rate, so the {cex} underlying \
                 book cannot be converted into share units. No venue is quoted on it and its fills are not marked \
                 out (they are still counted)",
                pair.symbol
            );
            if prev.as_deref() == Some(msg.as_str()) {
                continue;
            }
            if let Some(prev) = prev {
                notes.drop("reference.parity", &prev);
            }
            raise(notes, ts, NoteLevel::Warn, "reference.parity", &msg);
            self.parity.insert(pair.symbol.clone(), msg);
        }
    }

    /// The share-wrapper tokens a pair trades (its base, and its quote when
    /// that is an asset), as today's `shareWrappersOf`.
    fn wrappers_of(&self, pair: &mpamm_registry::Pair) -> Vec<&String> {
        let r = self.registry;
        let mut legs = vec![&pair.base];
        if pair.is_asset_quoted() {
            legs.push(&pair.quote);
        }
        legs.into_iter()
            .filter_map(|k| r.asset_of(k).map(|a| &a.token))
            .filter(|t| r.tokens.get(*t).is_some_and(|x| x.underlying_x_stock.is_some()))
            .collect()
    }
}

/// A note, plus its line in the log (notes are not tracing warnings here:
/// those would come back as a second note under another code).
fn raise(notes: &NoteBuffer, ts: f64, level: NoteLevel, code: &str, msg: &str) {
    if !notes.has(code, msg) {
        tracing::info!(target: "notes", "{code}: {msg}");
    }
    notes.note(ts, level, code, None, msg);
}

#[cfg(test)]
mod tests {
    use std::collections::{HashMap, HashSet};

    use super::*;

    #[derive(Default)]
    struct Fake {
        usd: HashMap<String, f64>,
        closed: HashSet<String>,
        rates: HashMap<String, f64>,
    }

    impl View for Fake {
        fn asset_usd(&self, asset: &str) -> f64 {
            self.usd.get(asset).copied().unwrap_or(1.0)
        }
        fn market_closed(&self, asset: &str) -> bool {
            self.closed.contains(asset)
        }
        fn rate(&self, token: &str) -> f64 {
            self.rates.get(token).copied().unwrap_or(1.0)
        }
    }

    fn codes(notes: &NoteBuffer) -> Vec<(String, String)> {
        notes.list().into_iter().map(|n| (n.code, n.msg)).collect()
    }

    #[test]
    fn a_dark_mid_is_raised_once_then_cleared_with_its_duration() {
        let r = Registry::get();
        let btc = r.assets.values().find(|a| a.symbol == "BTC").expect("BTC is registered");
        let notes = NoteBuffer::new();
        let mut check = ReferenceNotes::new(r);
        let mut v = Fake::default();
        check.check(&v, &notes, 0);
        assert!(notes.list().is_empty(), "every mid present: nothing to say");

        v.usd.insert(btc.key.clone(), 0.0);
        check.check(&v, &notes, 1_000);
        check.check(&v, &notes, 2_000);
        let got = codes(&notes);
        assert_eq!(got.len(), 1, "{got:?}");
        assert_eq!(got[0].0, "reference.starved");
        assert_eq!(
            got[0].1,
            format!(
                "{} feed has no {} mid — BTC pairs are hidden (reference/markouts unavailable)",
                btc.cex.id(),
                btc.cex_symbol
            )
        );
        assert_eq!(notes.list()[0].level, NoteLevel::Warn);

        v.usd.remove(&btc.key);
        check.check(&v, &notes, 1_000 + 7 * 60_000);
        let got = codes(&notes);
        assert_eq!(got.len(), 1, "the warning is gone, the recovery stays: {got:?}");
        assert_eq!(got[0].0, "reference.recovered");
        assert!(got[0].1.ends_with("BTC pairs visible again (hidden for ~7m)"), "{}", got[0].1);
        assert_eq!(notes.list()[0].level, NoteLevel::Info);
    }

    #[test]
    fn a_closed_market_neither_starts_nor_ends_a_starvation() {
        let r = Registry::get();
        let x = r.assets.values().find(|a| a.cex == mpamm_registry::Cex::Kraken).expect("an xStock");
        let notes = NoteBuffer::new();
        let mut check = ReferenceNotes::new(r);
        let mut v = Fake::default();
        v.usd.insert(x.key.clone(), 0.0);
        v.closed.insert(x.key.clone());
        check.check(&v, &notes, 0);
        assert!(notes.list().is_empty(), "closed: no mid expected");

        v.closed.clear();
        check.check(&v, &notes, 1_000);
        assert_eq!(codes(&notes).len(), 1);
        // Closed again with the mid still missing: the warning stands.
        v.closed.insert(x.key.clone());
        check.check(&v, &notes, 2_000);
        assert_eq!(codes(&notes)[0].0, "reference.starved");
    }

    #[test]
    fn a_wrapper_without_a_rate_is_a_parity_note_not_a_starvation() {
        let r = Registry::get();
        let (pair, token) = r
            .pairs
            .iter()
            .find_map(|p| {
                let t = &r.asset_of(&p.base)?.token;
                r.tokens.get(t)?.underlying_x_stock.as_ref().map(|_| (p, t.clone()))
            })
            .expect("a wrapped-xStock pair");
        let notes = NoteBuffer::new();
        let mut check = ReferenceNotes::new(r);
        let mut v = Fake::default();
        v.rates.insert(token.clone(), 0.0);
        v.usd.insert(pair.base.clone(), 0.0);
        check.check(&v, &notes, 0);
        let got = codes(&notes);
        assert!(got.iter().all(|(c, _)| c == "reference.parity"), "{got:?}");
        let line = got.iter().find(|(_, m)| m.starts_with(&format!("{} has no reference — ", pair.symbol)));
        assert!(line.is_some_and(|(_, m)| m.contains("convertToAssets")), "{got:?}");

        let before = got.len();
        check.check(&v, &notes, 1_000);
        assert_eq!(codes(&notes).len(), before, "raised once");

        v.rates.clear();
        v.usd.clear();
        check.check(&v, &notes, 2_000);
        let got = codes(&notes);
        assert!(got.iter().all(|(c, _)| c == "reference.recovered"), "{got:?}");
        assert!(got.iter().any(|(_, m)| m.starts_with(&format!("{} has its ", pair.symbol))), "{got:?}");
    }
}
