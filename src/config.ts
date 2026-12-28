export interface NetworkConfig {
  rpcUrl: string;
  rpcAuthToken?: string;
  grpcMetadata?: Record<string, string>;
  walletAddress?: string
  walletPrivateKey?: string;
  scanApiUrl?: string;
  ledgerApiUrl?: string;
  authUrl?: string;
  clientId?: string;
  clientSecret?: string;
  daUtilitiesApiUrl?: string;
  bronApiUrl?: string;
  bronApiKey?: string;
  reconcileInterval?: number;
  TBAWaitPeriodSeconds?: number;
}

export interface IntentsConfig {
  rpcUrl: string;
  rpcAuthToken?: string;
  orderEngineAddress: string;
  oracleAggregatorAddress?: string;
  oraclePrivateKey?: string;
  solverPrivateKey?: string;
  startBlockOffset: number;
  pollingInterval: number;
  maxRetries: number;
  retryDelay: number;
  proxyUrl?: string;
  nonProxyHosts?: string[];

  networks?: {
    [key: string]: NetworkConfig;
  };
}
