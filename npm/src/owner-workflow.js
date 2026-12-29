/**
 * The owner workflows of every rail: install the reviewed policy wallet and fund it, and change installed params on an
 * active wallet. The host supplies its authenticated transport, the signing of one step and a journal. This module holds
 * the rules for a saved signed step, for the journal and for the typed replies of the service. The rail of the network
 * supplies what only it can read or check, through its `ownerChain` hooks: the network's record of a transaction, the
 * record of an expired signed step, the setup of a keypair wallet and the approval of a keypair wallet's policy.
 */
import KINDS from './wallet-kinds.js';

/** Typed codes of a refused `native/owner/submit`. The reply body is `{error, code, details}`. */
export const OWNER_TRANSACTION_EXPIRED = 'owner_transaction_expired';
/** The service called a signed step expired, and the network did not confirm whether it applied: resume checks it again. */
export const OWNER_TRANSACTION_UNCONFIRMED = 'owner_transaction_unconfirmed';
export const OWNER_TRANSACTION_PENDING = 'owner_transaction_pending';
export const OWNER_TRANSACTION_SETTLED = 'owner_transaction_settled';
/** The transaction is in a ledger and failed. `details.ledger` names that ledger. */
export const OWNER_TRANSACTION_FAILED = 'owner_transaction_failed';
/** HTTP 503 with `details.retry = "same_request_id"`: the service sent nothing. */
export const NETWORK_UNAVAILABLE = 'network_unavailable';
/** Typed codes of a refused params update. `details.param` names the param of a refused value. */
export const PARAM_INVALID = 'param_invalid';
export const PARAM_OUT_OF_RANGE = 'param_out_of_range';
/** The policy is not active, or its wallet kind takes no owner-signed update. */
export const UPDATE_UNAVAILABLE = 'update_unavailable';
/** The wallet is at another configuration revision than the update expects. */
export const REVISION_CHANGED = 'revision_changed';
/** The action name of the owner step of a params update. */
export const UPDATE_PARAMS = 'update_params';
/**
 * The action name of an owner step that a rail prepares before a params update whose new values do not fit one of its
 * transactions: the step stages a part of the values and changes nothing that the wallet enforces.
 */
export const STAGE_PARAMS = 'stage_params';
/**
 * The most rounds of one deployment, each a preparation and at most one owner step: the wallet creation, which funds
 * it, a lifetime renewal and the reply that names the installed wallet. A Custom wallet's creation can take several
 * owner transactions on a rail whose transaction does not hold it, so its deployment has more rounds.
 */
const DEPLOY_ROUNDS = 4, CUSTOM_DEPLOY_ROUNDS = 10;
/** The most steps that stage values before one params update. */
const STAGE_STEPS = 8;
/** The rail's refusal of saved setup bytes of another asset than the reviewed policy's: Core's `keypairSetup.checkAsset`. */
export const ASSET_MISMATCH = 'asset_mismatch';
/** The service's refusal of a deployment whose keypair wallet needs its setup first. */
export const WALLET_SETUP_REQUIRED = 'wallet_setup_required';
/**
 * A rail's refusal of a keypair wallet's setup before any signature: the network holds no account for the owner's
 * address, or the owner's account cannot pay for the setup. The rail's message says what the owner does next.
 */
export const OWNER_ACCOUNT_UNFUNDED = 'owner_account_unfunded';
export const OWNER_BALANCE_LOW = 'owner_balance_low';
/** The owner's wallet returned no signature of the owner account for the step. */
export const WALLET_SIGNING_FAILED = 'wallet_signing_failed';
/** The service holds no build of a Custom wallet's code, or the host gave the workflow no way to wait for one. */
export const CUSTOM_BUILD_MISSING = 'custom_build_missing';
/** A Custom wallet's creation names other code than the owner's build. */
export const CUSTOM_CODE_HASH_MISMATCH = 'custom_code_hash_mismatch';
/** The wallet kinds that an owner reviews, as Core describes them. */
const WALLET_KINDS = KINDS.map(kind => kind.id);
/** Receipt labels of a keypair wallet's setup and of the owner's approval of its policy. */
export const SET_UP_WALLET = 'set_up_wallet';
export const APPROVE_POLICY = 'approve_policy';

/** An owner workflow failure with the typed server code, when the service sent one. */
export class OwnerFlowError extends Error {
  constructor(message, code, retry, cause) {
    super(message, {cause});
    this.name = 'OwnerFlowError';
    /** The typed server code, or null. */
    this.code = code;
    /** True when the same saved step can be sent again without a new signature. */
    this.retry = retry;
  }
}

const HASH = /^[0-9a-f]{64}$/;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The rail-neutral step of a reply. The server reports its hash as `transactionHash`. */
function stepOf(step) {
  if (!step || typeof step.action !== 'string' || typeof step.payload !== 'string' || typeof step.expiresAt !== 'number') return null;
  const hash = typeof step.hash === 'string' ? step.hash : step.transactionHash;
  return typeof hash === 'string' && HASH.test(hash)
    ? {action: step.action, payload: step.payload, hash, expiresAt: step.expiresAt, ...(step.explorer ? {explorer: step.explorer} : {})} : null;
}
const installedWallet = reply => reply.installed ? reply.installation?.wallet ?? reply.wallet : undefined;

/** The key that keeps the signed bytes of an expired step after the journal drops it. */
export function ownerArchiveKey(key, hash) {
  return `${key}:expired:${hash}`;
}

const unverified = () => new OwnerFlowError('The network record of the signed step could not be checked. It stays saved; resume to check it again.', null, true);
const unchecked = () => new OwnerFlowError('The network did not confirm whether the signed step applied. It stays saved; resume to check it again.', OWNER_TRANSACTION_UNCONFIRMED, true);

/**
 * The ledger in which the network holds this transaction as successful. The service's word alone never clears a signed
 * step or records a funding. History can trail the network by a few seconds, so a missing record is read again.
 */
async function settledLedger(chain, network, step, ledger, pause) {
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, pause));
    const record = await chain.transaction(network, step.hash).catch(() => null);
    if (record === 'missing') continue;
    if (!object(record) || record.hash !== step.hash || record.successful !== true || !Number.isSafeInteger(record.ledger)
      || record.ledger <= 0 || ledger !== undefined && record.ledger !== ledger) break;
    return record.ledger;
  }
  throw unverified();
}

/** True when the network holds this transaction as failed in the ledger that the service named. */
async function failedOnChain(chain, network, step, ledger) {
  if (!Number.isSafeInteger(ledger)) return false;
  const record = await chain.transaction(network, step.hash).catch(() => null);
  return object(record) && record.hash === step.hash && record.ledger === ledger && record.successful === false;
}

/** The most bytes of a message signature that the workflow keeps. The rail decides the exact shape. */
const MAX_SIGNATURE_BYTES = 1024;
/** True for a list of bytes that can hold a message signature; the rail's `signedBy` checks the signature itself. */
const signatureShaped = bytes => Array.isArray(bytes) && bytes.length > 0 && bytes.length <= MAX_SIGNATURE_BYTES
  && bytes.every(b => Number.isInteger(b) && b >= 0 && b <= 255);
/** The bytes of a wallet's message signature, which the wallet returns as base64 text. */
function signatureBytes(signature) {
  let bytes = [];
  try {
    bytes = typeof signature === 'string' ? Array.from(atob(signature), c => c.charCodeAt(0)) : [];
  } catch { /* refused below */ }
  if (!signatureShaped(bytes)) throw new OwnerFlowError('Your wallet did not return a message signature.', null, false);
  return bytes;
}

const stepExpired = () => new OwnerFlowError('The prepared owner step already expired. Resume to prepare a new one.', null, true);
/**
 * Hands one transaction step to the signer and returns `{signedPayload, offer}`: what the signer returned and the offer
 * whose step was signed. An offer is an object with a `step`. `first` is the prepared one.
 *
 * A step lives for a short time. The signer gets `data.renew(hash)`, which resolves with a fresh step for the same
 * request: `again` prepares it with every check of the first one. `hash` names the step that the signer shows now. The
 * signer renews a step only while no wallet was asked to sign one: this workflow cannot see that moment. Once the
 * signer answered, nothing is renewed.
 *
 * The answer is `{signedPayload, hash}`, where `hash` names the signed step, or the signed text alone from a signer that
 * renewed nothing. Text alone after a renewal does not say which step was signed, so it is refused, as is the hash of a
 * step that was not offered: the journal would keep the bytes of one transaction under the hash of another.
 */
async function signOffer(sign, first, intent, data, again, onStep, prompt = `Sign ${first.step.action.replace(/_/g, ' ')} in your wallet…`) {
  const offers = new Map([[first.step.hash, first]]);
  let latest = first, renewing = null, answered = false;
  const unshown = () => new OwnerFlowError('The step to renew is not the step that is shown.', null, false);
  const renewal = async () => {
    try {
      const next = await again();
      if (answered) throw unshown();
      if (next.step.action !== first.step.action) throw new OwnerFlowError('The service prepared another step. Resume to review it.', null, true);
      if (next.step.expiresAt <= Math.floor(Date.now() / 1000)) throw stepExpired();
      offers.set(next.step.hash, next);
      latest = next;
      return next.step;
    } finally {
      renewing = null;
      if (!answered) onStep(prompt);
    }
  };
  const renew = async hash => {
    if (answered || hash !== latest.step.hash) throw unshown();
    // A second request for the same step gets the renewal that already runs.
    return renewing ??= renewal();
  };
  onStep(prompt);
  let answer;
  try {
    answer = await sign(first.step, intent, {...data, renew});
  } finally {
    answered = true;
  }
  if (!object(answer)) {
    if (offers.size > 1) throw new OwnerFlowError('The signer did not say which step your wallet signed. Its bytes stay unsent; prepare the step again.', null, false);
    return {signedPayload: answer, offer: latest};
  }
  const offer = offers.get(answer.hash);
  if (!offer) throw new OwnerFlowError('The wallet signed another step than the prepared one. Its bytes stay unsent; prepare the step again.', null, false);
  return {signedPayload: answer.signedPayload, offer};
}

/** Workflows that run in this page, by journal key. */
const running = new Set();
const busy = () => new OwnerFlowError('This wallet setup is already running in this or another tab.', null, true);

/** The inputs that a saved step and a completion marker belong to: the wallet setup or one params update. */
const FIELDS = ['policyId', 'agent', 'amount', 'asset', 'update'];
const changed = identity => new OwnerFlowError('update' in identity
  ? 'The saved signed step belongs to another change. It stays saved; resume that change first.'
  : 'Use the agent key, amount and asset of the original wallet setup. The saved signed step stays saved.', null, false);
/** True when a saved value names exactly these inputs. */
function sameInputs(value, identity) {
  const named = FIELDS.filter(field => value[field] !== undefined);
  return named.length === Object.keys(identity).length && named.every(field => value[field] === identity[field]);
}

/**
 * A copy of the asset of a reviewed policy, taken before the workflow's first await: a host that changes its object
 * later changes nothing that this run signs, checks or registers. Null when the policy names none. The workflow
 * carries the asset to the rail and never reads it.
 */
const carried = asset => asset === undefined || asset === null ? null : {symbol: asset.symbol, issuer: asset.issuer};

/**
 * The typed code of a rail's refusal: its `code`, when it has the form of a code of the error catalogue; otherwise
 * null. A rail's error object can hold a getter, so a read that throws names nothing.
 */
function typedCode(cause) {
  try {
    const code = cause?.code;
    return typeof code === 'string' && /^[a-z][a-z0-9_]{2,63}$/.test(code) ? code : null;
  } catch {
    return null;
  }
}

/**
 * Asks the rail whether a keypair wallet's bytes move `asset`, the carried asset of the reviewed policy: signed setup
 * bytes, or the funding step that the service prepared. The rail reads and compares the asset. Its refusal reaches the
 * host with the rail's typed code; a saved setup stays saved. A rail without the check cannot
 * confirm either. `installation` is the installation of the wallet (its wallet, agent and server) for a funding step,
 * which the rail holds the step to; a rail that reads only the asset ignores it.
 */
async function checkAsset(setup, payload, network, asset, installation) {
  if (typeof setup?.checkAsset !== 'function')
    throw new OwnerFlowError('This network cannot check the asset of the wallet\'s transaction. A saved setup stays saved.', ASSET_MISMATCH, false);
  try {
    await (installation === undefined ? setup.checkAsset(payload, network, asset) : setup.checkAsset(payload, network, asset, installation));
  } catch (cause) {
    const code = object(cause) && typeof cause.code === 'string' ? cause.code : ASSET_MISMATCH;
    throw new OwnerFlowError(cause instanceof Error && cause.message ? cause.message : 'The wallet\'s transaction moves another asset than this policy.', code, false, cause);
  }
}

/** A decimal amount without leading zeros and without trailing zeros of its fraction, or null for any other text. */
function plainDecimal(text) {
  const match = typeof text === 'string' ? /^([0-9]+)(?:\.([0-9]+))?$/.exec(text) : null;
  if (!match) return null;
  const whole = match[1].replace(/^0+(?=[0-9])/, ''), fraction = (match[2] ?? '').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}
/**
 * True when signed setup bytes fund the wallet with `amount`. A rail that reads the amount from the bytes states it,
 * and then the bytes decide: the amount that the journal saved beside them is unsigned. A rail that states none
 * leaves the saved amount as the only record.
 */
function sameAmount(signed, amount) {
  if (signed.amount === undefined) return true;
  const stated = plainDecimal(signed.amount);
  return stated !== null && stated === plainDecimal(amount);
}

/**
 * Reads a retained signed setup of a keypair wallet when the service reports it installed. The setup as the rail reads
 * its signed bytes when it created `wallet` for this agent with this funding amount: the server registers a wallet only
 * after the network confirmed its setup, so that setup funded it. Null when nothing is retained. Any other retained
 * setup stays saved and is refused: it names other inputs, and funding again under them could move the owner's funds
 * twice.
 */
async function retainedSetup(chain, raw, network, wallet, identity, asset) {
  if (raw === null) return null;
  let value;
  try {
    value = JSON.parse(raw);
  } catch { /* refused below */ }
  const setup = object(value) && typeof value.signedPayload === 'string' ? chain.keypairSetup?.read(value.signedPayload, network) : null;
  if (!object(value) || !setup || setup.wallet !== wallet || value.agent !== identity.agent || setup.agent !== identity.agent
    || value.amount !== identity.amount || !sameAmount(setup, identity.amount))
    throw changed(identity);
  await checkAsset(chain.keypairSetup, value.signedPayload, network, asset);
  return setup;
}

/**
 * The server of the keypair wallet `wallet` that a setup under this journal key named, or undefined. The record outlives
 * the signed setup, so a run that stops after the registration and before the owner's approval resumes with the server
 * that the owner set the wallet up with, also when the service's deployment reply names none.
 */
function setUpServer(journal, key, {policyId, agent, wallet}) {
  let value;
  try {
    value = JSON.parse(journal.get(key) ?? 'null');
  } catch { /* no record */ }
  return object(value) && value.policyId === policyId && value.agent === agent && value.wallet === wallet && typeof value.server === 'string'
    ? value.server : undefined;
}

/**
 * Sets up the account of a keypair wallet: one transaction that the owner's wallet signs. The rail builds it, and its
 * `complete` adds the new account's own signature. The signed bytes are saved under `key` before they are sent, and they
 * stay saved after the network confirms them: the caller removes them once the server has registered the wallet, so a
 * run that stops in between names the same account again.
 *
 * A saved setup is settled first. It is done when the network holds it as successful. It is sent again while its own
 * time bound lasts. It is dropped only when the network holds it as failed, or proves past its time bound that it never
 * applied; then a new setup is prepared, so one run never creates two wallets. Any unclear answer keeps it saved.
 *
 * `asset` is the carried asset of the reviewed policy, which the wallet holds; the rail builds the setup for it, and
 * `amount` is in it. On a resume the rail confirms that the saved bytes set it up, so the registration names the asset
 * of the signed setup. A saved setup of another asset stays saved and is refused.
 */
async function setUpKeypairWallet(setup, chain, {network, owner, agent, server, amount, asset, sign, intent, onStep, journal, key}) {
  const pending = cause => new OwnerFlowError('The network did not confirm the wallet setup. The signed setup stays saved: resume to check it. Nothing is signed twice.', null, true, cause);
  const unreadable = () => new OwnerFlowError('The saved signed wallet setup is unreadable. It stays saved.', null, false);
  const done = (wallet, hash, ledger) => ({wallet, transactionHash: hash, ledger, configuration: setup.configuration(network, wallet, owner, agent, server, asset)});
  const raw = journal.get(key);
  if (raw !== null) {
    let saved;
    try {
      saved = JSON.parse(raw);
    } catch { /* refused below */ }
    if (!object(saved) || typeof saved.hash !== 'string' || !HASH.test(saved.hash) || typeof saved.signedPayload !== 'string')
      throw unreadable();
    if (saved.owner !== owner || saved.agent !== agent || saved.server !== server || saved.amount !== amount)
      throw new OwnerFlowError('A signed wallet setup with another agent key or amount is saved. It stays saved; use the agent key and amount of that setup.', null, false);
    onStep('Checking the saved wallet setup…');
    // The saved bytes decide: their hash, the account that they create and their own time bound.
    const signed = setup.read(saved.signedPayload, network);
    if (!object(signed) || signed.hash !== saved.hash || signed.owner !== owner || signed.agent !== agent || signed.server !== server
      || !Number.isSafeInteger(signed.validUntil))
      throw unreadable();
    // The signed bytes state the amount that they fund, when the rail reads it. They decide, not the saved amount.
    if (!sameAmount(signed, amount))
      throw new OwnerFlowError('A signed wallet setup with another agent key or amount is saved. It stays saved; use the agent key and amount of that setup.', null, false);
    // The rail checks that the signed bytes set up the asset of the reviewed policy; a setup of another asset is kept.
    await checkAsset(setup, saved.signedPayload, network, asset);
    const record = await chain.transaction(network, saved.hash).catch(() => null);
    if (object(record)) {
      // Only the record of this exact transaction settles it: successful, or failed in a ledger.
      if (record.hash !== saved.hash || !Number.isSafeInteger(record.ledger) || record.ledger <= 0) throw pending();
      if (record.successful === true) return done(signed.wallet, saved.hash, record.ledger);
      if (record.successful !== false) throw pending();
      // The network holds the setup as failed: it used its sequence, created nothing and can never apply.
    } else if (record !== 'missing') throw pending();
    else if (signed.validUntil >= Math.floor(Date.now() / 1000)) {
      // The same signed bytes go again while their time bound lasts.
      const ledger = await setup.send(network, saved.signedPayload, saved.hash).catch(() => null);
      if (!Number.isSafeInteger(ledger)) throw pending();
      return done(signed.wallet, saved.hash, ledger);
    } else {
      // Past its time bound a missing record proves nothing: history can lack an applied setup.
      const expired = await chain.expiredRecord(network, saved.hash, saved.signedPayload).catch(cause => {throw pending(cause);});
      if (expired) return done(signed.wallet, saved.hash, expired.ledger);
    }
    journal.remove(key);
  }
  // A rail that sets up keypair wallets without checking their asset cannot set one up: nothing is prepared.
  if (typeof setup.checkAsset !== 'function')
    throw new OwnerFlowError('This network cannot check the asset of a wallet setup.', ASSET_MISMATCH, false);
  onStep('Preparing the wallet…');
  // A rail's typed refusal of the setup, such as an owner account without funds, keeps its code and its own text.
  const failed = cause => new OwnerFlowError(cause instanceof Error && cause.message ? cause.message : 'The wallet account could not be set up.', typedCode(cause), false, cause);
  /** One prepared setup. Its `complete` takes only the signature of its own step. */
  const prepare = async () => {
    const prepared = await setup.prepare({network, owner, agent, server, amount, asset}).catch(cause => {throw failed(cause);});
    const step = stepOf(prepared?.step);
    if (!object(prepared) || !step || typeof prepared.wallet !== 'string' || typeof prepared.complete !== 'function') throw failed();
    return {step, prepared};
  };
  const {signedPayload: ownerSigned, offer: {step, prepared}} = await signOffer(sign, await prepare(), intent, undefined, () => {
    onStep('Preparing the wallet…');
    return prepare();
  }, onStep, 'Sign the wallet setup in your wallet…');
  let signedPayload;
  try {
    signedPayload = prepared.complete(ownerSigned);
  } catch (cause) {
    throw failed(cause);
  }
  // The setup funds the wallet, and no funding step follows it: the signed bytes must move the amount of the request
  // when the rail reads it from them. Bytes that move another amount, or none, are neither saved nor sent.
  const signedSetup = setup.read(signedPayload, network);
  if (!object(signedSetup) || !sameAmount(signedSetup, amount))
    throw new OwnerFlowError('The signed wallet setup does not move the amount of your request into the wallet. It stays unsent; prepare the setup again.', null, false);
  // The rail reads the signed bytes: a setup of another asset is neither saved nor sent, so it moves nothing.
  await checkAsset(setup, signedPayload, network, asset);
  // The signed bytes are saved before they leave: an unknown result is settled from them, never signed again.
  journal.set(key, JSON.stringify({hash: step.hash, signedPayload, owner, agent, server, amount}));
  onStep('Waiting for the network to confirm…');
  const ledger = await setup.send(network, signedPayload, step.hash).catch(() => null);
  if (!Number.isSafeInteger(ledger)) throw pending();
  return done(prepared.wallet, step.hash, ledger);
}

/** A signed approval of a keypair wallet's new values, saved before it is sent. */
function savedApproval(journal, key, identity) {
  const raw = journal.get(key);
  if (raw === null) return null;
  let value;
  try {
    value = JSON.parse(raw);
  } catch { /* refused below */ }
  if (!object(value) || typeof value.message !== 'string' || typeof value.signer !== 'string' || !signatureShaped(value.signature))
    throw new OwnerFlowError('The saved signed approval is unreadable. It stays saved; contact support before signing again.', null, false);
  if (!sameInputs(value, identity)) throw changed(identity);
  return value;
}

/**
 * The journal version of a signed step that this workflow saves. A wallet creation saved under it also funds the wallet;
 * a creation saved without it, by an earlier version, created the wallet alone, and the funding still follows.
 */
const STEP_VERSION = 2;
function saved(journal, key, identity) {
  const raw = journal.get(key);
  if (raw === null) return null;
  let value;
  try {
    value = JSON.parse(raw);
  } catch { /* fall through */ }
  const step = object(value) ? stepOf(value.step) : null;
  if (!object(value) || !step || typeof value.signedPayload !== 'string' || !value.signedPayload)
    throw new OwnerFlowError('The saved signed step is unreadable. It stays saved; contact support before signing again.', null, false);
  if (!sameInputs(value, identity)) throw changed(identity);
  return {step, signedPayload: value.signedPayload, meta: {current: value.version === STEP_VERSION, ...(object(value.installation) ? {installation: value.installation} : {})}};
}

/** True when the funding or the update of these inputs is confirmed. A marker of other inputs is refused. */
function funded(journal, fundedKey, identity) {
  const raw = journal.get(fundedKey);
  if (raw === null) return false;
  let value;
  try {
    value = JSON.parse(raw);
  } catch { /* fall through */ }
  if (!object(value) || !sameInputs(value, identity)) throw changed(identity);
  return true;
}

/** Run `work` alone for this journal key: in this page, and where the browser has Web Locks in every tab. */
async function exclusive(key, work) {
  const name = `allowit.owner-flow:${key}`;
  if (running.has(name)) throw busy();
  running.add(name);
  try {
    const locks = globalThis.navigator?.locks;
    if (!locks) return await work();
    return await locks.request(name, {ifAvailable: true}, async lock => {
      if (!lock) throw busy();
      return work();
    });
  } finally {
    running.delete(name);
  }
}

/**
 * Install the reviewed policy wallet, then fund it. The service prepares each owner step and the host signs it. Signed
 * bytes enter the journal before they are sent, so a reload sends the same signature and never signs a step twice. A
 * saved step is settled first:
 * - confirmed, or `owner_transaction_settled` for the same hash: the step is done once the network holds that successful
 *   transaction. Until then it stays saved and the error has `retry` set;
 * - `owner_transaction_expired`: the network decides. When the transaction applied before its time bound, the step is
 *   done. When the network proves that it never applied, its signed bytes move to the archive key and the owner signs a
 *   new step. When the network cannot be read, the step stays saved and the error has `retry` set;
 * - `owner_transaction_failed`: when the network holds that failed transaction, its signed bytes move to the archive key
 *   and the owner signs a new step;
 * - `owner_transaction_pending` or `network_unavailable`: the step stays saved and the error has `retry` set.
 * Any other failure keeps the saved step, so no second signature exists while the first can still apply. A saved step
 * and the funded marker name the policy, agent key, amount and asset. A resume with other inputs is refused. One workflow runs
 * per journal key: a second call in this page or, where the browser has Web Locks, in another tab is refused before it
 * reads the journal. `chain` is the rail's `ownerChain`.
 */
export function installAndFund(chain, input) {
  // The asset is copied at the call, before the lock: a host that changes its object later changes nothing.
  const asset = carried(input.reviewed?.asset);
  return exclusive(input.key, () => run(chain, input, asset));
}

/** The parts of one workflow that send, settle and sign its owner steps. */
function stepper(chain, {network, historyPauseMs, ask, sign, journal, key, policyId, onStep, identity, confirmed}) {
  const receipts = [];
  // `meta` is what the journal saved beside the step: `current`, true when this version saved it, and the installation
  // of a keypair wallet's funding step.
  const done = async (step, receipt, meta) => {
    await confirmed(step, meta);
    journal.remove(key);
    receipts.push(receipt);
  };
  /** Send a saved step. False means that it expired and the journal dropped it. */
  const submit = async (step, signedPayload, meta) => {
    let receipt;
    try {
      receipt = await ask('native/owner/submit', {policyId, payload: signedPayload});
    } catch (error) {
      const {code, details} = object(error) ? error : {};
      const about = object(details) ? details : {};
      // A typed refusal settles the saved step only when it names that exact transaction.
      const same = about.transactionHash === step.hash && (about.policyId === undefined || about.policyId === policyId);
      if (code === OWNER_TRANSACTION_SETTLED && same) {
        const ledger = await settledLedger(chain, network, step, Number.isSafeInteger(about.ledger) ? about.ledger : undefined, historyPauseMs);
        await done(step, {policyId, action: step.action, status: 'confirmed', transactionHash: step.hash, ledger}, meta);
        return true;
      }
      if (code === OWNER_TRANSACTION_EXPIRED && same) {
        if (step.expiresAt >= Math.floor(Date.now() / 1000)) throw unchecked();
        const record = await chain.expiredRecord(network, step.hash, signedPayload).catch(() => {throw unchecked();});
        if (record) {
          // The transaction applied before its time bound, so the step is done and is never signed again.
          await done(step, {policyId, action: step.action, status: 'confirmed', transactionHash: step.hash, ledger: record.ledger}, meta);
          return true;
        }
        journal.set(ownerArchiveKey(key, step.hash), JSON.stringify({step, signedPayload}));
        journal.remove(key);
        return false;
      }
      // A failed transaction used its sequence and can never apply. The network must hold that exact failure.
      if (code === OWNER_TRANSACTION_FAILED && same && await failedOnChain(chain, network, step, about.ledger)) {
        journal.set(ownerArchiveKey(key, step.hash), JSON.stringify({step, signedPayload}));
        journal.remove(key);
        return false;
      }
      if (code === OWNER_TRANSACTION_PENDING)
        throw new OwnerFlowError('The network has not settled the signed step yet. Resume in a moment; do not sign again.', code, true, error);
      if (code === NETWORK_UNAVAILABLE && about.retry === 'same_request_id')
        throw new OwnerFlowError('The network is unavailable. Resume to send the same signed step.', code, true, error);
      throw new OwnerFlowError(error instanceof Error && error.message ? error.message : 'The signed owner step was not confirmed.',
        typeof code === 'string' ? code : null, false, error);
    }
    if (!object(receipt) || receipt.policyId !== policyId || receipt.action !== step.action || receipt.status !== 'confirmed'
      || receipt.transactionHash !== step.hash)
      throw new OwnerFlowError('The network did not confirm the signed owner step.', null, false);
    const ledger = await settledLedger(chain, network, step, receipt.ledger, historyPauseMs);
    await done(step, {...receipt, ledger}, meta);
    return true;
  };
  /** Settle the saved signed step, if the journal holds one, before anything else is prepared. */
  const settleSaved = async () => {
    const pending = saved(journal, key, identity);
    if (pending) {
      onStep('Checking the saved signed step…');
      if (!await submit(pending.step, pending.signedPayload, pending.meta)) onStep('The saved step can never apply. Preparing a new one…');
    }
  };
  /**
   * Signs one transaction step with what the owner asked for (`intent`), then sends it. `data` holds what else the
   * signer hands to the rail's element with the step, when the workflow has it: `installed`, the wallet's stored
   * settings before a change of its values. `installation` is the installation of a keypair wallet whose funding step
   * this is: the journal saves it beside the step, so the rail can read the step again once the network confirms it.
   * `again` prepares the same step once more with the same checks, for a signer that renews it (`signOffer`). The
   * journal, the submission and the receipt check take the step that was signed.
   */
  const signAndSubmit = async (prepared, intent, {again, data, installation}) => {
    if (prepared.expiresAt <= Math.floor(Date.now() / 1000)) throw stepExpired();
    const {signedPayload, offer: {step}} = await signOffer(sign, {step: prepared}, intent, data, async () => ({step: await again()}), onStep);
    if (typeof signedPayload !== 'string' || !signedPayload) throw new OwnerFlowError('Your wallet did not return the signed step.', null, false);
    journal.set(key, JSON.stringify({step, signedPayload, ...identity, version: STEP_VERSION, ...(installation === undefined ? {} : {installation})}));
    onStep('Waiting for the network to confirm…');
    if (!await submit(step, signedPayload, {current: true, ...(installation === undefined ? {} : {installation})})) throw new OwnerFlowError('The network did not take the signed step. Resume to prepare a new one.', null, true);
  };
  return {receipts, settleSaved, signAndSubmit};
}

/**
 * The owner's signature of a keypair wallet's approval message: one message signature, and no transaction. Only the
 * signature of the wallet's owner, as the network names it, is kept: another account's signature would be refused and
 * sent again forever. On a rail whose approval is held to the wallet's installation (`approvalTakesIntent`), the
 * signer gets the approval step with `intent`, what the owner asked for: the creation of the wallet or the change of
 * its values, and the rail's element refuses an approval that differs before the wallet opens. Another rail's element
 * states an intent only for a transaction step and refuses an approval that comes with one: its signer gets the step
 * alone, as before.
 */
async function ownerApproval(chain, {network, sign, onStep}, message, wallet, intent, {then, prompt}) {
  const signer = await chain.approval.walletOwner(network, wallet).catch(() => null);
  if (typeof signer !== 'string' || !signer)
    throw new OwnerFlowError(`The owner of the wallet account could not be read from the network. ${then}`, null, true);
  onStep(prompt);
  const step = chain.approval.step(message);
  const signature = signatureBytes(await (approvalTakesIntent(chain) ? sign(step, intent) : sign(step)));
  if (!chain.approval.signedBy(signer, step.hash, signature))
    // The check shows that the owner's signature is absent. It does not show who signed, so the text names no other signer.
    throw new OwnerFlowError('The signature that your wallet returned is not the owner account\'s signature of this approval. Select the owner account in your wallet and sign again.', WALLET_SIGNING_FAILED, false);
  return {signer, signature};
}
/**
 * Whether the rail's element compares an approval of a keypair wallet with the owner's intent. Core's `approval.holds`
 * takes three arguments. A rail whose approval is held to the wallet's installation takes it as a fourth one, and its
 * element signs an approval only with the intent; a rail with Core's three-argument hook states no intent with an
 * approval and its element refuses one that comes with it. No registry entry states this otherwise.
 */
const approvalTakesIntent = chain => chain.approval.holds.length >= 4;
const noApproval = () => new OwnerFlowError('This network signs no policy approval.', null, false);

/**
 * What the owner asked for with one transaction step: Core's `OwnerIntent`. Every value is an input of the workflow,
 * which the host took from the owner's own input on its page: the signed-in account, the reviewed policy, the wallet
 * kind and the action. No value comes from the step. The rail's signing element compares the step with it before the
 * wallet opens. `asset` is the carried asset of the reviewed policy.
 */
function intentOf({owner, walletKind, reviewed, installation}, asset, action, more) {
  if (typeof owner !== 'string' || !owner)
    throw new OwnerFlowError('The signed-in owner account is missing, so this step cannot be compared with your request.', null, false);
  if (!object(reviewed) || typeof reviewed.source !== 'string' || !object(reviewed.params))
    throw new OwnerFlowError('The policy that you reviewed is missing, so this step cannot be compared with it.', null, false);
  return {action, owner, walletKind, reviewed: {source: reviewed.source, params: reviewed.params, ...(asset === null ? {} : {asset})},
    ...(typeof installation === 'string' && installation ? {installation} : {}), ...more};
}

async function run(chain, {network, ask, sign, journal, key, policyId, owner, agent, amount, reviewed, walletKind, installation, onStep, build, historyPauseMs = 1_500}, asset) {
  // The wallet kind that the owner reviewed decides the workflow, never the service's reply: whether the owner sets up a
  // wallet account, and whether a creation needs the owner's build.
  if (!WALLET_KINDS.includes(walletKind))
    throw new OwnerFlowError('The wallet kind that you reviewed is missing.', null, false);
  const fundedKey = `${key}:funded`;
  /** The owner's intent of one transaction step of this run. */
  const intent = (action, more = {}) => intentOf({owner, walletKind, reviewed, installation}, asset, action, {agent, ...more});
  // The asset belongs to the inputs of the run: a saved step or funded marker of another asset is refused.
  const identity = {policyId, agent, amount, ...(asset === null ? {} : {asset: canonical(asset)})};
  const {receipts, settleSaved, signAndSubmit} = stepper(chain, {network, historyPauseMs, ask, sign, journal, key, policyId, onStep, identity,
    // A confirmed funding is recorded before its signed bytes leave the journal. A contract wallet's creation funds it
    // in the same transaction, when this version saved it: an earlier version's creation funded nothing. A keypair
    // wallet's funding step funds it only when the rail reads it as a step that moves the amount into the wallet.
    confirmed: async (step, {current, installation: stepInstallation}) => {
      if (step.action === 'fund' && walletKind === 'native' && !await movesFunds(step, stepInstallation)) return;
      if (step.action === 'fund' || step.action === 'create_wallet' && current) journal.set(fundedKey, JSON.stringify(identity));
    }});
  /**
   * True when the rail takes a keypair wallet's confirmed funding step as one that moves tokens into the wallet: its
   * `checkAsset` reads the step that the service prepared, with the installation that the journal saved beside it. A
   * rail whose refill can be an approval alone refuses such a step there, and takes only a refill that moves the
   * amount and raises the allowance by it. A step that the rail refuses, or saved without the installation that the
   * rail needs, funded nothing that this run can show: the workflow prepares a funding again.
   */
  const movesFunds = async (step, stepInstallation) => {
    try {
      await checkAsset(chain.keypairSetup, step.payload, network, asset, stepInstallation);
      return true;
    } catch {
      onStep('The confirmed funding step moved no tokens into the wallet. Preparing a funding…');
      return false;
    }
  };
  // A saved step or a funded marker of other inputs is refused before anything is sent.
  saved(journal, key, identity);
  funded(journal, fundedKey, identity);
  await settleSaved();
  // A Custom wallet's owner signs nothing new without the build hook, not even the funding of a wallet that is already
  // installed: the hook runs only when a build is needed.
  if (walletKind === 'custom' && typeof build !== 'function')
    throw new OwnerFlowError('This Custom wallet runs code that you build from its policy. Build it, then deploy again.', CUSTOM_BUILD_MISSING, false);
  let wallet;
  // True when the deployment names a keypair wallet: its funding step pays the reviewed asset, which the rail checks.
  let keypairWallet = false;
  // The installation of a keypair wallet: its wallet, the agent of this run and the server that the service names for
  // it, and its policy instance when one is named. The rail holds the approval and the funding step to it.
  let keypairInstallation;
  // The policy instance of that installation (Core's `OwnerIntent.installation`): the host's, else the one that the
  // service names for the installed wallet. The owner's intent of the approval states it.
  let keypairInstance;
  /** The funding step of this policy, as the service prepares it; a keypair wallet's step is checked by the rail. */
  const prepareFunding = async () => {
    onStep('Preparing the funding…');
    const funding = await ask('native/owner/prepare', {policyId, action: 'fund', amount});
    const step = stepOf(funding?.step);
    if (!object(funding) || funding.policyId !== policyId || !step || step.action !== 'fund') throw new OwnerFlowError('The funding reply differs from this policy.', null, false);
    // A keypair wallet is funded in the asset of the reviewed policy: the rail checks the step before the owner signs.
    if (keypairWallet) await checkAsset(chain.keypairSetup, step.payload, network, asset, keypairInstallation);
    return step;
  };
  // The funding step of a keypair wallet that still needs it, prepared and checked before the owner signs anything.
  let pendingFunding = null;
  // True once this run set up the wallet account of a keypair policy: the deployment then names the wallet.
  let keypairSetUp = false;
  const walletSetupKey = `${key}:wallet-setup`;
  // The wallet, agent and server of the wallet account that a run under this key set up. It stays in the journal.
  const setUpKey = `${key}:wallet-server`;
  /** Creates and funds the agent's wallet account with one owner signature, and registers it for this policy. */
  const setUpWallet = async details => {
    const roles = object(details) ? details : {};
    if (typeof roles.owner !== 'string' || typeof roles.server !== 'string' || roles.agent !== agent || roles.policyId !== policyId)
      throw new OwnerFlowError('The service named no roles for the wallet account of this policy.', null, false);
    if (!chain.keypairSetup) throw new OwnerFlowError('This network sets up no wallet account.', null, false);
    // The signed-in owner sets the wallet account up: a service that names another owner gets no signature.
    const setupIntent = intent('create_wallet', {amount});
    if (roles.owner !== owner)
      throw new OwnerFlowError('The service named another owner than the signed-in account for the wallet account.', null, false);
    // The signed setup stays in the journal until the server has registered the wallet, so a run that stops in
    // between finds the same account again.
    const setup = await setUpKeypairWallet(chain.keypairSetup, chain,
      {network, owner: roles.owner, agent, server: roles.server, amount, asset, sign, intent: setupIntent, onStep, journal, key: walletSetupKey});
    receipts.push({policyId, action: SET_UP_WALLET, status: 'confirmed', transactionHash: setup.transactionHash, ledger: setup.ledger});
    journal.set(setUpKey, JSON.stringify({policyId, agent, wallet: setup.wallet, server: roles.server}));
    onStep('Registering the wallet…');
    const registered = await ask('native/register', {configuration: setup.configuration, policyId});
    if (!object(registered) || registered.registered !== true || registered.wallet !== setup.wallet || registered.policyId !== policyId)
      throw new OwnerFlowError('The service did not register the wallet account for this policy. Resume to register it; nothing is signed again.', null, true);
    // The setup funded the wallet: no funding step follows.
    journal.set(fundedKey, JSON.stringify(identity));
  };
  /** The owner's approval of the policy of a keypair wallet: one message signature, and no transaction. */
  const approvePolicy = async account => {
    onStep('Preparing the approval…');
    const approval = await ask('native/approval', {policyId});
    if (!object(approval) || approval.required !== true) return;
    if (!chain.approval) throw noApproval();
    const fields = chain.approval.read(approval.message, network);
    if (!reviewed) throw new OwnerFlowError('The policy that you reviewed is missing.', null, false);
    if (!fields || fields.policyId !== policyId || fields.wallet !== account
      || !chain.approval.holds(fields, account, {...reviewed, asset}, keypairInstallation))
      throw new OwnerFlowError('The approval differs from the policy that you reviewed or from its wallet account.', null, false);
    // The approval is of the creation of this wallet, which the owner asked for with its amount.
    const {signer, signature} = await ownerApproval(chain, {network, sign, onStep}, approval.message, account,
      intent('create_wallet', {amount, ...(keypairInstance === undefined ? {} : {installation: keypairInstance})}),
      {then: 'Resume to read it again.', prompt: 'Sign the approval of the policy in your wallet…'});
    await ask('micro/allocation/confirm', {id: policyId, revision: fields.revision, sourceApproval: [{signer, signature}]});
    receipts.push({policyId, action: APPROVE_POLICY, status: 'confirmed', transactionHash: ''});
  };

  // The code hash of the owner's build of a Custom wallet's code, once this run has it. The host's `build` waits for the
  // build of the reviewed source and returns its code hash; the workflow asks it once.
  let built = null;
  const ownerBuild = async () => {
    if (built !== null) return built;
    if (typeof build !== 'function')
      throw new OwnerFlowError('This Custom wallet runs code that you build from its policy. Build it, then deploy again.', CUSTOM_BUILD_MISSING, false);
    const codeHash = await build();
    if (typeof codeHash !== 'string' || !/^[0-9a-f]{64}$/.test(codeHash))
      throw new OwnerFlowError('The build returned no code hash.', null, false);
    built = codeHash;
    return built;
  };

  /** The service's deployment reply, checked to be of this policy and of the reviewed wallet kind. */
  const prepareDeployment = async () => {
    onStep('Preparing the wallet…');
    const reply = await ask('native/deploy/prepare', {policyId, agent, amount});
    if (!object(reply) || reply.policyId !== policyId) throw new OwnerFlowError('The deployment reply names a different policy.', null, false);
    if (reply.walletKind !== walletKind)
      throw new OwnerFlowError('The service prepared another wallet kind than the one that you reviewed.', null, false);
    return reply;
  };
  /** The owner step of a deployment reply that names no installed wallet. */
  const deploymentStep = async reply => {
    const step = stepOf(reply.step);
    if (!step) throw new OwnerFlowError('The service did not prepare an owner step for this policy.', null, false);
    // The owner signs a Custom wallet's creation only for the code of the owner's own build.
    if (walletKind === 'custom' && step.action === 'create_wallet') {
      const codeHash = await ownerBuild();
      if (!object(reply.deployment) || reply.deployment.wasmHash !== codeHash)
        throw new OwnerFlowError('The wallet creation names other code than your build.', CUSTOM_CODE_HASH_MISMATCH, false);
    }
    return step;
  };

  // A deployment takes at most the wallet creation, which funds it, and a lifetime renewal. The server uploads the code
  // itself. The creation of a Custom wallet can be several owner transactions: the service prepares the one that is
  // due, and the wallet is installed after the last one.
  const rounds = walletKind === 'custom' ? CUSTOM_DEPLOY_ROUNDS : DEPLOY_ROUNDS;
  for (let i = 0; i < rounds && !wallet; i++) {
    let reply;
    try {
      reply = await prepareDeployment();
    } catch (error) {
      const {code, details} = object(error) ? error : {};
      // A keypair policy needs the wallet account of its agent. This workflow sets the account up from the owner's own
      // account, the server registers it, and the deployment then answers with the wallet.
      if (code === WALLET_SETUP_REQUIRED && walletKind === 'native' && !keypairSetUp) {
        // The refusal names the wallet kind that the service would set up: another one than the reviewed kind signs
        // nothing.
        if (!object(details) || details.walletKind !== walletKind)
          throw new OwnerFlowError('The service prepared another wallet kind than the one that you reviewed.', null, false);
        await setUpWallet(details);
        keypairSetUp = true;
        i--;
        continue;
      }
      // A Custom wallet's code is the owner's build: the service holds none yet. Once the build arrives, the deployment
      // is prepared again.
      if (code === CUSTOM_BUILD_MISSING && walletKind === 'custom' && built === null) {
        await ownerBuild();
        i--;
        continue;
      }
      throw error;
    }
    wallet = installedWallet(reply);
    if (wallet && walletKind === 'native') {
      keypairWallet = true;
      // A setup of this workflow created and funded the wallet account. A run that stopped after the registration and
      // before its reply kept the signed setup: when it names this wallet, agent and amount, the setup funded it, and
      // that funding is recorded before the setup leaves the journal. What remains is the owner's approval of the
      // policy. A wallet account that this workflow did not fund is funded below.
      const retained = await retainedSetup(chain, journal.get(walletSetupKey), network, wallet, identity, asset);
      if (retained) {
        journal.set(fundedKey, JSON.stringify(identity));
        if (typeof retained.server === 'string') journal.set(setUpKey, JSON.stringify({policyId, agent, wallet, server: retained.server}));
      }
      journal.remove(walletSetupKey);
      // The server of the installation: the one that the service names for it, else the one that a setup under this
      // journal key named for this wallet and agent.
      const named = object(reply.installation) ? reply.installation : {};
      const server = typeof named.server === 'string' ? named.server : typeof reply.server === 'string' ? reply.server
        : setUpServer(journal, setUpKey, {policyId, agent, wallet});
      // The policy instance of the installation. A keypair wallet's instance is the server's name of the installation,
      // which the policy's own record holds, not one that the wallet account implies: the approval names it, and the
      // rail holds the approval to the instance that it gets here and that the owner's intent states.
      const text = value => typeof value === 'string' && value ? value : undefined;
      keypairInstance = text(installation) ?? text(named.installation) ?? text(named.policyInstance);
      keypairInstallation = {wallet, agent, server, ...(keypairInstance === undefined ? {} : {policyInstance: keypairInstance})};
      // A rail that holds the approval and the funding step to the installation needs its server. Without one, nothing
      // is prepared or signed: the rail would refuse each step as another installation's.
      if (server === undefined && chain.approval && approvalTakesIntent(chain) && (reply.approved !== true || !funded(journal, fundedKey, identity)))
        throw new OwnerFlowError('The service named no server for the installation of this wallet account, so its approval and funding cannot be checked against it. Resume where the wallet was set up, or once the service names its server.', null, false);
      // A wallet that this run cannot show funded is funded after its approval. Its funding step is checked first, so
      // a refusal of its asset leaves the approval unsigned.
      if (reply.approved !== true && !funded(journal, fundedKey, identity)) pendingFunding = await prepareFunding();
      if (reply.approved !== true) await approvePolicy(wallet);
      break;
    }
    if (wallet) break;
    // A Native wallet is set up by the keypair setup alone: a reply of it that names no wallet account signs no step.
    if (walletKind === 'native')
      throw new OwnerFlowError('The service prepared a step for a Native wallet that names no wallet account.', null, false);
    const step = await deploymentStep(reply);
    // A deployment asks the owner for one thing: the creation of the reviewed wallet, which funds it. The workflow
    // states that request with each step that the service prepares here, whatever the step's label says. The rail
    // compares the step with it and refuses a step that is another one.
    const code = walletKind === 'custom' ? {codeHash: await ownerBuild()} : {};
    await signAndSubmit(step, intent('create_wallet', {amount, ...code}), {again: async () => {
      const next = await prepareDeployment();
      // An earlier transaction installed the wallet meanwhile: there is nothing left to sign for it.
      if (installedWallet(next)) throw new OwnerFlowError('The service names the wallet as installed. Resume to go on with it.', null, true);
      return deploymentStep(next);
    }});
  }
  if (!wallet) throw new OwnerFlowError('The wallet installation could not be confirmed.', null, true);
  // A confirmed funding is never prepared or signed again, including after a reload or a failed export.
  if (!funded(journal, fundedKey, identity)) {
    // A step prepared before the approval is signed while it lasts; past its time bound the service prepares a new one.
    const step = pendingFunding && pendingFunding.expiresAt > Math.floor(Date.now() / 1000) ? pendingFunding : await prepareFunding();
    // A keypair wallet's funding step is saved with its installation: the rail reads it again once it is confirmed.
    await signAndSubmit(step, intent('fund', {wallet, amount}), {again: prepareFunding, installation: keypairWallet ? keypairInstallation : undefined});
  }
  return {wallet, receipts};
}

/** Canonical text of a JSON value: object keys in code-unit order at every level. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (object(value)) return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

/**
 * Change installed params on an active wallet with one owner signature, or with several on a rail that first stages the new values. The service checks each value, prepares the
 * owner step and, when the network confirms it, saves the new params of the installation and of the policy in one write.
 * A rail whose transaction does not hold the new values first prepares steps with the action `stage_params`. The owner
 * signs each for the same change, and the workflow asks for the update again after each one. Such a step changes
 * nothing that the wallet enforces, and a run that stops after one goes on at the next.
 * The wallet keeps its recorded usage and its request nonce. The workflow resumes as `installAndFund` does: a saved
 * signed step is settled first, an expired step that never applied moves to the archive key, and the owner then signs a
 * new step. A confirmed change is never prepared or signed again under its journal key; `done` is then true and
 * `receipts` is empty. A refusal of the service keeps its typed code in `OwnerFlowError.code`: `param_invalid`,
 * `param_out_of_range`, `update_unavailable` or `revision_changed`, and the codes of a refused submission. `chain` is the
 * rail's `ownerChain`.
 */
export function updateParams(chain, input) {
  // The asset and the stored settings are copied at the call, before the lock: a host that changes its object later
  // changes nothing.
  const asset = carried(input.installed?.asset);
  return exclusive(input.key, () => runUpdate(chain, input, asset, storedSettings(input)));
}

/**
 * The wallet's stored settings before this change, as the owner reviewed them: the wallet, the configuration revision
 * that the owner reviewed (`expectedRevision`, which the service checks the change against, and which a vault holds as
 * its version) and every installed param. A rail's element reads the values before a change of a wallet that keeps
 * none of them on the network from these settings, and signs only while the network holds that revision. Undefined
 * when the host states no revision or no installed policy: the element then signs only what it can read itself.
 */
function storedSettings({installed, expectedRevision}) {
  if (!object(installed) || typeof installed.wallet !== 'string' || !object(installed.params) || !Number.isSafeInteger(expectedRevision))
    return undefined;
  return {wallet: installed.wallet, revision: expectedRevision, params: JSON.parse(JSON.stringify(installed.params))};
}

async function runUpdate(chain, {network, ask, sign, journal, key, policyId, owner, agent, walletKind, installation, params, expectedRevision, installed, onStep, historyPauseMs = 1_500}, asset, stored) {
  if (!object(params) || Object.keys(params).length === 0 || Object.keys(params).length > 32)
    throw new OwnerFlowError('Change one to 32 params.', PARAM_INVALID, false);
  if (expectedRevision !== undefined && !(Number.isSafeInteger(expectedRevision) && expectedRevision >= 0))
    throw new OwnerFlowError('The expected revision is invalid.', REVISION_CHANGED, false);
  const updatedKey = `${key}:updated`;
  // The asset of the installed policy belongs to the change: a saved approval of another asset is refused before it
  // is sent.
  const identity = {policyId, update: canonical({params, ...(expectedRevision === undefined ? {} : {expectedRevision}), ...(asset === null ? {} : {asset})})};
  const {receipts, settleSaved, signAndSubmit} = stepper(chain, {network, historyPauseMs, ask, sign, journal, key, policyId, onStep, identity,
    // A confirmed update is recorded before its signed bytes leave the journal.
    confirmed: step => {if (step.action === UPDATE_PARAMS) journal.set(updatedKey, JSON.stringify(identity));}});
  // A saved step or a marker of another change is refused before anything is sent.
  saved(journal, key, identity);
  if (funded(journal, updatedKey, identity)) return {receipts, done: true};
  await settleSaved();
  if (funded(journal, updatedKey, identity)) return {receipts, done: true};
  const approvalKey = `${key}:approval`;
  const prepare = async () => {
    onStep('Preparing the change…');
    try {
      return await ask('native/owner/prepare', {policyId, action: UPDATE_PARAMS, params, ...(expectedRevision === undefined ? {} : {expectedRevision})});
    } catch (error) {
      // The service's reason and typed code reach the owner unchanged.
      const code = object(error) && typeof error.code === 'string' ? error.code : null;
      throw new OwnerFlowError(error instanceof Error && error.message ? error.message : 'The change could not be prepared.', code, code === NETWORK_UNAVAILABLE, error);
    }
  };
  /** The approval message of a keypair wallet's change, or null for a reply that prepares a transaction. */
  const approvalOf = prepared =>
    object(prepared) && prepared.policyId === policyId && object(prepared.approval) && !prepared.step ? prepared.approval.message : null;
  /**
   * Sends a signed approval of a keypair wallet's values. Only a confirmed reply for this policy and change ends the
   * change. Null means that the service no longer holds the preparation of this approval (it expired, or another
   * instance prepared it): the approval never applied, because the service answers a settled approval as confirmed. Any
   * other answer keeps the signed approval saved, and the next call sends the same bytes again.
   */
  const submitApproval = async ({message, signer, signature}) => {
    onStep('Saving the change…');
    let reply;
    try {
      reply = await ask('native/owner/submit', {policyId, payload: message, sourceApproval: [{signer, signature}]});
    } catch (error) {
      const code = object(error) && typeof error.code === 'string' ? error.code : null;
      if (code === OWNER_TRANSACTION_EXPIRED || (object(error) && error.status === 404)) return null;
      throw new OwnerFlowError(error instanceof Error && error.message ? error.message : 'The change could not be saved.', code, true, error);
    }
    if (!object(reply) || reply.policyId !== policyId || reply.action !== UPDATE_PARAMS || reply.status !== 'confirmed')
      throw new OwnerFlowError('The service did not confirm the change. The signed approval stays saved: resume to send it again.', null, true);
    journal.set(updatedKey, JSON.stringify(identity));
    journal.remove(approvalKey);
    receipts.push({policyId, action: UPDATE_PARAMS, status: 'confirmed', transactionHash: ''});
    return {receipts, done: true};
  };
  const lapsed = () => new OwnerFlowError('The approval lapsed before the service took it. Resume to prepare the same change again.', OWNER_TRANSACTION_EXPIRED, true);
  let prepared;
  // A signed approval that a lost reply left saved is sent again before anything new is signed. When the service no
  // longer holds its preparation, the same change is prepared again: the same values give the same message, and the
  // saved signature applies. A message that differs needs the owner's signature again.
  const pendingApproval = savedApproval(journal, approvalKey, identity);
  if (pendingApproval) {
    const settled = await submitApproval(pendingApproval);
    if (settled) return settled;
    prepared = await prepare();
    if (approvalOf(prepared) === pendingApproval.message) return (await submitApproval(pendingApproval)) ?? Promise.reject(lapsed());
    journal.remove(approvalKey);
  } else prepared = await prepare();
  // A keypair wallet holds no values on chain: its change is a new approval of the policy, with no transaction.
  const message = approvalOf(prepared);
  if (message !== null) {
    if (!chain.approval) throw noApproval();
    const fields = chain.approval.read(message, network);
    if (!fields || fields.policyId !== policyId) throw new OwnerFlowError('The approval differs from this change.', null, false);
    // The owner signs only the reviewed policy with this change: the same wallet, source and rules, each changed param
    // at exactly its requested value, and every other value as it is installed.
    if (!installed || !object(installed.params))
      throw new OwnerFlowError('The installed policy that you reviewed is missing.', null, false);
    // The installation of the wallet: the agent of the change, the server that the installed policy names and the
    // policy instance that the host states, which the owner's intent of the approval states too.
    const held = {wallet: installed.wallet, agent, server: installed.server,
      ...(typeof installation === 'string' && installation ? {policyInstance: installation} : {})};
    if (!chain.approval.holds(fields, installed.wallet, {source: installed.source, rules: installed.rules, params: {...installed.params, ...params}, tier: installed.tier, asset}, held))
      throw new OwnerFlowError('The approval names another policy or other values than this change.', null, false);
    const {signer, signature} = await ownerApproval(chain, {network, sign, onStep}, message, fields.wallet,
      intentOf({owner, walletKind, reviewed: {source: installed.source, params: {...installed.params, ...params}}, installation}, asset, UPDATE_PARAMS,
        {...(typeof installed.wallet === 'string' ? {wallet: installed.wallet} : {}), ...(typeof agent === 'string' && agent ? {agent} : {})}),
      {then: 'Try again.', prompt: 'Sign the approval of the new values in your wallet…'});
    // The signed approval is saved before it leaves: a lost reply is settled from it, never signed again.
    const approval = {...identity, message, signer, signature};
    journal.set(approvalKey, JSON.stringify(approval));
    return (await submitApproval(approval)) ?? Promise.reject(lapsed());
  }
  // The owner signs the installed policy that the owner reviewed with this change: the same wallet, source and agent,
  // each changed param at its requested value and every other value as it is installed.
  if (!installed || !object(installed.params) || typeof installed.wallet !== 'string')
    throw new OwnerFlowError('The installed policy that you reviewed is missing.', null, false);
  const change = intentOf({owner, walletKind, reviewed: {source: installed.source, params: {...installed.params, ...params}}, installation}, asset,
    UPDATE_PARAMS, {wallet: installed.wallet, ...(typeof agent === 'string' && agent ? {agent} : {})});
  // A step that stages a part of the new values is a step of the same change: the signer gets it with the same
  // intent. A rail whose element compares the intent (`ownerSignComparesIntent`) compares it; another rail's element
  // checks the step against what its host states. It is not the update, so the service prepares the change again.
  const changeStep = reply => {
    const step = stepOf(reply?.step);
    // Only a Custom wallet's values are staged: a step that stages is refused for another kind before the rail reads it.
    if (!object(reply) || reply.policyId !== policyId || !step
      || (step.action !== UPDATE_PARAMS && !(step.action === STAGE_PARAMS && walletKind === 'custom')))
      throw new OwnerFlowError('The reply differs from this change.', null, false);
    return step;
  };
  for (let staged = 0; ; staged++) {
    const step = changeStep(prepared), {revision} = prepared;
    if (step.action === STAGE_PARAMS && staged >= STAGE_STEPS)
      throw new OwnerFlowError('The service prepared more steps before this change than a change takes. Resume to go on with it.', null, true);
    // The signer hands the wallet's stored settings to the rail's element with each step: the values before the change.
    await signAndSubmit(step, change, {data: stored === undefined ? undefined : {installed: stored}, again: async () => {
      const reply = await prepare(), next = changeStep(reply);
      // The signer keeps the values before the change of the first reply, so a renewed step is over the same revision.
      if (reply.revision !== revision)
        throw new OwnerFlowError('The wallet is at another configuration revision than the change that you reviewed. Review the current values, then change them again.', REVISION_CHANGED, false);
      return next;
    }});
    if (step.action === UPDATE_PARAMS) return {receipts, done: true};
    prepared = await prepare();
  }
}
