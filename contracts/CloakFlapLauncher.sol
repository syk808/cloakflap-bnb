// SPDX-License-Identifier: MIT
pragma solidity >=0.8.24 <0.10.0;

import {
    ICloakFlapVaultHook,
    IFlapDirectPortal,
    ILauncherDescription
} from "./flap/FlapInterfaces.sol";

/// @title CloakFlapLauncher
/// @notice Confidential Fixed-Deposit Pool Launcher implementing Flap Pool Launch (`ILauncherDescription`).
///         - Strict Fixed-Deposit Tier (`msg.value == fixedDepositWei`) hides participation size in Phase 1.
///         - `MAX_COMMITS = 64` prevents block-gas O(N) finalization DoS.
///         - Distinguishes normal `raiseFailed` (unrevealed ghost commits STILL incur `noRevealSlashBps`
///           so filling all 64 slots with 0 reveals is never a free DoS!) from 7-day `emergencyAborted`
///           (`abortExpiredRaise` returns 100% deposits with 0% slash so funds can never trap).
///         - `description()` conforms strictly to Flap `LauncherHelper.toJson` v1 (all 10 canonical keys).
contract CloakFlapLauncher is ILauncherDescription {
    struct CommitOrder {
        address funder;
        bytes32 commitHash;
        uint256 depositWei;
        bytes32 blindedLeafHash;
        uint256 maxContributionWei;
        uint256 acceptedWei;
        uint256 ticketId;
        bool revealed;
        bool refundClaimed;
        bool slashSwept;
    }

    uint16 public constant BPS_DENOM = 10_000;
    uint16 public constant MAX_SLASH_BPS = 2000;
    uint256 public constant MAX_COMMITS = 64;
    uint64 public constant EMERGENCY_GRACE_PERIOD = 7 days;

    address public immutable hubPortal;
    address public immutable guardian;
    address public immutable vault;

    string public tokenName;
    string public tokenSymbol;
    uint256 public immutable totalSupply;
    uint256 public immutable poolTokens;
    uint256 public immutable vaultReserveTokens;
    uint256 public immutable minRaiseWei;
    uint256 public immutable targetRaiseWei;
    uint256 public immutable fixedDepositWei;
    uint64 public immutable commitEnd;
    uint64 public immutable revealEnd;
    uint16 public immutable noRevealSlashBps;

    uint256 public commitCount;
    uint256 public totalRevealedWei;
    uint256 public totalAcceptedWei;
    uint256 public pendingSlashWei;
    bool public launched;
    bool public raiseFailed;
    bool public emergencyAborted;
    address public launchedToken;
    uint256 private _locked = 1;

    mapping(uint256 => CommitOrder) public commits;

    event BlindedCommitSubmitted(
        uint256 indexed commitId,
        address indexed funder,
        bytes32 commitHash,
        uint256 fixedDepositWei
    );
    event BlindedCommitRevealed(
        uint256 indexed commitId,
        address indexed funder,
        bytes32 blindedLeafHash,
        uint256 maxContributionWei
    );
    event ConfidentialPoolLaunched(
        address indexed token,
        address indexed vault,
        uint256 totalAcceptedWei,
        uint256 revealedCount
    );
    event RaiseAbortedRefundEnabled(uint256 totalRevealedWei, uint256 minRaiseWei, string reason);
    event UnrevealedSlashAccounted(uint256 indexed commitId, address indexed funder, uint256 slashWei);
    event SlashSwept(address indexed destination, uint256 amountWei);
    event ExcessRefundClaimed(
        uint256 indexed commitId,
        address indexed funder,
        uint256 refundWei,
        uint256 slashedWei
    );

    error ReentrancyGuard();
    error InvalidConfig();
    error CommitWindowClosed();
    error MaxCommitsReached();
    error ExactFixedDepositRequired();
    error RevealWindowNotActive();
    error RevealStillOpen();
    error GracePeriodNotElapsed();
    error NotFunder();
    error AlreadyRevealed();
    error CommitmentMismatch();
    error InsufficientDeposit();
    error AlreadyFinalized();
    error NotFinalized();
    error AlreadyClaimed();
    error NothingToSweep();
    error TransferFailed();

    modifier nonReentrant() {
        if (_locked != 1) revert ReentrancyGuard();
        _locked = 2;
        _;
        _locked = 1;
    }

    constructor(
        address _hubPortal,
        address _guardian,
        address _vault,
        string memory _tokenName,
        string memory _tokenSymbol,
        uint256 _totalSupply,
        uint256 _poolTokens,
        uint256 _vaultReserveTokens,
        uint256 _minRaiseWei,
        uint256 _targetRaiseWei,
        uint256 _fixedDepositWei,
        uint64 _commitDurationSec,
        uint64 _revealDurationSec,
        uint16 _noRevealSlashBps
    ) {
        if (
            _hubPortal == address(0) ||
            _guardian == address(0) ||
            _vault == address(0) ||
            !_isSafeJsonString(_tokenName) ||
            !_isSafeJsonString(_tokenSymbol) ||
            _poolTokens == 0 ||
            _vaultReserveTokens == 0 ||
            _poolTokens + _vaultReserveTokens != _totalSupply ||
            _minRaiseWei == 0 ||
            _targetRaiseWei < _minRaiseWei ||
            _fixedDepositWei == 0 ||
            MAX_COMMITS * _fixedDepositWei < _minRaiseWei ||
            _commitDurationSec == 0 ||
            _revealDurationSec == 0 ||
            _noRevealSlashBps > MAX_SLASH_BPS
        ) {
            revert InvalidConfig();
        }
        hubPortal = _hubPortal;
        guardian = _guardian;
        vault = _vault;
        tokenName = _tokenName;
        tokenSymbol = _tokenSymbol;
        totalSupply = _totalSupply;
        poolTokens = _poolTokens;
        vaultReserveTokens = _vaultReserveTokens;
        minRaiseWei = _minRaiseWei;
        targetRaiseWei = _targetRaiseWei;
        fixedDepositWei = _fixedDepositWei;
        commitEnd = uint64(block.timestamp) + _commitDurationSec;
        revealEnd = commitEnd + _revealDurationSec;
        noRevealSlashBps = _noRevealSlashBps;
    }

    function computeCommitHash(
        address funder,
        bytes32 blindedLeafHash,
        uint256 maxContributionWei,
        bytes32 salt
    ) public view returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    "CloakFlap:Commit:v2",
                    block.chainid,
                    address(this),
                    funder,
                    blindedLeafHash,
                    maxContributionWei,
                    salt
                )
            );
    }

    function submitBlindedCommit(bytes32 commitHash) external payable nonReentrant returns (uint256 commitId) {
        if (block.timestamp >= commitEnd) revert CommitWindowClosed();
        if (commitCount >= MAX_COMMITS) revert MaxCommitsReached();
        if (commitHash == bytes32(0) || msg.value != fixedDepositWei) {
            revert ExactFixedDepositRequired();
        }

        commitId = ++commitCount;
        commits[commitId] = CommitOrder({
            funder: msg.sender,
            commitHash: commitHash,
            depositWei: msg.value,
            blindedLeafHash: bytes32(0),
            maxContributionWei: 0,
            acceptedWei: 0,
            ticketId: 0,
            revealed: false,
            refundClaimed: false,
            slashSwept: false
        });

        emit BlindedCommitSubmitted(commitId, msg.sender, commitHash, msg.value);
    }

    function revealCommit(
        uint256 commitId,
        bytes32 blindedLeafHash,
        uint256 maxContributionWei,
        bytes32 salt
    ) external nonReentrant {
        if (block.timestamp < commitEnd || block.timestamp >= revealEnd) {
            revert RevealWindowNotActive();
        }
        CommitOrder storage ord = commits[commitId];
        if (ord.funder != msg.sender) revert NotFunder();
        if (ord.revealed) revert AlreadyRevealed();
        if (blindedLeafHash == bytes32(0) || maxContributionWei == 0) revert InvalidConfig();
        if (maxContributionWei > ord.depositWei) revert InsufficientDeposit();

        bytes32 expected = computeCommitHash(msg.sender, blindedLeafHash, maxContributionWei, salt);
        if (expected != ord.commitHash) revert CommitmentMismatch();

        ord.revealed = true;
        ord.blindedLeafHash = blindedLeafHash;
        ord.maxContributionWei = maxContributionWei;
        totalRevealedWei += maxContributionWei;

        emit BlindedCommitRevealed(commitId, msg.sender, blindedLeafHash, maxContributionWei);
    }

    function finalizeAndLaunchPool() external nonReentrant {
        if (block.timestamp < revealEnd) revert RevealStillOpen();
        if (launched || raiseFailed || emergencyAborted) revert AlreadyFinalized();

        if (totalRevealedWei < minRaiseWei) {
            raiseFailed = true;
            emit RaiseAbortedRefundEnabled(totalRevealedWei, minRaiseWei, "Below minimum raise");
            return;
        }

        uint256 count = commitCount;
        uint256[] memory acceptedByIdx = new uint256[](count + 1);
        uint256 acceptedSum = 0;
        uint256 revealedOrders = 0;
        bool oversubscribed = totalRevealedWei > targetRaiseWei;

        // Pass 1: Compute pro-rata allocations BEFORE mutating vault state so rounding below minRaiseWei
        // aborts cleanly with zero dirty tickets registered in vault.
        for (uint256 i = 1; i <= count; i++) {
            CommitOrder storage ord = commits[i];
            if (!ord.revealed) continue;
            revealedOrders += 1;

            uint256 accepted = oversubscribed
                ? (ord.maxContributionWei * targetRaiseWei) / totalRevealedWei
                : ord.maxContributionWei;
            acceptedByIdx[i] = accepted;
            acceptedSum += accepted;
        }

        if (acceptedSum < minRaiseWei) {
            raiseFailed = true;
            emit RaiseAbortedRefundEnabled(acceptedSum, minRaiseWei, "Accepted sum below minimum raise");
            return;
        }

        // Pass 2: Register pre-claim blinded tickets into CloakFlapVault
        for (uint256 i = 1; i <= count; i++) {
            uint256 accepted = acceptedByIdx[i];
            if (accepted == 0) continue;
            CommitOrder storage ord = commits[i];
            ord.acceptedWei = accepted;
            uint256 tid = ICloakFlapVaultHook(vault).registerBlindedTicket(
                ord.blindedLeafHash,
                accepted
            );
            ord.ticketId = tid;
        }

        totalAcceptedWei = acceptedSum;
        launched = true;

        (address token, ) = IFlapDirectPortal(hubPortal).launchDirectPool{value: acceptedSum}(
            tokenName,
            tokenSymbol,
            totalSupply,
            poolTokens,
            vaultReserveTokens,
            vault
        );
        launchedToken = token;

        emit ConfidentialPoolLaunched(token, vault, acceptedSum, revealedOrders);
    }

    /// @notice Escape hatch if launch is never finalized within 7 days after revealEnd.
    ///         Returns 100% of deposits with 0% slash so user funds can never trap permanently.
    function abortExpiredRaise() external nonReentrant {
        if (launched || raiseFailed || emergencyAborted) revert AlreadyFinalized();
        if (block.timestamp < revealEnd + EMERGENCY_GRACE_PERIOD) revert GracePeriodNotElapsed();
        emergencyAborted = true;
        emit RaiseAbortedRefundEnabled(totalRevealedWei, minRaiseWei, "Emergency grace period elapsed");
    }

    function claimExcessRefund(uint256 commitId) external nonReentrant {
        if (!launched && !raiseFailed && !emergencyAborted) revert NotFinalized();
        CommitOrder storage ord = commits[commitId];
        if (ord.funder != msg.sender) revert NotFunder();
        if (ord.refundClaimed) revert AlreadyClaimed();

        uint256 refundWei;
        uint256 slashedWei = 0;

        if (emergencyAborted) {
            // 7-day emergency abort: 100% full refund, zero slash
            refundWei = ord.depositWei;
        } else if (ord.revealed) {
            // Honest revealed contributors: 100% refund if raiseFailed, excess deposit if launched
            refundWei = raiseFailed ? ord.depositWei : (ord.depositWei - ord.acceptedWei);
        } else {
            // Unrevealed ghost commits incur noRevealSlashBps whether launched OR raiseFailed (blocks free 64-slot DoS!)
            uint256 slashAmt = (ord.depositWei * noRevealSlashBps) / BPS_DENOM;
            refundWei = ord.depositWei - slashAmt;
            slashedWei = slashAmt;
            if (!ord.slashSwept) {
                ord.slashSwept = true;
                pendingSlashWei += slashAmt;
            }
        }

        ord.refundClaimed = true;
        if (refundWei > 0) {
            (bool ok, ) = payable(msg.sender).call{value: refundWei}("");
            if (!ok) revert TransferFailed();
        }

        emit ExcessRefundClaimed(commitId, msg.sender, refundWei, slashedWei);
    }

    /// @notice Permissionlessly accounts slash penalty on abandoned unrevealed ghost commits
    ///         (active on both `launched` and `raiseFailed`, disabled on 7-day `emergencyAborted`).
    function accountUnrevealedSlash(uint256 commitId) external nonReentrant {
        if (!launched && !raiseFailed) revert NotFinalized();
        CommitOrder storage ord = commits[commitId];
        if (ord.funder == address(0) || ord.revealed || ord.slashSwept) revert NothingToSweep();
        uint256 slashAmt = (ord.depositWei * noRevealSlashBps) / BPS_DENOM;
        ord.slashSwept = true;
        if (slashAmt > 0) {
            pendingSlashWei += slashAmt;
            emit UnrevealedSlashAccounted(commitId, ord.funder, slashAmt);
        }
    }

    /// @notice Permissionless sweep of accrued unrevealed slash penalties to immutable destination:
    ///         `vault` (accrues pro-rata to honest ticket holders) when launched, or `guardian` when raiseFailed.
    function sweepSlash() external nonReentrant {
        if (!launched && !raiseFailed) revert NotFinalized();
        uint256 amt = pendingSlashWei;
        if (amt == 0) revert NothingToSweep();
        pendingSlashWei = 0;
        address dest = launched ? vault : guardian;
        (bool ok, ) = payable(dest).call{value: amt}("");
        if (!ok) revert TransferFailed();
        emit SlashSwept(dest, amt);
    }

    /// @inheritdoc ILauncherDescription
    /// @dev Strictly follows Flap `LauncherHelper.toJson` v1 (all 10 canonical keys).
    function description() external view override returns (string memory) {
        uint256 ratioWad = (poolTokens * 1e18) / totalSupply;
        string memory head = string.concat(
            '{"v":1,"name":"',
            tokenName,
            '","symbol":"',
            tokenSymbol,
            '","quoteToken":"0x0000000000000000000000000000000000000000","targetRaise":"',
            _uintToString(targetRaiseWei),
            '","poolTokenRatio":"',
            _uintToString(ratioWad)
        );
        return
            string.concat(
                head,
                '","titleZh":"CloakFlap \\u9690\\u79c1\\u6c60\\u53d1\\u5c04\\u5668","titleEn":"CloakFlap Confidential Pool Launch","summaryZh":"\\u56fa\\u5b9a\\u4fdd\\u8bc1\\u91d1\\u76f2\\u627f\\u8bfa\\u52df\\u8d44\\uff0c\\u539f\\u5b50\\u53d1\\u5c04\\u5e76\\u63a5\\u5165\\u9886\\u53d6\\u524d\\u76f2\\u5316\\u7a0e\\u8d39\\u91d1\\u5e93","summaryEn":"Strict fixed-deposit blinded-commit raise with atomic launch and pre-claim blinded relayer-isolated tax vault"}'
            );
    }

    function _isSafeJsonString(string memory s) internal pure returns (bool) {
        bytes memory b = bytes(s);
        if (b.length == 0 || b.length > 64) return false;
        for (uint256 i = 0; i < b.length; i++) {
            uint8 c = uint8(b[i]);
            if (c < 0x20 || c == 0x22 || c == 0x5c) return false; // reject control chars, `"`, `\`
        }
        return true;
    }

    function _uintToString(uint256 value) internal pure returns (string memory) {
        if (value == 0) return "0";
        uint256 temp = value;
        uint256 digits;
        while (temp != 0) {
            digits++;
            temp /= 10;
        }
        bytes memory buffer = new bytes(digits);
        while (value != 0) {
            digits -= 1;
            buffer[digits] = bytes1(uint8(48 + (value % 10)));
            value /= 10;
        }
        return string(buffer);
    }
}
