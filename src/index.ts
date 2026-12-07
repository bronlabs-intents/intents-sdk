export * from './orderIndexer.js';
export * from './oracleAggregatorIndexer.js';
export * from './orderProcessor.js';
export * from './config.js';
export * from './eventQueue.js';
export * from './contracts.js';
export * from './utils.js';
export { configureProxy, getProxyAgentForUrl, proxyFetch } from './proxy.js';
export { initNetworks } from './networks/index.js';
export type { BlockHeader, Network, TransactionData } from './networks/index.js';
export * from './attestation.js';
export * from './token.js';
export { configureMetrics, SDK_METRICS } from './metrics.js';
export type { MetricDeclaration, MetricLabels, MetricsSink } from './metrics.js';

// Monkey-patch BigInt.prototype.toJSON
(BigInt.prototype as any).toJSON = function () {
  return this.toString();
};
