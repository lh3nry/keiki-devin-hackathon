// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IYearnVaultV3} from "./interfaces/IYearnVaultV3.sol";
import {ICurveStableSwapNG} from "./interfaces/ICurveStableSwapNG.sol";

interface IHarvester {
    function harvest() external;
}

/// @notice The group's single onchain position. Takes the base asset (USDC), swaps it through a
/// Curve StableSwap-NG pool and spreads it across Yearn V3 vaults by target weight.
/// Per-member accounting (principal, interest) lives off-chain; every balance-changing call
/// harvests first and emits the fund value before and after so the ledger can split the accrual.
/// All values are in base-asset units, assuming every coin is worth 1 base unit.
contract FundVault is AccessControl {
    using SafeERC20 for IERC20;

    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    uint256 public constant BPS = 10_000;

    struct Allocation {
        IYearnVaultV3 vault;
        IERC20 asset;
        int128 coinIndex;
        uint16 weightBps;
        uint8 decimals;
    }

    IERC20 public immutable baseAsset;
    uint8 public immutable baseDecimals;
    ICurveStableSwapNG public immutable pool;
    IHarvester public immutable harvester;
    int128 public immutable baseIndex;

    uint256 public maxSlippageBps = 50;
    Allocation[] private _allocations;

    event AllocationAdded(address indexed vault, address indexed asset, int128 coinIndex);
    event WeightsUpdated(uint16[] weightsBps);
    event MaxSlippageUpdated(uint256 maxSlippageBps);
    event Deposited(address indexed from, uint256 amount, uint256 valueBefore, uint256 valueAfter);
    event Withdrawn(address indexed to, uint256 requested, uint256 amountOut, uint256 valueBefore, uint256 valueAfter);
    event Rebalanced(uint256 valueBefore, uint256 valueAfter);
    event Harvested(uint256 valueBefore, uint256 valueAfter);

    error CoinNotInPool(address coin);
    error VaultExists(address vault);
    error BadWeights();
    error SlippageTooHigh(uint256 maxSlippageBps);
    error InsufficientOutput(uint256 amountOut, uint256 minOut);
    error ZeroAmount();

    constructor(address admin, IERC20 baseAsset_, ICurveStableSwapNG pool_, IHarvester harvester_) {
        baseAsset = baseAsset_;
        baseDecimals = IERC20Metadata(address(baseAsset_)).decimals();
        pool = pool_;
        harvester = harvester_;
        baseIndex = _coinIndex(address(baseAsset_));
        baseAsset_.forceApprove(address(pool_), type(uint256).max);
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(OPERATOR_ROLE, admin);
    }

    // ---------------------------------------------------------------- admin

    /// @notice Adds a vault with weight 0. Call `setWeights` afterwards.
    function addAllocation(IYearnVaultV3 vault) external onlyRole(DEFAULT_ADMIN_ROLE) {
        uint256 n = _allocations.length;
        for (uint256 i; i < n; ++i) {
            if (_allocations[i].vault == vault) revert VaultExists(address(vault));
        }
        IERC20 asset = IERC20(vault.asset());
        int128 idx = _coinIndex(address(asset));
        _allocations.push(Allocation(vault, asset, idx, 0, IERC20Metadata(address(asset)).decimals()));
        asset.forceApprove(address(vault), type(uint256).max);
        asset.forceApprove(address(pool), type(uint256).max);
        emit AllocationAdded(address(vault), address(asset), idx);
    }

    function setMaxSlippage(uint256 bps) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (bps > 1_000) revert SlippageTooHigh(bps);
        maxSlippageBps = bps;
        emit MaxSlippageUpdated(bps);
    }

    // ------------------------------------------------------------- operator

    /// @notice Sets target weights (one per allocation, summing to 10_000). Does not move funds;
    /// call `rebalance` to apply them to existing holdings. New deposits use them right away.
    function setWeights(uint16[] calldata weightsBps) external onlyRole(OPERATOR_ROLE) {
        uint256 n = _allocations.length;
        if (weightsBps.length != n) revert BadWeights();
        uint256 sum;
        for (uint256 i; i < n; ++i) {
            sum += weightsBps[i];
            _allocations[i].weightBps = weightsBps[i];
        }
        if (sum != BPS) revert BadWeights();
        emit WeightsUpdated(weightsBps);
    }

    /// @notice Pulls `amount` of base asset from the caller and invests it by target weight.
    function deposit(uint256 amount) external onlyRole(OPERATOR_ROLE) returns (uint256 valueAfter) {
        if (amount == 0) revert ZeroAmount();
        uint256 valueBefore = _harvestAndValue();
        baseAsset.safeTransferFrom(msg.sender, address(this), amount);
        _invest(baseAsset.balanceOf(address(this)), _weights());
        valueAfter = totalValue();
        emit Deposited(msg.sender, amount, valueBefore, valueAfter);
    }

    /// @notice Redeems `amount` worth of positions pro rata, swaps to base asset and sends it to `to`.
    function withdraw(uint256 amount, address to, uint256 minOut)
        external
        onlyRole(OPERATOR_ROLE)
        returns (uint256 amountOut)
    {
        if (amount == 0) revert ZeroAmount();
        uint256 valueBefore = _harvestAndValue();
        if (amount > valueBefore) amount = valueBefore;
        if (amount == 0) revert ZeroAmount();
        uint256 idle = baseAsset.balanceOf(address(this));
        uint256 n = _allocations.length;
        for (uint256 i; i < n; ++i) {
            Allocation memory a = _allocations[i];
            _divest(a, _toBase(a, _position(a)) * amount / valueBefore);
        }
        amountOut = baseAsset.balanceOf(address(this)) - idle + idle * amount / valueBefore;
        if (amountOut < minOut) revert InsufficientOutput(amountOut, minOut);
        baseAsset.safeTransfer(to, amountOut);
        emit Withdrawn(to, amount, amountOut, valueBefore, totalValue());
    }

    /// @notice Books pending yield on every vault without moving funds, so the off-chain ledger can
    /// record accrual between deposits and withdrawals. Permissionless.
    function harvest() external returns (uint256 valueAfter) {
        uint256 valueBefore = totalValue();
        harvester.harvest();
        valueAfter = totalValue();
        emit Harvested(valueBefore, valueAfter);
    }

    /// @notice Moves holdings to the current target weights.
    function rebalance() external onlyRole(OPERATOR_ROLE) {
        uint256 valueBefore = _harvestAndValue();
        uint256 n = _allocations.length;
        uint256[] memory deficits = new uint256[](n);
        uint256 totalDeficit;
        for (uint256 i; i < n; ++i) {
            Allocation memory a = _allocations[i];
            uint256 value = _toBase(a, _position(a));
            uint256 target = valueBefore * a.weightBps / BPS;
            if (value > target) {
                _divest(a, value - target);
            } else {
                deficits[i] = target - value;
                totalDeficit += deficits[i];
            }
        }
        uint256 idle = baseAsset.balanceOf(address(this));
        if (idle > 0 && totalDeficit > 0) _invest(idle, deficits);
        emit Rebalanced(valueBefore, totalValue());
    }

    // ----------------------------------------------------------------- views

    /// @notice Fund value in base-asset units: every vault position plus idle base asset.
    function totalValue() public view returns (uint256 value) {
        value = baseAsset.balanceOf(address(this));
        uint256 n = _allocations.length;
        for (uint256 i; i < n; ++i) {
            value += _toBase(_allocations[i], _position(_allocations[i]));
        }
    }

    function allocations() external view returns (Allocation[] memory) {
        return _allocations;
    }

    /// @notice Per-vault holdings: assets in the vault's own units and value in base units.
    function positions() external view returns (address[] memory vaults, uint256[] memory assets, uint256[] memory values) {
        uint256 n = _allocations.length;
        vaults = new address[](n);
        assets = new uint256[](n);
        values = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            Allocation memory a = _allocations[i];
            vaults[i] = address(a.vault);
            assets[i] = _position(a);
            values[i] = _toBase(a, assets[i]);
        }
    }

    // -------------------------------------------------------------- internal

    function _harvestAndValue() internal returns (uint256) {
        harvester.harvest();
        return totalValue();
    }

    function _weights() internal view returns (uint256[] memory w) {
        uint256 n = _allocations.length;
        w = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            w[i] = _allocations[i].weightBps;
        }
    }

    /// @dev Splits `amount` of base asset in proportion to `parts`, swaps and deposits each slice.
    function _invest(uint256 amount, uint256[] memory parts) internal {
        uint256 n = parts.length;
        uint256 total;
        uint256 last;
        for (uint256 i; i < n; ++i) {
            total += parts[i];
            if (parts[i] > 0) last = i;
        }
        if (total == 0) revert BadWeights();
        uint256 remaining = amount;
        for (uint256 i; i < n; ++i) {
            if (parts[i] == 0) continue;
            uint256 slice = i == last ? remaining : amount * parts[i] / total;
            remaining -= slice;
            if (slice == 0) continue;
            Allocation memory a = _allocations[i];
            uint256 assets = a.asset == baseAsset ? slice : _swap(baseIndex, a.coinIndex, slice, baseDecimals, a.decimals);
            a.vault.deposit(assets, address(this));
        }
    }

    /// @dev Withdraws `baseValue` worth of `a` from its vault and swaps it to base asset.
    function _divest(Allocation memory a, uint256 baseValue) internal {
        uint256 assets = _fromBase(a, baseValue);
        uint256 max = a.vault.maxWithdraw(address(this));
        if (assets > max) assets = max;
        if (assets == 0) return;
        a.vault.withdraw(assets, address(this), address(this));
        if (a.asset != baseAsset) _swap(a.coinIndex, baseIndex, assets, a.decimals, baseDecimals);
    }

    function _swap(int128 i, int128 j, uint256 dx, uint8 fromDecimals, uint8 toDecimals) internal returns (uint256) {
        uint256 expected = _scale(dx, fromDecimals, toDecimals);
        return pool.exchange(i, j, dx, expected * (BPS - maxSlippageBps) / BPS);
    }

    function _position(Allocation memory a) internal view returns (uint256) {
        return a.vault.convertToAssets(a.vault.balanceOf(address(this)));
    }

    function _toBase(Allocation memory a, uint256 assets) internal view returns (uint256) {
        return _scale(assets, a.decimals, baseDecimals);
    }

    function _fromBase(Allocation memory a, uint256 value) internal view returns (uint256) {
        return _scale(value, baseDecimals, a.decimals);
    }

    function _scale(uint256 amount, uint8 fromDecimals, uint8 toDecimals) internal pure returns (uint256) {
        if (fromDecimals == toDecimals) return amount;
        if (fromDecimals < toDecimals) return amount * 10 ** (toDecimals - fromDecimals);
        return amount / 10 ** (fromDecimals - toDecimals);
    }

    function _coinIndex(address coin) internal view returns (int128) {
        uint256 n = pool.N_COINS();
        for (uint256 i; i < n; ++i) {
            if (pool.coins(i) == coin) return int128(int256(i));
        }
        revert CoinNotInPool(coin);
    }
}
