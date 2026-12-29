// A host's view of the SDK types. The owner workflows' rail hooks, the catalog and the param values are Core's contract.
import type {OwnerChain, OwnerIntent, OwnerStep, TransactionRecord, RailPlugin, InstallAndFundInput, UpdateParamsInput, ElementData, RailEvents} from '../src/registry.js';
import type {CatalogEntry, SearchResult, Ranking, ParamValue, AccessKind} from '../src/registry.js';
import type {Quantity, Settlement, LimitReport, PaidService, PaymentChallenge, PaymentProof, WalletKindInfo} from '../src/registry.js';
import type {WalletKindId, AssetDisplay, PaymentLimit, WalletLimits, OperationReports} from '../src/registry.js';
import type * as Core from '@allowit/core';
import {closesPolicyWalletInOneStep, installAndFund, rails, OwnerFlowError} from '../src/registry.js';

const step: OwnerStep = {action: 'fund', payload: 'p', hash: 'ab'.repeat(32), expiresAt: 1};
const record: TransactionRecord = {hash: step.hash, ledger: 7, successful: true};
const chain: OwnerChain = {transaction: async () => record, expiredRecord: async () => null};
const plugin: RailPlugin | undefined = rails()[0];
const closes: boolean = closesPolicyWalletInOneStep('fixture:network', 'simple', {network: 'fixture:network', kinds: []});
const hooks: OwnerChain | undefined = plugin?.ownerChain;
const input: Omit<InstallAndFundInput, 'ask' | 'sign' | 'journal'> = {key: 'k', policyId: 'p', owner: 'o', agent: 'a', amount: '5', walletKind: 'custom', onStep() {}};
// @ts-expect-error The workflow takes the wallet kind that the owner reviewed.
const unreviewed: Omit<InstallAndFundInput, 'ask' | 'sign' | 'journal'> = {key: 'k', policyId: 'p', owner: 'o', agent: 'a', amount: '5', onStep() {}};
// @ts-expect-error The workflow takes the signed-in owner: every transaction step is compared with the owner's request.
const ownerless: Omit<InstallAndFundInput, 'ask' | 'sign' | 'journal'> = {key: 'k', policyId: 'p', agent: 'a', amount: '5', walletKind: 'custom', onStep() {}};
// The signer takes each step with what the owner asked for, in Core's type, and the element takes it as `intent`.
const ownerIntent: Core.OwnerIntent = {action: 'create_wallet', owner: 'o', walletKind: 'custom', reviewed: {source: 's', params: {}}, agent: 'a', amount: '5'};
const signing: InstallAndFundInput['sign'] = async (_step, intent) => intent?.action ?? 'message';
const sameIntent: Same<OwnerIntent, Core.OwnerIntent> = true;
const signData: ElementData['owner-sign'] = {network: 'n', step, summary: [], intent: ownerIntent, owner: 'o'};
// With a change of values the signer also gets the wallet's stored settings, which the element takes as `installed`.
const settled: UpdateParamsInput['sign'] = async (_step, _intent, data) => String(data?.installed?.revision ?? 'none');
const settingsData: ElementData['owner-sign'] = {...signData, installed: {wallet: 'w', revision: 4, params: {payment_limit: {Int: '1'}}}};
// A host that renews a step answers with the hash of the signed one; a host that renews nothing answers with the text.
const renewed: InstallAndFundInput['sign'] = async (first, _intent, data) => {
  const fresh: OwnerStep = data?.renew ? await data.renew(first.hash) : first;
  return {signedPayload: 'signed', hash: fresh.hash};
};
const renewal = (event: RailEvents['allowit-renew'], renew: (hash: string) => Promise<OwnerStep>) => event.detail.respond(renew(event.detail.hash));
// @ts-expect-error A signed step names its hash.
const unnamed: InstallAndFundInput['sign'] = async () => ({signedPayload: 'signed'});
void [renewed, renewal, unnamed];
void [ownerless, signing, sameIntent, signData, settled, settingsData];
// Core's reviewed policy, with an asset that a host leaves explicitly undefined, is the reviewed input of both workflows.
const reviewedPolicy: Core.ReviewedPolicy = {source: 's', params: {}, asset: undefined};
const reviewedInput: Omit<InstallAndFundInput, 'ask' | 'sign' | 'journal'> = {...input, reviewed: reviewedPolicy};
const installedInput: UpdateParamsInput['installed'] = {wallet: 'w', source: 's', rules: [], params: {}, asset: undefined};
void reviewedInput;
void installedInput;
// @ts-expect-error A transaction record states whether it succeeded.
const unclear: TransactionRecord = {hash: step.hash, ledger: 7};

// The SDK names Core's catalog and value types; it declares no copy of them.
// Exact equality: a copy with other readonly or optional fields is not the same type.
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const sameTypes: [
  Same<CatalogEntry, Core.CatalogEntry>,
  Same<SearchResult, Core.SearchResult>,
  Same<Ranking, Core.CatalogRanking>,
  Same<ParamValue, Core.PolicyValue>,
  Same<AccessKind, Core.AccessKind>,
  Same<Quantity, Core.Quantity>,
  Same<AssetDisplay, Core.AssetDisplay>,
  Same<Settlement, Core.Settlement>,
  Same<LimitReport, Core.LimitReport>,
  Same<PaidService, Core.PaidService>,
  Same<PaymentChallenge, Core.PaymentChallenge>,
  Same<PaymentProof, Core.PaymentProof>,
  Same<WalletKindId, Core.WalletKindId>,
  Same<WalletKindInfo, Core.WalletKindInfo>,
  Same<PaymentLimit, Core.PaymentLimit>,
  Same<WalletLimits, Core.WalletLimits>,
  Same<OperationReports, Core.OperationReports>,
] = [true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true];
// The owner workflows take Core's reviewed policy. The installed policy is the same type with its wallet and the server
// of its installation, and its rules are required: a field that Core adds or changes reaches both inputs.
type Reviewed = NonNullable<InstallAndFundInput['reviewed']>;
type Installed = NonNullable<UpdateParamsInput['installed']>;
const reviewedTypes: [
  Same<Reviewed, Core.ReviewedPolicy>,
  Same<keyof Installed, keyof Core.ReviewedPolicy | 'wallet' | 'server'>,
  Same<Omit<Installed, 'wallet' | 'rules' | 'server'>, Omit<Core.ReviewedPolicy, 'rules'>>,
  Same<Pick<Installed, 'rules'>, Required<Pick<Core.ReviewedPolicy, 'rules'>>>,
  Same<Pick<Installed, 'wallet'>, {readonly wallet: string}>,
  Same<Pick<Installed, 'server'>, {readonly server?: string}>,
] = [true, true, true, true, true, true];
// @ts-expect-error An installed policy names its rules.
const noRules: Installed = {wallet: 'w', source: 's', params: {}};
// A document's reports, all Core's types.
const five: Quantity = {units: '50000000', asset: {symbol: 'XYZ', decimals: 7, name: 'XYZ', native: true}, text: '5 XYZ'};
const limit: PaymentLimit = {param: 'payment_limit', limit: five};
const reports: OperationReports = {
  settlement: {height: 12, fee: five, amount: null},
  paidService: {resource: 'https://seller.example/r', payTo: 'G', amount: '100000', asset: 'native', settledBy: 'seller'},
  limits: [{param: 'daily_spending_limit', limit: five, spent: five, remaining: five}],
  paymentLimits: [limit],
};
const access: AccessKind = 'proof_of_work';
const page: SearchResult = {
  entries: [{
    id: 'e', name: 'n', description: '', provider: 'p', resource: 'https://seller.example/r', methods: ['GET'],
    networks: [], assets: [], tags: [], access: [{kind: access, detail: 'one hash'}],
    observed: [{fact: 'response', origin: 'registry', at: '2026-11-18T00:00:00Z', status: 402}],
    rank: {score: 0.7, relevance: 1, reputation: 0, terms: 0},
  }],
  ranking: 'hybrid',
  catalog: 'h',
};
const value: ParamValue = {List: [{Int: '5'}, {Addr: 'a'}]};
// @ts-expect-error A policy value holds exactly one storage tag.
const twoTags: ParamValue = {Int: '5', Bool: true};
void [chain, hooks, input, unclear, installAndFund, OwnerFlowError, sameTypes, reviewedTypes, noRules, page, value, twoTags, reports];
