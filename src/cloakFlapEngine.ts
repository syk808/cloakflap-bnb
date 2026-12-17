import { bytesToHex, encodeAbiParameters, keccak256, parseAbiParameters, type Address, type Hex } from 'viem';

const LEAF_PARAMS = parseAbiParameters('string, uint256, address, address, bytes32');
const COMMIT_PARAMS = parseAbiParameters('string, uint256, address, address, bytes32, uint256, bytes32');

export function randomBytes32(): Hex {
  const buf = new Uint8Array(32);
  globalThis.crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

export function computeBlindedLeafHash(params: {
  chainId: bigint;
  vault: Address;
  recipient: Address;
  claimSecret: Hex;
}): Hex {
  return keccak256(
    encodeAbiParameters(LEAF_PARAMS, [
      'CloakFlap:Leaf:v2',
      params.chainId,
      params.vault,
      params.recipient,
      params.claimSecret,
    ]),
  );
}

export function computeBlindedCommitHash(params: {
  chainId: bigint;
  launcher: Address;
  funder: Address;
  blindedLeafHash: Hex;
  maxContributionWei: bigint;
  salt: Hex;
}): Hex {
  return keccak256(
    encodeAbiParameters(COMMIT_PARAMS, [
      'CloakFlap:Commit:v2',
      params.chainId,
      params.launcher,
      params.funder,
      params.blindedLeafHash,
      params.maxContributionWei,
      params.salt,
    ]),
  );
}

export interface ContributorInput {
  id: number;
  label: string;
  depositWei: bigint;
  maxContributionWei: bigint;
}

export interface ProRataResult {
  totalRevealedWei: bigint;
  totalAcceptedWei: bigint;
  oversubscribed: boolean;
  allocations: Array<
    ContributorInput & {
      acceptedWei: bigint;
      refundWei: bigint;
      reservedTokens: bigint;
      taxRevenueWei: bigint;
    }
  >;
}

/**
 * Mirrors CloakFlapLauncher.finalizeAndLaunchPool() and CloakFlapVault.claimToBlindedRecipient() math.
 */
export function simulateConfidentialPoolLaunch(params: {
  targetRaiseWei: bigint;
  vaultReserveTokens: bigint;
  simulatedSwapTaxWei: bigint;
  contributors: ContributorInput[];
}): ProRataResult {
  const totalRevealedWei = params.contributors.reduce((acc, c) => acc + c.maxContributionWei, 0n);
  const oversubscribed = totalRevealedWei > params.targetRaiseWei;

  const acceptedList = params.contributors.map((c) => {
    const acceptedWei =
      totalRevealedWei === 0n
        ? 0n
        : oversubscribed
          ? (c.maxContributionWei * params.targetRaiseWei) / totalRevealedWei
          : c.maxContributionWei;
    return { ...c, acceptedWei };
  });

  const totalAcceptedWei = acceptedList.reduce((acc, c) => acc + c.acceptedWei, 0n);

  const allocations = acceptedList.map((c) => ({
    ...c,
    refundWei: c.depositWei - c.acceptedWei,
    reservedTokens:
      totalAcceptedWei > 0n ? (params.vaultReserveTokens * c.acceptedWei) / totalAcceptedWei : 0n,
    taxRevenueWei:
      totalAcceptedWei > 0n ? (params.simulatedSwapTaxWei * c.acceptedWei) / totalAcceptedWei : 0n,
  }));

  return { totalRevealedWei, totalAcceptedWei, oversubscribed, allocations };
}
