// SPDX-License-Identifier: MIT
pragma solidity >=0.8.24 <0.10.0;

import {
    ApproveAction,
    FieldDescriptor,
    ICloakFlapVaultHook,
    IDirectLaunchVault,
    VaultMethodSchema,
    VaultUISchema
} from "./flap/FlapInterfaces.sol";

interface IERC20Transfer {
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @title CloakFlapVault
/// @notice Flap Pool Launch (pl-v1) Pre-Claim Blinded Reserve & Quote Tax Revenue Vault.
///         - Implements official `IDirectLaunchVault` (`description()` + canonical `IVaultSchemas` `vaultUISchema()`).
///         - Holds reserved launch tokens AND ongoing routed quote tax revenue (`receive()`).
///         - Keeps recipient addresses hidden behind domain-bound `blindedLeafHash` before claim,
///           and allows any third-party relayer to deliver reserved tokens + pro-rata quote tax
///           revenue so the recipient starts gasless.
///         - Honest scope: once `claimToBlindedRecipient` executes, `ticketId` links the revealed
///           commit to the claimed recipient for public auditability, and `claimSecret` becomes
///           visible in calldata (funds remain strictly bound to the committed recipient address).
contract CloakFlapVault is IDirectLaunchVault, ICloakFlapVaultHook {
    struct BlindedTicket {
        bytes32 blindedLeafHash;
        uint256 shares;
        bool tokensClaimed;
        uint256 claimedRevenueWei;
    }

    address public immutable hubPortal;
    address public immutable guardian;
    address public launcher;

    address public launchToken;
    uint256 public totalReservedTokens;
    uint256 public totalShares;
    uint256 public totalReceivedRevenueWei;
    uint256 public totalClaimedTokens;
    uint256 public totalClaimedRevenueWei;
    uint256 public nextTicketId = 1;
    bool public poolLaunched;
    uint256 private _locked = 1;

    mapping(uint256 => BlindedTicket) public tickets;

    event LauncherBound(address indexed launcher);
    event BlindedTicketRegistered(uint256 indexed ticketId, bytes32 indexed blindedLeafHash, uint256 shares);
    event PoolLaunchFinalized(address indexed token, uint256 reservedTokens, uint256 totalShares);
    event QuoteRevenueReceived(address indexed from, uint256 amountWei, uint256 newTotalRevenueWei);
    event BlindedClaimExecuted(
        uint256 indexed ticketId,
        address indexed recipient,
        uint256 tokensPaid,
        uint256 revenuePaidWei
    );

    error ReentrancyGuard();
    error OnlyHub();
    error OnlyGuardian();
    error OnlyLauncher();
    error InvalidAddress();
    error AlreadyConfigured();
    error PoolNotLaunched();
    error InvalidBlindedProof();
    error NothingClaimable();
    error TransferFailed();

    modifier nonReentrant() {
        if (_locked != 1) revert ReentrancyGuard();
        _locked = 2;
        _;
        _locked = 1;
    }

    modifier onlyHub() {
        if (msg.sender != hubPortal) revert OnlyHub();
        _;
    }

    modifier onlyGuardian() {
        if (msg.sender != guardian) revert OnlyGuardian();
        _;
    }

    modifier onlyLauncher() {
        if (msg.sender != launcher) revert OnlyLauncher();
        _;
    }

    constructor(address _hubPortal, address _guardian) {
        if (_hubPortal == address(0) || _guardian == address(0)) revert InvalidAddress();
        hubPortal = _hubPortal;
        guardian = _guardian;
    }

    /// @notice One-time binding of the paired CloakFlapLauncher by Guardian.
    function bindLauncher(address _launcher) external onlyGuardian {
        if (_launcher == address(0)) revert InvalidAddress();
        if (launcher != address(0)) revert AlreadyConfigured();
        launcher = _launcher;
        emit LauncherBound(_launcher);
    }

    function computeBlindedLeafHash(
        address recipient,
        bytes32 claimSecret
    ) public view returns (bytes32) {
        return
            keccak256(
                abi.encode("CloakFlap:Leaf:v2", block.chainid, address(this), recipient, claimSecret)
            );
    }

    function registerBlindedTicket(
        bytes32 blindedLeafHash,
        uint256 shares
    ) external override onlyLauncher returns (uint256 ticketId) {
        if (poolLaunched) revert AlreadyConfigured();
        if (blindedLeafHash == bytes32(0) || shares == 0) revert InvalidBlindedProof();
        ticketId = nextTicketId++;
        tickets[ticketId] = BlindedTicket({
            blindedLeafHash: blindedLeafHash,
            shares: shares,
            tokensClaimed: false,
            claimedRevenueWei: 0
        });
        totalShares += shares;
        emit BlindedTicketRegistered(ticketId, blindedLeafHash, shares);
    }

    function onPoolLaunched(address token, uint256 reservedTokens) external override onlyHub {
        if (poolLaunched) revert AlreadyConfigured();
        if (token == address(0) || totalShares == 0) revert InvalidAddress();
        if (IERC20Transfer(token).balanceOf(address(this)) < reservedTokens) revert TransferFailed();
        launchToken = token;
        totalReservedTokens = reservedTokens;
        poolLaunched = true;
        emit PoolLaunchFinalized(token, reservedTokens, totalShares);
    }

    receive() external payable {
        if (msg.value > 0) {
            totalReceivedRevenueWei += msg.value;
            emit QuoteRevenueReceived(msg.sender, msg.value, totalReceivedRevenueWei);
        }
    }

    /// @notice Claim reserved tokens (once) and pro-rata quote tax revenue (repeatable as tax accrues)
    ///         to the pre-committed blinded recipient; callable by holder or any third-party relayer.
    function claimToBlindedRecipient(
        uint256 ticketId,
        address recipient,
        bytes32 claimSecret
    ) external nonReentrant returns (uint256 tokensPaid, uint256 revenuePaidWei) {
        if (!poolLaunched) revert PoolNotLaunched();
        if (recipient == address(0)) revert InvalidAddress();

        BlindedTicket storage t = tickets[ticketId];
        if (t.shares == 0) revert InvalidBlindedProof();
        if (computeBlindedLeafHash(recipient, claimSecret) != t.blindedLeafHash) {
            revert InvalidBlindedProof();
        }

        if (!t.tokensClaimed && totalReservedTokens > 0) {
            tokensPaid = (totalReservedTokens * t.shares) / totalShares;
            t.tokensClaimed = true;
            totalClaimedTokens += tokensPaid;
        }

        uint256 entitledRev = (totalReceivedRevenueWei * t.shares) / totalShares;
        if (entitledRev > t.claimedRevenueWei) {
            revenuePaidWei = entitledRev - t.claimedRevenueWei;
            t.claimedRevenueWei = entitledRev;
            totalClaimedRevenueWei += revenuePaidWei;
        }

        if (tokensPaid == 0 && revenuePaidWei == 0) revert NothingClaimable();

        if (tokensPaid > 0) {
            bool ok = IERC20Transfer(launchToken).transfer(recipient, tokensPaid);
            if (!ok) revert TransferFailed();
        }
        if (revenuePaidWei > 0) {
            (bool rOk, ) = payable(recipient).call{value: revenuePaidWei}("");
            if (!rOk) revert TransferFailed();
        }

        emit BlindedClaimExecuted(ticketId, recipient, tokensPaid, revenuePaidWei);
    }

    function claimableForTicket(
        uint256 ticketId
    ) external view returns (uint256 claimableTokens, uint256 claimableRevenueWei) {
        if (!poolLaunched || totalShares == 0) return (0, 0);
        BlindedTicket storage t = tickets[ticketId];
        if (t.shares == 0) return (0, 0);
        if (!t.tokensClaimed) {
            claimableTokens = (totalReservedTokens * t.shares) / totalShares;
        }
        uint256 entitledRev = (totalReceivedRevenueWei * t.shares) / totalShares;
        if (entitledRev > t.claimedRevenueWei) {
            claimableRevenueWei = entitledRev - t.claimedRevenueWei;
        }
    }

    /// @inheritdoc IDirectLaunchVault
    function description() external pure override returns (string memory) {
        return
            "CloakFlap Pre-Claim Blinded Vault (pl-v1): 0% guardian/protocol fee; 100% of reserved launch tokens and 100% of routed quote tax revenue belong pro-rata to registered presale ticket holders, deliverable via third-party relayer to pre-committed blinded recipients (auditable via ticketId post-claim).";
    }

    /// @inheritdoc IDirectLaunchVault
    /// @dev Strictly follows flap-sh/FlapPoolLaunchVaultExample IVaultSchemas.sol (VaultUISchema + VaultMethodSchema).
    function vaultUISchema() external pure override returns (VaultUISchema memory schema) {
        schema.vaultType = "CloakFlapBlindedVault";
        schema.description =
            "0% fee pro-rata reserve & quote tax vault with pre-claim blinded recipient commitments and relayer-isolated delivery.";
        schema.methods = new VaultMethodSchema[](2);

        FieldDescriptor[] memory in1 = new FieldDescriptor[](3);
        in1[0] = FieldDescriptor("ticketId", "uint256", "Registered blinded ticket ID", 0);
        in1[1] = FieldDescriptor("recipient", "address", "Pre-committed blinded recipient address", 0);
        in1[2] = FieldDescriptor("claimSecret", "bytes32", "Secret preimage opening blindedLeafHash", 0);
        FieldDescriptor[] memory out1 = new FieldDescriptor[](0); // Official IVaultSchemas: empty for write methods
        ApproveAction[] memory app1 = new ApproveAction[](0);
        schema.methods[0] = VaultMethodSchema({
            name: "claimToBlindedRecipient",
            description: "Deliver reserved tokens and accrued pro-rata quote tax to the pre-committed blinded recipient (callable by holder or relayer)",
            inputs: in1,
            outputs: out1,
            approvals: app1,
            isInputArray: false,
            isOutputArray: false,
            isWriteMethod: true
        });

        FieldDescriptor[] memory in2 = new FieldDescriptor[](1);
        in2[0] = FieldDescriptor("ticketId", "uint256", "Registered blinded ticket ID", 0);
        FieldDescriptor[] memory out2 = new FieldDescriptor[](2);
        out2[0] = FieldDescriptor("claimableTokens", "uint256", "Unclaimed reserved launch tokens", 18);
        out2[1] = FieldDescriptor("claimableRevenueWei", "uint256", "Unclaimed pro-rata BNB quote tax", 18);
        ApproveAction[] memory app2 = new ApproveAction[](0);
        schema.methods[1] = VaultMethodSchema({
            name: "claimableForTicket",
            description: "Inspect pending reserved tokens and quote tax revenue for a ticket",
            inputs: in2,
            outputs: out2,
            approvals: app2,
            isInputArray: false,
            isOutputArray: false,
            isWriteMethod: false
        });
    }
}
