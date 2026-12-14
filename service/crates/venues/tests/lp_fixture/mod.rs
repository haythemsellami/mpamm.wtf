//! A venue's `lp_pnl_usd` replayed on RECORDED reads: a fixture holds the
//! day's open and close blocks, the raw eth_call answers (a revert as its
//! error) and any eth_getLogs entries; the stub node answers only a recorded
//! (to, calldata, block) and a getLogs from the recorded logs, so a range
//! must lie inside the day, and eth_getCode from `no_code` (a contract not
//! yet created at the open).

#![allow(dead_code)]

use mpamm_core::{DayCx, Pricer, Venue, VenueError};
use mpamm_registry::Registry;
use serde_json::{json, Value};

use crate::rpc_stub::{call_data, Stub};

/// USD per whole token at 2026-12-10 00:00Z, the close of the recorded day:
/// Binance 1m opens (MONUSDT, ETHUSDT, BTCUSDT, XAUTUSDT) and Kraken 5m
/// opens for the xStocks (EWYx and SMHx had no 5m candle: their last 1h
/// close). Stables at $1 (the registry's); anything else unpriced.
pub const CLOSE_USD: [(&str, f64); 14] = [
    ("WMON", 0.007424),
    ("WETH", 1510.13),
    ("CBBTC", 50431.94),
    ("XAUT0", 3801.14),
    ("WTSLAX", 353.29),
    ("WNVDAX", 137.02),
    ("WSPYX", 728.39),
    ("WQQQX", 656.35),
    ("WEWYX", 149.55),
    ("WANTX", 120.12),
    ("WSPCXX", 138.9),
    ("WMUX", 742.13),
    ("WSKHYX", 134.56),
    ("WSMHX", 423.62),
];

/// CLOSE_USD, with `unpriced` at 0 (feeds still warming up).
pub struct Close {
    pub unpriced: &'static str,
}

pub const CLOSE: Close = Close { unpriced: "" };

impl Pricer for Close {
    fn usd_per_token(&self, key: &str) -> f64 {
        if key == self.unpriced {
            return 0.0;
        }
        if Registry::get().tokens.get(key).is_some_and(|t| t.stable) {
            return 1.0;
        }
        CLOSE_USD.iter().find(|(k, _)| *k == key).map_or(0.0, |(_, p)| *p)
    }
    fn usd_for_token(&self, key: &str, amount: f64) -> f64 {
        amount * self.usd_per_token(key)
    }
    fn pair_mid(&self, _: &str) -> f64 {
        0.0
    }
}

async fn replay(fx: &Value, no_code: &[&str]) -> Stub {
    let no_code: Vec<String> = no_code.iter().map(|a| a.to_lowercase()).collect();
    let calls: Vec<(String, String, u64, Result<Value, Value>)> = fx["calls"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| {
            let s = |k: &str| c[k].as_str().unwrap().to_lowercase();
            let answer = match c.get("result") {
                Some(r) => Ok(r.clone()),
                None => Err(c["error"].clone()),
            };
            (s("to"), s("data"), c["block"].as_u64().unwrap(), answer)
        })
        .collect();
    let logs: Vec<Value> = fx.get("logs").and_then(Value::as_array).cloned().unwrap_or_default();
    let (open, close) = (fx["open"].as_u64().unwrap(), fx["close"].as_u64().unwrap());
    Stub::start(move |method, params| {
        if method == "eth_getLogs" {
            return Ok(get_logs(&logs, &params[0], open, close));
        }
        if method == "eth_getCode" {
            let gone = no_code.contains(&params[0].as_str().unwrap().to_lowercase()) && qty(&params[1]) == open;
            return Ok(json!(if gone { "0x" } else { "0x60" }));
        }
        if method != "eth_call" {
            return Err(json!({ "code": -32000, "message": format!("unexpected {method}") }));
        }
        let to = params[0]["to"].as_str().unwrap().to_lowercase();
        let data = format!("0x{}", call_data(params).iter().map(|b| format!("{b:02x}")).collect::<String>());
        let block = qty(&params[1]);
        if block == open && no_code.contains(&to) {
            return Ok(json!("0x"));
        }
        match calls.iter().find(|(t, d, b, _)| (t, d, *b) == (&to, &data, block)) {
            Some((.., a)) => a.clone(),
            None => Err(json!({ "code": -32000, "message": format!("no recording for {to} {data} at {block}") })),
        }
    })
    .await
}

fn qty(v: &Value) -> u64 {
    u64::from_str_radix(v.as_str().unwrap().trim_start_matches("0x"), 16).unwrap()
}

/// The recorded logs a getLogs `filter` selects (address list, topic0 list).
/// The topics must be one OR-set at topic0: a flat list would put each hash in
/// its own position, a filter no log can match.
fn get_logs(logs: &[Value], filter: &Value, open: u64, close: u64) -> Value {
    let (from, to) = (qty(&filter["fromBlock"]), qty(&filter["toBlock"]));
    assert!(open < from && to <= close, "getLogs {from}..={to} outside the recorded day");
    let lower = |v: &Value| v.as_str().unwrap().to_lowercase();
    let addresses: Vec<String> = filter["address"].as_array().unwrap().iter().map(lower).collect();
    let positions = filter["topics"].as_array().expect("getLogs topics");
    assert_eq!(positions.len(), 1, "one OR-set at topic0, got {}", filter["topics"]);
    let topic0: Vec<String> =
        positions[0].as_array().expect("topics[0] is a list of topic0s").iter().map(lower).collect();
    Value::Array(
        logs.iter()
            .filter(|l| (from..=to).contains(&qty(&l["blockNumber"])))
            .filter(|l| addresses.contains(&lower(&l["address"])) && topic0.contains(&lower(&l["topics"][0])))
            .cloned()
            .collect(),
    )
}

/// `venue.lp_pnl_usd` over the fixture's day.
pub async fn day(venue: &dyn Venue, fixture: &str, pricer: &dyn Pricer) -> Result<Option<f64>, VenueError> {
    day_without(venue, fixture, pricer, &[]).await
}

/// `day`, with the `no_code` contracts not yet created at the open.
pub async fn day_without(
    venue: &dyn Venue,
    fixture: &str,
    pricer: &dyn Pricer,
    no_code: &[&str],
) -> Result<Option<f64>, VenueError> {
    let fx: Value = serde_json::from_str(fixture).unwrap();
    let stub = replay(&fx, no_code).await;
    let rpc = stub.rpc();
    let cx = DayCx {
        rpc: &rpc,
        registry: Registry::get(),
        pricer,
        open: fx["open"].as_u64().unwrap(),
        close: fx["close"].as_u64().unwrap(),
    };
    venue.lp_pnl_usd(&cx).await
}
