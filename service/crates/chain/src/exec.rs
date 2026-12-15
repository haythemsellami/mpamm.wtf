//! Quote reads over JSON-RPC (docs/architecture.md → Reads (`CallExecutor`)):
//! a batch of `eth_call`s, or raw storage words, pinned to one block hash.
//! `mpamm-core` defines the `CallExecutor` trait over these shapes and
//! implements it for [`RpcExecutor`] there (the core depends on this crate,
//! so the trait can't live here); the in-process EVM (`mpamm-evm`) answers
//! the same shapes.

use std::time::Duration;

use serde_json::{json, Value};

use crate::{parse_b32, quantity, Rpc, RpcError, DATA_BYTES, MESSAGE_CHARS};

/// One read-only call, as `eth_call` runs it.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CallSpec {
    /// The caller and origin. `None` is `eth_call`'s default, the zero
    /// address, which Metric v1's attributed oracles require; Lunarbase's
    /// quoters run from its whitelisted route.
    pub from: Option<[u8; 20]>,
    pub to: [u8; 20],
    pub data: Vec<u8>,
    /// Explicit on every quote read (8M): the node runs such calls in its
    /// pool for light calls.
    pub gas_limit: u64,
}

/// How one call ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CallOutcome {
    Return(Vec<u8>),
    /// The contract reverted, with its revert data: what names the reason
    /// (`Error(string)`, `Panic(uint256)` or a custom error), so a venue
    /// classifies a revert the same whoever executed the call.
    Revert(Vec<u8>),
    /// Out of gas, any other node error, or a block whose state can't be read.
    Error(String),
}

impl CallOutcome {
    /// The return data, or why there is none. A revert reads as monad-rpc's
    /// error for it does (`rpc error 3: execution reverted: maker: balance
    /// (reverted: maker: balance)`) whoever ran the call, so a venue's
    /// errors, and what it classifies by them, don't change with its
    /// executor.
    pub fn into_result(self) -> Result<Vec<u8>, String> {
        match self {
            CallOutcome::Return(data) => Ok(data),
            CallOutcome::Revert(data) => {
                let message = revert_message(&data);
                let data = Some(hex(&data[..data.len().min(DATA_BYTES)]));
                Err(RpcError::Rpc { code: REVERTED, message, data }.to_string())
            }
            CallOutcome::Error(e) => Err(e),
        }
    }
}

/// Calls per JSON-RPC request when many are sent: the node answers several
/// smaller requests in parallel faster than one large one (on the node host,
/// 200 cheap calls: 8.2 ms as one batch, 4.5 ms as 8 concurrent batches of
/// 25, 8.9 ms as 20 of 10).
pub const BATCH: usize = 25;

/// A block announced as Proposed has its state readable a few ms after the
/// announcement (measured 3–5 ms, at most 9), so a batch pinned to its hash
/// retries "Block requested not found" with these pauses (≈ 40 ms in all)
/// before failing. Any other error fails at once.
pub const PROPOSED_RETRY_MS: [u64; 6] = [2, 3, 5, 8, 10, 12];

/// The node's answer for a block whose state it can't read (yet).
const NOT_READABLE: &str = "Block requested not found";

/// The error code of a call that reverted (monad-rpc since v0.15.2, as
/// geth): its `data` is the revert data.
pub const REVERTED: i64 = 3;

/// Quote reads on one node: every read pinned to the block hash (EIP-1898),
/// sent as concurrent batches of [`BATCH`], each batch retried while a
/// just-proposed block's state isn't readable. A call the node reports
/// reverted with its revert data is a [`CallOutcome::Revert`]; any other
/// failure keeps the node's message.
#[derive(Debug, Clone)]
pub struct RpcExecutor {
    rpc: Rpc,
}

impl RpcExecutor {
    pub fn new(rpc: Rpc) -> Self {
        Self { rpc }
    }

    /// The node's label (`local`, `hot`).
    pub fn label(&self) -> &str {
        self.rpc.label()
    }

    /// Every call at the block, each outcome in order. An `Err` is a batch
    /// that failed as a whole (transport, HTTP, a malformed answer).
    pub async fn eth_calls(&self, calls: &[CallSpec], block_hash: [u8; 32]) -> Result<Vec<CallOutcome>, RpcError> {
        let at = pinned(block_hash);
        let params: Vec<(&str, Value)> = calls.iter().map(|c| ("eth_call", json!([call_object(c), at]))).collect();
        Ok(self.batches(&params).await?.into_iter().map(call_outcome).collect())
    }

    /// `eth_getStorageAt` of each (contract, slot) at the block, in order.
    pub async fn storage_at(
        &self,
        reads: &[([u8; 20], [u8; 32])],
        block_hash: [u8; 32],
    ) -> Result<Vec<Result<[u8; 32], String>>, RpcError> {
        let at = pinned(block_hash);
        let params: Vec<(&str, Value)> =
            reads.iter().map(|(a, slot)| ("eth_getStorageAt", json!([hex(a), hex(slot), at]))).collect();
        let words = self.batches(&params).await?.into_iter().map(|r| match r {
            Ok(v) => parse_b32(&v).ok_or_else(|| "eth_getStorageAt result".to_string()),
            Err(e) => Err(e.to_string()),
        });
        Ok(words.collect())
    }

    /// Concurrent batches of [`BATCH`], every answer in order; the first
    /// batch that failed as a whole fails them all.
    async fn batches(&self, params: &[(&str, Value)]) -> Result<Vec<Result<Value, RpcError>>, RpcError> {
        let parts = futures_util::future::join_all(params.chunks(BATCH).map(|chunk| self.batch(chunk))).await;
        let mut out = Vec::with_capacity(params.len());
        for part in parts {
            out.extend(part?);
        }
        Ok(out)
    }

    /// One batch, retried while the block's state isn't readable: it is
    /// readable for every call of a batch or for none.
    async fn batch(&self, params: &[(&str, Value)]) -> Result<Vec<Result<Value, RpcError>>, RpcError> {
        // A revert is an answer, whatever its reason says.
        let not_readable =
            |e: &RpcError| !matches!(e, RpcError::Rpc { code: REVERTED, .. }) && e.to_string().contains(NOT_READABLE);
        let mut pauses = PROPOSED_RETRY_MS.into_iter();
        loop {
            let out = self.rpc.batch(params).await;
            let unreadable = match &out {
                Ok(items) => items.iter().any(|r| r.as_ref().is_err_and(not_readable)),
                Err(e) => not_readable(e),
            };
            match pauses.next().filter(|_| unreadable) {
                Some(ms) => tokio::time::sleep(Duration::from_millis(ms)).await,
                None => return out,
            }
        }
    }
}

/// `0x`-prefixed lower-case hex.
fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(2 + 2 * bytes.len());
    s.push_str("0x");
    for b in bytes {
        s.push(DIGITS[usize::from(b >> 4)] as char);
        s.push(DIGITS[usize::from(b & 15)] as char);
    }
    s
}

/// The EIP-1898 block parameter: the block by hash, canonical or not (a
/// proposal is read before it is final).
fn pinned(hash: [u8; 32]) -> Value {
    json!({ "blockHash": hex(&hash), "requireCanonical": false })
}

/// A call's `eth_call` transaction object (the block parameter goes beside
/// it): discovery batches that read at a block number send the same one.
pub fn call_object(c: &CallSpec) -> Value {
    let mut req = json!({ "to": hex(&c.to), "data": hex(&c.data), "gas": quantity(c.gas_limit) });
    if let Some(from) = &c.from {
        req["from"] = json!(hex(from));
    }
    req
}

/// A node's answer to one `eth_call`. A revert is a [`CallOutcome::Revert`]
/// when the node words it as monad-rpc does, so its data says everything its
/// error did; a revert without its data, or worded otherwise, keeps the
/// node's words.
pub fn call_outcome(answer: Result<Value, RpcError>) -> CallOutcome {
    match answer {
        Ok(v) => match v.as_str().and_then(|s| s.strip_prefix("0x")).and_then(crate::bytes_raw) {
            Some(data) => CallOutcome::Return(data),
            None => CallOutcome::Error("eth_call result".into()),
        },
        Err(e) => {
            if let RpcError::Rpc { code: REVERTED, message, data: Some(d) } = &e {
                if let Some(data) = crate::bytes(d).filter(|data| revert_message(data) == *message) {
                    return CallOutcome::Revert(data);
                }
            }
            CallOutcome::Error(e.to_string())
        }
    }
}

/// monad-rpc's message for a revert: `execution reverted`, then the reason
/// alloy decodes from its data (monad-ethcall's `decode_revert_message`),
/// cut as an answer's message is.
fn revert_message(data: &[u8]) -> String {
    let decoded = alloy_sol_types::decode_revert_reason(data);
    let reason = decoded
        .as_deref()
        .map(|m| m.strip_prefix("revert: ").or_else(|| m.strip_prefix("panic: ")).unwrap_or(m).trim())
        .filter(|r| !r.is_empty());
    let message = match reason {
        Some(r) => format!("execution reverted: {r}"),
        None => "execution reverted".to_string(),
    };
    message.chars().take(MESSAGE_CHARS).collect()
}

#[cfg(test)]
mod tests;
