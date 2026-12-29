// The owner workflows with fake rail hooks: the journal, the recovery of a saved signed step, the keypair wallet's setup
// and the owner's approval. Each rail tests its own hooks against its network in its repository.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {installAndFund as install, ownerArchiveKey, OwnerFlowError, updateParams as update} from '../src/owner-workflow.js';

const network = 'test:net';
const policyId = 'policy-1', key = 'flow:owner:1', agent = 'AGENT', amount = '5';
const hash = n => String(n).repeat(64).slice(0, 64);
const sha = text => createHash('sha256').update(text).digest('hex');
const step = (action, n) => ({action, payload: `unsigned-${action}-${n}`, transactionHash: hash(n), expiresAt: Math.floor(Date.now() / 1000) + 300});
const savedStep = (action, n) => ({action, payload: `unsigned-${action}-${n}`, hash: hash(n), expiresAt: Math.floor(Date.now() / 1000) - 60});
const refusal = (code, details, status = 409) => Object.assign(new Error(code), {status, code, details});
/** A statement of what was, or was not, signed, sent or saved in the past. */
const CLAIM = /\b(nothing|no \w+( \w+)?) (was|were|has been) (signed|sent|saved)\b|\b(was|were) not (signed|sent|saved)\b|\b(signed|sent|saved) nothing\b/i;

/**
 * The rail's hooks. History holds every asked transaction as successful in ledger 7 unless `history` answers it; an
 * expired step cannot be checked unless `expired` answers it.
 */
function chainOf({history, expired, keypair, approval} = {}) {
  return {
    transaction: async (net, txHash) => {
      assert.equal(net, network);
      return history ? history(txHash) : {hash: txHash, ledger: 7, successful: true};
    },
    expiredRecord: async (net, txHash, signedPayload) => {
      if (!expired) throw new Error('unchecked');
      return expired(txHash, signedPayload);
    },
    ...(keypair ? {keypairSetup: keypair} : {}),
    ...(approval ? {approval} : {}),
  };
}
/**
 * The owner reviewed a Standard wallet unless a test names another kind. A test service names the kind in every
 * deployment reply, as the engine does; a stub reply that names none is of the reviewed kind.
 */
const installAndFund = (input, chain = chainOf()) => {
  const walletKind = 'walletKind' in input ? input.walletKind : 'standard';
  const ask = typeof input.ask !== 'function' ? input.ask : async (path, body) => {
    const reply = await input.ask(path, body);
    return path === 'native/deploy/prepare' && reply && typeof reply === 'object' && !('walletKind' in reply) ? {...reply, walletKind} : reply;
  };
  // The signed-in owner and the reviewed policy are inputs of every run: the workflow builds the intent of each
  // transaction step from them. A test that names its own keeps them.
  return install(chain, {network, historyPauseMs: 0, owner: OWNER, reviewed: {source: 's', params: {}}, ...input, walletKind, ask});
};
const updateParams = (input, chain = chainOf()) => update(chain, {network, historyPauseMs: 0, owner: OWNER, walletKind: 'standard',
  installed: {wallet: 'CWALLET', source: 's', rules: [], params: {}}, ...input});

/** A service that installs after one `create_wallet` step, which funds the wallet. It prepares a `fund` step when asked. */
function service({submit}) {
  const calls = [], state = {installed: false, prepared: 0};
  const ask = async (path, body) => {
    calls.push([path, body]);
    if (path === 'native/deploy/prepare')
      return state.installed ? {policyId, installed: true, installation: {wallet: 'CWALLET'}} : {policyId, wallet: 'CWALLET', step: step('create_wallet', ++state.prepared)};
    if (path === 'native/owner/prepare') return {policyId, step: step('fund', ++state.prepared)};
    if (path === 'native/owner/submit') {
      const reply = await submit(body, state);
      if (reply.action === 'create_wallet') state.installed = true;
      return reply;
    }
    throw new Error(path);
  };
  return {ask, calls, state};
}
function journalOf(entries = {}) {
  const map = new Map(Object.entries(entries));
  return {map, get: k => map.get(k) ?? null, set: (k, v) => void map.set(k, v), remove: k => void map.delete(k)};
}
const confirmed = body => {
  const [, action, n] = body.payload.split('-');
  return {policyId, action, status: 'confirmed', transactionHash: hash(n), ledger: 7};
};
const signer = signed => async s => (signed.push(s.action), `signed-${s.action}-${s.hash[0]}`);

test('the happy path installs and funds with one signature and never signs a confirmed funding again', async () => {
  const signed = [], journal = journalOf();
  const {ask, calls} = service({submit: confirmed});
  const input = {ask, sign: signer(signed), journal, key, policyId, agent, amount, onStep() {}};
  const result = await installAndFund(input);
  assert.equal(result.wallet, 'CWALLET');
  // The creation moves the amount into the wallet: no funding step follows.
  assert.deepEqual(result.receipts.map(r => r.action), ['create_wallet']);
  assert.deepEqual(signed, ['create_wallet']);
  assert.equal(journal.get(key), null);
  assert.deepEqual(JSON.parse(journal.get(`${key}:funded`)), {policyId, agent, amount});
  assert.deepEqual(calls.find(([path]) => path === 'native/deploy/prepare')[1], {policyId, agent, amount});
  assert.equal(calls.some(([path]) => path === 'native/owner/prepare'), false);
  const again = await installAndFund(input);
  assert.deepEqual([again.wallet, again.receipts.length, signed.length], ['CWALLET', 0, 1]);
});

test('a creation that an earlier version saved funded nothing: its funding still follows', async () => {
  // An earlier version created the wallet in one step and funded it in another. Its saved creation carries no version.
  for (const [version, funds] of [[undefined, true], [2, false]]) {
    const saved = {step: savedStep('create_wallet', 5), signedPayload: 'signed-create_wallet-5', policyId, agent, amount, ...(version ? {version} : {})};
    const signed = [], journal = journalOf({[key]: JSON.stringify(saved)});
    const {ask, calls} = service({submit: body => {
      if (body.payload === saved.signedPayload) throw refusal('owner_transaction_settled', {policyId, action: 'create_wallet', transactionHash: hash(5), ledger: 7});
      return confirmed(body);
    }});
    const result = await installAndFund({ask: async (path, body) => {
      if (path === 'native/deploy/prepare') return (calls.push([path, body]), {policyId, installed: true, installation: {wallet: 'CWALLET'}});
      return ask(path, body);
    }, sign: signer(signed), journal, key, policyId, agent, amount, onStep() {}});
    assert.deepEqual(result.receipts.map(r => r.action), funds ? ['create_wallet', 'fund'] : ['create_wallet'], String(version));
    assert.deepEqual(signed, funds ? ['fund'] : [], String(version));
  }
});

test('a wallet installed without funding is funded after its installation', async () => {
  const signed = [], journal = journalOf();
  const {ask, state} = service({submit: confirmed});
  state.installed = true;
  const result = await installAndFund({ask, sign: signer(signed), journal, key, policyId, agent, amount, onStep() {}});
  assert.deepEqual(result.receipts.map(r => r.action), ['fund']);
  assert.deepEqual(signed, ['fund']);
  assert.deepEqual(JSON.parse(journal.get(`${key}:funded`)), {policyId, agent, amount});
});

/** A saved step past its time bound, and the service's expiry reply for it. */
function expiredStep(action) {
  const lost = {step: savedStep(action, 9), signedPayload: `signed-${action}-9`, policyId, agent, amount};
  const refuse = () => { throw refusal('owner_transaction_expired', {policyId, action, transactionHash: hash(9)}); };
  return {lost, refuse};
}

test('a lost send that expired and never applied is archived, and the owner signs a new step', async () => {
  const {lost, refuse} = expiredStep('create_wallet');
  const asked = [];
  const chain = chainOf({expired: async (txHash, signedPayload) => (asked.push([txHash, signedPayload]), null)});
  const signed = [], journal = journalOf({[key]: JSON.stringify(lost)});
  const {ask} = service({submit: body => body.payload === lost.signedPayload ? refuse() : confirmed(body)});
  const result = await installAndFund({ask, sign: signer(signed), journal, key, policyId, agent, amount, onStep() {}}, chain);
  assert.deepEqual(signed, ['create_wallet']);
  assert.deepEqual(result.receipts.map(r => r.transactionHash), [hash(1)]);
  // The archive keeps the step and its signed bytes.
  assert.deepEqual(JSON.parse(journal.get(ownerArchiveKey(key, hash(9)))), {step: lost.step, signedPayload: lost.signedPayload});
  assert.equal(journal.get(key), null);
  // The rail reads the record of exactly the saved signed bytes.
  assert.deepEqual(asked, [[hash(9), lost.signedPayload]]);
});

test('an expired funding that the network shows applied is done and is never funded again', async () => {
  const {lost, refuse} = expiredStep('fund');
  const signed = [], journal = journalOf({[key]: JSON.stringify(lost)});
  const {ask, state, calls} = service({submit: refuse});
  state.installed = true;
  const result = await installAndFund({ask, sign: signer(signed), journal, key, policyId, agent, amount, onStep() {}}, chainOf({expired: async () => ({ledger: 77})}));
  assert.deepEqual(signed, []);
  assert.deepEqual(result.receipts, [{policyId, action: 'fund', status: 'confirmed', transactionHash: hash(9), ledger: 77}]);
  assert.deepEqual(JSON.parse(journal.get(`${key}:funded`)), {policyId, agent, amount});
  assert.equal(calls.some(([path]) => path === 'native/owner/prepare'), false);
});

test('an expiry reply without the network\'s proof keeps the saved step and signs nothing', async () => {
  const {lost, refuse} = expiredStep('fund');
  // The rail cannot check the record; or the step's own time bound has not passed, so nothing is read at all.
  const live = {...lost, step: {...lost.step, expiresAt: Math.floor(Date.now() / 1000) + 300}};
  let reads = 0;
  for (const [saved, chain] of [[lost, chainOf()], [live, chainOf({expired: async () => (reads++, null)})]]) {
    const signed = [], journal = journalOf({[key]: JSON.stringify(saved)});
    const {ask, state} = service({submit: refuse});
    state.installed = true;
    await assert.rejects(installAndFund({ask, sign: signer(signed), journal, key, policyId, agent, amount, onStep() {}}, chain),
      // TASK-1250: the step is not known to have expired unused. The code says that the network could not confirm it.
      error => error instanceof OwnerFlowError && error.code === 'owner_transaction_unconfirmed' && error.retry === true);
    assert.deepEqual(signed, []);
    assert.deepEqual(JSON.parse(journal.get(key)), saved);
    assert.equal(journal.get(ownerArchiveKey(key, hash(9))), null);
    assert.equal(journal.get(`${key}:funded`), null);
  }
  assert.equal(reads, 0);
});

test('one workflow runs per journal key, so a second call never signs', async () => {
  const signed = [], journal = journalOf();
  const {ask} = service({submit: confirmed});
  const input = {ask, sign: signer(signed), journal, key, policyId, agent, amount, onStep() {}};
  const [first, second] = await Promise.allSettled([installAndFund(input), installAndFund(input)]);
  assert.equal(first.status, 'fulfilled');
  assert.ok(second.reason instanceof OwnerFlowError && second.reason.retry && /already running/.test(second.reason.message));
  assert.deepEqual(signed, ['create_wallet']);
  // A params update under the same key waits for nothing and signs nothing either.
  const [setup, change] = await Promise.allSettled([installAndFund({...input, journal: journalOf()}),
    updateParams({ask, sign: signer(signed), journal: journalOf(), key, policyId, params: {daily_spending_limit: {Int: '1'}}, onStep() {}})]);
  assert.equal(setup.status, 'fulfilled');
  assert.match(change.reason.message, /already running/);
});

test('a saved step that already settled is done without a second signature', async () => {
  const saved = {step: savedStep('fund', 5), signedPayload: 'signed-fund-5', policyId, agent, amount};
  const signed = [], journal = journalOf({[key]: JSON.stringify(saved)});
  const {ask, state} = service({submit: () => { throw refusal('owner_transaction_settled', {policyId, action: 'fund', transactionHash: hash(5), ledger: 7}); }});
  state.installed = true;
  const result = await installAndFund({ask, sign: signer(signed), journal, key, policyId, agent, amount, onStep() {}});
  assert.deepEqual(signed, []);
  assert.deepEqual(result.receipts, [{policyId, action: 'fund', status: 'confirmed', transactionHash: hash(5), ledger: 7}]);
  assert.deepEqual(JSON.parse(journal.get(`${key}:funded`)), {policyId, agent, amount});
});

test('pending, unavailable, foreign and untyped replies keep the saved step and sign nothing', async () => {
  const saved = {step: savedStep('fund', 5), signedPayload: 'signed-fund-5', policyId, agent, amount};
  const cases = [
    [refusal('owner_transaction_pending', {policyId, action: 'fund', transactionHash: hash(5)}), 'owner_transaction_pending', true],
    [refusal('network_unavailable', {retry: 'same_request_id'}, 503), 'network_unavailable', true],
    // A network error without the retry promise is not a safe retry signal.
    [refusal('network_unavailable', {}, 503), 'network_unavailable', false],
    // An expiry or settlement that names another transaction settles nothing.
    [refusal('owner_transaction_expired', {policyId, action: 'fund', transactionHash: hash(6)}), 'owner_transaction_expired', false],
    [refusal('owner_transaction_settled', {policyId: 'other', transactionHash: hash(5)}), 'owner_transaction_settled', false],
    [new Error('socket closed'), null, false],
  ];
  for (const [thrown, code, retry] of cases) {
    const signed = [], journal = journalOf({[key]: JSON.stringify(saved)});
    const {ask} = service({submit: () => { throw thrown; }});
    await assert.rejects(installAndFund({ask, sign: signer(signed), journal, key, policyId, agent, amount, onStep() {}}),
      error => error instanceof OwnerFlowError && error.code === code && error.retry === retry);
    assert.deepEqual(signed, []);
    assert.deepEqual(JSON.parse(journal.get(key)), saved);
    assert.equal(journal.get(`${key}:funded`), null);
  }
});

test('signed bytes enter the journal before the send, and a wrong receipt or reply is refused', async () => {
  const signed = [], journal = journalOf();
  const {ask} = service({submit: body => ({...confirmed(body), transactionHash: hash(8)})});
  await assert.rejects(installAndFund({ask, sign: signer(signed), journal, key, policyId, agent, amount, onStep() {}}), /did not confirm/);
  assert.deepEqual(JSON.parse(journal.get(key)), {step: {action: 'create_wallet', payload: 'unsigned-create_wallet-1', hash: hash(1), expiresAt: JSON.parse(journal.get(key)).step.expiresAt}, signedPayload: 'signed-create_wallet-1', policyId, agent, amount, version: 2});
  const other = service({submit: confirmed});
  await assert.rejects(installAndFund({ask: async (path, body) => ({...await other.ask(path, body), policyId: 'other'}), sign: signer([]), journal: journalOf(), key, policyId, agent, amount, onStep() {}}), /different policy/);
  await assert.rejects(installAndFund({ask, sign: signer([]), journal: journalOf({[key]: '{bad'}), key, policyId, agent, amount, onStep() {}}), /unreadable/);
  // An empty signature, or a step that expired before it was signed, is never saved or sent.
  for (const [sign, prepared] of [[async () => '', step('create_wallet', 1)], [signer([]), {...step('create_wallet', 1), expiresAt: 1}]]) {
    const fresh = journalOf(), calls = [];
    const ask = async (path, body) => (calls.push(path), path === 'native/deploy/prepare' ? {policyId, wallet: 'CWALLET', step: prepared} : confirmed(body));
    await assert.rejects(installAndFund({ask, sign, journal: fresh, key, policyId, agent, amount, onStep() {}}), OwnerFlowError);
    assert.deepEqual([fresh.map.size, calls.includes('native/owner/submit')], [0, false]);
  }
});

test('a resume with another amount, agent or policy is refused before anything is sent', async () => {
  const pending = {step: savedStep('fund', 5), signedPayload: 'signed-fund-5', policyId, agent, amount};
  for (const [entries, changed] of [
    [{[key]: JSON.stringify(pending)}, {amount: '10'}],
    [{[key]: JSON.stringify(pending)}, {agent: 'OTHER'}],
    [{[key]: JSON.stringify({...pending, amount: undefined})}, {}],
    [{[`${key}:funded`]: JSON.stringify({policyId, agent, amount})}, {amount: '10'}],
    [{[`${key}:funded`]: '{bad'}, {}],
  ]) {
    const signed = [], journal = journalOf(entries), before = new Map(journal.map);
    const {ask, calls} = service({submit: confirmed});
    await assert.rejects(installAndFund({ask, sign: signer(signed), journal, key, policyId, agent, amount, onStep() {}, ...changed}),
      error => error instanceof OwnerFlowError && /original wallet setup/.test(error.message));
    assert.deepEqual([signed, calls], [[], []]);
    assert.deepEqual(journal.map, before);
  }
});

test('a saved step that names no inputs is not a match: nothing is sent, signed or reported done', async () => {
  const legacy = JSON.stringify({step: savedStep('fund', 5), signedPayload: 'signed-fund-5'});
  const journal = journalOf({[key]: legacy}), signed = [];
  const {ask, calls, state} = service({submit: confirmed});
  state.installed = true;
  await assert.rejects(installAndFund({ask, sign: signer(signed), journal, key, policyId, agent, amount, onStep() {}}),
    error => error instanceof OwnerFlowError && /original wallet setup/.test(error.message));
  assert.deepEqual([signed, calls, journal.get(key)], [[], [], legacy]);
});

test('a funded marker that names no inputs is not a match: the run reports no funding that it cannot show', async () => {
  const journal = journalOf({[`${key}:funded`]: 'confirmed'}), signed = [];
  const {ask, calls, state} = service({submit: confirmed});
  state.installed = true;
  await assert.rejects(installAndFund({ask, sign: signer(signed), journal, key, policyId, agent, amount, onStep() {}}),
    error => error instanceof OwnerFlowError && /original wallet setup/.test(error.message));
  assert.deepEqual([signed, calls, journal.get(`${key}:funded`)], [[], [], 'confirmed']);
});

test('a failed transaction is replaced only when the network holds that exact failure', async () => {
  const pending = {step: savedStep('create_wallet', 5), signedPayload: 'signed-create_wallet-5', policyId, agent, amount};
  const failed = body => {
    if (body.payload === pending.signedPayload) throw refusal('owner_transaction_failed', {policyId, action: 'create_wallet', transactionHash: hash(5), ledger: 9});
    return confirmed(body);
  };
  const chain = record => chainOf({history: txHash => {
    if (txHash !== hash(5)) return {hash: txHash, ledger: 7, successful: true};
    if (record instanceof Error) throw record;
    return record;
  }});
  for (const unproven of [new Error('offline'), null, 'missing', {hash: hash(5), ledger: 9, successful: true}, {hash: hash(5), ledger: 8, successful: false}, {hash: hash(6), ledger: 9, successful: false}]) {
    const signed = [], journal = journalOf({[key]: JSON.stringify(pending)});
    const {ask} = service({submit: failed});
    await assert.rejects(installAndFund({ask, sign: signer(signed), journal, key, policyId, agent, amount, onStep() {}}, chain(unproven)),
      error => error instanceof OwnerFlowError && error.code === 'owner_transaction_failed' && error.retry === false);
    assert.deepEqual(signed, []);
    assert.deepEqual(JSON.parse(journal.get(key)), pending);
  }
  const signed = [], journal = journalOf({[key]: JSON.stringify(pending)});
  const {ask} = service({submit: failed});
  const result = await installAndFund({ask, sign: signer(signed), journal, key, policyId, agent, amount, onStep() {}}, chain({hash: hash(5), ledger: 9, successful: false}));
  assert.deepEqual(signed, ['create_wallet']);
  assert.equal(result.wallet, 'CWALLET');
  assert.deepEqual(JSON.parse(journal.get(ownerArchiveKey(key, hash(5)))), {step: pending.step, signedPayload: pending.signedPayload});
});

test('a confirmation is trusted only when history holds that successful transaction', async () => {
  const history = replies => { let n = 0; return chainOf({history: txHash => {
    const reply = replies[Math.min(n++, replies.length - 1)];
    if (reply instanceof Error) throw reply;
    return reply === undefined ? {hash: txHash, ledger: 7, successful: true} : reply;
  }}); };
  for (const unproven of [[new Error('offline')], ['missing'], [null], [{hash: hash(1), ledger: 7, successful: false}], [{hash: hash(1), ledger: 8, successful: true}], [{hash: hash(2), ledger: 7, successful: true}], [{hash: hash(1), ledger: 0, successful: true}]]) {
    const signed = [], journal = journalOf();
    const {ask} = service({submit: confirmed});
    await assert.rejects(installAndFund({ask, sign: signer(signed), journal, key, policyId, agent, amount, onStep() {}}, history(unproven)),
      error => error instanceof OwnerFlowError && error.retry === true && /could not be checked/.test(error.message));
    // The signed bytes stay saved and nothing is marked as funded.
    assert.deepEqual(signed, ['create_wallet']);
    assert.equal(JSON.parse(journal.get(key)).signedPayload, 'signed-create_wallet-1');
    assert.equal(journal.get(`${key}:funded`), null);
  }
  // History that trails the network by one read still settles the step.
  const signed = [], journal = journalOf();
  const {ask} = service({submit: confirmed});
  const result = await installAndFund({ask, sign: signer(signed), journal, key, policyId, agent, amount, onStep() {}}, history(['missing', undefined]));
  assert.deepEqual(result.receipts.map(r => [r.action, r.ledger]), [['create_wallet', 7]]);
  // A settled reply that history does not confirm keeps the saved funding and records nothing.
  const pending = {step: savedStep('fund', 5), signedPayload: 'signed-fund-5', policyId, agent, amount};
  const kept = journalOf({[key]: JSON.stringify(pending)});
  const settled = service({submit: () => { throw refusal('owner_transaction_settled', {policyId, action: 'fund', transactionHash: hash(5), ledger: 7}); }});
  settled.state.installed = true;
  await assert.rejects(installAndFund({ask: settled.ask, sign: signer([]), journal: kept, key, policyId, agent, amount, onStep() {}}, history([{hash: hash(5), ledger: 7, successful: false}])), error => error.retry === true);
  assert.deepEqual(JSON.parse(kept.get(key)), pending);
  assert.equal(kept.get(`${key}:funded`), null);
});

const params = {daily_spending_limit: {Int: '50000000'}};
/** A service that prepares one `update_params` step for each asked change. */
function updates({submit, prepare}) {
  const calls = [], state = {prepared: 0};
  const ask = async (path, body) => {
    calls.push([path, body]);
    if (path === 'native/owner/prepare') return prepare ? prepare(body, state) : {policyId, step: step('update_params', ++state.prepared)};
    if (path === 'native/owner/submit') return submit(body, state);
    throw new Error(path);
  };
  return {ask, calls, state};
}

test('a params update signs one step, sends the typed values and is never signed again under its key', async () => {
  const signed = [], journal = journalOf();
  const {ask, calls} = updates({submit: confirmed});
  const input = {ask, sign: signer(signed), journal, key, policyId, params, expectedRevision: 3, onStep() {}};
  const result = await updateParams(input);
  assert.deepEqual([result.done, result.receipts.map(r => r.action)], [true, ['update_params']]);
  assert.deepEqual(signed, ['update_params']);
  assert.deepEqual(calls[0], ['native/owner/prepare', {policyId, action: 'update_params', params, expectedRevision: 3}]);
  assert.equal(journal.get(key), null);
  // The same change under the same key is done: nothing is prepared or signed.
  const again = await updateParams(input);
  assert.deepEqual([again.done, again.receipts.length, signed.length, calls.length], [true, 0, 1, 2]);
  // Another change under that key is refused before anything is sent.
  await assert.rejects(updateParams({...input, params: {daily_spending_limit: {Int: '1'}}}), error => error instanceof OwnerFlowError && !error.retry);
  assert.equal(calls.length, 2);
});

test('a resumed params update settles the saved signed step first and asks for no second signature', async () => {
  const signed = [], journal = journalOf();
  let lost = true;
  const {ask, calls} = updates({submit: body => {
    if (lost) throw refusal('owner_transaction_pending', {});
    return confirmed(body);
  }});
  const input = {ask, sign: signer(signed), journal, key, policyId, params, onStep() {}};
  await assert.rejects(updateParams(input), error => error.code === 'owner_transaction_pending' && error.retry === true);
  const saved = JSON.parse(journal.get(key));
  assert.equal(saved.signedPayload, 'signed-update_params-1');
  lost = false;
  const result = await updateParams(input);
  assert.deepEqual([result.done, result.receipts.length, signed.length], [true, 1, 1]);
  // The resume sent the saved bytes and prepared nothing new.
  assert.deepEqual(calls.filter(([path]) => path === 'native/owner/prepare').length, 1);
  assert.deepEqual(calls.at(-1), ['native/owner/submit', {policyId, payload: 'signed-update_params-1'}]);
  // A saved wallet setup step under this key belongs to other inputs and is refused.
  const other = journalOf({[key]: JSON.stringify({step: savedStep('fund', 4), signedPayload: 'signed-fund-4', policyId, agent, amount})});
  await assert.rejects(updateParams({...input, journal: other}), error => error instanceof OwnerFlowError && !error.retry);
});

test('a refused params update keeps the typed code of the service and signs nothing', async () => {
  for (const code of ['param_out_of_range', 'param_invalid', 'update_unavailable', 'revision_changed']) {
    const signed = [], journal = journalOf();
    const {ask} = updates({submit: confirmed, prepare: () => { throw refusal(code, {param: 'daily_spending_limit'}, 400); }});
    await assert.rejects(updateParams({ask, sign: signer(signed), journal, key, policyId, params, onStep() {}}),
      error => error instanceof OwnerFlowError && error.code === code && error.retry === false);
    assert.deepEqual([signed.length, journal.map.size], [0, 0]);
  }
  // A reply for another policy or another action is refused before the wallet opens.
  for (const reply of [{policyId: 'other', step: step('update_params', 1)}, {policyId, step: step('fund', 1)}, {policyId}]) {
    const signed = [];
    const {ask} = updates({submit: confirmed, prepare: () => reply});
    await assert.rejects(updateParams({ask, sign: signer(signed), journal: journalOf(), key, policyId, params, onStep() {}}), OwnerFlowError);
    assert.equal(signed.length, 0);
  }
  // No change, too many, or an invalid revision never reaches the service.
  const {ask, calls} = updates({submit: confirmed});
  await assert.rejects(updateParams({ask, sign: signer([]), journal: journalOf(), key, policyId, params: {}, onStep() {}}), error => error.code === 'param_invalid');
  const many = Object.fromEntries(Array.from({length: 33}, (_, i) => [`p${i}`, {Int: '1'}]));
  await assert.rejects(updateParams({ask, sign: signer([]), journal: journalOf(), key, policyId, params: many, onStep() {}}), error => error.code === 'param_invalid');
  await assert.rejects(updateParams({ask, sign: signer([]), journal: journalOf(), key, policyId, params, expectedRevision: -1, onStep() {}}), error => error.code === 'revision_changed');
  assert.equal(calls.length, 0);
});

// A keypair wallet: the rail sets up its account with one owner signature, and the owner approves its policy with one
// message signature. The fake rail reads an approval message as JSON and checks a signature as a digest of the signer.
const OWNER = 'OWNER', SERVER = 'SERVER';
const signatureOf = (account, digest) => Array.from(createHash('sha512').update(`${account}:${digest}`).digest());
const source = 'use allowit::prelude::*;\n';
const approvalMessage = (extra = {}) => JSON.stringify({policyId, revision: 2, wallet: 'WALLET-1', source, rules: ['payment_limit'], params: {payment_limit: {Int: '5'}}, ...extra});
const reviewed = () => ({source, rules: ['payment_limit'], params: {payment_limit: {Int: '5'}}});
const installed = wallet => ({wallet, source, rules: ['payment_limit'], params: {payment_limit: {Int: '1'}}});

/** The fake rail of keypair wallets, with the accounts that its setups created and the owner of each. */
function keypairRail({owners, installation = false} = {}) {
  const world = {created: [], owners: owners ?? new Map(), reads: [], sent: [], setups: new Set()};
  // The network of the fake rail: the setups it holds by hash, and how it answers the next send.
  world.held = new Map();
  world.send = 'ok';
  world.prepared = 0;
  const keypair = {
    prepare: async ({network: net, owner, agent: forAgent, server, amount: funding}) => {
      assert.equal(net, network);
      if (!/^[0-9]+(\.[0-9]{1,7})?$/.test(funding)) throw new Error('Enter an amount with at most seven decimals.');
      const wallet = `WALLET-${++world.prepared}`;
      const payload = `setup|${wallet}|${owner}|${forAgent}|${server}|${funding}`, txHash = sha(payload);
      world.setups.add(txHash);
      return {
        wallet,
        step: {action: 'set_up_wallet', payload, hash: txHash, expiresAt: Math.floor(Date.now() / 1000) + 300},
        // The new account's own signature joins the owner's.
        complete: ownerSigned => {
          if (ownerSigned !== `signed:${payload}`) throw new Error('The wallet signed with another account than the owner.');
          return `${ownerSigned}|countersigned|${world.validUntil ?? Math.floor(Date.now() / 1000) + 300}`;
        },
      };
    },
    read: (signedPayload, net) => {
      const [head, wallet, owner, forAgent, server, , mark, validUntil] = signedPayload.split('|');
      if (head !== 'signed:setup' || mark !== 'countersigned' || net !== network) return null;
      return {hash: sha(signedPayload.slice('signed:'.length, signedPayload.indexOf('|countersigned|'))), owner, wallet, agent: forAgent, server, validUntil: Number(validUntil)};
    },
    send: async (net, signedPayload, txHash) => {
      world.sent.push(signedPayload);
      if (world.send === 'lost') return null;
      const [, wallet, owner] = signedPayload.split('|');
      world.held.set(txHash, {hash: txHash, ledger: 8, successful: world.send !== 'failed'});
      if (world.send === 'failed') return null;
      if (!world.created.includes(wallet)) world.created.push(wallet);
      world.owners.set(wallet, owner);
      return 8;
    },
    configuration: (net, wallet, owner, forAgent, server) => ({wallet, owner, agent: forAgent, server}),
    // This rail sets up wallets of the network's own asset only.
    // A funding step that the fake service prepares is `unsigned-fund-<n>`, in the network's own asset too.
    checkAsset: (payload, net, asset) => {
      world.checked = (world.checked ?? 0) + 1;
      if (!(keypair.read(payload, net) || payload.startsWith('unsigned-fund-')) || (asset !== undefined && asset !== null))
        throw Object.assign(new Error('The wallet transaction moves another asset.'), {code: 'asset_mismatch'});
    },
  };
  const canonical = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v);
  const approval = {
    read: (message, net) => {
      if (net !== network || typeof message !== 'string') return null;
      try { return JSON.parse(message); } catch { return null; }
    },
    holds: (fields, wallet, policy) => fields.wallet === wallet && fields.source === policy.source && canonical(fields.params) === canonical(policy.params)
      && (policy.rules === undefined || canonical(fields.rules) === canonical(policy.rules)),
    step: message => ({action: 'approve_policy', payload: Buffer.from(message).toString('base64'), hash: sha(message), expiresAt: Math.floor(Date.now() / 1000) + 300}),
    walletOwner: async (net, wallet) => (world.reads.push(wallet), world.owners.get(wallet) ?? null),
    signedBy: (account, digest, signature) => JSON.stringify(signatureOf(account, digest)) === JSON.stringify(signature),
  };
  // A rail whose approval is held to the wallet's installation takes it as a fourth argument of `holds`.
  if (installation) {
    const holds = approval.holds;
    approval.holds = (fields, wallet, policy, held) => held?.wallet === wallet && holds(fields, wallet, policy);
  }
  // History holds what the fake network took; a setup that it never took is missing. Other steps settle in ledger 7.
  const history = txHash => world.held.get(txHash) ?? (world.setups.has(txHash) ? 'missing' : {hash: txHash, ledger: 7, successful: true});
  return {world, chain: chainOf({keypair, approval, history})};
}
/** The owner's wallet: it signs a setup and an approval, and records each step. */
const ownerSigns = (signed, account = OWNER) => async s => (signed.push(s.action),
  s.action === 'approve_policy' ? Buffer.from(signatureOf(account, s.hash)).toString('base64') : `signed:${s.payload}`);

/** A service for one keypair policy: the setup requirement, the registration, the approval and its confirmation. */
function keypairService({registerFails = 0, message} = {}) {
  const calls = [], state = {wallet: null, approved: false, registerFails};
  const ask = async (path, body) => {
    calls.push([path, body]);
    if (path === 'native/deploy/prepare') {
      if (!state.wallet) throw refusal('wallet_setup_required', {walletKind: 'native', policyId, network, owner: OWNER, agent, server: SERVER});
      return {policyId, installed: true, approved: state.approved, walletKind: 'native', wallet: state.wallet, installation: {wallet: state.wallet}};
    }
    if (path === 'native/register') {
      if (state.registerFails-- > 0) throw new Error('The service could not be reached.');
      state.wallet = body.configuration.wallet;
      return {registered: true, wallet: state.wallet, policyId: body.policyId};
    }
    if (path === 'native/approval') return {required: !state.approved, message: message ?? approvalMessage({wallet: state.wallet})};
    if (path === 'micro/allocation/confirm') {state.approved = true; return {active: true};}
    throw new Error(path);
  };
  return {ask, calls, state};
}

test('a Native deployment that names no wallet account signs no deployment step', async () => {
  const {world, chain} = keypairRail(), signed = [];
  // A reply of the reviewed kind that names no installed wallet and offers a step: a Native wallet is set up only by
  // the keypair setup, so the step is never signed.
  const ask = async path => {
    if (path === 'native/deploy/prepare') return {policyId, walletKind: 'native', step: step('create_wallet', 1)};
    throw new Error(path);
  };
  await assert.rejects(
    installAndFund({ask, sign: ownerSigns(signed), journal: journalOf(), key: 'flow', policyId, agent, amount, reviewed: reviewed(), walletKind: 'native', onStep() {}}, chain),
    error => error instanceof OwnerFlowError && /names no wallet account/.test(error.message));
  assert.deepEqual([signed, world.created], [[], []]);
});

test('a wallet setup that the service asks for another kind than the reviewed one is never signed', async () => {
  const {world, chain} = keypairRail(), signed = [];
  const service = keypairService();
  // The service's refusal names the wallet kind that it would set up: here not the reviewed Native wallet.
  const relabelled = async (path, body) => {
    try {
      return await service.ask(path, body);
    } catch (error) {
      if (error.code === 'wallet_setup_required') error.details = {...error.details, walletKind: 'standard'};
      throw error;
    }
  };
  await assert.rejects(
    installAndFund({ask: relabelled, sign: ownerSigns(signed), journal: journalOf(), key: 'flow', policyId, agent, amount, reviewed: reviewed(), walletKind: 'native', onStep() {}}, chain),
    error => error instanceof OwnerFlowError && /another wallet kind/.test(error.message));
  assert.deepEqual([signed, world.created, service.calls.map(([path]) => path)], [[], [], ['native/deploy/prepare']]);
});

test('a keypair policy deploys with two owner signatures: the wallet setup and the approval of the policy', async () => {
  const {world, chain} = keypairRail(), signed = [], journal = journalOf();
  const {ask, calls, state} = keypairService();
  const input = {ask, sign: ownerSigns(signed), journal, key: 'flow', policyId, agent, amount, reviewed: reviewed(), walletKind: 'native', onStep() {}};
  const result = await installAndFund(input, chain);
  assert.deepEqual(signed, ['set_up_wallet', 'approve_policy']);
  assert.equal(result.wallet, state.wallet);
  assert.deepEqual(result.receipts.map(r => r.action), ['set_up_wallet', 'approve_policy']);
  // One setup created and funded the account: no funding step and no server step.
  assert.deepEqual(world.created, [state.wallet]);
  assert.deepEqual(calls.map(([path]) => path), ['native/deploy/prepare', 'native/register', 'native/deploy/prepare', 'native/approval', 'micro/allocation/confirm']);
  assert.deepEqual(calls[1][1], {configuration: {wallet: state.wallet, owner: OWNER, agent, server: SERVER}, policyId});
  const confirm = calls[4][1];
  assert.deepEqual([confirm.id, confirm.revision, confirm.sourceApproval.length, confirm.sourceApproval[0].signer], [policyId, 2, 1, OWNER]);
  assert.deepEqual(confirm.sourceApproval[0].signature, signatureOf(OWNER, sha(approvalMessage({wallet: state.wallet}))));
  assert.equal(journal.get('flow:wallet-setup'), null);
  assert.deepEqual(JSON.parse(journal.get('flow:funded')), {policyId, agent, amount});
  // The deployed policy signs nothing again.
  const again = await installAndFund(input, chain);
  assert.deepEqual([again.wallet, again.receipts.length, signed.length, world.created.length], [state.wallet, 0, 2, 1]);
});

test('a registration that fails keeps the signed setup: the next run registers the same wallet and signs no second one', async () => {
  const {world, chain} = keypairRail(), signed = [], journal = journalOf();
  const {ask, state} = keypairService({registerFails: 1});
  const input = {ask, sign: ownerSigns(signed), journal, key: 'flow', policyId, agent, amount, reviewed: reviewed(), walletKind: 'native', onStep() {}};
  await assert.rejects(installAndFund(input, chain), /could not be reached/);
  assert.ok(journal.get('flow:wallet-setup'));
  const result = await installAndFund(input, chain);
  assert.deepEqual([result.wallet, state.wallet, world.created.length], [world.created[0], world.created[0], 1]);
  assert.deepEqual(signed, ['set_up_wallet', 'approve_policy']);
  // Roles that name another agent or policy are refused before anything is signed.
  const {ask: other} = keypairService();
  const wrong = async (path, body) => {
    try {return await other(path, body);} catch (error) {
      if (error.code === 'wallet_setup_required') error.details.agent = 'OTHER';
      throw error;
    }
  };
  await assert.rejects(installAndFund({...input, ask: wrong, journal: journalOf(), key: 'other'}, chain), error => error instanceof OwnerFlowError && /named no roles/.test(error.message));
  assert.equal(signed.length, 2);
  // A setup that the rail cannot prepare, or that the owner's wallet signed wrongly, is refused and saves nothing.
  const refused = new Error('The owner account could not be read from the network.');
  for (const [failing, sign, expected] of [
    [{...chain, keypairSetup: {...chain.keypairSetup, prepare: async () => { throw refused; }}}, ownerSigns([]), /owner account could not be read/],
    [chain, async () => 'signed:another transaction', /another account than the owner/],
  ]) {
    const kept = journalOf();
    await assert.rejects(installAndFund({...input, sign, ask: keypairService().ask, journal: kept, key: 'k'}, failing),
      error => error instanceof OwnerFlowError && error.retry === false && expected.test(error.message));
    assert.equal(kept.map.size, 0);
  }
  // A network whose rail sets up no account refuses the setup.
  await assert.rejects(installAndFund({...input, ask: keypairService().ask, journal: journalOf(), key: 'k'}), /sets up no wallet account/);
});

test('a setup whose result is unknown stays saved and is settled before anything is signed again', async () => {
  const {world, chain} = keypairRail(), signed = [], journal = journalOf();
  const input = {ask: keypairService().ask, sign: ownerSigns(signed), journal, key: 'flow', policyId, agent, amount, reviewed: reviewed(), walletKind: 'native', onStep() {}};
  world.send = 'lost';
  await assert.rejects(installAndFund(input, chain), error => error instanceof OwnerFlowError && error.retry === true && /did not confirm the wallet setup/.test(error.message));
  const saved = JSON.parse(journal.get('flow:wallet-setup'));
  assert.deepEqual([saved.owner, saved.agent, saved.server, saved.amount], [OWNER, agent, SERVER, amount]);
  // The network has no record yet and the time bound lasts: the same bytes go again, and nothing is signed.
  world.send = 'ok';
  const result = await installAndFund(input, chain);
  assert.deepEqual([result.wallet, world.sent.length, world.sent[0] === world.sent[1]], ['WALLET-1', 2, true]);
  assert.deepEqual(signed, ['set_up_wallet', 'approve_policy']);
  // Another agent key or amount never replaces a saved signed setup.
  const other = journalOf({'flow:wallet-setup': JSON.stringify(saved)});
  for (const changed of [{agent: 'OTHER-AGENT'}, {amount: '6'}]) {
    const service = keypairService();
    const ask = async (path, body) => {
      try { return await service.ask(path, body); } catch (error) { if (error.details) error.details.agent = body.agent; throw error; }
    };
    await assert.rejects(installAndFund({...input, ask, journal: other, ...changed}, chain), /another agent key or amount/);
  }
  assert.equal(JSON.parse(other.get('flow:wallet-setup')).signedPayload, saved.signedPayload);
  // Unreadable saved bytes are never replaced.
  await assert.rejects(installAndFund({...input, ask: keypairService().ask, journal: journalOf({'flow:wallet-setup': '{"hash":"x"}'})}, chain), /unreadable/);
  assert.equal(signed.length, 2);
});

test('a saved setup is replaced only when the network proves that it never applied', async () => {
  const lost = async (validUntil) => {
    const rail = keypairRail(), journal = journalOf();
    rail.world.send = 'lost';
    rail.world.validUntil = validUntil;
    const input = {ask: keypairService().ask, sign: ownerSigns([]), journal, key: 'flow', policyId, agent, amount, reviewed: reviewed(), walletKind: 'native', onStep() {}};
    await assert.rejects(installAndFund(input, rail.chain), /did not confirm the wallet setup/);
    rail.world.send = 'ok';
    return {...rail, journal, input, saved: JSON.parse(journal.get('flow:wallet-setup'))};
  };
  // The network holds the setup as failed: it created nothing, and a new setup with a new account is signed.
  const failed = await lost();
  failed.world.held.set(failed.saved.hash, {hash: failed.saved.hash, ledger: 9, successful: false});
  const replaced = await installAndFund({...failed.input, sign: ownerSigns([])}, failed.chain);
  assert.equal(replaced.wallet, 'WALLET-2');
  // Past its time bound, the rail decides: an applied setup is done, a setup that never applied is replaced, and an
  // unclear answer keeps it saved.
  const past = Math.floor(Date.now() / 1000) - 60;
  for (const [expired, wallet] of [[async () => ({ledger: 11}), 'WALLET-1'], [async () => null, 'WALLET-2'], [async () => { throw new Error('unchecked'); }, null]]) {
    const run = await lost(past);
    if (wallet === 'WALLET-1') run.world.created.push('WALLET-1'), run.world.owners.set('WALLET-1', OWNER);
    const chain = {...run.chain, expiredRecord: expired};
    if (wallet) assert.equal((await installAndFund(run.input, chain)).wallet, wallet);
    else {
      await assert.rejects(installAndFund(run.input, chain), error => error.retry === true && /did not confirm the wallet setup/.test(error.message));
      assert.equal(JSON.parse(run.journal.get('flow:wallet-setup')).hash, run.saved.hash);
    }
  }
  // An unclear record keeps the setup saved.
  const unclear = await lost();
  await assert.rejects(installAndFund(unclear.input, {...unclear.chain, transaction: async () => null}), /did not confirm the wallet setup/);
  await assert.rejects(installAndFund(unclear.input, {...unclear.chain, transaction: async () => ({hash: hash(3), ledger: 5, successful: true})}), /did not confirm the wallet setup/);
  await assert.rejects(installAndFund(unclear.input, {...unclear.chain, transaction: async () => ({hash: unclear.saved.hash, ledger: 5})}), /did not confirm the wallet setup/);
  assert.equal(JSON.parse(unclear.journal.get('flow:wallet-setup')).hash, unclear.saved.hash);
});

test('a registration whose reply is lost funds nothing again: the retained setup records its funding', async () => {
  const {world, chain} = keypairRail(), signed = [], journal = journalOf();
  const {ask: service, calls, state} = keypairService();
  let lose = true;
  const ask = async (path, body) => {
    const reply = await service(path, body);
    if (path === 'native/register' && lose) {lose = false; throw new Error('The reply was lost.');}
    return reply;
  };
  const input = {ask, sign: ownerSigns(signed), journal, key: 'flow', policyId, agent, amount, reviewed: reviewed(), walletKind: 'native', onStep() {}};
  await assert.rejects(installAndFund(input, chain), /reply was lost/);
  assert.ok(journal.get('flow:wallet-setup'));
  const result = await installAndFund(input, chain);
  assert.equal(result.wallet, state.wallet);
  assert.deepEqual(signed, ['set_up_wallet', 'approve_policy']);
  assert.equal(world.created.length, 1);
  assert.ok(!calls.some(([path, body]) => path === 'native/owner/prepare' && body?.action === 'fund'));
  assert.deepEqual(JSON.parse(journal.get('flow:funded')), {policyId, agent, amount});
  assert.equal(journal.get('flow:wallet-setup'), null);
});

test('a retained setup of other inputs is refused and kept: a changed amount funds nothing twice', async () => {
  const {world, chain} = keypairRail(), signed = [], journal = journalOf();
  const {ask: service, calls} = keypairService();
  let lose = true;
  const ask = async (path, body) => {
    const reply = await service(path, body);
    if (path === 'native/register' && lose) {lose = false; throw new Error('The reply was lost.');}
    return reply;
  };
  const input = {ask, sign: ownerSigns(signed), journal, key: 'flow', policyId, agent, amount, reviewed: reviewed(), walletKind: 'native', onStep() {}};
  await assert.rejects(installAndFund(input, chain), /reply was lost/);
  const retained = journal.get('flow:wallet-setup');
  await assert.rejects(installAndFund({...input, amount: '6'}, chain), error => error instanceof OwnerFlowError && /original wallet setup/.test(error.message));
  assert.equal(journal.get('flow:wallet-setup'), retained);
  assert.deepEqual([signed, world.created.length], [['set_up_wallet'], 1]);
  assert.ok(!calls.some(([path, body]) => path === 'native/owner/prepare' && body?.action === 'fund'));
});

test('an installed keypair wallet that this workflow did not fund is funded by the owner', async () => {
  const {chain} = keypairRail(), signed = [], calls = [];
  const ask = async (path, body) => {
    calls.push([path, body]);
    if (path === 'native/deploy/prepare') return {policyId, installed: true, approved: true, walletKind: 'native', wallet: 'WALLET-9', installation: {wallet: 'WALLET-9'}};
    if (path === 'native/owner/prepare') return {policyId, step: step('fund', 4)};
    if (path === 'native/owner/submit') return confirmed({payload: 'x-fund-4'});
    throw new Error(path);
  };
  const result = await installAndFund({ask, sign: ownerSigns(signed), journal: journalOf(), key: 'existing', policyId, agent, amount, walletKind: 'native', onStep() {}}, chain);
  assert.equal(result.wallet, 'WALLET-9');
  assert.ok(calls.some(([path, body]) => path === 'native/owner/prepare' && body.action === 'fund' && body.amount === amount));
  assert.deepEqual(signed, ['fund']);
  assert.deepEqual(result.receipts.map(r => r.action), ['fund']);
});

test('a deployment signs the approval only of the reviewed policy for the new wallet account, by its owner', async () => {
  for (const [name, message, policy, expected] of [
    ['another source', approvalMessage({wallet: 'WALLET-1', source: 'other'}), reviewed(), /differs from the policy/],
    ['a raised limit', approvalMessage({wallet: 'WALLET-1', params: {payment_limit: {Int: '500'}}}), reviewed(), /differs from the policy/],
    ['another wallet', approvalMessage({wallet: 'WALLET-7'}), reviewed(), /differs from the policy/],
    ['another policy', approvalMessage({wallet: 'WALLET-1', policyId: 'policy-2'}), reviewed(), /differs from the policy/],
    ['an unreadable message', 'not an approval', reviewed(), /differs from the policy/],
    ['other rules', approvalMessage({wallet: 'WALLET-1'}), {...reviewed(), rules: []}, /differs from the policy/],
    ['nothing reviewed', approvalMessage({wallet: 'WALLET-1'}), undefined, /reviewed is missing/],
  ]) {
    const {chain} = keypairRail(), signed = [];
    const {ask} = keypairService({message});
    await assert.rejects(installAndFund({ask, sign: ownerSigns(signed), journal: journalOf(), key: 'flow', policyId, agent, amount, reviewed: policy, walletKind: 'native', onStep() {}}, chain), expected, name);
    // Without the reviewed policy no step can be compared with it: not even the setup is signed.
    assert.deepEqual(signed, policy ? ['set_up_wallet'] : [], name);
  }
  // Rules that the host does not state are left to the service.
  const {chain} = keypairRail(), signed = [];
  const {source: text, params: values} = reviewed();
  const result = await installAndFund({ask: keypairService().ask, sign: ownerSigns(signed), journal: journalOf(), key: 'r', policyId, agent, amount, reviewed: {source: text, params: values}, walletKind: 'native', onStep() {}}, chain);
  assert.deepEqual([result.wallet, signed], ['WALLET-1', ['set_up_wallet', 'approve_policy']]);
  // An owner that the network cannot name, or a signature of another account, sends nothing.
  for (const [owners, sign, expected, retry] of [
    [new Map(), ownerSigns([]), /could not be read/, true],
    [undefined, ownerSigns([], 'STRANGER'), /is not the owner account's signature of this approval/, false],
    [undefined, async () => '', /did not return a message signature/, false],
    [undefined, async () => 'not base64!', /did not return a message signature/, false],
    // A signature of another length reaches the rail's check, which refuses it. Three bytes name no other signer.
    [undefined, async () => Buffer.from([1, 2, 3]).toString('base64'), /is not the owner account's signature of this approval/, false],
  ]) {
    const {chain: other, world} = keypairRail({owners});
    const {ask, calls} = keypairService();
    // The setup records its own owner unless the test empties the record after it.
    const send = other.keypairSetup.send;
    other.keypairSetup.send = async (...args) => { const ledger = await send(...args); if (owners) world.owners.clear(); return ledger; };
    const signing = async s => s.action === 'set_up_wallet' ? `signed:${s.payload}` : sign(s);
    await assert.rejects(installAndFund({ask, sign: signing, journal: journalOf(), key: 'o', policyId, agent, amount, reviewed: reviewed(), walletKind: 'native', onStep() {}}, other),
      error => error instanceof OwnerFlowError && expected.test(error.message) && error.retry === retry);
    assert.ok(!calls.some(([path]) => path === 'micro/allocation/confirm'));
  }
});

// TASK-1317: a refusal of an owner step gives its reason and the next step. It claims nothing about what the run signed
// or sent: here the setup of the same run was signed, sent and registered, and it funded the wallet.
test('a refused approval after a setup that funded the wallet claims nothing about what was signed or sent', async () => {
  const claim = CLAIM;
  for (const [name, {owners, sign, message, policy = reviewed()}, expected] of [
    // The diagnosis of a signature that does not verify for the owner is TASK-1252's: this test fixes no wording of it.
    ['a signature that is not the owner\'s', {sign: ownerSigns([], 'STRANGER')}, /owner account/],
    ['the owner cannot be read', {owners: new Map(), sign: ownerSigns([])}, /^The owner of the wallet account could not be read from the network\. Resume to read it again\.$/],
    ['another policy', {sign: ownerSigns([]), message: approvalMessage({wallet: 'WALLET-1', source: 'other'})}, /^The approval differs from the policy that you reviewed or from its wallet account\.$/],
  ]) {
    const {chain, world} = keypairRail({owners}), journal = journalOf(), signed = [];
    const {ask, calls, state} = keypairService({message});
    const send = chain.keypairSetup.send;
    chain.keypairSetup.send = async (...args) => { const ledger = await send(...args); if (owners) world.owners.clear(); return ledger; };
    const signing = async s => s.action === 'set_up_wallet' ? (signed.push(s.action), `signed:${s.payload}`) : sign(s);
    const error = await installAndFund({ask, sign: signing, journal, key: 'flow', policyId, agent, amount, reviewed: policy, walletKind: 'native', onStep() {}}, chain).then(() => null, e => e);
    assert.ok(error instanceof OwnerFlowError, name);
    // The setup of this run was signed and sent, the service registered the wallet, and the setup funded it.
    assert.deepEqual([signed, world.sent.length, world.created, state.wallet], [['set_up_wallet'], 1, ['WALLET-1'], 'WALLET-1'], name);
    assert.deepEqual(JSON.parse(journal.get('flow:funded')), {policyId, agent, amount}, name);
    // The approval did not reach the service, and the message gives the reason and no claim.
    assert.ok(!calls.some(([path]) => path === 'micro/allocation/confirm'), name);
    assert.match(error.message, expected, name);
    assert.doesNotMatch(error.message, claim, name);
  }
  // Without the reviewed policy no step can be compared with the owner's request: the setup is not signed either, and
  // the message gives the reason and no claim.
  {
    const {chain, world} = keypairRail(), signed = [];
    const {ask, state} = keypairService();
    const error = await installAndFund({ask, sign: async s => (signed.push(s.action), `signed:${s.payload}`), journal: journalOf(), key: 'flow', policyId, agent, amount,
      reviewed: null, walletKind: 'native', onStep() {}}, chain).then(() => null, e => e);
    assert.equal(error.message, 'The policy that you reviewed is missing, so this step cannot be compared with it.');
    assert.deepEqual([signed, world.sent.length, world.created, state.wallet], [[], 0, [], null]);
    assert.doesNotMatch(error.message, claim);
  }
  // A network that signs no approval says that and no more.
  const {chain, world} = keypairRail(), journal = journalOf();
  delete chain.approval;
  const error = await installAndFund({ask: keypairService().ask, sign: ownerSigns([]), journal, key: 'flow', policyId, agent, amount, reviewed: reviewed(), walletKind: 'native', onStep() {}}, chain).then(() => null, e => e);
  assert.deepEqual(world.created, ['WALLET-1']);
  assert.equal(error.message, 'This network signs no policy approval.');
});

// TASK-1251: a rail refuses a wallet setup that the owner's account cannot pay for, before any signature. Its typed code
// reaches the host in `OwnerFlowError.code`, with the rail's own text, which says what the owner does next.
test('a setup that the rail refuses with a typed code keeps the code and the rail\'s text', async () => {
  const run = async cause => {
    const {chain} = keypairRail(), journal = journalOf(), signed = [];
    chain.keypairSetup.prepare = async () => { throw cause; };
    const error = await installAndFund({ask: keypairService().ask, sign: ownerSigns(signed), journal, key: 'flow', policyId, agent, amount, reviewed: reviewed(), walletKind: 'native', onStep() {}}, chain).then(() => null, e => e);
    assert.ok(error instanceof OwnerFlowError);
    assert.deepEqual([error.retry, signed, journal.map.size], [false, [], 0]);
    return error;
  };
  for (const [code, text] of [
    ['owner_account_unfunded', 'The network holds no account for the owner address. Fund that address to create the account, then set up the wallet again.'],
    ['owner_balance_low', 'The owner account can spend 1 unit above its own reserve, and this setup needs 8 units. Add funds to the owner account or lower the funding, then set up the wallet again.'],
  ]) {
    const error = await run(Object.assign(new Error(text), {code}));
    assert.deepEqual([error.code, error.message], [code, text]);
  }
  // A `code` that has not the form of a code names nothing, and neither does a getter that throws.
  const throwing = new Error('unread');
  Object.defineProperty(throwing, 'code', {get() { throw new Error('no'); }});
  for (const cause of [Object.assign(new Error('x'), {code: -4}), Object.assign(new Error('x'), {code: 'Not A Code'}), new Error('x'), throwing])
    assert.equal((await run(cause)).code, null);
});

// TASK-1252: the workflow names another signer only when it is proven. A signature that does not verify for the owner
// shows that the owner's signature is absent, never who signed.
test('an approval signature that does not verify names no other signer', async () => {
  for (const sign of [ownerSigns([], 'STRANGER'), async () => Buffer.from([1, 2, 3]).toString('base64')]) {
    const {chain} = keypairRail(), journal = journalOf();
    const error = await installAndFund({ask: keypairService().ask, sign: async s => s.action === 'set_up_wallet' ? `signed:${s.payload}` : sign(s), journal, key: 'flow', policyId, agent, amount, reviewed: reviewed(), walletKind: 'native', onStep() {}}, chain).then(() => null, e => e);
    assert.ok(error instanceof OwnerFlowError);
    assert.equal(error.code, 'wallet_signing_failed');
    assert.doesNotMatch(error.message, /another account/);
    assert.equal(error.message, 'The signature that your wallet returned is not the owner account\'s signature of this approval. Select the owner account in your wallet and sign again.');
    assert.doesNotMatch(error.message, CLAIM);
  }
});

test('no code line of the owner workflow holds a past claim of nothing signed, sent or saved', async () => {
  const text = await readFile(new URL('../src/owner-workflow.js', import.meta.url), 'utf8');
  // Every line that is no comment: an error text, and a text that a caller passes to a helper on its own line.
  const code = text.split('\n').filter(line => !/^\s*(\/\/|\/\*|\*)/.test(line));
  assert.ok(code.length > 300);
  assert.deepEqual(code.filter(line => CLAIM.test(line)), []);
  // The pattern finds the claims that the workflow made.
  for (const made of ['Nothing was sent; sign with the owner account.', 'It stays saved; nothing was signed.', 'The approval was not sent', 'No transaction was sent.', 'This step signed nothing'])
    assert.match(made, CLAIM, made);
});

/** A service that prepares a keypair wallet's change as an approval message. */
function approvals(message, answers) {
  const submitted = [], state = {prepares: 0};
  const ask = async (path, body) => {
    if (path === 'native/owner/prepare') {state.prepares++; return {policyId, approval: {message: typeof message === 'function' ? message(state) : message}};}
    if (path === 'native/owner/submit') {submitted.push(body); return answers.shift()();}
    throw new Error(path);
  };
  return {ask, submitted, state};
}
const done = () => ({policyId, action: 'update_params', status: 'confirmed'});
const change = {payment_limit: {Int: '5'}};

/**
 * A fake rail whose wallets hold one asset: the setup takes it, the signed bytes name it, the installation document
 * states it and an approval holds only in it. A wallet without an asset holds the asset of the network itself.
 */
function assetRail() {
  const {world, chain} = keypairRail();
  world.assets = new Map();
  world.preparedAssets = [];
  const base = chain.keypairSetup, own = {symbol: 'NET', issuer: null};
  const keypairSetup = {
    ...base,
    prepare: async input => {
      world.preparedAssets.push(input.asset);
      const prepared = await base.prepare(input);
      world.assets.set(prepared.wallet, input.asset?.issuer ? input.asset : own);
      return prepared;
    },
    // The fake bytes state their funding in their sixth field, and the rail reads it back.
    read: (signedPayload, net) => {
      const read = base.read(signedPayload, net);
      return read ? {...read, asset: world.assets.get(read.wallet) ?? own, amount: signedPayload.split('|')[5]} : null;
    },
    configuration: (net, wallet, owner, forAgent, server, asset) => ({...base.configuration(net, wallet, owner, forAgent, server), asset: asset?.issuer ? asset : own}),
    // A funding step names its asset after the step: `unsigned-fund-<n>|<symbol>|<issuer>`, or none for `own`.
    checkAsset: (signedPayload, net, asset) => {
      const read = base.read(signedPayload, net), [head, symbol, issuer] = signedPayload.split('|');
      const funding = head.startsWith('unsigned-fund-') ? (symbol ? {symbol, issuer} : own) : null;
      const held = read ? world.assets.get(read.wallet) ?? own : funding, expected = asset?.issuer ? asset : own;
      if (!held || held.symbol !== expected.symbol || held.issuer !== expected.issuer)
        throw Object.assign(new Error('The signed wallet setup is for another asset than the reviewed policy.'), {code: 'asset_mismatch'});
    },
  };
  const sameAsset = (stated, asset) => (asset?.issuer ? asset.symbol === stated?.symbol && asset.issuer === stated?.issuer : stated?.issuer === null);
  const approval = {...chain.approval, holds: (fields, wallet, policy) => chain.approval.holds(fields, wallet, policy) && sameAsset(fields.asset, policy.asset)};
  return {world, chain: {...chain, keypairSetup, approval}};
}
const TKN = {symbol: 'TKN', issuer: 'ISSUER'}, NET = {symbol: 'NET', issuer: null};

test('a keypair wallet holds the asset of the reviewed policy: the setup, the installation document and the approval name it', async () => {
  const {world, chain} = assetRail(), signed = [], journal = journalOf();
  const service = keypairService();
  const ask = async (path, body) => path === 'native/approval' && service.state.wallet && !service.state.approved
    ? (service.calls.push([path, body]), {required: true, message: approvalMessage({wallet: service.state.wallet, asset: TKN})}) : service.ask(path, body);
  const input = {ask, sign: ownerSigns(signed), journal, key: 'flow', policyId, agent, amount, reviewed: {...reviewed(), asset: TKN}, walletKind: 'native', onStep() {}};
  const result = await installAndFund(input, chain);
  assert.deepEqual(signed, ['set_up_wallet', 'approve_policy']);
  // The rail's setup hook got the asset, and the server registers the document of that asset.
  assert.deepEqual(world.preparedAssets, [TKN]);
  const registered = service.calls.find(([path]) => path === 'native/register')[1];
  assert.deepEqual(registered, {configuration: {wallet: result.wallet, owner: OWNER, agent, server: SERVER, asset: TKN}, policyId});
  assert.equal(service.state.approved, true);
});

test('an approval in another asset than the reviewed policy\'s is not signed', async () => {
  for (const [stated, policyAsset] of [[NET, TKN], [TKN, undefined], [TKN, null], [TKN, NET], [{symbol: 'TKN', issuer: 'OTHER'}, TKN]]) {
    const {chain} = assetRail(), signed = [];
    const service = keypairService();
    const ask = async (path, body) => path === 'native/approval' ? {required: true, message: approvalMessage({wallet: service.state.wallet, asset: stated})} : service.ask(path, body);
    const policy = policyAsset === undefined ? reviewed() : {...reviewed(), asset: policyAsset};
    await assert.rejects(installAndFund({ask, sign: ownerSigns(signed), journal: journalOf(), key: 'flow', policyId, agent, amount, reviewed: policy, walletKind: 'native', onStep() {}}, chain),
      /differs from the policy that you reviewed/, JSON.stringify([stated, policyAsset]));
    // The setup is signed for the asset of the reviewed policy; no approval is.
    assert.deepEqual(signed, ['set_up_wallet']);
  }
  // Without an asset in the reviewed policy the wallet holds the network's own asset, and so does the approval.
  const {world, chain} = assetRail(), signed = [];
  const service = keypairService();
  const ask = async (path, body) => path === 'native/approval' ? {required: !service.state.approved, message: approvalMessage({wallet: service.state.wallet, asset: NET})} : service.ask(path, body);
  await installAndFund({ask, sign: ownerSigns(signed), journal: journalOf(), key: 'flow', policyId, agent, amount, reviewed: reviewed(), walletKind: 'native', onStep() {}}, chain);
  assert.deepEqual([signed, world.preparedAssets], [['set_up_wallet', 'approve_policy'], [null]]);
});

test('a saved signed setup of another asset is kept and refused: a resume never registers a wallet of the wrong asset', async () => {
  // The registration fails once, so the signed setup of a TKN wallet stays in the journal.
  const {world, chain} = assetRail(), signed = [], journal = journalOf();
  const service = keypairService({registerFails: 1});
  const input = asset => ({ask: service.ask, sign: ownerSigns(signed), journal, key: 'flow', policyId, agent, amount, reviewed: asset === undefined ? reviewed() : {...reviewed(), asset}, walletKind: 'native', onStep() {}});
  await assert.rejects(installAndFund(input(TKN), chain));
  const saved = journal.get('flow:wallet-setup');
  assert.ok(saved);
  // A resume that reviews the same policy in another asset, or in none, signs nothing and keeps the saved setup.
  for (const other of [undefined, null, NET, {symbol: 'TKN', issuer: 'OTHER'}, {symbol: 'OTH', issuer: 'ISSUER'}]) {
    await assert.rejects(installAndFund(input(other), chain), error => error instanceof OwnerFlowError && error.code === 'asset_mismatch' && error.retry === false, JSON.stringify(other));
    assert.equal(journal.get('flow:wallet-setup'), saved);
  }
  assert.deepEqual([signed, world.created.length, service.state.wallet], [['set_up_wallet'], 1, null]);
  // The resume with the asset of the setup registers that wallet and signs no second setup.
  const ask = async (path, body) => path === 'native/approval' ? {required: !service.state.approved, message: approvalMessage({wallet: service.state.wallet, asset: TKN})} : service.ask(path, body);
  const result = await installAndFund({...input(TKN), ask}, chain);
  assert.deepEqual([signed, world.created, result.wallet], [['set_up_wallet', 'approve_policy'], [service.state.wallet], service.state.wallet]);
});

test('the signed setup bytes decide the funded amount: a saved amount that differs from them funds nothing and registers nothing', async () => {
  // The registration fails once, so the signed setup that funds 5 stays in the journal.
  const {world, chain} = assetRail(), signed = [], journal = journalOf();
  const service = keypairService({registerFails: 1});
  const input = funding => ({ask: service.ask, sign: ownerSigns(signed), journal, key: 'flow', policyId, agent, amount: funding, reviewed: {...reviewed(), asset: TKN}, walletKind: 'native', onStep() {}});
  await assert.rejects(installAndFund(input('5'), chain));
  const saved = JSON.parse(journal.get('flow:wallet-setup'));
  assert.equal(saved.amount, '5');
  // The saved amount is rewritten to 10. The bytes still fund 5, so a resume for 10 is refused and keeps the setup.
  const rewritten = JSON.stringify({...saved, amount: '10'});
  journal.set('flow:wallet-setup', rewritten);
  await assert.rejects(installAndFund(input('10'), chain), error => error instanceof OwnerFlowError && /another agent key or amount is saved/.test(error.message) && error.retry === false);
  assert.deepEqual([journal.get('flow:wallet-setup'), signed, world.created.length, service.state.wallet], [rewritten, ['set_up_wallet'], 1, null]);
  // The same amount in another spelling is the same amount.
  journal.set('flow:wallet-setup', JSON.stringify({...saved, amount: '5.0'}));
  const ask = async (path, body) => path === 'native/approval' ? {required: !service.state.approved, message: approvalMessage({wallet: service.state.wallet, asset: TKN})} : service.ask(path, body);
  const result = await installAndFund({...input('5.0'), ask}, chain);
  assert.deepEqual([signed, world.created, result.wallet], [['set_up_wallet', 'approve_policy'], [service.state.wallet], service.state.wallet]);
});

test('a keypair change approves only in the asset of the installed policy that the owner reviewed', async () => {
  const {world, chain} = assetRail(), signed = [];
  world.owners.set('WALLET-1', OWNER);
  const attempt = (stated, asset, n) => updateParams({ask: approvals(approvalMessage({revision: 3, asset: stated}), [done]).ask, sign: ownerSigns(signed), journal: journalOf(),
    key: `change-${n}`, policyId, params: change, installed: asset === undefined ? installed('WALLET-1') : {...installed('WALLET-1'), asset}, onStep() {}}, chain);
  // The approval names another asset than the installed policy's: nothing is signed.
  let n = 0;
  for (const [stated, policyAsset] of [[NET, TKN], [TKN, undefined], [TKN, null], [TKN, NET], [{symbol: 'TKN', issuer: 'OTHER'}, TKN]])
    await assert.rejects(attempt(stated, policyAsset, ++n), OwnerFlowError, JSON.stringify([stated, policyAsset]));
  assert.deepEqual(signed, []);
  const result = await attempt(TKN, TKN, ++n);
  assert.deepEqual([result.done, signed], [true, ['approve_policy']]);
  // An installed policy that states no asset approves in the network's own asset, as before.
  assert.equal((await attempt(NET, undefined, ++n)).done, true);
});

test('a value change of a keypair wallet is one approval signature and no transaction', async () => {
  const {world, chain} = keypairRail({owners: new Map([['WALLET-1', OWNER]])}), signed = [], journal = journalOf();
  const message = approvalMessage({revision: 3});
  const {ask, submitted} = approvals(message, [done]);
  const input = {ask, sign: ownerSigns(signed), journal, key: 'change', policyId, params: change, installed: installed('WALLET-1'), onStep() {}};
  const result = await updateParams(input, chain);
  assert.deepEqual([result.done, result.receipts.map(r => r.action), signed], [true, ['update_params'], ['approve_policy']]);
  assert.deepEqual(world.reads, ['WALLET-1']);
  assert.deepEqual([submitted[0].policyId, submitted[0].payload, submitted[0].sourceApproval[0].signer], [policyId, message, OWNER]);
  assert.deepEqual(submitted[0].sourceApproval[0].signature, signatureOf(OWNER, sha(message)));
  // A confirmed change is not prepared or signed again.
  const again = await updateParams(input, chain);
  assert.deepEqual([again.done, again.receipts.length, signed.length, submitted.length], [true, 0, 1, 1]);
});

test('a keypair change signs only the reviewed policy with the requested value', async () => {
  const {chain} = keypairRail({owners: new Map([['WALLET-1', OWNER]])}), signed = [];
  const attempt = (message, extra = {}) => updateParams({ask: approvals(message, [done]).ask, sign: ownerSigns(signed), journal: journalOf(), key: 'x', policyId, params: change, installed: installed('WALLET-1'), onStep() {}, ...extra}, chain);
  for (const [name, message, expected] of [
    ['another source', approvalMessage({source: 'other'}), /another policy or other values/],
    ['another value beside the requested one', approvalMessage({params: {daily_spending_limit: {Int: '9'}, payment_limit: {Int: '5'}}}), /another policy or other values/],
    ['other rules', approvalMessage({rules: []}), /another policy or other values/],
    ['another wallet', approvalMessage({wallet: 'WALLET-7'}), /another policy or other values/],
    ['another policy', approvalMessage({policyId: 'policy-2'}), /differs from this change/],
    ['an unreadable message', 'not an approval', /differs from this change/],
  ]) await assert.rejects(attempt(message), expected, name);
  await assert.rejects(attempt(approvalMessage(), {installed: undefined}), /reviewed is missing/);
  assert.equal(signed.length, 0);
  // The reviewed policy with exactly the requested value is signed once.
  const result = await attempt(approvalMessage());
  assert.deepEqual([result.done, signed.length], [true, 1]);
  // A network whose rail signs no approval refuses it before anything is signed.
  await assert.rejects(updateParams({ask: approvals(approvalMessage(), [done]).ask, sign: ownerSigns(signed), journal: journalOf(), key: 'y', policyId, params: change, installed: installed('WALLET-1'), onStep() {}}), /signs no policy approval/);
  assert.equal(signed.length, 1);
});

test('a keypair change keeps its signed approval until a confirmed reply, and sends it again', async () => {
  const {chain} = keypairRail({owners: new Map([['WALLET-1', OWNER]])}), signed = [];
  const base = {sign: ownerSigns(signed), policyId, params: change, installed: installed('WALLET-1'), onStep() {}};
  // A reply that is lost, then an unconfirmed one: the signed approval stays saved and nothing is signed again.
  const journal = journalOf();
  const {ask, submitted, state} = approvals(approvalMessage(), [() => {throw new Error('reply lost');}, () => ({status: 'pending'}), done]);
  await assert.rejects(updateParams({...base, journal, key: 'b', ask}, chain), /reply lost/);
  assert.ok(journal.get('b:approval'));
  await assert.rejects(updateParams({...base, journal, key: 'b', ask}, chain), /did not confirm/);
  assert.equal(journal.get('b:updated'), null);
  const result = await updateParams({...base, journal, key: 'b', ask}, chain);
  assert.deepEqual([result.done, state.prepares, signed.length, submitted.length], [true, 1, 1, 3]);
  assert.ok(submitted.every(body => JSON.stringify(body) === JSON.stringify(submitted[0])));
  assert.equal(journal.get('b:approval'), null);
  // A change with other values is refused while a signed approval of this change is saved.
  const held = journalOf();
  await assert.rejects(updateParams({...base, journal: held, key: 'c', ask: approvals(approvalMessage(), [() => {throw new Error('reply lost');}]).ask}, chain), /reply lost/);
  await assert.rejects(updateParams({...base, journal: held, key: 'c', ask, params: {payment_limit: {Int: '6'}}}, chain), /another change/);
  // An unreadable saved approval is never replaced by a new signature.
  await assert.rejects(updateParams({...base, journal: journalOf({'d:approval': '{bad'}), key: 'd', ask}, chain), /unreadable/);
  assert.equal(signed.length, 2);
});

test('a saved approval that the service no longer holds is prepared again and sent with the same signature', async () => {
  const {chain} = keypairRail({owners: new Map([['WALLET-1', OWNER]])}), signed = [];
  const lapsed = () => Object.assign(new Error('The approval expired.'), {status: 409, code: 'owner_transaction_expired'});
  const base = {sign: ownerSigns(signed), policyId, params: change, installed: installed('WALLET-1'), onStep() {}};
  const same = approvals(approvalMessage(), [() => {throw new Error('reply lost');}, () => {throw lapsed();}, done]);
  const journal = journalOf();
  await assert.rejects(updateParams({...base, journal, key: 'u', ask: same.ask}, chain), /reply lost/);
  const result = await updateParams({...base, journal, key: 'u', ask: same.ask}, chain);
  assert.deepEqual([result.done, same.state.prepares, signed.length, same.submitted.length], [true, 2, 1, 3]);
  assert.ok(same.submitted.every(body => JSON.stringify(body) === JSON.stringify(same.submitted[0])));
  // A preparation whose message differs needs the owner's signature again; the lapsed one is dropped.
  const changed = approvalMessage({revision: 3});
  const other = approvals(state => state.prepares === 1 ? approvalMessage() : changed, [() => {throw new Error('reply lost');}, () => {throw lapsed();}, done]);
  const fresh = journalOf();
  await assert.rejects(updateParams({...base, journal: fresh, key: 'v', ask: other.ask}, chain), /reply lost/);
  const again = await updateParams({...base, journal: fresh, key: 'v', ask: other.ask}, chain);
  assert.deepEqual([again.done, signed.length, other.submitted.at(-1).payload], [true, 3, changed]);
  // A lapse of the prepared-again approval asks for a resume and keeps the signature.
  const twice = approvals(approvalMessage(), [() => {throw new Error('reply lost');}, () => {throw lapsed();}, () => {throw lapsed();}]);
  const kept = journalOf();
  await assert.rejects(updateParams({...base, journal: kept, key: 'w', ask: twice.ask}, chain), /reply lost/);
  await assert.rejects(updateParams({...base, journal: kept, key: 'w', ask: twice.ask}, chain), error => error.code === 'owner_transaction_expired' && error.retry === true);
  assert.ok(kept.get('w:approval'));
});

test('a keypair change signed by another account is refused before it is saved, and the owner can sign again', async () => {
  const {chain} = keypairRail({owners: new Map([['WALLET-1', OWNER]])}), signed = [];
  const journal = journalOf();
  const {ask, submitted} = approvals(approvalMessage(), [done]);
  const input = {journal, key: 'w', policyId, params: change, installed: installed('WALLET-1'), onStep() {}, ask};
  // The refusal makes no claim of what was saved; the wording of its diagnosis is TASK-1252's.
  await assert.rejects(updateParams({...input, sign: ownerSigns([], 'STRANGER')}, chain),
    error => error instanceof OwnerFlowError && error.retry === false && error.code === 'wallet_signing_failed' && /owner account/.test(error.message) && !CLAIM.test(error.message));
  assert.deepEqual([journal.map.size, submitted.length], [0, 0]);
  // An owner that the network cannot name signs nothing.
  const {chain: unnamed} = keypairRail();
  await assert.rejects(updateParams({...input, sign: ownerSigns(signed)}, unnamed), error => /could not be read/.test(error.message) && error.retry === true);
  assert.equal(signed.length, 0);
  const result = await updateParams({...input, sign: ownerSigns(signed)}, chain);
  assert.deepEqual([result.done, signed.length, submitted.length], [true, 1, 1]);
});

test('the rail decides the shape of an approval signature: a longer signature of its owner applies and resumes', async () => {
  const {chain} = keypairRail({owners: new Map([['WALLET-1', OWNER]])}), signed = [];
  // A rail whose owner signatures are 96 bytes long.
  const long = (account, digest) => [...signatureOf(account, digest), ...signatureOf(account, digest).slice(0, 32)];
  const rail = {...chain, approval: {...chain.approval, signedBy: (account, digest, signature) => JSON.stringify(long(account, digest)) === JSON.stringify(signature)}};
  const sign = async s => (signed.push(s.action), Buffer.from(long(OWNER, s.hash)).toString('base64'));
  const journal = journalOf();
  const {ask, submitted} = approvals(approvalMessage(), [() => {throw new Error('reply lost');}, done]);
  const input = {ask, sign, journal, key: 'long', policyId, params: change, installed: installed('WALLET-1'), onStep() {}};
  await assert.rejects(updateParams(input, rail), /reply lost/);
  // The saved approval keeps the longer signature and is sent again unchanged.
  assert.equal(JSON.parse(journal.get('long:approval')).signature.length, 96);
  const result = await updateParams(input, rail);
  assert.deepEqual([result.done, signed.length, submitted.length], [true, 1, 2]);
  assert.equal(submitted[1].sourceApproval[0].signature.length, 96);
});

/**
 * A Custom wallet runs code that the owner builds from the policy source. The workflow decides when that build is
 * needed: when the service has none (`custom_build_missing`), and before the owner signs a Custom wallet's creation.
 * It asks the host's `build` once, keeps the code hash, and signs only a creation that names that hash.
 */
function customService({held = false, named} = {}) {
  const calls = [], state = {held, installed: false, prepared: 0};
  const ask = async (path, body) => {
    calls.push([path, body]);
    if (path === 'native/deploy/prepare') {
      if (!state.held) throw refusal('custom_build_missing', {policyId});
      return state.installed ? {policyId, installed: true, installation: {wallet: 'CWALLET'}}
        : {policyId, walletKind: 'custom', wallet: 'CWALLET', step: step('create_wallet', ++state.prepared),
          deployment: {wasmHash: named ?? hash(9)}};
    }
    if (path === 'native/owner/submit') {
      const reply = confirmed(body);
      if (reply.action === 'create_wallet') state.installed = true;
      return reply;
    }
    throw new Error(path);
  };
  return {ask, calls, state};
}

test('a Custom deployment waits for the owner build once and signs the creation of its code', async () => {
  const signed = [], builds = [];
  const svc = customService();
  const build = async () => { builds.push(1); svc.state.held = true; return hash(9); };
  const result = await installAndFund({ask: svc.ask, sign: signer(signed), journal: journalOf(), key, policyId, agent, amount, walletKind: 'custom', onStep() {}, build});
  assert.equal(result.wallet, 'CWALLET');
  assert.deepEqual(builds, [1]);
  assert.deepEqual(signed, ['create_wallet']);
  // A build that the service already holds is still the owner's: the creation is checked against it.
  const held = customService({held: true}), again = [];
  await installAndFund({ask: held.ask, sign: signer(again), journal: journalOf(), key, policyId, agent, amount, walletKind: 'custom', onStep() {}, build: async () => hash(9)});
  assert.deepEqual(again, ['create_wallet']);
});

test('a Custom creation that names other code than the owner build is never signed', async () => {
  const signed = [];
  const svc = customService({held: true, named: hash(8)});
  await assert.rejects(
    installAndFund({ask: svc.ask, sign: signer(signed), journal: journalOf(), key, policyId, agent, amount, walletKind: 'custom', onStep() {}, build: async () => hash(9)}),
    error => error instanceof OwnerFlowError && error.code === 'custom_code_hash_mismatch' && error.message === 'The wallet creation names other code than your build.');
  assert.deepEqual(signed, []);
  // Without a build hook the workflow cannot check the code: it signs nothing.
  const missing = customService({held: true});
  await assert.rejects(
    installAndFund({ask: missing.ask, sign: signer(signed), journal: journalOf(), key, policyId, agent, amount, walletKind: 'custom', onStep() {}}),
    error => error instanceof OwnerFlowError && error.code === 'custom_build_missing');
  assert.deepEqual(signed, []);
});

test('the wallet kind that the owner reviewed decides the workflow, never the service reply', async () => {
  const signed = [], builds = [];
  const build = async () => { builds.push(1); return hash(9); };
  // Without the reviewed kind, nothing is prepared or signed.
  const none = customService({held: true});
  await assert.rejects(
    install(chainOf(), {network, historyPauseMs: 0, ask: none.ask, sign: signer(signed), journal: journalOf(), key, policyId, agent, amount, onStep() {}, build}),
    error => error instanceof OwnerFlowError && /wallet kind that you reviewed is missing/.test(error.message));
  assert.deepEqual([none.calls.length, signed.length], [0, 0]);
  // The service prepares a Custom creation for a reviewed Standard wallet: refused, nothing built or signed.
  const custom = customService({held: true});
  await assert.rejects(
    installAndFund({ask: custom.ask, sign: signer(signed), journal: journalOf(), key, policyId, agent, amount, walletKind: 'standard', onStep() {}, build}),
    error => error instanceof OwnerFlowError && /another wallet kind/.test(error.message));
  // The service names a Standard creation for a reviewed Custom wallet: refused before any build check is skipped.
  const standard = customService({held: true});
  const relabelled = async (path, body) => {
    const reply = await standard.ask(path, body);
    return path === 'native/deploy/prepare' ? {...reply, walletKind: 'standard'} : reply;
  };
  await assert.rejects(
    installAndFund({ask: relabelled, sign: signer(signed), journal: journalOf(), key, policyId, agent, amount, walletKind: 'custom', onStep() {}, build}),
    error => error instanceof OwnerFlowError && /another wallet kind/.test(error.message));
  // A missing build of a reviewed Standard wallet asks the host for no build: the service's refusal stands.
  const missing = customService();
  await assert.rejects(
    installAndFund({ask: missing.ask, sign: signer(signed), journal: journalOf(), key, policyId, agent, amount, walletKind: 'standard', onStep() {}, build}),
    error => error.code === 'custom_build_missing');
  assert.deepEqual([signed.length, builds.length], [0, 0]);
});

test('a Custom wallet that is already installed is funded only with the build hook', async () => {
  const signed = [], calls = [];
  const ask = async (path, body) => {
    calls.push(path);
    if (path === 'native/deploy/prepare') return {policyId, installed: true, walletKind: 'custom', installation: {wallet: 'CWALLET'}};
    if (path === 'native/owner/prepare') return {policyId, step: step('fund', 1)};
    if (path === 'native/owner/submit') return confirmed(body);
    throw new Error(path);
  };
  await assert.rejects(
    installAndFund({ask, sign: signer(signed), journal: journalOf(), key, policyId, agent, amount, walletKind: 'custom', onStep() {}}),
    error => error instanceof OwnerFlowError && error.code === 'custom_build_missing' && /Build it, then deploy again\.$/.test(error.message));
  assert.deepEqual([signed, calls], [[], []]);
  // With the hook, the installed wallet is funded and no build runs: the creation is already done.
  const builds = [];
  const result = await installAndFund({ask, sign: signer(signed), journal: journalOf(), key, policyId, agent, amount, walletKind: 'custom', onStep() {},
    build: async () => (builds.push(1), hash(9))});
  assert.equal(result.wallet, 'CWALLET');
  assert.deepEqual([signed, builds], [['fund'], []]);
});

test('the rail decides whether a saved setup is of the reviewed asset; a rail without that check keeps the setup saved', async () => {
  const {world, chain} = assetRail(), signed = [], journal = journalOf();
  const service = keypairService({registerFails: 1});
  const input = {ask: service.ask, sign: ownerSigns(signed), journal, key: 'flow', policyId, agent, amount, reviewed: {...reviewed(), asset: TKN}, walletKind: 'native', onStep() {}};
  await assert.rejects(installAndFund(input, chain));
  const saved = journal.get('flow:wallet-setup');
  // The rail without the check: nothing is sent, registered or signed, and the setup stays saved.
  const {checkAsset, ...without} = chain.keypairSetup;
  await assert.rejects(installAndFund(input, {...chain, keypairSetup: without}), error => error instanceof OwnerFlowError && error.code === 'asset_mismatch' && error.retry === false);
  assert.deepEqual([journal.get('flow:wallet-setup'), signed, world.created.length, service.state.wallet], [saved, ['set_up_wallet'], 1, null]);
  // A refusal of the rail reaches the host with the rail's own message and code.
  const refusing = {...chain, keypairSetup: {...chain.keypairSetup, checkAsset: () => { throw Object.assign(new Error('The rail refuses this setup.'), {code: 'asset_mismatch'}); }}};
  await assert.rejects(installAndFund(input, refusing), error => error.code === 'asset_mismatch' && error.message === 'The rail refuses this setup.');
  // An asynchronous check of a rail is awaited: its refusal stops the resume as well.
  const later = {...chain, keypairSetup: {...chain.keypairSetup, checkAsset: async () => { throw Object.assign(new Error('Later refusal.'), {code: 'asset_mismatch'}); }}};
  await assert.rejects(installAndFund(input, later), error => error.code === 'asset_mismatch' && error.message === 'Later refusal.');
  assert.deepEqual([journal.get('flow:wallet-setup'), signed, service.state.wallet], [saved, ['set_up_wallet'], null]);
  void checkAsset;
});

test('the registration names the asset of the signed setup: a host that changes its asset object during the run changes nothing', async () => {
  for (const resume of [false, true]) {
    const {chain} = assetRail(), signed = [], journal = journalOf();
    const service = keypairService({registerFails: resume ? 1 : 0});
    const ask = async (path, body) => path === 'native/approval' ? {required: !service.state.approved, message: approvalMessage({wallet: service.state.wallet, asset: TKN})} : service.ask(path, body);
    const asset = {...TKN};
    const input = {ask, sign: ownerSigns(signed), journal, key: 'flow', policyId, agent, amount, reviewed: {...reviewed(), asset}, walletKind: 'native', onStep() {}};
    if (resume) await assert.rejects(installAndFund(input, chain));
    // The host's object changes while the workflow waits for the network.
    const transaction = chain.transaction;
    const changing = {...chain, transaction: async (...args) => { asset.issuer = 'OTHER'; return transaction(...args); }};
    if (!resume) input.sign = async step => { asset.issuer = 'OTHER'; return ownerSigns(signed)(step); };
    await installAndFund(input, changing);
    const registered = service.calls.filter(([path]) => path === 'native/register').at(-1)[1];
    assert.deepEqual(registered.configuration.asset, TKN, `resume ${resume}`);
    asset.issuer = TKN.issuer;
  }
});

test('the funded marker holds the asset: an install of another asset never reports the earlier funding', async () => {
  const {chain} = assetRail(), signed = [], journal = journalOf();
  const service = keypairService();
  const ask = async (path, body) => path === 'native/approval' ? {required: !service.state.approved, message: approvalMessage({wallet: service.state.wallet, asset: TKN})} : service.ask(path, body);
  const input = asset => ({ask, sign: ownerSigns(signed), journal, key: 'flow', policyId, agent, amount, reviewed: asset === undefined ? reviewed() : {...reviewed(), asset}, walletKind: 'native', onStep() {}});
  const result = await installAndFund(input(TKN), chain);
  assert.equal(journal.get('flow:wallet-setup'), null);
  // The same key and amount with the same asset is done; with another asset or none it is refused.
  assert.deepEqual((await installAndFund(input(TKN), chain)).receipts, []);
  for (const other of [undefined, null, NET, {symbol: 'TKN', issuer: 'OTHER'}])
    await assert.rejects(installAndFund(input(other), chain), error => error instanceof OwnerFlowError && /original wallet setup/.test(error.message), JSON.stringify(other));
  assert.deepEqual([signed, service.state.wallet], [['set_up_wallet', 'approve_policy'], result.wallet]);
});

test('a saved approval of a change is refused before it is sent when the installed policy now names another asset', async () => {
  const {world, chain} = assetRail(), signed = [], journal = journalOf();
  world.owners.set('WALLET-1', OWNER);
  let lose = true;
  const {ask, submitted} = approvals(approvalMessage({revision: 3, asset: TKN}), [done]);
  const losing = async (path, body) => {
    if (path === 'native/owner/submit' && lose) {lose = false; throw new Error('The reply was lost.');}
    return ask(path, body);
  };
  const input = asset => ({ask: losing, sign: ownerSigns(signed), journal, key: 'change', policyId, params: change, installed: {...installed('WALLET-1'), asset}, onStep() {}});
  await assert.rejects(updateParams(input(TKN), chain), /reply was lost/);
  const saved = journal.get('change:approval');
  assert.ok(saved);
  const before = submitted.length;
  for (const other of [null, NET, {symbol: 'TKN', issuer: 'OTHER'}])
    await assert.rejects(updateParams(input(other), chain), error => error instanceof OwnerFlowError && /another change/.test(error.message), JSON.stringify(other));
  assert.deepEqual([journal.get('change:approval'), submitted.length, signed], [saved, before, ['approve_policy']]);
  // The same change in the same asset sends the saved approval and signs nothing new.
  assert.equal((await updateParams(input(TKN), chain)).done, true);
  assert.deepEqual(signed, ['approve_policy']);
});

test('the funding step of an installed keypair wallet is checked by the rail before the owner signs it', async () => {
  for (const [payloadAsset, refusedStep] of [['|NET|', true], ['', true], ['|TKN|OTHER', true], ['|TKN|ISSUER', false]]) {
    const {chain} = assetRail(), signed = [], calls = [];
    const ask = async (path, body) => {
      calls.push([path, body]);
      if (path === 'native/deploy/prepare') return {policyId, installed: true, approved: true, walletKind: 'native', wallet: 'WALLET-9', installation: {wallet: 'WALLET-9'}};
      if (path === 'native/owner/prepare') return {policyId, step: {...step('fund', 4), payload: `unsigned-fund-4${payloadAsset}`}};
      if (path === 'native/owner/submit') return confirmed({payload: 'x-fund-4'});
      throw new Error(path);
    };
    const input = {ask, sign: ownerSigns(signed), journal: journalOf(), key: 'existing', policyId, agent, amount, reviewed: {...reviewed(), asset: TKN}, walletKind: 'native', onStep() {}};
    if (refusedStep) {
      await assert.rejects(installAndFund(input, chain), error => error instanceof OwnerFlowError && error.code === 'asset_mismatch', payloadAsset);
      assert.deepEqual([signed, calls.filter(([path]) => path === 'native/owner/submit')], [[], []], payloadAsset);
    } else {
      await installAndFund(input, chain);
      assert.deepEqual(signed, ['fund']);
    }
  }
});

test('the asset is copied at the call: a host that changes it while the workflow waits for the lock changes nothing', async () => {
  // Web Locks that grant the lock one task later, as a browser can.
  const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {locks: {request: (name, options, callback) => new Promise(resolve => setTimeout(() => resolve(callback({name})), 0))}}});
  try {
    const {world, chain} = assetRail(), signed = [];
    const service = keypairService();
    const ask = async (path, body) => path === 'native/approval' ? {required: !service.state.approved, message: approvalMessage({wallet: service.state.wallet, asset: TKN})} : service.ask(path, body);
    const asset = {...TKN};
    const running = installAndFund({ask, sign: ownerSigns(signed), journal: journalOf(), key: 'flow', policyId, agent, amount, reviewed: {...reviewed(), asset}, walletKind: 'native', onStep() {}}, chain);
    asset.issuer = 'OTHER';
    await running;
    const registered = service.calls.find(([path]) => path === 'native/register')[1];
    assert.deepEqual([world.preparedAssets, registered.configuration.asset], [[TKN], TKN]);
    // The same for a change: the approval holds in the asset of the call.
    world.owners.set('WALLET-1', OWNER);
    const installedAsset = {...TKN};
    const changing = updateParams({ask: approvals(approvalMessage({revision: 3, asset: TKN}), [done]).ask, sign: ownerSigns(signed), journal: journalOf(), key: 'change',
      policyId, params: change, installed: {...installed('WALLET-1'), asset: installedAsset}, onStep() {}}, chain);
    installedAsset.issuer = 'OTHER';
    assert.equal((await changing).done, true);
  } finally {
    if (before) Object.defineProperty(globalThis, 'navigator', before); else delete globalThis.navigator;
  }
});

test('the funding step is checked before the approval: a refusal of its asset leaves the approval unsigned', async () => {
  for (const [payloadAsset, refused] of [['|NET|', true], ['|TKN|ISSUER', false]]) {
    const {world, chain} = assetRail(), signed = [], calls = [];
    world.owners.set('WALLET-9', OWNER);
    let approved = false;
    const ask = async (path, body) => {
      calls.push([path, body]);
      if (path === 'native/deploy/prepare') return {policyId, installed: true, approved, walletKind: 'native', wallet: 'WALLET-9', installation: {wallet: 'WALLET-9'}};
      if (path === 'native/approval') return {required: !approved, message: approvalMessage({wallet: 'WALLET-9', asset: TKN})};
      if (path === 'micro/allocation/confirm') {approved = true; return {active: true};}
      if (path === 'native/owner/prepare') return {policyId, step: {...step('fund', 4), payload: `unsigned-fund-4${payloadAsset}`}};
      if (path === 'native/owner/submit') return confirmed({payload: 'x-fund-4'});
      throw new Error(path);
    };
    const input = {ask, sign: ownerSigns(signed), journal: journalOf(), key: 'existing', policyId, agent, amount, reviewed: {...reviewed(), asset: TKN}, walletKind: 'native', onStep() {}};
    if (refused) {
      await assert.rejects(installAndFund(input, chain), error => error instanceof OwnerFlowError && error.code === 'asset_mismatch');
      assert.deepEqual([signed, calls.some(([path]) => path === 'micro/allocation/confirm')], [[], false]);
    } else {
      await installAndFund(input, chain);
      assert.deepEqual(signed, ['approve_policy', 'fund']);
    }
  }
});

test('a fresh setup is checked by the rail before it is saved or sent; a rail without the check prepares nothing', async () => {
  // The rail sets up keypair wallets and has no check of their asset: nothing is prepared or signed.
  const plain = assetRail();
  const {checkAsset, ...without} = plain.chain.keypairSetup;
  void checkAsset;
  const service = keypairService(), signed = [];
  await assert.rejects(installAndFund({ask: service.ask, sign: ownerSigns(signed), journal: journalOf(), key: 'flow', policyId, agent, amount, reviewed: {...reviewed(), asset: TKN}, walletKind: 'native', onStep() {}},
    {...plain.chain, keypairSetup: without}), error => error instanceof OwnerFlowError && error.code === 'asset_mismatch');
  assert.deepEqual([plain.world.preparedAssets, signed], [[], []]);
  // A setup that the rail builds for another asset than the reviewed one is neither saved nor sent.
  const {world, chain} = assetRail(), journal = journalOf(), other = keypairService(), owner = [];
  const wrong = {...chain, keypairSetup: {...chain.keypairSetup, prepare: input => chain.keypairSetup.prepare({...input, asset: null})}};
  await assert.rejects(installAndFund({ask: other.ask, sign: ownerSigns(owner), journal, key: 'flow', policyId, agent, amount, reviewed: {...reviewed(), asset: TKN}, walletKind: 'native', onStep() {}}, wrong),
    error => error instanceof OwnerFlowError && error.code === 'asset_mismatch');
  assert.deepEqual([journal.get('flow:wallet-setup'), world.sent, other.calls.some(([path]) => path === 'native/register')], [null, [], false]);
});

test('the asset of a reactive host is copied by its fields: a proxy of it installs the wallet', async () => {
  const {world, chain} = assetRail(), signed = [];
  const service = keypairService();
  const ask = async (path, body) => path === 'native/approval' ? {required: !service.state.approved, message: approvalMessage({wallet: service.state.wallet, asset: TKN})} : service.ask(path, body);
  const asset = new Proxy({...TKN}, {});
  await installAndFund({ask, sign: ownerSigns(signed), journal: journalOf(), key: 'flow', policyId, agent, amount, reviewed: {...reviewed(), asset}, walletKind: 'native', onStep() {}}, chain);
  assert.deepEqual([world.preparedAssets, signed], [[TKN], ['set_up_wallet', 'approve_policy']]);
});

// The owner's intent of each transaction step. The workflow builds it from its own inputs, which the host took from
// the owner's own input, and hands it to the signer with the step: the rail's signing element compares the two before
// the wallet opens.
const intents = seen => async (s, intent) => (seen.push([s.action, intent]),
  s.action === 'approve_policy' ? Buffer.from(signatureOf(OWNER, s.hash)).toString('base64') : s.action === 'set_up_wallet' ? `signed:${s.payload}` : `signed-${s.action}-${s.hash[0]}`);
const policy = {source, params: {payment_limit: {Int: '5'}}};

test('every transaction step reaches the signer with what the owner asked for, from the inputs of the workflow', async () => {
  // A contract wallet: the creation, which funds it, with the installation's identifier.
  const seen = [];
  await installAndFund({ask: service({submit: confirmed}).ask, sign: intents(seen), journal: journalOf(), key, policyId, agent, amount, reviewed: policy,
    installation: 'installation-1', onStep() {}});
  const base = {owner: OWNER, walletKind: 'standard', reviewed: policy, installation: 'installation-1', agent};
  assert.deepEqual(seen, [['create_wallet', {action: 'create_wallet', ...base, amount}]]);
  // A wallet that an earlier run installed without funding: the funding names that wallet and the amount.
  const funding = [];
  const installedService = service({submit: confirmed});
  installedService.state.installed = true;
  await installAndFund({ask: installedService.ask, sign: intents(funding), journal: journalOf(), key: 'flow:fund', policyId, agent, amount, reviewed: policy,
    installation: 'installation-1', onStep() {}});
  assert.deepEqual(funding, [['fund', {action: 'fund', ...base, wallet: 'CWALLET', amount}]]);
  // A deployment states the owner's one request, the creation, with each step that the service prepares, whatever the
  // step's label says: the workflow reads no action from the step, and the rail compares the step with the request.
  // A step that the service labels as a message approval gets the same request: the rail refuses a message approval
  // that arrives with a request for a transaction.
  for (const label of ['extend', 'fund', 'pause', 'withdraw', 'update_params', 'close', 'approve_policy']) {
    const other = [], labelled = service({submit: confirmed});
    let settled = false;
    const ask = async (path, body) => {
      if (path === 'native/deploy/prepare' && !settled && !labelled.state.installed) return {policyId, walletKind: 'standard', wallet: 'CWALLET', step: step(label, 3)};
      if (path === 'native/owner/submit' && body.payload.includes(label)) { settled = true; return confirmed(body); }
      return labelled.ask(path, body);
    };
    // What follows the signature is the service's and the network's: this checks what reached the signer.
    await installAndFund({ask, sign: intents(other), journal: journalOf(), key: `flow:${label}`, policyId, agent, amount, reviewed: policy, onStep() {}}).catch(() => {});
    const {installation: _, ...unnamed} = base;
    assert.deepEqual(other[0], [label, {action: 'create_wallet', ...unnamed, amount}], label);
  }
  const {installation: _, ...unnamed} = base;
  // A Custom wallet: the creation names the code of the owner's own build.
  const custom = [];
  await installAndFund({ask: customService({held: true}).ask, sign: intents(custom), journal: journalOf(), key: 'flow:custom', policyId, agent, amount,
    reviewed: policy, walletKind: 'custom', onStep() {}, build: async () => hash(9)});
  assert.deepEqual(custom, [['create_wallet', {action: 'create_wallet', ...unnamed, walletKind: 'custom', amount, codeHash: hash(9)}]]);
  // A keypair wallet: the setup is the creation of the wallet account, in the asset of the reviewed policy. The
  // approval of the policy is a message: the workflow checks its fields. On a rail whose approval is held to the
  // installation the signer gets the same creation with it, so the rail's element compares the approval with it too;
  // another rail's element states an intent only for a transaction, and its signer gets the approval alone.
  const creation = {action: 'create_wallet', owner: OWNER, walletKind: 'native', reviewed: policy, agent, amount};
  for (const [installation, approved] of [[true, creation], [false, undefined]]) {
    const native = [], {chain} = keypairRail({installation});
    await installAndFund({ask: keypairService().ask, sign: intents(native), journal: journalOf(), key: 'flow:native', policyId, agent, amount,
      reviewed: reviewed(), walletKind: 'native', onStep() {}}, chain);
    assert.deepEqual(native, [['set_up_wallet', creation], ['approve_policy', approved]], `installation: ${installation}`);
  }
  // A change of values on a contract wallet: the installed policy with every value after the change.
  const change = [];
  await updateParams({ask: updates({submit: confirmed}).ask, sign: intents(change), journal: journalOf(), key: 'flow:update', policyId, agent,
    installation: 'installation-1', params: {payment_limit: {Int: '9'}},
    installed: {wallet: 'CWALLET', source, rules: ['payment_limit'], params: {payment_limit: {Int: '1'}, daily_limit: {Int: '20'}}}, onStep() {}});
  assert.deepEqual(change, [['update_params', {action: 'update_params', owner: OWNER, walletKind: 'standard',
    reviewed: {source, params: {payment_limit: {Int: '9'}, daily_limit: {Int: '20'}}}, installation: 'installation-1', wallet: 'CWALLET', agent}]]);
});

test('a transaction step that the workflow cannot name for the owner is never signed', async () => {
  const none = () => async () => assert.fail('nothing is signed');
  const refusedWith = (run, text) => assert.rejects(run, error => error instanceof OwnerFlowError && error.retry === false && text.test(error.message));
  // No signed-in owner, and no reviewed policy: no step can be compared with the owner's request.
  for (const [input, text] of [[{owner: undefined}, /signed-in owner account is missing/], [{owner: ''}, /signed-in owner account is missing/],
    [{reviewed: undefined}, /policy that you reviewed is missing/], [{reviewed: {params: {}}}, /policy that you reviewed is missing/]]) {
    await refusedWith(installAndFund({ask: service({submit: confirmed}).ask, sign: none(), journal: journalOf(), key: `k:${text}`, policyId, agent, amount, onStep() {}, ...input}), text);
    await refusedWith(installAndFund({ask: keypairService().ask, sign: none(), journal: journalOf(), key: `n:${text}`, policyId, agent, amount, walletKind: 'native',
      onStep() {}, ...input}, keypairRail().chain), text);
  }
  await refusedWith(updateParams({ask: updates({submit: confirmed}).ask, sign: none(), journal: journalOf(), key: 'u:1', policyId, params: {p: {Int: '1'}}, owner: undefined, onStep() {}}),
    /signed-in owner account is missing/);
  await refusedWith(updateParams({ask: updates({submit: confirmed}).ask, sign: none(), journal: journalOf(), key: 'u:2', policyId, params: {p: {Int: '1'}}, installed: undefined, onStep() {}}),
    /installed policy that you reviewed is missing/);
  // The service names another owner than the signed-in account for the wallet account.
  const {chain, world} = keypairRail();
  await refusedWith(installAndFund({ask: keypairService().ask, sign: none(), journal: journalOf(), key: 'n:owner', policyId, agent, amount, owner: 'ANOTHER',
    reviewed: reviewed(), walletKind: 'native', onStep() {}}, chain), /another owner than the signed-in account/);
  assert.equal(world.prepared, 0);
});

test('a Custom creation of several owner transactions signs each as the creation and installs after the last', async () => {
  // The service prepares the transaction that is due: the creation, then three that write the owner's values. Each
  // confirms as `create_wallet`, and the wallet is installed after the fourth.
  const service = need => {
    const calls = [], state = {settled: 0, prepared: 0};
    const ask = async (path, body) => {
      calls.push([path, body]);
      if (path === 'native/deploy/prepare')
        return state.settled >= need ? {policyId, walletKind: 'custom', installed: true, installation: {wallet: 'CWALLET'}}
          : {policyId, walletKind: 'custom', wallet: 'CWALLET', step: step('create_wallet', state.prepared++ % 9 + 1), deployment: {wasmHash: hash(9)}};
      // The test's signed payload names its step by one digit.
      if (path === 'native/owner/submit') return (state.settled++, confirmed(body));
      throw new Error(path);
    };
    return {ask, calls, state};
  };
  const signed = [], intents = [], journal = journalOf(), svc = service(4);
  const sign = async (s, intent) => (intents.push(intent), signer(signed)(s));
  const input = {ask: svc.ask, sign, journal, key, policyId, agent, amount, walletKind: 'custom', onStep() {}, build: async () => hash(9)};
  const result = await installAndFund(input);
  assert.equal(result.wallet, 'CWALLET');
  assert.deepEqual(signed, ['create_wallet', 'create_wallet', 'create_wallet', 'create_wallet']);
  assert.deepEqual(result.receipts.map(r => r.transactionHash), [1, 2, 3, 4].map(hash));
  // Every step is signed for the same request: the creation of the reviewed wallet with the owner's build.
  for (const intent of intents) assert.deepEqual([intent.action, intent.walletKind, intent.amount, intent.codeHash], ['create_wallet', 'custom', amount, hash(9)]);
  // The creation funded the wallet: no funding step follows.
  assert.equal(svc.calls.filter(([path]) => path === 'native/owner/prepare').length, 0);
  // A run that stops after the second transaction goes on at the third and signs nothing twice.
  const again = [], stopped = service(4), kept = journalOf();
  let sent = 0;
  const failing = async (path, body) => {
    if (path === 'native/deploy/prepare' && sent === 2 && again.length === 2) throw refusal('network_unavailable', {retry: 'same_request_id'}, 503);
    if (path === 'native/owner/submit') sent++;
    return stopped.ask(path, body);
  };
  await assert.rejects(installAndFund({...input, ask: failing, sign: signer(again), journal: kept}));
  assert.equal(again.length, 2);
  const resumed = await installAndFund({...input, ask: stopped.ask, sign: signer(again), journal: kept});
  assert.equal(resumed.wallet, 'CWALLET');
  assert.equal(again.length, 4);
  // A service that never installs the wallet gets a bounded number of signatures: ten rounds for a Custom wallet,
  // four for a wallet of another kind.
  const endless = [], never = service(Infinity);
  await assert.rejects(installAndFund({...input, ask: never.ask, sign: signer(endless), journal: journalOf()}), error => error instanceof OwnerFlowError && error.retry);
  assert.equal(endless.length, 10);
  const standard = [], plain = service(Infinity);
  await assert.rejects(installAndFund({...input, walletKind: 'standard', build: undefined, sign: signer(standard), journal: journalOf(),
    ask: async (path, body) => ({...await plain.ask(path, body), walletKind: 'standard'})}), error => error instanceof OwnerFlowError && error.retry);
  assert.equal(standard.length, 4);
});

test('a params update whose values the rail stages first signs each stage step for the same change, then the update', async () => {
  const signed = [], intents = [], journal = journalOf();
  // Two steps stage the values, the third is the update.
  const prepare = (body, state) => ({policyId, step: step(++state.prepared <= 2 ? 'stage_params' : 'update_params', state.prepared)});
  const {ask, calls} = updates({submit: confirmed, prepare});
  const sign = async (s, intent) => (intents.push(intent), signer(signed)(s));
  const input = {ask, sign, journal, key, policyId, params, expectedRevision: 3, walletKind: 'custom', onStep() {}};
  const result = await updateParams(input);
  assert.deepEqual([result.done, result.receipts.map(r => r.action)], [true, ['stage_params', 'stage_params', 'update_params']]);
  assert.deepEqual(signed, ['stage_params', 'stage_params', 'update_params']);
  // Each step is signed for the owner's one request: the update of the installed policy to the new values.
  for (const intent of intents) assert.deepEqual([intent.action, intent.wallet, intent.reviewed.params], ['update_params', 'CWALLET', params]);
  assert.equal(calls.filter(([path]) => path === 'native/owner/prepare').length, 3);
  // The change is done under its key only after the update itself.
  const again = await updateParams(input);
  assert.deepEqual([again.done, again.receipts.length, signed.length], [true, 0, 3]);

  // A run that stops after a stage step is not done: the next run prepares the change again and goes on.
  const kept = journalOf(), once = [];
  const part = updates({submit: confirmed, prepare: (body, state) => {
    if (++state.prepared === 2) throw refusal('network_unavailable', {}, 503);
    return {policyId, step: step(state.prepared === 1 ? 'stage_params' : 'update_params', state.prepared)};
  }});
  await assert.rejects(updateParams({...input, ask: part.ask, sign: signer(once), journal: kept}), error => error instanceof OwnerFlowError && error.retry);
  assert.deepEqual(once, ['stage_params']);
  assert.equal(kept.get(`${key}:updated`), null);
  const rest = await updateParams({...input, ask: part.ask, sign: signer(once), journal: kept});
  assert.deepEqual([rest.done, once], [true, ['stage_params', 'update_params']]);

  // A service that only ever stages gets a bounded number of signatures, and another action is never signed.
  const endless = [], staging = updates({submit: confirmed, prepare: (body, state) => ({policyId, step: step('stage_params', ++state.prepared)})});
  await assert.rejects(updateParams({...input, ask: staging.ask, sign: signer(endless), journal: journalOf()}), error => error instanceof OwnerFlowError && error.retry);
  assert.equal(endless.length, 8);
  const other = [], funding = updates({submit: confirmed, prepare: (body, state) => ({policyId, step: step('fund', ++state.prepared)})});
  await assert.rejects(updateParams({...input, ask: funding.ask, sign: signer(other), journal: journalOf()}), error => error instanceof OwnerFlowError && !error.retry);
  assert.equal(other.length, 0);
  // Only a Custom wallet's values are staged: a step that stages is not signed for another kind.
  const plain = [], standard = updates({submit: confirmed, prepare: (body, state) => ({policyId, step: step('stage_params', ++state.prepared)})});
  await assert.rejects(updateParams({...input, walletKind: 'standard', ask: standard.ask, sign: signer(plain), journal: journalOf()}), error => error instanceof OwnerFlowError && !error.retry);
  assert.equal(plain.length, 0);
});

/**
 * The fake rail with hooks that hold each step to the installation that they get, as a rail that needs one does. Each
 * installation that a hook gets goes to `held`.
 */
function holdingRail(server, held, options) {
  const {world, chain} = keypairRail(options);
  const holds = chain.approval.holds, checkAsset = chain.keypairSetup.checkAsset;
  const named = installation => installation?.wallet !== undefined && installation.agent === agent && installation.server === server;
  chain.approval = {...chain.approval, holds: (fields, wallet, policy, installation) =>
    (held.push(['holds', installation]), named(installation) && installation.wallet === wallet && holds(fields, wallet, policy))};
  chain.keypairSetup = {...chain.keypairSetup, checkAsset: (payload, net, asset, installation) => {
    if (payload.startsWith('unsigned-fund-')) {
      held.push(['checkAsset', installation]);
      if (!named(installation)) throw Object.assign(new Error('The refill names another installation.'), {code: 'asset_mismatch'});
    }
    return checkAsset(payload, net, asset);
  }};
  return {world, chain};
}

test('a keypair wallet\'s approval and funding are held to its installation: its wallet, the agent and the named server', async () => {
  const held = [];
  const installationRail = server => holdingRail(server, held);
  // A new wallet: the setup names the server, and the approval is held to the wallet that it set up with that server.
  const signed = [];
  await installAndFund({ask: keypairService().ask, sign: ownerSigns(signed), journal: journalOf(), key: 'new', policyId, agent, amount, reviewed: reviewed(),
    walletKind: 'native', onStep() {}}, installationRail(SERVER).chain);
  assert.deepEqual([signed, held], [['set_up_wallet', 'approve_policy'], [['holds', {wallet: 'WALLET-1', agent, server: SERVER}]]]);
  // A wallet that an earlier run set up: the deployment names its installation with the server, and both the funding
  // step and the approval are held to it.
  const installedWallet = server => {
    const calls = [];
    const ask = async (path, body) => {
      calls.push(path);
      if (path === 'native/deploy/prepare')
        return {policyId, installed: true, approved: false, walletKind: 'native', wallet: 'WALLET-9', installation: {wallet: 'WALLET-9', agent, server}};
      if (path === 'native/owner/prepare') return {policyId, step: step('fund', 4)};
      if (path === 'native/approval') return {required: true, message: approvalMessage({wallet: 'WALLET-9'})};
      if (path === 'micro/allocation/confirm') return {active: true};
      if (path === 'native/owner/submit') return confirmed(body);
      throw new Error(path);
    };
    return {ask, calls};
  };
  held.length = 0;
  const {world, chain} = installationRail('SERVER-2');
  world.owners.set('WALLET-9', OWNER);
  const funded = [];
  await installAndFund({ask: installedWallet('SERVER-2').ask, sign: ownerSigns(funded), journal: journalOf(), key: 'installed', policyId, agent, amount,
    reviewed: reviewed(), walletKind: 'native', onStep() {}}, chain);
  const installation = {wallet: 'WALLET-9', agent, server: 'SERVER-2'};
  // The rail reads the confirmed funding step again, with the installation that the journal saved beside it.
  assert.deepEqual([funded, held], [['approve_policy', 'fund'], [['checkAsset', installation], ['holds', installation], ['checkAsset', installation]]]);
  // A service that names another server for the wallet gets no signature: its funding step is refused first.
  const other = installedWallet('SERVER-3'), refused = [];
  const second = installationRail('SERVER-2');
  second.world.owners.set('WALLET-9', OWNER);
  await assert.rejects(installAndFund({ask: other.ask, sign: ownerSigns(refused), journal: journalOf(), key: 'other', policyId, agent, amount,
    reviewed: reviewed(), walletKind: 'native', onStep() {}}, second.chain), error => error instanceof OwnerFlowError && error.code === 'asset_mismatch');
  assert.deepEqual([refused, other.calls.includes('native/owner/submit')], [[], false]);
});

test('a keypair wallet set up in an earlier run is approved with the setup\'s server when the deployment names none', async () => {
  const held = [], {world, chain} = holdingRail(SERVER, held);
  const {ask, calls, state} = keypairService();
  // The service answers as the server does: the installation names its wallet, agent and identifier, and no server.
  // The first confirmation of the approval fails, as a closed prompt or a lost reply leaves it.
  let confirmFails = 1;
  const engine = async (path, body) => {
    if (path === 'micro/allocation/confirm' && confirmFails-- > 0) throw new Error('The service could not be reached.');
    const reply = await ask(path, body);
    return path === 'native/deploy/prepare'
      ? {policyId, installed: true, approved: reply.approved, walletKind: 'native', wallet: reply.wallet, installation: {wallet: reply.wallet, agent, installation: hash(4)}}
      : reply;
  };
  const journal = journalOf(), signed = [];
  const input = {ask: engine, sign: ownerSigns(signed), journal, key: 'earlier', policyId, agent, amount, reviewed: reviewed(), walletKind: 'native', onStep() {}};
  await assert.rejects(installAndFund(input, chain), /could not be reached/);
  assert.deepEqual([signed, state.approved], [['set_up_wallet', 'approve_policy'], false]);
  // The resume finds the installed wallet with no server named: the server of its setup holds the approval to it.
  held.length = 0;
  const resumed = [];
  const result = await installAndFund({...input, sign: ownerSigns(resumed)}, chain);
  assert.deepEqual([resumed, result.receipts.map(r => r.action), state.approved], [['approve_policy'], ['approve_policy'], true]);
  assert.deepEqual(held, [['holds', {wallet: state.wallet, agent, server: SERVER, policyInstance: hash(4)}]]);
  assert.equal(calls.filter(([path]) => path === 'native/owner/prepare').length, 0);
  // Without the funded marker, the funding step is held to the same installation.
  held.length = 0;
  state.approved = false;
  journal.remove('earlier:funded');
  const refill = async (path, body) => path === 'native/owner/prepare' ? {policyId, step: step('fund', 4)}
    : path === 'native/owner/submit' ? confirmed(body) : engine(path, body);
  const refilled = [];
  await installAndFund({...input, ask: refill, sign: ownerSigns(refilled)}, chain);
  assert.deepEqual(refilled, ['approve_policy', 'fund']);
  const both = {wallet: state.wallet, agent, server: SERVER, policyInstance: hash(4)};
  assert.deepEqual(held, [['checkAsset', both], ['holds', both], ['checkAsset', both]]);
  // Another journal holds no setup of this wallet and the service names no server: nothing is prepared or signed.
  state.approved = false;
  const other = [], before = calls.length;
  await assert.rejects(installAndFund({...input, ask: refill, sign: ownerSigns(other), journal: journalOf(), key: 'elsewhere'}, chain),
    error => error instanceof OwnerFlowError && !error.retry && /named no server/.test(error.message));
  assert.deepEqual([other, calls.slice(before).map(([path]) => path)], [[], ['native/deploy/prepare']]);
  assert.deepEqual(world.created, [state.wallet]);
});

test('a keypair wallet\'s approval is held to the policy instance that the deployment names, and the intent states it', async () => {
  // The server names a keypair wallet's installation in the policy's own record: an approval names that instance, and
  // not one that the wallet account implies. A rail holds the approval to the instance that the hook gets, and its
  // element to the intent's installation.
  const run = async ({named, stated}) => {
    const held = [], seen = [];
    const {chain} = holdingRail(SERVER, held);
    const holds = chain.approval.holds;
    chain.approval = {...chain.approval, holds: (fields, wallet, policy, installation) =>
      holds(fields, wallet, policy, installation) && fields.policyInstance === installation.policyInstance};
    const {ask, state} = keypairService({message: undefined});
    const engine = async (path, body) => {
      const reply = await ask(path, body);
      if (path === 'native/deploy/prepare')
        return {policyId, installed: true, approved: reply.approved, walletKind: 'native', wallet: reply.wallet, installation: {wallet: reply.wallet, agent, ...named}};
      if (path === 'native/approval' && reply.required) return {...reply, message: approvalMessage({wallet: state.wallet, policyInstance: hash(4)})};
      return reply;
    };
    const outcome = await installAndFund({ask: engine, sign: intents(seen), journal: journalOf(), key: 'instance', policyId, agent, amount, reviewed: reviewed(),
      walletKind: 'native', ...(stated === undefined ? {} : {installation: stated}), onStep() {}}, chain).then(() => 'approved', error => error);
    return {outcome, held, approval: seen.find(([action]) => action === 'approve_policy')?.[1], approved: state.approved};
  };
  // The engine's word for it is `installation`; a reply may also call it `policyInstance`.
  for (const named of [{installation: hash(4)}, {policyInstance: hash(4)}]) {
    const {outcome, held, approval, approved} = await run({named});
    assert.deepEqual([outcome, approved], ['approved', true]);
    assert.deepEqual(held, [['holds', {wallet: 'WALLET-1', agent, server: SERVER, policyInstance: hash(4)}]]);
    assert.equal(approval.installation, hash(4));
    assert.equal(approval.action, 'create_wallet');
  }
  // The host's own identifier comes first: an approval of another instance than the host's is never signed.
  const other = await run({named: {installation: hash(4)}, stated: hash(5)});
  assert.ok(other.outcome instanceof OwnerFlowError && /approval differs/.test(other.outcome.message));
  assert.deepEqual([other.held, other.approval, other.approved], [[['holds', {wallet: 'WALLET-1', agent, server: SERVER, policyInstance: hash(5)}]], undefined, false]);
  // A deployment that names no instance leaves the hook and the intent without one. This fake rail then refuses the
  // approval, as a rail did that took the instance that the wallet account implies.
  const none = await run({named: {}});
  assert.ok(none.outcome instanceof OwnerFlowError);
  assert.deepEqual([none.held, none.approval], [[['holds', {wallet: 'WALLET-1', agent, server: SERVER}]], undefined]);
});

test('a keypair change hands the installation to the rail and the change to the signer of its approval', async () => {
  const {chain} = keypairRail({owners: new Map([['WALLET-1', OWNER]])}), seen = [], installations = [];
  const holds = chain.approval.holds;
  chain.approval = {...chain.approval, holds: (fields, wallet, policy, installation) => (installations.push(installation), holds(fields, wallet, policy))};
  const result = await updateParams({ask: approvals(approvalMessage(), [done]).ask, sign: intents(seen), journal: journalOf(), key: 'native-change', policyId,
    walletKind: 'native', agent, installation: hash(4), params: change, installed: {...installed('WALLET-1'), server: SERVER}, onStep() {}}, chain);
  assert.equal(result.done, true);
  assert.deepEqual(installations, [{wallet: 'WALLET-1', agent, server: SERVER, policyInstance: hash(4)}]);
  assert.deepEqual(seen, [['approve_policy', {action: 'update_params', owner: OWNER, walletKind: 'native',
    reviewed: {source, params: {...installed('WALLET-1').params, ...change}}, installation: hash(4), wallet: 'WALLET-1', agent}]]);
});

test('a Simple change is signed with the wallet\'s stored settings at the reviewed revision, and without them it is not', async () => {
  // The signing element of a rail whose Simple wallet keeps no value on the network: it signs a change only with the
  // stored settings of the step's wallet at the revision that the network holds, and reads them when it signs.
  const network = {version: 4};
  const element = signed => async (s, intent, data) => {
    const stored = typeof data?.installed === 'function' ? await data.installed() : data?.installed;
    if (intent?.walletKind === 'simple' && s.action === 'update_params'
      && !(stored?.wallet === intent.wallet && stored.revision === network.version && stored.params && typeof stored.params === 'object'))
      throw Object.assign(new Error('The stored settings of this wallet are not stated.'), {code: 'owner_step_differs'});
    signed.push([s.action, stored]);
    return `signed-${s.action}-${s.hash[0]}`;
  };
  const input = (extra = {}) => ({sign: element(extra.signed), journal: journalOf(), key: `simple-${extra.key}`, policyId, walletKind: 'simple', agent,
    params: {payment_limit: {Int: '9'}}, installed: {wallet: 'CWALLET', source, rules: [], params: {payment_limit: {Int: '1'}, daily_limit: {Int: '20'}}},
    onStep() {}, ...extra.input});
  // The reviewed revision is the one that the network holds: the settings go with the step, as the owner reviewed them.
  const signed = [], service = updates({submit: confirmed});
  const run = input({signed, key: 'at', input: {ask: service.ask, expectedRevision: 4}});
  const pending = updateParams(run);
  // A host that changes its installed values while the change runs changes nothing that the element reads.
  run.installed.params.payment_limit = {Int: '7'};
  const result = await pending;
  assert.deepEqual([result.done, signed], [true, [['update_params', {wallet: 'CWALLET', revision: 4, params: {payment_limit: {Int: '1'}, daily_limit: {Int: '20'}}}]]]);
  // Without a reviewed revision the workflow states no settings, and the element refuses the change: nothing is sent.
  const refused = [], unstated = updates({submit: confirmed});
  await assert.rejects(updateParams(input({signed: refused, key: 'none', input: {ask: unstated.ask}})), /stored settings/);
  assert.deepEqual([refused, unstated.calls.filter(([path]) => path === 'native/owner/submit')], [[], []]);
  // Settings of a revision before a later change are refused as well.
  const stale = [], later = updates({submit: confirmed});
  await assert.rejects(updateParams(input({signed: stale, key: 'stale', input: {ask: later.ask, expectedRevision: 3}})), /stored settings/);
  assert.deepEqual(stale, []);
});

test('a keypair wallet\'s approval comes with the intent only to a rail whose element compares it', async () => {
  // The two signing elements of the registered rails. One compares an approval with the owner's intent and signs none
  // without it; its approval hook takes the installation. The other states an intent only for a transaction step and
  // refuses an approval that comes with one; its hook is Core's three-argument one.
  const element = (comparesApproval, signed) => async (s, intent) => {
    if (s.action === 'approve_policy' && (intent !== undefined) !== comparesApproval)
      throw Object.assign(new Error('This step is another step than the owner asked for.'), {code: 'owner_step_differs'});
    signed.push([s.action, intent?.action]);
    return s.action === 'approve_policy' ? Buffer.from(signatureOf(OWNER, s.hash)).toString('base64') : `signed:${s.payload}`;
  };
  for (const installation of [false, true]) {
    // The creation: the wallet account is set up and funded, then its policy is approved, and the wallet is active.
    const created = [], {chain} = keypairRail({installation});
    const result = await installAndFund({ask: keypairService().ask, sign: element(installation, created), journal: journalOf(), key: `create:${installation}`,
      policyId, agent, amount, reviewed: reviewed(), walletKind: 'native', onStep() {}}, chain);
    assert.deepEqual(result.receipts.map(r => r.action), ['set_up_wallet', 'approve_policy'], `installation: ${installation}`);
    assert.deepEqual(created, [['set_up_wallet', 'create_wallet'], ['approve_policy', installation ? 'create_wallet' : undefined]]);
    // A change of values: one approval of the new values.
    const changed = [], {chain: held} = keypairRail({owners: new Map([['WALLET-1', OWNER]]), installation});
    const updated = await updateParams({ask: approvals(approvalMessage(), [done]).ask, sign: element(installation, changed), journal: journalOf(), key: `change:${installation}`,
      policyId, walletKind: 'native', agent, installation: hash(4), params: {payment_limit: {Int: '5'}}, installed: {...installed('WALLET-1'), server: SERVER}, onStep() {}}, held);
    assert.equal(updated.done, true, `installation: ${installation}`);
    assert.deepEqual(changed, [['approve_policy', installation ? 'update_params' : undefined]]);
  }
});

// A prepared step lives for a short time: the signer can ask for a fresh one while no wallet was asked to sign.
/** A signer that renews each transaction step `times` times and reports the hash of the step that it signed. */
const renewer = (seen, times = 1) => async (s, intent, data) => {
  let current = s;
  for (let i = 0; i < times; i++) current = await data.renew(current.hash);
  seen.push([s.hash[0], current.hash[0], data.installed]);
  return {signedPayload: s.action === 'set_up_wallet' ? `signed:${current.payload}` : `signed-${current.action}-${current.hash[0]}`, hash: current.hash};
};
const flow = extra => ({journal: journalOf(), key, policyId, agent, amount, onStep() {}, ...extra});
const submits = calls => calls.filter(([path]) => path === 'native/owner/submit').map(([, body]) => body.payload);

test('a renewed step is the one that the journal, the submission and the receipt take', async () => {
  // The creation, renewed twice.
  const seen = [], texts = [], saved = [], journal = journalOf();
  const creation = service({submit: body => (saved.push(JSON.parse(journal.get(key))), confirmed(body))});
  const created = await installAndFund(flow({ask: creation.ask, sign: renewer(seen, 2), journal, onStep: text => texts.push(text)}));
  assert.deepEqual(seen, [['1', '3', undefined]]);
  assert.deepEqual([saved[0].step.hash, saved[0].step.payload, saved[0].signedPayload], [hash(3), 'unsigned-create_wallet-3', 'signed-create_wallet-3']);
  assert.deepEqual([submits(creation.calls), created.receipts.map(r => r.transactionHash)], [['signed-create_wallet-3'], [hash(3)]]);
  // Each renewal asks for the same deployment, and the page says again what the owner does once it is prepared.
  assert.deepEqual(creation.calls.filter(([path]) => path === 'native/deploy/prepare').slice(0, 3).map(([, body]) => body), Array(3).fill({policyId, agent, amount}));
  assert.deepEqual(texts.slice(0, 7), ['Preparing the wallet…', 'Sign create wallet in your wallet…', 'Preparing the wallet…', 'Sign create wallet in your wallet…',
    'Preparing the wallet…', 'Sign create wallet in your wallet…', 'Waiting for the network to confirm…']);
  // The funding of an installed wallet.
  const funding = service({submit: confirmed}), funds = [];
  funding.state.installed = true;
  const funded = await installAndFund(flow({ask: funding.ask, sign: renewer(funds)}));
  assert.deepEqual([funds, submits(funding.calls), funded.receipts.map(r => r.transactionHash)], [[['1', '2', undefined]], ['signed-fund-2'], [hash(2)]]);
  // Each step that stages values, and the update: every one renews alone, with the stored settings of the first.
  const staged = [], change = updates({submit: confirmed, prepare: (body, state) => {
    const settled = submits(change.calls).length;
    return {policyId, revision: 4, step: step(settled < 1 ? 'stage_params' : 'update_params', ++state.prepared)};
  }});
  const updated = await updateParams(flow({ask: change.ask, sign: renewer(staged), params, expectedRevision: 4, walletKind: 'custom'}));
  const settings = {wallet: 'CWALLET', revision: 4, params: {}};
  assert.deepEqual(staged, [['1', '2', settings], ['3', '4', settings]]);
  assert.deepEqual(updated.receipts.map(r => [r.action, r.transactionHash]), [['stage_params', hash(2)], ['update_params', hash(4)]]);
});

test('each transaction of a Custom creation renews alone, and only for the code of the owner build', async () => {
  const custom = named => {
    const calls = [], state = {settled: 0, prepared: 0};
    const ask = async (path, body) => {
      calls.push([path, body]);
      if (path === 'native/owner/submit') return (state.settled++, confirmed(body));
      return state.settled >= 2 ? {policyId, walletKind: 'custom', installed: true, installation: {wallet: 'CWALLET'}}
        : {policyId, walletKind: 'custom', step: step('create_wallet', ++state.prepared), deployment: {wasmHash: named(state.prepared)}};
    };
    return {ask, calls};
  };
  const seen = [], builds = [], build = async () => (builds.push(1), hash(9)), two = custom(() => hash(9));
  const result = await installAndFund(flow({ask: two.ask, sign: renewer(seen), walletKind: 'custom', build}));
  assert.deepEqual([seen, builds.length], [[['1', '2', undefined], ['3', '4', undefined]], 1]);
  assert.deepEqual(result.receipts.map(r => r.transactionHash), [hash(2), hash(4)]);
  // A fresh step of other code is refused: nothing is signed or sent.
  const signed = [], journal = journalOf(), other = custom(n => hash(n === 1 ? 9 : 8));
  await assert.rejects(installAndFund(flow({ask: other.ask, sign: renewer(signed), journal, walletKind: 'custom', build})),
    error => error instanceof OwnerFlowError && error.code === 'custom_code_hash_mismatch');
  assert.deepEqual([signed, submits(other.calls), journal.map.size], [[], [], 0]);
});

test('a renewed wallet setup is completed, saved and registered as the one that was signed; its approval has no renewal', async () => {
  const {world, chain} = keypairRail(), service = keypairService(), seen = [], journal = journalOf();
  world.send = 'lost';
  const sign = async (s, intent, data) => {
    if (s.action !== 'approve_policy') return renewer(seen)(s, intent, data);
    assert.equal(data, undefined);
    return ownerSigns([])(s);
  };
  const input = flow({ask: service.ask, sign, journal, reviewed: reviewed(), walletKind: 'native'});
  await assert.rejects(installAndFund(input, chain), error => error instanceof OwnerFlowError && error.retry);
  const saved = JSON.parse(journal.get(`${key}:wallet-setup`));
  const signed = [...world.setups][1];
  assert.deepEqual([world.prepared, seen.length, saved.hash], [2, 1, signed]);
  // The lost send is settled from the saved bytes of the renewed setup, with no second signature.
  world.send = 'ok';
  const result = await installAndFund(input, chain);
  assert.deepEqual([result.wallet, seen.length, world.created], ['WALLET-2', 1, ['WALLET-2']]);
  assert.equal(result.receipts[0].transactionHash, signed);
});

test('a renewed funding of a keypair wallet is checked by the rail and saved with its installation', async () => {
  for (const renewed of ['unsigned-fund-2', 'approval-alone']) {
    const {chain} = keypairRail(), seen = [], saved = [], journal = journalOf();
    let prepared = 0;
    const ask = async (path, body) => {
      if (path === 'native/deploy/prepare') return {policyId, installed: true, approved: true, walletKind: 'native', wallet: 'WALLET-9', installation: {wallet: 'WALLET-9', server: SERVER}};
      if (path === 'native/owner/prepare') return {policyId, step: {...step('fund', ++prepared), ...(prepared === 2 ? {payload: renewed} : {})}};
      if (path === 'native/owner/submit') return (saved.push(JSON.parse(journal.get(key))), confirmed(body));
      throw new Error(path);
    };
    const running = installAndFund(flow({ask, sign: renewer(seen), journal, reviewed: reviewed(), walletKind: 'native'}), chain);
    if (renewed === 'approval-alone') {
      await assert.rejects(running, error => error instanceof OwnerFlowError && error.code === 'asset_mismatch');
      assert.deepEqual([seen, saved], [[], []]);
    } else {
      assert.deepEqual((await running).receipts.map(r => r.transactionHash), [hash(2)]);
      assert.deepEqual([saved[0].step.hash, saved[0].installation], [hash(2), {wallet: 'WALLET-9', agent, server: SERVER}]);
    }
  }
});

test('a lost reply after a renewal resumes the renewed step with no second signature', async () => {
  const seen = [], journal = journalOf();
  let lost = true;
  const {ask, calls} = service({submit: body => {
    if (lost) {lost = false; throw refusal('network_unavailable', {retry: 'same_request_id'}, 503);}
    return confirmed(body);
  }});
  const input = flow({ask, sign: renewer(seen), journal});
  await assert.rejects(installAndFund(input), error => error instanceof OwnerFlowError && error.retry);
  assert.equal(JSON.parse(journal.get(key)).step.hash, hash(2));
  const result = await installAndFund(input);
  assert.deepEqual([seen.length, submits(calls), result.receipts.map(r => r.transactionHash)], [1, ['signed-create_wallet-2', 'signed-create_wallet-2'], [hash(2)]]);
});

test('a signer that renews nothing resolves with the signed text alone or with its hash; an unnamed or unknown step is refused', async () => {
  const answers = [
    [async s => `signed-${s.action}-1`, null],
    [async s => ({signedPayload: `signed-${s.action}-1`, hash: s.hash}), null],
    // The hash of a step that was not offered, and no hash.
    [async s => ({signedPayload: `signed-${s.action}-1`, hash: hash(7)}), /another step than the prepared one/],
    [async s => ({signedPayload: `signed-${s.action}-1`}), /another step than the prepared one/],
    [async s => ({signedPayload: '', hash: s.hash}), /did not return the signed step/],
    // Text alone after a renewal could be the bytes of either step.
    [async (s, intent, data) => (await data.renew(s.hash), `signed-${s.action}-2`), /did not say which step/],
  ];
  for (const [sign, refused] of answers) {
    const journal = journalOf(), {ask, calls} = service({submit: confirmed});
    const running = installAndFund(flow({ask, sign, journal}));
    if (!refused) {
      assert.deepEqual((await running).receipts.map(r => r.transactionHash), [hash(1)]);
      continue;
    }
    await assert.rejects(running, error => error instanceof OwnerFlowError && refused.test(error.message));
    assert.deepEqual([submits(calls), journal.map.size], [[], 0]);
  }
});

test('a renewal that is another step, expired, already installed or over another revision is refused and signs nothing', async () => {
  const refusedRun = async (running, calls, journal, seen, matches) => {
    await assert.rejects(running, error => error instanceof OwnerFlowError && matches(error));
    assert.deepEqual([seen, submits(calls), journal.map.size], [[], [], 0]);
  };
  const first = {policyId, step: step('create_wallet', 1)};
  for (const [next, matches] of [
    [{policyId, step: step('fund', 2)}, error => error.retry && /prepared another step/.test(error.message)],
    [{policyId, step: {...step('create_wallet', 2), expiresAt: 1}}, error => error.retry && /already expired/.test(error.message)],
    [{policyId, installed: true, installation: {wallet: 'CWALLET'}}, error => error.retry && /as installed/.test(error.message)],
    [{policyId: 'other', step: step('create_wallet', 2)}, error => /different policy/.test(error.message)],
    [{policyId, walletKind: 'custom', step: step('create_wallet', 2)}, error => /another wallet kind/.test(error.message)],
  ]) {
    const seen = [], calls = [], journal = journalOf(), replies = [first, next];
    await refusedRun(installAndFund(flow({ask: async (path, body) => (calls.push([path, body]), replies.shift()), sign: renewer(seen), journal})), calls, journal, seen, matches);
  }
  for (const [next, matches] of [
    [{policyId, revision: 5, step: step('update_params', 2)}, error => error.code === 'revision_changed'],
    [{policyId, revision: 4, step: step('fund', 2)}, error => /differs from this change/.test(error.message)],
  ]) {
    const seen = [], journal = journalOf(), replies = [{policyId, revision: 4, step: step('update_params', 1)}, next];
    const {ask, calls} = updates({submit: confirmed, prepare: () => replies.shift()});
    await refusedRun(updateParams(flow({ask, sign: renewer(seen), journal, params})), calls, journal, seen, matches);
  }
});

test('only the shown step renews, once at a time, and nothing renews after the signer answered', async () => {
  const stale = error => error instanceof OwnerFlowError && /not the step that is shown/.test(error.message);
  const {ask, calls, state} = service({submit: confirmed});
  let kept;
  await installAndFund(flow({ask, sign: async (s, intent, data) => {
    kept = data.renew;
    await assert.rejects(data.renew(hash(8)), stale);
    // Two requests for one step share one preparation.
    const [one, two] = await Promise.all([data.renew(s.hash), data.renew(s.hash)]);
    assert.deepEqual([one.hash, two.hash, state.prepared], [hash(2), hash(2), 2]);
    await assert.rejects(data.renew(s.hash), stale);
    return {signedPayload: 'signed-create_wallet-2', hash: one.hash};
  }}));
  const before = calls.length;
  await assert.rejects(kept(hash(2)), stale);
  assert.equal(calls.length, before);
  // The owner cancels while a renewal runs: the fresh step reaches no one.
  let late, answer;
  const slow = service({submit: confirmed});
  const waiting = async (path, body) => {
    if (slow.state.prepared === 1) await new Promise(resolve => {answer = resolve;});
    return slow.ask(path, body);
  };
  await assert.rejects(installAndFund(flow({ask: waiting, sign: async (s, intent, data) => {
    late = data.renew(s.hash);
    late.catch(() => {});
    throw new Error('Signing was cancelled.');
  }})), /was cancelled/);
  answer();
  await assert.rejects(late, stale);
  assert.deepEqual(submits(slow.calls), []);
});
