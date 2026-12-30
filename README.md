# @bronlabs/intents-sdk

TypeScript SDK for building Intents DeFi applications with order indexing, processing, and smart contract interactions.

## Installation

```bash
pnpm install @bronlabs/intents-sdk
```

## Core Components

### OrderIndexer

Monitors blockchain events and indexes order status changes.

```typescript
import { OrderIndexer, IntentsConfig } from '@bronlabs/intents-sdk';

const config: IntentsConfig = {
  rpcUrl: 'https://your-rpc-url',
  orderEngineAddress: '0x...',
  startBlockOffset: 100,
  pollingInterval: 5000,
  maxRetries: 3,
  retryDelay: 1000,
  networks: {}
};

const indexer = new OrderIndexer(config);

indexer.addProcessor(async (event) => {
  console.log(`Order ${event.data.orderId} status: ${event.data.status}`);
});

await indexer.start();
```

### OrderProcessor (Abstract)

Base class for implementing custom order processing logic.

```typescript
import { OrderProcessor } from '@bronlabs/intents-sdk';

class CustomOrderProcessor extends OrderProcessor {
  async process(orderId: string, status: number): Promise<void> {
    // Implement your processing logic
    console.log(`Processing order ${orderId} with status ${status}`);
  }
}

const processor = new CustomOrderProcessor();
await processor.stop();
```

### Network Configuration

```typescript
import { NetworkConfig, IntentsConfig } from '@bronlabs/intents-sdk';

const config: IntentsConfig = {
  rpcUrl: 'https://mainnet.infura.io/v3/your-key',
  orderEngineAddress: '0x123...',
  startBlockOffset: 0,
  pollingInterval: 10000,
  maxRetries: 5,
  retryDelay: 2000,
  networks: {
    ethereum: {
      rpcUrl: 'https://mainnet.infura.io/v3/your-key',
      walletAddress: '0x456...',
      walletPrivateKey: 'your-private-key'
    },
    polygon: {
      rpcUrl: 'https://polygon-rpc.com',
      walletAddress: '0x789...'
    }
  }
};
```

## Configuration Schema

```typescript
interface IntentsConfig {
  rpcUrl: string;
  orderEngineAddress: string;
  oracleAggregatorAddress?: string;
  oraclePrivateKey?: string;
  solverPrivateKey?: string;
  startBlockOffset: number;
  pollingInterval: number;
  maxRetries: number;
  retryDelay: number;
  networks: {
    [key: string]: NetworkConfig;
  };
}

interface NetworkConfig {
  rpcUrl: string;
  walletAddress?: string;
  walletPrivateKey?: string;
}
```

### Settlement verification RPC requirements

`getTxData` credits only what the expected payer sent straight to the recipient in the order token inside the transaction, minus anything the recipient sent back; a payment routed through a third account is not credited. A native settlement is read from the transaction's internal transfers:

- EVM networks: the RPC must serve `debug_traceTransaction` with the `callTracer`, with state for recent blocks.
- TON: the indexer must serve `/v3/transactionsByMessage` and `/v3/runGetMethod`.
- TRON: the node must run with `vm.saveInternalTx = true`, or TRX paid through a contract is not credited.

`ping()` checks the EVM and TON requirements, so an oracle does not subscribe to a network whose RPC lacks them. The TRON setting cannot be detected from outside. A trace or a message chain the RPC cannot serve yet is retried, never read as unpaid.

## Contract ABI

`Metadata.json`, `OracleAggregator.json`, `OrderEngine.json`, `SolverRegister.json` and `Errors.json` in `abi/` are generated from the smart contracts. Do not edit them by hand:

```bash
pnpm run generate-abi <path to the smart contracts repository>
pnpm run check-deployed-abi
```

The contracts repository must compile: install its dependencies and fill in its `.env` first.

`Errors.json` holds the errors of all protocol contracts and the standard ERC-20 errors, so a revert raised in a nested call is decoded too. Custom errors of a particular token are not included.

`check-deployed-abi` fails if a generated file was changed by hand, or if the contracts deployed on Optimism differ from the code the ABI was generated from. It runs before every release. Set `OPTIMISM_RPC_URL` to use your own RPC, and `HTTPS_PROXY` to go through a proxy.

## Error Handling

The SDK includes built-in retry mechanisms and error handling:

- Events are retried up to `maxRetries` times
- Failed events are logged and can be monitored
- Graceful shutdown ensures all queued events are processed
