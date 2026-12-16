//! Reads of state the mirror doesn't hold, pinned to one block hash: what
//! seeds the base (always at a final block's hash) and what a call the
//! mirror can't serve yet reads to find the rest of what it would read.

use std::time::Duration;

use alloy_primitives::{hex, Address, Bytes, B256, U256};
use mpamm_chain::{Rpc, RpcExecutor, PROPOSED_RETRY_MS};
use serde_json::{json, Value};

/// One account as the node holds it at a block.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fetched {
    pub balance: U256,
    pub nonce: u64,
    pub code: Bytes,
}

/// Blocking reads: the mirror calls them from the EVM's worker threads.
pub trait Fetch: Send + Sync {
    fn accounts(&self, addrs: &[Address], at: B256) -> Result<Vec<Fetched>, String>;
    fn storage(&self, slots: &[(Address, U256)], at: B256) -> Result<Vec<U256>, String>;
}

/// The local node over JSON-RPC. Each read blocks its thread on `handle`'s
/// runtime, so it must never run on a runtime thread.
pub struct RpcFetch {
    rpc: Rpc,
    exec: RpcExecutor,
    handle: tokio::runtime::Handle,
}

impl RpcFetch {
    pub fn new(rpc: Rpc, handle: tokio::runtime::Handle) -> Self {
        Self { exec: RpcExecutor::new(rpc.clone()), rpc, handle }
    }
}

/// Accounts per JSON-RPC batch (three calls each).
const ACCOUNTS_PER_BATCH: usize = 25;

impl Fetch for RpcFetch {
    fn accounts(&self, addrs: &[Address], at: B256) -> Result<Vec<Fetched>, String> {
        let pinned = json!({ "blockHash": hex::encode_prefixed(at), "requireCanonical": false });
        self.handle.block_on(async {
            let mut out = Vec::with_capacity(addrs.len());
            for chunk in addrs.chunks(ACCOUNTS_PER_BATCH) {
                let params: Vec<(&str, Value)> = chunk
                    .iter()
                    .flat_map(|a| {
                        let a = hex::encode_prefixed(a);
                        ["eth_getBalance", "eth_getTransactionCount", "eth_getCode"].map(|m| (m, json!([a, pinned])))
                    })
                    .collect();
                let answers = batch(&self.rpc, &params).await?;
                for three in answers.chunks(3) {
                    out.push(fetched(three)?);
                }
            }
            Ok::<_, String>(out)
        })
    }

    fn storage(&self, slots: &[(Address, U256)], at: B256) -> Result<Vec<U256>, String> {
        let reads: Vec<([u8; 20], [u8; 32])> = slots.iter().map(|(a, k)| (a.into_array(), k.to_be_bytes())).collect();
        let words = self.handle.block_on(self.exec.storage_at(&reads, at.0)).map_err(|e| e.to_string())?;
        words.into_iter().map(|w| w.map(U256::from_be_bytes)).collect()
    }
}

/// An account from its three answers (balance, nonce, code), as strictly as
/// the chain crate reads hex: `0x`, then hex digits only, and whole bytes of
/// code.
fn fetched(three: &[Value]) -> Result<Fetched, String> {
    let balance =
        digits(&three[0]).and_then(|d| U256::from_str_radix(d, 16).ok()).ok_or("eth_getBalance: not a quantity")?;
    let nonce = digits(&three[1])
        .and_then(|d| u64::from_str_radix(d, 16).ok())
        .ok_or("eth_getTransactionCount: not a quantity")?;
    let code = three[2]
        .as_str()
        .and_then(|s| s.strip_prefix("0x"))
        .filter(|d| d.len().is_multiple_of(2) && d.bytes().all(|b| b.is_ascii_hexdigit()))
        .and_then(|d| hex::decode(d).ok())
        .ok_or("eth_getCode: not hex data")?;
    Ok(Fetched { balance, nonce, code: code.into() })
}

/// A quantity's hex digits: `0x` and at least one digit, nothing else (no
/// sign, no second prefix, which `from_str_radix` and `trim` would take).
fn digits(v: &Value) -> Option<&str> {
    v.as_str()?.strip_prefix("0x").filter(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// One batch, every answer required, retried while a just-proposed block's
/// state isn't readable yet (as the quote reads are), whether the node says
/// so of one read or of the whole batch.
async fn batch(rpc: &Rpc, params: &[(&str, Value)]) -> Result<Vec<Value>, String> {
    let mut pauses = PROPOSED_RETRY_MS.into_iter();
    loop {
        let failed = match rpc.batch(params).await {
            Ok(answers) => match answers.into_iter().collect::<Result<Vec<Value>, _>>() {
                Ok(values) => return Ok(values),
                Err(e) => e.to_string(),
            },
            Err(e) => e.to_string(),
        };
        match pauses.next().filter(|_| failed.contains("Block requested not found")) {
            Some(ms) => tokio::time::sleep(Duration::from_millis(ms)).await,
            None => return Err(failed),
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn an_account_is_read_strictly() {
        let got = fetched(&[json!("0x1bc16d674ec80000"), json!("0x2a"), json!("0x5f35")]).unwrap();
        let want = Fetched {
            balance: U256::from(2_000_000_000_000_000_000u128),
            nonce: 42,
            code: Bytes::from(vec![0x5f, 0x35]),
        };
        assert_eq!(got, want);
        assert_eq!(fetched(&[json!("0x0"), json!("0x0"), json!("0x")]).unwrap().code, Bytes::new());
        for bad in [
            [json!("1bc16d"), json!("0x0"), json!("0x")],
            [json!("0x-1"), json!("0x0"), json!("0x")],
            [json!("0x0x1"), json!("0x0"), json!("0x")],
            [json!("0x"), json!("0x0"), json!("0x")],
            [json!("0x0"), json!("0x+2"), json!("0x")],
            [json!("0x0"), json!("0x0"), json!("5f35")],
            [json!("0x0"), json!("0x0"), json!("0x5f3")],
            [json!("0x0"), json!("0x0"), json!("0x0x5f")],
            [json!("0x0"), json!("0x0"), json!(null)],
        ] {
            assert!(fetched(&bad).is_err(), "{bad:?}");
        }
    }
}
