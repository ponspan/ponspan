// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct SwapParams {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

interface IPoolManager {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
}

interface IPermit2 {
    function transferFrom(address from, address to, uint160 amount, address token) external;
}

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
}

interface IWETH {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}

interface IERC1271 {
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4);
}

/// @title Ponspan limit and TWAP orders
/// @notice Fills signed orders against one Uniswap v4 pool. Funds stay in the maker's wallet until a fill
/// pulls exactly one slice through Permit2. There is no owner, no upgrade path and no custody between calls.
/// What the maker signs is enforced here, whatever the executor does:
///  - at most `amountIn` ever leaves the wallet, fee included;
///  - each fill pays the maker at least its pro-rata share of `minOut`, after every fee;
///  - fills are at least `interval` apart and stop at `deadline`, on cancel, or on an epoch bump.
/// Native ETH pools are funded with WETH and pay out WETH, so no fill ever calls into the maker.
contract PonspanOrders {
    struct Order {
        address maker;
        PoolKey pool;
        bool zeroForOne;
        uint128 amountIn; // total across all slices, fee included when feeOnInput
        uint128 minOut; // total the maker must receive, after fees
        uint16 slices; // 1 for a limit order
        uint32 interval; // seconds between slices
        uint40 start;
        uint40 deadline;
        uint128 fee; // exact amount paid to the executor for each fill
        bool feeOnInput; // takes the fee from the input (buys) or from the output (sells)
        address executor; // the only address that may fill; zero lets anyone
        uint256 epoch;
        uint256 salt;
    }

    struct Progress {
        uint16 filled;
        uint40 nextAt;
        bool cancelled;
    }

    error NotMaker();
    error NotExecutor();
    error BadOrder();
    error BadSignature();
    error Cancelled();
    error Complete();
    error TooEarly(uint256 at);
    error Expired();
    error TooLittleReceived(uint256 received, uint256 required);
    error PartialFill();
    error NotPoolManager();
    error UnexpectedEther();
    error Reentered();
    error TokenTransferFailed();

    event Filled(bytes32 indexed hash, address indexed maker, uint16 slice, uint256 amountIn, uint256 amountOut, uint256 fee);
    event OrderCancelled(bytes32 indexed hash, address indexed maker);
    event EpochBumped(address indexed maker, uint256 epoch);

    bytes32 private constant POOL_TYPEHASH =
        keccak256("PoolKey(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)");
    bytes32 private constant ORDER_TYPEHASH = keccak256(
        "Order(address maker,PoolKey pool,bool zeroForOne,uint128 amountIn,uint128 minOut,uint16 slices,uint32 interval,uint40 start,uint40 deadline,uint128 fee,bool feeOnInput,address executor,uint256 epoch,uint256 salt)PoolKey(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)"
    );
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    uint160 private constant MIN_SQRT_LIMIT = 4295128740; // v4 TickMath.MIN_SQRT_PRICE + 1
    uint160 private constant MAX_SQRT_LIMIT = 1461446703485210103287273052203988822378723970341; // MAX_SQRT_PRICE - 1

    IPoolManager public immutable poolManager;
    IPermit2 public immutable permit2;
    address public immutable weth;

    mapping(bytes32 hash => Progress) public progress;
    mapping(address maker => uint256) public epochs;
    bool private transient locked;

    constructor(IPoolManager poolManager_, IPermit2 permit2_, address weth_) {
        poolManager = poolManager_;
        permit2 = permit2_;
        weth = weth_;
    }

    receive() external payable {
        if (msg.sender != weth && msg.sender != address(poolManager)) revert UnexpectedEther();
    }

    /// @notice Fills the next due slice. `minOutNow` lets an honest executor demand a tighter price than the
    /// signed floor; it can never loosen it.
    /// @return received What the maker got, after fees.
    function fill(Order calldata o, bytes calldata signature, uint256 minOutNow) external returns (uint256 received) {
        if (locked) revert Reentered();
        locked = true;

        if (o.executor != address(0) && msg.sender != o.executor) revert NotExecutor();
        if (o.slices == 0 || o.amountIn < o.slices || o.minOut == 0) revert BadOrder();
        if (o.epoch != epochs[o.maker]) revert Cancelled();
        bytes32 hash = hashOrder(o);
        Progress memory p = progress[hash];
        if (p.cancelled) revert Cancelled();
        if (p.filled >= o.slices) revert Complete();
        if (block.timestamp > o.deadline) revert Expired();
        uint256 due = p.nextAt > o.start ? p.nextAt : o.start;
        if (block.timestamp < due) revert TooEarly(due);
        _checkSignature(o.maker, hash, signature);

        // Written before any outside call.
        progress[hash] = Progress(p.filled + 1, uint40(block.timestamp + o.interval), false);

        (uint256 amountIn, uint256 required) = sliceOf(o, p.filled);
        if (minOutNow > required) required = minOutNow;
        received = _execute(o, amountIn, required);
        emit Filled(hash, o.maker, p.filled, amountIn, received, o.fee);

        locked = false;
    }

    /// @notice Stops one order. It works before the order has ever been seen on chain.
    function cancel(Order calldata o) external {
        if (msg.sender != o.maker) revert NotMaker();
        bytes32 hash = hashOrder(o);
        progress[hash].cancelled = true;
        emit OrderCancelled(hash, msg.sender);
    }

    /// @notice Stops every order the caller has signed so far.
    function cancelAll() external {
        emit EpochBumped(msg.sender, ++epochs[msg.sender]);
    }

    /// @notice Input and minimum output of one slice. The last slice carries the division remainder, and the
    /// minimum rounds up, so the slices together never pay the maker less than `minOut`.
    function sliceOf(Order calldata o, uint256 index) public pure returns (uint256 amountIn, uint256 minOut) {
        uint256 each = uint256(o.amountIn) / o.slices;
        amountIn = index + 1 == o.slices ? o.amountIn - each * index : each;
        minOut = (uint256(o.minOut) * amountIn + o.amountIn - 1) / o.amountIn;
    }

    function hashOrder(Order calldata o) public view returns (bytes32) {
        bytes32 pool = keccak256(
            abi.encode(POOL_TYPEHASH, o.pool.currency0, o.pool.currency1, o.pool.fee, o.pool.tickSpacing, o.pool.hooks)
        );
        // Encoded in two parts to stay within the stack limit; every member is one static word.
        bytes memory head =
            abi.encode(ORDER_TYPEHASH, o.maker, pool, o.zeroForOne, o.amountIn, o.minOut, o.slices, o.interval);
        bytes memory tail = abi.encode(o.start, o.deadline, o.fee, o.feeOnInput, o.executor, o.epoch, o.salt);
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), keccak256(bytes.concat(head, tail))));
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("Ponspan Orders"), keccak256("1"), block.chainid, address(this))
        );
    }

    function _execute(Order calldata o, uint256 amountIn, uint256 required) private returns (uint256 received) {
        (address input, address output) =
            o.zeroForOne ? (o.pool.currency0, o.pool.currency1) : (o.pool.currency1, o.pool.currency0);
        address tokenIn = input == address(0) ? weth : input;
        address tokenOut = output == address(0) ? weth : output;

        permit2.transferFrom(o.maker, address(this), uint160(amountIn), tokenIn);
        uint256 swapIn = amountIn;
        if (o.feeOnInput) {
            if (o.fee >= amountIn) revert BadOrder();
            swapIn -= o.fee;
        }
        if (input == address(0)) IWETH(weth).withdraw(swapIn);

        uint256 out = abi.decode(poolManager.unlock(abi.encode(o.pool, o.zeroForOne, swapIn, input, output)), (uint256));
        if (output == address(0)) IWETH(weth).deposit{value: out}();

        if (!o.feeOnInput) {
            if (o.fee >= out) revert TooLittleReceived(0, required);
            out -= o.fee;
        }
        // Counted at the maker's wallet, so a token that skims transfers cannot slip under the minimum.
        uint256 before = IERC20(tokenOut).balanceOf(o.maker);
        _send(tokenOut, o.maker, out);
        received = IERC20(tokenOut).balanceOf(o.maker) - before;
        if (received < required) revert TooLittleReceived(received, required);
        if (o.fee != 0) _send(o.feeOnInput ? tokenIn : tokenOut, msg.sender, o.fee);
    }

    /// @dev Only reachable through this contract's own unlock: the manager calls back whoever unlocked it.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        (PoolKey memory key, bool zeroForOne, uint256 amountIn, address input, address output) =
            abi.decode(data, (PoolKey, bool, uint256, address, address));

        int256 delta = poolManager.swap(
            key, SwapParams(zeroForOne, -int256(amountIn), zeroForOne ? MIN_SQRT_LIMIT : MAX_SQRT_LIMIT), ""
        );
        (int128 d0, int128 d1) = (int128(delta >> 128), int128(delta));
        (int128 dIn, int128 dOut) = zeroForOne ? (d0, d1) : (d1, d0);
        // A pool that runs out of liquidity stops early; the slice then waits instead of half filling.
        if (dIn != -int256(amountIn) || dOut <= 0) revert PartialFill();
        uint256 out = uint128(dOut);

        poolManager.sync(input);
        if (input == address(0)) {
            poolManager.settle{value: amountIn}();
        } else {
            _send(input, address(poolManager), amountIn);
            poolManager.settle();
        }
        poolManager.take(output, address(this), out);
        return abi.encode(out);
    }

    function _checkSignature(address maker, bytes32 hash, bytes calldata signature) private view {
        // Keys first: an EIP-7702 account has code but usually still signs with its key.
        if (signature.length == 65) {
            address signer =
                ecrecover(hash, uint8(signature[64]), bytes32(signature[0:32]), bytes32(signature[32:64]));
            if (signer != address(0) && signer == maker) return;
        }
        if (maker.code.length == 0) revert BadSignature();
        (bool ok, bytes memory ret) = maker.staticcall(abi.encodeCall(IERC1271.isValidSignature, (hash, signature)));
        if (!ok || ret.length < 32 || bytes32(ret) != bytes32(IERC1271.isValidSignature.selector)) revert BadSignature();
    }

    function _send(address token, address to, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSignature("transfer(address,uint256)", to, amount));
        if (!ok || token.code.length == 0 || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TokenTransferFailed();
    }
}
