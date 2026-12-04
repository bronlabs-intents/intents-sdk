import * as bitcoin from 'bitcoinjs-lib';
import bs58 from 'bs58';
import { ethers } from 'ethers';
import { randomUUID } from 'node:crypto';

import { Network, TransactionData } from './index.js';
import { AttestationCapable, SignatureScheme, verifySecp256k1 } from '../attestation.js';
import { log, memoize, settlement, unpaid } from '../utils.js';
import { proxyFetch } from '../proxy.js';

const P2PKH_PREFIX = Buffer.from('1cb8', 'hex');

const TX_ID = /^[0-9a-f]{64}$/;

const MANDATORY_FIELDS = ['vin', 'vout', 'vjoinsplit', 'vShieldedSpend', 'vShieldedOutput', 'valueBalanceZat', 'orchard'] as const;

const POOLS = ['orchard', 'ironwood'] as const;

const RECIPIENT_TYPES = new Set<unknown>(['pubkeyhash', 'scripthash']);

interface ZecInput {
  txid?: unknown;
  vout?: unknown;
  coinbase?: unknown;
}

interface ZecOutput {
  valueZat?: unknown;
  scriptPubKey?: {
    type?: unknown;
    addresses?: unknown;
  };
}

interface ZecBundle {
  actions?: unknown;
  valueBalance?: unknown;
  valueBalanceZat?: unknown;
}

interface ZecTransaction {
  txid?: string;
  in_active_chain?: unknown;
  confirmations?: unknown;
  blocktime?: unknown;
  vin?: unknown;
  vout?: unknown;
  vjoinsplit?: unknown;
  vShieldedSpend?: unknown;
  vShieldedOutput?: unknown;
  valueBalance?: unknown;
  valueBalanceZat?: unknown;
  orchard?: unknown;
  ironwood?: unknown;
}

const isEmptyList = (value: unknown): boolean => Array.isArray(value) && value.length === 0;

const isZeroBalance = (zat: unknown, float: unknown): boolean => zat === 0 && (float === undefined || float === 0);

const isBundle = (value: unknown): value is ZecBundle => typeof value === 'object' && value !== null && !Array.isArray(value);

function missingField(tx: ZecTransaction): string | undefined {
  const field = MANDATORY_FIELDS.find(name => tx[name] === undefined);

  if (field) {
    return field;
  }

  for (const pool of POOLS) {
    const bundle = tx[pool];

    if (isBundle(bundle)) {
      const inner = (['actions', 'valueBalanceZat'] as const).find(name => bundle[name] === undefined);

      if (inner) {
        return `${pool}.${inner}`;
      }
    }
  }

  return undefined;
}

function shieldedPart(tx: ZecTransaction): string | undefined {
  if (!isEmptyList(tx.vjoinsplit)) {
    return 'sprout joinsplits';
  }

  if (!isEmptyList(tx.vShieldedSpend) || !isEmptyList(tx.vShieldedOutput) || !isZeroBalance(tx.valueBalanceZat, tx.valueBalance)) {
    return 'sapling';
  }

  for (const pool of POOLS) {
    const bundle = tx[pool];

    if (pool === 'ironwood' && bundle === undefined) {
      continue;
    }

    if (!isBundle(bundle) || !isEmptyList(bundle.actions) || !isZeroBalance(bundle.valueBalanceZat, bundle.valueBalance)) {
      return pool;
    }
  }

  return undefined;
}

function singleAddress(output: ZecOutput | undefined): string | undefined {
  const addresses = output?.scriptPubKey?.addresses;
  return Array.isArray(addresses) && addresses.length === 1 && typeof addresses[0] === 'string' ? addresses[0] : undefined;
}

function zat(output: ZecOutput | undefined): bigint | undefined {
  const value = output?.valueZat;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : undefined;
}

export class ZecNetwork implements Network, AttestationCapable {
  private readonly rpcUrl: string;
  private readonly confirmations: number;
  private readonly nativeAssetDecimals: number = 8;
  readonly retryDelay: number = 30000;
  readonly signatureScheme = SignatureScheme.Secp256k1;

  constructor(rpcUrl: string, confirmations: number) {
    this.rpcUrl = rpcUrl;
    this.confirmations = confirmations;
  }

  async ping(): Promise<void> {
    const { chain } = await this.rpcCall('getblockchaininfo');

    if (chain !== 'main') {
      throw new Error(`Zcash node serves chain ${chain}, expected main`);
    }
  }

  addressFromPublicKey(publicKey: string): string {
    const pubkey = Buffer.from(ethers.getBytes(ethers.SigningKey.computePublicKey(publicKey, true)));
    const payload = Buffer.concat([P2PKH_PREFIX, bitcoin.crypto.hash160(pubkey)]);

    return bs58.encode(Buffer.concat([payload, bitcoin.crypto.hash256(payload).subarray(0, 4)]));
  }

  matchesAddress(publicKey: string, address: string): boolean {
    try {
      return address === this.addressFromPublicKey(publicKey);
    } catch {
      return false;
    }
  }

  verifyAttestation(publicKey: string, signature: string, preimage: Uint8Array): boolean {
    return verifySecp256k1(publicKey, signature, preimage);
  }

  async getDecimals(tokenAddress: string): Promise<number> {
    if (tokenAddress !== '0x0') {
      throw new Error("Don't support tokens for ZEC network");
    }

    return this.nativeAssetDecimals;
  }

  async getTxData(txHash: string, tokenAddress: string, recipientAddress: string, _tokenId: bigint | undefined, senderAddress: string): Promise<TransactionData | undefined> {
    const txid = txHash.toLowerCase();

    if (tokenAddress !== '0x0') {
      log.warn(`Transaction ${txid} settles token ${tokenAddress}, ZEC network supports only native ZEC`);
      return unpaid(true, 0);
    }

    if (!TX_ID.test(txid)) {
      log.warn(`Transaction ${txid} is not a canonical Zcash txid`);
      return unpaid(true, 0);
    }

    if (senderAddress === recipientAddress) {
      log.warn(`Transaction ${txid} settles from ${senderAddress} to itself`);
      return unpaid(true, 0);
    }

    await memoize(`chain-zec-${this.rpcUrl}`, 60_000, () => this.ping());

    try {
      const tx = await this.rpcCall('getrawtransaction', [txid, 1]) as ZecTransaction | null;

      if (!tx) {
        return;
      }

      if (tx.txid !== txid) {
        log.warn(`Node returned transaction ${tx.txid} for ${txid}`);
        return;
      }

      const missing = missingField(tx);

      if (missing) {
        log.warn(`Node returned transaction ${txid} without ${missing}`);
        return;
      }

      const confirmed = tx.in_active_chain !== false && typeof tx.confirmations === 'number' && tx.confirmations >= this.confirmations;

      if (confirmed && typeof tx.blocktime !== 'number') {
        log.warn(`Node returned confirmed transaction ${txid} without blocktime`);
        return;
      }

      const timestamp = typeof tx.blocktime === 'number' ? tx.blocktime : 0;

      if (!Array.isArray(tx.vin) || tx.vin.length === 0 || !Array.isArray(tx.vout)) {
        log.warn(`Transaction ${txid} has no transparent inputs`);
        return unpaid(confirmed, timestamp);
      }

      const vin = tx.vin as ZecInput[];
      const vout = tx.vout as ZecOutput[];

      if (vin.some(input => input?.coinbase !== undefined || typeof input?.txid !== 'string' || !Number.isInteger(input.vout))) {
        log.warn(`Transaction ${txid} has a coinbase or malformed input`);
        return unpaid(confirmed, timestamp);
      }

      const shielded = shieldedPart(tx);

      if (shielded) {
        log.warn(`Transaction ${txid} is not fully transparent: ${shielded}`);
        return unpaid(confirmed, timestamp);
      }

      const prevTxs = new Map<string, ZecTransaction | null>();

      await Promise.all([...new Set(vin.map(input => input.txid as string))].map(async prevTxid => {
        prevTxs.set(prevTxid, await this.rpcCall('getrawtransaction', [prevTxid, 1]));
      }));

      const prevouts: ZecOutput[] = [];

      for (const input of vin) {
        const prevTx = prevTxs.get(input.txid as string);

        if (!prevTx || prevTx.txid !== input.txid) {
          log.warn(`Node returned transaction ${prevTx?.txid} for ${input.txid} spent by ${txid}`);
          return;
        }

        const prevout = Array.isArray(prevTx.vout) ? prevTx.vout[input.vout as number] as ZecOutput | undefined : undefined;

        if (!prevout) {
          log.warn(`Node returned no output ${input.txid}:${input.vout} spent by ${txid}`);
          return;
        }

        prevouts.push(prevout);
      }

      if (!prevouts.every(prevout => prevout.scriptPubKey?.type === 'pubkeyhash' && singleAddress(prevout) === senderAddress)) {
        log.warn(`Transaction ${txid} spends inputs not owned by ${senderAddress}`);
        return unpaid(confirmed, timestamp);
      }

      const spent = prevouts.map(zat);
      const created = vout.map(zat);

      if (!spent.every(value => value !== undefined) || !created.every(value => value !== undefined)) {
        log.warn(`Node returned transaction ${txid} or its inputs without valueZat`);
        return;
      }

      const total = (values: bigint[]): bigint => values.reduce((sum, value) => sum + value, 0n);

      if (total(created) > total(spent)) {
        log.warn(`Transaction ${txid} creates more transparent value than it spends`);
        return unpaid(confirmed, timestamp);
      }

      const paid = total(created.filter((_, i) => RECIPIENT_TYPES.has(vout[i].scriptPubKey?.type) && singleAddress(vout[i]) === recipientAddress));

      return settlement(senderAddress, recipientAddress, tokenAddress, paid, confirmed, timestamp, { txId: tx.txid });
    } catch (error) {
      log.warn(`Failed to get transaction data for ${txid}: ${error instanceof Error ? error.message : error}`);
      return;
    }
  }

  async transfer(): Promise<string> {
    throw new Error('ZecNetwork does not support transfers');
  }

  private async rpcCall(method: string, params: any[] = []): Promise<any> {
    const response = await proxyFetch(this.rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '1.0',
        id: randomUUID(),
        method,
        params
      })
    });

    const { result, error } = await response.json();
    if (error) throw new Error(`RPC Error: ${error.message}`);
    return result;
  }
}
