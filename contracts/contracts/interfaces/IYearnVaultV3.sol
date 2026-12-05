// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice Subset of the Yearn V3 (v3.1.0) VaultV3 interface.
interface IYearnVaultV3 {
    function asset() external view returns (address);
    function totalAssets() external view returns (uint256);
    function pricePerShare() external view returns (uint256);
    function balanceOf(address owner) external view returns (uint256);
    function convertToAssets(uint256 shares) external view returns (uint256);
    function maxWithdraw(address owner) external view returns (uint256);
    function deposit(uint256 assets, address receiver) external returns (uint256);
    function withdraw(uint256 assets, address receiver, address owner) external returns (uint256);
    function process_report(address strategy) external returns (uint256 gain, uint256 loss);
}
