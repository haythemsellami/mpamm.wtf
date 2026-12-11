//! Crystal `lp_pnl_usd` on RECORDED vault reads (fixtures/crystal-lp-pnl.json:
//! the UTC day 2026-12-09, open = block 129,146,515 at 12-09 00:00:00Z,
//! close = block 129,432,396 at 12-10 00:00:00Z).
//!
//! Hand check (previewWithdrawal(1e18) = what one share withdraws):
//!   supply(open)  0.111977590536289723 shares
//!   USDC/share    13,383.341567 -> 19,757.420367 (Δ +6,374.0788)
//!   WMON/share    3,817,205.862474176975489913 -> 2,927,276.379692890227862039
//!                 (Δ −889,929.482781286747627874)
//!   PnL           0.111977590536289723 × (6,374.0788 × $1
//!                 − 889,929.482781 × $0.007424) = −$26.0636

mod lp_fixture;
mod rpc_stub;

use lp_fixture::{day, day_without, Close, CLOSE};
use mpamm_venues::crystal::Crystal;

const FX: &str = include_str!("fixtures/crystal-lp-pnl.json");

#[tokio::test]
async fn recorded_day_matches_the_hand_check() {
    let pnl = day(&Crystal::default(), FX, &CLOSE).await.unwrap().unwrap();
    assert!((pnl + 26.063_644).abs() < 1e-5, "{pnl}");
}

#[tokio::test]
async fn recorded_day_with_wmon_unpriced_is_an_error() {
    assert!(day(&Crystal::default(), FX, &Close { unpriced: "WMON" }).await.is_err());
}

#[tokio::test]
async fn a_vault_created_during_the_day_is_zero() {
    let vault = "0x020f863a6212a9ed5caa73a087e62acd371b7334";
    assert_eq!(day_without(&Crystal::default(), FX, &CLOSE, &[vault]).await.unwrap(), Some(0.0));
}
