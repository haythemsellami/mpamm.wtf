//! Reads of state the mirror doesn't hold, pinned to one block hash: what
//! seeds the base (always at a final block's hash) and what a call the
//! mirror can't serve yet reads to find the rest of what it would read.

use std::time::Duration;

use alloy_primitives::{hex, Address, Bytes, B256, U256};
use mpamm_chain::{parse_quantity, Rpc, RpcExecutor, PROPOSED_RETRY_MS};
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
                    let s = |v: &Value| v.as_str().map(str::to_string).ok_or("account read: not a string");
                    let balance = U256::from_str_radix(s(&three[0])?.trim_start_matches("0x"), 16)
                        .map_err(|e| format!("eth_getBalance: {e}"))?;
                    let nonce = parse_quantity(&three[1]).ok_or("eth_getTransactionCount: not a quantity")?;
                    let code = hex::decode(s(&three[2])?).map_err(|e| format!("eth_getCode: {e}"))?;
                    out.push(Fetched { balance, nonce, code: code.into() });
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

/// One batch, every answer required, retried while a just-proposed block's
/// state isn't readable yet (as the quote reads are).
async fn batch(rpc: &Rpc, params: &[(&str, Value)]) -> Result<Vec<Value>, String> {
    let mut pauses = PROPOSED_RETRY_MS.into_iter();
    loop {
        let answers = rpc.batch(params).await.map_err(|e| e.to_string())?;
        match answers.into_iter().collect::<Result<Vec<Value>, _>>() {
            Ok(values) => return Ok(values),
            Err(e) => match pauses.next().filter(|_| e.to_string().contains("Block requested not found")) {
                Some(ms) => tokio::time::sleep(Duration::from_millis(ms)).await,
                None => return Err(e.to_string()),
            },
        }
    }
}
