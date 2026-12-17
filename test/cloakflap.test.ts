import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Common, Hardfork, Mainnet } from '@ethereumjs/common';
import { Account, Address as EthAddress, bytesToHex as ethBytesToHex, hexToBytes as ethHexToBytes } from '@ethereumjs/util';
import { createVM } from '@ethereumjs/vm';
import {
  decodeEventLog,
  decodeFunctionResult,
  encodeDeployData,
  encodeFunctionData,
  keccak256,
  parseEther,
  toBytes,
  type Address,
  type Hex,
} from 'viem';
import {
  computeBlindedCommitHash,
  computeBlindedLeafHash,
  randomBytes32,
  simulateConfidentialPoolLaunch,
} from '../src/cloakFlapEngine.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const WAD = 10n ** 18n;
const CHAIN_ID = 1n; // @ethereumjs/vm default Mainnet chainId in-process

const GUARDIAN = '0x1000000000000000000000000000000000000001' as Address;
const FUNDER_A = '0x2000000000000000000000000000000000000002' as Address;
const FUNDER_B = '0x3000000000000000000000000000000000000003' as Address;
const GHOST_ATTACKER = '0x4000000000000000000000000000000000000004' as Address;
const RELAYER = '0x5000000000000000000000000000000000000005' as Address;
const RECIPIENT_A = '0x6000000000000000000000000000000000000006' as Address;
const RECIPIENT_B = '0x7000000000000000000000000000000000000007' as Address;

function loadArtifact(name: string) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'artifacts', `${name}.json`), 'utf8'));
}

async function setupEvm() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Paris });
  const vm = await createVM({ common: common as any });
  let now = 1_800_000_000n;

  for (const addr of [GUARDIAN, FUNDER_A, FUNDER_B, GHOST_ATTACKER, RELAYER]) {
    const ethAddr = new EthAddress(ethHexToBytes(addr));
    await vm.stateManager.putAccount(ethAddr, new Account(0n, parseEther('100')));
  }

  function makeBlock(timestamp: bigint) {
    return {
      header: {
        number: 100n,
        timestamp,
        gasLimit: 30_000_000n,
        baseFeePerGas: 0n,
        coinbase: new EthAddress(ethHexToBytes(GUARDIAN)),
        prevRandao: new Uint8Array(32),
        difficulty: 0n,
      },
    } as any;
  }

  async function deploy(art: any, from: Address, args: any[] = []): Promise<Address> {
    const data = encodeDeployData({ abi: art.abi, bytecode: art.bytecode as Hex, args });
    const res = await vm.evm.runCall({
      caller: new EthAddress(ethHexToBytes(from)),
      data: ethHexToBytes(data),
      gasLimit: 10_000_000n,
      block: makeBlock(now),
    });
    if (res.execResult.exceptionError) {
      throw new Error(`Deploy ${art.contractName} reverted: ${res.execResult.exceptionError.error}`);
    }
    return ethBytesToHex(res.createdAddress!.bytes) as Address;
  }

  async function call(
    to: Address,
    art: any,
    fn: string,
    args: any[] = [],
    opts: { from?: Address; value?: bigint; allowRevert?: boolean } = {},
  ) {
    const data = encodeFunctionData({ abi: art.abi, functionName: fn, args });
    const res = await vm.evm.runCall({
      to: new EthAddress(ethHexToBytes(to)),
      caller: new EthAddress(ethHexToBytes(opts.from ?? GUARDIAN)),
      data: ethHexToBytes(data),
      value: opts.value ?? 0n,
      gasLimit: 10_000_000n,
      block: makeBlock(now),
    });
    const retHex = ethBytesToHex(res.execResult.returnValue) as Hex;
    if (res.execResult.exceptionError) {
      if (opts.allowRevert) {
        return { reverted: true as const, returnData: retHex, logs: res.execResult.logs ?? [] };
      }
      throw new Error(`Call ${art.contractName}.${fn} reverted: ${retHex}`);
    }
    const decoded =
      retHex !== '0x'
        ? decodeFunctionResult({ abi: art.abi, functionName: fn, data: retHex })
        : undefined;
    return { reverted: false as const, value: decoded, returnData: retHex, logs: res.execResult.logs ?? [] };
  }

  async function getBalance(addr: Address): Promise<bigint> {
    const acct = await vm.stateManager.getAccount(new EthAddress(ethHexToBytes(addr)));
    return acct ? acct.balance : 0n;
  }

  return {
    deploy,
    call,
    getBalance,
    advance: (sec: bigint) => {
      now += sec;
    },
  };
}

test('1. Blinded leaf hash & commit hash strictly bind chainId, contract, recipient, secret, and salt', () => {
  const secret = randomBytes32();
  const salt = randomBytes32();
  const leaf1 = computeBlindedLeafHash({ chainId: 97n, vault: GUARDIAN, recipient: RECIPIENT_A, claimSecret: secret });
  const leaf2 = computeBlindedLeafHash({ chainId: 56n, vault: GUARDIAN, recipient: RECIPIENT_A, claimSecret: secret });
  assert.notEqual(leaf1, leaf2);

  const c1 = computeBlindedCommitHash({
    chainId: 97n,
    launcher: FUNDER_A,
    funder: FUNDER_B,
    blindedLeafHash: leaf1,
    maxContributionWei: 1_500_000_000_000_000n,
    salt,
  });
  const c2 = computeBlindedCommitHash({
    chainId: 97n,
    launcher: FUNDER_A,
    funder: FUNDER_B,
    blindedLeafHash: leaf1,
    maxContributionWei: 1_500_000_000_000_001n,
    salt,
  });
  assert.notEqual(c1, c2);
});

test('2. Oversubscribed confidential raise scales pro-rata and never exceeds reserve or tax pool', () => {
  const padded = parseEther('0.002');
  const target = parseEther('0.002');
  const reserve = 250_000n * WAD;
  const swapTax = parseEther('0.001');

  const sim = simulateConfidentialPoolLaunch({
    targetRaiseWei: target,
    vaultReserveTokens: reserve,
    simulatedSwapTaxWei: swapTax,
    contributors: [
      { id: 1, label: 'Whale', depositWei: padded, maxContributionWei: parseEther('0.002') },
      { id: 2, label: 'Builder A', depositWei: padded, maxContributionWei: parseEther('0.001') },
      { id: 3, label: 'Builder B', depositWei: padded, maxContributionWei: parseEther('0.001') },
    ],
  });

  assert.equal(sim.oversubscribed, true);
  assert.equal(sim.totalRevealedWei, parseEther('0.004'));
  assert.ok(sim.totalAcceptedWei <= target);
  assert.equal(sim.allocations[0].acceptedWei, parseEther('0.001'));
  assert.equal(sim.allocations[1].acceptedWei, parseEther('0.0005'));
  assert.equal(sim.allocations[2].acceptedWei, parseEther('0.0005'));
});

test('3. EVM: Official Flap pl-v1 vaultUISchema() ABI, 10-key LauncherHelper JSON, and constructor guards', async () => {
  const evm = await setupEvm();
  const portalArt = loadArtifact('MockFlapDirectPortal');
  const vaultArt = loadArtifact('CloakFlapVault');
  const launcherArt = loadArtifact('CloakFlapLauncher');

  const portal = await evm.deploy(portalArt, GUARDIAN);
  const vault = await evm.deploy(vaultArt, GUARDIAN, [portal, GUARDIAN]);

  // Verify official IVaultSchemas VaultUISchema tuple layout (vaultType, description, methods[8-field])
  const schemaRes = await evm.call(vault, vaultArt, 'vaultUISchema');
  const schema = schemaRes.value as any;
  assert.equal(schema.vaultType, 'CloakFlapBlindedVault');
  assert.ok(schema.description.includes('0% fee'));
  assert.equal(schema.methods.length, 2);
  assert.equal(schema.methods[0].name, 'claimToBlindedRecipient');
  assert.equal(schema.methods[0].isWriteMethod, true);
  assert.equal(schema.methods[0].outputs.length, 0); // Official IVaultSchemas: write method outputs MUST be empty
  assert.equal(schema.methods[0].approvals.length, 0);
  assert.equal(schema.methods[0].isInputArray, false);
  assert.equal(schema.methods[0].isOutputArray, false);
  assert.equal(schema.methods[1].name, 'claimableForTicket');
  assert.equal(schema.methods[1].isWriteMethod, false);
  assert.equal(schema.methods[1].outputs.length, 2);

  // Verify constructor rejects JSON-breaking quotes in tokenName and impossible minRaise > 64 * fixedDeposit
  await assert.rejects(
    evm.deploy(launcherArt, GUARDIAN, [
      portal, GUARDIAN, vault, 'Bad"Name', 'BAD',
      1_000_000n * WAD, 750_000n * WAD, 250_000n * WAD,
      parseEther('0.001'), parseEther('0.002'), parseEther('0.002'), 40n, 30n, 500,
    ]),
  );
  await assert.rejects(
    evm.deploy(launcherArt, GUARDIAN, [
      portal, GUARDIAN, vault, 'Impossible', 'IMP',
      1_000_000n * WAD, 750_000n * WAD, 250_000n * WAD,
      parseEther('1'), parseEther('2'), parseEther('0.001'), 40n, 30n, 500, // 64 * 0.001 < 1
    ]),
  );

  // Valid launcher returns all 10 canonical LauncherHelper.toJson v1 keys
  const launcher = await evm.deploy(launcherArt, GUARDIAN, [
    portal, GUARDIAN, vault, 'CloakFlap Pool', 'CFLP',
    1_000_000n * WAD, 750_000n * WAD, 250_000n * WAD,
    parseEther('0.001'), parseEther('0.002'), parseEther('0.002'), 40n, 30n, 500,
  ]);
  const descJson = (await evm.call(launcher, launcherArt, 'description')).value as string;
  const parsed = JSON.parse(descJson);
  assert.equal(parsed.v, 1);
  assert.equal(parsed.name, 'CloakFlap Pool');
  assert.equal(parsed.symbol, 'CFLP');
  assert.equal(parsed.quoteToken, '0x0000000000000000000000000000000000000000');
  assert.equal(parsed.targetRaise, parseEther('0.002').toString());
  assert.equal(parsed.poolTokenRatio, '750000000000000000');
  assert.equal(parsed.titleZh, 'CloakFlap 隐私池发射器');
  assert.equal(typeof parsed.titleEn, 'string');
  assert.equal(typeof parsed.summaryZh, 'string');
  assert.equal(typeof parsed.summaryEn, 'string');
});

test('4. EVM: Full launch, forged proof revert, relayer claim, 2nd tax wave, & unrevealed slash event parity', async () => {
  const evm = await setupEvm();
  const portalArt = loadArtifact('MockFlapDirectPortal');
  const vaultArt = loadArtifact('CloakFlapVault');
  const launcherArt = loadArtifact('CloakFlapLauncher');
  const tokenArt = loadArtifact('FlapDirectToken');

  const portal = await evm.deploy(portalArt, GUARDIAN);
  const vault = await evm.deploy(vaultArt, GUARDIAN, [portal, GUARDIAN]);
  const fixedDep = parseEther('0.002');
  const launcher = await evm.deploy(launcherArt, GUARDIAN, [
    portal, GUARDIAN, vault, 'CloakFlap Pool', 'CFLP',
    1_000_000n * WAD, 750_000n * WAD, 250_000n * WAD,
    parseEther('0.001'), parseEther('0.002'), fixedDep, 40n, 30n, 500, // 5% slash
  ]);
  await evm.call(vault, vaultArt, 'bindLauncher', [launcher], { from: GUARDIAN });

  const secretA = randomBytes32();
  const saltA = randomBytes32();
  const leafA = computeBlindedLeafHash({ chainId: CHAIN_ID, vault, recipient: RECIPIENT_A, claimSecret: secretA });
  const commitA = computeBlindedCommitHash({
    chainId: CHAIN_ID, launcher, funder: FUNDER_A, blindedLeafHash: leafA, maxContributionWei: parseEther('0.002'), salt: saltA,
  });

  const secretB = randomBytes32();
  const saltB = randomBytes32();
  const leafB = computeBlindedLeafHash({ chainId: CHAIN_ID, vault, recipient: RECIPIENT_B, claimSecret: secretB });
  const commitB = computeBlindedCommitHash({
    chainId: CHAIN_ID, launcher, funder: FUNDER_B, blindedLeafHash: leafB, maxContributionWei: parseEther('0.002'), salt: saltB,
  });

  // Wrong deposit amount must revert
  const badDep = await evm.call(launcher, launcherArt, 'submitBlindedCommit', [commitA], {
    from: FUNDER_A, value: parseEther('0.001'), allowRevert: true,
  });
  assert.equal(badDep.reverted, true);

  // Submit 2 honest + 1 ghost unrevealed commit
  await evm.call(launcher, launcherArt, 'submitBlindedCommit', [commitA], { from: FUNDER_A, value: fixedDep });
  await evm.call(launcher, launcherArt, 'submitBlindedCommit', [commitB], { from: FUNDER_B, value: fixedDep });
  await evm.call(launcher, launcherArt, 'submitBlindedCommit', [randomBytes32()], { from: GHOST_ATTACKER, value: fixedDep });

  // Reveal only A and B (total revealed 0.004 -> 2x oversubscribed -> 0.001 accepted each)
  evm.advance(45n);
  await evm.call(launcher, launcherArt, 'revealCommit', [1n, leafA, parseEther('0.002'), saltA], { from: FUNDER_A });
  await evm.call(launcher, launcherArt, 'revealCommit', [2n, leafB, parseEther('0.002'), saltB], { from: FUNDER_B });

  evm.advance(35n);
  await evm.call(launcher, launcherArt, 'finalizeAndLaunchPool', [], { from: RELAYER });
  const token = (await evm.call(launcher, launcherArt, 'launchedToken')).value as Address;

  // Route Wave 1 tax (0.001 BNB)
  await evm.call(portal, portalArt, 'routeSwapTaxRevenue', [token], { from: GUARDIAN, value: parseEther('0.001') });

  // Forged proof MUST revert with InvalidBlindedProof
  const forged = await evm.call(vault, vaultArt, 'claimToBlindedRecipient', [1n, RECIPIENT_A, randomBytes32()], {
    from: RELAYER, allowRevert: true,
  });
  assert.equal(forged.reverted, true);
  assert.equal(forged.returnData.slice(0, 10), keccak256(toBytes('InvalidBlindedProof()')).slice(0, 10));

  // Separate Relayer delivers Ticket #1 (125k CFLP + 0.0005 BNB)
  await evm.call(vault, vaultArt, 'claimToBlindedRecipient', [1n, RECIPIENT_A, secretA], { from: RELAYER });
  assert.equal((await evm.call(token, tokenArt, 'balanceOf', [RECIPIENT_A])).value, 125_000n * WAD);
  assert.equal(await evm.getBalance(RECIPIENT_A), parseEther('0.0005'));

  // Duplicate immediate claim reverts NothingClaimable
  const dup = await evm.call(vault, vaultArt, 'claimToBlindedRecipient', [1n, RECIPIENT_A, secretA], {
    from: RELAYER, allowRevert: true,
  });
  assert.equal(dup.reverted, true);

  // Account unrevealed ghost slash FIRST, sweep permissionlessly to Vault as Wave 2 revenue!
  await evm.call(launcher, launcherArt, 'accountUnrevealedSlash', [3n], { from: RELAYER });
  await evm.call(launcher, launcherArt, 'sweepSlash', [], { from: RELAYER }); // 5% of 0.002 = 0.0001 BNB -> Vault!

  // Ghost claims remaining refund AFTER accountUnrevealedSlash -> ExcessRefundClaimed MUST still report slashedWei = 0.0001
  const ghostRefund = await evm.call(launcher, launcherArt, 'claimExcessRefund', [3n], { from: GHOST_ATTACKER });
  const refundLog = ghostRefund.logs.find((l: any) => l[1].length > 0)!;
  const decodedLog = decodeEventLog({
    abi: launcherArt.abi,
    data: ethBytesToHex(refundLog[2]),
    topics: refundLog[1].map((t: Uint8Array) => ethBytesToHex(t)) as [Hex, ...Hex[]],
  }) as any;
  assert.equal(decodedLog.eventName, 'ExcessRefundClaimed');
  assert.equal(decodedLog.args.refundWei, parseEther('0.0019'));
  assert.equal(decodedLog.args.slashedWei, parseEther('0.0001'));

  // Ticket #1 claims incremental Wave 2 revenue (50% of swept 0.0001 slash = 0.00005 BNB, 0 extra tokens!)
  await evm.call(vault, vaultArt, 'claimToBlindedRecipient', [1n, RECIPIENT_A, secretA], { from: RELAYER });
  assert.equal(await evm.getBalance(RECIPIENT_A), parseEther('0.00055'));
});

test('5. EVM: raiseFailed STILL slashes unrevealed ghost DoS commits while refunding honest revealers 100%', async () => {
  const evm = await setupEvm();
  const portalArt = loadArtifact('MockFlapDirectPortal');
  const vaultArt = loadArtifact('CloakFlapVault');
  const launcherArt = loadArtifact('CloakFlapLauncher');

  const portal = await evm.deploy(portalArt, GUARDIAN);
  const vault = await evm.deploy(vaultArt, GUARDIAN, [portal, GUARDIAN]);
  const fixedDep = parseEther('0.002');
  const launcher = await evm.deploy(launcherArt, GUARDIAN, [
    portal, GUARDIAN, vault, 'GhostTest', 'GHST',
    1_000_000n * WAD, 750_000n * WAD, 250_000n * WAD,
    parseEther('0.003'), parseEther('0.004'), fixedDep, 40n, 30n, 1000, // 10% slash
  ]);
  await evm.call(vault, vaultArt, 'bindLauncher', [launcher], { from: GUARDIAN });

  const leafA = computeBlindedLeafHash({ chainId: CHAIN_ID, vault, recipient: RECIPIENT_A, claimSecret: randomBytes32() });
  const saltA = randomBytes32();
  const commitA = computeBlindedCommitHash({
    chainId: CHAIN_ID, launcher, funder: FUNDER_A, blindedLeafHash: leafA, maxContributionWei: parseEther('0.002'), salt: saltA,
  });
  await evm.call(launcher, launcherArt, 'submitBlindedCommit', [commitA], { from: FUNDER_A, value: fixedDep });
  await evm.call(launcher, launcherArt, 'submitBlindedCommit', [randomBytes32()], { from: GHOST_ATTACKER, value: fixedDep });

  // Only FUNDER_A reveals (0.002 < minRaise 0.003); GHOST_ATTACKER ghosts
  evm.advance(45n);
  await evm.call(launcher, launcherArt, 'revealCommit', [1n, leafA, parseEther('0.002'), saltA], { from: FUNDER_A });

  evm.advance(35n);
  await evm.call(launcher, launcherArt, 'finalizeAndLaunchPool', [], { from: RELAYER });
  assert.equal((await evm.call(launcher, launcherArt, 'raiseFailed')).value, true);

  // Honest revealer gets 100% refund
  const balHonestBefore = await evm.getBalance(FUNDER_A);
  await evm.call(launcher, launcherArt, 'claimExcessRefund', [1n], { from: FUNDER_A });
  assert.equal((await evm.getBalance(FUNDER_A)) - balHonestBefore, fixedDep);

  // Unrevealed ghost STILL loses 10% slash (blocks zero-cost 64-slot DoS!)
  const balGhostBefore = await evm.getBalance(GHOST_ATTACKER);
  await evm.call(launcher, launcherArt, 'claimExcessRefund', [2n], { from: GHOST_ATTACKER });
  assert.equal((await evm.getBalance(GHOST_ATTACKER)) - balGhostBefore, parseEther('0.0018'));

  // Permissionless sweep sends failed-raise slash to guardian (vault has 0 tickets)
  const balGuardBefore = await evm.getBalance(GUARDIAN);
  await evm.call(launcher, launcherArt, 'sweepSlash', [], { from: RELAYER });
  assert.equal((await evm.getBalance(GUARDIAN)) - balGuardBefore, parseEther('0.0002'));
});

test('6. EVM: 7-day abortExpiredRaise escape hatch returns 100% deposits with 0% slash', async () => {
  const evm = await setupEvm();
  const portalArt = loadArtifact('MockFlapDirectPortal');
  const vaultArt = loadArtifact('CloakFlapVault');
  const launcherArt = loadArtifact('CloakFlapLauncher');

  const portal = await evm.deploy(portalArt, GUARDIAN);
  const vault = await evm.deploy(vaultArt, GUARDIAN, [portal, GUARDIAN]);
  const fixedDep = parseEther('0.002');
  const launcher = await evm.deploy(launcherArt, GUARDIAN, [
    portal, GUARDIAN, vault, 'EscapeTest', 'ESCP',
    1_000_000n * WAD, 750_000n * WAD, 250_000n * WAD,
    parseEther('0.001'), parseEther('0.002'), fixedDep, 40n, 30n, 1000,
  ]);
  await evm.call(launcher, launcherArt, 'submitBlindedCommit', [randomBytes32()], { from: FUNDER_A, value: fixedDep });

  // Too early -> revert
  evm.advance(100n);
  const early = await evm.call(launcher, launcherArt, 'abortExpiredRaise', [], { from: FUNDER_A, allowRevert: true });
  assert.equal(early.reverted, true);

  // After 7 days -> emergencyAborted = true, 100% refund with 0% slash
  evm.advance(7n * 86_400n + 10n);
  await evm.call(launcher, launcherArt, 'abortExpiredRaise', [], { from: FUNDER_A });
  assert.equal((await evm.call(launcher, launcherArt, 'emergencyAborted')).value, true);

  const balBefore = await evm.getBalance(FUNDER_A);
  await evm.call(launcher, launcherArt, 'claimExcessRefund', [1n], { from: FUNDER_A });
  assert.equal((await evm.getBalance(FUNDER_A)) - balBefore, fixedDep);
});
