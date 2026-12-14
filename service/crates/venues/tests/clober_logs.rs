//! Clober's `RpcChain::logs` on a stub node: the getLogs filter must be ONE
//! OR-set at topic0. The flat list it replaced put Take at topic0,
//! BookManager.Open at topic1 and LiquidityVault.Open at topic2, a filter no
//! log matches, so every Open and Take went unseen without an error.

mod rpc_stub;

use mpamm_venues::clober::{CloberChain, RpcChain};
use rpc_stub::Stub;
use serde_json::{json, Value};

/// A log of `topic0` in block `block`.
fn log(topic0: &str, block: u64, index: u64) -> Value {
    json!({
        "blockNumber": format!("0x{block:x}"),
        "logIndex": format!("0x{index:x}"),
        "transactionIndex": "0x0",
        "transactionHash": format!("0x{}", "11".repeat(32)),
        "address": format!("0x{}", "22".repeat(20)),
        "topics": [topic0],
        "data": "0x",
    })
}

#[tokio::test]
async fn logs_are_one_topic0_or_set() {
    let stub = Stub::start(|method, params| {
        assert_eq!(method, "eth_getLogs");
        let filter = &params[0];
        let positions = filter["topics"].as_array().expect("getLogs topics");
        assert_eq!(positions.len(), 1, "one OR-set at topic0, got {}", filter["topics"]);
        let set: Vec<&str> =
            positions[0].as_array().expect("topics[0] is a list").iter().map(|t| t.as_str().unwrap()).collect();
        assert_eq!(set.len(), 3, "Clober's three events");
        Ok(Value::Array(vec![log(set[0], 101, 0), log(set[2], 102, 1)]))
    })
    .await;
    let logs = RpcChain::new(&stub.rpc()).logs(101, 103).await.unwrap();
    assert_eq!(logs.iter().map(|(b, _)| *b).collect::<Vec<_>>(), [101, 102]);
    // One range, one request: nothing narrowed.
    assert_eq!(stub.seen().len(), 1);
}
