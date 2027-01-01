//! BTR pool v14 `Swap14` on RECORDED Monad mainnet logs read from HyperSync
//! (fixtures/btr-swap14.json). Pool v2 emits Swap14 from block 128,886,293
//! (2026-12-08 02:09:50Z), names its legs by id and carries the amounts in w2
//! (in | out << 128). The fixture's expected tokens are the ERC-20s that moved
//! into and out of the pool in the same tx, matched on amount. Hand check:
//!   128888591 #195  USDC 40.961902 in  -> WETH 0.028553034329801528 out  => buy  @ 1434.59
//!   128896330 #93   USDC 674.746404 in -> WETH 0.472432650061550803 out  => buy  @ 1428.24
//!   128897319 #910  WETH 1.965713485842157585 in -> USDC 2802.706980 out => sell @ 1425.80
//!   128959451 #101  USDC 400 in        -> WETH 0.276978103558043407 out  => buy  @ 1444.16
//!   128938707 #39   USDT0 3203.367128 in -> USDC 3200.437925 out         => USDC/USDT0 buy
//!
//! The leg tokens come from the pool's storage at the block's parent: a stub
//! node serves the words (pool hot word with layout tag 14, leg token words)
//! as a history, so a read at the wrong block reads the wrong token.

mod rpc_stub;

use std::collections::BTreeMap;

use alloy_primitives::{keccak256, Address, U256};
use alloy_sol_types::SolEvent;
use mpamm_core::{block::hex_bytes, ChainCx, DecodeCx, FinalBlock, FinalLog, Origin, Pricer, Venue, VenueState};
use mpamm_registry::{parse_address, Registry};
use mpamm_types::{Fill, FillCategory, Side};
use mpamm_venues::{
    btr::{self, legs, Btr},
    util::{short_hex, to_addr},
};
use rpc_stub::{Answer, Stub};
use serde_json::{json, Value};

const FX: &str = include_str!("fixtures/btr-swap14.json");
const FX_V15: &str = include_str!("fixtures/btr-swap14-v15.json");
const ETH_USD: f64 = 3_000.0;
const USDC: &str = "0x754704bc059f8c67012fed69bc8a327a5aafb603";
const WETH: &str = "0xee8c0e9f1bffb4eb878d8f15f368a02a35481242";
const USDT0: &str = "0xe7cd86e13ac4309349f30b3435a9d337750fc82d";
const CBBTC: &str = "0xd18b7ec58cdf4876f6afebd3ed1730e4ce10414b";

fn fx() -> Vec<Value> {
    serde_json::from_str::<Value>(FX).unwrap()["logs"].as_array().unwrap().clone()
}

fn log_of(v: &Value) -> (u64, FinalLog) {
    let b32 = |s: &Value| -> [u8; 32] { hex_bytes(s.as_str().unwrap()).unwrap().try_into().unwrap() };
    (
        v["blockNumber"].as_u64().unwrap(),
        FinalLog {
            log_index: v["logIndex"].as_u64().unwrap() as u32,
            txn_index: 0,
            tx_hash: b32(&v["transactionHash"]),
            address: parse_address(v["address"].as_str().unwrap()).unwrap(),
            topics: v["topics"].as_array().unwrap().iter().map(b32).collect(),
            data: hex_bytes(v["data"].as_str().unwrap()).unwrap(),
        },
    )
}

fn block(number: u64, logs: Vec<FinalLog>) -> FinalBlock {
    FinalBlock {
        number,
        hash: [0; 32],
        parent_hash: [0; 32],
        timestamp: 1_796_695_790,
        proposal_ns: None,
        base_fee: 0,
        txns: Vec::new(),
        logs,
        origin: Origin::Rpc("fixture".into()),
    }
}

/// Stables at $1, WETH at one fixed price, nothing else priced.
struct TestPrices;

impl Pricer for TestPrices {
    fn usd_per_token(&self, _: &str) -> f64 {
        0.0
    }
    fn usd_for_token(&self, key: &str, amount: f64) -> f64 {
        if Registry::get().tokens[key].stable {
            amount
        } else if key == "WETH" {
            amount * ETH_USD
        } else {
            0.0
        }
    }
    fn pair_mid(&self, _: &str) -> f64 {
        0.0
    }
}

/// Pool storage as a history: slot → (from block, word), the last entry at
/// or before the block read wins.
type History = BTreeMap<u64, Vec<(u64, U256)>>;

fn word_of(addr: &str) -> U256 {
    U256::from_be_slice(&parse_address(addr).unwrap())
}

/// The pool on layout 14; leg 0 USDC, leg 1 WETH, leg 3 USDT0; leg 1 holds
/// USDT0 from the end of `move_at`.
fn legs_history(move_at: Option<u64>) -> History {
    let mut h = History::new();
    h.insert(legs::S_POOL_HOT, vec![(0, U256::from(14u8) << 112)]);
    h.insert(legs::token_slot(0).unwrap(), vec![(0, word_of(USDC))]);
    h.insert(legs::token_slot(1).unwrap(), vec![(0, word_of(WETH))]);
    h.insert(legs::token_slot(3).unwrap(), vec![(0, word_of(USDT0))]);
    if let Some(b) = move_at {
        h.get_mut(&legs::token_slot(1).unwrap()).unwrap().push((b, word_of(USDT0)));
    }
    h
}

/// The v15 pool on layout tag 15; leg 6 cbBTC, leg 0 USDC.
fn v15_history() -> History {
    let mut h = History::new();
    h.insert(legs::S_POOL_HOT, vec![(0, U256::from(15u8) << 112)]);
    h.insert(legs::token_slot(0).unwrap(), vec![(0, word_of(USDC))]);
    h.insert(legs::token_slot(6).unwrap(), vec![(0, word_of(CBBTC))]);
    h
}

fn quantity(v: &Value) -> u64 {
    u64::from_str_radix(v.as_str().unwrap().trim_start_matches("0x"), 16).unwrap()
}

/// A node answering eth_getStorageAt for the pool from `h`.
async fn node(h: History) -> Stub {
    Stub::start(move |method, params| -> Answer {
        assert_eq!(method, "eth_getStorageAt");
        assert_eq!(params[0].as_str().unwrap(), format!("{}", btr::POOL).to_lowercase());
        let (slot, at) = (quantity(&params[1]), quantity(&params[2]));
        let w = h.get(&slot).and_then(|e| e.iter().rev().find(|(from, _)| *from <= at)).map_or(U256::ZERO, |e| e.1);
        Ok(json!(format!("0x{w:064x}")))
    })
    .await
}

/// `prepare` on the stub, then `decode`, as the pipeline runs them.
async fn decode_on(v: &Btr, stub: &Stub, b: &FinalBlock) -> Result<Vec<Fill>, mpamm_core::VenueError> {
    let rpc = stub.rpc();
    v.prepare(&ChainCx { rpc: &rpc, registry: Registry::get() }, b).await?;
    let state = VenueState::default();
    v.decode(&DecodeCx { registry: Registry::get(), pricer: &TestPrices, state: &state }, b)
}

/// Each storage read as (slot, block).
fn reads(stub: &Stub) -> Vec<(u64, u64)> {
    stub.seen().iter().map(|s| (quantity(&s.params[1]), quantity(&s.params[2]))).collect()
}

fn retier(id_a: u8, id_b: u8, token_a: &str, token_b: &str, log_index: u32) -> FinalLog {
    let e = btr::abi::LegsRetiered {
        idA: id_a,
        idB: id_b,
        tokenA: Address::from(parse_address(token_a).unwrap()),
        tokenB: Address::from(parse_address(token_b).unwrap()),
    };
    let d = e.encode_log_data();
    FinalLog {
        log_index,
        txn_index: 0,
        tx_hash: [0xcd; 32],
        address: to_addr(btr::POOL),
        topics: d.topics().iter().map(|t| t.0).collect(),
        data: d.data.to_vec(),
    }
}

fn close(a: f64, b: f64, rel: f64) -> bool {
    (a - b).abs() <= rel * b.abs()
}

#[tokio::test]
async fn each_recorded_eth_swap_decodes_to_its_tokens_amounts_and_usd() {
    let stub = node(legs_history(None)).await;
    let v = Btr::default();
    let mut n = 0;
    for e in fx().iter().filter(|e| e["expected"]["tokenIn"] != USDT0) {
        let (number, l) = log_of(&e["log"]);
        let x = &e["expected"];
        let fills = decode_on(&v, &stub, &block(number, vec![l.clone()])).await.unwrap();
        assert_eq!(fills.len(), 1, "{}", e["log"]["transactionHash"]);
        let f = &fills[0];
        let buy = x["tokenIn"] == USDC;
        let (amount_in, amount_out): (f64, f64) =
            (x["amountIn"].as_str().unwrap().parse().unwrap(), x["amountOut"].as_str().unwrap().parse().unwrap());
        // ETH/USDC: WETH the base, the stable USDC leg the quote.
        let base = if buy { amount_out } else { amount_in } / 1e18;
        let quote = if buy { amount_in } else { amount_out } / 1e6;
        let tx = e["log"]["transactionHash"].as_str().unwrap();
        assert_eq!(f.id, format!("btr-{tx}-{}", l.log_index));
        assert_eq!((f.venue_id.as_str(), f.market.as_str()), ("btr", "ETH/USDC"));
        assert_eq!(f.side, if buy { Side::Buy } else { Side::Sell });
        assert_eq!(f.category, FillCategory::Unknown);
        assert_eq!((f.tx_hash.as_str(), f.block_number, f.pool.as_str()), (tx, number, "btr 0xbbbbbbbd"));
        assert_eq!(f.to, short_hex(x["recipient"].as_str().unwrap()));
        assert!(close(f.base_amount, base, 1e-12), "{} vs {base}", f.base_amount);
        assert!(close(f.usd, quote, 1e-12), "{} vs {quote}", f.usd);
        assert!(close(f.exec_px, quote / base, 1e-12));
        n += 1;
    }
    assert_eq!(n, 4);
    // Every read is at a swap's parent block, never at the swap's own.
    let blocks: Vec<u64> = fx().iter().map(|e| e["log"]["blockNumber"].as_u64().unwrap() - 1).collect();
    assert!(reads(&stub).iter().all(|(_, at)| blocks.contains(at)), "{:?}", reads(&stub));
}

#[tokio::test]
async fn the_recorded_stable_cross_books_usdc_usdt0_as_a_buy_of_usdc() {
    // tx 0x6468dfa7…, block 128,938,707: 3,203.367128 USDT0 in (leg 3),
    // 3,200.437925 USDC out (leg 0).
    let stub = node(legs_history(None)).await;
    let e = fx().into_iter().find(|e| e["expected"]["tokenIn"] == USDT0).unwrap();
    let (number, l) = log_of(&e["log"]);
    let f = decode_on(&Btr::default(), &stub, &block(number, vec![l])).await.unwrap().remove(0);
    assert_eq!((f.market.as_str(), f.side), ("USDC/USDT0", Side::Buy));
    assert!(close(f.base_amount, 3200.437925, 1e-12));
    assert!(close(f.usd, 3203.367128, 1e-12), "the USDT0 leg at $1");
    assert!(close(f.exec_px, 3203.367128 / 3200.437925, 1e-12));
}

#[test]
fn leg_ids_come_from_w0_and_slots_from_the_v14_layout() {
    for e in fx() {
        let (_, l) = log_of(&e["log"]);
        let s = mpamm_venues::logs::decode::<btr::abi::Swap14>(&l).unwrap();
        let want = (e["expected"]["inId"].as_u64().unwrap() as u8, e["expected"]["outId"].as_u64().unwrap() as u8);
        assert_eq!(legs::swap_ids(s.w0), want);
    }
    // LayoutV14Lib legBase + LO_TOK.
    let slots: Vec<_> = [0, 1, 3, 11, 12, 43, 44, 63].map(legs::token_slot).to_vec();
    assert_eq!(slots, [48, 52, 60, 92, 131, 255, 259, 335].map(Some).to_vec());
    assert_eq!(legs::token_slot(64), None);
}

#[tokio::test]
async fn a_block_is_read_once_per_leg_and_never_answered_from_another_block() {
    // Leg 1 is WETH until the end of block 150, USDT0 after.
    let stub = node(legs_history(Some(150))).await;
    let v = Btr::default();
    let e = fx().into_iter().find(|e| e["expected"]["tokenIn"] == USDC).unwrap();
    let (_, l) = log_of(&e["log"]);
    let at = |n| block(n, vec![l.clone()]);
    assert_eq!(decode_on(&v, &stub, &at(100)).await.unwrap()[0].market, "ETH/USDC");
    // The same block prepared again (a held block retried): no new read.
    let before = reads(&stub).len();
    assert_eq!(decode_on(&v, &stub, &at(100)).await.unwrap()[0].market, "ETH/USDC");
    assert_eq!(reads(&stub).len(), before);
    // Block 151 reads 150's end state: leg 1 is USDT0, so USDC → leg 1 is
    // a sale of USDC on USDC/USDT0.
    let f = decode_on(&v, &stub, &at(151)).await.unwrap().remove(0);
    assert_eq!((f.market.as_str(), f.side), ("USDC/USDT0", Side::Sell));
    // The hot word once per block, each leg once per block.
    let r = reads(&stub);
    assert_eq!(r.iter().filter(|(s, at)| *s == legs::S_POOL_HOT && *at == 99).count(), 1);
    assert_eq!(r.iter().filter(|(s, at)| *s == 52 && *at == 99).count(), 1);
    assert!(r.contains(&(52, 150)));
}

#[tokio::test]
async fn a_same_block_retier_moves_a_leg_only_for_the_swaps_after_it() {
    // At the end of block 100, leg 1 holds USDT0 (the retier); its start
    // state (block 99) holds WETH.
    let stub = node(legs_history(Some(100))).await;
    let e = fx().into_iter().find(|e| e["expected"]["tokenIn"] == USDC).unwrap();
    let (_, mut swap) = log_of(&e["log"]);
    // LegsRetiered(idA 1, idB 5, tokenA WETH, tokenB USDT0): the pre-move tokens.
    swap.log_index = 0;
    let before = vec![swap.clone(), retier(1, 5, WETH, USDT0, 1)];
    let got = decode_on(&Btr::default(), &stub, &block(100, before)).await.unwrap();
    assert_eq!(got.iter().map(|f| (f.market.as_str(), f.side)).collect::<Vec<_>>(), [("ETH/USDC", Side::Buy)]);
    swap.log_index = 1;
    let after = vec![retier(1, 5, WETH, USDT0, 0), swap];
    let got = decode_on(&Btr::default(), &stub, &block(100, after)).await.unwrap();
    assert_eq!(got.iter().map(|f| (f.market.as_str(), f.side)).collect::<Vec<_>>(), [("USDC/USDT0", Side::Sell)]);
}

#[tokio::test]
async fn a_leg_that_can_never_be_read_skips_its_swap_and_keeps_the_rest() {
    let e = fx().into_iter().find(|e| e["expected"]["tokenIn"] == USDC).unwrap();
    let (_, good) = log_of(&e["log"]);
    // The swap's outId set to 7, an empty leg (w0 bits 168..175).
    let mut empty = good.clone();
    empty.data[32 - 22] = 7;
    empty.log_index = 0;
    let mut later = good.clone();
    later.log_index = 1;
    let stub = node(legs_history(None)).await;
    let got = decode_on(&Btr::default(), &stub, &block(101, vec![empty, later])).await.unwrap();
    assert_eq!(got.iter().map(|f| f.id.ends_with("-1")).collect::<Vec<_>>(), [true]);
    // A pool not on layout 14 at the parent block: never a guessed token.
    let mut h = legs_history(None);
    h.insert(legs::S_POOL_HOT, vec![(0, U256::from(13u8) << 112)]);
    let stub = node(h).await;
    assert!(decode_on(&Btr::default(), &stub, &block(101, vec![good])).await.unwrap().is_empty());
}

#[tokio::test]
async fn a_failed_read_holds_the_block() {
    let stub = Stub::start(|_, _| Err(json!({ "code": -32000, "message": "header not found" }))).await;
    let e = fx().into_iter().next().unwrap();
    let (number, l) = log_of(&e["log"]);
    let b = block(number, vec![l]);
    let v = Btr::default();
    let err = decode_on(&v, &stub, &b).await.unwrap_err();
    assert!(err.to_string().contains("header not found"), "{err}");
    // Decoding without the reads is an error too (the block holds), never
    // a swap dropped as if it had no legs.
    let state = VenueState::default();
    let err = v.decode(&DecodeCx { registry: Registry::get(), pricer: &TestPrices, state: &state }, &b).unwrap_err();
    assert!(err.to_string().contains("was not read"), "{err}");
}

#[tokio::test]
async fn the_recorded_v15_swap_decodes_under_layout_tag_15() {
    let fx: Value = serde_json::from_str(FX_V15).unwrap();
    let e = &fx["logs"][0];
    let (number, l) = log_of(&e["log"]);
    let x = &e["expected"];
    let stub = node(v15_history()).await;
    let fills = decode_on(&Btr::default(), &stub, &block(number, vec![l])).await.unwrap();
    assert_eq!(fills.len(), 1);
    let f = &fills[0];
    let tx = e["log"]["transactionHash"].as_str().unwrap();
    assert_eq!(f.id, format!("btr-{tx}-{}", e["log"]["logIndex"].as_u64().unwrap()));
    assert_eq!((f.venue_id.as_str(), f.market.as_str()), ("btr", "cbBTC/USDC"));
    assert_eq!((f.side, f.category), (Side::Sell, FillCategory::Unknown));
    assert_eq!((f.tx_hash.as_str(), f.block_number, f.pool.as_str()), (tx, number, "btr 0xbbbbbbbd"));
    assert_eq!(f.to, short_hex(x["recipient"].as_str().unwrap()));
    assert!(close(f.base_amount, 0.001, 1e-12), "{}", f.base_amount);
    assert!(close(f.usd, 50.930812, 1e-12), "{}", f.usd);
    assert!(close(f.exec_px, 50_930.812, 1e-12), "{}", f.exec_px);
    // The hot word and both legs were read at the swap's parent block.
    let r = reads(&stub);
    assert!(r.contains(&(legs::S_POOL_HOT, number - 1)), "{r:?}");
    assert!(r.contains(&(legs::token_slot(0).unwrap(), number - 1)), "{r:?}");
    assert!(r.contains(&(legs::token_slot(6).unwrap(), number - 1)), "{r:?}");
}

#[tokio::test]
async fn a_v15_high_leg_reads_its_token_slot_from_the_hi_page() {
    let fx: Value = serde_json::from_str(FX_V15).unwrap();
    let e = &fx["logs"][0];
    let (number, mut swap) = log_of(&e["log"]);
    // w0 inId bits 160..167: move the input leg from 6 to 64.
    swap.data[11] = 64;
    let hi = legs::token_slot_v15(64).unwrap();
    let hi_hex = format!("0x{hi:x}");
    let want = hi_hex.clone();
    let stub = Stub::start(move |method, params| -> Answer {
        assert_eq!(method, "eth_getStorageAt");
        assert_eq!(params[0].as_str().unwrap(), format!("{}", btr::POOL).to_lowercase());
        assert_eq!(quantity(&params[2]), number - 1);
        let w = match params[1].as_str().unwrap() {
            "0x5" => U256::from(15u8) << 112,
            "0x30" => word_of(USDC),
            s if s == want => word_of(CBBTC),
            other => panic!("unexpected slot {other}"),
        };
        Ok(json!(format!("0x{w:064x}")))
    })
    .await;
    let f = decode_on(&Btr::default(), &stub, &block(number, vec![swap])).await.unwrap().remove(0);
    assert_eq!((f.market.as_str(), f.side), ("cbBTC/USDC", Side::Sell));
    assert!(close(f.base_amount, 0.001, 1e-12));
    assert!(close(f.usd, 50.930812, 1e-12));
    assert!(stub.seen().iter().any(|s| s.params[1].as_str() == Some(hi_hex.as_str())));
}

#[test]
fn v15_layout_tag_is_u8_and_legs_64_to_127_sit_on_the_hi_page() {
    assert_eq!(legs::layout_tag(U256::from(15u8) << 112), 15);
    // Only the u8 at bit 112: bits above it in the word do not change the tag.
    assert_eq!(legs::layout_tag((U256::from(15u8) << 112) | (U256::from(0xdeadbu64) << 120)), 15);
    // The page starts at the hash's high half, rounded down to 128 slots.
    let s_hi = (U256::from_be_bytes(keccak256("btr.pool.v15.hi").0) >> 128) & !U256::from(127);
    let hi = |id: u64| s_hi + U256::from(35 + 4 * (id - 64));
    assert_eq!(legs::token_slot_for(14, 63), Some(U256::from(335)));
    assert_eq!(legs::token_slot_for(14, 64), None);
    assert_eq!(legs::token_slot_for(15, 0), Some(U256::from(48)));
    assert_eq!(legs::token_slot_for(15, 63), Some(U256::from(335)));
    assert_eq!(legs::token_slot_for(15, 64), Some(hi(64)));
    assert_eq!(legs::token_slot_for(15, 127), Some(hi(127)));
    assert_eq!(legs::token_slot_for(15, 128), None);
    assert_eq!(legs::token_slot_for(13, 0), None);
    assert_eq!(legs::token_slot(64), None);
    assert_eq!(legs::token_slot_v15(128), None);
}
