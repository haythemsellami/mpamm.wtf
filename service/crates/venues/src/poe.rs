//! LFJ POE, ported from server/src/venues/poe.ts: LFJ's Public Prop AMM.
//! Each pool prices off a ClapOracle (concentrated-liquidity constant
//! product); `getQuote` returns an executable, fee-inclusive amount.
//!
//!   Factory.getPool(x, y) → the pool for a registered (base, stable)
//!   Pool.getTokens()      → which side is the base
//!   Pool.Swap(…)          → the trade
//!
//! Gas: LFJ's keeper pushes `setData()` to the shared ClapOracle every block
//! with no event; every transaction to it is a quote update (400/400
//! sampled, docs.lfj.gg/poe). The oracle is re-read from `pool.getOracle()`
//! at every discovery so a migration is followed.
//!
//! LP PnL (`lp_pnl_usd`, crate::lp): each pool is its own ERC-20 share
//! token (12 decimals) and a share holds `getBalances()` pro rata. Swap fees
//! leave the pool (each swap sends its fee to the pool's fee rewarder, owed
//! to the LPs), so the day's fees are added from the pool's `Swap` logs
//! (feeIn + feeOut). The rewarder's own figures are not used: over a
//! checked day its `getTotalUnclaimed()` rose by a quarter of the fees and
//! its balance by less, and claims can't explain the gap.
//! Unverified: whether a protocol cut (`getProtocolFeeSettings`) is taken
//! from the fees before the LPs. The extra rewarder's incentives are left out.

use std::collections::{HashMap, HashSet};

use alloy_primitives::{address, Address, U256};
use alloy_sol_types::sol;
use async_trait::async_trait;
use mpamm_core::{ChainCx, DayCx, DecodeCx, EntryPoint, FinalBlock, GasSources, QuoteCx, Venue, VenueError};
use mpamm_registry::Registry;
use mpamm_ring::{Addr, TopicFilter, WatchSet};
use mpamm_types::{Fill, FillCategory, QuoteRow, Side, ThemeColor, VenueKind, VenueMeta, VenueRole};
use parking_lot::RwLock;

use crate::{
    chain::{call, call_many, quote_many, At},
    logs,
    lp::all,
    util::{addr_hex, fill_id, from_units, short_hex, to_addr, to_f64, to_units},
};

pub const ID: &str = "poe";
const FACTORY: Address = address!("78120F2C0EBF0cc8B7E7749e62D36e6523dD711D");

sol! {
    function getPool(address tokenX, address tokenY) view returns (address);
    function getTokens() view returns (address tokenX, address tokenY);
    function getOracle() view returns (address);
    function getQuote(bool swapXtoY, uint256 amountIn) view returns (uint256 amountOut, uint256 actualAmountIn, uint256 feeIn, uint256 feeOut);
    event Swap(address indexed sender, address indexed recipient, bool indexed swapXtoY, uint256 actualAmountIn, uint256 amountOut, uint256 feeIn, uint256 feeOut);
    // LP shares (the pool is the share token).
    function totalSupply() view returns (uint256);
    function getBalances() view returns (uint256 x, uint256 y);
}

#[derive(Debug, Clone, PartialEq)]
pub struct Pool {
    pub pool: Addr,
    pub market: String,
    /// The base asset is the pool's tokenX.
    pub base_is_x: bool,
    pub base_token: String,
    pub base_dec: u8,
    pub stable_sym: String,
    pub stable_dec: u8,
}

#[derive(Debug, Default)]
struct Inner {
    by_market: HashMap<String, Pool>,
    by_addr: HashMap<Addr, Pool>,
    discovered: bool,
    oracle: Option<Addr>,
}

#[derive(Default)]
pub struct Poe {
    inner: RwLock<Inner>,
}

pub fn meta() -> VenueMeta {
    VenueMeta {
        id: ID.into(),
        name: "LFJ POE".into(),
        color: ThemeColor { light: "#FF4D00".into(), dark: "#EA580C".into() },
        kind: VenueKind::Amm,
        role: VenueRole::Venue,
        taker: None,
        taker_bps: None,
        since_utc: Some("2026-05-09".into()),
        quote_note: None,
    }
}

impl Poe {
    /// A venue already discovered (tests and tools).
    pub fn with_pools(pools: Vec<Pool>, oracle: Option<Addr>) -> Self {
        let p = Self::default();
        p.merge(pools, oracle);
        p
    }

    fn merge(&self, pools: Vec<Pool>, oracle: Option<Addr>) {
        let mut inner = self.inner.write();
        for p in pools {
            inner.by_addr.insert(p.pool, p.clone());
            inner.by_market.insert(p.market.clone(), p);
        }
        if oracle.is_some() {
            inner.oracle = oracle;
        }
        inner.discovered = true;
    }

    /// The (pair, base wrapper, stable) combinations POE could list: every
    /// registered pair whose quote is a stable.
    #[allow(clippy::type_complexity)]
    fn combos(registry: &Registry) -> Vec<(String, String, Addr, u8, Addr, u8, String)> {
        registry
            .pairs
            .iter()
            .filter_map(|pair| {
                let asset = registry.asset_of(&pair.base)?;
                let base = registry.base_token_of(&pair.base)?;
                let stable = registry.tokens.get(&pair.quote).filter(|t| t.stable)?;
                Some((
                    pair.symbol.clone(),
                    asset.token.clone(),
                    base.address_bytes(),
                    base.decimals,
                    stable.address_bytes(),
                    stable.decimals,
                    stable.symbol.clone(),
                ))
            })
            .collect()
    }
}

#[async_trait]
impl Venue for Poe {
    fn id(&self) -> &str {
        ID
    }

    fn meta(&self) -> Vec<VenueMeta> {
        vec![meta()]
    }

    async fn discover(&self, cx: &ChainCx<'_>) -> Result<(), VenueError> {
        let combos = Self::combos(cx.registry);
        let calls: Vec<(Address, getPoolCall)> = combos
            .iter()
            .map(|c| (FACTORY, getPoolCall { tokenX: Address::from(c.2), tokenY: Address::from(c.4) }))
            .collect();
        let pools = call_many(cx.rpc, &calls, At::Latest).await?;
        let mut candidates = Vec::new();
        for (c, r) in combos.iter().zip(pools) {
            // Fail closed: a configured lookup that errors holds discovery.
            let addr = r.map_err(|e| VenueError::Chain(format!("POE getPool for {}: {e}", c.0)))?;
            if addr != Address::ZERO {
                candidates.push((to_addr(addr), c));
            }
        }
        if candidates.is_empty() {
            self.merge(Vec::new(), None);
            tracing::info!(target: "venues", "POE: 0 base/stable pool(s)");
            return Ok(());
        }
        let tok_calls: Vec<(Address, getTokensCall)> =
            candidates.iter().map(|(p, _)| (Address::from(*p), getTokensCall {})).collect();
        let tokens = call_many(cx.rpc, &tok_calls, At::Latest).await?;
        // The shared oracle, from the first pool; a failed read only defers gas.
        let oracle = call(cx.rpc, Address::from(candidates[0].0), &getOracleCall {}, At::Latest)
            .await
            .ok()
            .filter(|o| *o != Address::ZERO)
            .map(to_addr);
        let mut found = Vec::new();
        for ((pool, c), r) in candidates.iter().zip(tokens) {
            let t = r.map_err(|e| VenueError::Chain(format!("POE getTokens for {}: {e}", addr_hex(pool))))?;
            found.push(Pool {
                pool: *pool,
                market: c.0.clone(),
                base_is_x: to_addr(t.tokenX) == c.2,
                base_token: c.1.clone(),
                base_dec: c.3,
                stable_sym: c.6.clone(),
                stable_dec: c.5,
            });
        }
        // Merge, never replace: a partial answer must not shrink what is tailed.
        self.merge(found, oracle);
        tracing::info!(target: "venues", "POE: {} base/stable pool(s)", self.inner.read().by_market.len());
        Ok(())
    }

    fn watch(&self) -> Result<WatchSet, VenueError> {
        let inner = self.inner.read();
        if !inner.discovered {
            return Err(VenueError::NotReady("POE discovery unavailable".into()));
        }
        let mut w = WatchSet::default();
        for addr in inner.by_addr.keys() {
            w.logs.insert(*addr, TopicFilter::Topics(HashSet::from([logs::topic0::<Swap>()])));
        }
        if let Some(o) = inner.oracle {
            w.txn_input.insert(o);
        }
        Ok(w)
    }

    fn decode(&self, _cx: &DecodeCx<'_>, block: &FinalBlock) -> Result<Vec<Fill>, VenueError> {
        let inner = self.inner.read();
        let mut out = Vec::new();
        for l in &block.logs {
            let Some(p) = inner.by_addr.get(&l.address) else { continue };
            let Some(s) = logs::decode::<Swap>(l) else { continue };
            // swapXtoY sends X→Y, so the input is the base exactly when swapXtoY == baseIsX.
            let input_is_base = s.swapXtoY == p.base_is_x;
            let (base_raw, stable_raw) =
                if input_is_base { (s.actualAmountIn, s.amountOut) } else { (s.amountOut, s.actualAmountIn) };
            let base_amount = from_units(base_raw, p.base_dec);
            let usd = from_units(stable_raw, p.stable_dec);
            if base_amount <= 0.0 || usd <= 0.0 {
                continue;
            }
            out.push(Fill {
                id: fill_id(ID, &l.tx_hash, l.log_index),
                venue_id: ID.into(),
                market: p.market.clone(),
                // Spent base ⇒ sell.
                side: if input_is_base { Side::Sell } else { Side::Buy },
                // Attribution is the core's job: never claim DIRECT here.
                category: FillCategory::Unknown,
                usd,
                base_amount,
                exec_px: usd / base_amount,
                px_approx: false,
                tx_hash: crate::util::b32_hex(&l.tx_hash),
                // viem hands decoded addresses checksummed; today's label keeps that case.
                to: short_hex(&s.recipient.to_string()),
                router: None,
                pool: format!("poe {}", &addr_hex(&p.pool)[..8]),
                block_number: block.number,
                ts: block.time_ms(),
                markouts_bps: vec![None; 5],
                time_source: None,
            });
        }
        Ok(out)
    }

    /// getQuote(swapXtoY, amountIn) per pool × size × side, pinned to the
    /// block: buying the base spends `size` of the stable; selling spends the
    /// base worth `size`. Price = stable per base, all-in.
    async fn quote(&self, cx: &QuoteCx<'_>, sizes_usd: &[f64]) -> Result<Vec<QuoteRow>, VenueError> {
        let pools: Vec<Pool> = {
            let inner = self.inner.read();
            let mut v: Vec<Pool> = inner.by_market.values().cloned().collect();
            v.sort_by(|a, b| a.market.cmp(&b.market));
            v
        };
        struct Leg {
            market: String,
            size: f64,
            buy: bool,
            req_in: alloy_primitives::U256,
            in_dec: u8,
            out_dec: u8,
            base_px: f64,
        }
        let mut legs = Vec::new();
        let mut calls = Vec::new();
        for p in &pools {
            let base_px = cx.pricer.pair_mid(&p.market);
            if base_px <= 0.0 {
                continue;
            }
            for &size in sizes_usd {
                let buy_in = to_units(size, p.stable_dec);
                legs.push(Leg {
                    market: p.market.clone(),
                    size,
                    buy: true,
                    req_in: buy_in,
                    in_dec: p.stable_dec,
                    out_dec: p.base_dec,
                    base_px,
                });
                calls.push((Address::from(p.pool), getQuoteCall { swapXtoY: !p.base_is_x, amountIn: buy_in }));
                let sell_in = to_units(cx.pricer.token_for_usd(&p.base_token, size), p.base_dec);
                legs.push(Leg {
                    market: p.market.clone(),
                    size,
                    buy: false,
                    req_in: sell_in,
                    in_dec: p.base_dec,
                    out_dec: p.stable_dec,
                    base_px,
                });
                calls.push((Address::from(p.pool), getQuoteCall { swapXtoY: p.base_is_x, amountIn: sell_in }));
            }
        }
        if calls.is_empty() {
            return Ok(Vec::new());
        }
        let res = quote_many(cx.exec, &calls, cx.block).await?;
        if let Some(Err(first)) = res.first().filter(|_| res.iter().all(Result::is_err)) {
            return Err(VenueError::Chain(format!("POE: every getQuote failed (first: {first})")));
        }
        let mut rows: Vec<QuoteRow> = Vec::new();
        for (l, r) in legs.iter().zip(res) {
            let Ok(q) = r else { continue };
            if q.amountOut.is_zero() || q.actualAmountIn.is_zero() {
                continue;
            }
            let in_h = from_units(q.actualAmountIn, l.in_dec);
            let out_h = from_units(q.amountOut, l.out_dec);
            if in_h <= 0.0 || out_h <= 0.0 {
                continue;
            }
            let px = if l.buy { in_h / out_h } else { out_h / in_h };
            let bps = (px / l.base_px - 1.0) * 1e4;
            let full = q.actualAmountIn
                >= l.req_in * alloy_primitives::U256::from(999u32) / alloy_primitives::U256::from(1000u32);
            let fee_bps = (to_f64(q.feeIn) / to_f64(q.actualAmountIn) + to_f64(q.feeOut) / to_f64(q.amountOut)) * 1e4;
            let idx = match rows.iter().position(|x| x.market == l.market && x.size_usd == l.size) {
                Some(i) => i,
                None => {
                    rows.push(QuoteRow {
                        venue_id: ID.into(),
                        market: l.market.clone(),
                        size_usd: l.size,
                        bid_bps: 0.0,
                        ask_bps: 0.0,
                        bid_px: 0.0,
                        ask_px: 0.0,
                        spread_bps: 0.0,
                        filled_full: true,
                        one_sided: None,
                        fee_bps: 0.0,
                        cex_ask_bps: None,
                        cex_bid_bps: None,
                        ts: 0.0,
                    });
                    rows.len() - 1
                }
            };
            let row = &mut rows[idx];
            if l.buy {
                row.ask_bps = bps;
                row.ask_px = px;
            } else {
                row.bid_bps = bps;
                row.bid_px = px;
            }
            row.fee_bps = row.fee_bps.max(fee_bps);
            row.filled_full &= full;
        }
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as f64)
            .unwrap_or(0.0);
        for r in &mut rows {
            r.spread_bps = r.ask_bps - r.bid_bps;
            r.ts = ts;
        }
        rows.retain(|r| r.ask_px > 0.0 && r.bid_px > 0.0);
        Ok(rows)
    }

    fn markets(&self) -> Vec<String> {
        let mut m: Vec<String> = self.inner.read().by_market.keys().cloned().collect();
        m.sort();
        m
    }

    fn entry_points(&self) -> Vec<EntryPoint> {
        self.inner.read().by_addr.keys().map(|a| EntryPoint { address: *a, router: None }).collect()
    }

    fn gas_sources(&self) -> Result<Option<GasSources>, VenueError> {
        match self.inner.read().oracle {
            Some(o) => Ok(Some(GasSources { destinations: vec![o], ..GasSources::default() })),
            None => Err(VenueError::NotReady("POE oracle not resolved yet".into())),
        }
    }

    async fn lp_pnl_usd(&self, cx: &DayCx<'_>) -> Result<Option<f64>, VenueError> {
        let pools: Vec<Address> = {
            let inner = self.inner.read();
            if !inner.discovered {
                return Err(VenueError::NotReady("POE discovery unavailable".into()));
            }
            inner.by_addr.keys().map(|a| Address::from(*a)).collect()
        };
        // A pool deployed during the day has no code at the open: its reads
        // would answer nothing, so leave it out (Crystal, Hanji).
        let live = crate::lp::has_code(cx.rpc, &pools, cx.open).await?;
        let pools: Vec<Address> = pools.into_iter().zip(live).filter_map(|(p, ok)| ok.then_some(p)).collect();
        if pools.is_empty() {
            return Ok(None);
        }
        let (open, close) = (At::Number(cx.open), At::Number(cx.close));
        let toks: Vec<(Address, getTokensCall)> = pools.iter().map(|&p| (p, getTokensCall {})).collect();
        let supply: Vec<(Address, totalSupplyCall)> = pools.iter().map(|&p| (p, totalSupplyCall {})).collect();
        let bal: Vec<(Address, getBalancesCall)> = pools.iter().map(|&p| (p, getBalancesCall {})).collect();
        let toks = all(call_many(cx.rpc, &toks, close).await?)?;
        let s_open = all(call_many(cx.rpc, &supply, open).await?)?;
        let s_close = all(call_many(cx.rpc, &supply, close).await?)?;
        let b_open = all(call_many(cx.rpc, &bal, open).await?)?;
        let b_close = all(call_many(cx.rpc, &bal, close).await?)?;
        // Each swap's fees (feeIn in the input token, feeOut in the output
        // token), for the blocks after the open's state through the close's.
        let mut fees = vec![(U256::ZERO, U256::ZERO); pools.len()];
        let window = std::sync::atomic::AtomicU64::new(1000);
        let swaps = crate::logs::scan_logs(
            cx.rpc,
            &pools,
            &[alloy_primitives::B256::from(logs::topic0::<Swap>())],
            cx.open + 1,
            cx.close,
            &window,
        )
        .await?;
        for (_, l) in swaps {
            let Some(i) = pools.iter().position(|p| *p == Address::from(l.address)) else { continue };
            let s = logs::decode::<Swap>(&l).ok_or_else(|| VenueError::Chain("POE: malformed Swap log".into()))?;
            let (fx, fy) = if s.swapXtoY { (s.feeIn, s.feeOut) } else { (s.feeOut, s.feeIn) };
            fees[i].0 += fx;
            fees[i].1 += fy;
        }
        let held = |tk: Address, open, close| {
            let t = cx.registry.token_by_address(&to_addr(tk));
            crate::lp::Held {
                token_key: t.map(|(k, _)| k.to_string()),
                decimals: t.map_or(0, |(_, t)| t.decimals),
                open,
                close,
            }
        };
        let mut days = Vec::with_capacity(2 * pools.len());
        for i in 0..pools.len() {
            let (t, bo, bc, s) = (&toks[i], &b_open[i], &b_close[i], s_open[i]);
            days.push(crate::lp::VaultDay {
                supply_open: s,
                per_open: s,
                per_close: s_close[i],
                held: vec![held(t.tokenX, bo.x, bc.x), held(t.tokenY, bo.y, bc.y)],
            });
            // The day's fees belong to the pool's LPs as a whole: one
            // "share" that held none at the open.
            days.push(crate::lp::VaultDay {
                supply_open: U256::from(u8::from(!s.is_zero())),
                per_open: U256::from(1u8),
                per_close: U256::from(1u8),
                held: vec![held(t.tokenX, U256::ZERO, fees[i].0), held(t.tokenY, U256::ZERO, fees[i].1)],
            });
        }
        crate::lp::vaults_pnl_usd(&days, |k| cx.pricer.usd_for_token(k, 1.0)).map_err(VenueError::NotReady)
    }

    fn history_from_utc(&self) -> Option<&'static str> {
        Some("2026-05-09")
    }
}
