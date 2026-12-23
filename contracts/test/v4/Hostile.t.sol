// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {LabxRaffleV4} from "../../src/LabxRaffleV4.sol";
import {RaffleFixture, TestUsdc} from "./Fixture.sol";

/// @dev A collection whose transfers can be made to misbehave after it was listed.
contract MoodyNft is ERC721("Moody", "MOOD") {
    enum Mood {
        Normal,
        Refuse,
        Pretend,
        BurnGas,
        Garbage,
        Bomb,
        Reenter
    }

    Mood public mood;
    address public target;
    bytes public attack;

    function mint(address to, uint256 tokenId) external {
        _mint(to, tokenId);
    }

    function set(Mood next) external {
        mood = next;
    }

    function setAttack(address to, bytes calldata data) external {
        (target, attack, mood) = (to, data, Mood.Reenter);
    }

    function transferFrom(address from, address to, uint256 tokenId) public override {
        if (mood == Mood.Refuse) revert("no transfers");
        if (mood == Mood.Pretend) return;
        if (mood == Mood.BurnGas) {
            while (true) {}
        }
        if (mood == Mood.Bomb) {
            assembly {
                revert(0, 1000000)
            }
        }
        if (mood == Mood.Reenter) {
            (bool ok, bytes memory reason) = target.call(attack);
            require(!ok, "re-entered");
            require(bytes4(reason) == bytes4(keccak256("ReentrancyGuardReentrantCall()")), "stopped by something else");
        }
        super.transferFrom(from, to, tokenId);
    }

    function ownerOf(uint256 tokenId) public view override returns (address) {
        if (mood == Mood.Garbage) {
            assembly {
                mstore(0, 1)
                return(0, 3)
            }
        }
        return super.ownerOf(tokenId);
    }
}

/// @dev Finding C1 of the November audit: any holder of a token can move it whatever `from` says.
contract LaxNft is ERC721("Lax", "LAX") {
    function mint(address to, uint256 tokenId) external {
        _mint(to, tokenId);
    }

    function safeTransferFrom(address from, address to, uint256 tokenId, bytes memory data) public override {
        require(msg.sender == ownerOf(tokenId) || msg.sender == from, "auth");
        _update(to, tokenId, address(0));
        require(
            IERC721Receiver(to).onERC721Received(msg.sender, from, tokenId, data)
                == IERC721Receiver.onERC721Received.selector
        );
    }
}

contract HostileTest is RaffleFixture {
    MoodyNft internal moody;

    function setUp() public override {
        super.setUp();
        moody = new MoodyNft();
    }

    /// @dev A drawn raffle for a token of the moody collection, won by Alice.
    function _moodyDrawn() internal returns (uint256 id) {
        id = _moodyListed();
        _twoEntrants(id);
        assertTrue(vrf.fulfill(_endAndDraw(id), 0));
    }

    function _moodyListed() internal returns (uint256) {
        bytes memory data = _data(seller, address(moody), 7, _listing(block.timestamp + 7 days, 2, _packages()));
        moody.mint(seller, 7);
        vm.prank(seller);
        moody.safeTransferFrom(seller, address(raffle), 7, data);
        return raffle.raffleCount();
    }

    // --- an NFT that cannot be delivered ---

    function test_noDeliveryNoPaymentAndRefundsAfterThreeDays() public {
        MoodyNft.Mood[5] memory moods = [
            MoodyNft.Mood.Refuse,
            MoodyNft.Mood.Pretend,
            MoodyNft.Mood.BurnGas,
            MoodyNft.Mood.Garbage,
            MoodyNft.Mood.Bomb
        ];
        uint256 id = _moodyDrawn();
        uint256 drawnAt = block.timestamp;
        for (uint256 i; i < moods.length; ++i) {
            uint256 snapshot = vm.snapshotState();
            moody.set(moods[i]);
            vm.expectRevert(LabxRaffleV4.NftNotDelivered.selector);
            raffle.settle(id);
            vm.warp(drawnAt + 3 days - 1);
            vm.expectRevert(LabxRaffleV4.NftNotDelivered.selector);
            raffle.settle(id);
            assertEq(usdc.balanceOf(seller), 0);

            vm.warp(drawnAt + 3 days);
            raffle.settle(id);
            _assertPhase(id, LabxRaffleV4.Phase.Cancelled);
            raffle.refund(id, _addresses(alice, bob));
            assertEq(usdc.balanceOf(alice), 30e6);
            assertEq(usdc.balanceOf(bob), 45e6);
            assertEq(usdc.balanceOf(seller), 0);
            assertEq(usdc.balanceOf(treasury), 0);

            // The NFT stays reserved for this raffle until it can go home.
            assertEq(raffle.heldBy(address(moody), 7), id);
            vm.expectRevert(LabxRaffleV4.NftNotDelivered.selector);
            raffle.returnNft(id);
            moody.set(MoodyNft.Mood.Normal);
            vm.prank(safe);
            vm.expectRevert(LabxRaffleV4.NotStray.selector);
            raffle.returnStrayNft(address(moody), 7, safe);
            vm.prank(stranger);
            raffle.returnNft(id);
            assertEq(moody.ownerOf(7), seller);
            vm.expectRevert(LabxRaffleV4.NothingToReturn.selector);
            raffle.returnNft(id);
            assertTrue(vm.revertToState(snapshot));
        }
    }

    function test_aTemporaryRefusalDelaysThePayoutAndNothingElse() public {
        uint256 id = _moodyDrawn();
        moody.set(MoodyNft.Mood.Refuse);
        vm.expectRevert(LabxRaffleV4.NftNotDelivered.selector);
        raffle.settle(id);
        moody.set(MoodyNft.Mood.Normal);
        // Even long after the limit, a prize that can be delivered is delivered.
        vm.warp(block.timestamp + 30 days);
        raffle.settle(id);
        assertEq(moody.ownerOf(7), alice);
        assertEq(usdc.balanceOf(seller), 71.25e6);
    }

    function test_refundsDoNotWaitForAnNftThatCannotGoHome() public {
        uint256 id = _moodyListed();
        _twoEntrants(id);
        moody.set(MoodyNft.Mood.BurnGas);
        vm.prank(safe);
        raffle.cancel(id);
        _assertPhase(id, LabxRaffleV4.Phase.Cancelled);
        raffle.refund(id, _addresses(alice, bob));
        assertEq(usdc.balanceOf(address(raffle)), 0);
        assertEq(raffle.heldBy(address(moody), 7), id);
    }

    /// @dev Someone who lost would like a refund instead. After the limit, sweep the gas they could send: a prize that
    ///      can be delivered is delivered or the call fails, and it never becomes a refund.
    function test_starvingADeliveryOfGasNeverTurnsAWinIntoARefund() public {
        uint256 id = _drawn(0);
        vm.warp(block.timestamp + 3 days);
        uint256 settled;
        for (uint256 gasLimit = 20_000; gasLimit < 1_400_000; gasLimit += gasLimit < 400_000 ? 1_500 : 20_000) {
            uint256 snapshot = vm.snapshotState();
            vm.cool(address(raffle));
            vm.cool(address(nft));
            vm.prank(bob);
            (bool ok,) = address(raffle).call{gas: gasLimit}(abi.encodeCall(raffle.settle, (id)));
            if (ok) {
                _assertPhase(id, LabxRaffleV4.Phase.Settled);
                assertEq(nft.ownerOf(1000), alice);
                assertEq(usdc.balanceOf(seller), 71.25e6);
                ++settled;
            } else {
                _assertPhase(id, LabxRaffleV4.Phase.Drawn);
            }
            assertTrue(vm.revertToState(snapshot));
        }
        assertGt(settled, 0);
    }

    /// @dev The other direction: a prize that never fits the delivery gas is refunded, and only with enough gas supplied.
    function test_aRefundNeedsProofThatTheDeliveryHadAllItsGas() public {
        uint256 id = _moodyDrawn();
        moody.set(MoodyNft.Mood.BurnGas);
        vm.warp(block.timestamp + 3 days);
        (bool ok,) = address(raffle).call{gas: 1_050_000}(abi.encodeCall(raffle.settle, (id)));
        assertFalse(ok);
        _assertPhase(id, LabxRaffleV4.Phase.Drawn);
        (ok,) = address(raffle).call{gas: 1_300_000}(abi.encodeCall(raffle.settle, (id)));
        assertTrue(ok);
        _assertPhase(id, LabxRaffleV4.Phase.Cancelled);
    }

    function test_onlyTheContractItselfCanDeliver() public {
        _dated();
        vm.prank(safe);
        vm.expectRevert(LabxRaffleV4.OnlySelf.selector);
        raffle.deliver(address(nft), 1000, safe);
    }

    // --- a collection that calls back in ---

    function test_aCollectionCannotReenterDuringAPayout() public {
        uint256 id = _moodyDrawn();
        uint256 other = _dated();
        bytes[] memory calls = new bytes[](8);
        calls[0] = abi.encodeCall(raffle.settle, (id));
        calls[1] = abi.encodeCall(raffle.cancel, (other));
        calls[2] = abi.encodeCall(raffle.buy, (other, 0, 1, TERMS));
        calls[3] = abi.encodeCall(raffle.refund, (id, _addresses(alice)));
        calls[4] = abi.encodeCall(raffle.withdraw, ());
        calls[5] = abi.encodeCall(raffle.returnNft, (id));
        calls[6] = abi.encodeCall(raffle.draw, (other));
        calls[7] = abi.encodeCall(raffle.onERC721Received, (address(moody), address(moody), 7, ""));
        for (uint256 i; i < calls.length; ++i) {
            uint256 snapshot = vm.snapshotState();
            moody.setAttack(address(raffle), calls[i]);
            raffle.settle(id);
            assertEq(moody.ownerOf(7), alice);
            assertEq(usdc.balanceOf(seller), 71.25e6);
            assertTrue(vm.revertToState(snapshot));
        }
    }

    // --- finding C1 of the November audit ---

    function test_aHeldNftCannotBeListedAgainByAStranger() public {
        LaxNft lax = new LaxNft();
        bytes memory listing = _listing(block.timestamp + 7 days, 2, _packages());
        bytes memory data = _data(seller, address(lax), 7, listing);
        lax.mint(seller, 7);
        vm.prank(seller);
        lax.safeTransferFrom(seller, address(raffle), 7, data);
        uint256 id = raffle.raffleCount();

        // The collection lets a stranger "send" the held token again. Even with a permit, it is already taken.
        data = _data(stranger, address(lax), 7, listing);
        vm.prank(stranger);
        vm.expectRevert(LabxRaffleV4.NftNotReceived.selector);
        lax.safeTransferFrom(stranger, address(raffle), 7, data);
        assertEq(raffle.heldBy(address(lax), 7), id);
        assertEq(raffle.raffleCount(), id);
    }

    // --- addresses USDC refuses to pay ---

    function test_aBlockedSellerDoesNotHoldUpTheWinner() public {
        uint256 id = _drawn(0);
        usdc.setBlocked(seller, true);
        vm.expectEmit(address(raffle));
        emit LabxRaffleV4.PaymentHeld(seller, 71.25e6);
        raffle.settle(id);
        assertEq(nft.ownerOf(1000), alice);
        assertEq(usdc.balanceOf(treasury), 3.75e6);
        assertEq(raffle.owed(seller), 71.25e6);

        vm.startPrank(seller);
        vm.expectRevert();
        raffle.withdraw();
        assertEq(raffle.owed(seller), 71.25e6);
        usdc.setBlocked(seller, false);
        raffle.withdraw();
        assertEq(usdc.balanceOf(seller), 71.25e6);
        vm.expectRevert(LabxRaffleV4.NothingOwed.selector);
        raffle.withdraw();
        vm.stopPrank();
        assertEq(usdc.balanceOf(address(raffle)), 0);
    }

    function test_aBlockedBuyerDoesNotHoldUpOtherRefunds() public {
        uint256 id = _dated();
        _twoEntrants(id);
        vm.prank(safe);
        raffle.cancel(id);
        usdc.setBlocked(alice, true);
        raffle.refund(id, _addresses(alice, bob));
        assertEq(usdc.balanceOf(bob), 45e6);
        assertEq(raffle.owed(alice), 30e6);
        raffle.refund(id, _addresses(alice));
        assertEq(raffle.owed(alice), 30e6);
        usdc.setBlocked(alice, false);
        vm.prank(alice);
        raffle.withdraw();
        assertEq(usdc.balanceOf(alice), 30e6);
    }

    /// @dev A payout never fails over what USDC answers. An empty answer counts as paid, as it does for every token library.
    ///      Any other wrong answer undoes that one transfer and keeps the money for its owner.
    function test_aStrangeAnswerFromUsdcNeverBlocksThePrize() public {
        uint256 id = _drawn(0);
        uint256 snapshot = vm.snapshotState();
        usdc.setReply(TestUsdc.Reply.Nothing);
        raffle.settle(id);
        assertEq(nft.ownerOf(1000), alice);
        assertEq(usdc.balanceOf(seller), 71.25e6);
        assertEq(raffle.owed(seller), 0);
        assertTrue(vm.revertToState(snapshot));

        TestUsdc.Reply[2] memory wrong = [TestUsdc.Reply.False, TestUsdc.Reply.Garbage];
        for (uint256 i; i < wrong.length; ++i) {
            snapshot = vm.snapshotState();
            usdc.setReply(wrong[i]);
            raffle.settle(id);
            assertEq(nft.ownerOf(1000), alice);
            assertEq(usdc.balanceOf(seller), 0);
            assertEq(raffle.owed(seller), 71.25e6);
            assertEq(usdc.balanceOf(address(raffle)), 75e6);
            usdc.setReply(TestUsdc.Reply.True);
            vm.prank(seller);
            raffle.withdraw();
            assertEq(usdc.balanceOf(seller), 71.25e6);
            assertTrue(vm.revertToState(snapshot));
        }
    }

    /// @dev If USDC ever blocks the raffle contract itself, nothing is lost: payouts are recorded and wait.
    function test_ifUsdcBlocksTheContractPaymentsWait() public {
        uint256 id = _drawn(0);
        usdc.setBlocked(address(raffle), true);
        raffle.settle(id);
        assertEq(nft.ownerOf(1000), alice);
        assertEq(raffle.owed(seller) + raffle.owed(treasury), 75e6);
        assertEq(usdc.balanceOf(address(raffle)), 75e6);
    }
}
