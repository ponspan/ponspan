// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import "../contracts/PonspanOrders.sol";

interface Vm {
    function createSelectFork(string calldata url) external returns (uint256);
    function envOr(string calldata name, string calldata fallback_) external returns (string memory);
    function addr(uint256 key) external returns (address);
    function sign(uint256 key, bytes32 hash) external returns (uint8, bytes32, bytes32);
    function prank(address who) external;
    function startPrank(address who) external;
    function stopPrank() external;
    function deal(address who, uint256 amount) external;
    function warp(uint256 at) external;
    function expectRevert(bytes4 selector) external;
    function expectPartialRevert(bytes4 selector) external;
    function mockCall(address target, bytes calldata data, bytes calldata ret) external;
    function chainId(uint256 id) external;
}

interface IToken is IERC20 {
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
}

interface IPermit2Full {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

interface IQuoter {
    struct Params { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }
    function quoteExactInputSingle(Params calldata) external returns (uint256 amountOut, uint256 gasEstimate);
}

/// Accepts only one hash, like a smart wallet would.
contract SmartWallet {
    bytes32 public ok;
    function allow(bytes32 h) external { ok = h; }
    function run(address to, bytes calldata data) external { (bool s,) = to.call(data); require(s); }
    function isValidSignature(bytes32 h, bytes calldata) external view returns (bytes4) {
        return h == ok ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}

/// Tries to fill a second order from inside the first.
contract ReenteringManager {
    PonspanOrders target; bytes inner;
    error Inner(bytes4 result);
    function arm(PonspanOrders t, bytes calldata data) external { target = t; inner = data; }
    function unlock(bytes calldata) external returns (bytes memory) {
        (, bytes memory ret) = address(target).call(inner);
        revert Inner(bytes4(ret));
    }
}

/// A token that attacks from inside its own transfer.
contract HostileToken {
    PonspanOrders target; bytes inner;
    bool public tried; bytes4 public result;
    function arm(PonspanOrders t, bytes calldata data) external { target = t; inner = data; }
    function approve(address, uint256) external returns (bool) { return true; }
    function balanceOf(address) external pure returns (uint256) { return 1e30; }
    function transferFrom(address, address, uint256) external returns (bool) {
        (bool ok, bytes memory ret) = address(target).call(inner);
        require(!ok, "attack worked");
        revert ReenteringManager.Inner(bytes4(ret));
    }
}

contract PonspanOrdersTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address constant PM = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    IQuoter constant QUOTER = IQuoter(0xe202BB8dd524eE9C5E679e5B5809f7A373a982Ef);
    address constant HOOK3 = 0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc;
    address constant HOOK2 = 0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044;

    uint256 constant KEY = 0xA11CE;
    address maker;
    address keeper = address(0xBEEF01);
    PonspanOrders orders;
    PoolKey[4] pools; // v3 ETH, v3 USDG, v2 ETH, v2 USDG

    function setUp() public {
        vm.createSelectFork(vm.envOr("RPC_URL", "https://robinhood.drpc.org"));
        maker = vm.addr(KEY);
        orders = new PonspanOrders(IPoolManager(PM), IPermit2(PERMIT2), WETH);
        pools[0] = PoolKey(address(0), 0x42E4C3f264F6c75C07df2e0cc816EB4feEB69Da1, 0, 200, HOOK3);
        pools[1] = PoolKey(USDG, 0xB631bB93ea4e8Ca00d03fFf16Ac0f2ed3012aE3c, 0, 200, HOOK3);
        pools[2] = PoolKey(address(0), 0x51250B135174Ca09450EC01c4afF73CF69DBb590, 0, 200, HOOK2);
        pools[3] = PoolKey(0x402c2A9D5A97B89381C5159006113735C9B7e9B3, USDG, 0, 200, HOOK2);
        vm.deal(maker, 10 ether);
        vm.prank(maker);
        IWETH(WETH).deposit{value: 5 ether}();
        // Balances come from the pool manager's own reserves on the fork.
        vm.prank(PM);
        IToken(USDG).transfer(maker, 200e6);
        for (uint256 i; i < 4; i++) {
            address t = tokenOf(i);
            uint256 share = IToken(t).balanceOf(PM) / 1000;
            vm.prank(PM);
            IToken(t).transfer(maker, share);
            allow(t);
        }
        allow(WETH);
        allow(USDG);
    }

    function allow(address t) internal {
        vm.startPrank(maker);
        IToken(t).approve(PERMIT2, type(uint256).max);
        IPermit2Full(PERMIT2).approve(t, address(orders), type(uint160).max, uint48(block.timestamp + 30 days));
        vm.stopPrank();
    }

    function tokenOf(uint256 i) internal view returns (address) { return i == 3 ? pools[i].currency0 : pools[i].currency1; }

    function make(uint256 i, bool buy, uint16 slices) internal returns (PonspanOrders.Order memory o) {
        bool usd = i % 2 == 1;
        o.maker = maker;
        o.pool = pools[i];
        o.zeroForOne = i == 3 ? !buy : buy;
        o.amountIn = buy ? (usd ? 20e6 : 0.01 ether) : uint128(IToken(tokenOf(i)).balanceOf(maker) / 10);
        o.minOut = 1;
        o.slices = slices;
        o.interval = 60;
        o.start = uint40(block.timestamp);
        o.deadline = uint40(block.timestamp + 1 days);
        o.fee = usd ? 0.01e6 : 0.000001 ether;
        o.feeOnInput = buy;
        o.executor = keeper;
    }

    function sig(PonspanOrders.Order memory o) internal returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(KEY, orders.hashOrder(o));
        return abi.encodePacked(r, s, v);
    }

    function fill(PonspanOrders.Order memory o, uint256 min) internal returns (uint256) {
        bytes memory s = sig(o);
        vm.prank(keeper);
        return orders.fill(o, s, min);
    }

    function expectFail(PonspanOrders.Order memory o, bytes memory s, bytes4 err) internal {
        vm.prank(keeper);
        (bool ok, bytes memory ret) = address(orders).call(abi.encodeCall(orders.fill, (o, s, 0)));
        require(!ok, "should have reverted");
        require(bytes4(ret) == err, "wrong error");
    }

    function wrapped(address c) internal pure returns (address) { return c == address(0) ? WETH : c; }

    function assertEmpty(PonspanOrders.Order memory o) internal view {
        require(address(orders).balance == 0, "ether left");
        require(IERC20(wrapped(o.pool.currency0)).balanceOf(address(orders)) == 0, "token0 left");
        require(IERC20(wrapped(o.pool.currency1)).balanceOf(address(orders)) == 0, "token1 left");
    }

    // ------------------------------------------------------------------ real Pons pools

    function checkPool(uint256 i, bool buy) internal {
        PonspanOrders.Order memory o = make(i, buy, 1);
        address tin = wrapped(o.zeroForOne ? o.pool.currency0 : o.pool.currency1);
        address tout = wrapped(o.zeroForOne ? o.pool.currency1 : o.pool.currency0);
        uint128 swapIn = buy ? o.amountIn - o.fee : o.amountIn;
        (uint256 q,) = QUOTER.quoteExactInputSingle(IQuoter.Params(o.pool, o.zeroForOne, swapIn, ""));
        uint256 net = buy ? q : q - o.fee;
        o.minOut = uint128(net + 1);
        expectFail(o, sig(o), PonspanOrders.TooLittleReceived.selector);

        o.minOut = uint128(net); // the exact quote has to pass
        uint256 inBefore = IERC20(tin).balanceOf(maker);
        uint256 outBefore = IERC20(tout).balanceOf(maker);
        uint256 got = fill(o, 0);
        require(got == net, "differs from quoter");
        require(inBefore - IERC20(tin).balanceOf(maker) == o.amountIn, "wrong spend");
        require(IERC20(tout).balanceOf(maker) - outBefore == net, "wrong receipt");
        require(IERC20(buy ? tin : tout).balanceOf(keeper) == o.fee, "wrong fee");
        assertEmpty(o);
        expectFail(o, sig(o), PonspanOrders.Complete.selector);
    }

    function test_v3_eth_buy() public { checkPool(0, true); }
    function test_v3_eth_sell() public { checkPool(0, false); }
    function test_v3_usdg_buy() public { checkPool(1, true); }
    function test_v3_usdg_sell() public { checkPool(1, false); }
    function test_v2_eth_buy() public { checkPool(2, true); }
    function test_v2_eth_sell() public { checkPool(2, false); }
    function test_v2_usdg_buy() public { checkPool(3, true); }
    function test_v2_usdg_sell() public { checkPool(3, false); }

    // ------------------------------------------------------------------ schedule

    function test_twap_spacing_and_total() public {
        PonspanOrders.Order memory o = make(2, true, 3);
        o.amountIn += 1; // not divisible by three
        uint256 start = IERC20(WETH).balanceOf(maker);
        uint256 t = block.timestamp;
        fill(o, 0);
        expectFail(o, sig(o), PonspanOrders.TooEarly.selector);
        vm.warp(t + 59);
        expectFail(o, sig(o), PonspanOrders.TooEarly.selector);
        vm.warp(t + 500); // late: the next slice still waits a full interval
        fill(o, 0);
        expectFail(o, sig(o), PonspanOrders.TooEarly.selector);
        vm.warp(t + 560);
        fill(o, 0);
        require(start - IERC20(WETH).balanceOf(maker) == o.amountIn, "spent more or less than signed");
        require(IERC20(WETH).balanceOf(keeper) == 3 * uint256(o.fee), "fees");
        vm.warp(t + 700);
        expectFail(o, sig(o), PonspanOrders.Complete.selector);
        assertEmpty(o);
    }

    function test_start_and_deadline() public {
        PonspanOrders.Order memory o = make(2, true, 1);
        o.start = uint40(block.timestamp + 100);
        expectFail(o, sig(o), PonspanOrders.TooEarly.selector);
        vm.warp(uint256(o.deadline) + 1);
        expectFail(o, sig(o), PonspanOrders.Expired.selector);
    }

    function testFuzz_slices_add_up(uint128 amountIn, uint128 minOut, uint16 n) public view {
        n = uint16(uint256(n) % 200 + 1);
        if (amountIn < n) amountIn = n;
        PonspanOrders.Order memory o;
        o.amountIn = amountIn; o.minOut = minOut; o.slices = n;
        uint256 a; uint256 b;
        for (uint256 i; i < n; i++) {
            (uint256 x, uint256 y) = orders.sliceOf(o, i);
            require(x > 0, "empty slice");
            a += x; b += y;
        }
        require(a == amountIn, "input total");
        require(b >= minOut && b <= uint256(minOut) + n, "minimum total");
    }

    // ------------------------------------------------------------------ authority

    function test_only_named_executor() public {
        PonspanOrders.Order memory o = make(2, true, 1);
        bytes memory s = sig(o);
        vm.expectRevert(PonspanOrders.NotExecutor.selector);
        orders.fill(o, s, 0);
        o.executor = address(0);
        orders.fill(o, sig(o), 0);
        require(IERC20(WETH).balanceOf(address(this)) == o.fee, "open order pays the filler");
    }

    function test_executor_can_tighten_but_not_loosen() public {
        PonspanOrders.Order memory o = make(2, true, 1);
        (uint256 q,) = QUOTER.quoteExactInputSingle(IQuoter.Params(o.pool, o.zeroForOne, o.amountIn - o.fee, ""));
        bytes memory s = sig(o);
        vm.prank(keeper);
        vm.expectPartialRevert(PonspanOrders.TooLittleReceived.selector);
        orders.fill(o, s, q + 1);
        o.minOut = uint128(q + 1);
        expectFail(o, sig(o), PonspanOrders.TooLittleReceived.selector); // passes 0 as minOutNow
    }

    function test_any_changed_field_breaks_the_signature() public {
        PonspanOrders.Order memory o = make(2, true, 2);
        bytes memory s = sig(o);
        bytes4 e = PonspanOrders.BadSignature.selector;
        PonspanOrders.Order memory x;
        x = make(2, true, 2); x.maker = address(0xCAFE); expectFail(x, s, e);
        x = make(2, true, 2); x.pool.hooks = HOOK3; expectFail(x, s, e);
        x = make(2, true, 2); x.pool.currency1 = USDG; expectFail(x, s, e);
        x = make(2, true, 2); x.pool.fee = 1; expectFail(x, s, e);
        x = make(2, true, 2); x.pool.tickSpacing = 1; expectFail(x, s, e);
        x = make(2, true, 2); x.pool.currency0 = USDG; expectFail(x, s, e);
        x = make(2, true, 2); x.zeroForOne = false; expectFail(x, s, e);
        x = make(2, true, 2); x.amountIn += 1; expectFail(x, s, e);
        x = make(2, true, 2); x.minOut = 2; expectFail(x, s, e);
        x = make(2, true, 2); x.slices = 1; expectFail(x, s, e);
        x = make(2, true, 2); x.interval = 0; expectFail(x, s, e);
        x = make(2, true, 2); x.start -= 1; expectFail(x, s, e);
        x = make(2, true, 2); x.deadline += 1; expectFail(x, s, e);
        x = make(2, true, 2); x.fee += 1; expectFail(x, s, e);
        x = make(2, true, 2); x.feeOnInput = false; expectFail(x, s, e);
        x = make(2, true, 2); x.executor = address(0); expectFail(x, s, e);
        x = make(2, true, 2); x.salt = 1; expectFail(x, s, e);
        x = make(2, true, 2); x.maker = address(0); expectFail(x, s, e);
    }

    function test_cancel_one_and_all() public {
        PonspanOrders.Order memory o = make(2, true, 2);
        vm.expectRevert(PonspanOrders.NotMaker.selector);
        orders.cancel(o);
        fill(o, 0);
        vm.prank(maker);
        orders.cancel(o);
        vm.warp(block.timestamp + 61);
        expectFail(o, sig(o), PonspanOrders.Cancelled.selector);

        o.salt = 9;
        vm.prank(maker);
        orders.cancelAll();
        expectFail(o, sig(o), PonspanOrders.Cancelled.selector);
        o.epoch = 1;
        fill(o, 0);
    }

    function test_failed_fill_leaves_the_order_open() public {
        PonspanOrders.Order memory o = make(2, true, 1);
        o.minOut = type(uint128).max;
        expectFail(o, sig(o), PonspanOrders.TooLittleReceived.selector);
        (uint16 filled,,) = orders.progress(orders.hashOrder(o));
        require(filled == 0, "progress moved");
    }

    function test_smart_wallet_signature() public {
        SmartWallet w = new SmartWallet();
        vm.prank(maker);
        IToken(WETH).transfer(address(w), 1 ether);
        w.run(WETH, abi.encodeCall(IToken.approve, (PERMIT2, 1 ether)));
        w.run(PERMIT2, abi.encodeCall(IPermit2Full.approve, (WETH, address(orders), 1 ether, uint48(block.timestamp + 1 days))));
        PonspanOrders.Order memory o = make(2, true, 1);
        o.maker = address(w);
        expectFail(o, "", PonspanOrders.BadSignature.selector);
        w.allow(orders.hashOrder(o));
        vm.prank(keeper);
        orders.fill(o, "", 0);
        require(IERC20(tokenOf(2)).balanceOf(address(w)) > 0, "nothing received");
    }

    // ------------------------------------------------------------------ edges

    function test_malformed_orders() public {
        PonspanOrders.Order memory o = make(2, true, 0);
        expectFail(o, "", PonspanOrders.BadOrder.selector);
        o.slices = 2; o.amountIn = 1;
        expectFail(o, "", PonspanOrders.BadOrder.selector);
        o = make(2, true, 1); o.minOut = 0;
        expectFail(o, "", PonspanOrders.BadOrder.selector);
        o = make(2, true, 1); o.fee = o.amountIn;
        expectFail(o, sig(o), PonspanOrders.BadOrder.selector);
        o = make(2, false, 1); o.fee = type(uint128).max;
        expectFail(o, sig(o), PonspanOrders.TooLittleReceived.selector);
    }

    function test_partial_swap_is_refused() public {
        PonspanOrders.Order memory o = make(2, true, 1);
        int256 half = int256((uint256(uint128(-int128(uint128((o.amountIn - o.fee) / 2)))) << 128) | 1000);
        vm.mockCall(PM, abi.encodeWithSelector(IPoolManager.swap.selector), abi.encode(half));
        expectFail(o, sig(o), PonspanOrders.PartialFill.selector);
    }

    function test_reentry_is_refused() public {
        ReenteringManager rm = new ReenteringManager();
        orders = new PonspanOrders(IPoolManager(address(rm)), IPermit2(PERMIT2), WETH);
        allow(WETH);
        PonspanOrders.Order memory a = make(2, true, 1);
        PonspanOrders.Order memory b = make(2, true, 1);
        a.executor = b.executor = address(0);
        b.salt = 1;
        rm.arm(orders, abi.encodeCall(orders.fill, (b, sig(b), 0)));
        bytes memory s = sig(a);
        (bool ok, bytes memory ret) = address(orders).call(abi.encodeCall(orders.fill, (a, s, 0)));
        require(!ok && keccak256(ret) == keccak256(abi.encodeWithSelector(ReenteringManager.Inner.selector, PonspanOrders.Reentered.selector)), "inner fill was not refused");
    }

    function test_strangers_cannot_reach_the_callback_or_send_ether() public {
        vm.expectRevert(PonspanOrders.NotPoolManager.selector);
        orders.unlockCallback("");
        vm.deal(address(this), 1 ether);
        (bool ok,) = address(orders).call{value: 1}("");
        require(!ok, "took ether");
    }

    // ------------------------------------------------------------------ attacks

    /// The victim has approved the order contract. A stranger must not be able to spend that approval.
    function test_an_approval_alone_cannot_be_spent() public {
        PonspanOrders.Order memory o = make(2, true, 1);
        o.executor = address(0);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(0xBAD, orders.hashOrder(o)); // the attacker signs for the victim
        expectFail(o, abi.encodePacked(r, s, v), PonspanOrders.BadSignature.selector);
        expectFail(o, abi.encodePacked(r, s, uint8(99)), PonspanOrders.BadSignature.selector); // ecrecover gives zero
        expectFail(o, "", PonspanOrders.BadSignature.selector);
    }

    /// A broken signature recovers to the zero address, which must never count as a maker.
    function test_zero_address_is_never_a_signer() public {
        PonspanOrders.Order memory o = make(2, true, 1);
        o.maker = address(0);
        expectFail(o, abi.encodePacked(bytes32(uint256(1)), bytes32(uint256(1)), uint8(99)), PonspanOrders.BadSignature.selector);
    }

    function test_signature_twin_cannot_fill_twice() public {
        PonspanOrders.Order memory o = make(2, true, 1);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(KEY, orders.hashOrder(o));
        fill(o, 0);
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        expectFail(o, abi.encodePacked(r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27)), PonspanOrders.Complete.selector);
    }

    function test_signature_is_bound_to_this_contract() public {
        PonspanOrders.Order memory o = make(2, true, 1);
        PonspanOrders other = new PonspanOrders(IPoolManager(PM), IPermit2(PERMIT2), WETH);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(KEY, other.hashOrder(o));
        expectFail(o, abi.encodePacked(r, s, v), PonspanOrders.BadSignature.selector);
    }

    function test_signature_is_bound_to_this_chain() public {
        PonspanOrders.Order memory o = make(2, true, 1);
        bytes memory s = sig(o);
        vm.chainId(1);
        expectFail(o, s, PonspanOrders.BadSignature.selector);
    }

    /// Some tokens report a failed transfer by returning false instead of reverting.
    function test_false_from_a_transfer_undoes_the_fill() public {
        PonspanOrders.Order memory o = make(2, true, 1);
        uint256 before = IERC20(WETH).balanceOf(maker);
        bytes memory s = sig(o);
        vm.mockCall(WETH, abi.encodeCall(IToken.transfer, (keeper, o.fee)), abi.encode(false));
        expectFail(o, s, PonspanOrders.TokenTransferFailed.selector);
        require(IERC20(WETH).balanceOf(maker) == before, "maker paid");
    }

    /// The minimum is checked against what reached the wallet, not against what was sent.
    function test_tokens_that_never_arrive_do_not_count() public {
        PonspanOrders.Order memory o = make(2, true, 1);
        bytes memory s = sig(o);
        vm.mockCall(tokenOf(2), abi.encodeCall(IERC20.balanceOf, (maker)), abi.encode(uint256(5)));
        expectFail(o, s, PonspanOrders.TooLittleReceived.selector);
    }

    function test_hostile_token_cannot_reenter() public {
        HostileToken bad = new HostileToken();
        allow(address(bad));
        PonspanOrders.Order memory victim = make(2, true, 1);
        victim.executor = address(0);
        bad.arm(orders, abi.encodeCall(orders.fill, (victim, sig(victim), 0)));
        PonspanOrders.Order memory o = make(2, false, 1);
        o.pool.currency1 = address(bad);
        o.amountIn = 1e18;
        uint256 before = IERC20(WETH).balanceOf(maker);
        bytes memory s = sig(o);
        vm.prank(keeper);
        (bool ok,) = address(orders).call(abi.encodeCall(orders.fill, (o, s, 0)));
        require(!ok, "hostile fill went through");
        require(IERC20(WETH).balanceOf(maker) == before, "victim paid");
        (uint16 filled,,) = orders.progress(orders.hashOrder(victim));
        require(filled == 0, "victim order moved");
    }

    /// Whatever sits in the contract by accident is never paid out or counted as proceeds.
    function test_stray_balance_is_not_used() public {
        vm.prank(maker);
        IToken(WETH).transfer(address(orders), 1 ether);
        for (uint256 i; i < 4; i++) {
            PonspanOrders.Order memory o = make(i, i % 2 == 0, 1);
            o.salt = i;
            fill(o, 0);
        }
        require(IERC20(WETH).balanceOf(address(orders)) == 1 ether, "stray balance moved");
    }

    /// Random sizes, fees and pools: the maker never pays more or gets less than signed.
    function testFuzz_signed_terms_hold(uint256 seed, uint96 size, uint96 fee, bool buy) public {
        uint256 i = seed % 4;
        PonspanOrders.Order memory o = make(i, buy, uint16(seed % 3 + 1));
        o.amountIn = uint128(uint256(size) % o.amountIn + 3);
        o.fee = uint128(uint256(fee) % (i % 2 == 1 ? 20e6 : 0.01 ether));
        o.minOut = uint128(seed >> 200) + 1;
        address tin = wrapped(o.zeroForOne ? o.pool.currency0 : o.pool.currency1);
        address tout = wrapped(o.zeroForOne ? o.pool.currency1 : o.pool.currency0);
        (uint256 owed, uint256 floor) = orders.sliceOf(o, 0);
        uint256 a = IERC20(tin).balanceOf(maker);
        uint256 b = IERC20(tout).balanceOf(maker);
        bytes memory s = sig(o);
        vm.prank(keeper);
        (bool ok,) = address(orders).call(abi.encodeCall(orders.fill, (o, s, 0)));
        uint256 paid = a - IERC20(tin).balanceOf(maker);
        uint256 got = IERC20(tout).balanceOf(maker) - b;
        require(ok ? paid == owed && got >= floor : paid == 0 && got == 0, "terms broken");
        assertEmpty(o);
    }
}
