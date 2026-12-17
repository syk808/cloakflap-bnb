import fs from 'node:fs';
import path from 'node:path';
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  fallback,
  formatEther,
  formatUnits,
  http,
  keccak256,
  parseEther,
  toBytes,
  type Address,
  type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  computeBlindedCommitHash,
  computeBlindedLeafHash,
  randomBytes32,
  simulateConfidentialPoolLaunch,
} from '../src/cloakFlapEngine.js';

const bscTestnet = defineChain({
  id: 97,
  name: 'BNB Smart Chain Testnet',
  nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
  rpcUrls: {
    default: { http: [process.env.BSC_TESTNET_RPC || 'https://bsc-testnet-rpc.publicnode.com'] },
  },
  blockExplorers: {
    default: { name: 'BscScan Testnet', url: 'https://testnet.bscscan.com' },
  },
  testnet: true,
});

const WAD = 10n ** 18n;
const ROOT = path.resolve(import.meta.dirname, '..');
const INVALID_BLINDED_SELECTOR = keccak256(toBytes('InvalidBlindedProof()')).slice(0, 10);

function loadArtifact(name: string) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'artifacts', `${name}.json`), 'utf8'));
}

async function waitUntilTimestamp(publicClient: any, targetSec: bigint) {
  for (;;) {
    const blk = await publicClient.getBlock();
    if (blk.timestamp >= targetSec) return blk.timestamp;
    const waitMs = Math.min(4000, Math.max(1500, Number(targetSec - blk.timestamp) * 1000));
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

function formatTokenCount(val: bigint): string {
  const num = Number(formatUnits(val, 18));
  return Number.isInteger(num)
    ? num.toLocaleString('en-US')
    : num.toLocaleString('en-US', { maximumFractionDigits: 4 });
}

async function main() {
  const rawKey = process.env.PRIVATE_KEY?.trim();
  if (!rawKey) throw new Error('Set PRIVATE_KEY in environment (ephemeral BSC Testnet deployer key only)');
  const privKey = (rawKey.startsWith('0x') ? rawKey : `0x${rawKey}`) as Hex;
  const account = privateKeyToAccount(privKey);
  const relayerAccount = privateKeyToAccount(generatePrivateKey());

  const rpcUrl = process.env.BSC_TESTNET_RPC || 'https://data-seed-prebsc-1-s1.bnbchain.org:8545';
  const transport = fallback([
    http(rpcUrl, { timeout: 15_000, retryCount: 2 }),
    http('https://data-seed-prebsc-2-s1.bnbchain.org:8545', { timeout: 15_000, retryCount: 2 }),
    http('https://bsc-testnet-rpc.publicnode.com', { timeout: 15_000, retryCount: 2 }),
  ]);
  const GAS_PRICE = 3_000_000_000n; // 3 gwei for fast, deterministic BSC Testnet confirmation
  const publicClient = createPublicClient({ chain: bscTestnet, transport });
  const walletClient = createWalletClient({ account, chain: bscTestnet, transport });
  const relayerClient = createWalletClient({ account: relayerAccount, chain: bscTestnet, transport });

  const balBefore = await publicClient.getBalance({ address: account.address });
  console.log(`Deployer: ${account.address} | Balance: ${formatEther(balBefore)} tBNB`);
  console.log(`Relayer : ${relayerAccount.address}`);

  const portalArt = loadArtifact('MockFlapDirectPortal');
  const vaultArt = loadArtifact('CloakFlapVault');
  const launcherArt = loadArtifact('CloakFlapLauncher');
  const tokenArt = loadArtifact('FlapDirectToken');

  console.log('1. Deploying MockFlapDirectPortal, CloakFlapVault (v2 pl-v1), and CloakFlapLauncher (v2) on BSC 97...');
  const portalTx = await walletClient.deployContract({
    abi: portalArt.abi,
    bytecode: portalArt.bytecode as Hex,
    gasPrice: GAS_PRICE,
  });
  const portalRc = await publicClient.waitForTransactionReceipt({ hash: portalTx });
  const portalAddress = portalRc.contractAddress as Address;

  const vaultTx = await walletClient.deployContract({
    abi: vaultArt.abi,
    bytecode: vaultArt.bytecode as Hex,
    args: [portalAddress, account.address],
    gasPrice: GAS_PRICE,
  });
  const vaultRc = await publicClient.waitForTransactionReceipt({ hash: vaultTx });
  const vaultAddress = vaultRc.contractAddress as Address;

  const TOTAL_SUPPLY = 1_000_000n * WAD;
  const POOL_TOKENS = 750_000n * WAD;
  const VAULT_RESERVE = 250_000n * WAD;
  const MIN_RAISE = parseEther('0.001');
  const TARGET_RAISE = parseEther('0.002');
  const PADDED_DEPOSIT = parseEther('0.002');

  const launcherTx = await walletClient.deployContract({
    abi: launcherArt.abi,
    bytecode: launcherArt.bytecode as Hex,
    gasPrice: GAS_PRICE,
    args: [
      portalAddress,
      account.address,
      vaultAddress,
      'CloakFlap Privacy Pool',
      'CFLP',
      TOTAL_SUPPLY,
      POOL_TOKENS,
      VAULT_RESERVE,
      MIN_RAISE,
      TARGET_RAISE,
      PADDED_DEPOSIT,
      70n,
      55n,
      500,
    ],
  });
  const launcherRc = await publicClient.waitForTransactionReceipt({ hash: launcherTx });
  const launcherAddress = launcherRc.contractAddress as Address;

  const bindTx = await walletClient.writeContract({
    address: vaultAddress,
    abi: vaultArt.abi,
    functionName: 'bindLauncher',
    args: [launcherAddress],
    gasPrice: GAS_PRICE,
  });
  await publicClient.waitForTransactionReceipt({ hash: bindTx });

  // Testnet demo note: deployer funds separate Relayer EOA with 0.0015 tBNB gas to prove contract-side
  // relayer independence (msg.sender != funder != recipient). Production uses an independently funded relayer.
  const fundRelayerTx = await walletClient.sendTransaction({
    to: relayerAccount.address,
    value: parseEther('0.0015'),
    gasPrice: GAS_PRICE,
  });
  await publicClient.waitForTransactionReceipt({ hash: fundRelayerTx });

  console.log(`   Portal  : ${portalAddress}`);
  console.log(`   Vault   : ${vaultAddress}`);
  console.log(`   Launcher: ${launcherAddress}`);

  // Verify official Flap IVaultSchemas vaultUISchema() & 10-key LauncherHelper description() live on-chain
  const uiSchema = (await publicClient.readContract({
    address: vaultAddress,
    abi: vaultArt.abi,
    functionName: 'vaultUISchema',
  })) as any;
  console.log(`   vaultUISchema(): vaultType=${uiSchema.vaultType}, methods=${uiSchema.methods.length}`);

  const commitEnd = (await publicClient.readContract({
    address: launcherAddress,
    abi: launcherArt.abi,
    functionName: 'commitEnd',
  })) as bigint;
  const revealEnd = (await publicClient.readContract({
    address: launcherAddress,
    abi: launcherArt.abi,
    functionName: 'revealEnd',
  })) as bigint;

  const specs = [
    {
      commitId: 1,
      label: 'Blinded Whale Ticket (2x oversubscribed)',
      recipient: privateKeyToAccount(generatePrivateKey()).address,
      claimSecret: randomBytes32(),
      salt: randomBytes32(),
      maxContributionWei: parseEther('0.002'),
    },
    {
      commitId: 2,
      label: 'Blinded Builder A',
      recipient: privateKeyToAccount(generatePrivateKey()).address,
      claimSecret: randomBytes32(),
      salt: randomBytes32(),
      maxContributionWei: parseEther('0.001'),
    },
    {
      commitId: 3,
      label: 'Blinded Builder B (Unclaimed Pre-Claim Hidden)',
      recipient: privateKeyToAccount(generatePrivateKey()).address,
      claimSecret: randomBytes32(),
      salt: randomBytes32(),
      maxContributionWei: parseEther('0.001'),
    },
  ];

  console.log('2. Submitting 3 blinded commits with identical 0.002 tBNB fixed deposits...');
  const leafHashes: Hex[] = [];
  const commitTxs: Hex[] = [];
  for (const s of specs) {
    const leafHash = computeBlindedLeafHash({
      chainId: 97n,
      vault: vaultAddress,
      recipient: s.recipient,
      claimSecret: s.claimSecret,
    });
    leafHashes.push(leafHash);
    const commitHash = computeBlindedCommitHash({
      chainId: 97n,
      launcher: launcherAddress,
      funder: account.address,
      blindedLeafHash: leafHash,
      maxContributionWei: s.maxContributionWei,
      salt: s.salt,
    });
    const tx = await walletClient.writeContract({
      address: launcherAddress,
      abi: launcherArt.abi,
      functionName: 'submitBlindedCommit',
      args: [commitHash],
      value: PADDED_DEPOSIT,
      gasPrice: GAS_PRICE,
    });
    await publicClient.waitForTransactionReceipt({ hash: tx });
    commitTxs.push(tx);
    console.log(`   Committed #${s.commitId}: ${tx}`);
  }

  console.log(`3. Waiting for commitEnd (${commitEnd}) to reveal...`);
  await waitUntilTimestamp(publicClient, commitEnd);

  const revealTxs: Hex[] = [];
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    const tx = await walletClient.writeContract({
      address: launcherAddress,
      abi: launcherArt.abi,
      functionName: 'revealCommit',
      args: [BigInt(s.commitId), leafHashes[i], s.maxContributionWei, s.salt],
      gasPrice: GAS_PRICE,
    });
    await publicClient.waitForTransactionReceipt({ hash: tx });
    revealTxs.push(tx);
    console.log(`   Revealed #${s.commitId}: ${tx}`);
  }

  console.log(`4. Waiting for revealEnd (${revealEnd}) to finalize & launch pool in 1 tx...`);
  await waitUntilTimestamp(publicClient, revealEnd);

  const launchTx = await walletClient.writeContract({
    address: launcherAddress,
    abi: launcherArt.abi,
    functionName: 'finalizeAndLaunchPool',
    gasPrice: GAS_PRICE,
  });
  const launchRc = await publicClient.waitForTransactionReceipt({ hash: launchTx });
  const launchedToken = (await publicClient.readContract({
    address: launcherAddress,
    abi: launcherArt.abi,
    functionName: 'launchedToken',
  })) as Address;
  console.log(`   Pool Launched! Token: ${launchedToken} | tx: ${launchTx} | gas: ${launchRc.gasUsed}`);

  const SWAP_TAX_WEI = parseEther('0.001');
  console.log('5. Routing 0.001 tBNB simulated swap quote tax revenue to CloakFlapVault...');
  const taxTx = await walletClient.writeContract({
    address: portalAddress,
    abi: portalArt.abi,
    functionName: 'routeSwapTaxRevenue',
    args: [launchedToken],
    value: SWAP_TAX_WEI,
    gasPrice: GAS_PRICE,
  });
  await publicClient.waitForTransactionReceipt({ hash: taxTx });

  // 6. Negative Control: Wrong secret MUST revert with InvalidBlindedProof!
  let wrongSecretBlocked = false;
  try {
    await publicClient.simulateContract({
      address: vaultAddress,
      abi: vaultArt.abi,
      functionName: 'claimToBlindedRecipient',
      args: [1n, specs[0].recipient, randomBytes32()],
      account: account.address,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('InvalidBlindedProof') || msg.toLowerCase().includes(INVALID_BLINDED_SELECTOR)) {
      wrongSecretBlocked = true;
    }
  }
  if (!wrongSecretBlocked) throw new Error('CRITICAL: Wrong secret was NOT blocked!');
  console.log(`   Negative Control PASS: InvalidBlindedProof (${INVALID_BLINDED_SELECTOR}) blocked forged claim!`);

  // 7. Relayer-isolated delivery for Ticket #1 and #2; Ticket #3 stays unclaimed & hidden!
  const claimTxs: Array<Hex | null> = [];
  for (const s of [specs[0], specs[1]]) {
    const tx = await relayerClient.writeContract({
      address: vaultAddress,
      abi: vaultArt.abi,
      functionName: 'claimToBlindedRecipient',
      args: [BigInt(s.commitId), s.recipient, s.claimSecret],
      gasPrice: GAS_PRICE,
    });
    await publicClient.waitForTransactionReceipt({ hash: tx });
    claimTxs.push(tx);
    console.log(`   Relayer ${relayerAccount.address.slice(0, 10)} delivered #${s.commitId} -> ${s.recipient}: ${tx}`);
  }
  claimTxs.push(null); // Ticket #3 intentionally stays unclaimed; plaintext recipient is NOT written to manifest!

  // 8. Reclaim excess fixed deposits
  const refundTxs: Hex[] = [];
  for (const s of specs) {
    const tx = await walletClient.writeContract({
      address: launcherAddress,
      abi: launcherArt.abi,
      functionName: 'claimExcessRefund',
      args: [BigInt(s.commitId)],
      gasPrice: GAS_PRICE,
    });
    await publicClient.waitForTransactionReceipt({ hash: tx });
    refundTxs.push(tx);
  }

  const vaultDescription = (await publicClient.readContract({
    address: vaultAddress,
    abi: vaultArt.abi,
    functionName: 'description',
  })) as string;
  const launcherDescription = (await publicClient.readContract({
    address: launcherAddress,
    abi: launcherArt.abi,
    functionName: 'description',
  })) as string;

  const sim = simulateConfidentialPoolLaunch({
    targetRaiseWei: TARGET_RAISE,
    vaultReserveTokens: VAULT_RESERVE,
    simulatedSwapTaxWei: SWAP_TAX_WEI,
    contributors: specs.map((s) => ({
      id: s.commitId,
      label: s.label,
      depositWei: PADDED_DEPOSIT,
      maxContributionWei: s.maxContributionWei,
    })),
  });

  const balances = await Promise.all(
    specs.map(async (s) => ({
      tokens: (await publicClient.readContract({
        address: launchedToken,
        abi: tokenArt.abi,
        functionName: 'balanceOf',
        args: [s.recipient],
      })) as bigint,
      bnb: await publicClient.getBalance({ address: s.recipient }),
    })),
  );
  const balAfter = await publicClient.getBalance({ address: account.address });

  const manifest = {
    network: 'BNB Smart Chain Testnet',
    chainId: 97,
    rpcUrl: 'https://bsc-testnet-rpc.publicnode.com',
    explorerBase: 'https://testnet.bscscan.com',
    deployedAt: new Date().toISOString(),
    contracts: {
      MockFlapDirectPortal: portalAddress,
      CloakFlapVault: vaultAddress,
      CloakFlapLauncher: launcherAddress,
      FlapDirectToken: launchedToken,
      relayerAddress: relayerAccount.address,
      portalDeployTx: portalTx,
      vaultDeployTx: vaultTx,
      launcherDeployTx: launcherTx,
      bindLauncherTx: bindTx,
      vaultBytecodeBytes: vaultArt.deployedBytecodeBytes,
      launcherBytecodeBytes: launcherArt.deployedBytecodeBytes,
    },
    flapSpecCompliance: {
      specVersion: 'pl-v1',
      vaultType: uiSchema.vaultType,
      vaultMethodsCount: uiSchema.methods.length,
      vaultDescription,
      launcherDescription,
      negativeControlInvalidProofBlocked: wrongSecretBlocked,
      negativeControlSelector: INVALID_BLINDED_SELECTOR,
    },
    poolSummary: {
      tokenName: 'CloakFlap Privacy Pool (CFLP)',
      totalSupply: '1,000,000',
      directPoolTokens: '750,000 (75% escrowed in MockFlapDirectPortal)',
      vaultReserveTokens: '250,000 (25% pre-claim blinded vault reserve)',
      targetRaiseBnb: formatEther(TARGET_RAISE),
      totalRevealedBnb: formatEther(sim.totalRevealedWei),
      totalAcceptedBnb: formatEther(sim.totalAcceptedWei),
      routedSwapTaxBnb: formatEther(SWAP_TAX_WEI),
      launchTx,
      launchGasUsed: launchRc.gasUsed.toString(),
      taxRouteTx: taxTx,
    },
    tickets: specs.map((s, i) => ({
      ticketId: s.commitId,
      label: s.label,
      paddedDepositBnb: formatEther(PADDED_DEPOSIT),
      revealedMaxBnb: formatEther(s.maxContributionWei),
      acceptedProRataBnb: formatEther(sim.allocations[i].acceptedWei),
      refundedExcessBnb: formatEther(sim.allocations[i].refundWei),
      entitledTokens: formatTokenCount(sim.allocations[i].reservedTokens),
      entitledTaxBnb: formatEther(sim.allocations[i].taxRevenueWei),
      blindedLeafHash: leafHashes[i],
      // Do NOT leak unclaimed Ticket #3 plaintext recipient before claim!
      blindedRecipient: i < 2 ? s.recipient : null,
      onChainDeliveredTokens: i < 2 ? formatTokenCount(balances[i].tokens) : '0',
      onChainDeliveredTaxBnb: i < 2 ? formatEther(balances[i].bnb) : '0',
      status: i < 2 ? 'Delivered via Relayer EOA' : 'Pending On-Chain (Recipient Blinded)',
      commitTx: commitTxs[i],
      revealTx: revealTxs[i],
      claimTx: claimTxs[i],
      refundTx: refundTxs[i],
    })),
    deployerRemainingTbnb: formatEther(balAfter),
  };

  const outPath = path.join(ROOT, 'web', 'public', 'flap-manifest.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2));
  console.log(`\nSaved live Flap v2 manifest to ${outPath} | Remaining tBNB: ${formatEther(balAfter)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
