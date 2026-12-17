//! The outcome of an owner step, as the pinned rail itself writes it, is the document that a
//! later params update edits. A hand-built outcome cannot show that the rail writes the policy
//! where `owner::typed_changes` reads it.
use allowit_core::vendor::{error::Result, owner::Deploy};
use allowit_sdk::{owner, wallet::LocalSigner};
use allowit_solana::{
    client::Records,
    config::{hex32, source_hash},
    networks::{DEVNET, USDC_DEVNET},
    vault_client::{Host, deploy_with, installation},
};
use serde_json::{Value, json};
use std::{cell::RefCell, collections::BTreeMap};

const SOURCE: &str = "use allowit::prelude::*;
pub fn execute(ctx: &AllowitContext) -> allowit::Result {
    allowit::payment_limit(ctx, &ctx.params[allowit::PAYMENT_LIMIT])?;
    Ok(())
}
";

#[derive(Default)]
struct Book(RefCell<BTreeMap<String, Value>>);

impl Records for Book {
    fn load(&self, name: &str) -> Result<Option<Value>> {
        Ok(self.0.borrow().get(name).cloned())
    }
    fn save(&self, name: &str, record: &Value) -> Result<()> {
        self.0.borrow_mut().insert(name.into(), record.clone());
        Ok(())
    }
}

/// A Standard vault draft of Devnet, as the server drafts it from the network's template.
fn draft() -> Value {
    let hash = hex32::encode(&source_hash(SOURCE));
    json!({"id": "policy-1", "revision": 1, "network": DEVNET, "code": SOURCE,
        "sourceHash": hash, "walletKind": "standard",
        "runtime": {"instanceBinding": {"route": "vault", "template": true,
            "tier": "common", "policyInstance": "07".repeat(32), "asset": USDC_DEVNET,
            "assetIssuer": USDC_DEVNET, "assetSymbol": "USDC", "maxFeeUnits": 20_000,
            "portable": {"sourceHash": hash, "unresolved": [],
                "params": {"payment_limit": {"Int": "5000000"}}}}}})
}

#[test]
#[ignore = "fails until the Solana pin writes the reviewed policy into a deployment outcome; remove at the repin"]
fn a_solana_deployment_outcome_holds_the_policy_that_a_params_update_edits() {
    let owner_key = LocalSigner::from_seed(DEVNET, &[3; 32]).unwrap();
    let agent = LocalSigner::from_seed(DEVNET, &[4; 32]).unwrap();
    let server = LocalSigner::from_seed(DEVNET, &[5; 32]).unwrap();
    let draft = draft();
    let config = installation(
        &draft,
        owner_key.address(),
        agent.address(),
        server.address(),
        &[],
    )
    .unwrap();
    // The ledger holds the vault already: the server answers the preparation with the
    // installation, and the client builds the outcome from that answer.
    let reply = json!({"installed": true, "policyId": "policy-1", "installation": {
        "wallet": config.wallet,
        "policyInstance": hex32::encode(&config.policy_instance)}});
    let answer = |path: &str, _: &Value| -> Result<Value> {
        assert_eq!(path, "/api/native/deploy/prepare");
        Ok(reply.clone())
    };
    let book = Book::default();
    let bytes = serde_json::to_vec(&draft).unwrap();
    let outcome = deploy_with(
        &Host {
            server: &answer,
            records: &book,
            signer: &owner_key,
            runtime: None,
        },
        DEVNET,
        server.address(),
        Deploy {
            draft: &bytes,
            agent: agent.address(),
            server: server.address(),
            executable: &[],
            request_id: "deploy-1",
            fee_limit: "1000000",
            amount: None,
            fee_asset_amount: None,
        },
    )
    .unwrap();
    assert_eq!(outcome["wallet"], json!(config.wallet));

    // The owner edits the per-payment limit of the deployed wallet: the outcome, unchanged,
    // is the document of the update.
    let edits = [("payment_limit".to_owned(), "0.75".to_owned())].into();
    let (from_outcome, changes) = owner::typed_changes(DEVNET, &outcome, &edits, 1_700_000_000)
        .unwrap_or_else(|error| panic!("{}", error.message));
    let (from_draft, _) = owner::typed_changes(DEVNET, &draft, &edits, 1_700_000_000).unwrap();
    assert_eq!(from_outcome, from_draft);
    assert_eq!(changes.len(), 1);
}
