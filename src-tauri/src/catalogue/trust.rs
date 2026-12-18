//! The catalogue trust anchor a release build ships with.
//!
//! Release builds accept a catalogue only when its server signing key is authorised by the
//! offline MASTER key below (`docs/SPEC-SERVER.md`, CONCEPT section 5). Developer builds use
//! other keys (`fetch::resolve_verification_keys`); a release build never includes them.

use super::BASE64;
use super::MasterTrustedKey;
use super::VerificationKey;
use base64::Engine as _;

/// The closed-beta offline MASTER public key (Ed25519, base64 of the 32 raw bytes).
///
/// It is public: it can only verify, never sign. The matching private key stays offline and
/// authorises the server's quarterly signing keys.
///
/// Replacing it: put the new public key here and ship a new launcher build. A launcher that
/// already carries the old key cannot be moved to a new one over the network (the old master
/// would have to authorise the change, and the point of replacing it is that it can no
/// longer be trusted), so players on the old build must reinstall the new one.
pub const CLOSED_BETA_MASTER_PUBLIC_KEY_B64: &str = "It1h9Q0wd3WFCuGCCUsEHfe1vWGt49Pr+1bm40vRvhY=";

/// Decodes [`CLOSED_BETA_MASTER_PUBLIC_KEY_B64`] into the key a release build trusts.
#[cfg_attr(dev, allow(dead_code))]
pub(crate) fn production_master_key() -> Option<MasterTrustedKey> {
    let bytes = BASE64.decode(CLOSED_BETA_MASTER_PUBLIC_KEY_B64).ok()?;
    let public_key = <[u8; 32]>::try_from(bytes).ok()?;
    Some(MasterTrustedKey { public_key })
}

/// The verification keys of a release build: the production master key and nothing else.
///
/// Kept as a plain function (not behind `cfg(not(dev))`) so tests can check it; only the
/// release branch of `fetch::resolve_verification_keys` calls it outside tests.
#[cfg_attr(dev, allow(dead_code))]
pub(crate) fn release_verification_keys() -> Vec<VerificationKey> {
    production_master_key()
        .map(VerificationKey::Master)
        .into_iter()
        .collect()
}
