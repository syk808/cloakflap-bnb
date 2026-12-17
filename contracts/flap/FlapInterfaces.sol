// SPDX-License-Identifier: MIT
pragma solidity >=0.8.24 <0.10.0;

/// @notice Flap Pool Launch canonical interfaces strictly aligned with
///         flap-sh/FlapPoolLaunchVaultExample (src/flap/IVaultSchemas.sol,
///         src/flap/ILaunchVaultSpec.sol, src/flap/ILauncher.sol).

struct FieldDescriptor {
    string name;
    string fieldType;
    string description;
    uint8 decimals;
}

struct ApproveAction {
    string tokenType;
    string amountFieldName;
}

struct VaultMethodSchema {
    string name;
    string description;
    FieldDescriptor[] inputs;
    FieldDescriptor[] outputs;
    ApproveAction[] approvals;
    bool isInputArray;
    bool isOutputArray;
    bool isWriteMethod;
}

struct VaultUISchema {
    string vaultType;
    string description;
    VaultMethodSchema[] methods;
}

interface IDirectLaunchVault {
    function description() external view returns (string memory);
    function vaultUISchema() external pure returns (VaultUISchema memory);
}

interface ILauncherDescription {
    function description() external view returns (string memory);
}

interface IFlapDirectPortal {
    function launchDirectPool(
        string calldata name,
        string calldata symbol,
        uint256 totalSupply,
        uint256 poolTokens,
        uint256 vaultReserveTokens,
        address vault
    ) external payable returns (address token, address poolAddress);
}

interface ICloakFlapVaultHook {
    function registerBlindedTicket(bytes32 blindedLeafHash, uint256 shares) external returns (uint256 ticketId);
    function onPoolLaunched(address token, uint256 reservedTokens) external;
}
