//! Responses encoded once, where they are built, and then served as they are:
//! the JSON, its gzip and brotli encodings, its ETag and the hash of its
//! content without `generatedAt`. A 30-day leaderboard is half a megabyte of
//! JSON polled by every dashboard; serialized, compressed and hashed per
//! request it cost milliseconds each, and a source that rebuilds it in the
//! background (on its blocking pool) makes a request a lookup instead.

use std::io::Write as _;
use std::ops::Range;

use axum::http::HeaderValue;
use bytes::Bytes;
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::etag;
use crate::rest::COMPRESS_LEVEL;

/// gzip level 6, as publications always were: paid once per build, not per
/// request.
const GZIP_LEVEL: u32 = 6;
/// The brotli window the compression layer compresses with (the encoder's
/// default); its quality is the layer's, `COMPRESS_LEVEL`.
const BROTLI_WINDOW: u32 = 22;

/// One response, ready to serve in any encoding.
#[derive(Debug)]
pub struct EncodedSnapshot {
    /// The response as `serde_json::to_vec` writes it: the bytes the route
    /// would have serialized.
    pub json: Bytes,
    pub gzip: Bytes,
    pub br: Bytes,
    /// The weak ETag the ETag layer would give `json`.
    pub etag: HeaderValue,
    /// SHA-256 (hex) of `json` without its top-level `generatedAt` member:
    /// a rebuild that changed nothing else hashes the same, so a publication
    /// keeps its artifact.
    pub content_hash: String,
    /// SHA-256 (hex) of `json`: the revision a publication names it by.
    pub sha256: String,
    pub generated_at: f64,
}

impl EncodedSnapshot {
    /// Serializes, compresses and hashes a response: CPU work for a blocking
    /// thread, not the async runtime. Panics if `value` has no JSON form (a
    /// map with keys that aren't strings), which no response has.
    pub fn new<T: Serialize>(value: &T, generated_at: f64) -> Self {
        Self::of_json(serde_json::to_vec(value).expect("responses serialize"), generated_at)
    }

    /// Compresses and hashes a response already serialized.
    pub(crate) fn of_json(json: Vec<u8>, generated_at: f64) -> Self {
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(GZIP_LEVEL));
        gz.write_all(&json).expect("gzip in memory");
        let gzip = gz.finish().expect("gzip in memory");
        let mut br = brotli::CompressorWriter::new(Vec::new(), 4096, COMPRESS_LEVEL as u32, BROTLI_WINDOW);
        br.write_all(&json).expect("brotli in memory");
        let br = br.into_inner();
        let sha256 = hex::encode(Sha256::digest(&json));
        let etag = HeaderValue::from_str(&etag::weak_tag_of(json.len(), &sha256)).expect("a tag is ASCII");
        EncodedSnapshot {
            content_hash: content_hash(&json),
            json: json.into(),
            gzip: gzip.into(),
            br: br.into(),
            etag,
            sha256,
            generated_at,
        }
    }
}

/// SHA-256 (hex) of a JSON object without its top-level `generatedAt`
/// member and the comma that separated it.
pub(crate) fn content_hash(json: &[u8]) -> String {
    let mut h = Sha256::new();
    match generated_at_member(json) {
        Some(r) => {
            h.update(&json[..r.start]);
            h.update(&json[r.end..]);
        }
        None => h.update(json),
    }
    hex::encode(h.finalize())
}

/// The bytes of the top-level `"generatedAt":<value>` member with one comma
/// beside it. Nested objects and strings are stepped over; both responses
/// write it second, so the search ends a few bytes in.
fn generated_at_member(json: &[u8]) -> Option<Range<usize>> {
    const KEY: &[u8] = b"\"generatedAt\":";
    let (mut i, mut depth) = (0, 0u32);
    while i < json.len() {
        match json[i] {
            b'"' if depth == 1 && json[i..].starts_with(KEY) => {
                let value = i + KEY.len();
                let end = value + json[value..].iter().position(|&b| b == b',' || b == b'}')?;
                return Some(match (json[end], json[i - 1]) {
                    (b',', _) => i..end + 1,
                    (_, b',') => i - 1..end,
                    _ => i..end,
                });
            }
            b'"' => {
                i += 1;
                while i < json.len() && json[i] != b'"' {
                    i += if json[i] == b'\\' { 2 } else { 1 };
                }
            }
            b'{' | b'[' => depth += 1,
            b'}' | b']' => depth = depth.saturating_sub(1),
            _ => {}
        }
        i += 1;
    }
    None
}

#[cfg(test)]
mod tests {
    use std::io::Read as _;

    use mpamm_types::LeaderboardResponse;

    use super::*;
    use crate::testing::empty_leaderboard;

    fn board(generated_at: f64, total_fills: u64) -> LeaderboardResponse {
        LeaderboardResponse { total_fills, ..empty_leaderboard(7, generated_at) }
    }

    #[test]
    fn the_content_hash_is_the_json_without_generated_at() {
        let a = EncodedSnapshot::new(&board(1_800_000_000_123.5, 4), 1_800_000_000_123.5);
        let text = std::str::from_utf8(&a.json).unwrap();
        let without = text.replace("\"generatedAt\":1800000000123.5,", "");
        assert_ne!(without, text);
        assert_eq!(a.content_hash, hex::encode(Sha256::digest(without.as_bytes())));
        let later = EncodedSnapshot::new(&board(1_800_000_005_000.0, 4), 1_800_000_005_000.0);
        assert_eq!(later.content_hash, a.content_hash, "only generatedAt moved");
        assert_ne!(later.sha256, a.sha256);
        assert_ne!(EncodedSnapshot::new(&board(1_800_000_005_000.0, 5), 0.0).content_hash, a.content_hash);
        // Last, or nested past a string holding the key, it is still the
        // top level's member that goes.
        let json = br#"{"x":{"generatedAt":1},"s":"\"generatedAt\":2,","generatedAt":3}"#;
        let r = generated_at_member(json).unwrap();
        assert_eq!(&json[r], br#","generatedAt":3"#);
        assert_eq!(generated_at_member(br#"{"days":1}"#), None);
    }

    #[test]
    fn every_encoding_is_the_json_and_the_tag_is_the_etag_layers() {
        let s = EncodedSnapshot::new(&board(1.0, 4), 1.0);
        let mut gz = Vec::new();
        flate2::read::GzDecoder::new(&s.gzip[..]).read_to_end(&mut gz).unwrap();
        let mut br = Vec::new();
        brotli::Decompressor::new(&s.br[..], 4096).read_to_end(&mut br).unwrap();
        assert_eq!((gz.as_slice(), br.as_slice()), (&s.json[..], &s.json[..]));
        assert_eq!(s.json, serde_json::to_vec(&board(1.0, 4)).unwrap());
        assert_eq!(s.etag, etag::weak_tag(&s.json).as_str());
        assert_eq!(s.sha256, hex::encode(Sha256::digest(&s.json)));
    }
}
