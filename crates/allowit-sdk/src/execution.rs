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
/// The server codes of a reply that asks for another read of the same request ID.
const READ_AGAIN: [&str; 2] = ["operation_unresolved", "operation_changed"];
/// The server codes of a 409 that refuses an operation also after its signature: the policy or
/// the wallet's simulation refused it, or the server refused the submission and the rail's
/// status read showed that it sent nothing.
const REFUSED: [&str; 3] = ["policy_denied", "wallet_rejected", "operation_refused"];
/// What the caller reads after the sender's text of a reply that asks for another read of a
/// request that this client has not signed.
const NOTHING_SIGNED: &str =
    "This client signed nothing for this request ID: send the request again";
/// What the caller reads after the sender's text of a reply that leaves an operation open.
const UNRESOLVED: &str =
    "The operation is not resolved: keep the request ID and read its status before you pay again";

/// The SDK's reading of a server reply that a rail returned as an error: a definite refusal, or
/// an operation that is not resolved. The rail reports the reply as its sender gave it (status,
/// code, text and details) and decides nothing; `signed` says whether this client's journal
/// holds a signature for the request ID.
///
/// - An error without a status is no server reply, and a `network_unavailable` reply names its
///   own retry: both stay as they are.
/// - Before a signature, every reply is a definite refusal: nothing of the request can be in
///   flight, so it is never reported as an unresolved operation, whatever its status or code.
///   The sender's text stands alone. Only a reply that the rail left open for another read
///   says that nothing is signed, because it stops being uncertain.
/// - After a signature, only a 409 with a refusing code that the rail did not leave uncertain is
///   a definite refusal. Every other reply leaves the operation unresolved: the error becomes
///   uncertain, and its message tells the caller to keep the request ID.
///
/// The message keeps the sender's own text first.
pub fn reply(error: Error, signed: bool) -> Error {
    let Some(status) = error.status else {
        return error;
    };
    if error.code == crate::transport_failure::NETWORK_UNAVAILABLE {
        return error;
    }
    let uncertain = Error::uncertain("").code;
    let code = error.api_code.as_deref();
    let then = |text: &str| format!("{}. {text}", error.message.trim_end_matches('.'));
    if !signed {
        if error.code != uncertain {
            return error;
        }
        // A reply that the rail left for another read is still a refusal of this request.
        return Error {
            code: Error::api(status, "").code,
            message: then(NOTHING_SIGNED),
            ..error
        };
    }
    let refused = error.code != uncertain
        && status == 409
        && code.is_some_and(|code| REFUSED.contains(&code) && !READ_AGAIN.contains(&code));
    if refused {
        return error;
    }
    Error {
        code: uncertain,
        message: then(UNRESOLVED),
        ..error
    }
}
/// Whether the journal of `rail` holds a signature of this client for the request `id` of
/// `wallet`. A journal that cannot be read proves nothing, so it counts as signed.
fn signed(
    rail: &'static dyn plugins::RailPlugin,
    root: &Path,
    network: &str,
    wallet: &str,
    id: &str,
) -> bool {
    match rail
        .execution()
        .retained(&|| execution_store(root, rail), network, Some(wallet), id)
    {
        Ok(Some(original)) => original.signed(),
        Ok(None) => false,
        Err(_) => true,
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
    let (network, wallet) = {
        let about = profile.description();
        (about.network.clone(), about.wallet.clone())
    };
    let rail = rail_for_operation(&network, &r.op)?;
    rail.execution()
        .execute(
            profile.inner,
            Arc::new(signer),
            &|| execution_store(root, rail),
            rpc,
            r,
        )
        // The journal after the call says whether a signature of this request exists.
        .map_err(|error| {
            let signed =
                error.status.is_some() && signed(rail, root, &network, &wallet, &r.request_id);
            reply(error, signed)
        })
}
pub fn status(
    profile: Profile,
    signer: LocalSigner,
    root: &Path,
    rpc: Option<String>,
    id: &str,
    wait: Duration,
) -> Result<Outcome> {
    let (network, wallet) = {
        let about = profile.description();
        (about.network.clone(), about.wallet.clone())
    };
    let rail = for_network(&network)?;
    rail.execution()
        .status(
            profile.inner,
            Arc::new(signer),
            &|| execution_store(root, rail),
            rpc,
            id,
            wait,
        )
        .map_err(|error| {
            let signed = error.status.is_some() && signed(rail, root, &network, &wallet, id);
            reply(error, signed)
        })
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
    // A recovery without a new request reads the original operation, which is signed. With a
    // request it prepares and signs again, and the journal then says what it holds.
    let (network, wallet) = (signer.network().to_owned(), original.binding().wallet);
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
        .map_err(|error| {
            let signed = error.status.is_some() && signed(rail, root, &network, &wallet, id);
            reply(error, signed)
        })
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
    /// The same reply after the rail's own read-again step left it open.
    fn left_open(error: Error) -> Error {
        Error {
            code: UNCERTAIN,
            ..error
        }
    }

    /// TASK-1250: a 409 `service_not_configured` of a preparation, from a missing fee-paying
    /// account, told the caller to retain the request ID for an unresolved operation, though
    /// the preparation stopped before the first signature.
    #[test]
    fn a_refusal_before_the_first_signature_is_never_an_unresolved_operation() {
        let sender = "The network holds no account for the server's sending account";
        for (status, code) in [
            (409, Some("service_not_configured")),
            (409, Some("operation_unresolved")),
            (409, Some("policy_denied")),
            (409, None),
            (500, None),
            (503, Some("sending_unavailable")),
        ] {
            for open in [false, true] {
                let reported = server(status, code, sender);
                let reported = if open { left_open(reported) } else { reported };
                let exit = reported.code;
                let read = reply(reported, false);
                assert_ne!(read.code, UNCERTAIN, "{status} {code:?}");
                if !open {
                    assert_eq!(read.code, exit, "{status} {code:?}");
                }
                assert_eq!(
                    (read.status, read.api_code.as_deref()),
                    (Some(status), code)
                );
                // The sender's text stands; a reply that the rail left open also says why it
                // is no longer uncertain.
                let said = if open {
                    ". This client signed nothing for this request ID: send the request again"
                } else {
                    ""
                };
                assert_eq!(
                    read.message,
                    format!("Allowit returned HTTP {status}: {sender}{said}")
                );
                assert!(!read.message.contains("not resolved"));
            }
        }
    }

    #[test]
    fn after_a_signature_only_a_refusing_code_is_definite_and_any_other_reply_is_unresolved() {
        // The policy, the wallet's simulation or the server refused: the sender's text stands.
        for code in REFUSED {
            let refused = server(409, Some(code), "The policy denied this operation");
            let exit = refused.code;
            let read = reply(refused, true);
            assert_eq!((read.code, read.api_code.as_deref()), (exit, Some(code)));
            assert_eq!(
                read.message,
                "Allowit returned HTTP 409: The policy denied this operation"
            );
            // The rail's status read left the same reply open: it is unresolved.
            let open = reply(
                left_open(server(409, Some(code), "The server refused")),
                true,
            );
            assert_eq!(open.code, UNCERTAIN, "{code}");
        }
        // Every other reply to a signed request leaves the operation open, by its facts alone.
        for (status, code) in [
            (409, Some("service_not_configured")),
            (409, Some("operation_unresolved")),
            (409, Some("operation_changed")),
            (409, Some("operation_expired")),
            (409, None),
            (500, None),
            (503, Some("policy_denied")),
        ] {
            let read = reply(server(status, code, "Busy."), true);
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
    fn an_error_that_is_no_server_reply_and_a_network_retry_stay_as_they_are() {
        for signed in [false, true] {
            // The rail's own refusal, a local check and a transport failure have no status.
            for local in [
                Error::config("The owner account is invalid"),
                Error::uncertain(
                    "Stellar transport is uncertain; recover the original request ID with status",
                ),
                Error::usage("The amount is invalid"),
            ] {
                let (code, message) = (local.code, local.message.clone());
                let read = reply(local, signed);
                assert_eq!((read.code, read.message), (code, message));
            }
            // The server got no answer from the rail network: the reply names its own retry.
            let mut unavailable =
                Error::api(503, "network unavailable; retry with the same request ID");
            unavailable.code = crate::transport_failure::NETWORK_UNAVAILABLE;
            let read = reply(unavailable, signed);
            assert_eq!(read.code, crate::transport_failure::NETWORK_UNAVAILABLE);
            assert_eq!(
                read.message,
                "Allowit returned HTTP 503: network unavailable; retry with the same request ID"
            );
        }
    }

    #[test]
    fn the_details_of_a_reply_stay_with_it() {
        let details = serde_json::json!({"rule": "payment_limit"});
        for signed in [false, true] {
            let read = reply(
                server(409, Some("service_not_configured"), "x").with_details(details.clone()),
                signed,
            );
            assert_eq!(read.details, Some(details.clone()));
            assert!(!read.config);
        }
    }
}
