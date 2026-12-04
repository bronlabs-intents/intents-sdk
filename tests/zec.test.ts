import { describe, expect, it, vi } from 'vitest';
import * as bitcoin from 'bitcoinjs-lib';
import bs58 from 'bs58';
import { ethers } from 'ethers';

import { initNetworks } from '../src/networks/index.js';
import { ZecNetwork } from '../src/networks/zec.js';
import {
  allowedSettlementMethods,
  AttestationMessageParams,
  buildAttestationPreimage,
  encodePayerSignatureProof,
  secp256k1Digest,
  SettlementMethod,
  verifySettlementProof
} from '../src/attestation.js';

const payerKey = new ethers.SigningKey(ethers.id('zec-payer'));
const otherKey = new ethers.SigningKey(ethers.id('zec-other'));
const recipientKey = new ethers.SigningKey(ethers.id('zec-recipient'));

const derive = new ZecNetwork('http://localhost:18000', 12);

const SENDER = derive.addressFromPublicKey(payerKey.compressedPublicKey);
const OTHER = derive.addressFromPublicKey(otherKey.compressedPublicKey);
const RECIPIENT = derive.addressFromPublicKey(recipientKey.compressedPublicKey);

const t3Payload = Buffer.concat([Buffer.from('1cbd', 'hex'), Buffer.alloc(20, 7)]);
const P2SH_RECIPIENT = bs58.encode(Buffer.concat([t3Payload, bitcoin.crypto.hash256(t3Payload).subarray(0, 4)]));

const TXID = 'ab'.repeat(32);
const PREV_A = '01'.repeat(32);
const PREV_B = '02'.repeat(32);

const BLOCKTIME = 1796396418;

const UNPAID = { from: '', to: '', token: '', amount: 0n };

const output = (type: string, addresses: string[] | undefined, valueZat: number) =>
  ({ value: valueZat / 1e8, valueZat, n: 0, scriptPubKey: { type, ...(addresses ? { addresses } : {}) } });

const p2pkh = (address: string, valueZat: number) => output('pubkeyhash', [address], valueZat);
const p2sh = (address: string, valueZat: number) => output('scripthash', [address], valueZat);
const nulldata = () => output('nulldata', undefined, 0);

const input = (txid: string, vout = 0) => ({ txid, vout, scriptSig: { asm: '', hex: '' }, sequence: 4294967295 });

const emptyOrchard = () => ({ actions: [], valueBalance: 0, valueBalanceZat: 0 });

const transparent = (overrides: Record<string, unknown> = {}): Record<string, any> => ({
  in_active_chain: true,
  height: 100,
  confirmations: 20,
  vin: [input(PREV_A)],
  vout: [p2pkh(RECIPIENT, 600), p2pkh(SENDER, 390)],
  vShieldedSpend: [],
  vShieldedOutput: [],
  vjoinsplit: [],
  orchard: emptyOrchard(),
  valueBalance: 0,
  valueBalanceZat: 0,
  txid: TXID,
  version: 5,
  blocktime: BLOCKTIME,
  ...overrides
});

const prevTx = (txid: string, vout: unknown[]) => transparent({ txid, vin: [input('ff'.repeat(32))], vout });

const defaultPrevs = () => ({ [PREV_A]: prevTx(PREV_A, [p2pkh(SENDER, 1000)]) });

let port = 18100;

function mockedNetwork(tx: unknown, prevTxs: Record<string, unknown> = defaultPrevs(), chain = 'main') {
  const network = new ZecNetwork(`http://localhost:${port++}`, 12);

  const rpc = vi.spyOn(network as any, 'rpcCall').mockImplementation(async (...args: any[]) => {
    const [method, params] = args as [string, any[]];

    if (method === 'getblockchaininfo') {
      return { chain };
    }

    if (method !== 'getrawtransaction' || params[1] !== 1) {
      throw new Error(`Unexpected RPC ${method} ${JSON.stringify(params)}`);
    }

    if (params[0] === TXID && tx !== undefined) {
      return tx;
    }

    if (params[0] in prevTxs) {
      return prevTxs[params[0]];
    }

    throw new Error('RPC Error: Transaction not found in mempool or best chain');
  });

  return { network, rpc };
}

const read = (tx: unknown, prevTxs?: Record<string, unknown>, recipient = RECIPIENT, sender = SENDER) =>
  mockedNetwork(tx, prevTxs).network.getTxData(TXID, '0x0', recipient, undefined, sender);

describe('getTxData transparent transfers', () => {
  it('credits the payment and echoes the order, change excluded', async () => {
    expect(await read(transparent())).toEqual({ from: SENDER, to: RECIPIENT, token: '0x0', amount: 600n, confirmed: true, timestamp: BLOCKTIME, txId: TXID });
  });

  it('sums several inputs of the payer and several outputs to the recipient', async () => {
    const tx = transparent({
      vin: [input(PREV_A), input(PREV_B, 0), input(PREV_B, 1)],
      vout: [p2pkh(RECIPIENT, 1200), nulldata(), p2pkh(RECIPIENT, 700), p2pkh(SENDER, 50)]
    });

    const prevs = { ...defaultPrevs(), [PREV_B]: prevTx(PREV_B, [p2pkh(SENDER, 500), p2pkh(SENDER, 600)]) };

    expect(await read(tx, prevs)).toMatchObject({ from: SENDER, amount: 1900n, confirmed: true });
  });

  it('credits a P2SH recipient', async () => {
    const tx = transparent({ vout: [p2sh(P2SH_RECIPIENT, 600), p2pkh(SENDER, 390)] });
    expect(await read(tx, undefined, P2SH_RECIPIENT)).toMatchObject({ to: P2SH_RECIPIENT, amount: 600n });
  });

  it('accepts a v6 transaction with an empty ironwood bundle and without the float balance', async () => {
    const tx = transparent({ version: 6, ironwood: { actions: [], valueBalanceZat: 0 }, valueBalance: undefined });
    expect(await read(tx)).toMatchObject({ amount: 600n });
  });

  it('reads an upper-case txid as its lowercase form', async () => {
    const { network, rpc } = mockedNetwork(transparent());

    expect(await network.getTxData(TXID.toUpperCase(), '0x0', RECIPIENT, undefined, SENDER)).toMatchObject({ amount: 600n, txId: TXID });
    expect(rpc).toHaveBeenCalledWith('getrawtransaction', [TXID, 1]);
  });

  it('credits only pubkeyhash and scripthash outputs to the recipient', async () => {
    const tx = transparent({ vout: [output('pubkey', [RECIPIENT], 300), output('multisig', [RECIPIENT], 200), p2pkh(SENDER, 490)] });
    expect(await read(tx)).toMatchObject(UNPAID);
  });

  it('pays nothing to another recipient or to a recipient spelled in another case', async () => {
    expect(await read(transparent(), undefined, OTHER)).toMatchObject(UNPAID);
    expect(await read(transparent(), undefined, RECIPIENT.toLowerCase())).toMatchObject(UNPAID);
  });
});

describe('getTxData rejects', () => {
  it.each([
    ['short', TXID.slice(2)],
    ['0x-prefixed', `0x${TXID.slice(2)}`],
    ['non-hex', 'zz'.repeat(32)],
  ])('a %s txid without querying the node', async (_, txHash) => {
    const { network, rpc } = mockedNetwork(transparent());

    expect(await network.getTxData(txHash, '0x0', RECIPIENT, undefined, SENDER)).toEqual({ ...UNPAID, confirmed: true, timestamp: 0 });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('a settlement from an address to itself without querying the node', async () => {
    const { network, rpc } = mockedNetwork(transparent());

    expect(await network.getTxData(TXID, '0x0', SENDER, undefined, SENDER)).toEqual({ ...UNPAID, confirmed: true, timestamp: 0 });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('a non-native token without querying the node', async () => {
    const { network, rpc } = mockedNetwork(transparent());

    expect(await network.getTxData(TXID, 'some-token', RECIPIENT, undefined, SENDER)).toEqual({ ...UNPAID, confirmed: true, timestamp: 0 });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('a transaction funded only from a shielded pool (empty vin)', async () => {
    const tx = transparent({ vin: [], vout: [p2pkh(RECIPIENT, 600)], version: 6, ironwood: { actions: [{}], valueBalanceZat: 610 } });
    expect(await read(tx)).toMatchObject({ ...UNPAID, confirmed: true });
  });

  it('an empty vin even with every shielded field empty', async () => {
    expect(await read(transparent({ vin: [] }))).toMatchObject(UNPAID);
  });

  it('a coinbase transaction', async () => {
    expect(await read(transparent({ vin: [{ coinbase: '03af9137', sequence: 4294967295 }] }))).toMatchObject(UNPAID);
  });

  it('an input without a txid', async () => {
    expect(await read(transparent({ vin: [{ vout: 0 }] }))).toMatchObject(UNPAID);
  });

  it('an input without an integer output index', async () => {
    expect(await read(transparent({ vin: [{ txid: PREV_A, vout: '0' }] }))).toMatchObject(UNPAID);
  });

  it.each([
    ['a sprout joinsplit', { vjoinsplit: [{}] }],
    ['a sapling spend', { vShieldedSpend: [{}] }],
    ['a sapling output', { vShieldedOutput: [{}] }],
    ['a sapling value balance', { valueBalanceZat: 5 }],
    ['a float sapling value balance', { valueBalance: 0.00000005 }],
    ['orchard actions', { orchard: { ...emptyOrchard(), actions: [{}] } }],
    ['an orchard value balance', { orchard: { ...emptyOrchard(), valueBalanceZat: -5 } }],
    ['a float orchard value balance', { orchard: { ...emptyOrchard(), valueBalance: 0.00000005 } }],
    ['ironwood actions', { ironwood: { actions: [{}], valueBalanceZat: 0 } }],
    ['an ironwood value balance', { ironwood: { actions: [], valueBalanceZat: -5 } }],
    ['a shielding ironwood bundle', { vout: [], ironwood: { actions: [{}, {}], valueBalance: -0.0000099, valueBalanceZat: -990 } }],
  ])('a transaction with %s', async (_, overrides) => {
    expect(await read(transparent(overrides))).toMatchObject({ ...UNPAID, confirmed: true });
  });

  it.each([
    ['vjoinsplit', { vjoinsplit: null }],
    ['vjoinsplit', { vjoinsplit: {} }],
    ['vShieldedSpend', { vShieldedSpend: 'none' }],
    ['valueBalanceZat', { valueBalanceZat: '0' }],
    ['orchard', { orchard: 'empty' }],
    ['orchard', { orchard: [] }],
    ['orchard.actions', { orchard: { ...emptyOrchard(), actions: {} } }],
    ['ironwood', { ironwood: null }],
    ['vout', { vout: {} }],
  ])('a present %s of an unexpected type', async (_, overrides) => {
    expect(await read(transparent(overrides))).toMatchObject(UNPAID);
  });

  it('an input funded by another address', async () => {
    const tx = transparent({ vin: [input(PREV_A), input(PREV_B)] });
    const prevs = { ...defaultPrevs(), [PREV_B]: prevTx(PREV_B, [p2pkh(OTHER, 500)]) };

    expect(await read(tx, prevs)).toMatchObject(UNPAID);
  });

  it('a transaction the expected sender does not fund at all', async () => {
    expect(await read(transparent(), { [PREV_A]: prevTx(PREV_A, [p2pkh(OTHER, 1000)]) })).toMatchObject(UNPAID);
  });

  it('a sender spelled in another case', async () => {
    expect(await read(transparent(), undefined, RECIPIENT, SENDER.toLowerCase())).toMatchObject(UNPAID);
  });

  it('a non-P2PKH previous output even with the sender address', async () => {
    expect(await read(transparent(), { [PREV_A]: prevTx(PREV_A, [p2sh(SENDER, 1000)]) })).toMatchObject(UNPAID);
  });

  it('a previous output with several addresses', async () => {
    expect(await read(transparent(), { [PREV_A]: prevTx(PREV_A, [output('pubkeyhash', [SENDER, OTHER], 1000)]) })).toMatchObject(UNPAID);
  });

  it('transparent outputs worth more than the transparent inputs', async () => {
    const tx = transparent({ vout: [p2pkh(RECIPIENT, 600), p2pkh(SENDER, 401)] });
    expect(await read(tx)).toMatchObject(UNPAID);
  });
});

describe('getTxData retries', () => {
  it.each([
    'vin',
    'vout',
    'vjoinsplit',
    'vShieldedSpend',
    'vShieldedOutput',
    'valueBalanceZat',
    'orchard',
  ])('when the node omits %s', async (field) => {
    const tx = transparent();
    delete tx[field];

    expect(await read(tx)).toBeUndefined();
  });

  it.each([
    ['orchard', 'actions'],
    ['orchard', 'valueBalanceZat'],
    ['ironwood', 'actions'],
    ['ironwood', 'valueBalanceZat'],
  ])('when the node omits %s.%s', async (pool, field) => {
    const tx = transparent({ ironwood: { actions: [], valueBalanceZat: 0 } });
    delete tx[pool][field];

    expect(await read(tx)).toBeUndefined();
  });

  it('when the node does not know the transaction', async () => {
    expect(await read(undefined)).toBeUndefined();
  });

  it('when the node returns no transaction', async () => {
    expect(await read(null)).toBeUndefined();
  });

  it('when the node returns another transaction', async () => {
    expect(await read(transparent({ txid: 'cd'.repeat(32) }))).toBeUndefined();
  });

  it('when a previous transaction cannot be fetched', async () => {
    expect(await read(transparent(), {})).toBeUndefined();
  });

  it('when the node returns no previous transaction or another one', async () => {
    expect(await read(transparent(), { [PREV_A]: null })).toBeUndefined();
    expect(await read(transparent(), { [PREV_A]: prevTx(PREV_B, [p2pkh(SENDER, 1000)]) })).toBeUndefined();
  });

  it('when a confirmed transaction has no numeric blocktime', async () => {
    expect(await read(transparent({ blocktime: undefined }))).toBeUndefined();
    expect(await read(transparent({ blocktime: '1796396418' }))).toBeUndefined();
  });

  it('when the previous output index is out of range', async () => {
    expect(await read(transparent({ vin: [input(PREV_A, 3)] }))).toBeUndefined();
  });

  it('when an output or a previous output has no integer valueZat', async () => {
    expect(await read(transparent({ vout: [{ ...p2pkh(RECIPIENT, 600), valueZat: undefined }] }))).toBeUndefined();
    expect(await read(transparent({ vout: [{ ...p2pkh(RECIPIENT, 600), valueZat: 600.5 }] }))).toBeUndefined();
    expect(await read(transparent(), { [PREV_A]: prevTx(PREV_A, [{ ...p2pkh(SENDER, 1000), valueZat: undefined }]) })).toBeUndefined();
  });
});

describe('getTxData confirmations', () => {
  it('reports a mempool transaction as unconfirmed', async () => {
    const tx = transparent({ in_active_chain: false, confirmations: undefined, height: undefined, blocktime: undefined });
    expect(await read(tx)).toMatchObject({ from: SENDER, amount: 600n, confirmed: false, timestamp: 0 });
  });

  it('confirms at 12 confirmations, not at 11', async () => {
    expect(await read(transparent({ confirmations: 11 }))).toMatchObject({ amount: 600n, confirmed: false });
    expect(await read(transparent({ confirmations: 12 }))).toMatchObject({ amount: 600n, confirmed: true });
  });

  it('does not confirm a transaction outside the active chain', async () => {
    expect(await read(transparent({ in_active_chain: false }))).toMatchObject({ confirmed: false });
  });

  it('keeps an unconfirmed reject unconfirmed', async () => {
    expect(await read(transparent({ vin: [], confirmations: undefined, blocktime: undefined }))).toEqual({ ...UNPAID, confirmed: false, timestamp: 0 });
  });
});

describe('node connection', () => {
  it('accepts a node serving mainnet and rejects another chain', async () => {
    await expect(mockedNetwork(transparent()).network.ping()).resolves.toBeUndefined();
    await expect(mockedNetwork(transparent(), undefined, 'test').network.ping()).rejects.toThrow('expected main');
  });

  it('refuses to read a transaction from a node on another chain', async () => {
    const { network, rpc } = mockedNetwork(transparent(), undefined, 'test');

    await expect(network.getTxData(TXID, '0x0', RECIPIENT, undefined, SENDER)).rejects.toThrow('expected main');
    expect(rpc).not.toHaveBeenCalledWith('getrawtransaction', expect.anything());
  });

  it('pins the chain once for several reads with numeric verbosity', async () => {
    const { network, rpc } = mockedNetwork(transparent());

    await network.getTxData(TXID, '0x0', RECIPIENT, undefined, SENDER);
    await network.getTxData(TXID, '0x0', RECIPIENT, undefined, SENDER);

    expect(rpc.mock.calls.filter(([method]) => method === 'getblockchaininfo')).toHaveLength(1);
    expect(rpc).toHaveBeenCalledWith('getrawtransaction', [TXID, 1]);
  });

  it('is registered as ZEC with native decimals and no transfers', async () => {
    const network = initNetworks({ ZEC: { rpcUrl: 'http://localhost:18001' } }).ZEC;

    expect(network).toBeInstanceOf(ZecNetwork);
    expect(await network.getDecimals('0x0')).toBe(8);
    await expect(network.getDecimals('some-token')).rejects.toThrow();
    await expect(network.transfer('key', RECIPIENT, 1n, '0x0')).rejects.toThrow('does not support transfers');
  });
});

describe('Zcash payer signatures', () => {
  const params: AttestationMessageParams = {
    orderEngine: '0x1111111111111111111111111111111111111111',
    leg: 'user',
    orderId: 'order-abc',
    counterparty: RECIPIENT,
    token: '0x0',
    baseAmount: 1000000n,
    quoteAmount: 0n,
    price: 2000000000000000000n
  };

  const preimage = buildAttestationPreimage(params);

  const verify = (publicKey: string, signature: string, from = SENDER) =>
    verifySettlementProof(derive, 'ZEC', { method: SettlementMethod.PayerSignature, proof: encodePayerSignatureProof(publicKey, signature), mintContext: { logFromWasZero: false } }, params, from);

  it('derives the t1 address of a compressed or uncompressed key', () => {
    const generator = new ethers.SigningKey(`0x${'00'.repeat(31)}01`);

    expect(derive.addressFromPublicKey(generator.compressedPublicKey)).toBe('t1UYsZVJkLPeMjxEtACvSxfWuNmddpWfxzs');
    expect(derive.addressFromPublicKey(generator.publicKey)).toBe('t1UYsZVJkLPeMjxEtACvSxfWuNmddpWfxzs');
  });

  it('matches only the exact t1 address of the key', () => {
    expect(derive.matchesAddress(payerKey.compressedPublicKey, SENDER)).toBe(true);
    expect(derive.matchesAddress(payerKey.compressedPublicKey, SENDER.toLowerCase())).toBe(false);
    expect(derive.matchesAddress(payerKey.compressedPublicKey, OTHER)).toBe(false);
    expect(derive.matchesAddress('0x1234', SENDER)).toBe(false);
  });

  it('allows only the raw payer signature on ZEC', () => {
    expect(allowedSettlementMethods('ZEC')).toEqual([SettlementMethod.PayerSignature]);
  });

  it('verifies an ECDSA signature over the preimage (method 1)', async () => {
    const signature = payerKey.sign(secp256k1Digest(preimage)).serialized;

    expect(await verify(payerKey.compressedPublicKey, signature)).toEqual({ present: true, methodAllowed: true, valid: true, sigBound: true, sigValid: true });
    expect((await verify(payerKey.compressedPublicKey, signature, SENDER.toLowerCase())).valid).toBe(false);
  });

  it('rejects a signature by another key', async () => {
    const signature = otherKey.sign(secp256k1Digest(preimage)).serialized;

    expect((await verify(payerKey.compressedPublicKey, signature)).valid).toBe(false);
    expect((await verify(otherKey.compressedPublicKey, signature)).valid).toBe(false);
  });
});
