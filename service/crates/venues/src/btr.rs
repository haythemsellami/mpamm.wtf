//! BTR, ported from server/src/venues/btr.ts: an oracle-priced multi-asset
//! pool (BTR's "AIMM"). Every listed asset sits in one book; any two of them
//! swap in one call and emit one `Swapped`, a spoke-to-spoke swap included.
//!
//!   pool.getSwapQuote(in, out, amountIn) → the executable, fee-inclusive
//!                                          exact-in quote (`amountOut` is what
//!                                          a swap pays)
//!   pool.getAsset(t) / getRiskFlags(t)   → listing, decimals, swap-enabled bit
//!   pool.storageVersion()                → which bit that is (v14 moved it)
//!   pool.Swapped(…)                      → the trade (amounts = in | out << 128)
//!   pool.Swap14(w0..w5)                  → the trade from v14 on: legs by id
//!                                          (w0), amounts in w2, recipient w1
//!
//! Two pools, one venue: pool v2 (2026-11-13) replaced a proxy from the same
//! deployer that emitted the same `Swapped` (2026-10-02 → 11-10). Both sit in
//! one watch entry with the same decode: that history is the venue's.
//!
//! Pool v14 (block 128,886,293, 2026-12-08 02:09:50Z) emits `Swap14`, which
//! names its legs by id. The token behind an id is a word in the pool's own
//! storage, read in `prepare` at the block's parent (its start state), never
//! taken from a table kept here; a `LegsRetiered` earlier in the same block
//! moves an id before a later swap reads it (server/src/venues/btr-legs.ts).
//!
//! The decode table is static: a swap names both tokens, so it maps to the
//! first registered pair of those two tokens (either way round) whatever the
//! pool lists. A pair that is not registered maps to nothing and is dropped.
//! Discovery only decides what is quotable.
//!
//! Quotes: pool v2 only (the retired pool's quotes revert), every leg in one
//! batch at ~120k gas each. `getSwapQuote` does not depend on the sender, but
//! while a leg is SWAP_GATED only senders on the pool's swap gate can execute
//! it: the price is executable through them. A quote the pool cannot honour
//! (past a coverage cap, a halted leg, a stale mark) REVERTS rather than
//! filling partly, so a surviving side is the full size and a size past the
//! caps has no row.
//!
//! USD: a stable-quoted pair's stable leg; a crypto-quoted pair is valued off
//! the pricer's quote leg, else its base leg, else the block holds (no
//! price is not a zero).
//!
//! LP PnL (`lp_pnl_usd`): every leg's LP shares are worth `liquidityIndex`
//! (WAD, 1e18 at listing, `getAsset` word 4) of the leg's token each, and
//! deposits and withdrawals mint and burn shares at that index without
//! moving it. A day's PnL is Σ legs supply(open) × (index(close) −
//! index(open)) at the close's price, both read at the first block of each
//! UTC midnight: LP shares only (`lpToken.totalSupply`; treasury shares are
//! left out), and shares minted or burned during the day are counted at the
//! open's supply. A terminal write-down (index → 0) books as a loss.
//! ponytail: not flow-adjusted; the exact term Σ ±shares × (index(close) −
//! index at the mint/burn) needs the day's LP Transfer logs. While the index
//! only rises within the day, the error is at most the day's gross minted +
//! burned shares × the day's index change (gross flow / open supply, as a
//! share of the leg's PnL). Upgrade path: add the Transfer term.
//! Legs off the registry are left out, so the sum is partial until the
//! registry lists them. A registered leg whose value moved but has no price
//! yet (feeds still warming up after a start) fails the day so it is retried,
//! never stored without that leg.
//!
//! Gas: BTR's keeper pushes marks (no logs) to each proxy's IMPLEMENTATION,
//! never the proxy, so every implementation either proxy has run is a
//! destination. An `Upgraded` to any other implementation is announced: the
//! ABIs here were checked against these only.
//!
//! Attribution: takers call a pool directly. BTR's Router (it also routes
//! through other venues) and its coop-arb executors ("BTR Coop", searchers,
//! the six retired ones included) are the shared attribution tables' (ROUTER
//! and MEV), not entry points of this venue, as today.

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::OnceLock,
};

use alloy_primitives::{address, Address, U256};
use async_trait::async_trait;
use mpamm_core::{
    ChainCx, DayCx, DecodeCx, EntryPoint, FinalBlock, GasSources, HistoryRevision, QuoteCx, RevisionSource, Venue,
    VenueError,
};
use mpamm_registry::{parse_address, Registry};
use mpamm_ring::{Addr, TopicFilter, WatchSet};
use mpamm_types::{Fill, FillCategory, QuoteRow, Side, ThemeColor, VenueKind, VenueMeta, VenueRole};
use parking_lot::{Mutex, RwLock};
use serde_json::json;

use crate::{
    chain::{call, call_many, quote_many, At},
    logs, quote_health,
    util::{
        addr_hex, b32_hex, fill_id, from_addr, from_units, positive, short_hex, to_addr, to_f64, to_units,
        token_keys_for_pair,
    },
};

pub const ID: &str = "btr";
/// Pool v2 proxy (ERC-1967): the only pool quoted.
pub const POOL: Address = address!("bbbbbbbd7060b1ced79c381ead40d73fcb9ae0c6");
/// The proxy pool v2 replaced (Swapped from block 109,894,457 to
/// 120,916,325). Decode-only: its trades are the venue's history.
pub const RETIRED_POOL: Address = address!("bbbbbbb04f5b762a4cdd1d89e341e2537e3267e4");

/// Every implementation the two proxies have run, oldest first. APPEND-ONLY:
/// each is a quote-update destination, and the ABIs were checked against it.
/// Pool v2 ran 0xf1dd from creation, 0x997d from block 125,364,882 and
/// 0x65c69e from block 128,886,293 (v14).
pub const IMPLEMENTATIONS: [Address; 4] = [
    address!("154be75fff18c9dfdd15d7f902b64a7b93b2a638"), // retired pool
    address!("f1dd174b3540f298809d51e06ffc9f7f05b161f5"), // pool v2, from creation
    address!("997d371684ccd06a28b3ba51baa0e8fec8f37063"), // pool v2, from block 125,364,882
    address!("65c69e0c369c8e6b2ef90859439ed7c63e1fb9ed"), // pool v2, v14 from block 128,886,293
];

/// Pool v14's storage layout for leg tokens (dex-evm LayoutV14Lib: legBase,
/// LO_TOK, S_POOL_HOT, PH_LAYOUT_TAG), as server/src/venues/btr-legs.ts and
/// BTR's own indexer read it. A leg is read only while the pool's hot word
/// carries layout tag 14, so a v13 word is never taken for a token.
pub mod legs {
    use alloy_primitives::U256;

    /// Leg ids run 0..LEG_MAX.
    pub const LEG_MAX: u8 = 64;
    /// The pool's hot word, which carries the layout tag at bit 112.
    pub const S_POOL_HOT: u64 = 5;
    const PH_LAYOUT_TAG: usize = 112;
    pub const LAYOUT_TAG: u64 = 14;
    const S_HOT_LEGS: u64 = 45;
    const S_WARM_A: u64 = 128;
    const S_WARM_B: u64 = 256;
    /// The token word's offset inside a leg's 4-word record.
    const LO_TOK: u64 = 3;

    /// The storage slot holding leg `id`'s token (low 160 bits); `None`
    /// outside the layout.
    pub fn token_slot(id: u8) -> Option<u64> {
        let id = u64::from(id);
        let base = match id {
            0..12 => S_HOT_LEGS + 4 * id,
            12..44 => S_WARM_A + 4 * (id - 12),
            44..64 => S_WARM_B + 4 * (id - 44),
            _ => return None,
        };
        Some(base + LO_TOK)
    }

    /// The layout tag in the pool's hot word.
    pub fn layout_tag(hot: U256) -> u64 {
        ((hot >> PH_LAYOUT_TAG) & U256::from(0xffff_ffffu64)).to::<u64>()
    }

    /// The (in, out) leg ids a `Swap14` names: w0 = sender | inId << 160 |
    /// outId << 168 | spread << 176.
    pub fn swap_ids(w0: U256) -> (u8, u8) {
        let byte = |shift: usize| ((w0 >> shift) & U256::from(0xffu8)).to::<u8>();
        (byte(160), byte(168))
    }
}

/// Whether a leg's risk-flag word lets it be swapped, in the layout of the
/// pool's `storageVersion()` (server/src/venues/btr.ts `swapOpenLayout`):
///  - 5..=12: SWAP_ENABLED at bit 4 (value 16);
///  - 14: HALT at bit 0, SWAP_ENABLED at bit 1. A halted leg still answers
///    `getSwapQuote`, but its swap reverts, so it is not depth.
///
/// Any other version is an error: a wrong bit reads exactly like a quiet
/// venue.
pub fn swap_open(storage_version: u64, flags: u16) -> Result<bool, VenueError> {
    match storage_version {
        5..=12 => Ok(flags & 16 != 0),
        14 => Ok(flags & 2 != 0 && flags & 1 == 0),
        v => Err(VenueError::Chain(format!(
            "BTR pool storageVersion {v} has no known risk-flag layout (known: 5..12, 14)"
        ))),
    }
}

pub mod abi {
    alloy_sol_types::sol! {
        struct Asset {
            uint128 reserves;
            uint128 liabilities;
            address anchor;
            uint96 minLiquidity;
            uint72 liquidityIndexWad;
            uint32 minDispersionPbps;
            uint16 curveId;
            uint16 minFeePbps;
            uint16 vegaBps;
            uint16 depositCapCode;
            uint8 decimals;
            uint8 deadSeedPow10;
            uint16 flags;
            uint16 maxLiabWeightBps;
            uint8 oracleBits;
            uint32 covBits;
            uint16 kneeBits;
        }
        function getAsset(address tk) view returns (Asset);
        function getRiskFlags(address tk) view returns (uint16);
        function storageVersion() view returns (uint256);
        function getLegs() view returns (address[]);
        function lpToken(address tk) view returns (address);
        function totalSupply() view returns (uint256);
        function decimals() view returns (uint8);
        struct SwapQuote {
            uint256 amountOut;
            uint256 amountIn;
            uint16 spreadPbps;
            uint256 protoFee;
            uint256 lpFee;
            int8 skewIn;
            int8 skewOut;
            uint256 markPrice;
            uint256 midPrice;
            uint256 covToll;
            address[] routeHops;
            uint256[] hopAmounts;
            uint256[] hopPrices;
        }
        function getSwapQuote(address tokenIn, address tokenOut, uint256 amountIn) view returns (SwapQuote);
        // amounts = amountIn | amountOut << 128 (raw token units).
        event Swapped(address indexed sender, address indexed recipient, address indexed tokenIn, address tokenOut, uint256 amounts, uint256 fees, uint256 prices, uint256 outBook, uint256 outState);
        event Upgraded(address indexed implementation);
        // v14: legs by id, amounts/fees/prices/cov packed in w2..w5.
        event Swap14(uint256 w0, uint256 w1, uint256 w2, uint256 w3, uint256 w4, uint256 w5);
        // v14: a leg id moves only here; the args carry the PRE-move tokens.
        event LegsRetiered(uint8 indexed idA, uint8 indexed idB, address tokenA, address tokenB);
        event StorageMigrated(uint256 indexed version, bytes32 checksum);
    }
}
use abi::{
    decimalsCall, getAssetCall, getLegsCall, getRiskFlagsCall, getSwapQuoteCall, lpTokenCall, storageVersionCall,
    totalSupplyCall, LegsRetiered, StorageMigrated, Swap14, Swapped, Upgraded,
};

/// A registered pair two pool assets can trade as.
#[derive(Debug, Clone, PartialEq)]
pub struct BtrMarket {
    pub market: String,
    pub base_key: String,
    pub quote_key: String,
    pub base: Addr,
    pub base_dec: u8,
    pub quote: Addr,
    pub quote_dec: u8,
}

/// Direction-free key for two token addresses (a swap names them either way).
fn pair_key(a: Addr, b: Addr) -> (Addr, Addr) {
    if a <= b {
        (a, b)
    } else {
        (b, a)
    }
}

/// Every registered pair whose two ERC-20s could meet in the pool, keyed on
/// the unordered token pair; the first registered pair wins (the canonical
/// one). This, not discovery, is the decode table.
pub fn btr_markets(registry: &Registry) -> HashMap<(Addr, Addr), BtrMarket> {
    let native = parse_address(&registry.native_mon);
    let mut out = HashMap::new();
    for pair in &registry.pairs {
        let Some((base_key, quote_key)) = token_keys_for_pair(registry, pair) else { continue };
        let (Some(base), Some(quote)) = (registry.tokens.get(base_key), registry.tokens.get(quote_key)) else {
            continue;
        };
        let (b, q) = (base.address_bytes(), quote.address_bytes());
        if Some(b) == native || Some(q) == native || b == q {
            continue;
        }
        out.entry(pair_key(b, q)).or_insert_with(|| BtrMarket {
            market: pair.symbol.clone(),
            base_key: base_key.to_string(),
            quote_key: quote_key.to_string(),
            base: b,
            base_dec: base.decimals,
            quote: q,
            quote_dec: quote.decimals,
        });
    }
    out
}

/// What the pool says about one registered token: its `getAsset` decimals
/// and its `getRiskFlags` word, each `None` when that read failed.
pub struct Listing<'a> {
    pub token_key: &'a str,
    pub decimals: Option<u8>,
    pub flags: Option<u16>,
}

/// The markets quotable from one discovery's reads (one `Listing` per
/// registered ERC-20, in registry order, and the pool's `storageVersion`).
/// An asset the pool does not list reads back zeroed from `getAsset`, and its
/// `getRiskFlags` reverts on v14 (reads 0 before): it is skipped before its
/// flags are looked at, so one delisting cannot fail the venue. A failed
/// read, a listed asset whose decimals disagree with the registry, or an
/// unknown flag layout fails discovery; none found fails it too.
pub fn quotable_markets(
    registry: &Registry,
    storage_version: u64,
    listing: &[Listing<'_>],
) -> Result<Vec<BtrMarket>, VenueError> {
    let mut enabled = HashSet::new();
    for l in listing {
        let t = registry
            .tokens
            .get(l.token_key)
            .ok_or_else(|| VenueError::Chain(format!("BTR: no token {}", l.token_key)))?;
        let Some(decimals) = l.decimals else {
            return Err(VenueError::Chain(format!("BTR getAsset({}) read failed", t.symbol)));
        };
        if decimals == 0 {
            continue;
        }
        let Some(flags) = l.flags else {
            return Err(VenueError::Chain(format!("BTR getRiskFlags({}) read failed", t.symbol)));
        };
        if decimals != t.decimals {
            return Err(VenueError::Chain(format!(
                "BTR {} decimals mismatch (pool {decimals}, registry {})",
                t.symbol, t.decimals
            )));
        }
        if swap_open(storage_version, flags)? {
            enabled.insert(t.address_bytes());
        }
    }
    let found: Vec<BtrMarket> = btr_markets(registry)
        .into_values()
        .filter(|m| enabled.contains(&m.base) && enabled.contains(&m.quote))
        .collect();
    if found.is_empty() {
        return Err(VenueError::Chain(format!(
            "BTR discovered no registered markets (storageVersion {storage_version}, {} swap-enabled asset(s))",
            enabled.len()
        )));
    }
    Ok(found)
}

/// A leg read: the token, or why it can never be read (the swap is skipped).
pub type LegRead = Result<Addr, String>;

/// The words of one swap, whichever event carried them.
struct SwapWords {
    token_in: Addr,
    token_out: Addr,
    amount_in: U256,
    amount_out: U256,
    /// Today's `to` before attribution replaces it.
    recipient: String,
}

#[derive(Default)]
pub struct Btr {
    /// Markets whose two tokens are both swap-enabled pool assets: merged,
    /// never shrunk.
    quotable: RwLock<HashMap<String, BtrMarket>>,
    table: OnceLock<HashMap<(Addr, Addr), BtrMarket>>,
    /// Leg tokens `prepare` read for `Swap14`s, by (pool, block read, id).
    /// A word at a block never changes, so an exact key is always valid;
    /// reads older than the block being prepared are dropped.
    legs: Mutex<HashMap<(Addr, u64, u8), LegRead>>,
}

pub fn meta() -> VenueMeta {
    VenueMeta {
        id: ID.into(),
        name: "BTR".into(),
        color: ThemeColor { light: "#1E3A8A".into(), dark: "#E0E7FF".into() },
        kind: VenueKind::Amm,
        role: VenueRole::Venue,
        taker: None,
        taker_bps: None,
        since_utc: Some("2026-10-01".into()),
        quote_note: None,
    }
}

impl Btr {
    /// A venue already discovered (tests and tools).
    pub fn with_quotable(markets: Vec<BtrMarket>) -> Self {
        let b = Self::default();
        b.merge(markets);
        b
    }

    fn merge(&self, markets: Vec<BtrMarket>) {
        let mut q = self.quotable.write();
        for m in markets {
            q.insert(m.market.clone(), m);
        }
    }

    /// The quotable markets in the registry's pair order (today's map keeps
    /// discovery's insertion order, which is the registry's).
    fn quotable_in_order(&self, registry: &Registry) -> Vec<BtrMarket> {
        let q = self.quotable.read();
        registry.pairs.iter().filter_map(|p| q.get(&p.symbol).cloned()).collect()
    }

    fn table(&self, registry: &Registry) -> &HashMap<(Addr, Addr), BtrMarket> {
        self.table.get_or_init(|| btr_markets(registry))
    }

    /// A leg's token as a `Swap14` in `block` saw it: moved by an earlier
    /// `LegsRetiered` of the block, else read at the block's parent.
    /// `None` when `prepare` hasn't read it.
    fn leg(&self, moved: &HashMap<(Addr, u8), Addr>, pool: Addr, block: u64, id: u8) -> Option<LegRead> {
        if let Some(t) = moved.get(&(pool, id)) {
            return Some(Ok(*t));
        }
        self.legs.lock().get(&(pool, block.saturating_sub(1), id)).cloned()
    }

    /// One `Swapped` as a trade, `Ok(None)` when it is not a priceable trade
    /// on a registered pair.
    fn swapped(
        &self,
        cx: &DecodeCx<'_>,
        block: &FinalBlock,
        l: &mpamm_core::FinalLog,
        s: &Swapped,
    ) -> Result<Option<Fill>, VenueError> {
        let words = SwapWords {
            token_in: to_addr(s.tokenIn),
            token_out: to_addr(s.tokenOut),
            amount_in: s.amounts & low128(),
            amount_out: s.amounts >> 128,
            // viem hands decoded addresses checksummed; today's label keeps that case.
            recipient: short_hex(&s.recipient.to_string()),
        };
        self.swap(cx, block, l, words)
    }

    /// The shared pricing of a swap whose words are read.
    fn swap(
        &self,
        cx: &DecodeCx<'_>,
        block: &FinalBlock,
        l: &mpamm_core::FinalLog,
        w: SwapWords,
    ) -> Result<Option<Fill>, VenueError> {
        let SwapWords { token_in, token_out, amount_in, amount_out, recipient } = w;
        if amount_in.is_zero() || amount_out.is_zero() {
            return Ok(None);
        }
        let Some(m) = self.table(cx.registry).get(&pair_key(token_in, token_out)) else { return Ok(None) };
        let sells_base = token_in == m.base;
        let base_amount = from_units(if sells_base { amount_in } else { amount_out }, m.base_dec);
        let quote_amount = from_units(if sells_base { amount_out } else { amount_in }, m.quote_dec);
        if !positive(base_amount) || !positive(quote_amount) {
            return Ok(None);
        }
        let mut usd = cx.pricer.usd_for_token(&m.quote_key, quote_amount);
        if !positive(usd) {
            usd = cx.pricer.usd_for_token(&m.base_key, base_amount);
        }
        if !positive(usd) {
            return Err(VenueError::Decode(format!("BTR {}: no USD price for either fill leg", m.market)));
        }
        Ok(Some(Fill {
            id: fill_id(ID, &l.tx_hash, l.log_index),
            venue_id: ID.into(),
            market: m.market.clone(),
            side: if sells_base { Side::Sell } else { Side::Buy },
            // Attribution is the core's job: never claim DIRECT here.
            category: FillCategory::Unknown,
            usd,
            base_amount,
            // Realized quote per base, fee-inclusive.
            exec_px: quote_amount / base_amount,
            px_approx: false,
            tx_hash: b32_hex(&l.tx_hash),
            to: recipient,
            router: None,
            pool: format!("btr {}", &addr_hex(&l.address)[..10]),
            block_number: block.number,
            ts: block.time_ms(),
            markouts_bps: vec![None; 5],
            time_source: None,
        }))
    }
}

/// One leg's LP reads at a day's open and close (WAD indices, raw shares).
#[derive(Debug, Clone, PartialEq)]
pub struct LegDay {
    /// The registry token key; `None` = not registered (unpriced).
    pub token_key: Option<String>,
    /// The share token's own decimals, read, never assumed to be the asset's.
    pub decimals: u8,
    pub supply_open: U256,
    pub index_open: U256,
    pub index_close: U256,
}

/// A day's LP PnL in USD: Σ supply(open) × Δindex × price over the
/// registered legs (`usd` = USD per whole token, 0 = no price yet). Legs off
/// the registry are left out, never valued at a default; `Ok(None)` when no
/// leg is registered. A registered leg whose value moved but `usd` prices at
/// 0 is an error (retry later), not a partial sum.
pub fn day_lp_pnl_usd(legs: &[LegDay], usd: impl Fn(&str) -> f64) -> Result<Option<f64>, String> {
    let mut total = None;
    for l in legs {
        let Some(key) = l.token_key.as_deref() else { continue };
        let sum = total.get_or_insert(0.0);
        if l.supply_open.is_zero() || l.index_close == l.index_open {
            continue;
        }
        let px = usd(key);
        if !positive(px) {
            return Err(format!("{key} moved but has no price yet"));
        }
        let (delta, negative) = if l.index_close >= l.index_open {
            (l.index_close - l.index_open, false)
        } else {
            (l.index_open - l.index_close, true)
        };
        let sign = if negative { -1.0 } else { 1.0 };
        *sum += from_units(l.supply_open, l.decimals) * sign * to_f64(delta) / 1e18 * px;
    }
    Ok(total)
}

fn low128() -> U256 {
    (U256::from(1u8) << 128) - U256::from(1u8)
}

/// The low 160 bits of a word, as an address.
fn word_addr(w: U256) -> Addr {
    let b: [u8; 32] = w.to_be_bytes();
    b[12..].try_into().expect("20 bytes")
}

/// One storage word at a block.
async fn storage_at(rpc: &mpamm_chain::Rpc, pool: &Addr, slot: u64, block: u64) -> Result<U256, VenueError> {
    let v = rpc
        .call("eth_getStorageAt", json!([addr_hex(pool), mpamm_chain::quantity(slot), mpamm_chain::quantity(block)]))
        .await
        .map_err(|e| {
            VenueError::Chain(format!("BTR {} slot {slot} at block {block}: {e}", short_hex(&addr_hex(pool))))
        })?;
    v.as_str().and_then(|s| U256::from_str_radix(s.trim_start_matches("0x"), 16).ok()).ok_or_else(|| {
        VenueError::Chain(format!("BTR {} slot {slot} at block {block}: not a word", short_hex(&addr_hex(pool))))
    })
}

/// Wall-clock milliseconds, today's `Date.now()`.
fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

fn is_pool(a: &Addr) -> bool {
    *a == to_addr(POOL) || *a == to_addr(RETIRED_POOL)
}

#[async_trait]
impl Venue for Btr {
    fn id(&self) -> &str {
        ID
    }

    fn meta(&self) -> Vec<VenueMeta> {
        vec![meta()]
    }

    async fn discover(&self, cx: &ChainCx<'_>) -> Result<(), VenueError> {
        let n = cx.rpc.block_number().await.map_err(|e| VenueError::Chain(format!("BTR block number: {e}")))?;
        // The registry cannot enumerate the pool's assets, so probe every
        // registered ERC-20: a new listing is picked up with no edit here.
        let native = parse_address(&cx.registry.native_mon);
        let tokens: Vec<(&str, Address)> = cx
            .registry
            .tokens
            .iter()
            .filter(|(_, t)| Some(t.address_bytes()) != native)
            .map(|(k, t)| (k.as_str(), Address::from(t.address_bytes())))
            .collect();
        let asset_calls: Vec<(Address, getAssetCall)> =
            tokens.iter().map(|(_, a)| (POOL, getAssetCall { tk: *a })).collect();
        let flag_calls: Vec<(Address, getRiskFlagsCall)> =
            tokens.iter().map(|(_, a)| (POOL, getRiskFlagsCall { tk: *a })).collect();
        let assets = call_many(cx.rpc, &asset_calls, At::Number(n)).await?;
        let flags = call_many(cx.rpc, &flag_calls, At::Number(n)).await?;
        // Read every discovery, so an upgrade's new flag layout is picked up
        // on the next pass.
        let version = call_many(cx.rpc, &[(POOL, storageVersionCall {})], At::Number(n))
            .await?
            .pop()
            .and_then(Result::ok)
            .ok_or_else(|| VenueError::Chain("BTR storageVersion() read failed".into()))?;
        let storage_version = u64::try_from(version)
            .map_err(|_| VenueError::Chain(format!("BTR storageVersion {version} out of range")))?;
        let listing: Vec<Listing<'_>> = tokens
            .iter()
            .zip(assets.into_iter().zip(flags))
            .map(|((key, _), (a, f))| Listing { token_key: key, decimals: a.ok().map(|a| a.decimals), flags: f.ok() })
            .collect();
        let found = quotable_markets(cx.registry, storage_version, &listing)?;
        let count = found.len();
        // Merge, never replace: a market once quotable stays listed.
        self.merge(found);
        tracing::info!(target: "venues", "BTR: {count} registered market(s) at block {n} (storageVersion {storage_version})");
        Ok(())
    }

    fn watch(&self) -> Result<WatchSet, VenueError> {
        // Static: both pools, the trades (`Swapped`, v14's `Swap14` and the
        // `LegsRetiered` that moves its ids) and the proxies' Upgraded (so an
        // implementation change is seen in the block it happens).
        let mut w = WatchSet::default();
        let topics = HashSet::from([
            logs::topic0::<Swapped>(),
            logs::topic0::<Swap14>(),
            logs::topic0::<Upgraded>(),
            logs::topic0::<LegsRetiered>(),
            logs::topic0::<StorageMigrated>(),
        ]);
        for p in [POOL, RETIRED_POOL] {
            w.logs.insert(to_addr(p), TopicFilter::Topics(topics.clone()));
        }
        for i in IMPLEMENTATIONS {
            w.txn_input.insert(to_addr(i));
        }
        Ok(w)
    }

    /// Reads the token of every leg the block's `Swap14`s name, at the
    /// block's parent: the swap's start state. One that can never be read
    /// (the pool not on layout 14 then, an id outside the layout, an empty
    /// leg) is recorded as such and its swap skipped; a failed read holds.
    async fn prepare(&self, cx: &ChainCx<'_>, block: &FinalBlock) -> Result<(), VenueError> {
        let mut wanted: BTreeSet<(Addr, u8)> = BTreeSet::new();
        for l in block.logs.iter().filter(|l| is_pool(&l.address)) {
            if let Some(s) = logs::decode::<Swap14>(l) {
                let (i, o) = legs::swap_ids(s.w0);
                wanted.extend([(l.address, i), (l.address, o)]);
            }
        }
        if wanted.is_empty() {
            return Ok(());
        }
        let read = block.number.saturating_sub(1);
        let missing: Vec<(Addr, u8)> = {
            let mut cache = self.legs.lock();
            cache.retain(|(_, b, _), _| *b >= read);
            wanted.into_iter().filter(|(p, id)| !cache.contains_key(&(*p, read, *id))).collect()
        };
        let mut found: Vec<((Addr, u64, u8), LegRead)> = Vec::new();
        let mut tags: HashMap<Addr, u64> = HashMap::new();
        for (pool, id) in missing {
            let tag = match tags.get(&pool) {
                Some(t) => *t,
                None => {
                    let t = legs::layout_tag(storage_at(cx.rpc, &pool, legs::S_POOL_HOT, read).await?);
                    tags.insert(pool, t);
                    t
                }
            };
            let got = if tag != legs::LAYOUT_TAG {
                Err(format!("layout tag {tag} at block {read}, not {}: leg {id} unreadable", legs::LAYOUT_TAG))
            } else if let Some(slot) = legs::token_slot(id) {
                let token = word_addr(storage_at(cx.rpc, &pool, slot, read).await?);
                if token == [0u8; 20] {
                    Err(format!("leg {id} is empty at block {read}"))
                } else {
                    Ok(token)
                }
            } else {
                Err(format!("leg id {id} is outside the v14 layout"))
            };
            found.push(((pool, read, id), got));
        }
        self.legs.lock().extend(found);
        Ok(())
    }

    fn decode(&self, cx: &DecodeCx<'_>, block: &FinalBlock) -> Result<Vec<Fill>, VenueError> {
        let mut out = Vec::new();
        // Legs a LegsRetiered of this block moved, by (pool, id): a later
        // Swap14 of the block sees them moved.
        let mut moved: HashMap<(Addr, u8), Addr> = HashMap::new();
        for l in block.logs.iter().filter(|l| is_pool(&l.address)) {
            if let Some(r) = logs::decode::<LegsRetiered>(l) {
                // The args carry the pre-move tokens: idA now holds tokenB.
                moved.insert((l.address, r.idA), to_addr(r.tokenB));
                moved.insert((l.address, r.idB), to_addr(r.tokenA));
                continue;
            }
            // Reads are pinned to the parent block, so the migration needs no
            // state: a swap in the migration block itself reads a v13 start
            // state, is refused by its layout tag and skipped, never guessed.
            if logs::decode::<StorageMigrated>(l).is_some() {
                continue;
            }
            if let Some(s) = logs::decode::<Swap14>(l) {
                let (in_id, out_id) = legs::swap_ids(s.w0);
                let read = |id| {
                    self.leg(&moved, l.address, block.number, id).ok_or_else(|| {
                        VenueError::Decode(format!("BTR Swap14 leg {id} at block {} was not read", block.number))
                    })
                };
                let (token_in, token_out) = match (read(in_id)?, read(out_id)?) {
                    (Ok(a), Ok(b)) => (a, b),
                    (Err(why), _) | (_, Err(why)) => {
                        tracing::warn!(
                            target: "venues",
                            "BTR {}: Swap14 {} skipped — {why}",
                            short_hex(&addr_hex(&l.address)),
                            b32_hex(&l.tx_hash)
                        );
                        continue;
                    }
                };
                let words = SwapWords {
                    token_in,
                    token_out,
                    amount_in: s.w2 & low128(),
                    amount_out: s.w2 >> 128,
                    recipient: short_hex(&addr_hex(&word_addr(s.w1))),
                };
                if let Some(f) = self.swap(cx, block, l, words)? {
                    out.push(f);
                }
                continue;
            }
            if let Some(u) = logs::decode::<Upgraded>(l) {
                if !IMPLEMENTATIONS.contains(&u.implementation) {
                    // An ABI change would read exactly like a quiet venue:
                    // announce it and keep decoding.
                    tracing::warn!(
                        target: "venues",
                        "BTR: proxy {} upgraded to {} — re-verify quote/fill ABIs against it and add it to IMPLEMENTATIONS (its mark pushes are untracked until then)",
                        short_hex(&addr_hex(&l.address)),
                        short_hex(&addr_hex(&to_addr(u.implementation)))
                    );
                }
                continue;
            }
            let Some(s) = logs::decode::<Swapped>(l) else { continue };
            if let Some(f) = self.swapped(cx, block, l, &s)? {
                out.push(f);
            }
        }
        Ok(out)
    }

    /// getSwapQuote(tokenIn, tokenOut, amountIn) on pool v2 per quotable
    /// market × size × side, pinned to the block: selling spends the base
    /// worth `size`, buying the quote token worth `size`, each in its own
    /// units. Price = quote per base, all-in.
    async fn quote(&self, cx: &QuoteCx<'_>, sizes_usd: &[f64]) -> Result<Vec<QuoteRow>, VenueError> {
        let markets = self.quotable_in_order(cx.registry);
        struct Leg {
            market: usize,
            size: f64,
            sell: bool,
            amount_in: U256,
            mid: f64,
        }
        let mut legs = Vec::new();
        let mut calls = Vec::new();
        for (i, m) in markets.iter().enumerate() {
            // The bps anchor is the pair-terms reference mid, not a raw USDT price.
            let mid = cx.pricer.pair_mid(&m.market);
            if mid <= 0.0 || cx.pricer.usd_per_token(&m.base_key) <= 0.0 || cx.pricer.usd_per_token(&m.quote_key) <= 0.0
            {
                continue;
            }
            for &size in sizes_usd {
                for sell in [true, false] {
                    let (in_key, input, in_dec, output) = if sell {
                        (&m.base_key, m.base, m.base_dec, m.quote)
                    } else {
                        (&m.quote_key, m.quote, m.quote_dec, m.base)
                    };
                    let amount_in = to_units(cx.pricer.token_for_usd(in_key, size), in_dec);
                    if amount_in.is_zero() {
                        continue;
                    }
                    calls.push((
                        POOL,
                        getSwapQuoteCall {
                            tokenIn: from_addr(&input),
                            tokenOut: from_addr(&output),
                            amountIn: amount_in,
                        },
                    ));
                    legs.push(Leg { market: i, size, sell, amount_in, mid });
                }
            }
        }
        if calls.is_empty() {
            return Ok(Vec::new());
        }
        let res = quote_many(cx.exec, &calls, cx.block).await?;
        // Every leg failing is venue-wide (halted, feed gate, ABI drift), not
        // a thin market: name it instead of vanishing.
        quote_health::check_outage(&meta().name, &res)?;
        let ts = now_ms();
        // One row per (market, size) in the order its first answered leg
        // came, with each answered leg's fee.
        let mut rows: Vec<(QuoteRow, Vec<f64>)> = Vec::new();
        for (leg, r) in legs.iter().zip(res) {
            let Ok(q) = r else { continue };
            if q.amountOut.is_zero() {
                continue;
            }
            let m = &markets[leg.market];
            let (in_dec, out_dec) = if leg.sell { (m.base_dec, m.quote_dec) } else { (m.quote_dec, m.base_dec) };
            let in_h = from_units(leg.amount_in, in_dec);
            let out_h = from_units(q.amountOut, out_dec);
            if in_h <= 0.0 || out_h <= 0.0 {
                continue;
            }
            let idx = match rows.iter().position(|(x, _)| x.market == m.market && x.size_usd == leg.size) {
                Some(i) => i,
                None => {
                    rows.push((
                        QuoteRow {
                            venue_id: ID.into(),
                            market: m.market.clone(),
                            size_usd: leg.size,
                            bid_bps: 0.0,
                            ask_bps: 0.0,
                            bid_px: 0.0,
                            ask_px: 0.0,
                            spread_bps: 0.0,
                            // A leg past the pool's caps reverts: an answer is the full size.
                            filled_full: true,
                            one_sided: None,
                            fee_bps: 0.0,
                            cex_ask_bps: None,
                            cex_bid_bps: None,
                            ts,
                        },
                        Vec::new(),
                    ));
                    rows.len() - 1
                }
            };
            let (row, fees) = &mut rows[idx];
            // The fee as the pool charges it: (protocol + LP fee) over the
            // GROSS output, both in tokenOut units, to 0.001 bp.
            let fee = q.protoFee.saturating_add(q.lpFee);
            let gross = q.amountOut.saturating_add(fee);
            if !gross.is_zero() {
                fees.push(to_f64(fee.saturating_mul(U256::from(10_000_000u64)) / gross) / 1000.0);
            }
            if leg.sell {
                row.bid_px = out_h / in_h;
                row.bid_bps = (row.bid_px / leg.mid - 1.0) * 1e4;
            } else {
                row.ask_px = in_h / out_h;
                row.ask_bps = (row.ask_px / leg.mid - 1.0) * 1e4;
            }
        }
        Ok(rows
            .into_iter()
            .map(|(mut row, fees)| {
                if !fees.is_empty() {
                    row.fee_bps = fees.iter().fold(0.0, |a, b| a + b) / fees.len() as f64;
                }
                if row.bid_px > 0.0 && row.ask_px > 0.0 {
                    row.spread_bps = row.ask_bps - row.bid_bps;
                } else {
                    // E.g. the pool holds too little of one side.
                    row.one_sided = Some(true);
                }
                row
            })
            .collect())
    }

    fn markets(&self) -> Vec<String> {
        let mut m: Vec<String> = self.quotable.read().keys().cloned().collect();
        m.sort();
        m
    }

    /// Takers call a pool directly. BTR's Router and its coop-arb executors
    /// are attributed by the core's shared tables (ROUTER "BTR", MEV "BTR
    /// Coop"), not claimed here.
    fn entry_points(&self) -> Vec<EntryPoint> {
        [POOL, RETIRED_POOL].into_iter().map(|a| EntryPoint { address: to_addr(a), router: None }).collect()
    }

    fn gas_sources(&self) -> Result<Option<GasSources>, VenueError> {
        Ok(Some(GasSources {
            destinations: IMPLEMENTATIONS.iter().map(|a| to_addr(*a)).collect(),
            ..GasSources::default()
        }))
    }

    async fn lp_pnl_usd(&self, cx: &DayCx<'_>) -> Result<Option<f64>, VenueError> {
        // Legs listed by the close; one listed later reads zero at the open.
        let legs = call(cx.rpc, POOL, &getLegsCall {}, At::Number(cx.close)).await?;
        let calls: Vec<(Address, getAssetCall)> = legs.iter().map(|&tk| (POOL, getAssetCall { tk })).collect();
        let open = call_many(cx.rpc, &calls, At::Number(cx.open)).await?;
        let close = call_many(cx.rpc, &calls, At::Number(cx.close)).await?;
        let lp: Vec<(Address, lpTokenCall)> = legs.iter().map(|&tk| (POOL, lpTokenCall { tk })).collect();
        let lp: Vec<Address> =
            call_many(cx.rpc, &lp, At::Number(cx.close)).await?.into_iter().collect::<Result<_, _>>()?;
        // Shares are token-denominated but carry their own decimals: read the
        // share token's, never scale by the leg asset's.
        let decs: Vec<(Address, decimalsCall)> = lp.iter().map(|&a| (a, decimalsCall {})).collect();
        let decs = call_many(cx.rpc, &decs, At::Number(cx.close)).await?;
        let mut out = Vec::with_capacity(legs.len());
        let mut asks: Vec<(Address, totalSupplyCall)> = Vec::new();
        let mut ask_leg: Vec<usize> = Vec::new();
        for ((((tk, o), c), lp), dec) in legs.iter().zip(open).zip(close).zip(lp).zip(decs) {
            let (o, c, dec) = (o?, c?, dec?);
            let index_open = U256::from(o.liquidityIndexWad.to::<u128>());
            // An unlisted asset reads back zeroed: no shares at the open.
            if !index_open.is_zero() {
                asks.push((lp, totalSupplyCall {}));
                ask_leg.push(out.len());
            }
            let token_key = cx.registry.token_by_address(&to_addr(*tk)).map(|(k, _)| k.to_string());
            out.push(LegDay {
                token_key,
                decimals: dec,
                supply_open: U256::ZERO,
                index_open,
                index_close: U256::from(c.liquidityIndexWad.to::<u128>()),
            });
        }
        for (&leg, s) in ask_leg.iter().zip(call_many(cx.rpc, &asks, At::Number(cx.open)).await?) {
            out[leg].supply_open = s?;
        }
        let unlisted: Vec<String> = legs
            .iter()
            .zip(&out)
            .filter(|(_, l)| l.token_key.is_none() && l.index_close != l.index_open)
            .map(|(tk, _)| short_hex(&addr_hex(&to_addr(*tk))))
            .collect();
        if !unlisted.is_empty() {
            tracing::warn!(target: "venues", "BTR LP PnL leaves out unregistered legs: {}", unlisted.join(", "));
        }
        day_lp_pnl_usd(&out, |k| cx.pricer.usd_for_token(k, 1.0)).map_err(VenueError::NotReady)
    }

    fn history_revisions(&self) -> Vec<HistoryRevision> {
        vec![
            // The lifetime backfill valued the crypto-quoted trades (the first
            // on 10-13) at its own day's prices; replays now price each closed
            // day as of its own blocks.
            HistoryRevision { id: "fill-time-usd", from: Some("2026-10-13"), source: RevisionSource::Replay },
            // Pool v14 (block 128,886,293, 2026-12-08 02:09:50Z) emits Swap14,
            // not Swapped: every fill since then was dropped. Closed days from
            // 12-08 are re-derived (today's prefix is re-read as well).
            HistoryRevision { id: "swap14-fills", from: Some("2026-12-08"), source: RevisionSource::Replay },
            // The stable/stable crosses, a market BTR was already trading (its
            // stable/stable swaps were dropped at decode before they were
            // registered). A 'markets' revision adds only those fills; a replay
            // would re-price the crypto-quoted days and drop every closed-day
            // markout curve. Production's chain recount to 2026-12-10: 505
            // fills, about $330.7k, the first 2026-11-16 (397 `Swapped` and
            // 108 `Swap14`).
            HistoryRevision {
                id: "stable-crosses",
                from: Some("2026-10-01"),
                source: RevisionSource::Markets(&["USDC/USDT0", "USDC/AUSD", "USDT0/AUSD"]),
            },
        ]
    }

    fn history_from_utc(&self) -> Option<&'static str> {
        // The retired pool's deployment day.
        Some("2026-10-01")
    }
}
