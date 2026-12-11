//! Clober `lp_pnl_usd` on RECORDED vault reads (fixtures/clober-lp-pnl.json:
//! the UTC day 2026-12-09, open = block 129,146,515 at 12-09 00:00:00Z,
//! close = block 129,432,396 at 12-10 00:00:00Z).
//!
//! Hand check: both pools were idle that day. WETH/USDC: supply
//! 0.489864577725867262, A 13,814 USDC units, B 307,178,129,789,329 WETH wei
//! at both ends; MON/USDC: supply 1,343,001.669880021927398979, A 88.613516
//! USDC, B 1,133,416.898607115262669063 MON at both ends. PnL = $0, and no
//! price is needed for a holding that did not move.
//!
//! The idle day can't tell a wrong pool key or supply read from a quiet one,
//! so a second case adds to words 1 and 2 of the close's getLiquidity (the
//! sides' second and third words, both 0 on chain that day): supply did not
//! move, so the PnL is exactly what was added, at the close's prices.

mod lp_fixture;
mod rpc_stub;

use lp_fixture::{day, Close, CLOSE};
use mpamm_venues::clober::Clober;
use serde_json::Value;

const FX: &str = include_str!("fixtures/clober-lp-pnl.json");
const TOTAL_SUPPLY: &str = "0xbd85b039";
const GET_LIQUIDITY: &str = "0xfa6793d5";
const WETH_USDC: &str = "be1bdd34a1c3fdc238c581aa52ffd5f5ebb61e229ee65197f00679df7d51beea";
const MON_USDC: &str = "6cfff26d468c939f54a469dbb0c49ed2e9ffc00a050812c6dfdc02d20ceb2b3a";

/// The recorded answer of `selector` on `key` at `block`, as a JSON field.
fn answer<'a>(fx: &'a mut Value, selector: &str, key: &str, block: u64) -> &'a mut Value {
    fx["calls"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|c| {
            let data = c["data"].as_str().unwrap();
            data.starts_with(selector) && data.ends_with(key) && c["block"].as_u64() == Some(block)
        })
        .map(|c| &mut c["result"])
        .unwrap_or_else(|| panic!("no recorded {selector} for {key} at {block}"))
}

/// `result` with `add` added to its 32-byte `word`.
fn add_to_word(result: &mut Value, word: usize, add: u128) {
    let hex = result.as_str().unwrap().trim_start_matches("0x").to_string();
    let w = &hex[64 * word..64 * (word + 1)];
    assert!(w[..32].bytes().all(|b| b == b'0'), "word fits a u128");
    let v = u128::from_str_radix(&w[32..], 16).unwrap() + add;
    *result = Value::String(format!("0x{}{:064x}{}", &hex[..64 * word], v, &hex[64 * (word + 1)..]));
}

#[tokio::test]
async fn recorded_idle_day_is_zero() {
    assert_eq!(day(&Clober::default(), FX, &CLOSE).await.unwrap(), Some(0.0));
    assert_eq!(day(&Clober::default(), FX, &Close { unpriced: "WMON" }).await.unwrap(), Some(0.0));
}

#[test]
fn recorded_supplies_are_nonzero() {
    let mut fx: Value = serde_json::from_str(FX).unwrap();
    let open = fx["open"].as_u64().unwrap();
    for key in [WETH_USDC, MON_USDC] {
        let s = answer(&mut fx, TOTAL_SUPPLY, key, open).as_str().unwrap().trim_start_matches("0x").to_string();
        assert!(s.bytes().any(|b| b != b'0'), "{key}: supply at the open");
    }
}

#[tokio::test]
async fn each_sides_three_words_are_summed() {
    let mut fx: Value = serde_json::from_str(FX).unwrap();
    let close = fx["close"].as_u64().unwrap();
    // WETH/USDC: +1 USDC in a[1], +0.001 WETH in b[2].
    let weth = answer(&mut fx, GET_LIQUIDITY, WETH_USDC, close);
    add_to_word(weth, 1, 1_000_000);
    add_to_word(weth, 5, 1_000_000_000_000_000);
    // MON/USDC: +1 USDC in a[2], +1,000 MON in b[1].
    let mon = answer(&mut fx, GET_LIQUIDITY, MON_USDC, close);
    add_to_word(mon, 2, 1_000_000);
    add_to_word(mon, 4, 1_000_000_000_000_000_000_000);
    // 1 + 0.001 × $1,510.13 + 1 + 1,000 × $0.007424 = $10.93413
    let pnl = day(&Clober::default(), &fx.to_string(), &CLOSE).await.unwrap().unwrap();
    assert!((pnl - 10.934_13).abs() < 1e-6, "{pnl}");
}
