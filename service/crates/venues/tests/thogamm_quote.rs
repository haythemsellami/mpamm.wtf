//! ThogAMM quote() through a loopback JSON-RPC node. The view REVERTS rather
//! than answering zero when the maker is off ("maker: paused", recorded live
//! at block 93,063,4xx), holds none of the output token ("maker: balance")
//! or switched a side off ("maker: side off"), so the venue's disappearance
//! carries no signal by itself: these lock down that the error names the
//! cause, that refused legs sit out and come back, the units of the gold and
//! xStock markets, the hash pin and the explicit gas.

mod rpc_stub;

use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

use alloy_primitives::{Address, U256};
use alloy_sol_types::SolCall;
use mpamm_core::{BlockRef, Pricer, QuoteCx, Venue, VenueError};
use mpamm_registry::Registry;
use mpamm_types::QuoteRow;
use mpamm_venues::thogamm::{self, makerQuoteExactInputCall, makerQuoteExactInputReturn, Thogamm, COOL_BLOCKS, PROXY};
use rpc_stub::{call_data, hex, pinned_to, reverted, Answer, Stub};
use serde_json::{json, Value};

const XSTOCK: &str = include_str!("fixtures/thogamm-xstock-quote.json");
const BLOCK: u64 = 93_063_374;

/// The token list ThogAMM held when the TypeScript test was written.
const LIVE: [&str; 8] = ["USDC", "AUSD", "USDT0", "WMON", "WETH", "WBTC", "CBBTC", "XAUT0"];

fn reg() -> &'static Registry {
    Registry::get()
}

fn token(key: &str) -> Address {
    Address::from(reg().tokens[key].address_bytes())
}

fn venue(keys: &[&str]) -> Thogamm {
    let tokens: Vec<[u8; 20]> = keys.iter().map(|k| reg().tokens[*k].address_bytes()).collect();
    Thogamm::with_tokens(reg(), &tokens).unwrap()
}

/// Each block's stand-in hash.
fn hash_of(block: u64) -> [u8; 32] {
    let mut h = [0x7e; 32];
    h[24..].copy_from_slice(&block.to_be_bytes());
    h
}

/// An `Error(string)` revert's data.
fn error_data(text: &str) -> Vec<u8> {
    let mut data = vec![0x08, 0xc3, 0x79, 0xa0];
    let mut word = |n: usize| data.extend_from_slice(&U256::from(n).to_be_bytes::<32>());
    word(32);
    word(text.len());
    let mut body = text.as_bytes().to_vec();
    body.resize(text.len().div_ceil(32) * 32, 0);
    data.extend_from_slice(&body);
    data
}

/// An `Error(string)` revert, as the node returns its data.
fn error_string(text: &str) -> Answer {
    reverted(hex(&error_data(text)).as_str().unwrap())
}

fn answer(amount_out: U256, block: u64) -> Answer {
    let ret = makerQuoteExactInputReturn { amountOut: amount_out, lastPostedBlock: U256::from(block) };
    Ok(hex(&makerQuoteExactInputCall::abi_encode_returns(&ret)))
}

/// A node answering every leg with `f(leg)`; anything but a quote is refused.
async fn node(f: impl Fn(&makerQuoteExactInputCall) -> Answer + Send + Sync + 'static) -> Stub {
    Stub::start(move |method, params| {
        if method != "eth_call" || params[0]["to"].as_str().unwrap().parse::<Address>().unwrap() != PROXY {
            return Err(json!({ "code": -32000, "message": format!("unexpected {method}") }));
        }
        match makerQuoteExactInputCall::abi_decode(&call_data(params)) {
            Ok(c) => f(&c),
            Err(_) => Err(json!({ "code": -32000, "message": "not a makerQuoteExactInput" })),
        }
    })
    .await
}

/// The TypeScript stub's pricer: one mid and one USD price for everything.
struct Flat;

impl Pricer for Flat {
    fn usd_per_token(&self, _: &str) -> f64 {
        0.0207
    }
    fn usd_for_token(&self, _: &str, _: f64) -> f64 {
        0.0
    }
    fn pair_mid(&self, _: &str) -> f64 {
        0.0207
    }
}

async fn quote_at(
    stub: &Stub,
    v: &Thogamm,
    pricer: &dyn Pricer,
    sizes: &[f64],
    block: u64,
) -> Result<Vec<QuoteRow>, VenueError> {
    let exec = stub.exec();
    let cx = QuoteCx {
        exec: &exec,
        registry: reg(),
        pricer,
        block: BlockRef { number: block, id: [0; 32], hash: hash_of(block) },
    };
    v.quote(&cx, sizes).await
}

/// (legs, legs into XAUt0) per quote, in order: a quote's legs go in
/// several concurrent batches, all pinned to its block (each quote here pins
/// a different one).
fn rounds(stub: &Stub) -> Vec<(usize, usize)> {
    let mut out: Vec<(usize, usize)> = Vec::new();
    let mut last = None;
    for s in stub.seen() {
        let c = makerQuoteExactInputCall::abi_decode(&s.data()).unwrap();
        let pin = s.params[1].clone();
        if last.as_ref() != Some(&pin) {
            out.push((0, 0));
            last = Some(pin);
        }
        let r = out.last_mut().unwrap();
        r.0 += 1;
        r.1 += usize::from(c.tokenOut == token("XAUT0"));
    }
    out
}

#[tokio::test]
async fn pins_every_leg_to_the_block_hash_in_batches_without_a_head_read() {
    let stub = node(|_| answer(U256::from(1u8), BLOCK)).await;
    let rows = quote_at(&stub, &venue(&LIVE), &Flat, &[100.0], 123).await.unwrap();
    assert!(!rows.is_empty());
    let seen = stub.seen();
    assert!(seen.iter().all(|s| s.method == "eth_call"), "no head read of its own");
    let requests: std::collections::HashSet<_> = seen.iter().map(|s| s.request).collect();
    assert_eq!(requests.len(), seen.len().div_ceil(mpamm_chain::BATCH), "batches of {}", mpamm_chain::BATCH);
    assert!(seen.iter().all(|s| s.params[1] == pinned_to(hash_of(123))));
    // Every read carries the explicit gas limit (under the node's 8.1M heavy-call bar).
    assert!(seen.iter().all(|s| s.params[0]["gas"] == json!("0x7a1200")));
}

#[tokio::test]
async fn a_paused_maker_is_an_error_naming_the_cause_and_quotes_again_when_it_resumes() {
    let live = Arc::new(AtomicBool::new(false));
    let on = live.clone();
    let stub =
        node(
            move |_| {
                if on.load(Ordering::SeqCst) {
                    answer(U256::from(1u8), BLOCK)
                } else {
                    error_string("maker: paused")
                }
            },
        )
        .await;
    let v = venue(&LIVE);
    for _ in 0..3 {
        let err = quote_at(&stub, &v, &Flat, &[100.0], 123).await.unwrap_err();
        let VenueError::Chain(msg) = err else { panic!("{err:?}") };
        assert!(msg.starts_with("ThogAMM quotes unavailable — all "), "{msg}");
        assert!(msg.contains("reverted: maker: paused"), "{msg}");
        // The message must distinguish the two causes it could be: that is its job.
        assert!(msg.contains("venue disabled, or the ABI drifted"), "{msg}");
    }
    live.store(true, Ordering::SeqCst);
    assert!(!quote_at(&stub, &v, &Flat, &[100.0], 123).await.unwrap().is_empty());
}

/// Per-token USD. The stub's maker echoes the same ratio, so a correctly
/// sized leg lands at px == outUsd/inUsd EXACTLY: a decimals bug (XAUt0 is
/// 6, not 18) or a wrong pair-terms mid shows up as px off by 10^k or by the
/// quote asset's whole value, not as a subtle drift.
fn usd(key: &str) -> f64 {
    match key {
        "USDC" | "AUSD" | "USDT0" | "USD1" => 1.0,
        "WMON" => 0.0207,
        "WETH" => 3_500.0,
        "WBTC" | "CBBTC" => 118_000.0,
        "XAUT0" => 4_350.0,
        _ => 0.0,
    }
}

struct Priced;

impl Pricer for Priced {
    fn usd_per_token(&self, key: &str) -> f64 {
        usd(key)
    }
    fn usd_for_token(&self, _: &str, _: f64) -> f64 {
        0.0
    }
    fn pair_mid(&self, market: &str) -> f64 {
        let Some(p) = reg().pair_of(market) else { return 0.0 };
        if p.stable_cross {
            // Both legs are token keys.
            return usd(&p.base) / usd(&p.quote);
        }
        let asset_usd = |k: &str| reg().assets.get(k).map_or(0.0, |a| usd(&a.token));
        let quote_usd = if p.is_asset_quoted() { asset_usd(&p.quote) } else { 1.0 };
        if quote_usd > 0.0 {
            asset_usd(&p.base) / quote_usd
        } else {
            0.0
        }
    }
}

fn pow10(d: u8) -> f64 {
    format!("1e{d}").parse().unwrap()
}

/// A maker quoting every pair at the USD ratio: px = usd(in) / usd(out).
async fn echo() -> Stub {
    node(|c| {
        let key = |a: Address| reg().token_by_address(&a.into_array()).unwrap();
        let ((kin, tin), (kout, tout)) = (key(c.tokenIn), key(c.tokenOut));
        let human_in = mpamm_venues::util::to_f64(c.amountIn) / pow10(tin.decimals);
        let human_out = human_in * (usd(kin) / usd(kout));
        answer(U256::from((human_out * pow10(tout.decimals)).round() as u128), BLOCK)
    })
    .await
}

fn row<'a>(rows: &'a [QuoteRow], market: &str) -> &'a QuoteRow {
    let found: Vec<&QuoteRow> = rows.iter().filter(|r| r.market == market).collect();
    assert_eq!(found.len(), 1, "{market}");
    found[0]
}

#[tokio::test]
async fn sizes_and_prices_the_gold_market_in_usdc_terms_at_6_decimal_precision() {
    let stub = echo().await;
    let rows = quote_at(&stub, &venue(&LIVE), &Priced, &[100.0], 123).await.unwrap();
    let r = row(&rows, "XAUt/USDC");
    // Tolerance = one 6-decimal tick of the small XAUt leg (0.0229885057… XAUt
    // rounds to 0.022989: ~2.2e-5 relative, ~0.2 bp).
    let rel = |x: f64| (x - 4_350.0).abs() / 4_350.0;
    assert!(rel(r.bid_px) < 5e-5 && rel(r.ask_px) < 5e-5, "{r:?}");
    assert!(r.bid_bps.abs() < 0.3 && r.ask_bps.abs() < 0.3, "{r:?}");
    // Today states a two-sided row explicitly.
    assert_eq!(r.one_sided, Some(false));
    assert_eq!((r.filled_full, r.fee_bps), (true, 0.0));
}

#[tokio::test]
async fn prices_a_crypto_quoted_gold_pair_in_the_quote_assets_own_terms() {
    let stub = echo().await;
    let rows = quote_at(&stub, &venue(&LIVE), &Priced, &[100.0], 123).await.unwrap();
    let r = row(&rows, "XAUt/MON");
    // 4350 USD/XAUt ÷ 0.0207 USD/MON: MON per XAUt, not a USD number.
    let want = 4_350.0 / 0.0207;
    let rel = |x: f64| (x - want).abs() / want;
    assert!(rel(r.bid_px) < 5e-5 && rel(r.ask_px) < 5e-5, "{r:?}");
}

#[tokio::test]
async fn quotes_a_stable_cross_in_its_quote_stables_terms() {
    let stub = echo().await;
    let rows = quote_at(&stub, &venue(&LIVE), &Priced, &[1_000.0], 123).await.unwrap();
    for m in ["USDC/USDT0", "USDC/AUSD", "USDT0/AUSD"] {
        let r = row(&rows, m);
        assert!((r.bid_px - 1.0).abs() < 1e-6 && (r.ask_px - 1.0).abs() < 1e-6, "{r:?}");
        assert!(r.bid_bps.abs() < 0.01 && r.ask_bps.abs() < 0.01, "{r:?}");
    }
}

#[tokio::test]
async fn rows_follow_the_registry_order_market_then_size() {
    let stub = echo().await;
    let v = venue(&LIVE);
    let rows = quote_at(&stub, &v, &Priced, &[100.0, 1_000.0], 123).await.unwrap();
    let listed: Vec<String> =
        reg().pairs.iter().map(|p| p.symbol.clone()).filter(|s| v.markets().contains(s)).collect();
    let want: Vec<(String, f64)> = listed.iter().flat_map(|m| [(m.clone(), 100.0), (m.clone(), 1_000.0)]).collect();
    let got: Vec<(String, f64)> = rows.iter().map(|r| (r.market.clone(), r.size_usd)).collect();
    assert_eq!(got, want);
    // Each market's legs: sell then buy, per size.
    let first: Vec<(Address, Address)> = stub.seen()[..4]
        .iter()
        .map(|s| {
            let c = makerQuoteExactInputCall::abi_decode(&s.data()).unwrap();
            (c.tokenIn, c.tokenOut)
        })
        .collect();
    let (wmon, usdc) = (token("WMON"), token("USDC"));
    assert_eq!(listed[0], "MON/USDC");
    assert_eq!(first, [(wmon, usdc), (usdc, wmon), (wmon, usdc), (usdc, wmon)]);
}

#[tokio::test]
async fn turns_the_recorded_1_spyx_to_770369227_raw_usdc_quote_into_770_369227() {
    let fx: Value = serde_json::from_str(XSTOCK).unwrap();
    let block: u64 = fx["blockNumber"].as_str().unwrap().parse().unwrap();
    let recorded: Vec<(Address, Address, U256, U256, u64)> = fx["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|q| {
            let a = |k: &str| q[k].as_str().unwrap().parse::<Address>().unwrap();
            let n = |k: &str| q[k].as_str().unwrap().parse::<U256>().unwrap();
            (a("tokenIn"), a("tokenOut"), n("amountIn"), n("amountOut"), n("lastPostedBlock").to::<u64>())
        })
        .collect();
    let stub = node(move |c| match recorded.iter().find(|r| (r.0, r.1, r.2) == (c.tokenIn, c.tokenOut, c.amountIn)) {
        Some(r) => answer(r.3, r.4),
        None => Err(json!({ "code": -32000, "message": "unrecorded test leg" })),
    })
    .await;
    struct Spyx;
    impl Pricer for Spyx {
        fn usd_per_token(&self, key: &str) -> f64 {
            if key == "SPYX" {
                770.0
            } else {
                1.0
            }
        }
        fn usd_for_token(&self, _: &str, _: f64) -> f64 {
            0.0
        }
        fn pair_mid(&self, _: &str) -> f64 {
            770.0
        }
    }
    let mut keys = LIVE.to_vec();
    keys.push("SPYX");
    let rows = quote_at(&stub, &venue(&keys), &Spyx, &[770.0], block).await.unwrap();
    assert!(stub.seen().iter().all(|s| s.params[1] == pinned_to(hash_of(block))));
    let r = row(&rows, "SPYx/USDC");
    assert_eq!(r.bid_px, 770.369227);
    assert_eq!((r.ask_px, r.one_sided, r.fee_bps), (0.0, Some(true), 0.0));
    assert_eq!((r.ask_bps, r.spread_bps), (0.0, 0.0));
    assert!(thogamm::meta().quote_note.unwrap().contains("read-only quote"));
}

#[tokio::test]
async fn sits_out_maker_balance_legs_until_the_reprobe_block_then_quotes_them_again_once_refilled() {
    let drained = Arc::new(AtomicBool::new(true));
    let d = drained.clone();
    let xaut = token("XAUT0");
    let stub = node(move |c| {
        if c.tokenOut == xaut && d.load(Ordering::SeqCst) {
            error_string("maker: balance")
        } else {
            answer(U256::from(1u8), BLOCK)
        }
    })
    .await;
    let v = venue(&LIVE);
    let sizes = [100.0, 1_000.0];
    let b = BLOCK;
    quote_at(&stub, &v, &Flat, &sizes, b).await.unwrap();
    let (all, into_xaut) = rounds(&stub)[0];
    assert!(into_xaut > 0);
    quote_at(&stub, &v, &Flat, &sizes, b + 1).await.unwrap();
    quote_at(&stub, &v, &Flat, &sizes, b + COOL_BLOCKS - 1).await.unwrap();
    assert_eq!(rounds(&stub)[1..], [(all - into_xaut, 0), (all - into_xaut, 0)]);
    drained.store(false, Ordering::SeqCst);
    let rows = quote_at(&stub, &v, &Flat, &sizes, b + COOL_BLOCKS).await.unwrap();
    assert_eq!(rounds(&stub)[3].0, all);
    assert!(rows.iter().any(|r| r.market.starts_with("XAUt/") && r.ask_px > 0.0));
    quote_at(&stub, &v, &Flat, &sizes, b + COOL_BLOCKS + 1).await.unwrap();
    assert_eq!(rounds(&stub)[4].0, all);
}

/// An executor that answers like the in-process EVM: a reverted leg is a
/// `CallOutcome::Revert` with its data (the stub node above words its
/// reverts so the client keeps them as the node's error instead). `maker`
/// answers each leg, `Err` with the reason it reverts; every batch's legs
/// are recorded.
struct InProcess {
    maker: Box<Maker>,
    batches: parking_lot::Mutex<Vec<Vec<makerQuoteExactInputCall>>>,
}

/// A leg's amount out, or the reason it reverts.
type Maker = dyn Fn(&makerQuoteExactInputCall) -> Result<U256, &'static str> + Send + Sync;

impl InProcess {
    fn new(maker: impl Fn(&makerQuoteExactInputCall) -> Result<U256, &'static str> + Send + Sync + 'static) -> Self {
        Self { maker: Box::new(maker), batches: parking_lot::Mutex::new(Vec::new()) }
    }

    async fn quote(&self, v: &Thogamm, sizes: &[f64], block: u64) -> Result<Vec<QuoteRow>, VenueError> {
        let cx = QuoteCx {
            exec: self,
            registry: reg(),
            pricer: &Flat,
            block: BlockRef { number: block, id: [0; 32], hash: hash_of(block) },
        };
        v.quote(&cx, sizes).await
    }

    fn sizes(&self) -> Vec<usize> {
        self.batches.lock().iter().map(Vec::len).collect()
    }

    fn last(&self) -> Vec<makerQuoteExactInputCall> {
        self.batches.lock().last().cloned().unwrap_or_default()
    }
}

#[async_trait::async_trait]
impl mpamm_core::CallExecutor for InProcess {
    async fn call_batch(
        &self,
        calls: &[mpamm_core::CallSpec],
        _: BlockRef,
    ) -> Result<Vec<mpamm_core::CallOutcome>, VenueError> {
        let legs: Vec<makerQuoteExactInputCall> =
            calls.iter().map(|c| makerQuoteExactInputCall::abi_decode(&c.data).unwrap()).collect();
        let out = legs
            .iter()
            .map(|leg| match (self.maker)(leg) {
                Err(reason) => mpamm_core::CallOutcome::Revert(error_data(reason)),
                Ok(amount_out) => mpamm_core::CallOutcome::Return(makerQuoteExactInputCall::abi_encode_returns(
                    &makerQuoteExactInputReturn { amountOut: amount_out, lastPostedBlock: U256::from(BLOCK) },
                )),
            })
            .collect();
        self.batches.lock().push(legs);
        Ok(out)
    }
    async fn storage_batch(
        &self,
        _: &[([u8; 20], [u8; 32])],
        _: BlockRef,
    ) -> Result<Vec<Result<[u8; 32], String>>, VenueError> {
        unreachable!("ThogAMM reads no raw storage")
    }
    fn label(&self) -> &str {
        "in-process"
    }
}

#[tokio::test]
async fn a_maker_balance_revert_with_its_data_sits_the_leg_out_too() {
    let xaut = token("XAUT0");
    let exec = InProcess::new(move |c| if c.tokenOut == xaut { Err("maker: balance") } else { Ok(U256::from(1u8)) });
    let v = venue(&LIVE);
    exec.quote(&v, &[100.0, 1_000.0], BLOCK).await.unwrap();
    exec.quote(&v, &[100.0, 1_000.0], BLOCK + 1).await.unwrap();
    let batches = exec.sizes();
    let xaut_legs = batches[0] - batches[1];
    assert!(xaut_legs > 0, "the drained legs sit out the next block: {batches:?}");
    // The revert reads as monad-rpc words it, which is what the classifier matched.
    let shown = mpamm_core::CallOutcome::Revert(error_data("maker: balance")).into_result().unwrap_err();
    assert_eq!(shown, "rpc error 3: execution reverted: maker: balance (reverted: maker: balance)");
}

#[tokio::test]
async fn a_switched_off_side_sits_out_but_every_side_off_is_still_an_outage() {
    // The maker switched off every leg that spends USDT0.
    let usdt0 = token("USDT0");
    let off = Arc::new(AtomicBool::new(true));
    let o = off.clone();
    let exec = InProcess::new(move |c| {
        if c.tokenIn == usdt0 && o.load(Ordering::SeqCst) {
            Err("maker: side off")
        } else {
            Ok(U256::from(1u8))
        }
    });
    let v = venue(&LIVE);
    let sizes = [100.0, 1_000.0];
    let spending = |legs: &[makerQuoteExactInputCall]| legs.iter().filter(|c| c.tokenIn == usdt0).count();
    exec.quote(&v, &sizes, BLOCK).await.unwrap();
    let (all, off_legs) = (exec.sizes()[0], spending(&exec.last()));
    assert!(off_legs > 0);
    for b in [BLOCK + 1, BLOCK + COOL_BLOCKS - 1] {
        exec.quote(&v, &sizes, b).await.unwrap();
        assert_eq!((exec.last().len(), spending(&exec.last())), (all - off_legs, 0), "block {b}");
    }
    // Probed again once its cooling is over: switched on, it quotes, and is
    // asked every block after.
    off.store(false, Ordering::SeqCst);
    for b in [BLOCK + COOL_BLOCKS, BLOCK + COOL_BLOCKS + 1] {
        let rows = exec.quote(&v, &sizes, b).await.unwrap();
        assert_eq!(exec.last().len(), all, "block {b}");
        assert!(rows.iter().any(|r| r.market == "MON/USDT0" && r.ask_px > 0.0), "block {b}");
    }

    // Every side off is the venue out: named on every block, and no leg
    // cools, so it is still asked whole on each.
    let (exec, v) = (InProcess::new(|_| Err("maker: side off")), venue(&LIVE));
    for b in BLOCK..BLOCK + 3 {
        let err = exec.quote(&v, &sizes, b).await.unwrap_err();
        let VenueError::Chain(msg) = err else { panic!("{err:?}") };
        assert!(msg.starts_with(&format!("ThogAMM quotes unavailable — all {all} legs")), "{msg}");
        assert!(msg.contains("reverted: maker: side off"), "{msg}");
    }
    assert_eq!(exec.sizes(), [all; 3]);
}

/// Prices every token, and has a mid for one market only: a depth pass's
/// frame.
struct Only(&'static str);

impl Pricer for Only {
    fn usd_per_token(&self, _: &str) -> f64 {
        0.0207
    }
    fn usd_for_token(&self, _: &str, _: f64) -> f64 {
        0.0
    }
    fn pair_mid(&self, m: &str) -> f64 {
        if m == self.0 {
            0.0207
        } else {
            0.0
        }
    }
}

#[tokio::test]
async fn a_depth_pass_on_a_market_whose_every_side_is_off_still_names_why() {
    let (wmon, usdt0) = (token("WMON"), token("USDT0"));
    let exec = InProcess::new(move |c| {
        let pair = [c.tokenIn, c.tokenOut];
        if pair.contains(&wmon) && pair.contains(&usdt0) {
            Err("maker: side off")
        } else {
            Ok(U256::from(1u8))
        }
    });
    let v = venue(&LIVE);
    // Other markets answer: MON/USDT0 cools.
    exec.quote(&v, &[100.0, 1_000.0], BLOCK).await.unwrap();
    let cx = QuoteCx {
        exec: &exec,
        registry: reg(),
        pricer: &Only("MON/USDT0"),
        block: BlockRef { number: BLOCK + 1, id: [0; 32], hash: hash_of(BLOCK + 1) },
    };
    match v.quote(&cx, &[100.0, 1_000.0]).await {
        Ok(rows) => panic!("{} rows and no reason", rows.len()),
        Err(VenueError::Chain(msg)) => assert!(msg.contains("maker: side off"), "{msg}"),
        Err(e) => panic!("{e:?}"),
    }
}

/// A leg's USD size, as `Flat` prices every token ($0.0207).
fn usd_size(c: &makerQuoteExactInputCall) -> u64 {
    let (_, t) = reg().token_by_address(&c.tokenIn.into_array()).unwrap();
    (mpamm_venues::util::to_f64(c.amountIn) / pow10(t.decimals) * 0.0207).round() as u64
}

#[tokio::test]
async fn a_balance_refusal_holds_out_the_larger_sizes_of_its_side_until_a_smaller_one_answers() {
    // The maker holds $500 of XAUt0: every buy of XAUt above that is refused.
    let xaut = token("XAUT0");
    let drained = Arc::new(AtomicBool::new(true));
    let d = drained.clone();
    let exec = InProcess::new(move |c| {
        if c.tokenOut == xaut && d.load(Ordering::SeqCst) && usd_size(c) > 500 {
            Err("maker: balance")
        } else {
            Ok(U256::from(1u8))
        }
    });
    let v = venue(&LIVE);
    let sizes = [100.0, 1_000.0, 10_000.0];
    // The XAUt buys of the last batch, by (the market's quote token, size).
    let buys = || -> HashSet<(Address, u64)> {
        exec.last().iter().filter(|c| c.tokenOut == xaut).map(|c| (c.tokenIn, usd_size(c))).collect()
    };
    let b = BLOCK;
    exec.quote(&v, &sizes, b).await.unwrap();
    let every = buys();
    let markets: HashSet<Address> = every.iter().map(|(t, _)| *t).collect();
    assert!(markets.len() >= 3 && every.len() == 3 * markets.len(), "{every:?}");
    // Refused at $1k and $10k: only $100 is asked until the re-probe, where
    // both are refused again.
    for at in b + 1..b + COOL_BLOCKS {
        exec.quote(&v, &sizes, at).await.unwrap();
        assert!(buys().iter().all(|(_, s)| *s == 100), "block {at}");
    }
    exec.quote(&v, &sizes, b + COOL_BLOCKS).await.unwrap();
    assert_eq!(buys(), every);
    // Spread now: each market's $1k is asked once 25–49 blocks later, and
    // its $10k never without it.
    let mut asked: HashMap<(Address, u64), Vec<u64>> = HashMap::new();
    for at in b + COOL_BLOCKS + 1..b + 3 * COOL_BLOCKS {
        exec.quote(&v, &sizes, at).await.unwrap();
        for leg in buys() {
            asked.entry(leg).or_default().push(at);
        }
    }
    for t in &markets {
        let small = &asked[&(*t, 1_000)];
        assert_eq!(small.len(), 1, "{small:?}");
        assert!((b + 2 * COOL_BLOCKS..b + 3 * COOL_BLOCKS).contains(&small[0]), "{small:?}");
        let large = asked.get(&(*t, 10_000)).cloned().unwrap_or_default();
        assert!(large.iter().all(|at| small.contains(at)), "$10k asked without $1k: {large:?}, {small:?}");
    }
    let firsts: HashSet<u64> = markets.iter().map(|t| asked[&(*t, 1_000)][0]).collect();
    assert!(firsts.len() > 1, "the markets' re-probes are spread: {firsts:?}");
    // Refilled: each $1k answers at its next re-probe, and its $10k comes
    // back with it or at its own, within 49 blocks; then all stay asked.
    drained.store(false, Ordering::SeqCst);
    let mut back = None;
    for at in b + 3 * COOL_BLOCKS..b + 5 * COOL_BLOCKS {
        let rows = exec.quote(&v, &sizes, at).await.unwrap();
        if buys() == every {
            assert!(rows.iter().filter(|r| r.market.starts_with("XAUt/") && r.ask_px > 0.0).count() >= every.len());
            back = Some(at);
            break;
        }
    }
    let back = back.expect("every XAUt buy asked again");
    exec.quote(&v, &sizes, back + 1).await.unwrap();
    assert_eq!(buys(), every);
}

#[tokio::test]
async fn keeps_probing_legs_that_fail_for_any_other_reason() {
    let xaut = token("XAUT0");
    let stub =
        node(move |c| if c.tokenOut == xaut { error_string("maker: paused") } else { answer(U256::from(1u8), BLOCK) })
            .await;
    let v = venue(&LIVE);
    quote_at(&stub, &v, &Flat, &[100.0], BLOCK).await.unwrap();
    quote_at(&stub, &v, &Flat, &[100.0], BLOCK + 1).await.unwrap();
    let r = rounds(&stub);
    assert_eq!(r[1], r[0]);
    // "maker: balanced" is not "maker: balance": the reason must match as a word.
    let stub = node(
        move |c| if c.tokenOut == xaut { error_string("maker: balanced") } else { answer(U256::from(1u8), BLOCK) },
    )
    .await;
    quote_at(&stub, &v, &Flat, &[100.0], BLOCK).await.unwrap();
    quote_at(&stub, &v, &Flat, &[100.0], BLOCK + 1).await.unwrap();
    let r = rounds(&stub);
    assert_eq!(r[1], r[0]);
}

#[tokio::test]
async fn an_unpriced_market_asks_nothing() {
    struct NoUsd;
    impl Pricer for NoUsd {
        fn usd_per_token(&self, _: &str) -> f64 {
            0.0
        }
        fn usd_for_token(&self, _: &str, _: f64) -> f64 {
            0.0
        }
        fn pair_mid(&self, _: &str) -> f64 {
            0.0207
        }
    }
    struct NoMid;
    impl Pricer for NoMid {
        fn usd_per_token(&self, _: &str) -> f64 {
            0.0207
        }
        fn usd_for_token(&self, _: &str, _: f64) -> f64 {
            0.0
        }
        fn pair_mid(&self, _: &str) -> f64 {
            0.0
        }
    }
    let stub = node(|_| answer(U256::from(1u8), BLOCK)).await;
    let v = venue(&LIVE);
    assert_eq!(quote_at(&stub, &v, &NoUsd, &[100.0], BLOCK).await.unwrap(), []);
    assert_eq!(quote_at(&stub, &v, &NoMid, &[100.0], BLOCK).await.unwrap(), []);
    // Undiscovered: nothing to quote.
    assert_eq!(quote_at(&stub, &Thogamm::default(), &Flat, &[100.0], BLOCK).await.unwrap(), []);
    assert!(stub.seen().is_empty());
}
