// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IYearnVaultV3} from "./interfaces/IYearnVaultV3.sol";
import {IMintable} from "./interfaces/IMintable.sol";

/// @notice Simulates vault yield: mints `totalAssets * apr * elapsed` of the vault's asset into the
/// vault, then calls `process_report(vault)` so Yearn books the airdropped assets as gain.
/// Needs MINTER_ROLE on each asset and REPORTING_MANAGER on each vault.
contract YieldDistributor is Ownable {
    uint256 public constant MAX_APR_BPS = 10_000;
    uint256 private constant BPS = 10_000;
    uint256 private constant YEAR = 365 days;

    struct VaultYield {
        uint16 aprBps;
        uint64 lastHarvest;
        bool active;
    }

    address[] private _vaults;
    mapping(address vault => VaultYield) public yieldOf;

    event VaultAdded(address indexed vault, address indexed asset, uint256 aprBps);
    event AprUpdated(address indexed vault, uint256 oldAprBps, uint256 newAprBps);
    event Harvested(
        address indexed vault,
        uint256 minted,
        uint256 gain,
        uint256 loss,
        uint256 totalAssets,
        uint256 pricePerShare
    );

    error UnknownVault(address vault);
    error VaultExists(address vault);
    error AprTooHigh(uint256 aprBps);

    constructor(address owner_) Ownable(owner_) {}

    function addVault(address vault, uint256 aprBps) external onlyOwner {
        if (yieldOf[vault].active) revert VaultExists(vault);
        if (aprBps > MAX_APR_BPS) revert AprTooHigh(aprBps);
        yieldOf[vault] = VaultYield(uint16(aprBps), uint64(block.timestamp), true);
        _vaults.push(vault);
        emit VaultAdded(vault, IYearnVaultV3(vault).asset(), aprBps);
    }

    /// @notice Harvests at the old rate first so the change only applies from now on.
    function setApr(address vault, uint256 aprBps) external onlyOwner {
        if (aprBps > MAX_APR_BPS) revert AprTooHigh(aprBps);
        _harvest(vault);
        emit AprUpdated(vault, yieldOf[vault].aprBps, aprBps);
        yieldOf[vault].aprBps = uint16(aprBps);
    }

    /// @notice Accrues and reports yield on every vault. Call before any balance-changing action.
    function harvest() external {
        uint256 n = _vaults.length;
        for (uint256 i; i < n; ++i) {
            _harvest(_vaults[i]);
        }
    }

    function harvestVault(address vault) external {
        _harvest(vault);
    }

    function pendingYield(address vault) public view returns (uint256) {
        VaultYield memory y = yieldOf[vault];
        if (!y.active) revert UnknownVault(vault);
        uint256 elapsed = block.timestamp - y.lastHarvest;
        return IYearnVaultV3(vault).totalAssets() * y.aprBps * elapsed / (BPS * YEAR);
    }

    function vaults() external view returns (address[] memory) {
        return _vaults;
    }

    function _harvest(address vault) internal {
        uint256 minted = pendingYield(vault);
        yieldOf[vault].lastHarvest = uint64(block.timestamp);
        if (minted > 0) {
            IMintable(IYearnVaultV3(vault).asset()).mint(vault, minted);
        }
        (uint256 gain, uint256 loss) = IYearnVaultV3(vault).process_report(vault);
        emit Harvested(
            vault, minted, gain, loss, IYearnVaultV3(vault).totalAssets(), IYearnVaultV3(vault).pricePerShare()
        );
    }
}
