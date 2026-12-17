import React, { useEffect, useMemo, useState } from 'react';
import {
  createPublicClient,
  defineChain,
  formatEther,
  formatUnits,
  http,
  parseAbi,
  parseEther,
  type Address,
  type Hex,
} from 'viem';
import {
  computeBlindedCommitHash,
  computeBlindedLeafHash,
  randomBytes32,
  simulateConfidentialPoolLaunch,
} from '../../src/cloakFlapEngine';

const bscTestnet = defineChain({
  id: 97,
  name: 'BNB Smart Chain Testnet',
  nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
  rpcUrls: { default: { http: ['https://bsc-testnet-rpc.publicnode.com'] } },
  testnet: true,
});

const VAULT_ABI = parseAbi([
  'function totalReceivedRevenueWei() view returns (uint256)',
  'function totalClaimedTokens() view returns (uint256)',
  'function claimableForTicket(uint256 ticketId) view returns (uint256 claimableTokens, uint256 claimableRevenueWei)',
  'function vaultUISchema() pure returns ((string vaultType, string description, (string name, string description, (string name, string fieldType, string description, uint8 decimals)[] inputs, (string name, string fieldType, string description, uint8 decimals)[] outputs, (string tokenType, string amountFieldName)[] approvals, bool isInputArray, bool isOutputArray, bool isWriteMethod)[] methods))',
]);

interface FlapManifest {
  network: string;
  chainId: number;
  explorerBase: string;
  contracts: {
    MockFlapDirectPortal: Address;
    CloakFlapVault: Address;
    CloakFlapLauncher: Address;
    FlapDirectToken: Address;
    relayerAddress: Address;
    portalDeployTx: Hex;
    vaultDeployTx: Hex;
    launcherDeployTx: Hex;
    bindLauncherTx: Hex;
    vaultBytecodeBytes: number;
    launcherBytecodeBytes: number;
  };
  flapSpecCompliance: {
    specVersion: string;
    vaultType: string;
    vaultMethodsCount: number;
    vaultDescription: string;
    launcherDescription: string;
    negativeControlInvalidProofBlocked: boolean;
    negativeControlSelector: string;
  };
  poolSummary: {
    tokenName: string;
    totalSupply: string;
    directPoolTokens: string;
    vaultReserveTokens: string;
    targetRaiseBnb: string;
    totalRevealedBnb: string;
    totalAcceptedBnb: string;
    routedSwapTaxBnb: string;
    launchTx: Hex;
    launchGasUsed: string;
    taxRouteTx: Hex;
  };
  tickets: Array<{
    ticketId: number;
    label: string;
    paddedDepositBnb: string;
    revealedMaxBnb: string;
    acceptedProRataBnb: string;
    refundedExcessBnb: string;
    entitledTokens: string;
    entitledTaxBnb: string;
    blindedLeafHash: Hex;
    blindedRecipient: Address | null;
    onChainDeliveredTokens: string;
    onChainDeliveredTaxBnb: string;
    status: string;
    commitTx: Hex;
    revealTx: Hex;
    claimTx: Hex | null;
    refundTx: Hex;
  }>;
}

const WAD = 10n ** 18n;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const DECIMAL_RE = /^(?:0|[1-9]\d*)(?:\.\d{1,18})?$/;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

const shortHex = (s: string, h = 10, t = 6) =>
  s.length > h + t + 2 ? `${s.slice(0, h)}…${s.slice(-t)}` : s;

function formatTokens(val: bigint): string {
  const num = Number(formatUnits(val, 18));
  return Number.isInteger(num)
    ? num.toLocaleString('en-US')
    : num.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

export function App() {
  const [manifest, setManifest] = useState<FlapManifest | null>(null);
  const [liveRpc, setLiveRpc] = useState<{
    routedTaxBnb: string;
    claimedTokens: string;
    pendingTicketId: number;
    pendingTokens: string;
    pendingTaxBnb: string;
    vaultType: string;
    methodsCount: number;
    status: string;
  } | null>(null);

  const [myContribBnb, setMyContribBnb] = useState('0.0015');
  const [swapTaxBnb, setSwapTaxBnb] = useState('0.002');
  const [funderAddr, setFunderAddr] = useState('0x9f17F1E2f7b920d54244e81947A123B80a4C23c3');
  const [blindedAddr, setBlindedAddr] = useState('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');
  const [manifestError, setManifestError] = useState<string | null>(null);
  const [simError, setSimError] = useState<string | null>(null);
  const [simResult, setSimResult] = useState<{
    leafHash: Hex;
    commitHash: Hex;
    sim: ReturnType<typeof simulateConfidentialPoolLaunch>;
  } | null>(null);

  const publicClient = useMemo(
    () =>
      createPublicClient({
        chain: bscTestnet,
        transport: http('https://bsc-testnet-rpc.publicnode.com'),
      }),
    [],
  );

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await fetch('./flap-manifest.json');
        if (!res.ok) {
          if (active) setManifestError(`Failed to load flap-manifest.json (HTTP ${res.status})`);
          return;
        }
        const data: FlapManifest = await res.json();
        if (!active) return;
        setManifest(data);

        const pendingTicket = data.tickets.find((t) => !t.claimTx);
        const pendingId = pendingTicket?.ticketId ?? 3;

        try {
          const [revWei, claimedTok, pendRes, schemaRes] = await Promise.all([
            publicClient.readContract({
              address: data.contracts.CloakFlapVault,
              abi: VAULT_ABI,
              functionName: 'totalReceivedRevenueWei',
            }),
            publicClient.readContract({
              address: data.contracts.CloakFlapVault,
              abi: VAULT_ABI,
              functionName: 'totalClaimedTokens',
            }),
            publicClient.readContract({
              address: data.contracts.CloakFlapVault,
              abi: VAULT_ABI,
              functionName: 'claimableForTicket',
              args: [BigInt(pendingId)],
            }),
            publicClient.readContract({
              address: data.contracts.CloakFlapVault,
              abi: VAULT_ABI,
              functionName: 'vaultUISchema',
            }),
          ]);
          if (!active) return;
          const typedSchema = schemaRes as { vaultType: string; methods: readonly unknown[] };
          setLiveRpc({
            routedTaxBnb: formatEther(revWei),
            claimedTokens: formatTokens(claimedTok),
            pendingTicketId: pendingId,
            pendingTokens: formatTokens(pendRes[0]),
            pendingTaxBnb: formatEther(pendRes[1]),
            vaultType: typedSchema.vaultType,
            methodsCount: typedSchema.methods.length,
            status: 'Live BSC Testnet RPC synced',
          });
        } catch {
          if (active) {
            const deliveredSum = data.tickets
              .filter((t) => Boolean(t.claimTx))
              .reduce((acc, t) => acc + Number(t.onChainDeliveredTokens.replace(/,/g, '')), 0);
            setLiveRpc({
              routedTaxBnb: data.poolSummary.routedSwapTaxBnb,
              claimedTokens: deliveredSum.toLocaleString('en-US'),
              pendingTicketId: pendingId,
              pendingTokens: pendingTicket?.entitledTokens ?? '0',
              pendingTaxBnb: pendingTicket?.entitledTaxBnb ?? '0',
              vaultType: data.flapSpecCompliance.vaultType,
              methodsCount: data.flapSpecCompliance.vaultMethodsCount,
              status: 'Manifest snapshot (RPC fallback)',
            });
          }
        }
      } catch (err) {
        if (active) setManifestError(err instanceof Error ? err.message : 'Unable to load Flap manifest');
      }
    })();
    return () => {
      active = false;
    };
  }, [publicClient]);

  function runConfidentialSim() {
    setSimError(null);
    const trimmedMy = myContribBnb.trim();
    const trimmedTax = swapTaxBnb.trim();
    const trimmedFunder = funderAddr.trim();
    const trimmedRecipient = blindedAddr.trim();

    if (!trimmedMy || !DECIMAL_RE.test(trimmedMy)) {
      setSimResult(null);
      setSimError('Enter a valid positive decimal for Hidden Max Contribution (e.g. 0.0015).');
      return;
    }
    if (!trimmedTax || !DECIMAL_RE.test(trimmedTax)) {
      setSimResult(null);
      setSimError('Enter a valid non-negative decimal for Simulated Swap Tax (e.g. 0.002).');
      return;
    }
    if (!ADDR_RE.test(trimmedFunder) || trimmedFunder.toLowerCase() === ZERO_ADDRESS) {
      setSimResult(null);
      setSimError('Funder Address must be a valid non-zero 20-byte EVM address.');
      return;
    }
    if (!ADDR_RE.test(trimmedRecipient) || trimmedRecipient.toLowerCase() === ZERO_ADDRESS) {
      setSimResult(null);
      setSimError('Pre-Claim Blinded Recipient must be a valid non-zero 20-byte EVM address.');
      return;
    }

    const padded = parseEther('0.002');
    const myWei = parseEther(trimmedMy);
    const taxWei = parseEther(trimmedTax);

    if (myWei <= 0n || myWei > padded) {
      setSimResult(null);
      setSimError('Hidden max contribution must be strictly > 0 and <= 0.002 tBNB (fixed deposit tier).');
      return;
    }
    if (taxWei > parseEther('10')) {
      setSimResult(null);
      setSimError('Simulated swap tax must be within [0, 10] tBNB.');
      return;
    }

    const vault = manifest?.contracts.CloakFlapVault ?? '0x1111111111111111111111111111111111111111';
    const launcher = manifest?.contracts.CloakFlapLauncher ?? '0x2222222222222222222222222222222222222222';
    const secret = randomBytes32();
    const salt = randomBytes32();

    const leafHash = computeBlindedLeafHash({
      chainId: 97n,
      vault,
      recipient: trimmedRecipient as Address,
      claimSecret: secret,
    });
    const commitHash = computeBlindedCommitHash({
      chainId: 97n,
      launcher,
      funder: trimmedFunder as Address,
      blindedLeafHash: leafHash,
      maxContributionWei: myWei,
      salt,
    });

    const sim = simulateConfidentialPoolLaunch({
      targetRaiseWei: parseEther('0.002'),
      vaultReserveTokens: 250_000n * WAD,
      simulatedSwapTaxWei: taxWei,
      contributors: [
        { id: 1, label: 'Your Blinded Ticket', depositWei: padded, maxContributionWei: myWei },
        { id: 2, label: 'Whale Ticket', depositWei: padded, maxContributionWei: parseEther('0.002') },
        { id: 3, label: 'Community Ticket', depositWei: padded, maxContributionWei: parseEther('0.001') },
      ],
    });
    setSimResult({ leafHash, commitHash, sim });
  }

  return (
    <div className="page">
      <header className="header">
        <div className="brand">
          <h1>
            <span className="brand-dot" />
            CloakFlap
          </h1>
          <p className="subtitle">
            Confidential Fixed-Deposit Pool Launcher &amp; Pre-Claim Blinded Relayer Tax Vault (Flap Pool Launch pl-v1) on BNB Smart Chain
          </p>
        </div>
        <div className="pill-row">
          <span className="pill violet">Flap · Privacy-Powered Token Launches</span>
          <span className="pill blue">IDirectLaunchVault IVaultSchemas</span>
          <span className="pill green">BSC Testnet (97) Live</span>
          <span className="pill amber">Escrowed Launch + Tax Vault</span>
        </div>
      </header>

      {manifestError && (
        <div className="banner fail" style={{ marginBottom: 16 }}>
          <strong>Manifest Error:</strong> {manifestError}
        </div>
      )}

      <section className="metrics-grid">
        <div className="metric-card">
          <div className="metric-label">CloakFlapVault (pl-v1)</div>
          <div className="metric-value">
            {manifest ? (
              <a
                href={`${manifest.explorerBase}/address/${manifest.contracts.CloakFlapVault}`}
                target="_blank"
                rel="noreferrer"
              >
                {shortHex(manifest.contracts.CloakFlapVault)}
              </a>
            ) : (
              'Loading…'
            )}
          </div>
          <div className="metric-sub">
            Launcher:{' '}
            {manifest ? (
              <a
                href={`${manifest.explorerBase}/address/${manifest.contracts.CloakFlapLauncher}`}
                target="_blank"
                rel="noreferrer"
              >
                {shortHex(manifest.contracts.CloakFlapLauncher)}
              </a>
            ) : (
              '…'
            )}
          </div>
        </div>

        <div className="metric-card">
          <div className="metric-label">Atomic Pool Launch</div>
          <div className="metric-value">750K Pool / 250K Vault</div>
          <div className="metric-sub">
            {liveRpc ? `${liveRpc.vaultType} (${liveRpc.methodsCount} IVaultSchemas methods)` : '2x oversubscribed → pro-rata seed'}
          </div>
        </div>

        <div className="metric-card">
          <div className="metric-label">Live Routed Swap Tax</div>
          <div className="metric-value">{liveRpc ? `${liveRpc.routedTaxBnb} tBNB` : '…'}</div>
          <div className="metric-sub">
            Delivered: {liveRpc?.claimedTokens ?? '…'} CFLP · Ticket #{liveRpc?.pendingTicketId ?? 3} pending: {liveRpc?.pendingTokens ?? '…'}
          </div>
        </div>

        <div className="metric-card">
          <div className="metric-label">Blinded Proof Guard</div>
          <div className="metric-value" style={{ color: '#047857' }}>
            {manifest?.flapSpecCompliance.negativeControlInvalidProofBlocked ? 'FORGERY BLOCKED' : 'Pending'}
          </div>
          <div className="metric-sub">
            Wrong secret → InvalidBlindedProof ({manifest?.flapSpecCompliance.negativeControlSelector ?? '…'})
          </div>
        </div>
      </section>

      <main className="main-grid">
        <div className="col">
          <section className="card">
            <div className="card-head">
              <h2>1. Confidential Raise &amp; Pre-Claim Blinded Vault Simulator</h2>
              <span className="pill violet">Strict Fixed Deposit (0.002 tBNB)</span>
            </div>

            <div className="form-grid-2">
              <div className="field">
                <label htmlFor="cf-max">Hidden Max Contribution (tBNB)</label>
                <input id="cf-max" value={myContribBnb} onChange={(e) => setMyContribBnb(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="cf-tax">Simulated Swap Tax (tBNB)</label>
                <input id="cf-tax" value={swapTaxBnb} onChange={(e) => setSwapTaxBnb(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="cf-funder">Commit Funder Address</label>
                <input id="cf-funder" value={funderAddr} onChange={(e) => setFunderAddr(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="cf-recip">Pre-Claim Blinded Recipient</label>
                <input id="cf-recip" value={blindedAddr} onChange={(e) => setBlindedAddr(e.target.value)} />
              </div>
            </div>

            <div className="btn-row">
              <button className="violet-btn" onClick={runConfidentialSim}>
                Compute Blinded Commit &amp; Pro-Rata Vault Yield
              </button>
            </div>

            {simError && <div className="banner fail">{simError}</div>}

            {simResult ? (
              <>
                <div className="banner pass">
                  <strong>Pro-Rata Pool Launch Computed:</strong>{' '}
                  {simResult.sim.oversubscribed
                    ? 'Oversubscribed → fair pro-rata scaling (zero FCFS gas war).'
                    : 'Within target → 100% accepted.'}
                </div>
                <div className="kv-grid" style={{ marginTop: 10 }}>
                  <div className="kv-k">Blinded Leaf Hash</div>
                  <div className="kv-v">{simResult.leafHash}</div>
                  <div className="kv-k">Phase-1 Commit Hash</div>
                  <div className="kv-v">{simResult.commitHash}</div>
                </div>
                <div style={{ overflowX: 'auto', marginTop: 12 }}>
                  <table>
                    <thead>
                      <tr>
                        <th>Ticket</th>
                        <th>Accepted / Refund</th>
                        <th>Reserved CFLP</th>
                        <th>Pro-Rata Tax Yield</th>
                      </tr>
                    </thead>
                    <tbody>
                      {simResult.sim.allocations.map((a) => (
                        <tr key={a.id}>
                          <td><strong>{a.label}</strong></td>
                          <td>{formatEther(a.acceptedWei)} / {formatEther(a.refundWei)} tBNB</td>
                          <td>{formatTokens(a.reservedTokens)}</td>
                          <td style={{ color: '#047857', fontWeight: 600 }}>{formatEther(a.taxRevenueWei)} tBNB</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            ) : (
              <div className="banner info">
                Click <strong>Compute Blinded Commit &amp; Pro-Rata Vault Yield</strong> to generate a domain-bound v2 Flap commit hash + blinded leaf hash and preview pro-rata reserve tokens and routed quote tax payouts.
              </div>
            )}
          </section>
        </div>

        <div className="col">
          <section className="card">
            <div className="card-head">
              <h2>2. Live BSC Testnet (97) Launch &amp; Relayed Delivery Ledger</h2>
              <span className="pill green">{liveRpc?.status ?? 'Loading…'}</span>
            </div>

            {manifest && (
              <>
                <div className="kv-grid" style={{ marginBottom: 12 }}>
                  <div className="kv-k">Launched Token</div>
                  <div className="kv-v">
                    {manifest.poolSummary.tokenName} (
                    <a
                      href={`${manifest.explorerBase}/address/${manifest.contracts.FlapDirectToken}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {shortHex(manifest.contracts.FlapDirectToken)}
                    </a>
                    )
                  </div>
                  <div className="kv-k">Testnet Portal Harness</div>
                  <div className="kv-v">
                    <a
                      href={`${manifest.explorerBase}/address/${manifest.contracts.MockFlapDirectPortal}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {shortHex(manifest.contracts.MockFlapDirectPortal)}
                    </a>{' '}
                    · Relayer:{' '}
                    <a
                      href={`${manifest.explorerBase}/address/${manifest.contracts.relayerAddress}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {shortHex(manifest.contracts.relayerAddress)}
                    </a>
                  </div>
                  <div className="kv-k">1-Tx Atomic Launch</div>
                  <div className="kv-v">
                    <a
                      href={`${manifest.explorerBase}/tx/${manifest.poolSummary.launchTx}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Launch Tx {shortHex(manifest.poolSummary.launchTx)}
                    </a>{' '}
                    ({manifest.poolSummary.launchGasUsed} gas) ·{' '}
                    <a
                      href={`${manifest.explorerBase}/tx/${manifest.poolSummary.taxRouteTx}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Swap Tax Route Tx
                    </a>
                  </div>
                </div>

                <div style={{ overflowX: 'auto' }}>
                  <table>
                    <thead>
                      <tr>
                        <th>Ticket &amp; Pro-Rata</th>
                        <th>Vault Payouts</th>
                        <th>Status &amp; BscScan Proof</th>
                      </tr>
                    </thead>
                    <tbody>
                      {manifest.tickets.map((t) => (
                        <tr key={t.ticketId}>
                          <td>
                            <strong>#{t.ticketId} {t.label}</strong>
                            <div style={{ fontSize: 11.5, color: '#475569' }}>
                              Accepted {t.acceptedProRataBnb} · Refund {t.refundedExcessBnb} tBNB
                            </div>
                          </td>
                          <td>
                            <strong>{t.entitledTokens} CFLP</strong>
                            <div style={{ fontSize: 11.5, color: '#047857' }}>
                              + {t.entitledTaxBnb} tBNB tax
                            </div>
                          </td>
                          <td>
                            <div>
                              <a href={`${manifest.explorerBase}/tx/${t.commitTx}`} target="_blank" rel="noreferrer">Commit</a> ·{' '}
                              <a href={`${manifest.explorerBase}/tx/${t.revealTx}`} target="_blank" rel="noreferrer">Reveal</a>
                              {t.claimTx ? (
                                <>
                                  {' '}· <a href={`${manifest.explorerBase}/tx/${t.claimTx}`} target="_blank" rel="noreferrer">Relayed Claim</a>
                                </>
                              ) : (
                                <span> · Blinded Pending</span>
                              )}
                            </div>
                            <div style={{ fontSize: 11.5, fontFamily: 'var(--mono)', color: '#475569', marginTop: 2 }}>
                              {t.claimTx && t.blindedRecipient
                                ? `${shortHex(t.blindedRecipient, 8, 5)} holds ${t.onChainDeliveredTokens} CFLP + ${t.onChainDeliveredTaxBnb} tBNB`
                                : `Ticket #${t.ticketId} recipient hidden (leaf ${shortHex(t.blindedLeafHash, 8, 4)}) · ${
                                    liveRpc?.pendingTicketId === t.ticketId ? liveRpc.pendingTokens : t.entitledTokens
                                  } CFLP + ${
                                    liveRpc?.pendingTicketId === t.ticketId ? liveRpc.pendingTaxBnb : t.entitledTaxBnb
                                  } tBNB pending`}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>
        </div>
      </main>

      <section className="card">
        <div className="card-head">
          <h2>3. Flap Pool Launch (pl-v1) Disclosure, Portal Scope &amp; Privacy Bounds</h2>
          <span className="pill violet">0% Fee · Canonical IVaultSchemas &amp; LauncherHelper v1</span>
        </div>
        <div className="kv-grid">
          <div className="kv-k">Vault description()</div>
          <div className="kv-v">{manifest?.flapSpecCompliance.vaultDescription ?? 'Loading…'}</div>
          <div className="kv-k">Launcher JSON v1</div>
          <div className="kv-v">{manifest?.flapSpecCompliance.launcherDescription ?? 'Loading…'}</div>
          <div className="kv-k">Portal Testnet Scope</div>
          <div className="kv-v">
            Flap&apos;s official Portal (0x000042108465206185A077Edc3F3fd2b49060000) is deployed on both BSC Mainnet and BSC Testnet (97), while registering custom Vault/Launcher factories requires Flap Guardian allowlisting. This zero-cost hackathon proof deploys MockFlapDirectPortal to demonstrate single-launch-per-launcher enforcement, escrowed pool liquidity custody (poolAddress = portal contract, not a live PancakeSwap V2 pair), and native quote tax routing into CloakFlapVault.
          </div>
          <div className="kv-k">Privacy Threat Model</div>
          <div className="kv-v">
            Phase 1 enforces strict fixedDepositWei (0.002 tBNB, max 64 commits, unrevealed ghost commits slashed on both launch and failed raise, 7-day emergency abort escape hatch) hiding intended raise size and final recipient pre-claim. Unclaimed Ticket #3 keeps its plaintext recipient off-chain/hidden. Post-claim, ticketId links the revealed commit to the recipient for auditability and claimSecret appears in calldata (funds remain strictly bound to the committed recipient; full post-claim unlinkability requires a ZK-Merkle nullifier pool). Testnet demo relayer gas was funded by the ephemeral deployer to verify contract-side msg.sender independence; production uses an independently funded relayer.
          </div>
        </div>
      </section>
    </div>
  );
}
