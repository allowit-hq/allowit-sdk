//! The only Rust file that names vendors: one entry line per registered rail plugin and one
//! import line per registered policy package.
use allowit_core::{policy_package::PolicyPackage, vendor::plugin::RailPlugin};
use allowit_solana::paysh::{ID as CATALOG_1, read as READ_CATALOG_1};

use crate::marketplace::CatalogReader;

#[rustfmt::skip]
pub(super) static RAILS: &[&dyn RailPlugin] = &[
    &allowit_stellar::PLUGIN,
    &allowit_solana::PLUGIN,
];

pub(super) static CATALOG_READERS: &[CatalogReader] = &[CatalogReader {
    id: CATALOG_1,
    read: READ_CATALOG_1,
}];

/// Each imported package, under its import alias. This build registers none.
pub(super) static PACKAGES: &[&PolicyPackage] = &[];
