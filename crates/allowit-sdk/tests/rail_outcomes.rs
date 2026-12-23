#![cfg(feature = "testkit")]

use allowit_sdk::{
    owner,
    plugins::{Feature, testkit},
};
use serde_json::json;
use std::collections::BTreeMap;

#[test]
fn typed_changes_reads_policy_from_each_supported_document_shape() {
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

#[test]
fn typed_changes_edits_the_actual_registered_deployment_outcome() {
    let mut ran = 0;
    testkit::each(Feature::EditParams, |rail, fixtures| {
        let network = rail.test_support().network;
        let Some(chain) = &fixtures.chain else {
            eprintln!("skip {network}: no deployment outcome replay");
            return;
        };
        let fixture = match chain.call(testkit::REPLAY_DEPLOY_OUTCOME, serde_json::Value::Null) {
            Ok(value) if !value.is_null() => value,
            _ => {
                eprintln!("skip {network}: no deployment outcome replay");
                return;
            }
        };
        let edits: BTreeMap<String, String> =
            serde_json::from_value(fixture["edits"].clone()).unwrap();
        assert!(
            !edits.is_empty(),
            "{network}: deployment fixture has no edits"
        );
        let (expected, expected_changes) =
            owner::typed_changes(network, &fixture["draft"], &edits, 1_700_000_000)
                .unwrap_or_else(|error| panic!("{network}: draft edit: {error}"));
        let (actual, changes) =
            owner::typed_changes(network, &fixture["outcome"], &edits, 1_700_000_000)
                .unwrap_or_else(|error| panic!("{network}: deployment outcome edit: {error}"));
        assert_eq!(actual, expected, "{network}");
        assert_eq!(changes.len(), expected_changes.len(), "{network}");
        ran += 1;
    });
    assert!(ran > 0, "no registered deployment outcome replay ran");
}
