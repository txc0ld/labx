// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {LabxRaffleV4} from "../../src/LabxRaffleV4.sol";
import {RaffleFixture} from "./Fixture.sol";

/// @dev Buying with one signature: no approval, no transaction and no ETH for the buyer.
contract OrdersTest is RaffleFixture {
    address internal dave;
    uint256 internal daveKey;

    function setUp() public override {
        super.setUp();
        (dave, daveKey) = makeAddrAndKey("dave");
        usdc.mint(dave, 1000e6);
    }

    function _order(uint256 id) internal view returns (LabxRaffleV4.Order memory) {
        return LabxRaffleV4.Order({
            buyer: dave,
            id: id,
            packageId: 1,
            quantity: 2,
            terms: TERMS,
            validBefore: block.timestamp + 10 minutes,
            salt: keccak256("first")
        });
    }

    /// @dev What the buyer's wallet signs: a USDC payment to the raffle contract, built from EIP-3009's own definition.
    function _signOrder(LabxRaffleV4.Order memory order, uint256 cost) internal view returns (bytes memory) {
        bytes32 nonce = keccak256(
            abi.encode(
                order.buyer, order.id, order.packageId, order.quantity, order.terms, order.validBefore, order.salt
            )
        );
        bytes32 typehash = keccak256(
            "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
        );
        bytes32 payment =
            keccak256(abi.encode(typehash, order.buyer, address(raffle), cost, 0, order.validBefore, nonce));
        return _sign(daveKey, _domain("USDC", "2", block.chainid, address(usdc)), payment);
    }

    function test_aBuyerWithNoEthBuysWithOneSignature() public {
        uint256 id = _dated();
        LabxRaffleV4.Order memory order = _order(id);
        bytes memory signature = _signOrder(order, 90e6);
        assertEq(dave.balance, 0);
        assertEq(usdc.allowance(dave, address(raffle)), 0);

        vm.expectEmit(address(raffle));
        emit LabxRaffleV4.Purchased(id, dave, 1, 2, 10, 90e6, TERMS);
        vm.prank(stranger);
        raffle.buyFor(order, signature);

        assertEq(usdc.balanceOf(dave), 910e6);
        assertEq(usdc.balanceOf(address(raffle)), 90e6);
        (uint256 paid, uint256 entries) = raffle.entrantOf(id, dave);
        assertEq(paid, 90e6);
        assertEq(entries, 10);
        (paid,) = raffle.entrantOf(id, stranger);
        assertEq(paid, 0);
    }

    function test_whoeverSendsAnOrderCannotChangeIt() public {
        uint256 id = _dated();
        uint256 other = _dated();
        LabxRaffleV4.Order memory signed = _order(id);
        bytes memory signature = _signOrder(signed, 90e6);
        for (uint256 i; i < 7; ++i) {
            LabxRaffleV4.Order memory order = _order(id);
            if (i == 0) order.id = other;
            if (i == 1) order.packageId = 0;
            if (i == 2) order.quantity = 1;
            if (i == 3) order.terms = keccak256("other terms");
            if (i == 4) order.validBefore += 1;
            if (i == 5) order.salt = keccak256("second");
            if (i == 6) order.buyer = alice;
            vm.prank(stranger);
            vm.expectRevert("FiatTokenV2: invalid signature");
            raffle.buyFor(order, signature);
        }
        // Nine of the 10 USDC packages also cost 90 USDC. The amount alone would not tell the two orders apart.
        LabxRaffleV4.Order memory sameCost = _order(id);
        (sameCost.packageId, sameCost.quantity) = (0, 9);
        vm.expectRevert("FiatTokenV2: invalid signature");
        raffle.buyFor(sameCost, signature);
        assertEq(usdc.balanceOf(dave), 1000e6);
        raffle.buyFor(signed, signature);
    }

    function test_anOrderWorksOnce() public {
        uint256 id = _dated();
        LabxRaffleV4.Order memory order = _order(id);
        bytes memory signature = _signOrder(order, 90e6);
        raffle.buyFor(order, signature);
        vm.expectRevert("FiatTokenV2: authorization is used or canceled");
        raffle.buyFor(order, signature);
        assertEq(_paid(id, dave), 90e6);
        // The same purchase again needs a new signature.
        order.salt = keccak256("second");
        raffle.buyFor(order, _signOrder(order, 90e6));
        assertEq(_paid(id, dave), 180e6);
        assertEq(_raffle(id).entrants, 1);
    }

    function test_anOrderExpires() public {
        LabxRaffleV4.Order memory order = _order(_dated());
        bytes memory signature = _signOrder(order, 90e6);
        vm.warp(order.validBefore);
        vm.expectRevert("FiatTokenV2: authorization is expired");
        raffle.buyFor(order, signature);
        vm.warp(order.validBefore - 1);
        raffle.buyFor(order, signature);
    }

    /// @dev The signed payment names the raffle contract as its receiver, so taking it to USDC directly gets nothing.
    function test_aSignedPaymentCanOnlyBuyThePackage() public {
        LabxRaffleV4.Order memory order = _order(_dated());
        bytes memory signature = _signOrder(order, 90e6);
        bytes32 nonce = keccak256(abi.encode(order));
        vm.startPrank(stranger);
        vm.expectRevert("FiatTokenV2: caller must be the payee");
        usdc.receiveWithAuthorization(dave, address(raffle), 90e6, 0, order.validBefore, nonce, signature);
        vm.expectRevert("FiatTokenV2: invalid signature");
        usdc.receiveWithAuthorization(dave, stranger, 90e6, 0, order.validBefore, nonce, signature);
        vm.stopPrank();
    }

    function test_ordersFollowTheSameRulesAsBuying() public {
        uint256 id = _dated();
        LabxRaffleV4.Order memory order = _order(id);
        bytes memory signature = _signOrder(order, 90e6);
        vm.prank(safe);
        raffle.setPaused(true);
        vm.expectRevert(LabxRaffleV4.IsPaused.selector);
        raffle.buyFor(order, signature);
        vm.prank(safe);
        raffle.setPaused(false);

        order.quantity = 21;
        vm.expectRevert(LabxRaffleV4.NotEnoughLeft.selector);
        raffle.buyFor(order, signature);
        order = _order(id);
        order.buyer = seller;
        vm.expectRevert(LabxRaffleV4.SellerCannotEnter.selector);
        raffle.buyFor(order, signature);

        order = _order(id);
        vm.warp(_raffle(id).endsAt);
        vm.expectRevert(LabxRaffleV4.NotOnSale.selector);
        raffle.buyFor(order, signature);
        assertEq(usdc.balanceOf(dave), 1000e6);
    }

    function test_anOrderIsRefundedToTheBuyer() public {
        uint256 id = _dated();
        LabxRaffleV4.Order memory order = _order(id);
        vm.prank(stranger);
        raffle.buyFor(order, _signOrder(order, 90e6));
        vm.warp(_raffle(id).endsAt);
        raffle.cancel(id);
        raffle.refund(id, _addresses(dave, stranger));
        assertEq(usdc.balanceOf(dave), 1000e6);
        assertEq(usdc.balanceOf(stranger), 0);
    }
}
