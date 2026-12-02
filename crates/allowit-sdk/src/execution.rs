//! Shared execution input and profile-bound orchestration. Callers control keys and storage.
use crate::{
    error::{Error, Result, quoted},
    input::asset::{Amount, Token},
    plugins::{self, execution_store, for_network},
    profiles::Profile,
    wallet::LocalSigner,
};
pub use allowit_core::vendor::execution::{
    Binding, Capabilities, EXPLORER_KEY, FEE_CHARGED_KEY, LimitReport, Limits, Outcome, Quantity,
    Recovery, Request, Settlement, explorer, fee_charged,
};
use std::{path::Path, sync::Arc, time::Duration};

fn rail_for_operation(network: &str, op: &str) -> Result<&'static dyn plugins::RailPlugin> {
    let rail = for_network(network)?;
    if !rail.capabilities(network).operations.contains(&op) {
        return Err(Error::unsupported(format!(
            "Operation {} is not supported on {network}",
            quoted(op)
        )));
    }
    Ok(rail)
}

pub fn tokens(network: &str) -> Result<&'static [Token]> {
    let network = crate::routing::normalize(network)?;
    Ok(for_network(network)?.tokens(network))
}
pub fn check(
    network: &str,
    op: &str,
    to: &str,
    minimum: Option<&Amount>,
    args: bool,
) -> Result<()> {
    let network = crate::routing::normalize(network)?;
    rail_for_operation(network, op)?
        .execution()
        .check(network, op, to, minimum, args)
}
pub fn build(
    profile: &Profile,
    root: &Path,
    rpc: Option<&str>,
    r: &Request,
) -> Result<serde_json::Value> {
    let network = &profile.description().network;
    let rail = rail_for_operation(network, &r.op)?;
    if !rail.capabilities(network).build_only {
        return Err(Error::unsupported(format!(
            "Building execution requests is not supported on {network}"
        )));
    }
    rail.execution()
        .build(&profile.inner, &|| execution_store(root, rail), rpc, r)
}
/// What the caller reads after the sender's text of a server reply that left an operation open.
const UNRESOLVED: &str =
    "The operation is not resolved: keep the request ID and read its status before you pay again";

/// The SDK's reading of a server reply that a rail returned as an error. The rail reports the
/// reply as its sender gave it (status, code, text and details), and it marks the outcome
/// uncertain when its own submit and status steps could not establish it. The SDK decides what
/// the caller is told:
///
/// - A reply that the rail left uncertain is an unresolved operation: after the sender's text,
///   the message says to keep the request ID and to read its status.
/// - Every other reply is the sender's refusal, as the sender worded it. The SDK adds nothing to
///   it: a refused preparation, a denial or a rejection is not reported as an unresolved
///   operation.
///
/// The exit class of the error stays the rail's: the SDK holds no evidence of its own that an
/// operation was or was not sent. An error without a status is no server reply and stays whole.
pub fn reply(error: Error) -> Error {
    if error.status.is_none() || error.code != Error::uncertain("").code {
        return error;
    }
    Error {
        message: format!("{}. {UNRESOLVED}", error.message.trim_end_matches('.')),
        ..error
    }
}
pub fn execute(
    profile: Profile,
    signer: LocalSigner,
    root: &Path,
    rpc: Option<String>,
    r: &Request,
) -> Result<Outcome> {
    profile.require_authority()?;
    let rail = rail_for_operation(&profile.description().network, &r.op)?;
    rail.execution()
        .execute(
            profile.inner,
            Arc::new(signer),
            &|| execution_store(root, rail),
            rpc,
            r,
        )
        .map_err(reply)
}
pub fn status(
    profile: Profile,
    signer: LocalSigner,
    root: &Path,
    rpc: Option<String>,
    id: &str,
    wait: Duration,
) -> Result<Outcome> {
    let rail = for_network(&profile.description().network)?;
    rail.execution()
        .status(
            profile.inner,
            Arc::new(signer),
            &|| execution_store(root, rail),
            rpc,
            id,
            wait,
        )
        .map_err(reply)
}
/// A limit on the amount of one operation, such as the limit of each payment. The policy checks
/// it against one request, so it keeps no counter and has no spent or remaining amount.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentLimit {
    /// The policy param that holds the limit, such as `payment_limit`.
    pub param: String,
    /// What one operation may move, in the installed asset.
    pub limit: Quantity,
}
/// The limits of a wallet: the counted spending limits and the limits on one operation.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WalletLimits {
    /// What each counted limit allows, what the policy has spent and what remains, as the
    /// backend reports them. `None` means that the backend reported no counters: an unread
    /// counter is never shown as unused.
    pub limits: Option<Vec<LimitReport>>,
    /// The limits on one operation, from the params of the verified wallet profile.
    pub payment_limits: Vec<PaymentLimit>,
}
impl WalletLimits {
    /// The key of the per-payment limits in a document, beside [`Limits::KEY`].
    pub const PAYMENT_KEY: &'static str = "paymentLimits";
    /// The per-payment limits that a document carries, if it has them.
    pub fn payment_of(document: &serde_json::Value) -> Option<Vec<PaymentLimit>> {
        serde_json::from_value(document.get(Self::PAYMENT_KEY)?.clone()).ok()
    }
}
/// The canonical params that limit one operation. Each is an amount of the installed asset.
const PER_PAYMENT: &[&str] = &[allowit_core::PAYMENT_LIMIT];
/// The per-payment limits among the params of a draft, a policy, a public wallet profile or an
/// installation document of the rail of `network`. The rail reads its own document and names
/// the installed asset; a document without such a param has none.
pub fn payment_limits_of(network: &str, document: &serde_json::Value) -> Result<Vec<PaymentLimit>> {
    let network = crate::routing::normalize(network)?;
    let read = for_network(network)?.draft_params(network, document)?;
    Ok(read
        .params
        .iter()
        .filter(|(key, _)| PER_PAYMENT.contains(&key.as_str()))
        .filter_map(|(key, value)| {
            // The `PolicyValue` JSON of an integer: `{"Int": "5"}` or `{"Int": 5}`.
            let units = match value.get("Int")? {
                serde_json::Value::String(text) => text.parse::<i128>().ok()?,
                number => i128::from(number.as_i64()?),
            };
            Some(PaymentLimit {
                param: key.clone(),
                limit: Quantity::new(units, read.asset.clone()),
            })
        })
        .collect())
}
/// The per-payment limits of an imported wallet profile. See [`payment_limits_of`].
pub fn payment_limits(profile: &Profile) -> Result<Vec<PaymentLimit>> {
    payment_limits_of(&profile.description().network, &profile.document()?)
}
/// The limits of the profile's wallet: the counted limits as [`limits`] reads them from the
/// backend, and the per-payment limits of the profile. A wallet that has executed nothing
/// reports both. A profile whose params the rail cannot read has no per-payment limit.
pub fn wallet_limits(
    profile: Profile,
    signer: LocalSigner,
    root: &Path,
    rpc: Option<String>,
) -> Result<WalletLimits> {
    let payment_limits = payment_limits(&profile).unwrap_or_default();
    Ok(WalletLimits {
        limits: limits(profile, signer, root, rpc)?,
        payment_limits,
    })
}
/// The spending limits of the profile's wallet as the backend reports them: what each limit
/// allows, what the policy has spent and what remains. `None` means that the backend reported
/// no counters for this wallet. The read needs the agent key, as a status read does.
pub fn limits(
    profile: Profile,
    signer: LocalSigner,
    root: &Path,
    rpc: Option<String>,
) -> Result<Option<Vec<LimitReport>>> {
    let rail = for_network(&profile.description().network)?;
    rail.execution().limits(
        profile.inner,
        Arc::new(signer),
        &|| execution_store(root, rail),
        rpc,
    )
}

pub fn capabilities(network: &str) -> Result<Capabilities> {
    let network = crate::routing::normalize(network)?;
    Ok(for_network(network)?.capabilities(network))
}
pub fn fund_key(network: &str, address: &str, endpoint: Option<&str>) -> Result<String> {
    let network = crate::routing::normalize(network)?;
    for_network(network)?.fund_key(network, address, endpoint)
}

pub fn retained(
    root: &Path,
    network: &str,
    wallet: Option<&str>,
    id: &str,
) -> Result<Option<Recovery>> {
    let network = crate::routing::normalize(network)?;
    let rail = for_network(network)?;
    rail.execution()
        .retained(&|| execution_store(root, rail), network, wallet, id)
}
/// Recover a retained operation on the rail of the signer's network.
pub fn recover(
    original: Recovery,
    signer: LocalSigner,
    backend: &str,
    root: &Path,
    id: &str,
    wait: Duration,
    request: Option<&Request>,
) -> Result<Outcome> {
    let rail = plugins::for_network(signer.network())?;
    rail.execution()
        .recover(
            original,
            Arc::new(signer),
            backend,
            &|| execution_store(root, rail),
            id,
            wait,
            request,
        )
        .map_err(reply)
}

#[cfg(test)]
mod tests {
    use super::*;

    const UNCERTAIN: i32 = 5;
    /// A reply of the server as a rail reports it: status, code and the sender's text.
    fn server(status: u16, code: Option<&str>, text: &str) -> Error {
        match code {
            Some(code) => Error::refused(status, code, text),
            None => Error::api(status, text),
        }
    }
    /// The same reply after the rail's submit and status steps could not establish the outcome.
    fn left_open(error: Error) -> Error {
        Error {
            code: UNCERTAIN,
            ..error
        }
    }

    /// TASK-1250: a 409 `service_not_configured` of a preparation, from a missing fee-paying
    /// account, told the caller to retain the request ID for an unresolved operation. A reply
    /// that the rail did not leave uncertain is the sender's refusal: the SDK adds no word of an
    /// unresolved operation and changes neither its exit class nor its code.
    #[test]
    fn a_reply_that_the_rail_did_not_leave_uncertain_is_the_senders_refusal() {
        let sender = "The network holds no account for the server's sending account.";
        for (status, code) in [
            (409, Some("service_not_configured")),
            (409, Some("policy_denied")),
            (409, Some("wallet_rejected")),
            (409, Some("operation_refused")),
            (409, Some("operation_expired")),
            (401, None),
            (500, None),
        ] {
            let mut reported = server(status, code, sender);
            if code == Some("policy_denied") {
                reported.code = 20;
            }
            let (exit, message) = (reported.code, reported.message.clone());
            let read = reply(reported.with_details(serde_json::json!({"rule": "payment_limit"})));
            assert_eq!(
                (read.code, read.status, read.api_code.as_deref()),
                (exit, Some(status), code)
            );
            assert_eq!(read.message, message);
            assert!(!read.message.contains("not resolved"));
            assert_eq!(
                read.details,
                Some(serde_json::json!({"rule": "payment_limit"}))
            );
        }
    }

    /// The Sol round on 5fd76be: the SDK holds no evidence that an operation was or was not
    /// sent. It never turns an uncertain outcome into a refusal: a status read of an operation
    /// that this journal does not hold stays uncertain, whatever the journal says.
    #[test]
    fn a_reply_that_the_rail_left_uncertain_is_an_unresolved_operation_and_stays_uncertain() {
        for (status, code) in [
            (409, Some("operation_unresolved")),
            (409, Some("operation_changed")),
            (409, Some("operation_refused")),
            (409, None),
            (500, None),
        ] {
            let read = reply(left_open(server(status, code, "Busy.")));
            assert_eq!(
                (read.code, read.status, read.api_code.as_deref()),
                (UNCERTAIN, Some(status), code)
            );
            assert_eq!(
                read.message,
                format!(
                    "Allowit returned HTTP {status}: Busy. The operation is not resolved: keep the request ID and read its status before you pay again"
                )
            );
        }
    }

    #[test]
    fn an_error_that_is_no_server_reply_stays_whole() {
        // The rail's own refusal, a local check and a transport failure have no status; a
        // network retry has its own exit class and names its own next step.
        let mut unavailable =
            Error::api(503, "network unavailable; retry with the same request ID");
        unavailable.code = crate::transport_failure::NETWORK_UNAVAILABLE;
        for local in [
            Error::config("The owner account is invalid"),
            Error::uncertain(
                "The transport is uncertain; recover the original request ID with status",
            ),
            Error::usage("The amount is invalid"),
            unavailable,
        ] {
            let (code, message) = (local.code, local.message.clone());
            let read = reply(local);
            assert_eq!((read.code, read.message), (code, message));
        }
    }
}
