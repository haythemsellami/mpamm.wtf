//! Venue modules (docs/architecture.md → Venue modules): one module per
//! protocol, each implementing `mpamm_core::Venue`. The core never names a
//! venue; adding one is a module here plus a line in `all()`.

pub mod btr;
pub mod capricorn;
pub mod chain;
pub mod clober;
pub mod crystal;
pub mod generations;
pub mod hanji;
pub mod kuru;
pub mod logs;
pub mod lunarbase;
pub mod metric;
pub mod poe;
pub mod quote_health;
pub mod thogamm;
pub mod uniswap;
pub mod util;
pub mod woofi;

use std::sync::Arc;

use mpamm_core::Venue;

/// Every venue the service runs, in today's registry order.
pub fn all() -> Vec<Arc<dyn Venue>> {
    vec![
        Arc::new(poe::Poe::default()),
        Arc::new(clober::Clober::default()),
        Arc::new(metric::venue()),
        Arc::new(hanji::Hanji::default()),
        Arc::new(lunarbase::Lunarbase::default()),
        Arc::new(thogamm::Thogamm::default()),
        Arc::new(capricorn::Capricorn::default()),
        Arc::new(crystal::Crystal::default()),
        Arc::new(woofi::Woofi::default()),
        Arc::new(btr::Btr::default()),
        Arc::new(uniswap::Uniswap::default()),
        Arc::new(kuru::Kuru::default()),
    ]
}
