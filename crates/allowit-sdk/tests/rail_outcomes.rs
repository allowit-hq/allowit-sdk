#![cfg(feature = "testkit")]

use allowit_sdk::{
    owner,
    plugins::{Feature, testkit},
};
use serde_json::json;

#[test]
fn a_deployment_outcome_holds_the_policy_that_a_params_update_edits() {
    testkit::each(Feature::EditParams, |rail, fixtures| {
        let network = rail.test_support().network;
        let draft = fixtures
            .owner_generation
            .get("policy")
            .unwrap_or(&fixtures.owner_generation);
        let edits = [("payment_limit".into(), "0.75".into())].into();
        let (expected, changes) = owner::typed_changes(network, draft, &edits, 1_700_000_000)
            .unwrap_or_else(|error| panic!("{network}: {}", error.message));
        assert_eq!(changes.len(), 1);
        for outcome in [
            json!({"selection": draft}),
            json!({"selection": {"policy": draft}}),
        ] {
            let (typed, changed) =
                owner::typed_changes(network, &outcome, &edits, 1_700_000_000).unwrap();
            assert_eq!(typed, expected);
            assert_eq!(changed.len(), 1);
        }
    });
}
