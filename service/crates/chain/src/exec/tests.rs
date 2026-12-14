use std::{
    net::SocketAddr,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use axum::{routing::post, Json, Router};
use serde_json::{json, Value};

use super::*;

/// One JSON-RPC call as the node saw it: the HTTP request it came in, its
/// method and params.
type Seen = (usize, String, Value);

/// A handler's answer to one call: its `result`, or its `error` object.
type Answer = Result<Value, Value>;

/// A node answering each call with `handler(request, method, params)`,
/// batches in reverse order (ids must re-pair them), recording every call.
async fn node(
    handler: impl Fn(usize, &str, &Value) -> Answer + Send + Sync + 'static,
) -> (SocketAddr, Arc<Mutex<Vec<Seen>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let requests = Arc::new(AtomicUsize::new(0));
    let (handler, log) = (Arc::new(handler), seen.clone());
    let route = move |Json(body): Json<Value>| {
        let (handler, log, requests) = (handler.clone(), log.clone(), requests.clone());
        async move {
            let request = requests.fetch_add(1, Ordering::SeqCst);
            let answer = |call: &Value| {
                let method = call["method"].as_str().unwrap_or_default();
                log.lock().unwrap().push((request, method.to_string(), call["params"].clone()));
                match handler(request, method, &call["params"]) {
                    Ok(result) => json!({ "jsonrpc": "2.0", "id": call["id"], "result": result }),
                    Err(error) => json!({ "jsonrpc": "2.0", "id": call["id"], "error": error }),
                }
            };
            Json(match &body {
                Value::Array(calls) => {
                    let mut answers: Vec<Value> = calls.iter().map(answer).collect();
                    answers.reverse();
                    Value::Array(answers)
                }
                call => answer(call),
            })
        }
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, Router::new().route("/", post(route))).await.unwrap() });
    (addr, seen)
}

fn exec(addr: SocketAddr) -> RpcExecutor {
    RpcExecutor::new(Rpc::new("test", format!("http://{addr}"), Duration::from_secs(5)))
}

fn call(data: &[u8]) -> CallSpec {
    CallSpec { from: None, to: [0x11; 20], data: data.to_vec(), gas_limit: 8_000_000 }
}

/// The call's calldata, echoed back as its return data.
fn echo(_: usize, _: &str, params: &Value) -> Answer {
    Ok(params[0]["data"].clone())
}

const HASH: [u8; 32] = [0xab; 32];

/// Error("maker: balance"), as a contract reverts with it.
const MAKER_BALANCE: &str = "0x08c379a0\
    0000000000000000000000000000000000000000000000000000000000000020\
    000000000000000000000000000000000000000000000000000000000000000e\
    6d616b65723a2062616c616e6365000000000000000000000000000000000000";

const NOT_FOUND: &str = "Block requested not found. Request might be querying historical state that is not available.";

#[tokio::test]
async fn many_calls_go_as_concurrent_batches_of_25_in_order() {
    let (addr, seen) = node(echo).await;
    let calls: Vec<CallSpec> = (0..60u8).map(|i| call(&[i, 0xee])).collect();
    let out = exec(addr).eth_calls(&calls, HASH).await.unwrap();
    assert_eq!(out, (0..60u8).map(|i| CallOutcome::Return(vec![i, 0xee])).collect::<Vec<_>>());
    let seen = seen.lock().unwrap();
    let per_request = |r: usize| seen.iter().filter(|s| s.0 == r).count();
    let mut sizes: Vec<usize> = (0..3).map(per_request).collect();
    sizes.sort_unstable();
    assert_eq!(sizes, [10, 25, 25], "60 calls in batches of 25: three requests");
    assert!(seen.iter().all(|s| s.0 < 3));
}

#[tokio::test]
async fn a_call_carries_its_gas_and_the_block_hash_and_a_sender_only_when_it_has_one() {
    let (addr, seen) = node(echo).await;
    let whitelisted = CallSpec { from: Some([0xcd; 20]), ..call(&[1]) };
    exec(addr).eth_calls(&[call(&[0xde, 0xad]), whitelisted], HASH).await.unwrap();
    let seen = seen.lock().unwrap();
    let block = json!({ "blockHash": format!("0x{}", "ab".repeat(32)), "requireCanonical": false });
    let to = json!(format!("0x{}", "11".repeat(20)));
    assert_eq!(seen[0].2, json!([{ "to": to, "data": "0xdead", "gas": "0x7a1200" }, block]));
    assert_eq!(seen[1].2[0]["from"], json!(format!("0x{}", "cd".repeat(20))));
    assert_eq!(seen[1].2[1], block);
}

/// A Uniswap v4 Quoter leg on a pool that doesn't exist: a custom error.
const CUSTOM_ERROR: &str = "0x6190b2b0\
    0000000000000000000000000000000000000000000000000000000000000020\
    0000000000000000000000000000000000000000000000000000000000000004\
    486aa30700000000000000000000000000000000000000000000000000000000";

/// Panic(0x01), as monad-ethcall's own test words it.
const PANIC: &str = "0x4e487b710000000000000000000000000000000000000000000000000000000000000001";

/// Error answers as monad-rpc words them (the public node, 2026-12-14: a
/// revert is code 3 with its data, the reason it decodes in the message too;
/// out of gas is -32603 with no data), then wordings it never sends.
fn answers() -> Vec<Value> {
    vec![
        json!({ "code": 3, "message": "execution reverted: maker: balance", "data": MAKER_BALANCE }),
        json!({ "code": 3, "message": "execution reverted", "data": CUSTOM_ERROR }),
        json!({ "code": 3, "message": "execution reverted: assertion failed (0x01)", "data": PANIC }),
        json!({ "code": 3, "message": "execution reverted", "data": "0x" }),
        json!({ "code": -32603, "message": "out of gas" }),
        // A revert without its data, or its reason worded otherwise.
        json!({ "code": 3, "message": "execution reverted: market paused" }),
        json!({ "code": 3, "message": "execution reverted", "data": MAKER_BALANCE }),
        json!({ "code": 3, "message": "VM Exception: revert", "data": "0x19abf40e" }),
    ]
}

#[tokio::test]
async fn a_revert_keeps_its_data_and_any_other_failure_the_nodes_words() {
    let (addr, _) = node(|_, _, params| match params[0]["data"].as_str().unwrap() {
        "0x01" => Ok(json!(42)),
        "0x02" => Ok(json!("2a")),
        "0x03" => Ok(json!("0x")),
        d => Err(answers()[usize::from_str_radix(&d[2..], 16).unwrap() - 4].clone()),
    })
    .await;
    let calls: Vec<CallSpec> = (1..=3 + answers().len() as u8).map(|i| call(&[i])).collect();
    let out = exec(addr).eth_calls(&calls, HASH).await.unwrap();
    let node_words = |i: usize| CallOutcome::Error(error(&answers()[i]).to_string());
    assert_eq!(
        out,
        [
            CallOutcome::Error("eth_call result".into()),
            CallOutcome::Error("eth_call result".into()),
            CallOutcome::Return(vec![]),
            CallOutcome::Revert(crate::bytes(MAKER_BALANCE).unwrap()),
            CallOutcome::Revert(crate::bytes(CUSTOM_ERROR).unwrap()),
            CallOutcome::Revert(crate::bytes(PANIC).unwrap()),
            CallOutcome::Revert(vec![]),
            node_words(4),
            node_words(5),
            node_words(6),
            node_words(7),
        ]
    );
}

/// An error answer as the client reads it.
fn error(answer: &Value) -> RpcError {
    crate::response(json!({ "jsonrpc": "2.0", "id": 0, "error": answer })).unwrap_err()
}

/// Every failure reads as the node's error did, a revert included; and a
/// revert reported by its data alone, as the in-process EVM will, reads the
/// same as the node's error for it.
#[test]
fn a_failed_call_reads_as_the_nodes_error_did_whoever_ran_it() {
    for answer in answers() {
        let e = error(&answer);
        assert_eq!(call_outcome(Err(e.clone())).into_result(), Err(e.to_string()), "{answer}");
    }
    for answer in &answers()[..4] {
        let data = crate::bytes(answer["data"].as_str().unwrap()).unwrap();
        assert_eq!(CallOutcome::Revert(data).into_result(), Err(error(answer).to_string()), "{answer}");
    }
    assert_eq!(
        call_outcome(Err(error(&answers()[0]))).into_result(),
        Err("rpc error 3: execution reverted: maker: balance (reverted: maker: balance)".into())
    );
    // A long reason and long data are cut as the client cuts an answer when
    // shown, but the revert keeps every byte: the in-process EVM reports the
    // same revert with all of its data, and the two must compare equal.
    let long = "x".repeat(600);
    let data = alloy_sol_types::SolError::abi_encode(&alloy_sol_types::Revert::from(long.as_str()));
    assert!(data.len() > 512);
    let node = json!({ "code": 3, "message": format!("execution reverted: {long}"), "data": hex(&data) });
    assert_eq!(CallOutcome::Revert(data.clone()).into_result(), Err(error(&node).to_string()));
    assert_eq!(call_outcome(Err(error(&node))), CallOutcome::Revert(data));
    assert_eq!(call_outcome(Err(error(&node))).into_result(), Err(error(&node).to_string()));
    assert_eq!(call_outcome(Ok(json!("0x0102"))).into_result(), Ok(vec![1, 2]));
}

/// A result is `0x` and an even number of hex digits, nothing else: a sign,
/// an odd digit, a second prefix or a non-digit is no answer.
#[test]
fn a_malformed_result_is_an_error_never_return_data() {
    for bad in ["0xZ", "0x123", "0x+a", "0x0xdead", "dead", "0x 1", "0x-1"] {
        assert_eq!(call_outcome(Ok(json!(bad))), CallOutcome::Error("eth_call result".into()), "{bad}");
    }
    assert_eq!(call_outcome(Ok(json!("0x"))), CallOutcome::Return(vec![]));
    assert_eq!(call_outcome(Ok(json!("0xDeaD"))), CallOutcome::Return(vec![0xde, 0xad]));
    // Revert data is held to the same rule: malformed, the node's words stand.
    let odd = json!({ "code": 3, "message": "execution reverted", "data": "0x123" });
    assert_eq!(call_outcome(Err(error(&odd))), CallOutcome::Error(error(&odd).to_string()));
    // A sign used to parse as a digit: this read as custom error 0x01234567.
    assert_eq!(crate::revert_reason("0x+1234567"), None);
}

#[tokio::test]
async fn storage_words_come_back_in_order_each_with_its_own_failure() {
    let (addr, seen) = node(|_, method, params| {
        assert_eq!(method, "eth_getStorageAt");
        match params[1].as_str().unwrap().as_bytes()[65] {
            b'1' => Ok(json!(format!("0x{}", "0f".repeat(32)))),
            b'2' => Err(json!({ "code": -32000, "message": "state unavailable" })),
            _ => Ok(json!("0x12")),
        }
    })
    .await;
    let slot = |n: u8| {
        let mut s = [0u8; 32];
        s[31] = n;
        s
    };
    let reads = [([0x22; 20], slot(1)), ([0x33; 20], slot(2)), ([0x44; 20], slot(3))];
    let out = exec(addr).storage_at(&reads, HASH).await.unwrap();
    assert_eq!(
        out,
        [Ok([0x0f; 32]), Err("rpc error -32000: state unavailable".into()), Err("eth_getStorageAt result".into())]
    );
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 3);
    assert!(seen.iter().all(|s| s.0 == 0), "one request");
    assert_eq!(seen[0].2[0], json!(format!("0x{}", "22".repeat(20))));
    assert_eq!(seen[0].2[1], json!(format!("0x{}01", "00".repeat(31))));
    assert_eq!(seen[0].2[2], json!({ "blockHash": format!("0x{}", "ab".repeat(32)), "requireCanonical": false }));
}

/// A node that can't read the block's state for its first `unreadable`
/// requests (a batch counts once), then echoes.
async fn proposing(unreadable: usize) -> (SocketAddr, Arc<Mutex<Vec<Seen>>>) {
    node(move |request, method, params| {
        if request < unreadable {
            return Err(json!({ "code": -32602, "message": NOT_FOUND }));
        }
        match method {
            "eth_getStorageAt" => Ok(json!(format!("0x{}", "00".repeat(32)))),
            _ => echo(request, method, params),
        }
    })
    .await
}

fn requests(seen: &Mutex<Vec<Seen>>) -> usize {
    seen.lock().unwrap().iter().map(|s| s.0).max().map_or(0, |r| r + 1)
}

#[tokio::test]
async fn a_just_proposed_block_is_read_once_its_state_is() {
    let (addr, seen) = proposing(3).await;
    let out = exec(addr).eth_calls(&[call(&[7]), call(&[8])], HASH).await.unwrap();
    assert_eq!(out, [CallOutcome::Return(vec![7]), CallOutcome::Return(vec![8])]);
    assert_eq!(requests(&seen), 4, "three unreadable answers, then the batch as one");

    let (addr, seen) = proposing(2).await;
    let words = exec(addr).storage_at(&[([0x22; 20], [0; 32])], HASH).await.unwrap();
    assert_eq!(words, [Ok([0; 32])]);
    assert_eq!(requests(&seen), 3, "storage reads wait for the block too");
}

#[tokio::test]
async fn the_retry_is_bounded_and_other_failures_fail_at_once() {
    let (addr, seen) = proposing(usize::MAX).await;
    let t = Instant::now();
    let out = exec(addr).eth_calls(&[call(&[7])], HASH).await.unwrap();
    assert!(matches!(&out[0], CallOutcome::Error(e) if e.contains("Block requested not found")), "{out:?}");
    assert_eq!(requests(&seen), 7, "the read and six retries");
    assert!(t.elapsed() < Duration::from_millis(500));

    let (addr, seen) = node(|_, _, _| Err(json!({ "code": 3, "message": "execution reverted", "data": "0x" }))).await;
    assert_eq!(exec(addr).eth_calls(&[call(&[7])], HASH).await.unwrap(), [CallOutcome::Revert(vec![])]);
    assert_eq!(requests(&seen), 1);

    // A revert is an answer even when its reason reads like an unreadable block.
    let reason = alloy_sol_types::SolError::abi_encode(&alloy_sol_types::Revert::from(NOT_FOUND));
    let answer = json!({ "code": 3, "message": format!("execution reverted: {NOT_FOUND}"), "data": hex(&reason) });
    let (addr, seen) = node(move |_, _, _| Err(answer.clone())).await;
    assert_eq!(exec(addr).eth_calls(&[call(&[7])], HASH).await.unwrap(), [CallOutcome::Revert(reason)]);
    assert_eq!(requests(&seen), 1, "not retried");

    // A batch that fails as a whole is the outer error.
    let dead = RpcExecutor::new(Rpc::new("dead", "http://127.0.0.1:9", Duration::from_millis(500)));
    assert!(matches!(dead.eth_calls(&[call(&[7])], HASH).await, Err(RpcError::Transport(_))));
    assert!(matches!(dead.storage_at(&[([0; 20], [0; 32])], HASH).await, Err(RpcError::Transport(_))));
    assert_eq!(dead.eth_calls(&[], HASH).await, Ok(vec![]), "nothing to ask: no request");
    assert_eq!(dead.label(), "dead");
}
