//! BTR on recorded Monad mainnet logs (fixtures/btr-swapped.json): the
//! retired pool's three swaps and pool v2's creation `Upgraded`. Hand check
//! from the raw `amounts` word (in = low 128 bits, out = high 128), each half
//! equal to the ERC-20 transfer into or out of the pool in the same tx:
//!   buy    168.286102 USDC in, 4923.169136709459298021 WMON out
//!   sell   4786.444594106445540380 WMON in, 164.518345 USDC out
//!   cross  0.00479999 WBTC in, 0.00479561 cbBTC out

use std::collections::HashSet;

use alloy_primitives::{Address, U256};
use alloy_sol_types::SolEvent;
use mpamm_core::{
    block::hex_bytes, DecodeCx, FinalBlock, FinalLog, GasRevision, NoPrices, Origin, Pricer, RevisionSource, Venue,
    VenueState,
};
use mpamm_registry::{parse_address, Registry};
use mpamm_ring::TopicFilter;
use mpamm_types::{Fill, FillCategory, Side};
use mpamm_venues::{
    btr::{self, btr_markets, quotable_markets, Btr, Listing},
    util::{from_units, to_addr},
};
use serde_json::Value;

const FX: &str = include_str!("fixtures/btr-swapped.json");
const BTC_USD: f64 = 110_000.0;

fn fx() -> Value {
    serde_json::from_str(FX).unwrap()
}

fn num(v: &Value) -> u64 {
    match v {
        Value::String(s) => match s.strip_prefix("0x") {
            Some(h) => u64::from_str_radix(h, 16).unwrap(),
            None => s.parse().unwrap(),
        },
        v => v.as_u64().unwrap(),
    }
}

fn b32(v: &Value) -> [u8; 32] {
    hex_bytes(v.as_str().unwrap()).unwrap().try_into().unwrap()
}

/// A recorded log and its block (number, timestamp).
fn log_of(v: &Value) -> (u64, u64, FinalLog) {
    (
        num(&v["blockNumber"]),
        num(&v["blockTimestamp"]),
        FinalLog {
            log_index: num(&v["logIndex"]) as u32,
            txn_index: 0,
            tx_hash: b32(&v["transactionHash"]),
            address: parse_address(v["address"].as_str().unwrap()).unwrap(),
            topics: v["topics"].as_array().unwrap().iter().map(b32).collect(),
            data: hex_bytes(v["data"].as_str().unwrap()).unwrap(),
        },
    )
}

fn block(number: u64, timestamp: u64, logs: Vec<FinalLog>) -> FinalBlock {
    FinalBlock {
        number,
        hash: [0; 32],
        parent_hash: [0; 32],
        timestamp,
        proposal_ns: None,
        base_fee: 0,
        txns: Vec::new(),
        logs,
        origin: Origin::Rpc("fixture".into()),
    }
}

/// Stables at $1, both BTC wrappers at one fixed price, nothing else priced.
struct TestPrices;

impl Pricer for TestPrices {
    fn usd_per_token(&self, _: &str) -> f64 {
        0.0
    }
    fn usd_for_token(&self, key: &str, amount: f64) -> f64 {
        if Registry::get().tokens[key].stable {
            amount
        } else if key == "WBTC" || key == "CBBTC" {
            amount * BTC_USD
        } else {
            0.0
        }
    }
    fn pair_mid(&self, _: &str) -> f64 {
        0.0
    }
}

fn decode_with(v: &Btr, pricer: &dyn Pricer, b: &FinalBlock) -> Result<Vec<Fill>, mpamm_core::VenueError> {
    let state = VenueState::default();
    v.decode(&DecodeCx { registry: Registry::get(), pricer, state: &state }, b)
}

/// One recorded swap (0 buy, 1 sell, 2 cross) in its own block, edited by `f`.
fn decode_swap(i: usize, f: impl FnOnce(&mut FinalLog)) -> Result<Vec<Fill>, mpamm_core::VenueError> {
    let (n, ts, mut l) = log_of(&fx()["logs"][i]);
    f(&mut l);
    decode_with(&Btr::default(), &TestPrices, &block(n, ts, vec![l]))
}

fn one(i: usize) -> Fill {
    let mut out = decode_swap(i, |_| {}).unwrap();
    assert_eq!(out.len(), 1);
    out.remove(0)
}

fn close(a: f64, b: f64, digits: i32) -> bool {
    (a - b).abs() < 10f64.powi(-digits) / 2.0
}

#[test]
fn one_static_source_carries_both_pools_fills_upgrades_and_v14_legs() {
    let w = Btr::default().watch().unwrap();
    let fx = fx();
    let want = TopicFilter::Topics(HashSet::from([
        b32(&fx["logs"][0]["topics"][0]),
        b32(&fx["upgraded"]["topics"][0]),
        btr::abi::Swap14::SIGNATURE_HASH.0,
        btr::abi::LegsRetiered::SIGNATURE_HASH.0,
        btr::abi::StorageMigrated::SIGNATURE_HASH.0,
    ]));
    assert_eq!(w.logs.len(), 2);
    assert_eq!(w.logs[&to_addr(btr::POOL)], want);
    assert_eq!(w.logs[&to_addr(btr::RETIRED_POOL)], want);
}

/// Only the pools are BTR's entry: its Router and every coop-arb executor,
/// the retired ones included (#191), are the shared tables' (ROUTER "BTR",
/// MEV "BTR Coop"), as today.
#[test]
fn pools_are_the_only_entry_and_the_router_and_coop_executors_are_the_shared_tables() {
    let entries = Btr::default().entry_points();
    assert!(entries.iter().all(|e| e.router.is_none()));
    assert_eq!(entries.iter().map(|e| e.address).collect::<Vec<_>>(), [to_addr(btr::POOL), to_addr(btr::RETIRED_POOL)]);
    let t = mpamm_registry::attribution::attribution();
    let router = parse_address("0xbbbbbbb17647a22d61e49d62a95445b1284b1296").unwrap();
    assert_eq!(t.routers[&router], "BTR");
    for coop in [
        "0xbbbbbbb0d5cfe5bc7939ae0fce2cf21b95e806a7",
        "0xbbbbbbb0f219f537a64d41a907192ba41b5225be",
        "0xbbbbbbb1e1dabc155c79f4688cdb462a462f4040",
        "0xbbbbbbb0f8c5d06406a6ff39abe1d514e25ade2e",
        "0xbbbbbbb2a9c5b6da52f2cc79f6a306ebcb37e5cf",
        "0xbbbbbbb1b6e6e1b035e0f9815c67e2968df8e827",
        "0xbbbbbbbb4a77ced2902712a5d153da7bcd5942c6",
    ] {
        assert_eq!(t.mev[&parse_address(coop).unwrap()], "BTR Coop", "{coop}");
    }
}

#[test]
fn every_known_implementation_and_the_proxys_mark_pushes_are_gas_sources() {
    let g = Btr::default().gas_sources().unwrap().unwrap();
    // Pool v2's, as its recorded creation Upgraded names it, and the retired pool's.
    let v2: [u8; 20] = b32(&fx()["upgraded"]["topics"][1])[12..].try_into().unwrap();
    assert!(g.destinations.contains(&v2));
    assert!(g.destinations.contains(&parse_address("0x154be75fff18c9dfdd15d7f902b64a7b93b2a638").unwrap()));
    // Pool v2's later implementations, v14's included (block 128,886,293).
    for i in [
        "0x997d371684ccd06a28b3ba51baa0e8fec8f37063",
        "0x65c69e0c369c8e6b2ef90859439ed7c63e1fb9ed",
        "0xbbbbbbb74e99c379703254e524d6468efa0996cb",
    ] {
        assert!(g.destinations.contains(&parse_address(i).unwrap()), "{i}");
    }
    // Since v14 the keeper pushes to pool v2's proxy, which takes swaps too:
    // only `publishMarks` (0x013b6436) counts there, as today (e182fd3).
    let proxy = parse_address("0xbbbbbbbd7060b1ced79c381ead40d73fcb9ae0c6").unwrap();
    let push: [u8; 4] = hex_bytes("0x013b6436").unwrap().try_into().unwrap();
    assert_eq!(g.calls, [(proxy, push)]);
    assert!(!g.destinations.contains(&proxy), "the proxy's swaps and admin calls never count");
    assert!(g.relays.is_empty() && g.logs.is_empty());
    // Their calldata is copied for gas, from the ring and from archive blocks.
    let w = Btr::default().watch().unwrap();
    assert!(g.destinations.iter().chain(g.calls.iter().map(|(a, _)| a)).all(|a| w.txn_input.contains(a)));
}

#[test]
fn usdc_to_wmon_is_a_buy_of_mon_usdc() {
    let f = one(0);
    assert_eq!(f.id, "btr-0xd2beaa33c6b80fc3a1b0aae5ffdb0bfdcdd878024889828aa213f10003753922-182");
    assert_eq!(f.venue_id, "btr");
    assert_eq!(f.market, "MON/USDC");
    assert_eq!(f.side, Side::Buy);
    assert_eq!(f.category, FillCategory::Unknown);
    assert_eq!(f.usd, 168.286102);
    assert!(close(f.base_amount, 4923.169136709459, 9));
    assert_eq!(f.base_amount, from_units(alloy_primitives::U256::from(4_923_169_136_709_459_298_021u128), 18));
    assert!(close(f.exec_px, 168.286102 / 4923.169136709459, 12));
    assert_eq!(f.exec_px, f.usd / f.base_amount);
    assert_eq!(f.block_number, 109_923_373);
    assert_eq!(f.ts, 1_790_952_940_000.0);
    assert_eq!(f.pool, "btr 0xbbbbbbb0");
    // The recipient as viem hands it: checksummed.
    assert_eq!(f.to, "0xbbbb…06A7");
    assert_eq!(f.tx_hash, "0xd2beaa33c6b80fc3a1b0aae5ffdb0bfdcdd878024889828aa213f10003753922");
    assert!(!f.px_approx && f.router.is_none());
}

#[test]
fn wmon_to_usdc_is_a_sell_of_mon_usdc() {
    let f = one(1);
    assert_eq!(f.id, "btr-0x58a335d8bdd1cd76c35a5263307a9fd0cbb34190c183505e7053263dc96d34a5-12");
    assert_eq!(f.market, "MON/USDC");
    assert_eq!(f.side, Side::Sell);
    assert_eq!(f.usd, 164.518345);
    assert!(close(f.base_amount, 4786.444594106445, 9));
    assert!(close(f.exec_px, 164.518345 / 4786.444594106445, 12));
    assert_eq!(f.block_number, 109_894_477);
}

#[test]
fn a_spoke_to_spoke_swap_is_one_trade_on_the_registered_cross() {
    let f = one(2);
    assert_eq!(f.market, "WBTC/cbBTC");
    assert_eq!(f.side, Side::Sell);
    assert!(close(f.base_amount, 0.00479999, 12));
    assert!(close(f.exec_px, 0.00479561 / 0.00479999, 12));
    // Valued off its quote leg.
    assert!(close(f.usd, 0.00479561 * BTC_USD, 9));
}

#[test]
fn decodes_the_same_event_from_pool_v2() {
    let f = decode_swap(0, |l| l.address = to_addr(btr::POOL)).unwrap();
    assert_eq!(f[0].market, "MON/USDC");
    assert_eq!(f[0].usd, 168.286102);
    assert_eq!(f[0].pool, "btr 0xbbbbbbbd");
}

#[test]
fn drops_another_address_a_same_token_pair_and_malformed_amounts() {
    assert!(decode_swap(0, |l| l.address = [0x11; 20]).unwrap().is_empty());
    let usdt0 = Registry::get().tokens["USDT0"].address_bytes();
    let same = decode_swap(0, |l| {
        l.topics[3] = [[0u8; 12].as_slice(), usdt0.as_slice()].concat().try_into().unwrap();
        l.data[12..32].copy_from_slice(&usdt0);
    });
    assert!(same.unwrap().is_empty());
    // amounts = 5: nothing out.
    let five = decode_swap(0, |l| {
        l.data[32..64].fill(0);
        l.data[63] = 5;
    });
    assert!(five.unwrap().is_empty());
}

#[test]
fn holds_only_when_no_leg_can_be_priced() {
    let (n, ts, l) = log_of(&fx()["logs"][0]);
    let err = decode_with(&Btr::default(), &NoPrices, &block(n, ts, vec![l])).unwrap_err();
    assert!(err.to_string().contains("no USD price"), "{err}");
}

#[test]
fn passes_over_the_recorded_upgraded_a_known_implementation() {
    let fx = fx();
    let (_, _, upgrade) = log_of(&fx["upgraded"]);
    let swaps: Vec<FinalLog> = (0..3).map(|i| log_of(&fx["logs"][i]).2).collect();
    let out = decode_with(&Btr::default(), &TestPrices, &block(1, 1, [vec![upgrade], swaps].concat())).unwrap();
    assert_eq!(out.iter().map(|f| f.side).collect::<Vec<_>>(), [Side::Buy, Side::Sell, Side::Sell]);
}

#[test]
fn an_unknown_implementation_keeps_the_trades_around_it() {
    let fx = fx();
    let (_, _, mut foreign) = log_of(&fx["upgraded"]);
    foreign.topics[1] = [[0u8; 12].as_slice(), [0x12u8; 20].as_slice()].concat().try_into().unwrap();
    let (s0, s1) = (log_of(&fx["logs"][0]).2, log_of(&fx["logs"][1]).2);
    let out = decode_with(&Btr::default(), &TestPrices, &block(1, 1, vec![s0, foreign, s1])).unwrap();
    assert_eq!(out.iter().map(|f| f.side).collect::<Vec<_>>(), [Side::Buy, Side::Sell]);
}

/// Discovery's reads for every token it probes on a v12 pool: `listed`
/// answer with their registry decimals and the swap-enabled flag unless
/// overridden; every other token reads back zeroed (what the pool returns
/// for an asset it does not list).
fn discovered(listed: &[(&str, Option<u8>, Option<u16>)]) -> Result<Vec<String>, mpamm_core::VenueError> {
    discovered_at(12, listed, None)
}

/// As `discovered`, on a pool of `version`, where an unlisted token's
/// `getRiskFlags` reads `unlisted_flags` (`None`: it reverts, as on v14).
fn discovered_at(
    version: u64,
    listed: &[(&str, Option<u8>, Option<u16>)],
    unlisted_flags: Option<u16>,
) -> Result<Vec<String>, mpamm_core::VenueError> {
    let r = Registry::get();
    let native = parse_address(&r.native_mon);
    let enabled = if version == 14 || version == 15 { 2 } else { 16 };
    let listing: Vec<Listing<'_>> = r
        .tokens
        .iter()
        .filter(|(_, t)| Some(t.address_bytes()) != native)
        .map(|(k, t)| match listed.iter().find(|(key, _, _)| key == k) {
            Some((_, d, f)) => {
                Listing { token_key: k, decimals: Some(d.unwrap_or(t.decimals)), flags: Some(f.unwrap_or(enabled)) }
            }
            None => Listing { token_key: k, decimals: Some(0), flags: unlisted_flags },
        })
        .collect();
    let b = Btr::with_quotable(quotable_markets(r, version, &listing)?);
    Ok(b.markets())
}

#[test]
fn discovery_skips_assets_the_pool_does_not_list() {
    let m = discovered(&[("USDC", None, None), ("WMON", None, None), ("WETH", None, None)]).unwrap();
    assert_eq!(m, ["ETH/USDC", "MON/ETH", "MON/USDC"]);
}

#[test]
fn discovery_picks_up_a_registered_token_listed_later() {
    let m = discovered(&[("USDC", None, None), ("WMON", None, None), ("USD1", None, None)]).unwrap();
    assert!(m.contains(&"MON/USD1".to_string()));
}

#[test]
fn discovery_leaves_a_listed_asset_without_the_swap_bit_unquoted() {
    let m = discovered(&[("USDC", None, None), ("WMON", None, None), ("WETH", None, Some(32))]).unwrap();
    assert_eq!(m, ["MON/USDC"]);
}

#[test]
fn discovery_fails_loud_on_a_listed_asset_with_other_decimals() {
    let err = discovered(&[("USDC", None, None), ("WMON", Some(8), None)]).unwrap_err();
    assert!(err.to_string().contains("WMON decimals mismatch"), "{err}");
    // And on a failed read.
    let r = Registry::get();
    let failed = [Listing { token_key: "USDC", decimals: None, flags: Some(16) }];
    assert!(quotable_markets(r, 12, &failed).unwrap_err().to_string().contains("getAsset(USDC) read failed"));
    let failed = [Listing { token_key: "USDC", decimals: Some(6), flags: None }];
    assert!(quotable_markets(r, 12, &failed).unwrap_err().to_string().contains("getRiskFlags(USDC) read failed"));
}

// On 2026-12-19 pool v14 closed swaps on all but one leg: no registered
// market is open, which is a finding, not a failure (a failed discovery
// holds the service's boot).
#[test]
fn discovery_finds_no_market_when_the_pool_closes_them_all() {
    let closed = [("USDC", None, None), ("WMON", None, Some(0)), ("WETH", None, Some(3))];
    assert!(discovered_at(14, &closed, None).unwrap().is_empty());
    assert!(discovered(&[]).unwrap().is_empty());
}

// Pool v14 (2026-12-08 02:09:50Z, block 128,886,293) renumbered the risk
// flags: HALT bit 0, SWAP_ENABLED bit 1 (was bit 4). Production's #180.
#[test]
fn discovery_reads_the_v14_flag_layout() {
    let m = discovered_at(14, &[("USDC", None, None), ("WMON", None, None), ("WETH", None, None)], None).unwrap();
    assert_eq!(m, ["ETH/USDC", "MON/ETH", "MON/USDC"]);
    // The old bit means nothing on v14, and a halted leg is not depth (its
    // quote view still answers, its swap reverts).
    let m = discovered_at(14, &[("USDC", None, None), ("WETH", None, None), ("WMON", None, Some(16))], None).unwrap();
    assert_eq!(m, ["ETH/USDC"]);
    let m = discovered_at(14, &[("USDC", None, None), ("WETH", None, None), ("WMON", None, Some(3))], None).unwrap();
    assert_eq!(m, ["ETH/USDC"]);
    // And the v14 bits mean nothing on v12.
    let m = discovered_at(12, &[("USDC", None, None), ("WETH", None, None), ("WMON", None, Some(2))], None).unwrap();
    assert_eq!(m, ["ETH/USDC"]);
}

// On v14 an unlisted asset's getRiskFlags reverts (USD1 on 2026-12-08): it is
// skipped on its zeroed getAsset, before its flags are read.
#[test]
fn discovery_skips_an_unlisted_asset_whose_flags_read_reverts() {
    let m = discovered_at(14, &[("USDC", None, None), ("WMON", None, None)], None).unwrap();
    assert_eq!(m, ["MON/USDC"]);
}

// Pool v15 (block 135,428,600, 2026-12-30 22:53:46Z) keeps v14's risk-flag
// bits and adds no swap gate of its own: KNOWN_FLAGS_MASK 0x3fbf (16319),
// bit 6 reserved/refused, bit 13 FLAT_LO derived.
#[test]
fn discovery_reads_the_v15_flag_layout() {
    let m = discovered_at(15, &[("USDC", None, None), ("WMON", None, None), ("WETH", None, None)], None).unwrap();
    assert_eq!(m, ["ETH/USDC", "MON/ETH", "MON/USDC"]);
    let m =
        discovered_at(15, &[("USDC", None, None), ("WETH", None, None), ("WMON", None, Some(2 | 8192 | 256))], None)
            .unwrap();
    assert_eq!(m, ["ETH/USDC", "MON/ETH", "MON/USDC"]);
    let m = discovered_at(15, &[("USDC", None, None), ("WETH", None, None), ("WMON", None, Some(3))], None).unwrap();
    assert_eq!(m, ["ETH/USDC"]);
    assert!(btr::swap_open(15, 2).unwrap() && btr::swap_open(15, 2 | 8192).unwrap());
    assert!(!btr::swap_open(15, 1).unwrap() && !btr::swap_open(15, 3).unwrap() && !btr::swap_open(15, 16).unwrap());
}

#[test]
fn discovery_fails_loud_on_an_unknown_storage_version() {
    for v in [4, 13, 16] {
        let err = discovered_at(v, &[("USDC", None, None), ("WMON", None, None)], Some(0)).unwrap_err();
        assert!(err.to_string().contains(&format!("storageVersion {v} has no known risk-flag layout")), "{err}");
    }
    assert!(btr::swap_open(5, 16).unwrap() && btr::swap_open(12, 16).unwrap() && btr::swap_open(14, 2).unwrap());
}

#[test]
fn the_market_table_maps_every_registered_erc20_pair() {
    let r = Registry::get();
    let markets = btr_markets(r);
    let symbols: Vec<&str> = markets.values().map(|m| m.market.as_str()).collect();
    assert!(symbols.contains(&"MON/USDC"));
    assert!(symbols.contains(&"WBTC/cbBTC"));
    // Not a pool asset today: its swaps decode the day it becomes one.
    assert!(symbols.contains(&"SPYx/USDC"));
    let native = parse_address(&r.native_mon).unwrap();
    assert!(markets.values().all(|m| m.base != native && m.quote != native));
    // The canonical pair wins: WMON/USDC is MON/USDC, never another symbol.
    let wmon = r.tokens["WMON"].address_bytes();
    let usdc = r.tokens["USDC"].address_bytes();
    assert!(markets.values().any(|m| m.market == "MON/USDC" && m.base == wmon && m.quote == usdc));
    assert_eq!(markets.values().filter(|m| m.base == wmon && m.quote == usdc).count(), 1);
}

#[test]
fn meta_and_history_match_today() {
    let b = Btr::default();
    let m = &b.meta()[0];
    assert_eq!((m.id.as_str(), m.name.as_str(), m.since_utc.as_deref()), ("btr", "BTR", Some("2026-10-01")));
    assert_eq!((m.color.light.as_str(), m.color.dark.as_str()), ("#1E3A8A", "#E0E7FF"));
    assert_eq!(b.history_from_utc(), Some("2026-10-01"));
    let rev = b.history_revisions();
    assert_eq!(rev.len(), 4);
    assert_eq!((rev[0].id, rev[0].from), ("fill-time-usd", Some("2026-10-13")));
    assert_eq!(rev[0].source, RevisionSource::Replay);
    // Every v14 fill was dropped before Swap14 decoded: replayed from 12-08.
    assert_eq!((rev[1].id, rev[1].from, rev[1].source), ("swap14-fills", Some("2026-12-08"), RevisionSource::Replay));
    // A 'markets' revision adds only the cross fills: a replay would re-price
    // the crypto-quoted days and drop their closed-day markout curves.
    assert_eq!(
        (rev[2].id, rev[2].from, rev[2].source),
        ("stable-crosses", Some("2026-10-01"), RevisionSource::Markets(&["USDC/USDT0", "USDC/AUSD", "USDT0/AUSD"]))
    );
    // Pool v15 skipped every Swap14 under layout tag 15: replayed from 12-30.
    assert_eq!((rev[3].id, rev[3].from, rev[3].source), ("v15-fills", Some("2026-12-30"), RevisionSource::Replay));
    // The keeper's pushes went to 0x997d from block 125,364,882 (2026-11-25)
    // and to the proxy from v14; builds before both rules booked none.
    assert_eq!(
        b.gas_revisions(),
        [
            GasRevision { id: "mark-pushes", from: Some("2026-11-25") },
            GasRevision { id: "v15-impl", from: Some("2026-12-30") },
        ]
    );
    assert_eq!(Address::from(to_addr(btr::POOL)), btr::POOL);
}

// ---- stable/stable crosses ----

/// A synthetic pool-v2 `Swapped` carrying the exact token units of a swap
/// (amounts = amountIn | amountOut << 128), as the TypeScript test builds it.
fn cross_swap(token_in: &str, token_out: &str, amount_in: u128, amount_out: u128, log_index: u32) -> FinalLog {
    let t = |k: &str| Address::from(Registry::get().tokens[k].address_bytes());
    let e = btr::abi::Swapped {
        sender: Address::repeat_byte(0x22),
        recipient: Address::repeat_byte(0x11),
        tokenIn: t(token_in),
        tokenOut: t(token_out),
        amounts: U256::from(amount_in) | (U256::from(amount_out) << 128),
        fees: U256::ZERO,
        prices: U256::ZERO,
        outBook: U256::ZERO,
        outState: U256::ZERO,
    };
    let d = e.encode_log_data();
    FinalLog {
        log_index,
        txn_index: 0,
        tx_hash: [0xab; 32],
        address: to_addr(btr::POOL),
        topics: d.topics().iter().map(|t| t.0).collect(),
        data: d.data.to_vec(),
    }
}

fn decode_crosses(logs: Vec<FinalLog>) -> Vec<Fill> {
    decode_with(&Btr::default(), &TestPrices, &block(128_900_000, 1_790_952_940, logs)).unwrap()
}

#[test]
fn a_stable_cross_swap_is_one_trade_valued_on_its_stable_quote_leg() {
    // USDC -> USDT0: a sell of USDC/USDT0 at 1.00038.
    let f = decode_crosses(vec![cross_swap("USDC", "USDT0", 1_000_000_000, 1_000_380_000, 7)]);
    assert_eq!(f.len(), 1);
    let f = &f[0];
    assert_eq!((f.market.as_str(), f.side, f.pool.as_str()), ("USDC/USDT0", Side::Sell, "btr 0xbbbbbbbd"));
    assert_eq!(f.id, format!("btr-0x{}-7", "ab".repeat(32)));
    assert!(close(f.base_amount, 1000.0, 9) && close(f.exec_px, 1.00038, 12) && close(f.usd, 1000.38, 9));
    // AUSD -> USDC: a buy of USDC/AUSD (USDC is the base).
    let f = &decode_crosses(vec![cross_swap("AUSD", "USDC", 500_000_000, 499_800_000, 7)])[0];
    assert_eq!((f.market.as_str(), f.side), ("USDC/AUSD", Side::Buy));
    assert!(close(f.base_amount, 499.8, 9) && close(f.exec_px, 500.0 / 499.8, 12) && close(f.usd, 500.0, 9));
    // USDT0 -> AUSD: a sell of USDT0/AUSD.
    let f = &decode_crosses(vec![cross_swap("USDT0", "AUSD", 2_000_000_000, 1_999_000_000, 7)])[0];
    assert_eq!((f.market.as_str(), f.side), ("USDT0/AUSD", Side::Sell));
    // A stable pair no registered market names is still dropped (USD1 has 18 decimals).
    assert!(decode_crosses(vec![cross_swap("USD1", "USDC", 10u128.pow(21), 999_000_000, 7)]).is_empty());
    // Two in one block, both kept, in log order.
    let both = decode_crosses(vec![
        cross_swap("USDC", "USDT0", 1_000_000_000, 1_000_380_000, 1),
        cross_swap("USDT0", "AUSD", 2_000_000_000, 1_999_000_000, 2),
    ]);
    assert_eq!(both.iter().map(|f| f.market.as_str()).collect::<Vec<_>>(), ["USDC/USDT0", "USDT0/AUSD"]);
}

#[test]
fn discovery_lists_the_three_crosses_when_the_pool_lists_the_three_stables() {
    let listed = [("USDC", None, None), ("USDT0", None, None), ("AUSD", None, None)];
    assert_eq!(discovered_at(14, &listed, None).unwrap(), ["USDC/AUSD", "USDC/USDT0", "USDT0/AUSD"]);
    let markets = btr_markets(Registry::get());
    let r = Registry::get();
    let key = |a: &str, b: &str| {
        let (a, b) = (r.tokens[a].address_bytes(), r.tokens[b].address_bytes());
        if a <= b {
            (a, b)
        } else {
            (b, a)
        }
    };
    assert_eq!(markets[&key("AUSD", "USDC")].market, "USDC/AUSD");
    assert_eq!(markets[&key("USDC", "USDT0")].base_key, "USDC");
    assert!(!markets.contains_key(&key("USD1", "USDC")));
}
