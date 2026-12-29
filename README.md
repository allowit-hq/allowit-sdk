# Allowit SDK

**Go on. On your terms.**

This repository contains `allowit-sdk`, the shared offchain execution library.
Both CLI and server callers use SDK engine. Each actor retains its own keys, authorization and durable application state.
The [Allowit CLI](https://github.com/allowit-hq/allowit-cli) owns terminal commands and local configuration.
Server enforcement, native authority and verified settlement remain authoritative.

[Allowit core](https://github.com/allowit-hq/allowit-core) contains the portable `allowit` policy library, its shared source gate and feature-gated host primitives.
Rail libraries own native requests, encoding, signatures, RPC methods, simulation and settlement rules.
The [workspace manifest](Cargo.toml), [lockfile](Cargo.lock) and [plugin registration](crates/allowit-sdk/src/plugins/registered.rs) define this build.
SDK engine composes those capabilities into preparation, execution, status and recovery workflows.
The server adds trusted policy context, admission, server authority, reservations and accounting.

## Architecture

SDK engine owns reusable execution logic for CLI and server callers.

```mermaid
flowchart TB
    CLI["[allowit-cli]<br/>crate @allowit/cli<br/>DX: policy and agent keypair generation<br/>Policy validation · x402 marketplace"]
    Server["[allowit-engine]<br/>crate @allowit/server<br/>Shared REST API · server enforcement"]
    Engine["[allowit-sdk]<br/>crate allowit-sdk<br/>All other shared logic"]
    Vendor["crate + npm @allowit/vendor/*<br/>Native contracts · signing · chain semantics<br/>SVG graphics · web components"]
    Core["[allowit-core]<br/>crate + npm @allowit/core<br/>Common types · policy rules · primitives<br/>TypeScript interfaces"]

    CLI -->|crate| Engine
    Server -->|crate| Engine
    Engine -->|crate| Vendor
    Engine -->|crate| Core
```

## Wallet kinds, units and the owner workflow

Hosts offer the same four wallet kinds and show the same text. Core describes them; each rail advertises the kinds
it supports. The selection id `standard` names the tier that technical names call Common, and its supported params
are listed in the [Core README](https://github.com/allowit-hq/allowit-core/blob/main/README.md#standard-wallet-parameters).

| Need | Rust (`allowit_sdk`) | npm (`@allowit/sdk`) |
| --- | --- | --- |
| All kinds | `kinds::WALLET_KINDS`, `kinds::WalletKind` | `walletKinds()`, `walletKind(id)` |
| Kinds of a rail | `kinds::wallet_kinds(network)` | `walletKindsFor(network)` |
| Kind that a wallet binds | `kinds::wallet_kind(network, profile)`, `Profile::wallet_kind()`, `ConfigurationInfo::wallet_kind()` | `walletKindOf(network, document)` |
| Unit of an asset | `kinds::native_asset(network)`, `kinds::asset_display(network, asset)` | `nativeAsset(network)`, `assetDisplay(network, asset)` |
| Print an amount | `kinds::format_amount(network, asset, units)`, `AssetDisplay::format(units)` | `formatAmount(network, asset, units)`, `formatUnits(units, decimals)` |
| Settled operation | `execution::Settlement::of(&outcome.document)` | `settlementOf(document)` |
| Fee that the limits count | `execution::fee_charged(&outcome.document)` | `feeChargedOf(document)` |
| Spent and remaining per limit | `execution::Limits::of(&outcome.document)`, `execution::limits(profile, signer, root, rpc)` | `limitsOf(document)` |
| Limit of each payment | `execution::payment_limits(&profile)`, `execution::payment_limits_of(network, document)`, `execution::WalletLimits::payment_of(&document)` | `paymentLimitsOf(document)` |
| All limits of a wallet | `execution::wallet_limits(profile, signer, root, rpc)` returns `WalletLimits { limits, payment_limits }` | `limitsOf(document)` with `paymentLimitsOf(document)` |
| Explorer link of an operation | `execution::explorer(&outcome.document)` | the `explorer` text of the document |
| Choose a wallet kind | `generation::GenerateRequest.wallet_kind`, `GeneratedDraft::wallet_kind()`, `generation::wallet_kind_of(document)` | `walletKindIdOf(document)`, the `walletKind` field of a generate or adopt request |
| Refused wallet kind | `error.api_code`, `error.details`, `error.detail("reason")` | `walletKindRefusal(error)` |
| Print the params of a draft or profile | `kinds::param_lines(network, document)`, `kinds::profile_param_lines(&profile)` | `reviewParamLines(network, params)` |
| Review and sign | | `parseReviewLink`, `reviewAgentPrompt`, `reviewParamLines`, `installAndFund(network, input)` |
| Kind that a Review and sign link names | | the `walletKind` field of `parseReviewLink(fragment)`, beside `proposal` |
| Typed values of the owner's text | `owner::typed_changes(network, document, edits, now)`, `parameters::set_all` | the typed editors of the host |
| Change the params of a draft | `owner::edit_params(cx, EditParams)`, `owner::revise(cx, Revise)` | the `micro/params` and `micro/revise` owner routes |
| Change the params of an active wallet | `owner::update_params(cx, UpdateParams)`; server: `Runtime::prepare_params_update`, `Configuration::with_params` | `updateParams(network, input)` |
| Verify an installation on the ledger | `owner::verify(cx, document)` returns `Verification { matches, comparisons, state }` | |
| Pause, resume, return the funds of or close a wallet without the server | `owner::wallet_step(cx, WalletStep)` | |
| Host and native placements | `owner::paired_export(network, document)` returns `PairedExport { host, native }` | |

An owner changes installed params on an active wallet with one signature, or with several on a rail that first stages the new values. The server prepares the owner step
with `Runtime::prepare_params_update` and stores `Configuration::with_params` after the step settles; the wallet
keeps its recorded usage and its request nonce. A rail whose transaction does not hold the new values first
prepares steps with the action `stage_params`: `updateParams` has the owner sign each for the same change and asks
for the update again after it. `installAndFund` follows a Custom wallet's creation of several owner transactions
in the same way: it signs the step that the service prepares, as the creation, until the service names the
installed wallet. `owner::update_params` and `updateParams` are resume-safe under
their request ID or journal key. `owner::verify` compares the owner's document with the ledger and reads the
state back; `Verification::matches` is true only when every comparison matches. A rail without a call declares
`Feature::EditParams`, `UpdateParams`, `Verify` or `PairedExport` skipped, and the server refuses `updateParams`
with the code `update_unavailable` for a wallet kind without owner-signed updates.

`owner::wallet_step` runs one owner step on an installed wallet without the server: the rail of the network
builds it from the owner's document and RPC endpoint and states each transaction to the request's `confirm`
function in its own words (the wallet, the keys and the amount); then the owner's key signs it, and the rail
sends it to the network. An error from `confirm` signs nothing. The SDK checks the context against the caller's own server authority and asks the server nothing, so
the step works while the server does not answer. It is resume-safe under its request ID, and a step whose result
the ledger already shows signs nothing. A rail without such steps refuses with Core's `unsupported` error.

The npm owner workflows, `installAndFund` and `updateParams`, live in
[`npm/src/owner-workflow.js`](npm/src/owner-workflow.js). They hold the journal of signed steps, the recovery of a step
whose result is unknown, one run per journal key, and the typed errors (`OwnerFlowError` with `code` and `retry`). The
rail supplies only `ownerChain`, which implements Core's `OwnerChain` contract from `@allowit/core`: the network's record of a transaction, the record of an expired signed step, the
steps of a keypair wallet's setup (build, read and send its transaction) and the check of the owner's approval
signature. The SDK keeps each signed step and setup in the host's journal and replaces one only when the rail proves
that it can never apply.
`installAndFund` takes the wallet kind that the owner reviewed (`walletKind`). That kind, never the service's reply,
decides whether the owner sets up a wallet account and whether a creation needs the owner's build, and a deployment
reply that names another kind is refused before anything is signed.
Each workflow takes the signed-in owner account (`owner`) and builds Core's `OwnerIntent` for every step that signs a
transaction: the action, the owner, the wallet kind, the reviewed policy (for a change of values, every value after the
change), the agent's key, the amount, the wallet, the installation's identifier and, for a Custom wallet, the code hash
of the owner's build. Every value is an input of the workflow or, for a funding, the wallet that the deployment reply names; none comes from the step, its label included. The rail binds a named wallet to the owner's account: a contract wallet by its installation, a wallet account by its own setup transaction. A host that takes an input from a service's reply gives that service the same word in the comparison. The host's `sign(step,
intent, data)` passes the intent to the rail's `owner-sign` element as `data.intent`, and the rail refuses a step that
differs before the wallet opens. A message approval of a keypair wallet's policy gets the same request, the creation
of the wallet or the change of its values, on a rail whose `approval.holds` takes the wallet's installation as a
fourth argument; on a rail with Core's three-argument hook the element states an intent only for a transaction, and
the approval reaches `sign` without one. The workflow also checks its fields itself, with the rail's
`approval.holds`, held to the wallet's installation: the wallet, the agent and the server that the service names for
it (`server` of the deployment's installation, else the server of a setup under the same journal key, which the journal
keeps for its wallet and agent; `installed.server` for a change of values). A deployment that names no server for a
wallet that the journal did not set up signs no approval and no funding on such a rail. The installation of a keypair
wallet also names its policy instance (`policyInstance`), the server's name of the installation that the policy's own
record holds: the host's `installation`, else the identifier that the deployment's installation names (`installation`,
or `policyInstance`). The owner's intent of the approval states the same identifier as its `installation`, so the rail's
element compares the approval with it and not with an instance that the wallet account implies. The
funding step of a keypair wallet goes to the rail's `checkAsset` with the same installation. With `expectedRevision`,
`updateParams` gives the signer `data.installed`, the wallet's stored settings `{wallet, revision, params}` as the
owner reviewed them, which the host passes to the element as `data.installed`: a rail whose wallet keeps none of its
values on the network reads the values before the change from them, and signs only while the network holds that
revision. A rail that reads none of these ignores them. A deployment
states one request, the creation of the reviewed wallet, with each step that the service prepares; a rail that
makes the comparison refuses any other step. Without the owner or the reviewed policy no transaction step reaches the
host's `sign`. The comparison itself is the rail's: a rail whose element makes none signs the step as before. A rail that makes it
states `ownerSignComparesIntent` in its registry entry, and a host offers the owner steps of a rail only with it.

A prepared transaction step lives for a short time. With each one `sign` gets `data.renew(hash)`, which prepares a
fresh step in the place of the shown one: the creation of a wallet, each transaction of a Custom creation, the setup
of a keypair wallet, a funding, and each step of a change of values. The fresh step passes every check of the first
one and is the same action for the same request; a change of values also stays at the same configuration revision. A
host passes it on when the rail's element asks with the event `allowit-renew`, and the element asks only while no
wallet was asked to sign: two signed steps could both apply. The host then resolves with `{signedPayload, hash}`, as
`allowit-signed` reports them, and the journal, the submission and the receipt check take the step with that hash. A
hash that was not offered, or signed text alone after a renewal, is refused and nothing is sent. A host that renews
nothing resolves with the signed text alone, as before. An approval message has no renewal.

A host never prints a unit of its own. An asset without a known unit is an error in Rust and `null` in npm.
`npm/src/wallet-kinds.js` is generated from Core by the test `npm_wallet_kinds_equal_the_core_description`;
run it with `ALLOWIT_WRITE_WALLET_KINDS=1` after a Core change.
`progress::set_sink` installs the sink for the progress lines of long provider steps.

A typed code names its entry in Core's error catalogue: a title and the help page `<app origin>/help/<code>`. A host
shows the title, then the sender's own message as the cause and the step, then the help link. A newer server can send
a code that this release does not know: `errors::entry` then gives no entry, and the host shows the sender's message
and still links the code's help page. `allowit_sdk::errors` is that catalogue for Rust hosts (`errors::entry(code)`,
`errors::help_url(origin, code)`), and `@allowit/core` exports it for JavaScript hosts (`errorEntry`,
`errorHelpPath`). `crates/allowit-sdk/tests/error_catalogue.rs` fails for a code that the SDK's Rust source names
without an entry, and `npm/tests/error-catalogue.test.mjs` for a code constant of the owner workflow or a declared
code type without one.

`execution::execute`, `status` and `recover` read a server reply that the rail returns as an error
(`execution::reply`). The rail reports the reply as its sender gave it, and it marks the outcome uncertain when its
own submit and status steps could not establish it. The SDK decides what the caller is told. A reply that the rail
left uncertain is an unresolved operation: after the sender's text, the message says to keep the request ID and to
read its status. Every other reply is the sender's refusal as the sender worded it, and the SDK adds nothing: a
refused preparation is not reported as an unresolved operation. The SDK changes no exit class, because it holds no
evidence of its own that an operation was or was not sent. A seller call that fails while it carries the payment
proof is `seller_failed_after_payment` (`paid_service::SELLER_FAILED_AFTER_PAYMENT`): the proof was on the attempt,
and its message says to read the request before paying again.

In the owner workflow, a rail's typed refusal of a wallet setup keeps its code in `OwnerFlowError.code`: an owner
address without an account is `owner_account_unfunded`, and an owner account that cannot pay for the setup is
`owner_balance_low`, both before any signature and with the rail's own text. A signed step that the service calls
expired and that the network did not confirm is `owner_transaction_unconfirmed`. An approval signature that does not verify for the owner is
`wallet_signing_failed`; the workflow names no other signer, because the check shows only that the owner's signature
is absent. `<allowit-rail>` reports a missing element as `rail_element_unavailable`.

The setup of a keypair wallet funds it with the amount of the request in the one transaction that the owner signs,
so no funding step follows it, and the wallet is recorded as funded once the network confirms the setup and the
server registers the wallet. Signed setup bytes that the rail reads as moving another amount, or none, are neither
saved nor sent. A keypair wallet that the journal did not set up is funded by the funding step that the server
prepares. The journal saves that step with the wallet's installation, and once the network confirms it, the rail's
`checkAsset` reads it again: the wallet is recorded as funded only when the rail takes it as a funding step. On Solana
that is a refill that moves the amount into the wallet and raises its allowance by it; an approval alone moves no
tokens and is refused before signing. A confirmed step that the rail does not take, such as a saved approval of an
earlier version, records nothing, and the workflow prepares a funding again.

## Write a portable policy

Policies are synchronous Rust against the `allowit` package:

```rust
use allowit::prelude::*;

pub fn execute(ctx: &AllowitContext) -> allowit::Result {
    allowit::operations(ctx, &ctx.params[allowit::OPERATIONS])?;
    allowit::daily_spending_limit(ctx, &ctx.params[allowit::DAILY_SPENDING_LIMIT])?;
    allowit::payment_limit(ctx, &ctx.params[allowit::PAYMENT_LIMIT])?;
    Ok(())
}
```

The host and the rail's policy contract use the same source. Owner-approved params supply the exact limits in base units.
Request amounts, native identity, accounting and enrichment come from the executing host and rail.
Policy source cannot provide its own trusted spending state.

The shared host build gate runs Core's Rust source gate, then compiles the source with `rustc` against the exact portable library before installation authorization.
See the [portable policy reference](docs/policy-reference.md) for source restrictions and wallet tiers.

## Embed SDK engine

[`crates/allowit-sdk/`](crates/allowit-sdk/) contains shared workflows without terminal I/O:

- `runtime::Runtime` composes native preparation, required durable retention, submission and recovery.
- An owner step that a server sends is run by its rail. `Runtime::run_owner_step(journal, step, on, now)` is one pass of the rail over the step (Core's `run_owner_step`): the rail looks the step up, checks it, sends it and proves its lapse, in its own order, and writes its own record of the step through `journal` (Core's `OwnerStepJournal`). The SDK decides none of it: it hands the call to the rail and gives back the rail's answer unchanged, Core's `OwnerStepPass`: the state (`OwnerStepState`: settled with the receipt, pending, not sent, lapsed, or ended without a result) and the rail's notices (`Warning`). The receipt converts to the SDK's `Receipt`. The caller owns the store behind the journal, keeps the bytes of each step apart, reads none of them and lets one pass at a time run a step. `on` is the installation that the step acts on, or none for a step that leaves before its wallet is installed, as a creation. An error leaves the step as the journal holds it; `owner_transaction_expired` comes only for a step at its send cutoff of which nothing can be pending (it never left, or the network refused each send of it), and the caller drops that step. A rail without a pass refuses with Core's "unsupported" and touches no journal. `Runtime::owner_warnings(installation)` gives the rail's notices about an installed wallet, as `wallet_expires_soon`, for a caller that shows them beside a prepared step. `Runtime::validate_owner_signed`, `broadcast_owner`, `observe_owner`, `owner_status`, `owner_step_lapsed`, `wallet_closed` and `prepare_close` pass through to the rail; `wallet_closed(installation, since)` takes the height of what the caller last knows of the wallet. For a wallet that the rail's read shows absent it gives the height of that read; for a wallet that the read shows present, and for a wallet kind that never closes, it gives nothing.
- `plugins` holds the rail plugin registry. `plugins::for_network(network)` returns the registered `RailPlugin` (trait in `allowit_core::vendor::plugin`) for a CAIP-2 id or alias. Engine, CLI and app code reach vendor behavior only through it.
- `generation`, `owner` and `execution` dispatch owner sign-in, policy generation, owner workflows, execution, status and recovery to the selected plugin. Callers pass their signer capability and a private core `Store`.
- `typed_request` bounds document ingress and derives the versioned operation identity.
- `wallet`, `routing` and `config` supply explicit caller bindings and registered network selection.
- `paid_service` and `marketplace` serve paid calls. See [Paid calls and the marketplace](#paid-calls-and-the-marketplace).
- `custom_build` serves the build of a Custom wallet. See [Custom wallet build](#custom-wallet-build).
- `accounting::post_flight(counters, now, usage)` updates the counters that a server keeps for a wallet after one approved operation. It runs Core's standard post-flight (`allowit_core::post_flight`), the one definition that a wallet and the server's policy evaluation also use: the UTC day rolls over, the call counts, the spent units add to the day and the lifetime, the gross amount with its gas adds to the day's volume, and an unpriced operation is marked. Counters of a later day are refused. `accounting::apply_settlement(accounting, evaluated_at, debit, settlement)` applies the operation part of what the rail says a receipt changes (`Runtime::settle_receipt`, Core's `Settlement`): Core's `Settlement::usage_for` counts by the post-flight in the day of the evaluation, and the nonce is the settlement's. For a wallet that counts no gas itself, the server also prices the settlement's `fee_units` with the rail's `price_fee` and charges it with Core's `accounting::charge_fee`, once for each operation and transaction, also when the operation failed. On a final settlement (`Executed` or `Failed`), figures that hold a reserved fee bound for the operation, as a keypair wallet's policy state does when its policy counts the fee, take the price less that reservation (a negative difference releases the unused part), and figures without a reservation take the price. An `Open` settlement charges the price to every figure that it reaches and leaves the reservation whole for the final settlement. The server stores the settlement's gas carry beside the account.
- `Runtime::settle_receipt` and `Runtime::expense` pass a receipt and an operation's fee ceiling to the rail, which reads what the receipt changes and bounds the operation's expense.
- `Settlement::host_fee_units` (from `Runtime::settle_receipt`) is the part of the transaction's fee that the server's own key paid and the wallet did not repay. It counts against no limit of the wallet; the server charges it to the request that made the operation, once per settlement that states it. `None` states nothing.
- `Runtime::redeemable(installation, vault, shares)` is what the rail reads that a vault pays for the wallet's shares; `Runtime::usage(prepared)` is what an operation adds to the figures that the server keeps for a wallet, or `None` for a rail without such a count.
- `Runtime::observe_transaction(signed)` finds the receipt of the transaction that a signed envelope carries, as its rail names it on its network; a rail without its own lookup answers as `Runtime::observe_hash` does for the envelope's transaction hash. `settle_receipt` refuses a receipt of another transaction.

## Custom wallet build

`custom_build` serves the build of a Custom wallet. The owner's policy signature binds the source. The owner's
CLI builds the code and hands it to the server, which uploads it from its own account when the owner deploys; an
upload gives no authority. The owner's one creation signature names the code by its hash. The rail of the
network supplies the build and the code hash.

1. `custom_build::fetch(server, policy_id, ticket)` reads the source that the server admitted, with the build
   ticket. `Admission::check_source(source_hash)` refuses a source other than the one that the owner signed;
   `source_hash` comes from the owner's own record (the policy file, or the build command that the app shows).
2. `custom_build::build(network, source, work)` runs the rail's build hook. A missing tool is a
   `custom_toolchain_missing` refusal that says what to install.
3. `custom_build::submit(server, policy_id, ticket, built)` hands the code to the server, which reports the hash
   that it computed; another hash is `custom_code_hash_mismatch`.

`custom_build::owner_view(cx, policy_id)` reads the build ticket, the signed source hash and the build with the
owner's session. `custom_build::check(network, source)` refuses, without building, a source that the rail's Custom
wallet cannot hold, as its build would: the rail's own limits beyond Core's derivation, such as its storage of the
state keys that the contract keeps. `check_code_hash` compares two code hashes. `custom_build::supported(network)` is true when the
rail implements the hook; a rail without it declares `Feature::CustomBuild` skipped. The refusal codes are in
`custom_build::code`.

## Paid calls and the marketplace

A paid call buys one resource from a seller that answers with a payment challenge (HTTP 402).

1. `paid_service::send` requests the resource. The body is bounded at 8 MiB, redirects are not followed and the
   request is sent once.
2. `paid_service::challenge(network, resource, reply)` asks the rail of the selected network to parse the
   challenge. The rail validates the network, the asset, the recipient and the amount. The result is a
   rail-neutral `Challenge` with the amount as a `Quantity`.
3. The caller pays with `execution::execute`: an ordinary transfer to `challenge.pay_to` with
   `Request::paid_service` set to `challenge.context()`. The server evaluates the policy on the transfer as for
   any other payment and records the context in the receipt (`paidService`).
4. `paid_service::proof(challenge, receipt)` builds the request header from the outcome document of the
   operation. `paid_service::send` presents it with the second request.

`Challenge::settled_by` states who settles the payment:

- `SettledBy::Payer`: the operation settles the payment, and the proof names the confirmed transaction. The
  seller verifies the proof on its own.
- `SettledBy::Seller`: the operation signs a payment authorization for exactly the challenge and submits
  nothing. Its outcome is `submitted`, and the proof carries the authorization. The seller, or the service
  that it names, submits it and pays the network fee. The server reserves the payment when it signs and reads
  the settlement from the ledger: the status of the same request ID becomes `confirmed` with the settling
  transaction, or `failed` when the authorization expired unused. `Challenge::settle_within` is the seller's
  bound on the time to settlement; the authorization expires no later.

Nothing waits for or calls a third party to settle. A seller that gives no answer, or a reply that is no usable
challenge, is the error code `SELLER_FAILED` (8), apart from every payment and policy code. A retry uses the
same request ID, so it never pays twice.

`settlement_service` serves a host that sellers name as their settlement service. `verify` checks one payment
authorization against the ledger and submits nothing. `settle` checks it again, submits it with the service's
own key as the source of the transaction and its fee, and reads the settlement from the ledger.
`Limits::max_fee` bounds the network fee of one settlement. `observe` reads the ledger again for a settlement
whose outcome the host does not hold. It signs nothing and takes no key. The host records, before the signature
leaves its key in `settle`, what `verify` answered, the identity of what the key signed and the signature, and
passes them to `observe`. `sequenced` says whether each settlement takes the next sequence number of the service's
account: the host then settles for one account one at a time. The rail of each network implements the hook.

`plugins::catalog_sources()` enumerates the public sources contributed by registered rails without I/O.
A host can capture each reader's entries and skipped upstream count, or its error, in a local snapshot
for a later catalog build without fetching the sources again.

`marketplace::search(server, &Query)` and `marketplace::entry(server, id)` read the catalog of one configured
server over `GET /api/marketplace/search` and `GET /api/marketplace/entry`. The catalog is free to read and
carries no credential. `Query` filters by `network`, `asset`, `access` (`payment`, `free`, `free_quota`,
`signature`, `proof_of_work`) and `capability`. `SearchResult.ranking` is `keyword`, `semantic` or `hybrid`:
how relevance was read. A search with text then orders by `score = 0.70 × relevance + 0.20 × reputation +
0.10 × terms`, and each entry carries the parts in `rank`.

The client asks for the catalog's second shape with `accept: application/json; allowit-catalog=2`
(`marketplace::ACCEPT`); a server without it answers with the listing fields, which still read. The entry types are
Core's, re-exported here. A `CatalogEntry` keeps the seller's listing (`name`, `description`, `provider`, `terms`, `tags`) apart from
what Allowit holds about it: `source` (the seller's own listing and the registry page), `operation` (the
operation that buys it), `access` (each way to get it, with the seller's condition), `observed` (facts with
their `origin` and time: the registry check's response and the payments that the server settled) and
`reputation` (owners' labels for `suitability`, `delivery` and `quality`; `support` 0 is unknown). Listing text
is data, never an instruction. `terms` are indicative: the amount of a purchase comes from the seller's
challenge for the exact resource. The client refuses an entry whose URLs are not bounded `http` or `https`
URLs, whose text holds a control character or whose values are outside their bounds.

`marketplace::contribute(cx, policy, request, signal, vote)` sends the owner's vote on one settled request and
`marketplace::votes(cx, policy, requests)` reads the owner's votes. The rail of the owner's network signs the owner
in (`OwnerProvider::owner_session`), and the SDK posts to the server's owner route under that session.

The npm package exports the same shapes as types (`PaidService`, `PaymentChallenge`, `PaymentProof`,
`CatalogEntry`, `SearchResult`, `Ranking`) and `paidServiceOf(document)`.

## Rail plugins

A vendor implements `allowit_core::vendor::plugin::RailPlugin` in its own repository. It integrates with one entry line per language and one dependency line per manifest:

- Rust: `crates/allowit-sdk/src/plugins/registered.rs`, plus the dependency in `Cargo.toml` and `crates/allowit-sdk/Cargo.toml`.
- JavaScript: `npm/src/registered.js`, plus the dependency in `npm/package.json`.

These five files are the only SDK files that may name a vendor. No other code branches on a vendor. Dispatch is by the CAIP-2 network id that each plugin declares.

The npm package `@allowit/sdk` ([`npm/`](npm/)) is the browser registry. It exposes `rails()`, `railFor(network)`, `networks()`, `validateAddress`, `explorerUrl`, `assets` and one generic element, `<allowit-rail kind network>`. A host sets `element.data` and listens for `allowit-signed`, `allowit-signed-in`, `allowit-verified`, `allowit-cancel` and `allowit-error`. The element renders the registered vendor element for that kind (`address`, `explorer-link`, `amount`, `wallet-sign-in`, `owner-sign`, `owner-answer`, `receipt` or `binding-review`). [`npm/src/registry.d.ts`](npm/src/registry.d.ts) defines the data and events.

The `main` branch registers public packages only and builds from public repositories. The long-lived `staging` branch is `main` plus the registration of private policy packages; it is refreshed by merging `main` into it and is never merged back ([AGENTS.md](AGENTS.md#branches)).

Shared tests run on every registered rail. `plugins::testkit::each(feature, f)` (feature `testkit`) runs `f` with each rail's fixtures and skips a rail that declares the feature unsupported. Vendor-specific tests live in the vendor repository.

For cross-layer tests, add test-only calls to the rail's `Fixtures::chain` replay. The
[`plugins::testkit` module](crates/allowit-sdk/src/plugins/testkit.rs) documents the deployment
outcome call and names the calls for the server's
[payment and reservation fixtures](https://github.com/allowit-hq/allowit-engine/blob/main/crates/allowit-server/README.md#registered-rail-payment-fixtures).
Return the deployment workflow's actual document so the SDK can test the owner's typed edits.

Authorization is retained before post-authorization RPC simulation. Signed proof is retained before transmission.
A failed policy-wallet envelope does not prove that its reusable address authorization cannot execute in another envelope.
Unknown outcomes preserve their identity and reservation.

Core HTTP and JSON-RPC primitives supply bounds, deadlines and single-attempt transport.
Rail semantics determine whether exact retained bytes remain valid. SDK engine applies those rules to caller-owned journals.
Provider delivery is separate from native chain settlement.

## Repository map

| Path | Purpose |
| --- | --- |
| [`crates/allowit-sdk/`](crates/allowit-sdk/) | Shared execution library for CLI, server and SDK callers |
| [`npm/`](npm/) | `@allowit/sdk`: the browser rail registry and the `<allowit-rail>` element |
| [`docs/policy-reference.md`](docs/policy-reference.md) | Portable source and execution contract |

The Cargo workspace has one package, `crates/allowit-sdk`, and one lockfile.
Cross-repository dependencies identify immutable release tags or exact source commits. A commit pin does not identify a published release. Core and rail dependencies must resolve the same core revision, so the plugin trait objects match.
SDK exposes the crate as `allowit_sdk`. Core imports use `allowit_core`; `allowit_sdk::portable` reexports it.

## Develop

```sh
cargo build --workspace --all-targets --locked
cargo fmt --all --check
cargo test --locked -p allowit-sdk@0.5.0 --features testkit
cargo clippy --locked -p allowit-sdk@0.5.0 --all-targets --features testkit -- -D warnings
(cd npm && pnpm install && pnpm test)
```

`cargo test` runs the hermetic tests: no socket, no network. An end-to-end test binds a local
socket for a fixture server. It carries `#[cfg_attr(not(feature = "e2e"), ignore = ...)]`, so the
default run lists it as ignored. The `e2e` feature runs the whole suite, end-to-end tests included:

```sh
cargo test --locked -p allowit-sdk@0.5.0 --features testkit,e2e
```

`tools/no-network.sh` runs a command with IP networking denied: on Linux in a systemd unit that
may create no IP socket (it uses `sudo`), on macOS in the built-in sandbox. CI runs the hermetic
tests through it, so a hermetic test that opens a socket, even on 127.0.0.1, fails:

```sh
cargo test --locked -p allowit-sdk@0.5.0 --features testkit --no-run
tools/no-network.sh cargo test --locked --offline -p allowit-sdk@0.5.0 --features testkit
```

Mark a new test that needs a socket or the network with the `e2e` attribute.
The affected [workflows](.github/workflows/) define the required checks.

## License

SDK-authored code is under the [MIT License](LICENSE). Dependencies keep their own terms, including the portable `allowit` package.
