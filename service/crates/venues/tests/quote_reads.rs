//! A quote's reads go through its job's executor (`chain::quote_many`), and
//! a failed leg must read exactly as it did when quotes read the node
//! directly: `<signature>: <the node's error>`, which is what the venues'
//! revert classifiers and outage reasons parse. The answers below are what
//! monad-rpc returned on the public node (2026-12-14); the panic's wording
//! is monad-ethcall's own test case. A revert reads the same when an
//! executor reports only its data, as the in-process EVM will.

mod rpc_stub;

use std::time::Duration;

use alloy_primitives::{Address, U256};
use alloy_sol_types::{sol, SolCall};
use mpamm_chain::{Rpc, RpcError, RpcExecutor};
use mpamm_core::{BlockRef, CallOutcome, VenueError};
use mpamm_venues::chain::quote_many;
use rpc_stub::{hex, Stub};
use serde_json::{json, Value};

sol! {
    function answer() view returns (uint256);
}

/// USDC.transfer beyond the balance: `Error(string)`.
const ERROR_STRING: &str = "0x08c379a0\
    0000000000000000000000000000000000000000000000000000000000000020\
    0000000000000000000000000000000000000000000000000000000000000026\
    45524332303a207472616e7366657220616d6f756e7420657863656564732062\
    616c616e63650000000000000000000000000000000000000000000000000000";
/// A Uniswap v4 Quoter leg on a pool that doesn't exist: a custom error.
const CUSTOM_ERROR: &str = "0x6190b2b0\
    0000000000000000000000000000000000000000000000000000000000000020\
    0000000000000000000000000000000000000000000000000000000000000004\
    486aa30700000000000000000000000000000000000000000000000000000000";
const PANIC: &str = "0x4e487b710000000000000000000000000000000000000000000000000000000000000001";

/// The node's error object for each call, by the last byte of its `to`.
fn answers() -> Vec<Value> {
    vec![
        json!({ "code": 3, "message": "execution reverted: ERC20: transfer amount exceeds balance", "data": ERROR_STRING }),
        json!({ "code": 3, "message": "execution reverted", "data": CUSTOM_ERROR }),
        json!({ "code": 3, "message": "execution reverted: assertion failed (0x01)", "data": PANIC }),
        // WMON.withdraw beyond the balance: a revert with no data.
        json!({ "code": 3, "message": "execution reverted", "data": "0x" }),
        // A node that words the reason without sending the data.
        json!({ "code": 3, "message": "execution reverted: market paused" }),
        json!({ "code": -32603, "message": "out of gas" }),
    ]
}

fn to(i: usize) -> Address {
    let mut a = [0u8; 20];
    a[19] = i as u8;
    Address::from(a)
}

/// What the node's error read as before the executor: `RpcError`'s own text.
fn node_text(error: &Value) -> String {
    RpcError::Rpc {
        code: error["code"].as_i64().unwrap(),
        message: error["message"].as_str().unwrap().to_string(),
        data: error["data"].as_str().map(str::to_string),
    }
    .to_string()
}

fn bytes(hex: &str) -> Vec<u8> {
    let hex = hex.strip_prefix("0x").unwrap();
    (0..hex.len() / 2).map(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap()).collect()
}

const BLOCK: BlockRef = BlockRef { number: 7, id: [7; 32], hash: [7; 32] };

#[tokio::test]
async fn a_failed_leg_reads_as_the_nodes_error_did() {
    let stub = Stub::start(|_, params| {
        let i = params[0]["to"].as_str().unwrap().parse::<Address>().unwrap().0[19] as usize;
        match answers().get(i) {
            Some(error) => Err(error.clone()),
            None => Ok(hex(&answerCall::abi_encode_returns(&U256::from(42)))),
        }
    })
    .await;
    let calls: Vec<(Address, answerCall)> = (0..=answers().len()).map(|i| (to(i), answerCall {})).collect();
    let out = quote_many(&stub.exec(), &calls, BLOCK).await.unwrap();
    let failed: Vec<String> = out.iter().filter_map(|r| r.as_ref().err()).map(|e| e.to_string()).collect();
    let expected: Vec<String> = answers().iter().map(|e| format!("chain: answer(): {}", node_text(e))).collect();
    assert_eq!(failed, expected);
    assert_eq!(
        failed[0],
        "chain: answer(): rpc error 3: execution reverted: ERC20: transfer amount exceeds balance \
         (reverted: ERC20: transfer amount exceeds balance)"
    );
    assert_eq!(failed[1], "chain: answer(): rpc error 3: execution reverted (custom error 0x6190b2b0)");
    assert_eq!(out.last().unwrap(), &Ok(U256::from(42)));
}

#[test]
fn a_revert_reads_the_same_from_its_data_alone() {
    for error in &answers()[..4] {
        let data = bytes(error["data"].as_str().unwrap());
        assert_eq!(CallOutcome::Revert(data).into_result(), Err(node_text(error)));
    }
    assert_eq!(CallOutcome::Return(vec![1]).into_result(), Ok(vec![1]));
}

#[tokio::test]
async fn a_batch_that_fails_as_a_whole_fails_every_leg_and_says_so() {
    let dead = RpcExecutor::new(Rpc::new("dead", "http://127.0.0.1:9", Duration::from_millis(500)));
    let err = quote_many(&dead, &[(to(1), answerCall {})], BLOCK).await.unwrap_err();
    let VenueError::Chain(msg) = err else { panic!("{err:?}") };
    assert!(msg.starts_with("answer() batch: transport: "), "{msg}");
}
