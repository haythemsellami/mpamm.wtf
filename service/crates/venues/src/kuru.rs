//! Kuru Spot v2: a fully on-chain order book, quoted as a standard-DEX
//! baseline that is on by default (`role: Baseline`, `default_on`).
//! Quote-only: no trades, no volume, no markouts, so it watches nothing.
//!
//!   SpotRouter.SpotMarketRegistered(…)  → a new book's address
//!   OrderBook.getMarketParams()         → price and size scaling, taker fee
//!   AccountCore.effectiveSpotTakerFeePps(0, fee)
//!                                       → what an account with no tier pays
//!
//! Discovery: the router keeps no list of its books and the node keeps about
//! 17 h of logs, so the books known when this was written are seeded, and the
//! router's recent registrations are read for newer ones. Either way a book
//! is quoted only while the router and AccountCore both vouch for it and it
//! is active. One found in a log is forgotten at a restart after its log has
//! aged out: add it to `KNOWN_BOOKS`.
//!
//! Quotes: one `getL2Book(60)` per book (0.24–0.88M gas on 2026-12-23), both
//! sides walked within ±2000 bps of the pair mid, the taker fee on top. The
//! view already merges resting orders with the passive bands, caps stale
//! orders at what a taker could fill, and pads each side with zeros past its
//! last level (34 levels at the deepest). It is walked here rather than asked
//! through `estimateSwap` because that takes no worst price: past the real
//! depth it fills against far-tick stubs (a MON ask at $9.9999, bids at
//! $0.000001) and calls it an execution.

use alloy_primitives::{address, aliases::U40, Address, B256, U256};
use alloy_sol_types::{sol, SolEvent};
use async_trait::async_trait;
use mpamm_chain::{parse_b32, quantity, Rpc, BATCH};
use mpamm_core::{ChainCx, DecodeCx, FinalBlock, QuoteCx, Venue, VenueError};
use mpamm_registry::{parse_address, Registry};
use mpamm_ring::WatchSet;
use mpamm_types::{Fill, QuoteRow, ThemeColor, VenueKind, VenueMeta, VenueRole};
use parking_lot::RwLock;
use serde_json::{json, Value};

use crate::{
    chain::{call_many, quote_many, At},
    quote_health,
    util::{to_addr, to_f64, token_addr, token_keys_for_pair},
};

pub const ID: &str = "kuru-v2";

/// Kuru Spot v2 on Monad (docs.kuru.io → Deployments → Mainnet), proxies.
pub const SPOT_ROUTER: Address = address!("bddf3556701b7ecca5d69416cffd7f86d37e52b3");
pub const ACCOUNT_CORE: Address = address!("264123a9b96cc1193944cc25c188f1bd3dfa670e");

/// The books live on 2026-12-23, all quoted in USDC.
#[rustfmt::skip]
pub const KNOWN_BOOKS: [Address; 10] = [
    address!("c9de998e272d59a19cea3783c8dd44f87a86405d"), // MON (native)
    address!("8121ee960066e4344a213f9ac7502395502aee7a"), // WETH
    address!("ae8e0cf4a9ff696b5f6ec0b1339200eb4c09e422"), // cbBTC
    address!("9d29630ae2dcf02cb0cf05e17f45d95f01f15798"), // XAUt0
    address!("bb180c8b6d3ee0b4316b224c53b80dc4e354d24f"), // SPYx
    address!("edf008258139ee23cf2bdb9c360f69131dc72708"), // QQQx
    address!("ed3727e833200c849fbd18e15ed0d091c9b0f3af"), // EWYx
    address!("f3fb2ec6ffb2a24506769bfaa3ad9b1eeb7d41eb"), // NVDAx
    address!("f884c7631a7150f28c139a3a9f8b669258b5b285"), // TSLAx
    address!("f2f7aa2d909af0791cb32e1fabae84aa3ffd834a"), // ANTx
];

sol! {
    event SpotMarketRegistered(address indexed orderBook, address indexed baseToken, address indexed quoteToken, address operator, uint96 sizePrecision, uint32 pricePrecision, uint96 minQuoteNotional, uint32 tickSize, uint32 passiveSpreadTicks, uint8 quoteTokenDecimals, uint256 takerFeePps, uint256 makerFeePps);
    function verifiedSpotMarket(address market) view returns (bool);
    function verifiedSpotOrderBook(address market) view returns (bool);
    function effectiveSpotTakerFeePps(uint40 accountId, uint256 marketTakerFeePps) view returns (uint32);
    function marketState() view returns (uint8);
    function baseToken() view returns (address);
    function quoteToken() view returns (address);
    function getMarketParams() view returns (uint32 pricePrecision, uint96 sizePrecision, uint32 tickSize, uint96 minQuoteNotional, uint96 maxQuoteNotional, uint256 takerFeePps, uint256 makerFeePps);
    // Each side best level first: raw price / pricePrecision is quote per
    // base, raw size / sizePrecision whole base.
    function getL2Book(uint256 levels) view returns (uint32[] bidPrices, uint96[] bidSizes, uint32[] askPrices, uint96[] askSizes);
}

/// `marketState()` of a book that takes orders.
const ACTIVE: u8 = 0;

/// Fees are parts of 10,000,000: 1,000 of them to a basis point.
const PPS_PER_BPS: f64 = 1_000.0;

/// Levels asked per side.
pub const BOOK_LEVELS: u64 = 60;

/// Per-side sanity band (bps from the pair mid), as Hanji's: a level beyond
/// it is a stub, not comparable liquidity.
const PER_SIDE_BAND_BPS: f64 = 2_000.0;

/// Blocks of router logs each discovery reads (~50 min): several of its
/// 10-minute rounds, so a round that fails costs nothing.
const LOG_LOOKBACK: u64 = 10_000;

/// Blocks per `eth_getLogs`: the node's, then the public RPC's cap.
const LOG_WINDOWS: [u64; 2] = [1_000, 100];

pub fn meta() -> VenueMeta {
    VenueMeta {
        id: ID.into(),
        name: "Kuru v2".into(),
        // Indigo on light, lime on dark: the farthest from every venue and
        // exchange colour, the UI accents and bid/ask under protan, deutan
        // and tritan simulation (OKLab ΔE ≥ 14 and ≥ 8). One hue for both
        // themes would collide with the dark accent or Uniswap's olive.
        color: ThemeColor { light: "#1E0B4B".into(), dark: "#97FF52".into() },
        kind: VenueKind::Clob,
        role: VenueRole::Baseline,
        taker: None,
        taker_bps: None,
        since_utc: None,
        quote_note: None,
        default_on: Some(true),
    }
}

/// An order book on a registered pair.
#[derive(Debug, Clone, PartialEq)]
pub struct Book {
    pub market: String,
    pub address: Address,
    /// Registry token key the base is sized with.
    pub base_tok: String,
    pub price_precision: f64,
    pub size_precision: f64,
    pub fee_bps: f64,
    /// Verified and active at the last discovery that could read it.
    pub open: bool,
}

/// The registered pair a book trades, and its base's token key. Native MON
/// is the registry's WMON.
fn pair_for(registry: &Registry, base: Address, quote: Address) -> Option<(String, String)> {
    let native = parse_address(&registry.native_mon)?;
    let wmon = parse_address(&registry.wmon)?;
    let [base, quote] = [base, quote].map(|t| if to_addr(t) == native { wmon } else { to_addr(t) });
    registry.pairs.iter().find_map(|p| {
        let (b, q) = token_keys_for_pair(registry, p)?;
        let trades = token_addr(registry, b) == Some(base) && token_addr(registry, q) == Some(quote);
        trades.then(|| (p.symbol.clone(), b.to_string()))
    })
}

/// The books the router registered lately, from its logs.
async fn registered_lately(rpc: &Rpc) -> Result<Vec<Address>, VenueError> {
    let fail = |e: String| VenueError::Chain(format!("Kuru v2 registrations: {e}"));
    let head = rpc.block_number().await.map_err(|e| fail(e.to_string()))?;
    let from = head.saturating_sub(LOG_LOOKBACK);
    'window: for window in LOG_WINDOWS {
        let calls: Vec<(&str, Value)> = (from..=head)
            .step_by(window as usize)
            .map(|start| {
                let filter = json!({
                    "fromBlock": quantity(start),
                    "toBlock": quantity((start + window - 1).min(head)),
                    "address": SPOT_ROUTER.to_string(),
                    "topics": [SpotMarketRegistered::SIGNATURE_HASH.to_string()],
                });
                ("eth_getLogs", json!([filter]))
            })
            .collect();
        let mut found = Vec::new();
        for chunk in calls.chunks(BATCH) {
            for answer in rpc.batch(chunk).await.map_err(|e| fail(e.to_string()))? {
                let logs = match answer {
                    Ok(logs) => logs,
                    Err(e) if e.to_string().contains("range") && window != LOG_WINDOWS[1] => continue 'window,
                    Err(e) => return Err(fail(e.to_string())),
                };
                let logs = logs.as_array().ok_or_else(|| fail("eth_getLogs answer".into()))?;
                found.extend(
                    logs.iter().filter_map(|l| parse_b32(&l["topics"][1])).map(|t| Address::from_word(B256::from(t))),
                );
            }
        }
        return Ok(found);
    }
    unreachable!("the last window returns")
}

/// What discovery reads of one candidate.
struct Candidate {
    address: Address,
    open: bool,
    base: Address,
    quote: Address,
    params: getMarketParamsReturn,
}

async fn read_candidates(rpc: &Rpc, books: &[Address]) -> Result<Vec<Result<Candidate, VenueError>>, VenueError> {
    let at = At::Latest;
    let on = |to: Address| books.iter().map(move |b| (to, *b));
    let router: Vec<_> = on(SPOT_ROUTER).map(|(to, market)| (to, verifiedSpotMarketCall { market })).collect();
    let core: Vec<_> = on(ACCOUNT_CORE).map(|(to, market)| (to, verifiedSpotOrderBookCall { market })).collect();
    let states: Vec<_> = books.iter().map(|b| (*b, marketStateCall {})).collect();
    let bases: Vec<_> = books.iter().map(|b| (*b, baseTokenCall {})).collect();
    let quotes: Vec<_> = books.iter().map(|b| (*b, quoteTokenCall {})).collect();
    let params: Vec<_> = books.iter().map(|b| (*b, getMarketParamsCall {})).collect();
    let router = call_many(rpc, &router, at).await?;
    let core = call_many(rpc, &core, at).await?;
    let states = call_many(rpc, &states, at).await?;
    let bases = call_many(rpc, &bases, at).await?;
    let quotes = call_many(rpc, &quotes, at).await?;
    let params = call_many(rpc, &params, at).await?;
    let columns = router.into_iter().zip(core).zip(states).zip(bases).zip(quotes).zip(params);
    let read = |(address, (((((router, core), state), base), quote), params)): (&Address, _)| {
        let open = router? && core? && state? == ACTIVE;
        Ok(Candidate { address: *address, open, base: base?, quote: quote?, params: params? })
    };
    Ok(books.iter().zip(columns).map(read).collect())
}

#[derive(Default)]
pub struct Kuru {
    /// In the order they were found, the seeds first.
    books: RwLock<Vec<Book>>,
}

impl Kuru {
    /// The book quoted for each registered pair, in the registry's order: a
    /// redeployed market's new book takes over once the old one closes.
    fn quoted(&self, registry: &Registry) -> Vec<Book> {
        let books = self.books.read();
        registry.pairs.iter().filter_map(|p| books.iter().find(|b| b.open && b.market == p.symbol).cloned()).collect()
    }

    /// Every book found so far (tests and tools).
    pub fn books(&self) -> Vec<Book> {
        self.books.read().clone()
    }
}

/// One side of a book walked for `base_needed`: the VWAP of what filled
/// (0 when nothing did) and whether it filled all but 0.1%.
struct Walk {
    vwap: f64,
    filled_full: bool,
}

/// `levels` are (quote per base, whole base), best first; the zeros past the
/// last one are out of band like any stub.
fn walk(levels: impl Iterator<Item = (f64, f64)>, px_mid: f64, base_needed: f64) -> Walk {
    let (mut remaining, mut cost) = (base_needed, 0.0);
    for (px, base) in levels {
        if remaining <= 0.0 {
            break;
        }
        // NaN is never in band.
        let in_band = (px / px_mid - 1.0).abs() * 1e4 <= PER_SIDE_BAND_BPS;
        if !in_band {
            continue;
        }
        let take = base.min(remaining);
        cost += take * px;
        remaining -= take;
    }
    let filled = base_needed - remaining;
    Walk { vwap: if filled > 0.0 { cost / filled } else { 0.0 }, filled_full: remaining <= base_needed * 0.001 }
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

#[async_trait]
impl Venue for Kuru {
    fn id(&self) -> &str {
        ID
    }

    fn meta(&self) -> Vec<VenueMeta> {
        vec![meta()]
    }

    /// Reads the seeds, the books found before and the ones registered
    /// lately. Merges: a book that can't be read keeps what was known of it,
    /// and one paused or no longer vouched for stays listed, unquoted.
    async fn discover(&self, cx: &ChainCx<'_>) -> Result<(), VenueError> {
        let mut candidates = KNOWN_BOOKS.to_vec();
        candidates.extend(self.books.read().iter().map(|b| b.address));
        match registered_lately(cx.rpc).await {
            Ok(found) => candidates.extend(found),
            // The books already known don't depend on it.
            Err(e) => tracing::warn!(target: "venues", "{e}"),
        }
        let mut seen = std::collections::HashSet::new();
        candidates.retain(|a| seen.insert(*a));

        let read = read_candidates(cx.rpc, &candidates).await?;
        // Account 0 has no tier: the rate anyone pays.
        let fees: Vec<_> = read
            .iter()
            .flatten()
            .map(|c| {
                let call =
                    effectiveSpotTakerFeePpsCall { accountId: U40::ZERO, marketTakerFeePps: c.params.takerFeePps };
                (ACCOUNT_CORE, call)
            })
            .collect();
        let mut fees = call_many(cx.rpc, &fees, At::Latest).await?.into_iter();

        let mut failed = None;
        let mut books = self.books.write();
        for (address, c) in candidates.iter().zip(read) {
            let (c, fee) = match c.and_then(|c| Ok((c, fees.next().expect("one per book read")?))) {
                Ok(read) => read,
                Err(e) => {
                    tracing::warn!(target: "venues", "Kuru v2: book {address} unread: {e}");
                    failed = Some(e);
                    continue;
                }
            };
            let known = books.iter().position(|b| b.address == c.address);
            if !c.open {
                if let Some(i) = known {
                    books[i].open = false;
                }
                continue;
            }
            // Every price and size is divided by these.
            if c.params.pricePrecision == 0 || c.params.sizePrecision.is_zero() {
                tracing::warn!(target: "venues", "Kuru v2: book {address} reports a zero precision — skipped");
                continue;
            }
            let Some((market, base_tok)) = pair_for(cx.registry, c.base, c.quote) else {
                tracing::debug!(target: "venues", "Kuru v2: book {address} trades no registered pair — skipped");
                continue;
            };
            let book = Book {
                market,
                address: c.address,
                base_tok,
                price_precision: f64::from(c.params.pricePrecision),
                size_precision: to_f64(U256::from(c.params.sizePrecision)),
                fee_bps: f64::from(fee) / PPS_PER_BPS,
                open: true,
            };
            match known {
                Some(i) => books[i] = book,
                None => {
                    if !KNOWN_BOOKS.contains(address) {
                        tracing::info!(target: "venues", "Kuru v2: new book {address} ({}) — add it to KNOWN_BOOKS", book.market);
                    }
                    books.push(book);
                }
            }
        }
        // Nothing to quote because the reads failed: discovery is retried.
        if let (true, Some(e)) = (books.is_empty(), failed) {
            return Err(e);
        }
        let open = books.iter().filter(|b| b.open).count();
        let fee = books.iter().find(|b| b.open).map_or("?".to_string(), |b| b.fee_bps.to_string());
        tracing::info!(target: "venues", "Kuru v2: {open} open book(s), taker fee {fee}bps");
        Ok(())
    }

    /// Quote-only: nothing to copy out of the ring, ever.
    fn watch(&self) -> Result<WatchSet, VenueError> {
        Ok(WatchSet::default())
    }

    fn decode(&self, _cx: &DecodeCx<'_>, _block: &FinalBlock) -> Result<Vec<Fill>, VenueError> {
        Ok(Vec::new())
    }

    /// Each priced book read once, both sides walked per size: buying the
    /// base consumes asks, selling it consumes bids. The fee is on the quote
    /// leg either way.
    async fn quote(&self, cx: &QuoteCx<'_>, sizes_usd: &[f64]) -> Result<Vec<QuoteRow>, VenueError> {
        // A book with no mid (cold, or not this job's), or whose base has no
        // USD to size with, can't make a row: not read.
        let books: Vec<(Book, f64)> = self
            .quoted(cx.registry)
            .into_iter()
            .filter_map(|b| {
                let mid = cx.pricer.pair_mid(&b.market);
                let sized = cx.pricer.usd_per_token(&b.base_tok) > 0.0;
                (mid > 0.0 && sized).then_some((b, mid))
            })
            .collect();
        if books.is_empty() {
            return Ok(Vec::new());
        }
        let calls: Vec<_> =
            books.iter().map(|(b, _)| (b.address, getL2BookCall { levels: U256::from(BOOK_LEVELS) })).collect();
        // A batch the executor can't answer yet leaves here: no book failed.
        let res = quote_many(cx.exec, &calls, cx.block).await?;
        quote_health::check_outage(&meta().name, &res)?;
        let ts = now_ms();
        let mut rows = Vec::new();
        for ((b, px_mid), r) in books.iter().zip(res) {
            let Ok(l2) = r else { continue };
            let scaled =
                |(p, s): (&u32, &_)| (f64::from(*p) / b.price_precision, to_f64(U256::from(*s)) / b.size_precision);
            let fee = b.fee_bps / 1e4;
            for &size in sizes_usd {
                let base_needed = cx.pricer.token_for_usd(&b.base_tok, size);
                if base_needed <= 0.0 {
                    continue;
                }
                let buy = walk(l2.askPrices.iter().zip(&l2.askSizes).map(scaled), *px_mid, base_needed);
                let sell = walk(l2.bidPrices.iter().zip(&l2.bidSizes).map(scaled), *px_mid, base_needed);
                let (has_ask, has_bid) = (buy.vwap > 0.0, sell.vwap > 0.0);
                if !has_ask && !has_bid {
                    continue;
                }
                let ask_px = buy.vwap * (1.0 + fee);
                let bid_px = sell.vwap * (1.0 - fee);
                rows.push(QuoteRow {
                    venue_id: ID.into(),
                    market: b.market.clone(),
                    size_usd: size,
                    bid_bps: if has_bid { (bid_px / px_mid - 1.0) * 1e4 } else { 0.0 },
                    ask_bps: if has_ask { (ask_px / px_mid - 1.0) * 1e4 } else { 0.0 },
                    bid_px,
                    ask_px,
                    spread_bps: if has_ask && has_bid { ((ask_px - bid_px) / px_mid) * 1e4 } else { 0.0 },
                    filled_full: (!has_ask || buy.filled_full) && (!has_bid || sell.filled_full),
                    one_sided: if has_ask && has_bid { None } else { Some(true) },
                    fee_bps: b.fee_bps,
                    cex_ask_bps: None,
                    cex_bid_bps: None,
                    ts,
                });
            }
        }
        Ok(rows)
    }

    fn markets(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for b in self.books.read().iter() {
            if !out.contains(&b.market) {
                out.push(b.market.clone());
            }
        }
        out
    }
}
