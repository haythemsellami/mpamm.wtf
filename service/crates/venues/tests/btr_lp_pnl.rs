//! BTR `lp_pnl_usd` on RECORDED pool reads (fixtures/btr-lp-pnl.json: raw
//! eth_call results from pool v2 for the UTC day 2026-12-07, open = block
//! 128,574,285 at 12-07 00:00:00Z, close = block 128,860,517 at 12-08
//! 00:00:00Z). The stub node answers only a recorded (to, calldata, block).
//!
//! Hand check, WETH leg (18 decimals, LP token 0x73fd…c649):
//!   supply(open)  9.960720078616325021 shares
//!   index         1.029899321036023486 -> 1.030233551443585815 (Δ 0.000334230407562329)
//!   PnL           9.960720078616325021 × 0.000334230407562329 = 0.003329175531490208 WETH
//!                 × $1,444.847 (WETH at 12-08 00:00Z) = $4.8101
//! Priced legs (USDC, AUSD, USDT0 at $1, WETH): 4.6117 + 1.5711 + 0.4352 +
//! 4.8101 = $11.4282. WMON, WBTC, cbBTC, XAUT0 did not move; the five
//! unregistered legs are left out (three of them moved).

mod rpc_stub;

use alloy_primitives::U256;
use mpamm_core::{DayCx, Pricer, Venue};
use mpamm_registry::Registry;
use mpamm_venues::btr::{day_lp_pnl_usd, Btr, LegDay};
use rpc_stub::{call_data, Stub};
use serde_json::{json, Value};

const FX: &str = include_str!("fixtures/btr-lp-pnl.json");
const WETH_USD: f64 = 1444.847;

fn fx() -> Value {
    serde_json::from_str(FX).unwrap()
}

/// Stables at $1 (the registry's), WETH at the close; anything else unpriced.
struct Close;

impl Pricer for Close {
    fn usd_per_token(&self, key: &str) -> f64 {
        match key {
            "WETH" => WETH_USD,
            k if Registry::get().tokens.get(k).is_some_and(|t| t.stable) => 1.0,
            _ => 0.0,
        }
    }
    fn usd_for_token(&self, key: &str, amount: f64) -> f64 {
        amount * self.usd_per_token(key)
    }
    fn pair_mid(&self, _: &str) -> f64 {
        0.0
    }
}

/// The recorded calls, with one `(to, selector)` answer replaced: a
/// share token whose decimals differ from its asset's must be scaled by its
/// own, so the test can tell the two reads apart.
async fn recording_with(override_result: Option<(&str, &str, Value)>) -> Stub {
    let mut calls: Vec<(String, String, u64, Value)> = fx()["calls"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| {
            let s = |k: &str| c[k].as_str().unwrap().to_lowercase();
            (s("to"), s("data"), c["block"].as_u64().unwrap(), c["result"].clone())
        })
        .collect();
    if let Some((to, sel, r)) = override_result {
        let to = to.to_lowercase();
        let c = calls
            .iter_mut()
            .find(|(t, d, ..)| t.as_str() == to.as_str() && d.as_str() == sel)
            .expect("recording to override");
        c.3 = r;
    }
    Stub::start(move |method, params| {
        let refuse = |why: String| Err(json!({ "code": -32000, "message": why }));
        if method != "eth_call" {
            return refuse(format!("unexpected {method}"));
        }
        let to = params[0]["to"].as_str().unwrap().to_lowercase();
        let data = format!("0x{}", call_data(params).iter().map(|b| format!("{b:02x}")).collect::<String>());
        let block = u64::from_str_radix(params[1].as_str().unwrap().trim_start_matches("0x"), 16).unwrap();
        match calls.iter().find(|(t, d, b, _)| (t, d, *b) == (&to, &data, block)) {
            Some((.., r)) => Ok(r.clone()),
            None => refuse(format!("no recording for {to} {data} at {block}")),
        }
    })
    .await
}

async fn recording() -> Stub {
    recording_with(None).await
}

#[tokio::test]
async fn recorded_day_matches_the_hand_check() {
    let stub = recording().await;
    let rpc = stub.rpc();
    let f = fx();
    let cx = DayCx {
        rpc: &rpc,
        registry: Registry::get(),
        pricer: &Close,
        open: f["open"].as_u64().unwrap(),
        close: f["close"].as_u64().unwrap(),
    };
    let pnl = Btr::default().lp_pnl_usd(&cx).await.unwrap().unwrap();
    assert!((pnl - 11.428_169_8).abs() < 1e-6, "{pnl}");
}

fn leg(key: Option<&str>, decimals: u8, supply: u128, open: u128, close: u128) -> LegDay {
    LegDay {
        token_key: key.map(Into::into),
        decimals,
        supply_open: U256::from(supply),
        index_open: U256::from(open),
        index_close: U256::from(close),
    }
}

const WAD: u128 = 1_000_000_000_000_000_000;

#[test]
fn pnl_is_supply_at_open_times_the_index_move() {
    let usd = |k: &str| if k == "WETH" { 2000.0 } else { 0.0 };
    // 10 shares, index +1%: 0.1 WETH = $200.
    let up = leg(Some("WETH"), 18, 10 * WAD, WAD, WAD + WAD / 100);
    assert!((day_lp_pnl_usd(std::slice::from_ref(&up), usd).unwrap().unwrap() - 200.0).abs() < 1e-9);
    // Deposits and withdrawals move no index: a flat day is zero.
    assert_eq!(day_lp_pnl_usd(&[leg(Some("WETH"), 18, 10 * WAD, WAD, WAD)], usd), Ok(Some(0.0)));
    // A terminal write-down (index -> 0) loses the whole open value.
    let wiped = leg(Some("WETH"), 18, 10 * WAD, WAD, 0);
    assert!((day_lp_pnl_usd(&[wiped], usd).unwrap().unwrap() + 20_000.0).abs() < 1e-6);
    // Listed during the day: no shares at the open, nothing earned.
    assert_eq!(day_lp_pnl_usd(&[leg(Some("WETH"), 18, 0, 0, WAD)], usd), Ok(Some(0.0)));
    // Off-registry legs are left out, never valued at $1.
    let off = leg(None, 6, 1_000_000_000, WAD, 2 * WAD);
    assert!((day_lp_pnl_usd(&[up.clone(), off.clone()], usd).unwrap().unwrap() - 200.0).abs() < 1e-9);
    assert_eq!(day_lp_pnl_usd(std::slice::from_ref(&off), usd), Ok(None), "no registered leg");
    // A registered leg that did not move needs no price.
    let still = leg(Some("SPYX"), 18, WAD, WAD, WAD);
    assert_eq!(day_lp_pnl_usd(&[off.clone(), still], usd), Ok(Some(0.0)));
}

#[test]
fn a_moved_leg_with_no_price_fails_the_day() {
    // WETH unpriced (feeds not warm after a start): retry, never a partial
    // stables-only sum.
    let warming = |k: &str| if k == "USDC" { 1.0 } else { 0.0 };
    let legs =
        [leg(Some("USDC"), 6, 1_000_000_000, WAD, WAD + WAD / 100), leg(Some("WETH"), 18, 10 * WAD, WAD, WAD + 1)];
    assert!(day_lp_pnl_usd(&legs, warming).is_err());
}

#[tokio::test]
async fn recorded_day_with_weth_unpriced_is_an_error() {
    struct StablesOnly;
    impl Pricer for StablesOnly {
        fn usd_per_token(&self, key: &str) -> f64 {
            if key == "WETH" {
                0.0
            } else {
                Close.usd_per_token(key)
            }
        }
        fn usd_for_token(&self, key: &str, amount: f64) -> f64 {
            amount * self.usd_per_token(key)
        }
        fn pair_mid(&self, _: &str) -> f64 {
            0.0
        }
    }
    let stub = recording().await;
    let rpc = stub.rpc();
    let f = fx();
    let cx = DayCx {
        rpc: &rpc,
        registry: Registry::get(),
        pricer: &StablesOnly,
        open: f["open"].as_u64().unwrap(),
        close: f["close"].as_u64().unwrap(),
    };
    assert!(Btr::default().lp_pnl_usd(&cx).await.is_err());
}

/// The scale is the share token's (`decimals()` on the LP token), not the leg
/// asset's: report the WETH LP as 20 decimals and its term shrinks 100x.
#[tokio::test]
async fn share_decimals_scale_the_pnl_not_the_assets() {
    // 18 -> 20: the same raw supply now divides by 1e20.
    let two_dp = json!(format!("0x{:064x}", 20u8));
    let stub = recording_with(Some(("0x73fda98a2c994be6b77a75005de06c517ea7c649", "0x313ce567", two_dp))).await;
    let rpc = stub.rpc();
    let f = fx();
    let cx = DayCx {
        rpc: &rpc,
        registry: Registry::get(),
        pricer: &Close,
        open: f["open"].as_u64().unwrap(),
        close: f["close"].as_u64().unwrap(),
    };
    let pnl = Btr::default().lp_pnl_usd(&cx).await.unwrap().unwrap();
    // The WETH term is 99% smaller than the recorded day's.
    let weth = (9960720078616325021u64 as f64 / 1e18) * (334230407562329.0 / 1e18) * WETH_USD;
    let expected = 11.428_169_8 - 0.99 * weth;
    assert!((pnl - expected).abs() < 1e-5, "{pnl} vs {expected}");
}
