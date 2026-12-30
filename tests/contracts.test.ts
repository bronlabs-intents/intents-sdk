import { ethers } from 'ethers';
import fs from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { initOracleAggregator, initOrderEngine, initSolverRegister, OrderStatus } from '../src/contracts.js';

const provider = new ethers.JsonRpcProvider('http://127.0.0.1:1', 10, { staticNetwork: true });
const address = '0x1111111111111111111111111111111111111111';

const orderEngine = initOrderEngine(address, provider).interface;
const oracleAggregator = initOracleAggregator(address, provider).interface;
const solverRegister = initSolverRegister(address, provider).interface;

const contractsFile = new URL('../src/contracts.ts', import.meta.url);
const source = ts.createSourceFile('contracts.ts', fs.readFileSync(contractsFile, 'utf8'), ts.ScriptTarget.Latest);

describe('contract ABI', () => {
  it.each([
    ['OrderEngineContract', orderEngine],
    ['OracleAggregatorContract', oracleAggregator],
    ['SolverRegisterContract', solverRegister],
  ])('has every function declared in %s', (interfaceName, abi) => {
    const declaration = source.statements.filter(ts.isInterfaceDeclaration).find((node) => node.name.text === interfaceName);
    const methods = declaration?.members.filter(ts.isMethodSignature) ?? [];

    expect(methods.length).toBeGreaterThan(0);

    for (const method of methods) {
      const name = method.name.getText(source);
      const required = method.parameters.filter((parameter) => !parameter.questionToken);

      expect(abi.getFunction(name)?.inputs.length, name).toBe(required.length);
    }
  });

  it('lets a backup solver take over an order', () => {
    expect(orderEngine.getFunction('completeDelayedSlashSolver')?.format()).toBe('completeDelayedSlashSolver(string,string,string)');
  });

  it.each([
    ['BC_ADDRESS_BOUND_TO_OTHER_BROADCASTER', orderEngine],
    ['BC_ADDRESS_BOUND_TO_OTHER_SOLVER', orderEngine],
    ['BR_INVALID_STATUS', orderEngine],
    ['SR_SS', orderEngine],
    ['BC_INVALID_ORDER_STATUS', oracleAggregator],
    ['SR_IP', solverRegister],
  ])('decodes the revert %s', (name, abi) => {
    expect(abi.parseError(ethers.id(`${name}()`).slice(0, 10))?.name).toBe(name);
  });

  it('decodes a revert of the insurance token', () => {
    expect(solverRegister.getError('ERC20InsufficientAllowance')?.selector).toBe('0xfb8f41b2');
  });

  it('returns the order status as a bigint', () => {
    const order = [OrderStatus.TO_BE_LIQUIDATED, address, address, ['', '', '', ''], ['', '', '', ''], [0, 0, 0, 0, 0, 0, address], 0, 0];
    const [decoded] = orderEngine.decodeFunctionResult('getOrder', orderEngine.encodeFunctionResult('getOrder', [order]));

    expect(decoded.status).toBe(BigInt(OrderStatus.TO_BE_LIQUIDATED));
  });

  it('names every order status', () => {
    expect(OrderStatus.CANCELLED).toBe(9);
    expect(OrderStatus.TO_BE_LIQUIDATED).toBe(10);
    expect(OrderStatus.DECIDE_BY_DAO).toBe(11);
  });
});
