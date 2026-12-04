import bs58 from 'bs58';
import { ethers } from 'ethers';

import { Network, TransactionData } from './index.js';
import { AttestationCapable, SignatureScheme, verifyEd25519 } from '../attestation.js';
import { log, memoize, settlement, unpaid } from '../utils.js';
import { proxyFetch } from '../proxy.js';

const NEAR_MAINNET_CHAIN_ID = 'mainnet';
const NATIVE_DECIMALS = 24;
const RPC_TIMEOUT_MS = 10_000;
const METHOD_NOT_FOUND = -32601;

const ACCOUNT_ID = /^(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/;
const IMPLICIT_ACCOUNT_ID = /^[0-9a-f]{64}$/;
const DECIMAL = /^\d+$/;

type ExecutionStatus = string | { SuccessValue?: string; SuccessReceiptId?: string; Failure?: unknown };

interface FunctionCall {
  method_name: string;
  args: string;
  deposit: string;
}

interface NearTransaction {
  hash: string;
  signer_id: string;
  receiver_id: string;
  actions: any[];
}

interface ReceiptOutcome {
  id: string;
  block_hash: string;
  outcome: { executor_id: string; status: ExecutionStatus; logs: string[] };
}

interface Receipt {
  receipt_id: string;
  predecessor_id: string;
  receiver_id: string;
  receipt: { Action?: { actions: any[] } };
}

interface TxStatus {
  final_execution_status: string;
  status?: ExecutionStatus;
  transaction?: NearTransaction;
  transaction_outcome?: { outcome: { status: ExecutionStatus; receipt_ids: string[] } };
  receipts_outcome?: ReceiptOutcome[];
  receipts?: Receipt[];
}

interface Payment {
  amount: bigint;
  storageDeposit?: bigint;
}

class NearRpcError extends Error {
  constructor(method: string, readonly code: number | undefined, readonly causeName: string | undefined, detail: string) {
    super(`NEAR RPC ${method} failed: ${detail}`);
  }
}

const isAccountId = (id: string): boolean => id.length >= 2 && id.length <= 64 && ACCOUNT_ID.test(id);

const succeeded = (status: ExecutionStatus): boolean => typeof status === 'object' && status.SuccessValue !== undefined;

const decoded = (base64: string): string => Buffer.from(base64, 'base64').toString('utf8');

const described = (actions: any[]): string =>
  actions.map(action => typeof action === 'string' ? action : `${Object.keys(action ?? {})} ${action?.FunctionCall?.method_name ?? ''}`.trim()).join();

function complete(tx: TxStatus, receipts: Map<string, Receipt>): tx is Required<TxStatus> {
  return !!tx.transaction && !!tx.status && !!tx.transaction_outcome && !!tx.receipts &&
    !!tx.receipts_outcome?.every(({ id, outcome }) => receipts.has(id) && typeof outcome.status === 'object' && Array.isArray(outcome.logs));
}

function functionCall(action: any, method: string): FunctionCall | undefined {
  const call = action?.FunctionCall;
  return call?.method_name === method && typeof call.args === 'string' && typeof call.deposit === 'string' ? call : undefined;
}

function decodedArgs(call: FunctionCall, keys: string[]): Record<string, unknown> | undefined {
  try {
    const args = JSON.parse(decoded(call.args));
    return args && typeof args === 'object' && !Array.isArray(args) && Object.keys(args).every(key => keys.includes(key)) ? args : undefined;
  } catch {
    return undefined;
  }
}

function payment(transaction: NearTransaction, tokenAddress: string, recipient: string): Payment | string {
  const { actions, receiver_id: receiver } = transaction;

  if (tokenAddress === '0x0') {
    const deposit = actions[0]?.Transfer?.deposit;

    if (receiver !== recipient || actions.length !== 1 || typeof deposit !== 'string' || !DECIMAL.test(deposit)) {
      return `native transfer to ${receiver} with actions [${described(actions)}]`;
    }

    return { amount: BigInt(deposit) };
  }

  const transfer = functionCall(actions[actions.length - 1], 'ft_transfer');
  const registration = actions.length === 2 ? functionCall(actions[0], 'storage_deposit') : undefined;

  if (receiver !== tokenAddress || !transfer || actions.length > 2 || (actions.length === 2 && !registration)) {
    return `call to ${receiver} with actions [${described(actions)}]`;
  }

  const args = decodedArgs(transfer, ['receiver_id', 'amount', 'memo']);
  const memo = args?.memo;

  if (transfer.deposit !== '1' || !args || args.receiver_id !== recipient || typeof args.amount !== 'string' || !DECIMAL.test(args.amount) ||
    !(memo === undefined || memo === null || typeof memo === 'string')) {
    return `ft_transfer with deposit ${transfer.deposit} and args ${decoded(transfer.args)}`;
  }

  if (!registration) {
    return { amount: BigInt(args.amount) };
  }

  const registrationArgs = decodedArgs(registration, ['account_id', 'registration_only']);
  const registrationOnly = registrationArgs?.registration_only;

  if (!registrationArgs || registrationArgs.account_id !== recipient || !(registrationOnly === undefined || typeof registrationOnly === 'boolean') || !DECIMAL.test(registration.deposit)) {
    return `storage_deposit with args ${decoded(registration.args)}`;
  }

  return { amount: BigInt(args.amount), storageDeposit: BigInt(registration.deposit) };
}

function foreignReceipt(tx: Required<TxStatus>, receipts: Map<string, Receipt>, actionReceiptId: string, storageDeposit: bigint | undefined): string | undefined {
  const { signer_id: signer, receiver_id: contract } = tx.transaction;

  let storageRefunded = false;

  for (const { id, outcome } of tx.receipts_outcome) {
    const receipt = receipts.get(id);
    const actions = receipt?.receipt.Action?.actions ?? [];

    if (id === actionReceiptId) {
      if (receipt?.predecessor_id !== signer || receipt.receiver_id !== contract || outcome.executor_id !== contract || !succeeded(outcome.status)) {
        return `action receipt ${id} from ${receipt?.predecessor_id} to ${receipt?.receiver_id} executed by ${outcome.executor_id}`;
      }

      continue;
    }

    const refund = receipt?.receiver_id === signer && outcome.executor_id === signer && succeeded(outcome.status) &&
      actions.length > 0 && actions.every(action => action?.Transfer);

    if (refund && receipt?.predecessor_id === 'system') {
      continue;
    }

    const deposit = actions[0]?.Transfer?.deposit;

    if (refund && storageDeposit !== undefined && !storageRefunded && receipt?.predecessor_id === contract && actions.length === 1 &&
      !(typeof deposit === 'string' && DECIMAL.test(deposit) && BigInt(deposit) > storageDeposit)) {
      storageRefunded = true;
      continue;
    }

    return `receipt ${id} from ${receipt?.predecessor_id} to ${receipt?.receiver_id}`;
  }

  return undefined;
}

function eventMismatch(logs: string[], sender: string, recipient: string, amount: bigint): string | undefined {
  const events: any[] = [];

  for (const line of logs) {
    const json = /^EVENT_JSON:(.*)$/s.exec(line)?.[1];

    if (json === undefined) {
      continue;
    }

    let event: any;

    try {
      event = JSON.parse(json);
    } catch {
      event = undefined;
    }

    if (!event || typeof event !== 'object') {
      return `malformed event ${line}`;
    }

    if (event.standard === 'nep141') {
      events.push(event);
    }
  }

  if (events.length === 0) {
    return 'no nep141 ft_transfer event';
  }

  const [event] = events;
  const entry = Array.isArray(event.data) && event.data.length === 1 ? event.data[0] : undefined;

  const matches = events.length === 1 && event.event === 'ft_transfer' && entry?.old_owner_id === sender && entry.new_owner_id === recipient &&
    typeof entry.amount === 'string' && DECIMAL.test(entry.amount) && BigInt(entry.amount) === amount;

  return matches ? undefined : `nep141 events ${JSON.stringify(events)}`;
}

export class NearNetwork implements Network, AttestationCapable {
  private readonly rpcUrl: string;
  readonly retryDelay: number = 5000;
  readonly signatureScheme = SignatureScheme.Ed25519;

  constructor(rpcUrl: string) {
    this.rpcUrl = rpcUrl;
  }

  async ping(): Promise<void> {
    const { chain_id: chainId } = await this.rpcCall('status', []);

    if (chainId !== NEAR_MAINNET_CHAIN_ID) {
      throw new Error(`NEAR node serves chain ${chainId}, expected ${NEAR_MAINNET_CHAIN_ID}`);
    }
  }

  addressFromPublicKey(publicKey: string): string {
    const bytes = ethers.getBytes(publicKey);

    if (bytes.length !== 32) {
      throw new Error(`Invalid NEAR ed25519 public key length: ${bytes.length} (expected 32)`);
    }

    return ethers.hexlify(bytes).slice(2);
  }

  matchesAddress(publicKey: string, address: string): boolean {
    try {
      return IMPLICIT_ACCOUNT_ID.test(address) && this.addressFromPublicKey(publicKey) === address;
    } catch {
      return false;
    }
  }

  verifyAttestation(publicKey: string, signature: string, preimage: Uint8Array): Promise<boolean> {
    return verifyEd25519(publicKey, signature, preimage);
  }

  async getDecimals(tokenAddress: string): Promise<number> {
    if (tokenAddress === '0x0') {
      return NATIVE_DECIMALS;
    }

    if (!isAccountId(tokenAddress)) {
      throw new Error(`Invalid NEAR token contract: ${tokenAddress}`);
    }

    return memoize(`decimals-near-${tokenAddress}`, 86400 * 1000, async () => {
      const { result } = await this.rpcCall('query', {
        request_type: 'call_function',
        finality: 'final',
        account_id: tokenAddress,
        method_name: 'ft_metadata',
        args_base64: Buffer.from('{}').toString('base64')
      });

      const decimals = Array.isArray(result) ? JSON.parse(Buffer.from(result).toString('utf8'))?.decimals : undefined;

      if (!Number.isInteger(decimals)) {
        throw new Error(`Failed to get decimals of NEAR token ${tokenAddress}`);
      }

      return decimals;
    });
  }

  async getTxData(
    txHash: string,
    tokenAddress: string,
    recipientAddress: string,
    tokenId: bigint | undefined,
    senderAddress: string
  ): Promise<TransactionData | undefined> {
    if (tokenId !== undefined) {
      log.warn(`Don't support NFTs for NEAR network: ${txHash}`);
      return;
    }

    const hashBytes = bs58.decodeUnsafe(txHash);

    if (hashBytes?.length !== 32 || bs58.encode(hashBytes) !== txHash) {
      log.warn(`Transaction ${txHash} is not a canonical NEAR hash`);
      return unpaid(true, 0);
    }

    if (!IMPLICIT_ACCOUNT_ID.test(senderAddress)) {
      log.warn(`Transaction ${txHash} sender ${senderAddress} is not a NEAR implicit account`);
      return unpaid(true, 0);
    }

    if (!isAccountId(recipientAddress)) {
      log.warn(`Transaction ${txHash} recipient ${recipientAddress} is not a NEAR account id`);
      return unpaid(true, 0);
    }

    await memoize(`chain-near-${this.rpcUrl}`, 60_000, () => this.ping());

    const tx = await this.fetchTransaction({ tx_hash: txHash, sender_account_id: senderAddress, wait_until: 'NONE' });

    if (tx?.final_execution_status !== 'FINAL') {
      return;
    }

    const receipts = new Map(tx.receipts?.map(receipt => [receipt.receipt_id, receipt]));
    const actionReceiptId = tx.transaction_outcome?.outcome.receipt_ids[0];
    const actionOutcome = tx.receipts_outcome?.find(receipt => receipt.id === actionReceiptId);

    if (!actionReceiptId || !actionOutcome || !complete(tx, receipts)) {
      log.warn(`Node returned an incomplete NEAR transaction ${txHash}`);
      return;
    }

    if (tx.transaction.hash !== txHash) {
      log.warn(`Node returned transaction ${tx.transaction.hash} for ${txHash}`);
      return;
    }

    const block = await this.rpcCall('block', { block_id: actionOutcome.block_hash }).catch(e => {
      if (e instanceof NearRpcError && e.causeName === 'UNKNOWN_BLOCK') {
        return undefined;
      }

      throw e;
    });

    if (!block?.header?.timestamp_nanosec) {
      return;
    }

    const confirmed = true;
    const timestamp = Number(BigInt(block.header.timestamp_nanosec) / 1_000_000_000n);

    if (tx.transaction.signer_id !== senderAddress) {
      log.warn(`Transaction ${txHash} was signed by ${tx.transaction.signer_id}, not ${senderAddress}`);
      return unpaid(confirmed, timestamp);
    }

    const statuses = [tx.status, tx.transaction_outcome.outcome.status, ...tx.receipts_outcome.map(receipt => receipt.outcome.status)];

    if (statuses.some(status => typeof status === 'object' && status.Failure !== undefined)) {
      log.warn(`Transaction ${txHash} failed on blockchain`);
      return unpaid(confirmed, timestamp);
    }

    const paid = payment(tx.transaction, tokenAddress, recipientAddress);

    if (typeof paid === 'string') {
      log.warn(`Transaction ${txHash} is not a plain NEAR transfer: ${paid}`);
      return unpaid(confirmed, timestamp);
    }

    const foreign = foreignReceipt(tx, receipts, actionReceiptId, paid.storageDeposit) ??
      (tokenAddress === '0x0' ? undefined : eventMismatch(actionOutcome.outcome.logs, senderAddress, recipientAddress, paid.amount));

    if (foreign) {
      log.warn(`Transaction ${txHash} is not a plain NEAR transfer: ${foreign}`);
      return unpaid(confirmed, timestamp);
    }

    return settlement(senderAddress, recipientAddress, tokenAddress, paid.amount, confirmed, timestamp, { txId: tx.transaction.hash });
  }

  async transfer(): Promise<string> {
    throw new Error('NearNetwork does not support transfers');
  }

  private async fetchTransaction(params: object): Promise<TxStatus | undefined> {
    try {
      return await this.rpcCall('EXPERIMENTAL_tx_status', params).catch(e => {
        if (e instanceof NearRpcError && e.code === METHOD_NOT_FOUND) {
          return this.rpcCall('tx_status', params);
        }

        throw e;
      });
    } catch (e) {
      if (e instanceof NearRpcError && (e.causeName === 'UNKNOWN_TRANSACTION' || e.causeName === 'TIMEOUT_ERROR')) {
        return;
      }

      throw e;
    }
  }

  private async rpcCall(method: string, params: unknown): Promise<any> {
    const response = await proxyFetch(this.rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS)
    });

    const body = await response.json().catch(() => undefined) as { result?: any; error?: { code?: number; cause?: { name?: string } } } | undefined;

    if (body?.error) {
      throw new NearRpcError(method, body.error.code, body.error.cause?.name, JSON.stringify(body.error).substring(0, 512));
    }

    if (body?.result === undefined || body.result === null) {
      throw new NearRpcError(method, undefined, undefined, `HTTP ${response.status} without a result`);
    }

    return body.result;
  }
}
