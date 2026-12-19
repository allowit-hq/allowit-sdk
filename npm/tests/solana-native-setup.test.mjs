// The keypair setup of a Native wallet on Solana with the rail's own reading of signed setup bytes. The setup is the
// step that creates and funds the wallet: no funding step follows it, so the workflow records the wallet as funded only
// for signed bytes that move the reviewed amount into it. The network is a stub: nothing here reaches Solana.
import assert from 'node:assert/strict';
import {generateKeyPairSync, randomBytes, sign as ed25519Sign} from 'node:crypto';
import test from 'node:test';
import {base58, base64} from '@allowit/solana/bytes';
import {messageBytes, wire} from '@allowit/solana/message';
import {messageHash, setupMessage} from '@allowit/solana/native-wallet';
import {DEVNET, USDC_DEVNET} from '@allowit/solana/networks';
import {ownerChain} from '@allowit/solana/owner-chain';
import {installAndFund, OwnerFlowError} from '../src/owner-workflow.js';

const policyId = 'policy-sol-1', key = 'flow:owner:sol', amount = '5';
const USDC = {symbol: 'USDC', issuer: USDC_DEVNET};

/** A Solana key: its address and its private key. */
function keyOf() {
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  return {address: base58(Buffer.from(publicKey.export({format: 'jwk'}).x, 'base64url')), privateKey};
}
const owner = keyOf(), agent = keyOf().address, server = keyOf().address;

/** A setup that the owner signed: it approves 5 USDC to the delegate and moves `funding` base units into the wallet. */
function signedSetup(funding) {
  const validUntil = Math.floor(Date.now() / 1000) + 300;
  const message = messageBytes(setupMessage({owner: owner.address, mint: USDC_DEVNET, agent, server, allowance: 5_000_000n, funding, decimals: 6,
    token: {nothing: 2_039_280n}, delegate: {nothing: 3_361_680n}, tag: `allowit:setup:${agent}:${server}:${validUntil}`, blockhash: base58(randomBytes(32))}));
  const signature = new Uint8Array(ed25519Sign(null, message, owner.privateKey));
  return {payload: base64(wire([signature], message)), hash: messageHash(message), validUntil};
}

function journalOf(entries = {}) {
  const map = new Map(Object.entries(entries));
  return {map, get: k => map.get(k) ?? null, set: (k, v) => void map.set(k, v), remove: k => void map.delete(k)};
}

/**
 * The rail's hooks with a stub network: the rail reads and checks signed setup bytes, `prepare` hands out `setup`, and
 * the network holds every sent setup as successful.
 */
function chainOf(setup) {
  const world = {sent: []};
  const keypairSetup = {
    ...ownerChain.keypairSetup,
    prepare: async input => {
      assert.deepEqual([input.network, input.owner, input.agent, input.server, input.amount, input.asset], [DEVNET, owner.address, agent, server, amount, USDC]);
      return {wallet: ownerChain.keypairSetup.read(setup.payload, DEVNET).wallet,
        step: {action: 'set_up_wallet', payload: 'unsigned-setup', hash: setup.hash, expiresAt: setup.validUntil},
        complete: ownerSigned => (assert.equal(ownerSigned, 'owner-signature'), setup.payload)};
    },
    send: async (net, signedPayload, hash) => (world.sent.push(hash), 9),
  };
  const chain = {
    transaction: async (net, hash) => world.sent.includes(hash) ? {hash, ledger: 9, successful: true} : 'missing',
    expiredRecord: async () => null,
    keypairSetup,
  };
  return {world, chain};
}

/** A service for one Native policy: the setup requirement, the registration and an installed, approved wallet. */
function service() {
  const calls = [], state = {wallet: null};
  const ask = async (path, body) => {
    calls.push([path, body]);
    if (path === 'native/deploy/prepare') {
      if (!state.wallet) throw Object.assign(new Error('wallet_setup_required'), {status: 409, code: 'wallet_setup_required',
        details: {walletKind: 'native', policyId, network: DEVNET, owner: owner.address, agent, server}});
      return {policyId, installed: true, approved: true, walletKind: 'native', wallet: state.wallet, installation: {wallet: state.wallet, server}};
    }
    if (path === 'native/register') {
      state.wallet = body.configuration.wallet;
      return {registered: true, wallet: state.wallet, policyId: body.policyId};
    }
    throw new Error(`The service prepares no ${path} here.`);
  };
  return {ask, calls, state};
}

const run = (chain, ask, journal) => installAndFund(chain, {network: DEVNET, ask, sign: async () => 'owner-signature', journal, key, policyId,
  owner: owner.address, agent, amount, walletKind: 'native', reviewed: {source: 's', params: {}, asset: USDC}, historyPauseMs: 0, onStep() {}});

test('a Solana Native setup that moves the reviewed amount funds the wallet, and no funding step follows', async () => {
  const setup = signedSetup(5_000_000n), {world, chain} = chainOf(setup), {ask, calls} = service(), journal = journalOf();
  const result = await run(chain, ask, journal);
  assert.deepEqual(world.sent, [setup.hash]);
  assert.deepEqual(result.receipts.map(r => r.action), ['set_up_wallet']);
  // The setup moved the funds, and only then is the wallet recorded as funded: no funding step is prepared.
  assert.ok(journal.get(`${key}:funded`));
  assert.equal(calls.some(([path]) => path === 'native/owner/prepare'), false);
});

test('a Solana Native setup that moves no tokens is neither sent nor recorded as funded', async () => {
  const setup = signedSetup(0n), {world, chain} = chainOf(setup), {ask, calls} = service(), journal = journalOf();
  await assert.rejects(run(chain, ask, journal), error => error instanceof OwnerFlowError && /does not move the amount/.test(error.message) && error.retry === false);
  assert.deepEqual(world.sent, []);
  assert.equal(journal.get(`${key}:funded`), null);
  assert.equal(journal.get(`${key}:wallet-setup`), null);
  assert.equal(calls.some(([path]) => path === 'native/register'), false);
});

test('a saved Solana Native setup that moves no tokens stays saved and is not recorded as funded', async () => {
  const setup = signedSetup(0n), {world, chain} = chainOf(setup), {ask, calls} = service();
  const saved = JSON.stringify({hash: setup.hash, signedPayload: setup.payload, owner: owner.address, agent, server, amount});
  const journal = journalOf({[`${key}:wallet-setup`]: saved});
  await assert.rejects(run(chain, ask, journal), error => error instanceof OwnerFlowError && /another agent key or amount/.test(error.message));
  assert.deepEqual(world.sent, []);
  assert.equal(journal.get(`${key}:wallet-setup`), saved);
  assert.equal(journal.get(`${key}:funded`), null);
  assert.equal(calls.some(([path]) => path === 'native/register'), false);
});

test('a retained Solana Native setup that moves no tokens does not make an installed wallet funded', async () => {
  const setup = signedSetup(0n), {chain} = chainOf(setup), {ask, state} = service();
  state.wallet = ownerChain.keypairSetup.read(setup.payload, DEVNET).wallet;
  const saved = JSON.stringify({hash: setup.hash, signedPayload: setup.payload, owner: owner.address, agent, server, amount});
  const journal = journalOf({[`${key}:wallet-setup`]: saved});
  await assert.rejects(run(chain, ask, journal), error => error instanceof OwnerFlowError && /original wallet setup/.test(error.message));
  assert.equal(journal.get(`${key}:funded`), null);
  assert.equal(journal.get(`${key}:wallet-setup`), saved);
});
