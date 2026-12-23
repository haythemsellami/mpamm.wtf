//! Kuru Spot v2 on RECORDED mainnet reads (fixtures/kuru.json): discovery
//! from the seeds and from a real SpotRouter registration, and four books
//! quoted at one block, checked against the contract's own `estimateSwap`
//! there. The stub node answers only what was recorded.

mod rpc_stub;

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

use alloy_primitives::{aliases::U96, Address, U256};
use alloy_sol_types::SolCall;
use async_trait::async_trait;
use mpamm_core::{BlockRef, CallExecutor, CallOutcome, CallSpec, ChainCx, Pricer, QuoteCx, Venue, VenueError};
use mpamm_registry::Registry;
use mpamm_ring::WatchSet;
use mpamm_types::{QuoteRow, VenueKind, VenueRole};
use mpamm_venues::kuru::*;
use rpc_stub::{call_data, hex, pinned_to, Answer, Stub};
use serde_json::{json, Value};

const HASH: [u8; 32] = [0x4b; 32];

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/kuru.json")).unwrap()
}

fn num<T: std::str::FromStr>(v: &Value) -> T
where
    T::Err: std::fmt::Debug,
{
    v.as_str().unwrap().parse().unwrap()
}

/// What the stub chain says beside the recording.
#[derive(Default)]
struct Chain {
    /// Books registered by a log rather than seeded: (log's order book).
    logs: Vec<Value>,
    /// The public RPC's cap on a log range.
    max_range: Option<u64>,
    logs_down: bool,
    /// A book the router vouches for and AccountCore doesn't.
    unverified: Option<Address>,
    /// While set: `paused` answers another market state, `failing` reverts.
    paused: Option<(Address, Arc<AtomicBool>)>,
    failing: Option<(Address, Arc<AtomicBool>)>,
    /// A book answering for another's recording, for a market of its own.
    alias: Option<(Address, Address)>,
    /// The base token a book reports instead of the recorded one.
    base: Option<(Address, Address)>,
}

fn answer(fx: &Value, chain: &Chain, method: &str, params: &Value) -> Answer {
    let refuse = |why: String| Err(json!({ "code": -32000, "message": why }));
    match method {
        "eth_blockNumber" => return Ok(json!("0x7f32000")),
        "eth_getLogs" if chain.logs_down => return refuse("logs unavailable".into()),
        "eth_getLogs" => {
            let n = |k: &str| u64::from_str_radix(params[0][k].as_str().unwrap().trim_start_matches("0x"), 16).unwrap();
            if chain.max_range.is_some_and(|max| n("toBlock") - n("fromBlock") >= max) {
                return Err(json!({ "code": -32602, "message": "block range too large" }));
            }
            // The newest window holds them.
            let router = params[0]["address"].as_str().unwrap().parse::<Address>().unwrap();
            assert_eq!(router, SPOT_ROUTER);
            assert_eq!(params[0]["topics"][0], fx["registration"]["topics"][0], "the real log's topic0");
            return Ok(if n("toBlock") == 0x7f3_2000 { json!(chain.logs) } else { json!([]) });
        }
        "eth_call" => {}
        _ => return refuse(format!("unexpected {method}")),
    }
    let to: Address = params[0]["to"].as_str().unwrap().parse().unwrap();
    let data = call_data(params);
    let on = |a: &Option<(Address, Arc<AtomicBool>)>| {
        a.as_ref().is_some_and(|(book, on)| *book == to && on.load(Ordering::SeqCst))
    };
    if on(&chain.failing) {
        return Err(json!({ "code": 3, "message": "execution reverted", "data": "0x" }));
    }
    if to == SPOT_ROUTER {
        verifiedSpotMarketCall::abi_decode(&data).unwrap();
        return Ok(hex(&verifiedSpotMarketCall::abi_encode_returns(&true)));
    }
    if to == ACCOUNT_CORE {
        if let Ok(c) = verifiedSpotOrderBookCall::abi_decode(&data) {
            return Ok(hex(&verifiedSpotOrderBookCall::abi_encode_returns(&(chain.unverified != Some(c.market)))));
        }
        let c = effectiveSpotTakerFeePpsCall::abi_decode(&data).unwrap();
        assert!(c.accountId.is_zero());
        assert_eq!(c.marketTakerFeePps, U256::from(100_000), "the book's own cap is what the tier applies to");
        let fee = fx["effectiveTakerFeePps"].as_u64().unwrap() as u32;
        return Ok(hex(&effectiveSpotTakerFeePpsCall::abi_encode_returns(&fee)));
    }
    let recorded = chain.alias.filter(|(alias, _)| *alias == to).map_or(to, |(_, of)| of);
    let is = |v: &&Value| v["orderBook"].as_str().unwrap().parse::<Address>().unwrap() == recorded;
    let selector: [u8; 4] = data[..4].try_into().unwrap();
    if selector == getL2BookCall::SELECTOR {
        assert_eq!(getL2BookCall::abi_decode(&data).unwrap().levels, U256::from(BOOK_LEVELS));
        let Some(b) = fx["books"].as_array().unwrap().iter().find(is) else {
            return refuse(format!("no recorded book for {to}"));
        };
        // The contract pads each side with zeros up to the levels asked.
        let side = |k: &str| -> (Vec<u32>, Vec<U96>) {
            let levels = b[k].as_array().unwrap();
            let mut px: Vec<u32> = levels.iter().map(|l| l[0].as_u64().unwrap() as u32).collect();
            let mut size: Vec<U96> = levels.iter().map(|l| num(&l[1])).collect();
            px.resize(BOOK_LEVELS as usize, 0);
            size.resize(BOOK_LEVELS as usize, U96::ZERO);
            (px, size)
        };
        let (bids, asks) = (side("bids"), side("asks"));
        let book = getL2BookReturn { bidPrices: bids.0, bidSizes: bids.1, askPrices: asks.0, askSizes: asks.1 };
        return Ok(hex(&getL2BookCall::abi_encode_returns(&book)));
    }
    let Some(m) = fx["markets"].as_array().unwrap().iter().find(is) else {
        return refuse(format!("no recorded market {to}"));
    };
    Ok(hex(&match selector {
        marketStateCall::SELECTOR => marketStateCall::abi_encode_returns(&u8::from(on(&chain.paused))),
        baseTokenCall::SELECTOR => {
            let base = chain.base.filter(|(book, _)| *book == to).map(|(_, base)| base);
            baseTokenCall::abi_encode_returns(&base.unwrap_or_else(|| num(&m["base"])))
        }
        quoteTokenCall::SELECTOR => quoteTokenCall::abi_encode_returns(&num(&m["quote"])),
        getMarketParamsCall::SELECTOR => {
            let p = &m["params"];
            getMarketParamsCall::abi_encode_returns(&getMarketParamsReturn {
                pricePrecision: num(&p[0]),
                sizePrecision: num(&p[1]),
                tickSize: num(&p[2]),
                minQuoteNotional: num(&p[3]),
                maxQuoteNotional: num(&p[4]),
                takerFeePps: num(&p[5]),
                makerFeePps: num(&p[6]),
            })
        }
        _ => return refuse(format!("no recorded call {selector:02x?}")),
    }))
}

async fn node(chain: Chain) -> Stub {
    let fx = fixture();
    Stub::start(move |method, params| answer(&fx, &chain, method, params)).await
}

async fn discover(kuru: &Kuru, stub: &Stub) -> Result<(), VenueError> {
    kuru.discover(&ChainCx { rpc: &stub.rpc(), registry: Registry::get() }).await
}

/// The recorded mids; each base's USD is its mid (USDC at $1).
struct Mids(HashMap<String, f64>);

impl Mids {
    fn recorded() -> Self {
        let fx = fixture();
        let books = fx["books"].as_array().unwrap();
        Self(books.iter().map(|b| (b["market"].as_str().unwrap().into(), b["mid"].as_f64().unwrap())).collect())
    }
}

impl Pricer for Mids {
    fn usd_per_token(&self, key: &str) -> f64 {
        self.pair_mid(match key {
            "WMON" => "MON/USDC",
            "WETH" => "ETH/USDC",
            "CBBTC" => "cbBTC/USDC",
            "XAUT0" => "XAUt/USDC",
            _ => return 0.0,
        })
    }
    fn usd_for_token(&self, _: &str, _: f64) -> f64 {
        0.0
    }
    fn pair_mid(&self, market: &str) -> f64 {
        self.0.get(market).copied().unwrap_or(0.0)
    }
}

async fn quote(
    kuru: &Kuru,
    exec: &dyn CallExecutor,
    pricer: &dyn Pricer,
    sizes: &[f64],
) -> Result<Vec<QuoteRow>, VenueError> {
    let block = BlockRef { number: 1, id: [0; 32], hash: HASH };
    kuru.quote(&QuoteCx { exec, registry: Registry::get(), pricer, block }, sizes).await
}

fn bps(a: f64, b: f64) -> f64 {
    (a / b - 1.0).abs() * 1e4
}

#[tokio::test]
async fn every_known_book_resolves_to_its_registered_pair_at_the_live_fee() {
    let (kuru, stub) = (Kuru::default(), node(Chain::default()).await);
    discover(&kuru, &stub).await.unwrap();
    let pairs = ["MON", "ETH", "cbBTC", "XAUt", "SPYx", "QQQx", "EWYx", "NVDAx", "TSLAx", "ANTx"];
    assert_eq!(kuru.markets(), pairs.map(|b| format!("{b}/USDC")));
    let books = kuru.books();
    assert!(books.iter().all(|b| b.open && b.fee_bps == 4.5), "4500 of 10,000,000 is 4.5 bps");
    // MON is the native token on the book and WMON to the pricer.
    let of = |m: &str| books.iter().find(|b| b.market == m).unwrap().clone();
    assert_eq!((of("MON/USDC").base_tok.as_str(), of("cbBTC/USDC").base_tok.as_str()), ("WMON", "CBBTC"));
    assert_eq!((of("cbBTC/USDC").price_precision, of("cbBTC/USDC").size_precision), (1e3, 1e8));
}

/// Quotes spend and receive exactly what the contract says a swap would: the
/// recorded `estimateSwap` answers, walked across several levels at $2,500.
#[tokio::test]
async fn quotes_match_the_contracts_own_estimates() {
    let (kuru, stub) = (Kuru::default(), node(Chain::default()).await);
    discover(&kuru, &stub).await.unwrap();
    let rows = quote(&kuru, &stub.exec(), &Mids::recorded(), &[100.0, 1_000.0, 2_500.0]).await.unwrap();
    let fx = fixture();
    let mut checked = 0;
    for b in fx["books"].as_array().unwrap() {
        let (unit, mid) = (10f64.powi(b["baseDecimals"].as_i64().unwrap() as i32), b["mid"].as_f64().unwrap());
        let px_precision = kuru.books().iter().find(|k| json!(k.market) == b["market"]).unwrap().price_precision;
        for e in b["estimates"].as_array().unwrap() {
            let size = e["usd"].as_f64().unwrap();
            let row = rows.iter().find(|r| json!(r.market) == b["market"] && r.size_usd == size).unwrap();
            let amount = |side: &str, k: &str| num::<f64>(&e[side][k]);
            let ask = (amount("buy", "used") / 1e6) / (amount("buy", "out") / unit);
            let bid = (amount("sell", "out") / 1e6) / (amount("sell", "used") / unit);
            let at = format!("{} ${size}", row.market);
            // Rounding is all that is left: raw units, and on a sell the contract floors
            // each fill's quote to 1 / pricePrecision USDC ($0.001 on cbBTC) first, over
            // 4 levels at most.
            let slack = 4.0 / px_precision / size * 1e4 + 1e-3;
            assert!(bps(row.ask_px, ask) < 1e-3, "{at}: ask {} vs {ask}", row.ask_px);
            assert!(bps(row.bid_px, bid) < slack, "{at}: bid {} vs {bid}", row.bid_px);
            assert!((row.ask_bps - (ask / mid - 1.0) * 1e4).abs() < 2.0 * slack, "{at}");
            assert!((row.spread_bps - (row.ask_bps - row.bid_bps)).abs() < 1e-6, "{at}");
            assert_eq!((row.filled_full, row.one_sided, row.fee_bps), (true, None, 4.5), "{at}");
            checked += 1;
        }
    }
    assert_eq!((checked, rows.len()), (12, 12));
}

/// Past the real depth are far-tick stubs (MON asks up to $9.9999, bids at
/// $0.000001): the rest of the size doesn't fill, it isn't filled there.
#[tokio::test]
async fn a_size_past_the_real_depth_is_a_partial_never_a_stub_fill() {
    let (kuru, stub) = (Kuru::default(), node(Chain::default()).await);
    discover(&kuru, &stub).await.unwrap();
    let rows = quote(&kuru, &stub.exec(), &Mids::recorded(), &[100_000.0]).await.unwrap();
    assert_eq!(rows.len(), 4);
    for r in rows {
        assert!(!r.filled_full && r.one_sided.is_none(), "{}", r.market);
        assert!(r.ask_bps > 0.0 && r.ask_bps < 2_005.0, "{} ask {}", r.market, r.ask_bps);
        assert!(r.bid_bps < 0.0 && r.bid_bps > -2_005.0, "{} bid {}", r.market, r.bid_bps);
    }
}

#[tokio::test]
async fn one_pinned_call_per_priced_book_whatever_the_sizes() {
    let (kuru, stub) = (Kuru::default(), node(Chain::default()).await);
    discover(&kuru, &stub).await.unwrap();
    let before = stub.seen().len();
    let depth: Vec<f64> = (0..25).map(|i| 100.0 * 10f64.powf(f64::from(i) / 6.0)).collect();
    let rows = quote(&kuru, &stub.exec(), &Mids::recorded(), &depth).await.unwrap();
    assert_eq!(rows.len(), 4 * 25);
    let seen = stub.seen()[before..].to_vec();
    assert_eq!(seen.len(), 4, "the six books with no reference aren't read");
    assert!(seen.iter().all(|s| s.params[1] == pinned_to(HASH) && s.params[0]["gas"] == json!("0x7a1200")));
}

/// ANTx's real registration log, pointed at a book that isn't seeded.
fn registration_of(book: Address) -> Value {
    let mut log = fixture()["registration"].clone();
    log["topics"][1] = json!(format!("0x{:0>64}", book.to_string().trim_start_matches("0x").to_lowercase()));
    log
}

const NEW_BOOK: Address = Address::repeat_byte(0x77);

fn recorded_book(market: &str) -> Address {
    let fx = fixture();
    let b = fx["books"].as_array().unwrap().iter().find(|b| b["market"] == market).unwrap().clone();
    num(&b["orderBook"])
}

fn wbtc() -> Address {
    Address::from(Registry::get().tokens["WBTC"].address_bytes())
}

#[tokio::test]
async fn a_book_registered_lately_is_found_through_either_log_range() {
    for max_range in [None, Some(100)] {
        // Its base is WBTC, which no seeded book trades.
        let chain = Chain {
            logs: vec![registration_of(NEW_BOOK)],
            max_range,
            alias: Some((NEW_BOOK, recorded_book("cbBTC/USDC"))),
            base: Some((NEW_BOOK, wbtc())),
            ..Chain::default()
        };
        let (kuru, stub) = (Kuru::default(), node(chain).await);
        discover(&kuru, &stub).await.unwrap();
        discover(&kuru, &stub).await.unwrap();
        let books = kuru.books();
        assert_eq!(books.len(), 11, "found once, over a range cap of {max_range:?}");
        assert_eq!((books[10].address, books[10].market.as_str()), (NEW_BOOK, "BTC/USDC"));
    }
}

#[tokio::test]
async fn a_book_neither_vouched_for_nor_registered_is_never_quoted() {
    let alias = Some((NEW_BOOK, recorded_book("cbBTC/USDC")));
    let logs = vec![registration_of(NEW_BOOK)];
    for chain in [
        // AccountCore, which settles it, doesn't know the book.
        Chain { base: Some((NEW_BOOK, wbtc())), unverified: Some(NEW_BOOK), ..Chain::default() },
        // Its base isn't in the registry.
        Chain { base: Some((NEW_BOOK, Address::repeat_byte(0x99))), ..Chain::default() },
    ] {
        let (kuru, stub) = (Kuru::default(), node(Chain { logs: logs.clone(), alias, ..chain }).await);
        discover(&kuru, &stub).await.unwrap();
        assert_eq!(kuru.books().len(), 10);
    }
}

#[tokio::test]
async fn unreadable_logs_leave_the_known_books() {
    let (kuru, stub) = (Kuru::default(), node(Chain { logs_down: true, ..Chain::default() }).await);
    discover(&kuru, &stub).await.unwrap();
    assert_eq!(kuru.books().len(), 10);
}

/// Discovery merges: a paused book stops quoting and comes back, one that
/// can't be read keeps what was known of it, and neither is dropped.
#[tokio::test]
async fn a_paused_book_isnt_quoted_and_an_unreadable_one_still_is() {
    let (paused, failing) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
    let (mon, eth) = (recorded_book("MON/USDC"), recorded_book("ETH/USDC"));
    let chain =
        Chain { paused: Some((mon, paused.clone())), failing: Some((eth, failing.clone())), ..Chain::default() };
    let (kuru, stub) = (Kuru::default(), node(chain).await);
    discover(&kuru, &stub).await.unwrap();
    let listed = kuru.markets();
    paused.store(true, Ordering::SeqCst);
    failing.store(true, Ordering::SeqCst);
    discover(&kuru, &stub).await.unwrap();
    failing.store(false, Ordering::SeqCst);
    let quoted = |rows: Vec<QuoteRow>| rows.into_iter().map(|r| r.market).collect::<Vec<_>>();
    let rows = quote(&kuru, &stub.exec(), &Mids::recorded(), &[100.0]).await.unwrap();
    assert_eq!(quoted(rows), ["ETH/USDC", "cbBTC/USDC", "XAUt/USDC"]);
    assert_eq!(kuru.markets(), listed);
    paused.store(false, Ordering::SeqCst);
    discover(&kuru, &stub).await.unwrap();
    let rows = quote(&kuru, &stub.exec(), &Mids::recorded(), &[100.0]).await.unwrap();
    assert_eq!(quoted(rows), ["MON/USDC", "ETH/USDC", "cbBTC/USDC", "XAUt/USDC"]);
}

#[tokio::test]
async fn discovery_that_reads_no_book_fails_so_it_is_retried() {
    let stub = Stub::start(|method, _| match method {
        "eth_blockNumber" => Ok(json!("0x7f32000")),
        "eth_getLogs" => Ok(json!([])),
        _ => Err(json!({ "code": -32000, "message": "busy" })),
    })
    .await;
    let kuru = Kuru::default();
    assert!(matches!(discover(&kuru, &stub).await, Err(VenueError::Chain(_))));
    assert_eq!(kuru.markets(), Vec::<String>::new());
}

#[tokio::test]
async fn every_book_failing_is_an_outage_and_one_is_not() {
    let (kuru, stub) = (Kuru::default(), node(Chain::default()).await);
    discover(&kuru, &stub).await.unwrap();
    let down = Stub::start(|_, _| Err(json!({ "code": 3, "message": "execution reverted", "data": "0x" }))).await;
    let err = quote(&kuru, &down.exec(), &Mids::recorded(), &[100.0]).await.unwrap_err();
    let VenueError::Chain(msg) = err else { panic!("{err:?}") };
    assert!(msg.starts_with("Kuru v2 quotes unavailable — all 4 legs failed"), "{msg}");

    let mon = Some((recorded_book("MON/USDC"), Arc::new(AtomicBool::new(true))));
    let one = node(Chain { failing: mon, ..Chain::default() }).await;
    let rows = quote(&kuru, &one.exec(), &Mids::recorded(), &[100.0]).await.unwrap();
    assert_eq!(rows.len(), 3);
}

/// The mirror can't answer yet: the block is missed, no book is blamed.
#[tokio::test]
async fn a_batch_the_executor_cant_answer_is_not_an_outage() {
    struct Warming;
    #[async_trait]
    impl CallExecutor for Warming {
        async fn call_batch(&self, _: &[CallSpec], _: BlockRef) -> Result<Vec<CallOutcome>, VenueError> {
            Err(VenueError::NotReady("state mirror warming".into()))
        }
        async fn storage_batch(
            &self,
            _: &[([u8; 20], [u8; 32])],
            _: BlockRef,
        ) -> Result<Vec<Result<[u8; 32], String>>, VenueError> {
            unreachable!()
        }
        fn label(&self) -> &str {
            "warming"
        }
    }
    let (kuru, stub) = (Kuru::default(), node(Chain::default()).await);
    discover(&kuru, &stub).await.unwrap();
    let err = quote(&kuru, &Warming, &Mids::recorded(), &[100.0]).await.unwrap_err().to_string();
    assert!(err.contains("state mirror warming") && !err.contains("quotes unavailable"), "{err}");
    assert!(kuru.books().iter().all(|b| b.open));
}

#[test]
fn a_quote_only_baseline_that_is_on_by_default() {
    let m = meta();
    assert_eq!((m.id.as_str(), m.name.as_str()), ("kuru-v2", "Kuru v2"));
    assert_eq!((m.kind, m.role, m.default_on), (VenueKind::Clob, VenueRole::Baseline, Some(true)));
    assert_eq!(Kuru::default().watch().unwrap(), WatchSet::default());
}
