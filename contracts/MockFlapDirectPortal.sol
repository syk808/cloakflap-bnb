// SPDX-License-Identifier: MIT
pragma solidity >=0.8.24 <0.10.0;

import {ICloakFlapVaultHook, IFlapDirectPortal} from "./flap/FlapInterfaces.sol";

/// @title FlapDirectToken
/// @notice Clean 18-decimal ERC-20 token minted directly into Portal liquidity escrow + Vault reserve.
contract FlapDirectToken {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public immutable totalSupply;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    error ZeroAddress();
    error InsufficientBalance();
    error InsufficientAllowance();

    constructor(
        string memory _name,
        string memory _symbol,
        uint256 _poolTokens,
        address _poolHolder,
        uint256 _vaultReserveTokens,
        address _vault
    ) {
        if (_poolHolder == address(0) || _vault == address(0)) revert ZeroAddress();
        name = _name;
        symbol = _symbol;
        totalSupply = _poolTokens + _vaultReserveTokens;
        if (_poolTokens > 0) {
            balanceOf[_poolHolder] = _poolTokens;
            emit Transfer(address(0), _poolHolder, _poolTokens);
        }
        if (_vaultReserveTokens > 0) {
            balanceOf[_vault] = _vaultReserveTokens;
            emit Transfer(address(0), _vault, _vaultReserveTokens);
        }
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        if (spender == address(0)) revert ZeroAddress();
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        return _transfer(msg.sender, to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed < amount) revert InsufficientAllowance();
        unchecked {
            allowance[from][msg.sender] = allowed - amount;
        }
        return _transfer(from, to, amount);
    }

    function _transfer(address from, address to, uint256 amount) internal returns (bool) {
        if (to == address(0)) revert ZeroAddress();
        uint256 bal = balanceOf[from];
        if (bal < amount) revert InsufficientBalance();
        unchecked {
            balanceOf[from] = bal - amount;
            balanceOf[to] += amount;
        }
        emit Transfer(from, to, amount);
        return true;
    }
}

/// @title MockFlapDirectPortal
/// @notice Self-deployed BSC Testnet harness mimicking Flap Pool Launch Portal semantics.
///         Note: Flap's official Portal (0x000042108465206185A077Edc3F3fd2b49060000) is deployed on
///         both BSC Mainnet and BSC Testnet (97), but registering custom Vault/Launcher factories
///         requires Flap Guardian allowlisting. This zero-cost hackathon harness reproduces
///         single-launch-per-launcher provenance, escrowed liquidity custody (`poolAddress = address(this)`,
///         rather than deploying a live PancakeSwap V2 pair), and native quote tax routing into CloakFlapVault.
contract MockFlapDirectPortal is IFlapDirectPortal {
    struct PoolRecord {
        address launcher;
        address token;
        address vault;
        uint256 seededQuoteWei;
        uint256 seededPoolTokens;
        uint256 vaultReserveTokens;
        uint256 routedTaxWei;
        uint64 launchedAt;
    }

    mapping(address => bool) public launcherAlreadyLaunched;
    mapping(address => PoolRecord) public poolsByToken;

    event FlapDirectPoolLaunched(
        address indexed launcher,
        address indexed token,
        address indexed vault,
        uint256 seededQuoteWei,
        uint256 poolTokens,
        uint256 vaultReserveTokens
    );
    event PoolTaxRevenueRouted(address indexed token, address indexed vault, uint256 quoteTaxWei);

    error LauncherAlreadyLaunched();
    error InvalidLaunchParams();
    error UnknownPool();
    error TransferFailed();

    function launchDirectPool(
        string calldata name,
        string calldata symbol,
        uint256 totalSupply,
        uint256 poolTokens,
        uint256 vaultReserveTokens,
        address vault
    ) external payable override returns (address token, address poolAddress) {
        if (launcherAlreadyLaunched[msg.sender]) revert LauncherAlreadyLaunched();
        if (
            vault == address(0) ||
            msg.value == 0 ||
            poolTokens == 0 ||
            poolTokens + vaultReserveTokens != totalSupply
        ) {
            revert InvalidLaunchParams();
        }

        launcherAlreadyLaunched[msg.sender] = true;
        FlapDirectToken deployed = new FlapDirectToken(
            name,
            symbol,
            poolTokens,
            address(this),
            vaultReserveTokens,
            vault
        );
        token = address(deployed);
        poolAddress = address(this);

        poolsByToken[token] = PoolRecord({
            launcher: msg.sender,
            token: token,
            vault: vault,
            seededQuoteWei: msg.value,
            seededPoolTokens: poolTokens,
            vaultReserveTokens: vaultReserveTokens,
            routedTaxWei: 0,
            launchedAt: uint64(block.timestamp)
        });

        ICloakFlapVaultHook(vault).onPoolLaunched(token, vaultReserveTokens);

        emit FlapDirectPoolLaunched(
            msg.sender,
            token,
            vault,
            msg.value,
            poolTokens,
            vaultReserveTokens
        );
    }

    /// @notice Routes simulated DEX quote tax revenue (native tBNB) to the token's registered VAULT fee slot.
    function routeSwapTaxRevenue(address token) external payable {
        PoolRecord storage rec = poolsByToken[token];
        if (rec.vault == address(0)) revert UnknownPool();
        if (msg.value == 0) revert InvalidLaunchParams();

        rec.routedTaxWei += msg.value;
        (bool ok, ) = payable(rec.vault).call{value: msg.value}("");
        if (!ok) revert TransferFailed();

        emit PoolTaxRevenueRouted(token, rec.vault, msg.value);
    }
}
