import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as ed25519 from '@noble/ed25519';
import bs58 from 'bs58';
import { ethers } from 'ethers';

import { proxyFetch } from '../src/proxy.js';
import { NearNetwork } from '../src/networks/near.js';
import {
  allowedSettlementMethods,
  AttestationMessageParams,
  buildAttestationPreimage,
  encodePayerSignatureProof,
  SettlementMethod,
  verifySettlementProof
} from '../src/attestation.js';

vi.mock('../src/proxy.js', () => ({ proxyFetch: vi.fn() }));

const PAYER_SECRET = new Uint8Array(32).fill(7);
const OTHER_SECRET = new Uint8Array(32).fill(9);

const PAYER_KEY = ethers.hexlify(await ed25519.getPublicKeyAsync(PAYER_SECRET));
const PAYER = PAYER_KEY.slice(2);
const RECIPIENT = ethers.hexlify(await ed25519.getPublicKeyAsync(new Uint8Array(32).fill(8))).slice(2);
const OTHER = ethers.hexlify(await ed25519.getPublicKeyAsync(OTHER_SECRET)).slice(2);

const USDT = 'usdt.tether-token.near';
const USDC = '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1';

const HASH = bs58.encode(new Uint8Array(32).fill(3));
const ACTION = bs58.encode(new Uint8Array(32).fill(10));
const REFUND = bs58.encode(new Uint8Array(32).fill(11));
const TOKEN_REFUND = bs58.encode(new Uint8Array(32).fill(12));
const ACTION_BLOCK = bs58.encode(new Uint8Array(32).fill(20));

const TIMESTAMP = 1796397323;
const STORAGE = '1250000000000000000000';
const RPC = 'http://localhost:3030';

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');

const transfer = (deposit: string) => ({ Transfer: { deposit } });
const call = (method_name: string, args: unknown, deposit = '1') => ({ FunctionCall: { method_name, args: typeof args === 'string' ? args : b64(args), deposit, gas: 40000000000000 } });
const ftTransfer = (args: unknown = { receiver_id: RECIPIENT, amount: '1500000' }, deposit = '1') => call('ft_transfer', args, deposit);
const storageDeposit = (args: unknown = { account_id: RECIPIENT, registration_only: true }) => call('storage_deposit', args, STORAGE);

const event = (data: unknown[], name = 'ft_transfer') => `EVENT_JSON:${JSON.stringify({ standard: 'nep141', version: '1.0.0', event: name, data })}`;
const moved = (amount = '1500000', from = PAYER, to = RECIPIENT) => event([{ old_owner_id: from, new_owner_id: to, amount }]);

interface Receipt {
  receipt_id: string;
  predecessor_id: string;
  receiver_id: string;
  actions: unknown[];
  status?: unknown;
  logs?: string[];
}

const systemRefund = (receiver_id = PAYER, receipt_id = REFUND): Receipt => ({ receipt_id, predecessor_id: 'system', receiver_id, actions: [transfer('6772452918750000000000')] });
const tokenRefund = (deposit = '1000', receiver_id = PAYER, receipt_id = TOKEN_REFUND, predecessor_id = USDC): Receipt => ({ receipt_id, predecessor_id, receiver_id, actions: [transfer(deposit)] });

interface Shape {
  receiver: string;
  actions: unknown[];
  signer?: string;
  logs?: string[];
  status?: unknown;
  topStatus?: unknown;
  extra?: Receipt[];
}

const executed = ({ receiver, actions, signer = PAYER, logs = [], status = { SuccessValue: '' }, topStatus = { SuccessValue: '' }, extra = [systemRefund()] }: Shape) => ({
  final_execution_status: 'FINAL',
  status: topStatus,
  transaction: { hash: HASH, signer_id: signer, receiver_id: receiver, actions, priority_fee: 0 },
  transaction_outcome: { id: HASH, outcome: { executor_id: signer, status: { SuccessReceiptId: ACTION }, receipt_ids: [ACTION], logs: [] } },
  receipts_outcome: [
    { id: ACTION, block_hash: ACTION_BLOCK, outcome: { executor_id: receiver, status, receipt_ids: extra.map(r => r.receipt_id), logs } },
    ...extra.map(r => ({ id: r.receipt_id, block_hash: ACTION_BLOCK, outcome: { executor_id: r.receiver_id, status: r.status ?? { SuccessValue: '' }, receipt_ids: [], logs: r.logs ?? [] } }))
  ],
  receipts: [
    { receipt_id: ACTION, predecessor_id: signer, receiver_id: receiver, receipt: { Action: { actions, signer_id: signer } } },
    ...extra.map(r => ({ receipt_id: r.receipt_id, predecessor_id: r.predecessor_id, receiver_id: r.receiver_id, receipt: { Action: { actions: r.actions, signer_id: signer } } }))
  ]
});

const native = (amount = '3329900000000000000000000000') => executed({ receiver: RECIPIENT, actions: [transfer(amount)] });
const usdt = (logs = [moved()]) => executed({ receiver: USDT, actions: [ftTransfer()], logs });
const batch = (extra: Receipt[] = [systemRefund()], actions = [storageDeposit(), ftTransfer()]) => executed({ receiver: USDC, actions, logs: [moved()], extra });

interface NodeShape {
  tx?: unknown;
  txError?: unknown;
  experimental?: boolean;
  chainId?: string;
  block?: unknown;
}

const reply = (body: unknown, status = 200) => Promise.resolve({ status, json: () => Promise.resolve(body) }) as any;
const handlerError = (name: string) => ({ name: 'HANDLER_ERROR', cause: { name, info: {} }, code: -32000, message: 'Server error' });

function mockNode({ tx, txError, experimental = true, chainId = 'mainnet', block = { header: { timestamp: 1796397323682370000, timestamp_nanosec: '1796397323682370049' } } }: NodeShape) {
  vi.mocked(proxyFetch).mockImplementation((_url: string, init?: any) => {
    const { method } = JSON.parse(init?.body ?? '{}');

    switch (method) {
      case 'status':
        return reply({ result: { chain_id: chainId } });
      case 'EXPERIMENTAL_tx_status':
      case 'tx_status':
        if (method === 'EXPERIMENTAL_tx_status' && !experimental) {
          return reply({ error: { message: 'the method EXPERIMENTAL_tx_status does not exist/is not available', code: -32601 } }, 400);
        }

        return reply(txError ? { error: txError } : { result: tx });
      case 'block':
        return reply(block ? { result: block } : { error: handlerError('UNKNOWN_BLOCK') });
      case 'query':
        return reply({ result: { result: [...Buffer.from(JSON.stringify({ spec: 'ft-1.0.0', decimals: 6 }))], logs: [] } });
      default:
        return reply({ error: { code: -32601, message: 'Method not found' } });
    }
  });
}

const calls = () => vi.mocked(proxyFetch).mock.calls.map(([, init]) => JSON.parse((init as any).body));

const read = (tx: unknown, token = '0x0', recipient = RECIPIENT, sender = PAYER) => {
  mockNode({ tx });
  return new NearNetwork(RPC).getTxData(HASH, token, recipient, undefined, sender);
};

const UNPAID = { from: '', to: '', token: '', amount: 0n, confirmed: true, timestamp: TIMESTAMP };

beforeEach(() => {
  vi.mocked(proxyFetch).mockReset();
});

describe('getTxData accepted transfers', () => {
  it('reads a native transfer with the time of the block that executed it', async () => {
    expect(await read(native())).toEqual({ from: PAYER, to: RECIPIENT, token: '0x0', amount: 3329900000000000000000000000n, confirmed: true, timestamp: TIMESTAMP, txId: HASH });

    expect(calls().find(c => c.method === 'EXPERIMENTAL_tx_status').params).toEqual({ tx_hash: HASH, sender_account_id: PAYER, wait_until: 'NONE' });
    expect(calls().find(c => c.method === 'block').params).toEqual({ block_id: ACTION_BLOCK });
  });

  it('reads an ft_transfer whose event agrees with its arguments', async () => {
    expect(await read(usdt(), USDT)).toMatchObject({ from: PAYER, to: RECIPIENT, token: USDT, amount: 1500000n, txId: HASH });
  });

  it('rejects a token transfer that emits no event', async () => {
    expect(await read(executed({ receiver: USDC, actions: [ftTransfer()] }), USDC)).toEqual(UNPAID);
  });

  it('pays a named recipient', async () => {
    const named = 'recipient.example.near';

    expect(await read(executed({ receiver: USDT, actions: [ftTransfer({ receiver_id: named, amount: '1500000' })], logs: [moved('1500000', PAYER, named)] }), USDT, named)).toMatchObject({ to: named, amount: 1500000n });
  });

  it('reads a registration followed by an ft_transfer', async () => {
    expect(await read(batch(), USDC)).toMatchObject({ token: USDC, amount: 1500000n });
  });

  it('accepts the token refunding an over-paid storage deposit to the payer', async () => {
    expect(await read(batch([tokenRefund(STORAGE), systemRefund()]), USDC)).toMatchObject({ amount: 1500000n });
  });

  it('counts a u128 amount exactly and accepts a memo', async () => {
    const max = (2n ** 128n - 1n).toString();

    expect(await read(native(max))).toMatchObject({ amount: 2n ** 128n - 1n });
    expect(await read(executed({ receiver: USDT, actions: [ftTransfer({ receiver_id: RECIPIENT, amount: max, memo: 'invoice' })], logs: [moved(max)] }), USDT)).toMatchObject({ amount: 2n ** 128n - 1n });
    expect(await read(executed({ receiver: USDT, actions: [ftTransfer({ receiver_id: RECIPIENT, amount: '1500000', memo: null })], logs: [moved()] }), USDT)).toMatchObject({ amount: 1500000n });
  });

  it('ignores logs of receipts other than the token call', async () => {
    const noisy = { ...systemRefund(), logs: ['EVENT_JSON:{', event([], 'ft_mint')] };

    expect(await read(executed({ receiver: USDT, actions: [ftTransfer()], logs: [moved(), 'Transfer 1500000'], extra: [noisy] }), USDT)).toMatchObject({ amount: 1500000n });
  });

  it('falls back to tx_status once when the node has no EXPERIMENTAL_tx_status', async () => {
    mockNode({ tx: native(), experimental: false });

    expect(await new NearNetwork(RPC).getTxData(HASH, '0x0', RECIPIENT, undefined, PAYER)).toMatchObject({ amount: 3329900000000000000000000000n });
    expect(calls().map(c => c.method).filter(m => m.includes('tx_status'))).toEqual(['EXPERIMENTAL_tx_status', 'tx_status']);
  });
});

describe('getTxData rejects before querying', () => {
  it.each([
    ['a leading-zero spelling of the hash', `1${HASH}`, PAYER, RECIPIENT],
    ['a 31-byte hash', bs58.encode(new Uint8Array(31).fill(3)), PAYER, RECIPIENT],
    ['a hex hash', `0x${'03'.repeat(32)}`, PAYER, RECIPIENT],
    ['an upper-case sender', HASH, PAYER.toUpperCase(), RECIPIENT],
    ['a named-account sender', HASH, 'payer.example.near', RECIPIENT],
    ['a 0x-prefixed sender', HASH, `0x${PAYER}`, RECIPIENT],
    ['an invalid recipient', HASH, PAYER, 'bob..near']
  ])('%s', async (_name, hash, sender, recipient) => {
    expect(await new NearNetwork(RPC).getTxData(hash, '0x0', recipient, undefined, sender)).toEqual({ ...UNPAID, timestamp: 0 });
    expect(proxyFetch).not.toHaveBeenCalled();
  });

  it('does not read NFT settlements', async () => {
    expect(await new NearNetwork(RPC).getTxData(HASH, '0x0', RECIPIENT, 1n, PAYER)).toBeUndefined();
    expect(proxyFetch).not.toHaveBeenCalled();
  });
});

describe('getTxData retries what the node cannot answer yet', () => {
  const { transaction, receipts, ...withoutTransaction } = native();

  it.each([
    ['an unknown transaction', { txError: handlerError('UNKNOWN_TRANSACTION') }],
    ['a node timeout', { txError: handlerError('TIMEOUT_ERROR') }],
    ['a transaction that is not final', { tx: { ...native(), final_execution_status: 'EXECUTED_OPTIMISTIC' } }],
    ['a response without the transaction', { tx: { ...withoutTransaction, receipts } }],
    ['a response without receipts', { tx: { ...withoutTransaction, transaction } }],
    ['a final success without receipt outcomes', { tx: { ...native(), receipts_outcome: [] } }],
    ['a receipt outcome of unknown status', { tx: { ...native(), receipts_outcome: native().receipts_outcome.map(r => ({ ...r, outcome: { ...r.outcome, status: 'Unknown' } })) } }],
    ['a response for another hash', { tx: { ...native(), transaction: { ...transaction, hash: bs58.encode(new Uint8Array(32).fill(4)) } } }],
    ['a block the node does not have', { tx: native(), block: null }]
  ])('%s', async (_name, node: NodeShape) => {
    mockNode(node);

    expect(await new NearNetwork(RPC).getTxData(HASH, '0x0', RECIPIENT, undefined, PAYER)).toBeUndefined();
  });

  it('rethrows other node errors', async () => {
    mockNode({ txError: { code: -32000, name: 'HANDLER_ERROR', cause: { name: 'INTERNAL_ERROR' } } });

    await expect(new NearNetwork(RPC).getTxData(HASH, '0x0', RECIPIENT, undefined, PAYER)).rejects.toThrow('INTERNAL_ERROR');
  });
});

describe('getTxData rejects everything but a plain transfer', () => {
  const failure = { Failure: { ActionError: { index: 0, kind: { FunctionCallError: { ExecutionError: "Smart contract panicked: The account doesn't have enough balance" } } } } };
  const delegate = { Delegate: { delegate_action: { sender_id: PAYER, receiver_id: RECIPIENT, actions: [transfer('1')] }, signature: 'ed25519:sig' } };

  it.each([
    ['another signer', native(), '0x0', OTHER],
    ['a native order paid in a token', usdt(), '0x0'],
    ['a native transfer to another account', native(), '0x0', PAYER, OTHER],
    ['two native transfers', executed({ receiver: RECIPIENT, actions: [transfer('1'), transfer('1')] }), '0x0'],
    ['a delegate action', executed({ receiver: RECIPIENT, actions: [delegate] }), '0x0'],
    ['ft_transfer_call', executed({ receiver: USDT, actions: [call('ft_transfer_call', { receiver_id: RECIPIENT, amount: '1500000', msg: '' })], logs: [moved()] }), USDT],
    ['an ft_transfer with a deposit other than 1 yocto', executed({ receiver: USDT, actions: [ftTransfer(undefined, '2')], logs: [moved()] }), USDT],
    ['an ft_transfer to another account', executed({ receiver: USDT, actions: [ftTransfer({ receiver_id: OTHER, amount: '1500000' })], logs: [moved('1500000', PAYER, OTHER)] }), USDT],
    ['a fractional amount', executed({ receiver: USDT, actions: [ftTransfer({ receiver_id: RECIPIENT, amount: '1.5' })] }), USDT],
    ['a numeric amount', executed({ receiver: USDT, actions: [ftTransfer({ receiver_id: RECIPIENT, amount: 1500000 })] }), USDT],
    ['unparseable arguments', executed({ receiver: USDT, actions: [ftTransfer(Buffer.from('{"receiver_id":').toString('base64'))] }), USDT],
    ['an extra argument', executed({ receiver: USDT, actions: [ftTransfer({ receiver_id: RECIPIENT, amount: '1500000', msg: 'x' })] }), USDT],
    ['a memo that is not a string', executed({ receiver: USDT, actions: [ftTransfer({ receiver_id: RECIPIENT, amount: '1500000', memo: 7 })] }), USDT],
    ['a call to another token contract', usdt(), USDC],
    ['a registration of another account', batch(undefined, [storageDeposit({ account_id: OTHER, registration_only: true }), ftTransfer()]), USDC],
    ['a registration with an extra argument', batch(undefined, [storageDeposit({ account_id: RECIPIENT, registration_only: true, extra: 1 }), ftTransfer()]), USDC],
    ['a registration_only that is not a boolean', batch(undefined, [storageDeposit({ account_id: RECIPIENT, registration_only: 'yes' }), ftTransfer()]), USDC],
    ['a registration after the transfer', batch(undefined, [ftTransfer(), storageDeposit()]), USDC],
    ['three actions', batch(undefined, [storageDeposit(), ftTransfer(), ftTransfer()]), USDC],
    ['a failed transaction', executed({ receiver: USDT, actions: [ftTransfer()], status: failure, topStatus: failure }), USDT],
    ['a failure in a later receipt only', executed({ receiver: USDT, actions: [ftTransfer()], logs: [moved()], extra: [{ ...systemRefund(), status: failure }] }), USDT],
    ['a token call that returns a promise', executed({ receiver: USDT, actions: [ftTransfer()], logs: [moved()], status: { SuccessReceiptId: REFUND } }), USDT],
    ['a cross-contract receipt', batch([{ ...tokenRefund(), receiver_id: OTHER, actions: [call('ft_on_transfer', {})] }]), USDC],
    ['a token refund without a registration', executed({ receiver: USDC, actions: [ftTransfer()], logs: [moved()], extra: [tokenRefund()] }), USDC],
    ['a token refund to another account', batch([tokenRefund('1000', OTHER)]), USDC],
    ['two token refunds', batch([tokenRefund('1000'), tokenRefund('1000', PAYER, REFUND)]), USDC],
    ['a token refund above the storage deposit', batch([tokenRefund(`${STORAGE}1`)]), USDC],
    ['a system receipt to another account', executed({ receiver: RECIPIENT, actions: [transfer('1')], extra: [systemRefund(OTHER)] }), '0x0'],
    ['an event for another amount', usdt([moved('1500001')]), USDT],
    ['an event from another owner', usdt([moved('1500000', OTHER)]), USDT],
    ['an event with two entries', usdt([event([{ old_owner_id: PAYER, new_owner_id: RECIPIENT, amount: '1000000' }, { old_owner_id: PAYER, new_owner_id: RECIPIENT, amount: '500000' }])]), USDT],
    ['two ft_transfer events', usdt([moved(), moved()]), USDT],
    ['a mint inside the transfer', usdt([moved(), event([{ owner_id: RECIPIENT, amount: '1' }], 'ft_mint')]), USDT],
    ['a malformed event', usdt([moved(), 'EVENT_JSON:{"standard":']), USDT]
  ])('%s', async (_name, tx, token, sender = PAYER, recipient = RECIPIENT) => {
    expect(await read(tx, token as string, recipient as string, sender as string)).toEqual(UNPAID);
  });
});

describe('node connection', () => {
  it('accepts a node serving mainnet and rejects another chain', async () => {
    mockNode({ chainId: 'mainnet' });
    await expect(new NearNetwork(RPC).ping()).resolves.toBeUndefined();

    mockNode({ chainId: 'testnet' });
    await expect(new NearNetwork(RPC).ping()).rejects.toThrow('testnet');
  });

  it('refuses to read a transaction from a node on another chain', async () => {
    mockNode({ tx: native(), chainId: 'testnet' });

    await expect(new NearNetwork('http://localhost:3031').getTxData(HASH, '0x0', RECIPIENT, undefined, PAYER)).rejects.toThrow('testnet');
    expect(calls().map(c => c.method)).toEqual(['status']);
  });

  it('reads decimals natively and from token metadata once', async () => {
    mockNode({});
    const network = new NearNetwork(RPC);

    expect(await network.getDecimals('0x0')).toBe(24);
    expect(await network.getDecimals('token.example.near')).toBe(6);
    expect(await network.getDecimals('token.example.near')).toBe(6);
    expect(calls()).toEqual([{ id: 1, jsonrpc: '2.0', method: 'query', params: { request_type: 'call_function', finality: 'final', account_id: 'token.example.near', method_name: 'ft_metadata', args_base64: 'e30=' } }]);
    await expect(network.getDecimals('Token.near')).rejects.toThrow('Invalid NEAR token');
  });
});

describe('NEAR payer signatures', () => {
  const network = new NearNetwork(RPC);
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

  const verify = (proof: string, from = PAYER) =>
    verifySettlementProof(network, 'NEAR', { method: SettlementMethod.PayerSignature, proof, mintContext: { logFromWasZero: false } }, params, from);

  it('derives the implicit account of an ed25519 key', () => {
    expect(network.addressFromPublicKey(PAYER_KEY)).toBe(PAYER);
    expect(() => network.addressFromPublicKey('0x1234')).toThrow('length');
    expect(network.matchesAddress(PAYER_KEY, PAYER)).toBe(true);
    expect(network.matchesAddress(PAYER_KEY, PAYER.toUpperCase())).toBe(false);
    expect(network.matchesAddress(PAYER_KEY, OTHER)).toBe(false);
    expect(network.matchesAddress('0x1234', PAYER)).toBe(false);
  });

  it('allows only the raw signature method on NEAR', () => {
    expect(allowedSettlementMethods('NEAR')).toEqual([SettlementMethod.PayerSignature]);
  });

  it('verifies a raw ed25519 signature over the preimage (method 1)', async () => {
    const signature = ethers.hexlify(await ed25519.signAsync(preimage, PAYER_SECRET));
    const forged = ethers.hexlify(await ed25519.signAsync(preimage, OTHER_SECRET));

    expect(await verify(encodePayerSignatureProof(PAYER_KEY, signature))).toEqual({ present: true, methodAllowed: true, valid: true, sigBound: true, sigValid: true });
    expect((await verify(encodePayerSignatureProof(PAYER_KEY, forged))).valid).toBe(false);
    expect((await verify(encodePayerSignatureProof(PAYER_KEY, signature), OTHER)).valid).toBe(false);
  });

  it('rejects a proof for a named account', async () => {
    const signature = ethers.hexlify(await ed25519.signAsync(preimage, PAYER_SECRET));

    expect(await verify(encodePayerSignatureProof(PAYER_KEY, signature), 'payer.example.near')).toMatchObject({ valid: false, sigBound: false, sigValid: true });
  });
});
