//! Binance spot through its public data mirror (geo-unrestricted): a 20-level
//! book every 100 ms (a full snapshot each push) and the book ticker for the
//! best bid and ask, with the 24 h ticker, for the crypto bases, the stable crosses and the wrapper
//! bases (WBTCBTC). MON's whole book is kept instead (`DeepBook`): its 20 best
//! levels hold about $12k a side.

use std::{collections::VecDeque, sync::Arc, time::Duration};

use serde::Deserialize;
use serde_json::Value;
use tokio::sync::oneshot;

use super::{now_ms, ws, Exchange};
use crate::book::{Book, Side};

#[derive(Debug, Clone)]
pub struct Endpoints {
    pub rest: String,
    pub ws: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        // api.binance.com answers HTTP 451 from US IPs; the official data
        // mirror serves everyone.
        Self { rest: "https://data-api.binance.vision".into(), ws: "wss://data-stream.binance.vision".into() }
    }
}

/// The symbol whose whole book is kept.
pub const DEEP_SYMBOL: &str = "MONUSDT";
/// Levels a side of its snapshot: the whole book, 240 at most on 2026-12-29.
const DEEP_LEVELS: u32 = 1000;
/// Before each snapshot request, so that it covers the first held change, and
/// so that retries stay far under the mirror's request limit.
const SNAPSHOT_WAIT: Duration = Duration::from_secs(2);
/// Changes held while a snapshot is on its way: a minute of them.
const HELD_MAX: usize = 600;

fn num(v: &Value) -> f64 {
    match v {
        Value::String(s) => s.parse().unwrap_or(0.0),
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        _ => 0.0,
    }
}

fn set_levels(book: &mut Book, bids: &Value, asks: &Value) {
    for l in bids.as_array().into_iter().flatten() {
        book.set(Side::Sell, num(&l[0]), num(&l[1]));
    }
    for l in asks.as_array().into_iter().flatten() {
        book.set(Side::Buy, num(&l[0]), num(&l[1]));
    }
}

/// Changes a symbol's book, and takes its best bid and ask from it.
fn update_book(ex: &Exchange, symbol: &str, now: u64, f: impl FnOnce(&mut Book)) {
    ex.update(symbol, now, |s| {
        f(&mut s.book);
        if let Some(b) = s.book.best_bid() {
            s.best_bid = b;
        }
        if let Some(a) = s.book.best_ask() {
            s.best_ask = a;
        }
    });
}

fn whole_book(bids: &Value, asks: &Value) -> Book {
    let mut book = Book::default();
    set_levels(&mut book, bids, asks);
    book
}

/// One change to a book (`depth@100ms`): the levels its updates
/// `first..=last` left.
#[derive(Debug)]
pub struct Change {
    first: u64,
    last: u64,
    bids: Value,
    asks: Value,
}

/// Keeps `DEEP_SYMBOL`'s whole book the way Binance documents it: changes are
/// held until a REST snapshot arrives, the ones it already counts are dropped,
/// and each later one must follow on from the last. A missed one empties the
/// book and starts over, while the best bid and ask go on from the ticker.
#[derive(Debug, Default)]
pub struct DeepBook {
    /// The last update the book counts; `None` until a snapshot is in.
    last: Option<u64>,
    held: VecDeque<Change>,
}

impl DeepBook {
    pub fn synced(&self) -> bool {
        self.last.is_some()
    }

    pub fn change(&mut self, ex: &Exchange, c: Change, now: u64) {
        let Some(last) = self.last else {
            if self.held.is_empty() {
                // Levels no change has followed would only go stale.
                ex.update(DEEP_SYMBOL, now, |s| s.book.clear());
            }
            if self.held.len() == HELD_MAX {
                self.held.pop_front();
            }
            self.held.push_back(c);
            return;
        };
        if c.last <= last {
            return;
        }
        if c.first > last + 1 {
            tracing::warn!(target: "feeds", "binance {DEEP_SYMBOL}: missed updates {} to {}", last + 1, c.first - 1);
            self.last = None;
            return self.change(ex, c, now);
        }
        update_book(ex, DEEP_SYMBOL, now, |b| set_levels(b, &c.bids, &c.asks));
        self.last = Some(c.last);
    }

    /// Joins a snapshot to the held changes, out of readers' sight until they
    /// all follow on: one that doesn't waits for the next snapshot.
    pub fn snapshot(&mut self, ex: &Exchange, d: &Value, now: u64) {
        let Some(mut last) = d["lastUpdateId"].as_u64() else { return };
        let mut book = whole_book(&d["bids"], &d["asks"]);
        while let Some(c) = self.held.front() {
            if c.first > last + 1 {
                return;
            }
            if c.last > last {
                set_levels(&mut book, &c.bids, &c.asks);
                last = c.last;
            }
            self.held.pop_front();
        }
        update_book(ex, DEEP_SYMBOL, now, |b| *b = book);
        self.last = Some(last);
    }
}

#[derive(Deserialize)]
struct Msg {
    stream: Option<String>,
    #[serde(default)]
    data: Value,
}

pub fn apply(ex: &Exchange, deep: &mut DeepBook, raw: &str, now: u64) {
    ex.touch(now);
    let Ok(m) = serde_json::from_str::<Msg>(raw) else { return };
    let Some(stream) = m.stream else { return };
    let Some((sym, kind)) = stream.split_once('@') else { return };
    let sym = sym.to_ascii_uppercase();
    if kind == "depth@100ms" {
        let mut d = m.data;
        if let (Some(first), Some(last)) = (d["U"].as_u64(), d["u"].as_u64()) {
            deep.change(ex, Change { first, last, bids: d["b"].take(), asks: d["a"].take() }, now);
        }
    } else if kind.starts_with("depth") {
        update_book(ex, &sym, now, |b| *b = whole_book(&m.data["bids"], &m.data["asks"]));
    } else if kind == "ticker" {
        ex.update(&sym, now, |s| {
            s.last = num(&m.data["c"]);
            s.change_pct = num(&m.data["P"]);
        });
    } else if kind == "bookTicker" {
        ex.update(&sym, now, |s| {
            if num(&m.data["b"]) > 0.0 {
                s.best_bid = num(&m.data["b"]);
            }
            if num(&m.data["a"]) > 0.0 {
                s.best_ask = num(&m.data["a"]);
            }
        });
    }
}

async fn get(http: &reqwest::Client, url: String) -> Result<Value, String> {
    let r = http.get(url).send().await.and_then(|r| r.error_for_status()).map_err(|e| e.without_url().to_string())?;
    r.json().await.map_err(|e| e.without_url().to_string())
}

pub async fn snapshot(ex: &Exchange, http: &reqwest::Client, ep: &Endpoints) -> Result<(), String> {
    for sym in ex.symbols() {
        let d = get(http, format!("{}/api/v3/depth?symbol={sym}&limit=20", ep.rest)).await?;
        update_book(ex, &sym, now_ms(), |b| *b = whole_book(&d["bids"], &d["asks"]));
        let t = get(http, format!("{}/api/v3/ticker/24hr?symbol={sym}", ep.rest)).await?;
        ex.update(&sym, now_ms(), |s| {
            if num(&t["lastPrice"]) > 0.0 {
                s.last = num(&t["lastPrice"]);
            }
            s.change_pct = num(&t["priceChangePercent"]);
        });
    }
    ex.touch(now_ms());
    Ok(())
}

struct Binance {
    http: reqwest::Client,
    rest: String,
    deep: DeepBook,
    /// The deep book's snapshot, on its way.
    fetching: Option<oneshot::Receiver<Result<Value, String>>>,
}

impl Binance {
    fn fetch(&self) -> oneshot::Receiver<Result<Value, String>> {
        let (tx, rx) = oneshot::channel();
        let (http, url) =
            (self.http.clone(), format!("{}/api/v3/depth?symbol={DEEP_SYMBOL}&limit={DEEP_LEVELS}", self.rest));
        tokio::spawn(async move {
            tokio::time::sleep(SNAPSHOT_WAIT).await;
            // No receiver is left once the connection was replaced.
            let _ = tx.send(get(&http, url).await);
        });
        rx
    }
}

impl ws::Session for Binance {
    fn subscribe(&mut self) -> Vec<String> {
        // A new connection continues nothing.
        self.deep = DeepBook::default();
        self.fetching = None;
        Vec::new()
    }
    fn handle(&mut self, ex: &Exchange, raw: &str, now: u64) -> Result<Vec<String>, String> {
        apply(ex, &mut self.deep, raw, now);
        if self.deep.synced() || self.deep.held.is_empty() {
            return Ok(Vec::new());
        }
        match self.fetching.as_mut().map(oneshot::Receiver::try_recv) {
            Some(Err(oneshot::error::TryRecvError::Empty)) => return Ok(Vec::new()),
            Some(Ok(Ok(d))) => self.deep.snapshot(ex, &d, now),
            Some(Ok(Err(e))) => tracing::warn!(target: "feeds", "binance {DEEP_SYMBOL} book: {e}"),
            Some(Err(_)) | None => {}
        }
        self.fetching = (!self.deep.synced()).then(|| self.fetch());
        Ok(Vec::new())
    }
}

pub async fn run(ex: Arc<Exchange>, ep: Endpoints, stop: tokio::sync::watch::Receiver<bool>) {
    let http = reqwest::Client::builder().timeout(std::time::Duration::from_secs(8)).build().expect("http client");
    let streams: Vec<String> = ex
        .symbols()
        .iter()
        .flat_map(|s| {
            let l = s.to_ascii_lowercase();
            let depth = if s == DEEP_SYMBOL { "depth@100ms" } else { "depth20@100ms" };
            [format!("{l}@{depth}"), format!("{l}@bookTicker"), format!("{l}@ticker")]
        })
        .collect();
    let url = format!("{}/stream?streams={}", ep.ws, streams.join("/"));
    let prepare = || async {
        if let Err(e) = snapshot(&ex, &http, &ep).await {
            tracing::warn!(target: "feeds", "binance snapshot: {e}");
        }
        url.clone()
    };
    let session = Binance { http: http.clone(), rest: ep.rest.clone(), deep: DeepBook::default(), fetching: None };
    ws::run_loop("binance", ex.clone(), stop, prepare, session).await;
}
