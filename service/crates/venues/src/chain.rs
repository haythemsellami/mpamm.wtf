//! Contract reads, ABI-encoded with alloy. Discovery reads the node (`Rpc`):
//! one call, or many in JSON-RPC batches (the node runs a batch in
//! parallel). A quote reads through its job's executor (`QuoteCx.exec`),
//! pinned to the job's block, and names a failed read the same way.

use alloy_primitives::Address;
use alloy_sol_types::SolCall;
use mpamm_chain::{Rpc, BATCH};
use mpamm_core::{BlockRef, CallExecutor, CallSpec, VenueError};
use serde_json::json;

use crate::quote_health::leg_reason;

/// Which state a discovery read sees.
#[derive(Debug, Clone, Copy)]
pub enum At {
    Latest,
    Number(u64),
}

impl At {
    fn tag(self) -> serde_json::Value {
        match self {
            At::Latest => json!("latest"),
            At::Number(n) => json!(mpamm_chain::quantity(n)),
        }
    }
}

/// Every read carries an explicit gas limit under 8.1M: the node runs such
/// calls in its 1,000-slot pool; a call without one can end up in the
/// 20-slot pool for heavy calls (docs/architecture.md → `eth_call` pools).
pub const CALL_GAS: u64 = 8_000_000;

fn request<C: SolCall>(to: Address, call: &C) -> serde_json::Value {
    json!({
        "to": to.to_string(),
        "data": format!("0x{}", mpamm_ring::hex(&call.abi_encode())),
        "gas": mpamm_chain::quantity(CALL_GAS),
    })
}

fn decode<C: SolCall>(v: &serde_json::Value) -> Result<C::Return, VenueError> {
    let hex =
        v.as_str().and_then(|s| s.strip_prefix("0x")).ok_or_else(|| VenueError::Chain("eth_call result".into()))?;
    let bytes = (0..hex.len() / 2)
        .map(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16))
        .collect::<Result<Vec<u8>, _>>()
        .map_err(|_| VenueError::Chain("eth_call hex".into()))?;
    C::abi_decode_returns(&bytes).map_err(|e| VenueError::Chain(format!("{}: {e}", C::SIGNATURE)))
}

pub async fn call<C: SolCall>(rpc: &Rpc, to: Address, call: &C, at: At) -> Result<C::Return, VenueError> {
    let v = rpc
        .call("eth_call", json!([request(to, call), at.tag()]))
        .await
        .map_err(|e| VenueError::Chain(format!("{} on {to}: {e}", C::SIGNATURE)))?;
    decode::<C>(&v)
}

/// Many calls of one kind, sent as concurrent batches of [`BATCH`]; each
/// result separately, in order.
pub async fn call_many<C: SolCall>(
    rpc: &Rpc,
    calls: &[(Address, C)],
    at: At,
) -> Result<Vec<Result<C::Return, VenueError>>, VenueError> {
    if calls.is_empty() {
        return Ok(Vec::new());
    }
    let params: Vec<(&str, serde_json::Value)> =
        calls.iter().map(|(to, c)| ("eth_call", json!([request(*to, c), at.tag()]))).collect();
    let parts = futures_util::future::join_all(params.chunks(BATCH).map(|chunk| rpc.batch(chunk))).await;
    let mut out = Vec::with_capacity(calls.len());
    for part in parts {
        let part = part.map_err(|e| VenueError::Chain(format!("{} batch: {e}", C::SIGNATURE)))?;
        out.extend(part.into_iter().map(|r| match r {
            Ok(v) => decode::<C>(&v),
            Err(e) => Err(VenueError::Chain(format!("{}: {e}", C::SIGNATURE))),
        }));
    }
    Ok(out)
}

/// A call as an executor runs it, with the explicit gas every read carries;
/// `from` is the caller (`None`: the zero address).
pub fn spec<C: SolCall>(to: Address, call: &C, from: Option<Address>) -> CallSpec {
    CallSpec { from: from.map(Address::into_array), to: to.into_array(), data: call.abi_encode(), gas_limit: CALL_GAS }
}

/// One call's decoded return, or why there is none (its outcome's
/// `into_result`) after the call's signature, as [`call_many`] names a
/// failed read: `quoteXToY(uint256): rpc error 3: execution reverted:
/// paused (reverted: paused)`.
pub fn returns<C: SolCall>(read: &Result<Vec<u8>, String>) -> Result<C::Return, VenueError> {
    let fail = |e: String| VenueError::Chain(format!("{}: {e}", C::SIGNATURE));
    match read {
        Ok(data) => C::abi_decode_returns(data).map_err(|e| fail(e.to_string())),
        Err(e) => Err(fail(e.clone())),
    }
}

/// A quote job's calls of one kind through its executor, at its block; each
/// result separately, in order. A batch that fails as a whole fails them all.
pub async fn quote_many<C: SolCall>(
    exec: &dyn CallExecutor,
    calls: &[(Address, C)],
    block: BlockRef,
) -> Result<Vec<Result<C::Return, VenueError>>, VenueError> {
    if calls.is_empty() {
        return Ok(Vec::new());
    }
    let specs: Vec<CallSpec> = calls.iter().map(|(to, c)| spec(*to, c, None)).collect();
    let out = exec
        .call_batch(&specs, block)
        .await
        .map_err(|e| VenueError::Chain(format!("{} batch: {}", C::SIGNATURE, leg_reason(&e))))?;
    Ok(out.into_iter().map(|o| returns::<C>(&o.into_result())).collect())
}
