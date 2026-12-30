import { ethers } from 'ethers';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { hashWithoutMetadata } from './hash-without-metadata.mjs';

const CONTRACTS = ['Metadata', 'OracleAggregator', 'OrderEngine', 'SolverRegister'];
const CALLED_CONTRACTS = ['BroadcasterRegister', 'FeeCalculator', 'InsuranceManager', 'NetworkManager'];

const contractsRepo = process.argv[2] && path.resolve(process.argv[2]);

if (!contractsRepo) {
  console.error('Usage: pnpm run generate-abi <path to the smart contracts repository>');
  process.exit(1);
}

execFileSync(path.join(contractsRepo, 'node_modules/.bin/hardhat'), ['compile'], { cwd: contractsRepo, stdio: 'inherit' });

const artifacts = [...CONTRACTS, ...CALLED_CONTRACTS].map((name) => ({
  name,
  ...JSON.parse(fs.readFileSync(path.join(contractsRepo, `artifacts/contracts/${name}.sol/${name}.json`), 'utf8')),
}));

const { abi: tokenErrors } = JSON.parse(
  fs.readFileSync(path.join(contractsRepo, 'artifacts/@openzeppelin/contracts/interfaces/draft-IERC6093.sol/IERC20Errors.json'), 'utf8'),
);

const errors = new Map(
  [...artifacts.flatMap(({ abi }) => abi), ...tokenErrors]
    .filter((entry) => entry.type === 'error')
    .map((entry) => [ethers.ErrorFragment.from(entry).format(), entry]),
);

const abis = {
  ...Object.fromEntries(artifacts.filter(({ name }) => CONTRACTS.includes(name)).map(({ name, abi }) => [name, abi])),
  Errors: [...errors.values()],
};

const lock = {
  code: Object.fromEntries(
    artifacts.map(({ name, deployedBytecode }) => [
      name,
      CONTRACTS.includes(name) ? { full: ethers.keccak256(deployedBytecode) } : { withoutMetadata: hashWithoutMetadata(deployedBytecode) },
    ]),
  ),
  abi: {},
};

for (const [name, abi] of Object.entries(abis)) {
  const content = `${JSON.stringify(abi, null, 2)}\n`;

  fs.writeFileSync(new URL(`../abi/${name}.json`, import.meta.url), content);
  lock.abi[name] = ethers.id(content);

  console.log(`${name}: ${abi.length} entries`);
}

fs.writeFileSync(new URL('./abi-lock.json', import.meta.url), `${JSON.stringify(lock, null, 2)}\n`);
