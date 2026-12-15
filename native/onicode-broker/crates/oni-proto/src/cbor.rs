use minicbor::{Decode, Encode};

use crate::{MAX_SECURITY_OBJECT_BYTES, ProtoError, ProtoResult};

/// Encode a protocol object to deterministic positional-array CBOR with a custom size cap.
pub fn encode_canonical_with_limit<T: Encode<()>>(
    value: &T,
    max_bytes: usize,
) -> ProtoResult<Vec<u8>> {
    let bytes = minicbor::to_vec(value).map_err(|e| ProtoError::CborEncode(e.to_string()))?;
    if bytes.len() > max_bytes {
        return Err(ProtoError::ObjectTooLarge);
    }
    Ok(bytes)
}

/// Encode a protocol object to deterministic positional-array CBOR.
pub fn encode_canonical<T: Encode<()>>(value: &T) -> ProtoResult<Vec<u8>> {
    encode_canonical_with_limit(value, MAX_SECURITY_OBJECT_BYTES)
}

/// Decode a security object with a custom size cap and strictly verify canonical encoding by
/// round-tripping `decode -> re-encode -> exact byte comparison`. Any trailing bytes, indefinite
/// lengths, non-minimal integers, or unknown fields are rejected.
pub fn decode_canonical_with_limit<T>(bytes: &[u8], max_bytes: usize) -> ProtoResult<T>
where
    for<'b> T: Decode<'b, ()> + Encode<()>,
{
    if bytes.len() > max_bytes {
        return Err(ProtoError::ObjectTooLarge);
    }
    let value: T = minicbor::decode(bytes).map_err(|e| ProtoError::CborDecode(e.to_string()))?;
    let reencoded = minicbor::to_vec(&value).map_err(|e| ProtoError::CborEncode(e.to_string()))?;
    if reencoded.as_slice() != bytes {
        return Err(ProtoError::NonCanonicalCbor);
    }
    Ok(value)
}

/// Decode a security object and strictly verify canonical encoding by round-tripping
/// `decode -> re-encode -> exact byte comparison`.
pub fn decode_canonical<T>(bytes: &[u8]) -> ProtoResult<T>
where
    for<'b> T: Decode<'b, ()> + Encode<()>,
{
    decode_canonical_with_limit(bytes, MAX_SECURITY_OBJECT_BYTES)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, PartialEq, Eq, Encode, Decode)]
    struct Sample {
        #[n(0)]
        tag: String,
        #[n(1)]
        num: u64,
    }

    #[test]
    fn canonical_roundtrip_accepts_minimal_cbor() {
        let s = Sample {
            tag: "oni/test/v1".into(),
            num: 42,
        };
        let bytes = encode_canonical(&s).unwrap();
        let decoded: Sample = decode_canonical(&bytes).unwrap();
        assert_eq!(decoded, s);
    }

    #[test]
    fn rejects_trailing_garbage_and_non_minimal_int() {
        let s = Sample {
            tag: "oni/test/v1".into(),
            num: 1,
        };
        let mut bytes = encode_canonical(&s).unwrap();
        bytes.push(0x00);
        assert!(matches!(
            decode_canonical::<Sample>(&bytes),
            Err(ProtoError::NonCanonicalCbor) | Err(ProtoError::CborDecode(_))
        ));

        // Non-minimal encoding of integer 1 (0x18 0x01 instead of 0x01)
        let mut non_min = encode_canonical(&s).unwrap();
        let last = non_min.pop().unwrap();
        assert_eq!(last, 0x01);
        non_min.push(0x18);
        non_min.push(0x01);
        assert!(matches!(
            decode_canonical::<Sample>(&non_min),
            Err(ProtoError::NonCanonicalCbor)
        ));
    }
}
