//! Real-only developer catalogue signed with the development key.
//!
//! Compiled only when `cfg(dev)` is active so neither the dev fixture nor the
//! dev public key can ever enter a release build.

use super::BASE64;
use super::Catalogue;
use super::CatalogueError;
use super::TrustedKey;
use super::parse_and_verify;
use base64::Engine as _;

const DEV_BROWSE_CATALOGUE: &str = include_str!("../../../fixtures/catalogue/dev-browse.json");
const DEV_PUBLIC_KEY: &str = include_str!("../../../fixtures/catalogue/dev.pub");

/// Returns the development trusted key decoded from `fixtures/catalogue/dev.pub`.
pub fn dev_trusted_key() -> Result<TrustedKey, CatalogueError> {
    let bytes = BASE64
        .decode(DEV_PUBLIC_KEY.trim())
        .map_err(|_| CatalogueError::BadSignature)?;
    let public_key: [u8; 32] = bytes.try_into().map_err(|_| CatalogueError::BadSignature)?;
    Ok(TrustedKey {
        key_id: "dev".to_string(),
        public_key,
    })
}

/// Loads and verifies `fixtures/catalogue/dev-browse.json` through the same
/// [`parse_and_verify`] pipeline used for real catalogues.
pub fn load_dev_catalogue() -> Result<Catalogue, CatalogueError> {
    let trusted = dev_trusted_key()?;
    parse_and_verify(DEV_BROWSE_CATALOGUE.as_bytes(), &trusted, None)
}
