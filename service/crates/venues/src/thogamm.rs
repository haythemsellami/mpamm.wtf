//! ThogAMM: one inventory-funded ERC-7815 pool behind the TAKERBOT proxy,
//! quoting many tokens against each other. A fill names its two tokens, so a
//! market is found by token pair, not by pool.
//!
//! ONE PROXY, TWO BUSINESSES, AND ONLY ONE OF THEM IS THIS VENUE. Only
//! `MakerSwapExecuted` is this pool's settled volume. The proxy's
//! `TakerTradeExecuted` is TAKERBOT's operator trading on OTHER venues; that
//! volume belongs to whoever filled it, and counting it here was PR #82's
//! mistake (reverted). Low maker volume is a finding, not a decode bug.
//!
//! The pool's token set changes on chain (`MakerTokenAdded`/`Retired`), and
//! the proxy upgrades often (an ABI change would silently match nothing).
//! The TS adapter re-read the registry from chain when either appeared.
//! Decode reads no chain here, but runs once per final block in order, so it
//! applies the token events themselves: the indexed token is all it needs,
//! and the decode table keeps the registry's decimals, which discovery
//! checks against ERC-20 `decimals()` every 10 minutes. An upgrade is logged
//! as the cue to re-verify the ABIs; a token set it changed without events
//! is picked up by the next discovery.
//!
//! Quotes: `makerQuoteExactInput` is the contract's read-only baseline
//! (spread, inventory, age and conservative capacity included; execution-
//! context friction such as gas price, basefee, FastLane warmth and
//! same-block treatment not). It is not a guaranteed executable output, and
//! no guessed fee is added to approximate that mechanism. One `eth_call` per
//! leg (0.37–0.42M gas each, measured 2026-11-27), all in one batch pinned to
//! the block. The view REVERTS rather than answering zero when the maker is
//! off ("maker: paused"), holds too little of the output token ("maker:
//! balance") or has switched the side off ("maker: side off").

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    hash::{DefaultHasher, Hash, Hasher},
    sync::OnceLock,
};

use alloy_primitives::{address, Address, B256, U256};
use alloy_sol_types::sol;
use async_trait::async_trait;
use mpamm_core::{
    ChainCx, DecodeCx, EntryPoint, FinalBlock, FinalLog, GasRevision, GasSources, HistoryRevision, QuoteCx,
    RevisionSource, Venue, VenueError,
};
use mpamm_registry::Registry;
use mpamm_ring::{Addr, TopicFilter, WatchSet};
use mpamm_types::{Fill, FillCategory, QuoteRow, Side, ThemeColor, VenueKind, VenueMeta, VenueRole};
use parking_lot::{Mutex, RwLock};

use crate::{
    chain::{call, call_many, quote_many, At},
    logs, quote_health,
    util::{b32_hex, fill_id, from_addr, from_units, short_hex, to_addr, to_units, token_keys_for_pair},
};

pub const ID: &str = "thogamm";
pub const PROXY: Address = address!("80c74517BCC2D67fFE02D3ED886796272F647210");
/// Today's `thogamm ${THOGAMM_ADDRESS.slice(0, 10)}`.
const POOL_LABEL: &str = "thogamm 0x80c74517";

/// The xStock bases ThogAMM listed on 2026-10-27: the scope of its
/// 'xstocks-usd-references' history revision, frozen.
const XSTOCKS_2026_10: [&str; 5] = ["SPYx", "QQQx", "EWYx", "NVDAx", "TSLAx"];
/// The rebasing xStocks registered 2026-11-27 (their pairs traded since
/// 2026-11-17, unlisted), the scope of 'november-xstocks'; ANTx (asset key
/// ANTX: the wrapped share keeps ANTx) has its own revision.
const XSTOCKS_2026_11: [&str; 4] = ["SMHx", "SPCXx", "MUx", "SKHYx"];
static NOVEMBER: OnceLock<Vec<&'static str>> = OnceLock::new();
static ANTHROPIC: OnceLock<Vec<&'static str>> = OnceLock::new();
static EURW: OnceLock<Vec<&'static str>> = OnceLock::new();

/// Every registered pair whose base is one of `bases`, in registry order
/// (today's `PAIRS.filter((p) => bases.includes(p.base))`), frozen once.
fn markets_of(bases: &[&str], cell: &'static OnceLock<Vec<&'static str>>) -> &'static [&'static str] {
    cell.get_or_init(|| {
        Registry::get().pairs.iter().filter(|p| bases.contains(&p.base.as_str())).map(|p| p.symbol.as_str()).collect()
    })
}

/// Blocks a leg the maker refused sits out before it is probed again (~10
/// s); refused again, it sits out 25–49, spread per leg (`Cooling`).
pub const COOL_BLOCKS: u64 = 25;

sol! {
    function getPoolIds() view returns (bytes32[]);
    // ERC-7815 declares this nonpayable; discovery invokes it through eth_call.
    function getTokens(bytes32 poolId) view returns (address[]);
    function decimals() view returns (uint8);
    function makerQuoteExactInput(address tokenIn, address tokenOut, uint256 amountIn) view returns (uint256 amountOut, uint256 lastPostedBlock);
    event MakerSwapExecuted(address indexed tokenIn, address indexed tokenOut, address indexed sender, address recipient, uint256 amountIn, uint256 amountOut, uint256 quoteAgeBlocks, uint256 inventoryPenaltyUsdWad);
    event MakerPricesPushed(uint16 seq, uint32 indexed postedBlock, uint16 sideEnableBits);
    event MakerRiskParamsPushed(uint8 indexed fields);
    event Upgraded(address indexed implementation);
    event MakerPageUpdated(uint8 indexed lane, bytes payload, uint256 control);
    #[derive(Default)]
    struct TokenMetadata { address token; uint8 decimals; uint8 category; uint32 price; uint32 priceTail; uint32 tokenBidSpread; uint32 tokenAskSpread; uint32 volumeRate; uint32 categorySpread; uint32 inventory; uint32 sides; uint32 postedBlock; uint32 sequence; uint32 pairStart; uint32 inventoryCap; }
    #[derive(Default)]
    struct CategoryMetadata { uint8 anchorTokenIndex; uint32 price; uint32 priceTail; uint32 inventory; uint32 spread; uint32 postedBlock; uint32 inventoryCap; }
    event MakerTokenAdded(uint8 indexed tokenIndex, address indexed token, TokenMetadata metadata, CategoryMetadata categoryMetadata, uint256 balance);
    event MakerTokenRetired(uint8 indexed retiredIndex, address indexed token, uint8 movedFrom, uint32 generation);
}

/// A registered pair whose two tokens the pool holds.
#[derive(Debug, Clone, PartialEq)]
pub struct Market {
    pub market: String,
    pub base_key: String,
    pub quote_key: String,
    pub base: Addr,
    pub quote: Addr,
    pub base_dec: u8,
    pub quote_dec: u8,
}

pub fn meta() -> VenueMeta {
    VenueMeta {
        id: ID.into(),
        name: "ThogAMM".into(),
        color: ThemeColor { light: "#6D28D9".into(), dark: "#A78BFA".into() },
        kind: VenueKind::Amm,
        role: VenueRole::Venue,
        taker: None,
        taker_bps: None,
        since_utc: Some("2026-07-26".into()),
        quote_note: Some(
            "ThogAMM shows the contract\u{2019}s read-only quote. Actual swaps may receive less after gas-price and \
             FastLane execution charges; same-block treatment also affects those charges."
                .into(),
        ),
        default_on: None,
    }
}

/// Follows a pool-id rotation, but fails closed unless the proxy has exactly
/// one pool.
pub fn select_pool_id(ids: &[B256]) -> Result<B256, VenueError> {
    if ids.len() != 1 {
        let list = ids.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(", ");
        return Err(VenueError::Chain(format!(
            "ThogAMM expected exactly one pool id, got {}: {}",
            ids.len(),
            if list.is_empty() { "none".into() } else { list }
        )));
    }
    Ok(ids[0])
}

/// Every registered pair whose two tokens are both in the pool, in registry
/// order; a token pair listed twice (either way round) keeps its first pair.
pub fn markets_for_tokens(registry: &Registry, tokens: &[Addr]) -> Vec<Market> {
    let available: HashSet<Addr> = tokens.iter().copied().collect();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for pair in &registry.pairs {
        let Some((bk, qk)) = token_keys_for_pair(registry, pair) else { continue };
        let (Some(b), Some(q)) = (registry.tokens.get(bk), registry.tokens.get(qk)) else { continue };
        let (ba, qa) = (b.address_bytes(), q.address_bytes());
        if ba == qa || !available.contains(&ba) || !available.contains(&qa) {
            continue;
        }
        if !seen.insert(if ba < qa { (ba, qa) } else { (qa, ba) }) {
            continue;
        }
        out.push(Market {
            market: pair.symbol.clone(),
            base_key: bk.to_string(),
            quote_key: qk.to_string(),
            base: ba,
            quote: qa,
            base_dec: b.decimals,
            quote_dec: q.decimals,
        });
    }
    out
}

/// (tokenIn, tokenOut) → market, both directions. A direction claimed by two
/// markets is a registry fault: fail closed.
pub fn index_markets<'a>(
    markets: impl IntoIterator<Item = &'a Market>,
) -> Result<HashMap<(Addr, Addr), Market>, VenueError> {
    let mut out: HashMap<(Addr, Addr), Market> = HashMap::new();
    for m in markets {
        for key in [(m.base, m.quote), (m.quote, m.base)] {
            if let Some(prior) = out.get(&key) {
                if prior.market != m.market {
                    return Err(VenueError::Decode(format!(
                        "ThogAMM token pair maps to both {} and {}",
                        prior.market, m.market
                    )));
                }
            }
            out.insert(key, m.clone());
        }
    }
    Ok(out)
}

/// The operator-facing line for an `Upgraded` log: the cue to re-verify the
/// quote, fill and gas ABIs against the new implementation.
pub fn upgrade_note(log: &FinalLog) -> String {
    let label = match log.topics.get(1) {
        Some(t) if t[..12].iter().all(|b| *b == 0) => short_hex(&Address::from_slice(&t[12..]).to_string()),
        _ => "an unreadable implementation".to_string(),
    };
    format!("ThogAMM: proxy upgraded to {label} — re-verify quote/fill/gas ABIs against the new implementation")
}

/// The token an add/retire log names (its second indexed word).
fn named_token(log: &FinalLog) -> Option<Addr> {
    let t = log.topics.get(2)?;
    t[..12].iter().all(|b| *b == 0).then(|| to_addr(Address::from_slice(&t[12..])))
}

#[derive(Debug, Default)]
struct Inner {
    /// Every market ever discovered: the decode table only grows.
    by_market: HashMap<String, Market>,
    by_direction: HashMap<(Addr, Addr), Market>,
    /// The pool's token list as last read or followed from its events.
    tokens: Vec<Addr>,
    /// Markets of the current token list (what is quoted).
    active: BTreeSet<String>,
    discovered: bool,
    /// Every token the pool has listed, read or followed: only grows.
    listed: HashSet<Addr>,
}

impl Inner {
    /// Lists the markets of the current token list, merging them into the
    /// decode table.
    fn relist(&mut self, registry: &Registry) -> Result<usize, VenueError> {
        let found = markets_for_tokens(registry, &self.tokens);
        let mut merged = self.by_market.clone();
        for m in &found {
            merged.insert(m.market.clone(), m.clone());
        }
        let index = index_markets(merged.values())?;
        self.by_market = merged;
        self.by_direction = index;
        self.active = found.iter().map(|m| m.market.clone()).collect();
        Ok(found.len())
    }
}

/// Why the maker refused a leg.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CoolKind {
    /// "maker: balance": it holds too little of the output token. The view's
    /// output grows with `amountIn`, so every larger size of the side is
    /// refused too while this one is.
    Balance,
    /// "maker: side off": the side is switched off; each size cools on its
    /// own.
    SideOff,
}

impl CoolKind {
    /// The revert reason it is.
    fn reason(self) -> &'static str {
        match self {
            CoolKind::Balance => "maker: balance",
            CoolKind::SideOff => "maker: side off",
        }
    }
}

/// A refused leg.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CoolEntry {
    /// The block it is probed again at.
    until: u64,
    kind: CoolKind,
    /// Refusals in a row (an answer ends them).
    streak: u32,
    /// The block it was refused at.
    at: u64,
}

/// What the maker last said of a leg.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Said {
    /// It answered, at this block.
    Answered(u64),
    Refused(CoolEntry),
}

/// The legs the maker refused, by market, side (`[buy, sell]`) and size
/// bits. ~75 markets × sizes × 2 sides is ~600 calls a block, and a refused
/// leg would revert on every one (every buy of an xStock while the pool holds
/// none, the sides it switched off: a fifth of its calls). Only the
/// contract's own answer cools a leg, and the re-probe brings it back once
/// inventory arrives or the side is on again. A leg refused at its re-probe
/// too comes back 25–49 blocks later, spread by a hash of the leg: hundreds
/// refused at one block would otherwise all come back at one block, every
/// 25th, for as long as they are refused (1,224 calls in one batch). Each
/// leg's newest answer is kept too: quote and depth jobs overlap, and a
/// refusal one of them found at an older block can land after another
/// found an answer.
#[derive(Debug, Clone, Default)]
struct Cooling(HashMap<String, [HashMap<u64, Said>; 2]>);

impl Cooling {
    /// The refusal a leg sits out `block` for: its own, or a smaller size's
    /// of its side refused "maker: balance".
    fn held_by(&self, market: &str, size: f64, sell: bool, block: u64) -> Option<CoolKind> {
        let sides = self.0.get(market)?;
        sides[usize::from(sell)].iter().find_map(|(bits, said)| match said {
            Said::Refused(e)
                if e.until > block
                    && (*bits == size.to_bits() || (e.kind == CoolKind::Balance && f64::from_bits(*bits) < size)) =>
            {
                Some(e.kind)
            }
            _ => None,
        })
    }

    /// Whether a leg sits out `block` (`held_by`).
    #[cfg(test)]
    fn sits_out(&self, market: &str, size: f64, sell: bool, block: u64) -> bool {
        self.held_by(market, size, sell, block).is_some()
    }

    /// A leg's answer at `block` (`refused`: the refusal it was, `None`: an
    /// answer, which ends its cooling). Only the newest block counts: a
    /// refusal at or before the leg's last answer changes nothing, nor does
    /// an answer from before its refusal. A refusal of a leg still cooling
    /// (another job reached it first) changes nothing either.
    fn answered(&mut self, market: &str, size: f64, sell: bool, refused: Option<CoolKind>, block: u64) {
        if !self.0.contains_key(market) {
            self.0.insert(market.to_string(), Default::default());
        }
        let side = &mut self.0.get_mut(market).expect("just inserted")[usize::from(sell)];
        let bits = size.to_bits();
        let prior = side.get(&bits).copied();
        let said = match (refused, prior) {
            (None, Some(Said::Answered(at))) => Said::Answered(at.max(block)),
            (None, Some(Said::Refused(e))) if e.at > block => return,
            (None, _) => Said::Answered(block),
            (Some(_), Some(Said::Answered(at))) if at >= block => return,
            (Some(_), Some(Said::Refused(e))) if e.until > block => return,
            (Some(kind), prior) => {
                let streak = match prior {
                    Some(Said::Refused(e)) => e.streak,
                    _ => 0,
                };
                let spread = if streak == 0 { 0 } else { stagger(market, bits, sell, streak) };
                let until = block + COOL_BLOCKS + spread;
                Said::Refused(CoolEntry { until, kind, streak: streak.saturating_add(1), at: block })
            }
        };
        side.insert(bits, said);
    }

    /// Drops the legs past their re-probe by `COOL_BLOCKS` or more (a market
    /// delisted, a size no longer asked, a leg failing another way): until
    /// then a leg refused at its re-probe still counts its streak. An answer
    /// is kept as long, past any job that could still land.
    fn prune(&mut self, block: u64) {
        let kept = |said: &Said| match said {
            Said::Answered(at) => at + COOL_BLOCKS > block,
            Said::Refused(e) => e.until + COOL_BLOCKS > block,
        };
        for sides in self.0.values_mut() {
            sides.iter_mut().for_each(|side| side.retain(|_, said| kept(said)));
        }
        self.0.retain(|_, sides| sides.iter().any(|side| !side.is_empty()));
    }
}

/// A leg's spread over `0..COOL_BLOCKS` at a streak: the same in every run.
fn stagger(market: &str, bits: u64, sell: bool, streak: u32) -> u64 {
    let mut h = DefaultHasher::new();
    (market, bits, sell, streak).hash(&mut h);
    h.finish() % COOL_BLOCKS
}

#[derive(Default)]
pub struct Thogamm {
    inner: RwLock<Inner>,
    cooling: Mutex<Cooling>,
}

/// The refusal a reverted leg is, matched as a word as today's `/^maker:
/// balance\b/` matched it: "maker: balanced" is not one.
fn refusal(e: &VenueError) -> Option<CoolKind> {
    let text = quote_health::revert_text(e)?;
    [CoolKind::Balance, CoolKind::SideOff].into_iter().find(|k| {
        text.strip_prefix(k.reason())
            .is_some_and(|rest| !rest.chars().next().is_some_and(|c| c.is_ascii_alphanumeric() || c == '_'))
    })
}

/// Wall-clock milliseconds, today's `Date.now()`.
fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

/// What discovery read from the proxy at one block.
pub struct Reads {
    pub block: u64,
    pub tokens: Vec<Address>,
    /// ERC-20 `decimals()` of each token, in order.
    pub decimals: Vec<Result<u8, VenueError>>,
}

impl Thogamm {
    /// A venue already discovered with this token list (tests and tools).
    pub fn with_tokens(registry: &Registry, tokens: &[Addr]) -> Result<Self, VenueError> {
        let v = Self::default();
        {
            let mut inner = v.inner.write();
            inner.tokens = tokens.to_vec();
            inner.relist(registry)?;
            inner.discovered = true;
            inner.listed.extend(tokens.iter().copied());
        }
        Ok(v)
    }

    /// Applies one discovery's reads: validates the token list and the
    /// registered tokens' decimals, then merges (never replaces) the markets.
    /// A list naming no registered pair, fewer than two tokens included, is a
    /// discovery with nothing to quote: the pool can retire every token, and
    /// a discovery that fails at boot holds the whole service.
    pub fn apply(&self, registry: &Registry, reads: Reads) -> Result<(), VenueError> {
        let tokens: Vec<Addr> = reads.tokens.iter().map(|a| to_addr(*a)).collect();
        // The pool lists a token once: twice is a misread.
        if tokens.iter().collect::<HashSet<_>>().len() != tokens.len() {
            return Err(VenueError::Chain(format!("ThogAMM returned an invalid {}-token registry", tokens.len())));
        }
        for (i, addr) in tokens.iter().enumerate() {
            let Some((key, token)) = registry.token_by_address(addr) else {
                tracing::warn!(
                    target: "venues",
                    "ThogAMM: token {} is not in the registry's tokens; its pairs remain unlisted",
                    short_hex(&reads.tokens[i].to_string())
                );
                continue;
            };
            match reads.decimals.get(i) {
                Some(Ok(d)) if *d == token.decimals => {}
                _ => return Err(VenueError::Chain(format!("ThogAMM {key} decimals mismatch"))),
            }
        }
        let mut inner = self.inner.write();
        let prior = std::mem::replace(&mut inner.tokens, tokens);
        match inner.relist(registry) {
            Ok(n) => {
                inner.discovered = true;
                let read = inner.tokens.clone();
                inner.listed.extend(read);
                if n == 0 {
                    // Swaps still decode against every market listed before,
                    // and a MakerTokenAdded or a rediscovery lists a pair
                    // again. No block number: a verbatim repeat is one note.
                    tracing::warn!(
                        target: "venues",
                        "ThogAMM: no registered market among the pool's {} on-chain token(s)",
                        inner.tokens.len()
                    );
                } else {
                    tracing::info!(
                        target: "venues",
                        "ThogAMM: {n} registered market(s) across {} on-chain token(s) at block {}",
                        inner.tokens.len(),
                        reads.block
                    );
                }
                Ok(())
            }
            Err(e) => {
                inner.tokens = prior;
                Err(e)
            }
        }
    }

    /// Follows the pool's own token events in one block, in log order.
    fn follow_registry(&self, registry: &Registry, block: &FinalBlock) -> Result<(), VenueError> {
        let (added, retired, upgraded) =
            (logs::topic0::<MakerTokenAdded>(), logs::topic0::<MakerTokenRetired>(), logs::topic0::<Upgraded>());
        let proxy = to_addr(PROXY);
        let relevant: Vec<(&FinalLog, &[u8; 32])> = block
            .logs
            .iter()
            .filter(|l| l.address == proxy)
            .filter_map(|l| l.topic0().filter(|t| **t == added || **t == retired || **t == upgraded).map(|t| (l, t)))
            .collect();
        if relevant.is_empty() {
            return Ok(());
        }
        let mut changed = false;
        let mut inner = self.inner.write();
        for (l, t0) in relevant {
            if *t0 == upgraded {
                tracing::warn!(target: "venues", "{} (block {})", upgrade_note(l), block.number);
            } else if *t0 == added || *t0 == retired {
                let Some(token) = named_token(l) else { continue };
                if *t0 == added {
                    if !inner.tokens.contains(&token) {
                        inner.tokens.push(token);
                    }
                    inner.listed.insert(token);
                    if registry.token_by_address(&token).is_none() {
                        tracing::warn!(
                            target: "venues",
                            "ThogAMM: token {} is not in the registry's tokens; its pairs remain unlisted",
                            short_hex(&Address::from(token).to_string())
                        );
                    }
                } else {
                    inner.tokens.retain(|t| *t != token);
                }
                changed = true;
            }
        }
        if changed {
            let n = inner.relist(registry)?;
            tracing::info!(target: "venues", "ThogAMM: registry changed at block {}; {n} market(s) listed", block.number);
        }
        Ok(())
    }
}

#[async_trait]
impl Venue for Thogamm {
    fn id(&self) -> &str {
        ID
    }

    fn meta(&self) -> Vec<VenueMeta> {
        vec![meta()]
    }

    async fn discover(&self, cx: &ChainCx<'_>) -> Result<(), VenueError> {
        let block = cx.rpc.block_number().await.map_err(|e| VenueError::Chain(format!("ThogAMM head: {e}")))?;
        let at = At::Number(block);
        let ids = call(cx.rpc, PROXY, &getPoolIdsCall {}, at).await?;
        let pool_id = select_pool_id(&ids)?;
        let tokens = call(cx.rpc, PROXY, &getTokensCall { poolId: pool_id }, at).await?;
        let calls: Vec<(Address, decimalsCall)> = tokens.iter().map(|a| (*a, decimalsCall {})).collect();
        let decimals = call_many(cx.rpc, &calls, at).await?;
        self.apply(cx.registry, Reads { block, tokens, decimals })
    }

    fn watch(&self) -> Result<WatchSet, VenueError> {
        // The sources are constant, so they are known before discovery; decode
        // holds instead when a swap arrives with no decode table.
        let mut w = WatchSet::default();
        w.logs.insert(
            to_addr(PROXY),
            TopicFilter::Topics(HashSet::from([
                // MAKER-ONLY, deliberately: TakerTradeExecuted is TAKERBOT
                // trading elsewhere (the header).
                logs::topic0::<MakerSwapExecuted>(),
                logs::topic0::<Upgraded>(),
                logs::topic0::<MakerTokenAdded>(),
                logs::topic0::<MakerTokenRetired>(),
                logs::topic0::<MakerPricesPushed>(),
                logs::topic0::<MakerRiskParamsPushed>(),
                logs::topic0::<MakerPageUpdated>(),
            ])),
        );
        Ok(w)
    }

    fn decode(&self, cx: &DecodeCx<'_>, block: &FinalBlock) -> Result<Vec<Fill>, VenueError> {
        // State first: a token added in this block is listed before its fills.
        self.follow_registry(cx.registry, block)?;
        let swap = logs::topic0::<MakerSwapExecuted>();
        let proxy = to_addr(PROXY);
        let inner = self.inner.read();
        let mut out = Vec::new();
        for l in block.logs.iter().filter(|l| l.address == proxy && l.topic0() == Some(&swap)) {
            // With no decode table every swap would decode to nothing and the
            // cursor would pass fills no replay returns for: hold instead.
            if !inner.discovered {
                return Err(VenueError::NotReady("ThogAMM discovery unavailable".into()));
            }
            let Some(s) = logs::decode::<MakerSwapExecuted>(l) else { continue };
            if s.amountIn.is_zero() || s.amountOut.is_zero() {
                continue;
            }
            let (tin, tout) = (to_addr(s.tokenIn), to_addr(s.tokenOut));
            let Some(m) = inner.by_direction.get(&(tin, tout)) else {
                // With nothing listed, a swap of a token the pool's list never
                // named means the list is wrong, not the swap (a misread at
                // boot): hold, like an unclassified Clober book, and the
                // pipeline asks discovery to read it again. A retired pool
                // can't swap what it doesn't list, so it never holds here.
                if inner.by_market.is_empty() && (!inner.listed.contains(&tin) || !inner.listed.contains(&tout)) {
                    return Err(VenueError::NotReady(format!(
                        "ThogAMM swap of {} for {}: a token its list never named",
                        short_hex(&s.tokenIn.to_string()),
                        short_hex(&s.tokenOut.to_string())
                    )));
                }
                continue;
            };
            let input_is_base = tin == m.base;
            let (base_raw, quote_raw) =
                if input_is_base { (s.amountIn, s.amountOut) } else { (s.amountOut, s.amountIn) };
            let base_amount = from_units(base_raw, m.base_dec);
            let quote_amount = from_units(quote_raw, m.quote_dec);
            if base_amount <= 0.0 || quote_amount <= 0.0 {
                continue;
            }
            // A settled leg's value: a closed market keeps its last good price.
            let mut usd = cx.pricer.usd_for_token(&m.quote_key, quote_amount);
            if usd <= 0.0 {
                usd = cx.pricer.usd_for_token(&m.base_key, base_amount);
            }
            if usd <= 0.0 {
                return Err(VenueError::Decode(format!("ThogAMM {}: no USD price for either fill leg", m.market)));
            }
            out.push(Fill {
                id: fill_id(ID, &l.tx_hash, l.log_index),
                venue_id: ID.into(),
                market: m.market.clone(),
                // Spent base ⇒ sell.
                side: if input_is_base { Side::Sell } else { Side::Buy },
                category: FillCategory::Unknown,
                usd,
                base_amount,
                exec_px: quote_amount / base_amount,
                px_approx: false,
                tx_hash: b32_hex(&l.tx_hash),
                // viem hands decoded addresses checksummed; today's label keeps that case.
                to: short_hex(&s.recipient.to_string()),
                router: None,
                pool: POOL_LABEL.into(),
                block_number: block.number,
                ts: block.time_ms(),
                markouts_bps: vec![None; 5],
                time_source: None,
            });
        }
        Ok(out)
    }

    /// makerQuoteExactInput(tokenIn, tokenOut, amountIn) per listed market ×
    /// size × side, pinned to the block: selling spends the base worth
    /// `size`, buying the quote token worth `size`. Price = quote per base;
    /// no fee is added (see the header).
    async fn quote(&self, cx: &QuoteCx<'_>, sizes_usd: &[f64]) -> Result<Vec<QuoteRow>, VenueError> {
        // The listed markets in the registry's order (today's: discovery's).
        let markets: Vec<Market> = {
            let inner = self.inner.read();
            if !inner.discovered {
                return Ok(Vec::new());
            }
            let active = cx.registry.pairs.iter().filter(|p| inner.active.contains(&p.symbol));
            active.filter_map(|p| inner.by_market.get(&p.symbol).cloned()).collect()
        };
        let block = cx.block.number;
        struct Leg {
            market: usize,
            size: f64,
            sell: bool,
            amount_in: U256,
            mid: f64,
        }
        let mut legs = Vec::new();
        let mut calls = Vec::new();
        // The refusals legs sit out for.
        let mut held: Vec<CoolKind> = Vec::new();
        {
            let mut cooling = self.cooling.lock();
            cooling.prune(block);
            for (i, m) in markets.iter().enumerate() {
                // The bps anchor is the pair-terms reference mid.
                let mid = cx.pricer.pair_mid(&m.market);
                let base_usd = cx.pricer.usd_per_token(&m.base_key);
                let quote_usd = cx.pricer.usd_per_token(&m.quote_key);
                if mid <= 0.0 || base_usd <= 0.0 || quote_usd <= 0.0 {
                    continue;
                }
                for &size in sizes_usd {
                    for sell in [true, false] {
                        if let Some(kind) = cooling.held_by(&m.market, size, sell, block) {
                            if !held.contains(&kind) {
                                held.push(kind);
                            }
                            continue;
                        }
                        let (input, in_dec, in_usd, output) = if sell {
                            (m.base, m.base_dec, base_usd, m.quote)
                        } else {
                            (m.quote, m.quote_dec, quote_usd, m.base)
                        };
                        let amount_in = to_units(size / in_usd, in_dec);
                        if amount_in.is_zero() {
                            continue;
                        }
                        calls.push((
                            PROXY,
                            makerQuoteExactInputCall {
                                tokenIn: from_addr(&input),
                                tokenOut: from_addr(&output),
                                amountIn: amount_in,
                            },
                        ));
                        legs.push(Leg { market: i, size, sell, amount_in, mid });
                    }
                }
            }
        }
        if calls.is_empty() {
            // Every leg it would ask sits out, refused: an outage of what was
            // asked (a depth pass on those markets alone), as if each had
            // reverted again.
            if held.is_empty() {
                return Ok(Vec::new());
            }
            let why: Vec<String> = held.iter().map(|k| format!("\"{}\"", k.reason())).collect();
            return Err(VenueError::Chain(format!(
                "{} quotes unavailable — every leg sits out, refused with {} (asked again once its cooling ends)",
                meta().name,
                why.join(" or ")
            )));
        }
        let res = quote_many(cx.exec, &calls, cx.block).await?;
        // The maker switched off reverts every leg "maker: paused" (block
        // 92,998,939): name it instead of vanishing. Checked before any leg
        // cools: every leg refused is an outage too, and stays one each block.
        quote_health::check_outage(&meta().name, &res)?;
        // (market, size, mid, bid, ask) in the order of each one's first
        // answered leg.
        let mut partials: Vec<(usize, f64, f64, f64, f64)> = Vec::new();
        {
            let mut cooling = self.cooling.lock();
            for (leg, r) in legs.iter().zip(res) {
                let m = &markets[leg.market];
                let q = match r {
                    Ok(q) => q,
                    Err(e) => {
                        if let Some(kind) = refusal(&e) {
                            cooling.answered(&m.market, leg.size, leg.sell, Some(kind), block);
                        }
                        continue;
                    }
                };
                cooling.answered(&m.market, leg.size, leg.sell, None, block);
                if q.amountOut.is_zero() {
                    continue;
                }
                let (in_dec, out_dec) = if leg.sell { (m.base_dec, m.quote_dec) } else { (m.quote_dec, m.base_dec) };
                let (input, output) = (from_units(leg.amount_in, in_dec), from_units(q.amountOut, out_dec));
                if input <= 0.0 || output <= 0.0 {
                    continue;
                }
                let idx = match partials.iter().position(|p| p.0 == leg.market && p.1 == leg.size) {
                    Some(i) => i,
                    None => {
                        partials.push((leg.market, leg.size, leg.mid, 0.0, 0.0));
                        partials.len() - 1
                    }
                };
                if leg.sell {
                    partials[idx].3 = output / input;
                } else {
                    partials[idx].4 = input / output;
                }
            }
        }
        let ts = now_ms();
        Ok(partials
            .into_iter()
            .filter(|p| p.3 > 0.0 || p.4 > 0.0)
            .map(|(i, size, mid, bid_px, ask_px)| {
                let one_sided = bid_px <= 0.0 || ask_px <= 0.0;
                QuoteRow {
                    venue_id: ID.into(),
                    market: markets[i].market.clone(),
                    size_usd: size,
                    bid_bps: if bid_px > 0.0 { (bid_px / mid - 1.0) * 1e4 } else { 0.0 },
                    ask_bps: if ask_px > 0.0 { (ask_px / mid - 1.0) * 1e4 } else { 0.0 },
                    bid_px,
                    ask_px,
                    spread_bps: if one_sided { 0.0 } else { ((ask_px - bid_px) / mid) * 1e4 },
                    filled_full: true,
                    // Today states it either way.
                    one_sided: Some(one_sided),
                    // No additive LP fee: the view includes spread, age and
                    // inventory, and excludes execution friction.
                    fee_bps: 0.0,
                    cex_ask_bps: None,
                    cex_bid_bps: None,
                    ts,
                }
            })
            .collect())
    }

    fn markets(&self) -> Vec<String> {
        self.inner.read().active.iter().cloned().collect()
    }

    fn entry_points(&self) -> Vec<EntryPoint> {
        vec![EntryPoint { address: to_addr(PROXY), router: None }]
    }

    /// TAKERBOT's keeper self-funds price/risk pushes to the proxy, one event
    /// per push: the named pair until the 2026-10-22 upgrade (block
    /// 115,729,249), `MakerPageUpdated` (its lane is the push kind) after.
    /// Both also fire inside TAKERBOT's own price-pushing taker trades; the
    /// series has counted those from the start.
    fn gas_sources(&self) -> Result<Option<GasSources>, VenueError> {
        let proxy = to_addr(PROXY);
        Ok(Some(GasSources {
            logs: vec![
                (proxy, logs::topic0::<MakerPricesPushed>()),
                (proxy, logs::topic0::<MakerRiskParamsPushed>()),
                (proxy, logs::topic0::<MakerPageUpdated>()),
            ],
            ..GasSources::default()
        }))
    }

    /// Each `from` is the market's first possible fill, so the revision adds
    /// its whole history: SPYx's MakerTokenAdded is block 116,945,831
    /// (2026-10-27); the first XAUt0↔WBTC swap is block 101,922,564
    /// (2026-09-04).
    fn history_revisions(&self) -> Vec<HistoryRevision> {
        vec![
            HistoryRevision {
                id: "xstocks-usd-references",
                from: Some("2026-10-26"),
                source: RevisionSource::Markets(xstock_markets()),
            },
            HistoryRevision {
                id: "xaut-wbtc-quote-basis",
                from: Some("2026-09-04"),
                source: RevisionSource::Markets(&["XAUt/BTC"]),
            },
            HistoryRevision {
                id: "november-xstocks",
                from: Some("2026-11-17"),
                source: RevisionSource::Markets(markets_of(&XSTOCKS_2026_11, &NOVEMBER)),
            },
            HistoryRevision {
                id: "anthropic-xstock",
                from: Some("2026-11-27"),
                source: RevisionSource::Markets(markets_of(&["ANTX"], &ANTHROPIC)),
            },
            // The stable/stable crosses, listed when the registry gained them:
            // the first MakerSwapExecuted between two of USDC/USDT0/AUSD is
            // block 109,280,211 (2026-09-30); a lifetime topic scan found 1,999
            // to 2026-12-08, about $2.40M.
            HistoryRevision {
                id: "stable-crosses",
                from: Some("2026-09-30"),
                source: RevisionSource::Markets(&["USDC/USDT0", "USDC/AUSD", "USDT0/AUSD"]),
            },
            // Newrails' euro, in the pool from block 129,759,542 (2026-12-11
            // 03:25:11 UTC) and traded unlisted since that day.
            HistoryRevision {
                id: "eurw",
                from: Some("2026-12-11"),
                source: RevisionSource::Markets(markets_of(&["EURW"], &EURW)),
            },
        ]
    }

    /// Today's: from the 2026-10-22 upgrade the keeper's pushes emit new
    /// events, which the old rule didn't match, so its days went uncounted
    /// (a migrated database has it applied; this build's rules match both).
    fn gas_revisions(&self) -> Vec<GasRevision> {
        vec![GasRevision { id: "params-pushed-topic", from: Some("2026-10-22") }]
    }

    fn history_from_utc(&self) -> Option<&'static str> {
        Some("2026-07-26")
    }
}

/// Every registered pair based on the five xStocks of 2026-10-27, in registry
/// order (today's `PAIRS.filter((p) => THOG_XSTOCKS_2026_10.includes(p.base))`).
fn xstock_markets() -> &'static [&'static str] {
    static M: OnceLock<Vec<&'static str>> = OnceLock::new();
    M.get_or_init(|| {
        Registry::get()
            .pairs
            .iter()
            .filter(|p| XSTOCKS_2026_10.contains(&p.base.as_str()))
            .map(|p| p.symbol.as_str())
            .collect()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::addr_hex;

    #[test]
    fn labels() {
        assert_eq!(POOL_LABEL, format!("thogamm {}", &addr_hex(&to_addr(PROXY))[..10]));
    }

    /// A leg's refusal, if what the maker last said of it was one.
    fn refused(c: &Cooling, market: &str, size: f64, sell: bool) -> Option<CoolEntry> {
        match c.0.get(market)?[usize::from(sell)].get(&size.to_bits())? {
            Said::Refused(e) => Some(*e),
            Said::Answered(_) => None,
        }
    }

    fn until(c: &Cooling, market: &str, size: f64, sell: bool) -> Option<u64> {
        refused(c, market, size, sell).map(|e| e.until)
    }

    /// The first block a cooling leg is probed at again.
    fn back_at(c: &Cooling, market: &str, size: f64, sell: bool, from: u64) -> u64 {
        (from..from + 3 * COOL_BLOCKS).find(|b| !c.sits_out(market, size, sell, *b)).unwrap()
    }

    #[test]
    fn a_first_refusal_cools_25_blocks_and_a_repeat_25_to_49_spread_per_leg() {
        let b = 1_000;
        let legs: Vec<(String, f64, bool)> = ["SPYx/USDC", "QQQx/USDC", "XAUt/USDC"]
            .iter()
            .flat_map(|m| {
                [10.0, 100.0, 1_000.0, 10_000.0].map(|s| [(m.to_string(), s, true), (m.to_string(), s, false)])
            })
            .flatten()
            .collect();
        let mut c = Cooling::default();
        for (m, s, sell) in &legs {
            c.answered(m, *s, *sell, Some(CoolKind::SideOff), b);
        }
        for (m, s, sell) in &legs {
            assert!(c.sits_out(m, *s, *sell, b + COOL_BLOCKS - 1));
            assert_eq!(back_at(&c, m, *s, *sell, b), b + COOL_BLOCKS, "{m} {s} {sell}");
        }
        // Each refused again at its re-probe: back 25–49 blocks later, not
        // all at one block.
        let again = b + COOL_BLOCKS;
        for (m, s, sell) in &legs {
            c.answered(m, *s, *sell, Some(CoolKind::SideOff), again);
        }
        let back: Vec<u64> = legs.iter().map(|(m, s, sell)| back_at(&c, m, *s, *sell, again)).collect();
        assert!(back.iter().all(|at| (again + COOL_BLOCKS..again + 2 * COOL_BLOCKS).contains(at)), "{back:?}");
        let distinct: HashSet<u64> = back.iter().copied().collect();
        assert!(distinct.len() >= legs.len() / 3, "{back:?}");
        let streaks: Vec<u32> = legs.iter().map(|(m, s, sell)| refused(&c, m, *s, *sell).unwrap().streak).collect();
        assert!(streaks.iter().all(|n| *n == 2), "{streaks:?}");
        // The spread is the leg's own: the same leg and streak, the same block.
        let (m, s, sell) = &legs[0];
        let mut d = Cooling::default();
        d.answered(m, *s, *sell, Some(CoolKind::SideOff), b);
        d.answered(m, *s, *sell, Some(CoolKind::SideOff), again);
        assert_eq!(until(&d, m, *s, *sell), until(&c, m, *s, *sell));
    }

    #[test]
    fn a_balance_refusal_sits_out_every_larger_size_of_its_side_only() {
        let (m, b) = ("XAUt/USDC", 500);
        let mut c = Cooling::default();
        c.answered(m, 1_000.0, false, Some(CoolKind::Balance), b);
        let out = |c: &Cooling, size: f64, sell: bool, at: u64| c.sits_out(m, size, sell, at);
        assert!(out(&c, 1_000.0, false, b + 1) && out(&c, 10_000.0, false, b + 1) && out(&c, 1e6, false, b + 1));
        assert!(!out(&c, 100.0, false, b + 1), "a smaller size is still asked");
        assert!(!out(&c, 10_000.0, true, b + 1), "the other side is still asked");
        assert!(!c.sits_out("XAUt/MON", 10_000.0, false, b + 1), "other markets too");
        // A side switched off cools each size on its own.
        c.answered(m, 100.0, true, Some(CoolKind::SideOff), b);
        assert!(out(&c, 100.0, true, b + 1) && !out(&c, 1_000.0, true, b + 1) && !out(&c, 10.0, true, b + 1));
        // Once the refused size's cooling is over, larger sizes are asked
        // with it, and its answer keeps them asked.
        assert!(!out(&c, 1_000.0, false, b + COOL_BLOCKS) && !out(&c, 10_000.0, false, b + COOL_BLOCKS));
        c.answered(m, 1_000.0, false, None, b + COOL_BLOCKS);
        assert!(!out(&c, 10_000.0, false, b + COOL_BLOCKS + 1));
        assert_eq!(until(&c, m, 1_000.0, false), None, "an answer ends its cooling");
    }

    #[test]
    fn a_smaller_size_answering_brings_back_the_larger_ones_it_held_out() {
        let (m, b) = ("SPYx/USDC", 2_000);
        let mut c = Cooling::default();
        // Refused at both sizes, then again at the re-probe: each spread.
        for at in [b, b + COOL_BLOCKS] {
            c.answered(m, 1_000.0, false, Some(CoolKind::Balance), at);
            c.answered(m, 10_000.0, false, Some(CoolKind::Balance), at);
        }
        let small = until(&c, m, 1_000.0, false).unwrap();
        let large = until(&c, m, 10_000.0, false).unwrap();
        // The larger size is asked no earlier than the smaller one, whatever
        // its own spread.
        assert_eq!(back_at(&c, m, 10_000.0, false, b + COOL_BLOCKS), small.max(large));
        // Refused again at its re-probe, the smaller size holds the larger
        // one out through its next cooling…
        let mut refused = c.clone();
        refused.answered(m, 1_000.0, false, Some(CoolKind::Balance), small);
        let next = until(&refused, m, 1_000.0, false).unwrap();
        assert!(next >= small + COOL_BLOCKS && next > large);
        assert_eq!(back_at(&refused, m, 10_000.0, false, small), next);
        // …and answering, it lets the larger one back as soon as that one's
        // own cooling is over.
        c.answered(m, 1_000.0, false, None, small);
        assert_eq!(back_at(&c, m, 10_000.0, false, small), small.max(large));
    }

    #[test]
    fn a_refusal_found_again_while_cooling_changes_nothing() {
        let (m, b) = ("SPYx/USDC", 3_000);
        let mut c = Cooling::default();
        c.answered(m, 100.0, true, Some(CoolKind::Balance), b);
        // A depth pass at the same block, or one block behind, finds it too.
        c.answered(m, 100.0, true, Some(CoolKind::Balance), b);
        c.answered(m, 100.0, true, Some(CoolKind::SideOff), b - 1);
        let e = refused(&c, m, 100.0, true);
        assert_eq!(e, Some(CoolEntry { until: b + COOL_BLOCKS, kind: CoolKind::Balance, streak: 1, at: b }));
    }

    #[test]
    fn legs_long_past_their_reprobe_are_dropped_and_start_over() {
        let (m, b) = ("QQQx/USDC", 4_000);
        let mut c = Cooling::default();
        c.answered(m, 100.0, true, Some(CoolKind::SideOff), b);
        c.answered(m, 100.0, true, Some(CoolKind::SideOff), b + COOL_BLOCKS);
        c.answered("SPYx/USDC", 100.0, false, Some(CoolKind::Balance), b + COOL_BLOCKS);
        let due = until(&c, m, 100.0, true).unwrap();
        // Kept for a while past its re-probe (its streak counts if it is
        // refused then), dropped after.
        c.prune(due + COOL_BLOCKS - 1);
        assert_eq!(refused(&c, m, 100.0, true).unwrap().streak, 2);
        c.prune(due + COOL_BLOCKS);
        assert!(c.0.is_empty(), "both legs dropped, and their markets: {:?}", c.0);
        // Refused again after that: a first refusal.
        let at = due + COOL_BLOCKS;
        c.answered(m, 100.0, true, Some(CoolKind::SideOff), at);
        assert_eq!(until(&c, m, 100.0, true), Some(at + COOL_BLOCKS));
    }

    #[test]
    fn a_refusal_from_an_older_block_never_undoes_a_newer_answer() {
        let (m, b) = ("XAUt/USDC", 5_000);
        let mut c = Cooling::default();
        c.answered(m, 1_000.0, false, None, b);
        c.answered(m, 1_000.0, false, Some(CoolKind::Balance), b - 1);
        assert!(!c.sits_out(m, 1_000.0, false, b + 1));
        assert!(!c.sits_out(m, 10_000.0, false, b + 1));
        // Nor an answer from before a newer refusal.
        c.answered(m, 1_000.0, false, Some(CoolKind::Balance), b + 1);
        c.answered(m, 1_000.0, false, None, b);
        assert!(c.sits_out(m, 10_000.0, false, b + 2));
    }

    #[test]
    fn only_the_makers_balance_and_side_off_refusals_cool_a_leg() {
        let leg = |text: &str| {
            VenueError::Chain(format!(
                "makerQuoteExactInput(address,address,uint256): rpc error 3: execution reverted: {text} (reverted: {text})"
            ))
        };
        assert_eq!(refusal(&leg("maker: balance")), Some(CoolKind::Balance));
        assert_eq!(refusal(&leg("maker: side off")), Some(CoolKind::SideOff));
        assert_eq!(refusal(&leg("maker: side off: sell")), Some(CoolKind::SideOff));
        for other in ["maker: balanced", "maker: side offset", "maker: paused", "maker: side"] {
            assert_eq!(refusal(&leg(other)), None, "{other}");
        }
        assert_eq!(refusal(&VenueError::Chain("transport: timed out".into())), None);
    }
}
