//! Hanji `lp_pnl_usd` on RECORDED vault reads (fixtures/hanji-lp-pnl.json:
//! the UTC day 2026-12-09, open = block 129,146,515 at 12-09 00:00:00Z,
//! close = block 129,432,396 at 12-10 00:00:00Z): the 17 book proxies name
//! 12 vaults (crypto, XAUt, one per xStock book); the xStock implementation
//! has no vaultTotalDeposits (recorded reverts, read as 0).
//!
//! Hand check, crypto vault 0x06EC…5B9A (HJLP supply 93,840.141293987736786492
//! at both ends), per-share change × supply(open), at the close's price:
//!   WMON   −128,767.622533 × $0.007424   = −$955.9708
//!   USDC   −2,296.810067   × $1          = −$2,296.8101
//!   WETH   −0.654336       × $1,510.13   = −$988.1327
//!   cbBTC  +0.078796       × $50,431.94  = +$3,973.8538
//!   vault  −$267.0598
//! All 12 vaults: −$675.8530 (XAUt −42.3501, wTSLAx −141.8176, wNVDAx
//! −335.0949, wSPYx −7.0759, wQQQx −32.1862, wEWYx −130.0179, wANTx −0.5693,
//! wSPCXx −87.2170, wMUx +764.6210, wSKHYx −45.0785, wSMHx −352.0068).

mod lp_fixture;
mod rpc_stub;

use lp_fixture::{day, Close, CLOSE};
use mpamm_venues::hanji::Hanji;

const FX: &str = include_str!("fixtures/hanji-lp-pnl.json");

#[tokio::test]
async fn recorded_day_matches_the_hand_check() {
    let pnl = day(&Hanji::default(), FX, &CLOSE).await.unwrap().unwrap();
    assert!((pnl + 675.852_972).abs() < 1e-4, "{pnl}");
}

#[tokio::test]
async fn recorded_day_with_cbbtc_unpriced_is_an_error() {
    assert!(day(&Hanji::default(), FX, &Close { unpriced: "CBBTC" }).await.is_err());
}
