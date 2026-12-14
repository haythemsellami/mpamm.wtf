//! LFJ POE `lp_pnl_usd` on RECORDED pool reads (fixtures/poe-lp-pnl.json:
//! the WMON/USDC pool and its 855 Swap logs on the UTC day 2026-12-09, open =
//! block 129,146,515 at 12-09 00:00:00Z, close = block 129,432,396 at 12-10
//! 00:00:00Z).
//!
//! Hand check (shares have 12 decimals):
//!   supply        72,488.350146316111 -> 78,521.980911926670 shares
//!   getBalances   1,979,018.022861072581288237 WMON + 13,948.265583 USDC
//!              -> 3,007,116.683930786812127252 WMON + 8,598.725563 USDC
//!   per share Δ   +10.9953081613704 WMON, −0.0829135477911 USDC
//!   holdings      72,488.350146316111 × (10.99530816 × $0.007424
//!                 − 0.08291355 × $1) = −$93.102587
//!   fees          Σ Swap feeIn + feeOut = 0 WMON + 166.586731 USDC = +$166.5867
//!                 (every fee of the day was charged in USDC)
//!   PnL           +$73.4841

mod lp_fixture;
mod rpc_stub;

use lp_fixture::{day, day_without, Close, CLOSE};
use mpamm_registry::parse_address;
use mpamm_venues::poe::{Poe, Pool};

const FX: &str = include_str!("fixtures/poe-lp-pnl.json");

fn poe() -> Poe {
    Poe::with_pools(
        vec![Pool {
            pool: parse_address("0x02A8A16613a421EabaD6861fF6d8159f6D5EDB8f").unwrap(),
            market: "MON/USDC".into(),
            base_is_x: true,
            base_token: "WMON".into(),
            base_dec: 18,
            stable_sym: "USDC".into(),
            stable_dec: 6,
        }],
        None,
    )
}

#[tokio::test]
async fn recorded_day_matches_the_hand_check() {
    let pnl = day(&poe(), FX, &CLOSE).await.unwrap().unwrap();
    assert!((pnl - 73.484_144).abs() < 1e-5, "{pnl}");
}

#[tokio::test]
async fn recorded_day_with_wmon_unpriced_is_an_error() {
    assert!(day(&poe(), FX, &Close { unpriced: "WMON" }).await.is_err());
}

#[tokio::test]
async fn undiscovered_pools_are_not_ready() {
    assert!(day(&Poe::default(), FX, &CLOSE).await.is_err());
}

#[tokio::test]
async fn a_pool_created_during_the_day_has_no_pnl() {
    // Created after the open: no code there, so it is left out, not failed.
    let pool = "0x02a8a16613a421eabad6861ff6d8159f6d5edb8f";
    assert_eq!(day_without(&poe(), FX, &CLOSE, &[pool]).await.unwrap(), None);
}
