//! Decoding a watched log as a known event, and scanning a block range.

use std::sync::atomic::{AtomicU64, Ordering};

use alloy_primitives::{Address, B256};
use alloy_sol_types::SolEvent;
use mpamm_chain::{parse_b32, parse_quantity, quantity};
use mpamm_core::{FinalLog, VenueError};
use mpamm_registry::parse_address;

/// The log as `E`, if its topic0 is `E`'s and it decodes. A log that claims
/// to be `E` but doesn't decode is malformed: the caller skips it (one
/// malformed log never holds the cursor).
pub fn decode<E: SolEvent>(log: &FinalLog) -> Option<E> {
    if log.topic0().map(|t| B256::from(*t)) != Some(E::SIGNATURE_HASH) {
        return None;
    }
    let topics = log.topics.iter().map(|t| B256::from(*t));
    match E::decode_raw_log(topics, &log.data) {
        Ok(e) => Some(e),
        Err(err) => {
            tracing::warn!(target: "venues", "skipping a malformed {} log: {err}", E::SIGNATURE);
            None
        }
    }
}

pub fn topic0<E: SolEvent>() -> [u8; 32] {
    E::SIGNATURE_HASH.0
}

/// One log's block number and fields, as the node's JSON.
pub fn parse_log(l: &serde_json::Value) -> Option<(u64, FinalLog)> {
    Some((
        parse_quantity(&l["blockNumber"])?,
        FinalLog {
            log_index: parse_quantity(&l["logIndex"])? as u32,
            txn_index: parse_quantity(&l["transactionIndex"])? as u32,
            tx_hash: parse_b32(&l["transactionHash"])?,
            address: parse_address(l["address"].as_str()?)?,
            topics: l["topics"].as_array()?.iter().map(parse_b32).collect::<Option<Vec<_>>>()?,
            data: mpamm_core::block::hex_bytes(l["data"].as_str()?)?,
        },
    ))
}

/// Logs from `addresses` with one of `topics` in topic0 over blocks `from..=to`: one
/// `window`-block eth_getLogs per call, 25 calls per batch, the page discarded
/// and re-read from the same block at 100 when the node caps a range (as the
/// public RPC does, which stores 100 in `window` for the next call). `window`
/// belongs to the caller so a range cap costs the narrower window once, not
/// per call. Answers in chain order.
pub async fn scan_logs(
    rpc: &mpamm_chain::Rpc,
    addresses: &[Address],
    topics: &[B256],
    from: u64,
    to: u64,
    window: &AtomicU64,
) -> Result<Vec<(u64, FinalLog)>, VenueError> {
    let addresses: Vec<String> = addresses.iter().map(|a| a.to_string()).collect();
    let topics: Vec<String> = topics.iter().map(|t| t.to_string()).collect();
    let mut out = Vec::new();
    let mut start = from;
    while start <= to {
        let w = window.load(Ordering::Relaxed);
        let mut calls = Vec::new();
        let mut s = start;
        while s <= to && calls.len() < 25 {
            let e = (s + w - 1).min(to);
            calls.push((
                "eth_getLogs",
                serde_json::json!([{
                    "fromBlock": quantity(s),
                    "toBlock": quantity(e),
                    "address": addresses,
                    // One OR-set at topic0: a flat list would put each hash in
                    // its own position, which only a log carrying all of them
                    // matches.
                    "topics": [topics],
                }]),
            ));
            s = e + 1;
        }
        let answers = rpc.batch(&calls).await.map_err(|e| VenueError::Chain(format!("getLogs: {e}")))?;
        let mut page = Vec::new();
        let mut narrowed = false;
        for a in answers {
            match a {
                Ok(v) => {
                    for l in v.as_array().ok_or_else(|| VenueError::Chain("getLogs answer".into()))? {
                        page.push(parse_log(l).ok_or_else(|| VenueError::Chain("malformed log".into()))?);
                    }
                }
                Err(e) if w > 100 && e.to_string().contains("range") => {
                    window.store(100, Ordering::Relaxed);
                    narrowed = true;
                    break;
                }
                Err(e) => return Err(VenueError::Chain(format!("getLogs: {e}"))),
            }
        }
        if !narrowed {
            out.extend(page);
            start = s;
        }
    }
    out.sort_by_key(|(b, l)| (*b, l.log_index));
    Ok(out)
}
