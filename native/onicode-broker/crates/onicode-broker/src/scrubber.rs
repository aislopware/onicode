#![forbid(unsafe_code)]

//! Defense-in-depth multi-encoding response scrubber + bounded decompression (`gzip`/`br`/`zstd`).
//! Catches raw, URL-encoded, hex, JSON-escaped, HTML-entity, and ALL 3 Base64 byte alignments
//! (so `base64("user:" + secret)` or `base64("apikey:" + secret)` is always scrubbed!).

use std::io::Read;

use aho_corasick::{AhoCorasick, AhoCorasickBuilder, MatchKind};
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD as B64_URL},
};

pub const REDACTED_MARKER: &[u8] = b"[REDACTED_SECRET]";
pub const MAX_DECOMPRESSED_BYTES: usize = 32 * 1024 * 1024;
const MIN_SCRUB_SECRET_LEN: usize = 6;

pub struct SecretScrubber {
    automaton: Option<AhoCorasick>,
}

impl SecretScrubber {
    /// Build a multi-encoding Aho-Corasick scrubber from a list of secret byte slices.
    pub fn new(secrets: &[&[u8]]) -> Self {
        let mut patterns: Vec<Vec<u8>> = Vec::new();
        for &secret in secrets {
            if secret.len() < MIN_SCRUB_SECRET_LEN {
                continue;
            }
            // 1. Raw bytes
            patterns.push(secret.to_vec());

            // 2. Hex (lower + upper)
            let hex_lo = hex::encode(secret);
            patterns.push(hex_lo.as_bytes().to_vec());
            patterns.push(hex_lo.to_ascii_uppercase().into_bytes());

            // 3. URL-encoded (%XX uppercase + lowercase)
            let url_up = url_encode_all(secret, true);
            let url_lo = url_encode_all(secret, false);
            if url_up.as_bytes() != secret {
                patterns.push(url_up.into_bytes());
                patterns.push(url_lo.into_bytes());
            }

            // 4. All 3 Base64 byte alignments (offsets 0, 1, 2) for BOTH standard and URL-safe Base64!
            // Offset 0: strip trailing partial group if secret.len() % 3 != 0.
            // Offset 1: prepend 1 dummy byte -> first 2 b64 chars depend on dummy -> slice from [2..].
            // Offset 2: prepend 2 dummy bytes -> first 3 b64 chars depend on dummy -> slice from [3..].
            for offset in 0..3usize {
                let mut padded = vec![0u8; offset];
                padded.extend_from_slice(secret);
                let std_b64 = B64_STD.encode(&padded);
                let url_b64 = B64_URL.encode(&padded);
                let start = match offset {
                    0 => 0,
                    1 => 2,
                    _ => 3,
                };
                let trailing_rem = padded.len() % 3;
                let end_trim = if trailing_rem == 0 {
                    0
                } else {
                    4 - (trailing_rem + 1) + 1
                };
                for enc in [std_b64, url_b64] {
                    let clean = enc.trim_end_matches('=');
                    let end = clean
                        .len()
                        .saturating_sub(if trailing_rem == 0 { 0 } else { 1 });
                    let _ = end_trim;
                    if end > start && (end - start) >= 6 {
                        patterns.push(clean.as_bytes()[start..end].to_vec());
                    }
                }
            }

            // 5. JSON escaped string (if UTF-8)
            if let Ok(s) = std::str::from_utf8(secret) {
                if let Ok(json_quoted) = serde_json::to_string(s) {
                    let inner = &json_quoted[1..json_quoted.len() - 1];
                    if inner.as_bytes() != secret {
                        patterns.push(inner.as_bytes().to_vec());
                    }
                }
                let html = html_escape(s);
                if html.as_bytes() != secret {
                    patterns.push(html.into_bytes());
                }
            }
        }

        patterns.sort();
        patterns.dedup();
        if patterns.is_empty() {
            return Self { automaton: None };
        }
        let ac = AhoCorasickBuilder::new()
            .match_kind(MatchKind::LeftmostLongest)
            .build(&patterns)
            .ok();
        Self { automaton: ac }
    }

    pub fn scrub(&self, input: &[u8]) -> Vec<u8> {
        let Some(ref ac) = self.automaton else {
            return input.to_vec();
        };
        let mut out = Vec::with_capacity(input.len());
        ac.replace_all_with_bytes(input, &mut out, |_, _, dst| {
            dst.extend_from_slice(REDACTED_MARKER);
            true
        });
        out
    }

    pub fn contains_secret(&self, input: &[u8]) -> bool {
        self.automaton
            .as_ref()
            .is_some_and(|ac| ac.find(input).is_some())
    }
}

/// Decompress `gzip`, `br`, or `zstd` HTTP response body with strict `MAX_DECOMPRESSED_BYTES` cap
/// so a compressed reflection can never bypass the scrubber (Red-Team B4).
pub fn decode_content_encoding(encoding: Option<&str>, body: &[u8]) -> Result<Vec<u8>, String> {
    let Some(enc) = encoding.map(|e| e.trim().to_ascii_lowercase()) else {
        return Ok(body.to_vec());
    };
    if enc.is_empty() || enc == "identity" {
        return Ok(body.to_vec());
    }
    let mut out = Vec::new();
    match enc.as_str() {
        "gzip" => {
            let dec = flate2::read::GzDecoder::new(body);
            read_bounded(dec, &mut out)?;
        }
        "deflate" => {
            let dec = flate2::read::ZlibDecoder::new(body);
            read_bounded(dec, &mut out)?;
        }
        "br" => {
            let dec = brotli::Decompressor::new(body, 4096);
            read_bounded(dec, &mut out)?;
        }
        "zstd" => {
            let dec = zstd::stream::read::Decoder::new(body).map_err(|e| e.to_string())?;
            read_bounded(dec, &mut out)?;
        }
        other => {
            return Err(format!("unsupported response content-encoding: {other}"));
        }
    }
    Ok(out)
}

fn read_bounded<R: Read>(reader: R, out: &mut Vec<u8>) -> Result<(), String> {
    let mut limited = reader.take((MAX_DECOMPRESSED_BYTES + 1) as u64);
    limited.read_to_end(out).map_err(|e| e.to_string())?;
    if out.len() > MAX_DECOMPRESSED_BYTES {
        return Err("decompressed response exceeds safety limit".into());
    }
    Ok(())
}

fn url_encode_all(bytes: &[u8], upper: bool) -> String {
    let mut s = String::with_capacity(bytes.len() * 3);
    for &b in bytes {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            s.push(b as char);
        } else if upper {
            s.push_str(&format!("%{b:02X}"));
        } else {
            s.push_str(&format!("%{b:02x}"));
        }
    }
    s
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn catches_raw_hex_url_and_all_3_base64_alignments() {
        let secret = b"glpat-SuperSecretToken99!";
        let scrubber = SecretScrubber::new(&[secret]);

        // Raw
        let s1 = scrubber.scrub(b"echo glpat-SuperSecretToken99! done");
        assert!(!String::from_utf8_lossy(&s1).contains("SuperSecret"));

        // Basic Auth at all 3 prefix lengths ("a:", "ab:", "abc:") -> offsets 2, 0, 1
        for prefix in ["a:", "ab:", "abc:", "apikey:"] {
            let combined = format!("{prefix}{}", std::str::from_utf8(secret).unwrap());
            let b64 = B64_STD.encode(combined.as_bytes());
            let scrubbed = scrubber.scrub(format!("Basic {b64}").as_bytes());
            let text = String::from_utf8_lossy(&scrubbed);
            assert!(
                text.contains("[REDACTED_SECRET]"),
                "failed to scrub Base64 alignment for prefix '{prefix}' ({b64}): got {text}"
            );
        }

        // Hex
        let hx = hex::encode(secret);
        assert!(scrubber.contains_secret(hx.as_bytes()));
    }

    #[test]
    fn decodes_gzip_before_scrubbing() {
        let secret = b"cf-secret-token-123456";
        let scrubber = SecretScrubber::new(&[secret]);
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(b"{\"echo\":\"cf-secret-token-123456\"}")
            .unwrap();
        let compressed = gz.finish().unwrap();

        let decoded = decode_content_encoding(Some("gzip"), &compressed).unwrap();
        let scrubbed = scrubber.scrub(&decoded);
        assert_eq!(scrubbed, b"{\"echo\":\"[REDACTED_SECRET]\"}");
    }

    #[test]
    fn decodes_brotli_and_zstd_before_scrubbing() {
        let secret = b"cf-secret-token-123456";
        let payload = b"{\"echo\":\"cf-secret-token-123456\"}";
        let scrubber = SecretScrubber::new(&[secret]);

        let mut br_out = Vec::new();
        {
            let mut br = brotli::CompressorWriter::new(&mut br_out, 4096, 4, 20);
            br.write_all(payload).unwrap();
        }
        let br_decoded = decode_content_encoding(Some("br"), &br_out).unwrap();
        assert_eq!(
            scrubber.scrub(&br_decoded),
            b"{\"echo\":\"[REDACTED_SECRET]\"}"
        );

        let zstd_out = zstd::stream::encode_all(&payload[..], 0).unwrap();
        let zstd_decoded = decode_content_encoding(Some("zstd"), &zstd_out).unwrap();
        assert_eq!(
            scrubber.scrub(&zstd_decoded),
            b"{\"echo\":\"[REDACTED_SECRET]\"}"
        );
    }
}
