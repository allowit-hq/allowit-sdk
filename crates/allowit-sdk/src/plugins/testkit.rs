//! Vendor-neutral test harness. Shared tests run each case on every registered rail and skip a
//! rail that declares the feature unsupported. Values come from the rail's [`Fixtures`].
use super::{
    Feature, Fixtures, PackageFeature, PackageSample, PolicyPackage, RailPlugin, packages, rails,
};

/// Optional test-only call on [`Fixtures::chain`]. With null input, return the original
/// `draft`, the unmodified `outcome` from the rail's deployment workflow, and an `edits`
/// object mapping parameter keys to changed values in owner-facing text units. Return null
/// or an unsupported error when the replay cannot drive a deployment outcome.
pub const REPLAY_DEPLOY_OUTCOME: &str = "allowitReplay_deployOutcome";

/// Host payment cases on the registered replay. With null input, supply the base-unit
/// amounts, fee ceilings and receipt and account ledger numbers for the payment cases.
/// See the rail fixture contract in the server guide.
pub const REPLAY_PAYMENT_FACTS: &str = "allowitReplay_paymentFacts";
/// Initialize the replay's wallet and signed payment for the requested custody and policy.
pub const REPLAY_PREPARE_PAYMENT: &str = "allowitReplay_preparePaymentFixture";
/// Read the configuration and opaque operation packets of the initialized replay.
pub const REPLAY_GET_PAYMENT: &str = "allowitReplay_getPaymentFixture";
/// Change deterministic ledger observations in the payment replay.
pub const REPLAY_SET_PAYMENT_STATE: &str = "allowitReplay_setPaymentState";
/// Read how many times the host tried to broadcast.
pub const REPLAY_PAYMENT_BROADCASTS: &str = "allowitReplay_paymentBroadcasts";
/// Whether an RPC method reads the status of the payment.
pub const REPLAY_IS_PAYMENT_STATUS_READ: &str = "allowitReplay_isPaymentStatusRead";
/// Build an opaque payment request from a nonce, recipient and amount in base units.
pub const REPLAY_PAYMENT_REQUEST: &str = "allowitReplay_paymentRequest";
/// Give the fixture agent's detached signature of the supplied opaque preparation.
pub const REPLAY_SIGN_PAYMENT: &str = "allowitReplay_signPaymentFixture";
/// Prepare an expired policy-wallet operation for the requested canonical network.
/// The replay returns its opaque `prepared` and `signed` packets and starts with
/// insufficient evidence to release its reservation.
pub const REPLAY_RESERVATION: &str = "allowitReplay_reservation";
/// Select the replay's post-expiry proof with a boolean, false for insufficient
/// evidence and true for sufficient evidence. Neither case serves a final receipt.
pub const REPLAY_SET_RESERVATION_LAPSE: &str = "allowitReplay_setReservationLapse";

/// Runs `f` once per registered rail that supports `feature`, with that rail's fixtures.
pub fn each(feature: Feature, mut f: impl FnMut(&'static dyn RailPlugin, &Fixtures)) {
    assert!(!rails().is_empty(), "no registered rail");
    let mut ran = 0;
    for rail in rails() {
        let support = rail.test_support();
        if let Some(why) = support.skip(feature) {
            eprintln!("skip {} {feature:?}: {why}", rail.id());
            continue;
        }
        f(*rail, &(support.fixtures)());
        ran += 1;
    }
    eprintln!("{feature:?}: ran on {ran} rail(s)");
}

/// The test network of the first registered rail, for unit tests that need any valid rail id.
pub fn network() -> &'static str {
    rails()
        .first()
        .expect("no registered rail")
        .test_support()
        .network
}

/// Runs `f` once per sample of every registered policy package that supports `feature`.
/// A package that skips the feature states its reason. Values come from the package's samples.
pub fn each_package(
    feature: PackageFeature,
    mut f: impl FnMut(&'static PolicyPackage, &PackageSample),
) {
    let mut ran = 0;
    for package in packages() {
        if let Some(why) = package.skip(feature) {
            eprintln!("skip {} {feature:?}: {why}", package.namespace);
            continue;
        }
        for sample in (package.samples)()
            .iter()
            .filter(|sample| sample.feature == feature)
        {
            f(package, sample);
            ran += 1;
        }
    }
    eprintln!("{feature:?}: ran {ran} package sample(s)");
}
