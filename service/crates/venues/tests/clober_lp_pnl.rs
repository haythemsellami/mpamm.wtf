//! Clober `lp_pnl_usd` on RECORDED vault reads (fixtures/clober-lp-pnl.json:
//! the UTC day 2026-12-09, open = block 129,146,515 at 12-09 00:00:00Z,
//! close = block 129,432,396 at 12-10 00:00:00Z).
//!
//! Hand check: both pools were idle that day. WETH/USDC: supply
//! 0.489864577725867262, A 13,814 USDC units, B 307,178,129,789,329 WETH wei
//! at both ends; MON/USDC: supply 1,343,001.669880021927398979, A 88.613516
//! USDC, B 1,133,416.898607115262669063 MON at both ends. PnL = $0, and no
//! price is needed for a holding that did not move.

mod lp_fixture;
mod rpc_stub;

use lp_fixture::{day, Close, CLOSE};
use mpamm_venues::clober::Clober;

const FX: &str = include_str!("fixtures/clober-lp-pnl.json");

#[tokio::test]
async fn recorded_idle_day_is_zero() {
    assert_eq!(day(&Clober::default(), FX, &CLOSE).await.unwrap(), Some(0.0));
    assert_eq!(day(&Clober::default(), FX, &Close { unpriced: "WMON" }).await.unwrap(), Some(0.0));
}
