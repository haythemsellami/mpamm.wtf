//! The share-vault LP PnL (`mpamm_venues::lp`) every third-party venue's
//! `lp_pnl_usd` sums: supply(open) × Δ(held per share) at the close's price.

use alloy_primitives::U256;
use mpamm_venues::lp::{vaults_pnl_usd, Held, VaultDay};

const WAD: u128 = 1_000_000_000_000_000_000;

fn held(key: Option<&str>, decimals: u8, open: u128, close: u128) -> Held {
    Held { token_key: key.map(Into::into), decimals, open: U256::from(open), close: U256::from(close) }
}

fn vault(supply_open: u128, per_open: u128, per_close: u128, held: Vec<Held>) -> VaultDay {
    VaultDay {
        supply_open: U256::from(supply_open),
        per_open: U256::from(per_open),
        per_close: U256::from(per_close),
        held,
    }
}

fn usd(k: &str) -> f64 {
    match k {
        "USDC" => 1.0,
        "WETH" => 2000.0,
        _ => 0.0,
    }
}

#[test]
fn pnl_is_supply_at_open_times_the_per_share_move() {
    // 10 shares holding 1 WETH + 1,000 USDC; at the close 1.01 WETH + 990 USDC
    // per 10 shares: +0.01 WETH ($20) − 10 USDC = +$10.
    let v = vault(
        10 * WAD,
        10 * WAD,
        10 * WAD,
        vec![held(Some("WETH"), 18, WAD, WAD + WAD / 100), held(Some("USDC"), 6, 1_000_000_000, 990_000_000)],
    );
    assert!((vaults_pnl_usd(&[v], usd).unwrap().unwrap() - 10.0).abs() < 1e-9);
}

#[test]
fn a_deposit_at_the_share_value_is_no_pnl() {
    // Supply and holdings both double: the per-share holding did not move.
    let v = vault(10 * WAD, 10 * WAD, 20 * WAD, vec![held(Some("WETH"), 18, WAD, 2 * WAD)]);
    assert_eq!(vaults_pnl_usd(&[v], usd), Ok(Some(0.0)));
}

#[test]
fn empty_ends_and_unregistered_tokens_earn_nothing() {
    // No shares at the open: nothing earned.
    let opened = vault(0, 0, WAD, vec![held(Some("WETH"), 18, 0, WAD)]);
    assert_eq!(vaults_pnl_usd(&[opened], usd), Ok(Some(0.0)));
    // Every share burned by the close: 0 (what they earned needs the logs).
    let emptied = vault(WAD, WAD, 0, vec![held(Some("WETH"), 18, WAD, 0)]);
    assert_eq!(vaults_pnl_usd(&[emptied], usd), Ok(Some(0.0)));
    // Unregistered tokens are left out, never valued at a default.
    let off = vault(WAD, WAD, WAD, vec![held(None, 18, WAD, 2 * WAD)]);
    assert_eq!(vaults_pnl_usd(std::slice::from_ref(&off), usd), Ok(None), "no registered token");
}

#[test]
fn a_moved_token_with_no_price_fails_the_day() {
    let v = vault(WAD, WAD, WAD, vec![held(Some("WMON"), 18, WAD, 2 * WAD)]);
    assert!(vaults_pnl_usd(&[v], usd).is_err());
    // One that did not move needs no price.
    let still = vault(WAD, WAD, WAD, vec![held(Some("WMON"), 18, WAD, WAD)]);
    assert_eq!(vaults_pnl_usd(&[still], usd), Ok(Some(0.0)));
}
