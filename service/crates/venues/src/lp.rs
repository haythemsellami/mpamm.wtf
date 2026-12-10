//! LP PnL of a share vault (`Venue::lp_pnl_usd` for third-party venues):
//! what one share holds at a day's open and close, valued at the close.
//! A day's PnL is supply(open) × Σ tokens (held per share at the close −
//! held per share at the open) × the token's price at the close, the same
//! meaning as BTR's supply × Δindex: deposits and withdrawals mint and burn
//! shares at the share's value without moving it. Holdings are valued at the
//! close on both ends, so the figure is what the LPs earned in tokens (fees,
//! spread), not the revaluation of the inventory they held at the open.
//! ponytail: not flow-adjusted, as BTR's; shares minted or burned during
//! the day count at the open's supply. Upgrade path: the share token's
//! mint/burn logs, each priced at the share's value in its block.

use alloy_primitives::U256;

use crate::util::to_f64;

/// One token behind a vault's shares: raw amounts held by `per_open` and
/// `per_close` shares (the totals and supplies, or one share's preview).
#[derive(Debug, Clone, PartialEq)]
pub struct Held {
    /// The registry token key; `None` = not registered (left out).
    pub token_key: Option<String>,
    pub decimals: u8,
    pub open: U256,
    pub close: U256,
}

/// One vault's day: its share supply at the open and the tokens behind
/// `per_open` / `per_close` shares.
#[derive(Debug, Clone, PartialEq)]
pub struct VaultDay {
    pub supply_open: U256,
    pub per_open: U256,
    pub per_close: U256,
    pub held: Vec<Held>,
}

/// Σ vaults supply(open) × Δ(held per share) × price (`usd` = USD per whole
/// token, 0 = no price yet). No shares at the open = nothing earned; no
/// shares at the close (every LP left) = 0, since what they earned needs
/// the burn logs. A registered token whose holding per share moved but
/// `usd` prices at 0 fails the day (retry later), never a partial sum.
/// Unregistered tokens are left out; `Ok(None)` when no token is registered.
pub fn vaults_pnl_usd(vaults: &[VaultDay], usd: impl Fn(&str) -> f64) -> Result<Option<f64>, String> {
    let mut total = None;
    for v in vaults {
        for h in &v.held {
            let Some(key) = h.token_key.as_deref() else { continue };
            let sum = total.get_or_insert(0.0);
            if v.supply_open.is_zero() || v.per_open.is_zero() || v.per_close.is_zero() {
                continue;
            }
            let scale = 10f64.powi(i32::from(h.decimals));
            let open = to_f64(h.open) / to_f64(v.per_open) / scale;
            let close = to_f64(h.close) / to_f64(v.per_close) / scale;
            if close == open {
                continue;
            }
            let px = usd(key);
            if px.is_nan() || px <= 0.0 {
                return Err(format!("{key} moved but has no price yet"));
            }
            *sum += to_f64(v.supply_open) * (close - open) * px;
        }
    }
    Ok(total)
}

/// Every answer of a `call_many`, or its first error.
pub fn all<T>(answers: Vec<Result<T, mpamm_core::VenueError>>) -> Result<Vec<T>, mpamm_core::VenueError> {
    answers.into_iter().collect()
}
