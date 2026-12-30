import { ethers } from 'ethers';
import { HttpsProxyAgent } from 'https-proxy-agent';
import fs from 'node:fs';
import { hashWithoutMetadata } from './hash-without-metadata.mjs';

const OPTIMISM_CHAIN_ID = 10;
const EIP1967_IMPLEMENTATION_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

const PROXIES = {
  BroadcasterRegister: '0x2F47D7f1862A72fFedd017B507513Cadd6000fA0',
  FeeCalculator: '0x3e51e681304E732d9f6A71d65f68763Af3253e53',
  InsuranceManager: '0x853743C5a707213Cc699b09E1E69fb88DdCF3906',
  Metadata: '0x5ac03900944673fee41617171b90e50833014917',
  NetworkManager: '0x8F2f2e9A824d98451FE0ef5C40cc895d7cdd5323',
  OracleAggregator: '0x2FC8884B4ab0196ed06fE9A98D03f0090ba86b3b',
  OrderEngine: '0xfAF8a4D2845Ef7D58d8E52947966f0f7F1E546da',
  SolverRegister: '0xE6E316D10db4Ba6a9D989Ae458B86a954F063461',
};

const request = new ethers.FetchRequest(process.env.OPTIMISM_RPC_URL || 'https://mainnet.optimism.io');
request.timeout = 15_000;

if (process.env.HTTPS_PROXY) {
  request.getUrlFunc = ethers.FetchRequest.createGetUrlFunc({ agent: new HttpsProxyAgent(process.env.HTTPS_PROXY) });
}

const provider = new ethers.JsonRpcProvider(request, OPTIMISM_CHAIN_ID, { staticNetwork: true });

const chainId = Number(await provider.send('eth_chainId', []));

if (chainId !== OPTIMISM_CHAIN_ID) {
  console.error(`The RPC serves chain ${chainId}, expected ${OPTIMISM_CHAIN_ID}`);
  process.exit(1);
}

const lock = JSON.parse(fs.readFileSync(new URL('./abi-lock.json', import.meta.url), 'utf8'));
let failed = false;

function report(name, matches, problem) {
  failed ||= !matches;
  console.log(`${name}: ${matches ? 'ok' : problem}`);
}

for (const [name, hash] of Object.entries(lock.abi)) {
  const content = fs.readFileSync(new URL(`../abi/${name}.json`, import.meta.url), 'utf8');

  report(`abi/${name}.json`, ethers.id(content) === hash, 'changed by hand, run generate-abi');
}

for (const [name, { full, withoutMetadata }] of Object.entries(lock.code)) {
  const implementation = ethers.dataSlice(await provider.getStorage(PROXIES[name], EIP1967_IMPLEMENTATION_SLOT), 12);
  const code = await provider.getCode(implementation);

  const matches = full ? ethers.keccak256(code) === full : hashWithoutMetadata(code) === withoutMetadata;

  report(`${name} ${implementation}`, matches, 'the ABI was generated from different code');
}

process.exit(failed ? 1 : 0);
