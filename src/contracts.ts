import { ethers } from 'ethers';

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export enum OrderStatus {
  NOT_EXIST,
  USER_INITIATED,
  AUCTION_IN_PROGRESS,
  WAIT_FOR_USER_TX,
  WAIT_FOR_ORACLE_CONFIRM_USER_TX,
  WAIT_FOR_SOLVER_TX,
  WAIT_FOR_ORACLE_CONFIRM_SOLVER_TX,
  COMPLETED,
  LIQUIDATED,
  CANCELLED,
  TO_BE_LIQUIDATED,
  DECIDE_BY_DAO
}

interface BaseParams {
  networkId: string;
  tokenAddress: string;
  solverAddress: string;
  userTxHash: string;
}

interface QuoteParams {
  networkId: string;
  tokenAddress: string;
  userAddress: string;
  solverTxHash: string;
}

interface PricingParams {
  baseAmount: bigint;
  quoteAmount: bigint;
  price_e18: bigint;
  maxPrice_e18: bigint;
  auctionDuration: bigint;
  orderValueInUSD_e18: bigint;
  liquidationReceiver: string;
}

export interface Order {
  status: bigint;
  user: string;
  solver: string;
  baseParams: BaseParams;
  quoteParams: QuoteParams;
  pricingParams: PricingParams;
  updatedAt: bigint;
  createdAt: bigint;
}

export interface SettlementFromAddresses {
  userSettlementFromAddress: string;
  solverSettlementFromAddress: string;
}

export interface SettlementProof {
  method: bigint;
  proof: string;
}

interface NetworkParams {
  gasLimit: number;
}

export interface OrderEngineContract {

  createOrder(params: {
    orderId: string;
    baseNetworkId: string;
    baseTokenAddress: string;
    quoteNetworkId: string;
    quoteTokenAddress: string;
    userAddress: string;
    baseAmount: bigint;
    quoteAmount: bigint;
    orderValueInUSD_e18: bigint;
    maxPrice_e18: bigint;
    auctionDuration: bigint;
    liquidationReceiver: string;
  }, userSettlementFromAddress: string, frontEndFee: bigint, networkParams?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  getOrder(orderId: string): Promise<Order>;

  getSettlementFromAddresses(orderId: string): Promise<SettlementFromAddresses>;

  getUserTxProof(orderId: string): Promise<SettlementProof>;

  getSolverTxProof(orderId: string): Promise<SettlementProof>;

  solverReact(orderId: string, solverAddressOnBaseChain: string, solverSettlementFromAddress: string, price: bigint, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  setUserTxOnBaseNetwork(orderId: string, txHash: string, method: ethers.BigNumberish, proof: ethers.BytesLike, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  setSolverTxOnQuoteNetwork(orderId: string, txHash: string, method: ethers.BigNumberish, proof: ethers.BytesLike, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  cancelOrder(orderId: string, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  setOracleConfirmUserTx(orderId: string, isConfirmed: boolean, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  setOracleConfirmSolverTx(orderId: string, isConfirmed: boolean, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  completeDelayedSlashSolver(orderId: string, solverAddressOnBaseChain: string, solverSettlementFromAddress: string, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  executeUserConfirmationTimeout(orderId: string, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  executeSolverTimeout(orderId: string, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;
}

export interface SolverRegisterContract {
  broadcasterCollectedFees(broadcaster: string, token: string): Promise<bigint>;

  collectBroadcasterFees(token: string, receiver: string, amount: bigint, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  requestWithdrawSolverInsuranceAmount(amount: bigint, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  claimWithdrawSolverInsuranceAmount(params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  cancelWithdrawalRequest(params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;
}

export interface OracleAggregatorContract {
  oracleConfirmUserTx(orderId: string, isConfirmed: boolean, roundId: bigint, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  oracleConfirmSolverTx(orderId: string, isConfirmed: boolean, roundId: bigint, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  getOracleSubscribedNetworks(oracle: string): Promise<string[]>;

  getOracleCooldownNetworks(oracle: string): Promise<string[]>;

  getOracleYesVotes(orderId: string, oracle: string): Promise<bigint>;

  getParticipatingOraclesYesVotes(orderId: string): Promise<string[]>;

  getOracleConsensusRoundId(orderId: string): Promise<bigint>;

  getOracleConsensusYesVotesCount(orderId: string): Promise<bigint>;

  getActualRoundQuorumVoters(orderId: string, isUserTx: boolean): Promise<[string[], string[]]>;

  getQuorumVoters(orderId: string, roundId: bigint, isUserTx: boolean): Promise<[string[], string[]]>;

  getEffectiveOraclesCount(networkId: string): Promise<bigint>;

  subscribeToNetwork(networkId: string, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  unsubscribeFromNetwork(networkId: string, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  registerOracle(params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  reconcileOracleConsensus(orderId: string, isUserTx: boolean, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  claimOracleCollectedFees(feeToken: string, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  cleanupExpiredNetworkCooldown(oracle: string, networkId: string, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  setTreasury(bronTreasury: string, params?: NetworkParams): Promise<ethers.ContractTransactionResponse>;

  oraclesCount(): Promise<bigint>;

  networkOraclesCount(networkId: string): Promise<bigint>;

  networkActiveCooldownCount(networkId: string): Promise<bigint>;

  oracleCollectedFees(oracle: string, feeToken: string): Promise<bigint>;

  oracleNetworkCooldownEndTime(networkId: string, oracle: string): Promise<bigint>;

  oracleNetworkSubscription(networkId: string, oracle: string): Promise<boolean>;

  oracleWrongDecisionCooldownEndTime(oracle: string): Promise<bigint>;

  wrongOracleDecisionCooldown(): Promise<bigint>;

  isOracleVotedInActualRound(orderId: string, oracle: string, isUserTx: boolean): Promise<boolean>;

  isOracleVotedInRoundId(orderId: string, oracle: string, isUserTx: boolean, roundId: bigint): Promise<boolean>;
}

function loadAbi(name: string): ethers.InterfaceAbi {
  const read = (file: string) => JSON.parse(fs.readFileSync(path.join(__dirname, `../abi/${file}.json`), 'utf8'));

  return [...read(name), ...read('Errors')];
}

export function initOrderEngine(orderEngineAddress: string, provider: ethers.JsonRpcProvider | ethers.Signer): OrderEngineContract & ethers.Contract {
  return new ethers.Contract(
    orderEngineAddress,
    loadAbi('OrderEngine'),
    provider
  ) as OrderEngineContract & ethers.Contract;
}

export function initOracleAggregator(oracleAggregatorAddress: string, provider: ethers.JsonRpcProvider | ethers.Signer): OracleAggregatorContract & ethers.Contract {
  return new ethers.Contract(
    oracleAggregatorAddress,
    loadAbi('OracleAggregator'),
    provider
  ) as OracleAggregatorContract & ethers.Contract;
}

export function initSolverRegister(solverRegisterAddress: string, provider: ethers.JsonRpcProvider | ethers.Signer): SolverRegisterContract & ethers.Contract {
  return new ethers.Contract(
    solverRegisterAddress,
    loadAbi('SolverRegister'),
    provider
  ) as SolverRegisterContract & ethers.Contract;
}

export function initMetadata(metadataAddress: string, provider: ethers.JsonRpcProvider | ethers.Signer): ethers.Contract {
  return new ethers.Contract(
    metadataAddress,
    loadAbi('Metadata'),
    provider
  ) as ethers.Contract;
}

export function printOrder(baseParams: BaseParams, quoteParams: QuoteParams, pricingParams: PricingParams): string {
  return JSON.stringify({
    baseParams: {
      networkId: baseParams.networkId,
      tokenAddress: baseParams.tokenAddress,
      solverAddress: baseParams.solverAddress,
      userTxHash: baseParams.userTxHash
    },
    quoteParams: {
      networkId: quoteParams.networkId,
      tokenAddress: quoteParams.tokenAddress,
      userAddress: quoteParams.userAddress,
      solverTxHash: quoteParams.solverTxHash
    },
    pricingParams: {
      baseAmount: pricingParams.baseAmount.toString(),
      quoteAmount: pricingParams.quoteAmount.toString(),
      price_e18: pricingParams.price_e18.toString(),
      maxPrice_e18: pricingParams.maxPrice_e18.toString(),
      orderValueInUSD_e18: pricingParams.orderValueInUSD_e18.toString()
    }
  }, null, 2);
}
