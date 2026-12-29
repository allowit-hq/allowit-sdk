import type {OwnerChain, OwnerIntent, OwnerStep as CoreOwnerStep, PolicyValue as ParamValue, ReviewedPolicy} from '@allowit/core';
import type {
  WalletKindId,
  WalletKindInfo,
  AssetDisplay,
  Quantity,
  Settlement,
  LimitReport,
  SettledBy,
  PaidService,
  PaymentChallenge,
  PaymentProof,
  PaymentLimit,
  WalletLimits,
  OperationReports,
} from '@allowit/core';

export type ElementKind =
  | 'address'
  | 'explorer-link'
  | 'amount'
  | 'wallet-sign-in'
  | 'owner-sign'
  | 'owner-answer'
  | 'receipt'
  | 'binding-review';
export type Feature =
  | 'transfer'
  | 'swap'
  | 'deposit'
  | 'redeem'
  | 'owner-setup'
  | 'deploy'
  | 'fund'
  | 'activate'
  | 'binding-review'
  | 'explorer-links'
  | 'update-params';
export type LinkKind = 'address' | 'tx' | 'contract';
export interface RailNetwork {
  id: string;
  label: string;
  testnet: boolean;
  aliases: readonly string[];
}
export interface AssetInfo {
  network: string;
  id: string;
  symbol: string;
  decimals: number;
  stablecoin: boolean;
  label: string;
}
/**
 * The wallet kinds, the payment values and the reports of operation, receipt, limits and wallet documents: Core's
 * contract. A document carries settlement, paidService, feeCharged, limits and paymentLimits at its top level.
 */
export type {
  WalletKindId,
  WalletKindInfo,
  AssetDisplay,
  Quantity,
  Settlement,
  LimitReport,
  SettledBy,
  PaidService,
  PaymentChallenge,
  PaymentProof,
  PaymentLimit,
  WalletLimits,
  OperationReports,
};
/**
 * The marketplace catalog: Core's contract. An entry keeps the seller's listing apart from what Allowit holds about the
 * offer: its source, its access, what Allowit observed, the owners' reputation labels and its score. `Ranking` is Core's
 * `CatalogRanking`.
 */
export type {
  IndicativeTerms,
  CatalogEntry,
  CatalogSource,
  CatalogOperation,
  CatalogAccess,
  AccessKind,
  Observation,
  CatalogRank,
  SearchResult,
  CatalogRanking as Ranking,
} from '@allowit/core';
/** The reply of `GET /api/wallet-kinds?network=<CAIP-2>`. */
export interface WalletKindsReply {
  network: string;
  kinds: WalletKindInfo[];
  /** Server close capability for each registered wallet kind on this network. */
  closesPolicyWalletInOneStep?: Partial<Record<WalletKindId, boolean>>;
}
/** The optional choice that the authoring generate and adopt requests accept at their top level. */
export interface WalletKindChoice {
  walletKind?: WalletKindId;
}
export type WalletKindRefusalCode = 'wallet_kind_unsupported' | 'wallet_kind_unknown';
/** A 400 refusal of a wallet-kind choice. `wallet_kind_unsupported` carries all three details. */
export interface WalletKindRefusal {
  code: WalletKindRefusalCode;
  walletKind: string | null;
  network: string | null;
  reason: string | null;
}
export interface ReviewProposal {
  network: string;
  revision: number;
  title: string;
  explanation: string;
  code: string;
  sourceHash: string;
  paramsHash: string;
  params: Record<string, unknown>;
}
/**
 * A missing agent key or amount is null and returns the owner to the conversation. `walletKind` is the id
 * that the owner chose in the conversation, beside the proposal, or null when the link names none. The rail
 * checks its shape only: offer it when `walletKindsFor(proposal.network)` lists it.
 */
export interface ReviewLink {
  proposal: ReviewProposal;
  workPrompt: string;
  agent: string | null;
  amount: string | null;
  walletKind: string | null;
}
export interface ReviewParamLine {
  key: string;
  label: string;
  value: string;
}
/** The owner's authenticated transport. A rejection carries the server `code` and `details`. */
export type OwnerAsk = <T>(path: string, body?: unknown) => Promise<T>;
export interface OwnerJournal {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}
export interface OwnerReceipt {
  policyId: string;
  action: string;
  status: string;
  transactionHash: string;
  ledger?: number;
}
/**
 * The settings that a wallet holds before a change of its values, as the owner reviewed them: the wallet, the
 * configuration revision that the owner reviewed (a vault's version on the network) and every installed param.
 */
export interface StoredSettings {
  readonly wallet: string;
  readonly revision: number;
  readonly params: Readonly<Record<string, ParamValue>>;
}
/** What else the host hands to the `owner-sign` element with a step, when the workflow has it. */
export interface OwnerSignData {
  /** The wallet's stored settings before a change of its values: the host passes them as `data.installed`. */
  readonly installed?: StoredSettings;
  /**
   * Prepares a fresh step in the place of the shown one, whose hash is `hash`, for the same request and with the same
   * checks. Every transaction step has it, and an approval message has none. Call it only while no wallet was asked to
   * sign a step of this request: two signed steps could both apply. The element asks for it with `allowit-renew`. A
   * signer that renewed a step resolves with `SignedOwnerStep`. A signer that ignores it works as before.
   */
  readonly renew?: (hash: string) => Promise<OwnerStep>;
}
/** The signed payload of a step and the hash of the step that was signed, as `allowit-signed` reports them. */
export interface SignedOwnerStep {
  readonly signedPayload: string;
  readonly hash: string;
}
/**
 * Shows one step in the `owner-sign` element and resolves with the exact signed payload. `intent` is what the owner
 * asked for with the step, built by the workflow from its own inputs. A policy approval gets the creation of the wallet
 * or the change of its values only on a rail whose `approval.holds` takes the installation; on a rail with Core's
 * three-argument hook it comes without one. The host passes it to the element as `data.intent`, and a rail that
 * compares a step with it refuses one that differs before the wallet opens. `data` holds what else the host passes to the
 * element (`data.installed`); a rail that reads none of it ignores it. `data.renew` is for the host itself: it is a
 * function, not data of the element. The signed text alone names the one step that was handed over; after a renewal the
 * answer names the signed step by its hash, and text alone is refused.
 */
export type OwnerSign = (step: OwnerStep, intent?: OwnerIntent, data?: OwnerSignData) => Promise<string | SignedOwnerStep>;
export interface InstallAndFundInput {
  ask: OwnerAsk;
  sign: OwnerSign;
  journal: OwnerJournal;
  key: string;
  policyId: string;
  /** The signed-in owner account. Every transaction step is compared with it; without it none is signed. */
  owner: string;
  agent: string;
  amount: string;
  /**
   * The identifier of the policy's installation, as the policy's own record names it. A rail whose wallet address
   * follows from the owner's account and this identifier signs no step on another wallet. Without it, the approval of a
   * keypair wallet states the identifier that the deployment's installation names.
   */
  installation?: string;
  /**
   * The policy that the owner reviewed: its exact source and every value, and its ordered rules and tier when the host
   * shows them. A rail whose deployment ends with an approval of the whole policy signs only this policy. `asset` is
   * the asset that the policy pays in, as the policy names it. A keypair wallet is set up to hold it, `amount` is in
   * it, and the approval must name it. Without one it is the asset of the network itself.
   */
  reviewed?: ReviewedPolicy;
  /**
   * The wallet kind that the owner reviewed. It decides the workflow, never the service's reply: whether the owner sets
   * up a wallet account (`native`) and whether a creation needs the owner's build (`custom`). A deployment reply that
   * names another kind is refused, and nothing is signed.
   */
  walletKind: WalletKindId;
  onStep: (text: string) => void;
  /**
   * Waits for the owner's build of a Custom wallet's code from the reviewed source and resolves with its code hash (64
   * lowercase hex digits). The workflow decides when a build is needed: when the service holds none
   * (`custom_build_missing`), and before the owner signs a Custom wallet's creation. It calls `build` once, and the owner
   * signs only a creation that names that code hash; another one is refused with `custom_code_hash_mismatch` and
   * nothing is signed. Without it a Custom deployment is refused with `custom_build_missing` before anything is signed.
   */
  build?: () => Promise<string>;
}
/** One typed param value: Core's `PolicyValue`, the JSON of a policy value. An integer is canonical decimal text. */
export type {ParamValue};
export interface UpdateParamsInput {
  ask: OwnerAsk;
  sign: OwnerSign;
  journal: OwnerJournal;
  /** One journal key per change: a confirmed change is never prepared or signed again under its key. */
  key: string;
  policyId: string;
  /** The signed-in owner account. A change that signs a transaction is compared with it; without it none is signed. */
  owner: string;
  /** The wallet kind and the agent's key of the installed policy, and its installation's identifier. */
  walletKind: WalletKindId;
  agent?: string;
  installation?: string;
  /** Each changed param with its complete new typed value. */
  params: Record<string, ParamValue>;
  /**
   * The configuration revision that the owner reviewed, when the host shows one. With it the workflow hands the
   * wallet's stored settings (`installed` at this revision) to the signer of each transaction step of the change.
   */
  expectedRevision?: number;
  /**
   * The installed policy that the owner reviewed: its wallet, exact source, ordered rules and every value. A rail
   * whose change is an approval of the whole policy signs only this policy with the changed params replaced. `asset`
   * is the asset that the policy pays in; without one it is the asset of the network itself. `server` is the server key
   * that the installation names: a rail that holds an approval to the wallet's installation refuses one without it.
   */
  installed?: ReviewedPolicy & {readonly wallet: string; readonly rules: unknown; readonly server?: string};
  onStep: (text: string) => void;
}
/** Typed codes of the owner workflow. `OwnerFlowFailure.code` holds one, another server code or null. */
export type OwnerFlowCode =
  | 'owner_transaction_expired'
  | 'owner_transaction_pending'
  | 'owner_transaction_settled'
  | 'owner_transaction_failed'
  | 'network_unavailable'
  | 'param_invalid'
  | 'param_out_of_range'
  | 'update_unavailable'
  | 'revision_changed'
  | 'asset_mismatch'
  | 'custom_build_missing'
  | 'custom_code_hash_mismatch'
  | 'owner_transaction_unconfirmed'
  | 'wallet_setup_required'
  | 'owner_account_unfunded'
  | 'owner_balance_low'
  | 'wallet_signing_failed';
/** The error that `installAndFund` and `updateParams` reject with. */
export interface OwnerFlowFailure extends Error {
  code: OwnerFlowCode | string | null;
  /** True when Resume can send the same saved step, or prepare a new one, without a risk of a second payment. */
  retry: boolean;
}

/**
 * The rail hooks of the owner workflows: Core's contract, which the SDK runs and each rail's `ownerChain` implements.
 */
export type {OwnerChain, OwnerIntent, OwnerIntentAction, TransactionRecord, ApprovalFields, PreparedKeypairSetup, SignedKeypairSetup, ReviewedPolicy, WalletAsset} from '@allowit/core';

export interface RailPlugin {
  /** Whether the server closes policy wallets of this kind in one owner step. */
  closesPolicyWalletInOneStep?(network: string, kind: WalletKindId): boolean;
  readonly id: string;
  readonly networks: readonly RailNetwork[];
  /** Tag names, prefixed `allowit-<id>-`. */
  readonly elements: Readonly<Partial<Record<ElementKind, string>>>;
  /** Idempotent customElements.define for this rail's elements. */
  define(): void;
  validateAddress(network: string, text: string): boolean;
  explorerUrl(network: string, kind: LinkKind, id: string): string | null;
  assets(network: string): readonly AssetInfo[];
  /** The wallet kinds this rail supports on a network. */
  walletKinds(network: string): readonly WalletKindId[];
  /** The kind that a policy, draft, profile or installation of this rail binds, or null. */
  walletKind(document: unknown): WalletKindId | null;
  nativeAsset(network: string): AssetDisplay | null;
  /** Display metadata of an asset reference, or null when the rail knows no unit for it. */
  assetDisplay(network: string, asset: string): AssetDisplay | null;
  readonly review: {
    /** The URL fragment prefix of a Review and sign link. */
    fragment: string;
    parseLink(fragment: string): ReviewLink;
    agentPrompt(link: Pick<ReviewLink, 'workPrompt' | 'proposal'>, origin: string, policyId: string, wallet: string, agent: string): string;
    /** Owner-readable lines for the params of a proposal on `network`, in the units of that network's assets. */
    paramLines(params: ReviewProposal['params'], network: string): ReviewParamLine[];
  };
  /**
   * What the SDK's owner workflows read from the network and check with its keys. The SDK holds the workflows, their
   * journal and their recovery rules. `network` is the canonical network id that the SDK resolved.
   */
  readonly ownerChain: OwnerChain;
  /**
   * True when this rail's `owner-sign` element compares every transaction step with the owner's intent (`data.intent`)
   * before the wallet opens, and signs no transaction step without it. A host offers the owner steps of a rail only
   * when the rail states this.
   */
  readonly ownerSignComparesIntent?: true;
  readonly test: {
    network: string;
    skips: Readonly<Partial<Record<Feature, string>>>;
    /** `accounts`: more valid accounts, each distinct from `address`, for a test that needs several roles. */
    fixtures: {
      address: string;
      invalidAddress: string;
      txHash: string;
      asset: string;
      accounts?: readonly string[];
      /** Server-declared close kinds by canonical network, checked against the rail crate. */
      oneStepPolicyWalletClose?: Readonly<Record<string, readonly WalletKindId[]>>;
    };
  };
}

/** Rail-neutral owner step. `payload` is opaque text that only the vendor signs and reads. */
/** One owner step, as Core defines it. */
export type OwnerStep = CoreOwnerStep;

/** `data` per element kind. */
export interface ElementData {
  address: {network: string; address: string; label?: string};
  'explorer-link': {network: string; kind: LinkKind; id: string; text?: string};
  amount: {network: string; asset: string; units: string};
  'wallet-sign-in': {network: string; message: string};
  'owner-sign': {network: string; step: OwnerStep; summary: {label: string; value: string}[]; intent?: OwnerIntent; owner?: string; installed?: StoredSettings};
  /**
   * The owner's answer to a held request: the exact owner review answer message that the wallet of `owner` signs.
   * The element shows the fields of the message.
   */
  'owner-answer': {network: string; owner: string; message: string};
  receipt: {
    network: string;
    receipt: {hash: string; status: string; fee: {native: string; charged: string}; debits: unknown[]};
  };
  'binding-review': {network: string; installation: unknown};
}

/** Events that vendor elements emit; all bubble and are composed. */
export interface RailEvents {
  'allowit-signed-in': CustomEvent<{address: string; signature: string}>;
  /**
   * `owner-sign` reports the signed payload;
   * `owner-answer` reports the message signature as base64 text, with the answer and the snapshot hash of the message.
   */
  'allowit-signed': CustomEvent<
    | {signedPayload: string; hash: string}
    | {signature: string; answer: 'allow' | 'deny'; snapshot: string}
  >;
  /**
   * `owner-sign` asks for a fresh step in the place of the one with this hash, which can expire before the wallet signs
   * it. No wallet was asked yet. The host answers in the handler with the promise of the step; without an answer the
   * element keeps its step.
   */
  'allowit-renew': CustomEvent<{hash: string; respond: (step: Promise<OwnerStep>) => void}>;
  'allowit-verified': CustomEvent<{ok: boolean; detail: string}>;
  'allowit-cancel': CustomEvent<void>;
  'allowit-error': CustomEvent<{code: string; message: string}>;
}

export function rails(): readonly RailPlugin[];
export function railFor(network: string): RailPlugin | null;
export function networks(): readonly RailNetwork[];
export function validateAddress(network: string, text: string): boolean;
export function explorerUrl(network: string, kind: LinkKind, id: string): string | null;
export function assets(network: string): readonly AssetInfo[];
export function walletKinds(): readonly WalletKindInfo[];
export function walletKind(id: unknown): WalletKindInfo | null;
export function walletKindsFor(network: string): readonly WalletKindInfo[];
/** Whether the server closes policy wallets of this kind in one owner step. */
export function closesPolicyWalletInOneStep(network: string, kind: WalletKindId, catalogue?: WalletKindsReply): boolean;
export function walletKindOf(network: string, document: unknown): WalletKindInfo | null;
export function walletKindIdOf(document: unknown): WalletKindId | null;
export function settlementOf(document: unknown): Settlement | null;
export function feeChargedOf(document: unknown): Quantity | null;
export function paidServiceOf(document: unknown): PaidService | null;
export function limitsOf(document: unknown): LimitReport[] | null;
export function paymentLimitsOf(document: unknown): PaymentLimit[] | null;
export function walletKindRefusal(error: unknown): WalletKindRefusal | null;
export function nativeAsset(network: string): AssetDisplay | null;
export function assetDisplay(network: string, asset: string): AssetDisplay | null;
export function formatUnits(units: string | bigint | number, decimals: number): string;
export function formatAmount(network: string, asset: string | AssetDisplay, units: string | bigint | number): string;
export function parseReviewLink(fragment: string): ReviewLink;
export function reviewAgentPrompt(link: ReviewLink, origin: string, policyId: string, wallet: string, agent: string): string;
export function reviewParamLines(network: string, params: ReviewProposal['params']): ReviewParamLine[];
export function installAndFund(network: string, input: InstallAndFundInput): Promise<{wallet: string; receipts: OwnerReceipt[]}>;
/**
 * Change installed params on an active wallet with one owner signature, or with several on a rail that first stages the new values. `done` is true when the change is
 * confirmed; `receipts` is empty when an earlier run under the same journal key confirmed it. On a rail whose
 * transaction does not hold the new values the owner first signs steps with the action `stage_params`, each for the
 * same change; `receipts` names them before the update.
 */
export function updateParams(network: string, input: UpdateParamsInput): Promise<{receipts: OwnerReceipt[]; done: boolean}>;

/** The error that `installAndFund` and `updateParams` reject with. */
export class OwnerFlowError extends Error implements OwnerFlowFailure {
  constructor(message: string, code: string | null, retry: boolean, cause?: unknown);
  code: OwnerFlowCode | string | null;
  retry: boolean;
}
/** The journal key that keeps the signed bytes of an expired step after the journal drops it. */
export function ownerArchiveKey(key: string, hash: string): string;
export const OWNER_TRANSACTION_EXPIRED: 'owner_transaction_expired';
export const OWNER_TRANSACTION_PENDING: 'owner_transaction_pending';
export const OWNER_TRANSACTION_SETTLED: 'owner_transaction_settled';
export const OWNER_TRANSACTION_FAILED: 'owner_transaction_failed';
export const NETWORK_UNAVAILABLE: 'network_unavailable';
export const PARAM_INVALID: 'param_invalid';
export const PARAM_OUT_OF_RANGE: 'param_out_of_range';
export const UPDATE_UNAVAILABLE: 'update_unavailable';
export const REVISION_CHANGED: 'revision_changed';
export const UPDATE_PARAMS: 'update_params';
export const STAGE_PARAMS: 'stage_params';
export const ASSET_MISMATCH: 'asset_mismatch';
export const WALLET_SETUP_REQUIRED: 'wallet_setup_required';
export const OWNER_TRANSACTION_UNCONFIRMED: 'owner_transaction_unconfirmed';
export const OWNER_ACCOUNT_UNFUNDED: 'owner_account_unfunded';
export const OWNER_BALANCE_LOW: 'owner_balance_low';
export const WALLET_SIGNING_FAILED: 'wallet_signing_failed';
export const SET_UP_WALLET: 'set_up_wallet';
export const APPROVE_POLICY: 'approve_policy';
export const CUSTOM_BUILD_MISSING: 'custom_build_missing';
export const CUSTOM_CODE_HASH_MISMATCH: 'custom_code_hash_mismatch';

export class AllowitRail extends HTMLElement {
  data: ElementData[ElementKind] | undefined;
}
export function defineElements(): void;

declare global {
  interface HTMLElementTagNameMap {
    'allowit-rail': AllowitRail;
  }
}
