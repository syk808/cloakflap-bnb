# CloakFlap — Confidential Fixed-Deposit Pool Launcher & Pre-Claim Blinded Relayer Tax Vault on BNB Chain

**BNB Privacy Hackathon · Flap Track (`Privacy-Powered Token Launches`)**

CloakFlap brings **strict fixed-deposit blinded-commit fundraising**, **gas-war-free pro-rata atomic launching**, and a **Flap `pl-v1` `IDirectLaunchVault` (`IVaultSchemas`) for pre-claim blinded recipient & relayer-isolated delivery of reserved tokens + routed quote tax revenue** to BNB Smart Chain.

- **Live Interactive Studio & BSC Testnet Verifier**: https://syk808.github.io/cloakflap-bnb/
- **BSC Testnet `CloakFlapVault` (`IDirectLaunchVault` / `IVaultSchemas`)**: [`0xe7ca60057d4007142d546cd91fd8093d28f55ef9`](https://testnet.bscscan.com/address/0xe7ca60057d4007142d546cd91fd8093d28f55ef9)
- **BSC Testnet `CloakFlapLauncher` (`ILauncherDescription` v1 JSON)**: [`0x3d394ebd20e8bde38fca1fba8bf102328279d7f2`](https://testnet.bscscan.com/address/0x3d394ebd20e8bde38fca1fba8bf102328279d7f2)
- **BSC Testnet `MockFlapDirectPortal` (Testnet Harness)**: [`0xc677f0c6f1aafed94b8268c7e93709ac1bbe6441`](https://testnet.bscscan.com/address/0xc677f0c6f1aafed94b8268c7e93709ac1bbe6441)
- **Launched Token (`$CFLP`)**: [`0x1501c074967B2B43A2fC5f79e4FC0F2264cB976F`](https://testnet.bscscan.com/address/0x1501c074967B2B43A2fC5f79e4FC0F2264cB976F)
- **Isolated Claim Relayer EOA**: [`0x1e95839d309DF803adD83a6861DF5A2F7e77b6Ed`](https://testnet.bscscan.com/address/0x1e95839d309DF803adD83a6861DF5A2F7e77b6Ed)

---

## Architecture (Official Flap Pool Launch `pl-v1` Fidelity)

1. **`CloakFlapVault.sol` (`IDirectLaunchVault` + Official `IVaultSchemas.sol`)**
   - Strictly implements `flap-sh/FlapPoolLaunchVaultExample` `IVaultSchemas` (`VaultUISchema(vaultType, description, VaultMethodSchema[])` with exact 8-field `VaultMethodSchema` including `approvals`, `isInputArray`, `isOutputArray`, `isWriteMethod`, and empty `outputs` on write method `claimToBlindedRecipient`).
   - `description()` explicitly discloses `0% guardian/protocol fee`; 100% of reserved launch tokens and 100% of routed quote tax revenue go pro-rata to registered presale tickets.
   - Pre-claim blinded recipient hash (`keccak256("CloakFlap:Leaf:v2", chainId, vault, recipient, claimSecret)`) keeps final recipients hidden before delivery and lets any third-party relayer trigger claims gaslessly.

2. **`CloakFlapLauncher.sol` (`ILauncherDescription` + Canonical `LauncherHelper.toJson` v1)**
   - Implements all 10 canonical `LauncherHelper.toJson` v1 JSON keys (`v`, `name`, `symbol`, `quoteToken`, `targetRaise`, `poolTokenRatio`, `titleZh`, `titleEn`, `summaryZh`, `summaryEn`) with strict constructor character guards rejecting `"`, `\`, and control chars.
   - **Strict Fixed-Deposit Blinded Raise (`msg.value == fixedDepositWei`)**: Masks intended raise size and final recipient during Phase 1; `MAX_COMMITS = 64` bounds finalization gas; constructor enforces `MAX_COMMITS * fixedDepositWei >= minRaiseWei`.
   - **Anti-Ghost-DoS Slashing vs Emergency Escape Hatch**: Unrevealed ghost commits incur `noRevealSlashBps` on BOTH successful launch (permissionlessly swept to `vault` for honest holders) AND `raiseFailed` (permissionlessly swept to `guardian`), eliminating zero-cost 64-slot DoS; meanwhile honest revealed contributors always receive 100% refunds on `raiseFailed`, and a 7-day `abortExpiredRaise()` (`emergencyAborted`) guarantees funds can never trap permanently (100% refund, 0% slash).

3. **Real In-Process Solidity EVM Test Suite (`6/6 PASS`)**
   - `test/cloakflap.test.ts` runs 2 pure TS math/hash tests + 4 real `@ethereumjs/vm` Solidity EVM suites verifying official `vaultUISchema()` ABI decoding, 10-key `LauncherHelper` JSON, full launch + forged proof revert + relayer claim + Wave 2 incremental tax claim + `ExcessRefundClaimed` slash reporting, `raiseFailed` ghost slashing vs honest 100% refund, and 7-day `abortExpiredRaise` escape hatch.

---

## Live BSC Testnet (`chainId 97`) v2 Verification Ledger

| Milestone | On-Chain Evidence | BscScan Testnet |
|---|---|---|
| **`CloakFlapVault` v2 (`6,514` B)** | `0xe7ca60057d4007142d546cd91fd8093d28f55ef9` (`vaultUISchema()` verified) | [Deploy Tx](https://testnet.bscscan.com/tx/0xb0488d342cc19362e88a64efac364aacc9d64d1877cd5425b4c341fc80353203) |
| **`CloakFlapLauncher` v2 (`8,448` B)** | `0x3d394ebd20e8bde38fca1fba8bf102328279d7f2` (`10`-key JSON v1 verified) | [Deploy Tx](https://testnet.bscscan.com/tx/0xf23b2bf3df7c98e682e35fd56eabae65ed8131c45614eab969501d0277e46b4d) |
| **1-Tx Atomic Pool Launch (`$CFLP`)** | `750,000 CFLP` Portal Escrow + `250,000 CFLP` Vault (`1,114,278` gas) | [Launch Tx](https://testnet.bscscan.com/tx/0x958a28313ee890d6cfa886aba16de48f22758bab90836b5c036de32f19ffe99d) |
| **Simulated Swap Quote Tax Route** | `0.001 tBNB` routed directly to `CloakFlapVault` | [Tax Route Tx](https://testnet.bscscan.com/tx/0x113fa11c51324acf84c0bc1620d073e42ba03d44043a6e93cceb7628d2257ac6) |
| **Negative Control (Forged Secret)** | `claimToBlindedRecipient` reverted with `InvalidBlindedProof` (`0xce79cbb3`) | Verified live on BSC 97 |
| **Relayer-Isolated Deliveries (`0x1e95…b6Ed`)** | `#1`: `125k CFLP + 0.0005 tBNB` · `#2`: `62.5k CFLP + 0.00025 tBNB` · `#3`: Blinded Pending (recipient not leaked) | [Claim #1](https://testnet.bscscan.com/tx/0x01d820c917c874cc319c3f488670941101c0d192227c2f561f57e25e099aff64) · [Claim #2](https://testnet.bscscan.com/tx/0x80d50bbc03e9d200d032929e341caa02b69d7784f5d18276c1c90e37c8456a79) |

---

## Honest Portal & Privacy Scope Disclosure

- **Official Flap Portal vs Testnet Harness**: Flap's official Pool Launch Portal (`0x000042108465206185A077Edc3F3fd2b49060000`) is deployed on **both** BSC Mainnet and BSC Testnet (97) (`2,787`-byte EIP-1967 proxy), while registering custom `IDirectLaunchVaultFactory` / `ILauncherFactory` implementations requires Flap Guardian allowlisting. This zero-cost hackathon prototype self-deploys `MockFlapDirectPortal` on BSC Testnet (97) to demonstrate single-launch-per-launcher enforcement, escrowed liquidity custody (`poolAddress = address(this)`, rather than creating a live PancakeSwap V2 pair), and native quote tax routing into `CloakFlapVault`.
- **Pre-Claim Blinded Privacy Bounds**: Exact contribution sizes and final recipients stay hidden during Phase 1 behind `fixedDepositWei` + `commitHash`; unclaimed recipients stay hidden off-chain behind `blindedLeafHash` (Ticket #3's plaintext recipient is intentionally withheld from `flap-manifest.json`). Post-claim, `ticketId` links the revealed commit to the recipient for public auditability, and `claimSecret` appears in calldata (funds remain strictly bound to the committed recipient address, though anyone may trigger subsequent tax pulls to that same address). Full post-claim unlinkability requires a ZK-Merkle nullifier pool.
- **Testnet Relayer Funding Disclosure**: In `scripts/deployAndProve.ts`, the ephemeral testnet deployer funded the separate Relayer EOA (`0x1e95…b6Ed`) with gas to prove contract-side `msg.sender != funder != recipient` relayer independence at zero cost; production deployments use an independently funded relayer/paymaster.

---

## Quickstart

```bash
npm ci
npm run compile
npm run typecheck
npm test
npm run build
```

License: **MIT**
