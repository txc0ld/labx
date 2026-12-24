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
        RefuseTarget,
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

    function refuse(address account) external {
        (target, mood) = (account, Mood.RefuseTarget);
    }

    function setAttack(address to, bytes calldata data) external {
        (target, attack, mood) = (to, data, Mood.Reenter);
    }

    function transferFrom(address from, address to, uint256 tokenId) public override {
        if (mood == Mood.Refuse || (mood == Mood.RefuseTarget && to == target)) revert("no transfers");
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

    function test_noDeliveryNoPaymentAndRefundsThreeDaysAfterThatIsShown() public {
        MoodyNft.Mood[5] memory moods = [
            MoodyNft.Mood.Refuse,
            MoodyNft.Mood.Pretend,
            MoodyNft.Mood.BurnGas,
            MoodyNft.Mood.Garbage,
            MoodyNft.Mood.Bomb
        ];
        uint256 id = _moodyDrawn();
        // The three days count from when a failure was shown, not from the draw.
        vm.warp(block.timestamp + 2 days);
        for (uint256 i; i < moods.length; ++i) {
            uint256 snapshot = vm.snapshotState();
            moody.set(moods[i]);
            vm.expectEmit(address(raffle));
            emit LabxRaffleV4.DeliveryFailed(id);
            raffle.settle(id);
            _assertPhase(id, LabxRaffleV4.Phase.Drawn);
            assertEq(raffle.winnerOf(id), alice);
            uint256 shownAt = block.timestamp;
            vm.warp(shownAt + 3 days - 1);
            vm.expectRevert(LabxRaffleV4.NftNotDelivered.selector);
            raffle.settle(id);
            assertEq(usdc.balanceOf(seller), 0);

            vm.warp(shownAt + 3 days);
            raffle.settle(id);
            _assertPhase(id, LabxRaffleV4.Phase.Cancelled);
            assertEq(raffle.winnerOf(id), address(0));
            _refundEverythingAndReturnTheNft(id);
            assertTrue(vm.revertToState(snapshot));
        }
    }

    function _refundEverythingAndReturnTheNft(uint256 id) internal {
        raffle.refund(id, _addresses(alice, bob));
        assertEq(usdc.balanceOf(alice), 30e6);
        assertEq(usdc.balanceOf(bob), 45e6);
        assertEq(usdc.balanceOf(seller), 0);
        assertEq(usdc.balanceOf(treasury), 0);

        // The NFT stays reserved for this raffle until it can go home.
        assertTrue(raffle.getRaffle(id).nftHeld);
        vm.expectRevert(LabxRaffleV4.NftNotDelivered.selector);
        raffle.returnNft(id);
        moody.set(MoodyNft.Mood.Normal);
        vm.prank(safe);
        vm.expectRevert(LabxRaffleV4.NotStray.selector);
        raffle.returnStrayNft(address(moody), 7, safe);
        vm.prank(stranger);
        raffle.returnNft(id);
        assertEq(moody.ownerOf(7), seller);
        assertFalse(raffle.getRaffle(id).nftHeld);
        vm.expectRevert(LabxRaffleV4.NothingToReturn.selector);
        raffle.returnNft(id);
    }

    /// @dev A collection that only refuses the winner: the seller gets the NFT back in the same call that opens refunds.
    function test_ifOnlyTheWinnerIsRefusedTheNftGoesStraightBackToTheSeller() public {
        uint256 id = _moodyDrawn();
        moody.refuse(alice);
        raffle.settle(id);
        vm.warp(block.timestamp + 3 days);
        vm.expectEmit(address(raffle));
        emit LabxRaffleV4.NftReturned(id, seller);
        raffle.settle(id);
        _assertPhase(id, LabxRaffleV4.Phase.Cancelled);
        assertEq(moody.ownerOf(7), seller);
        assertFalse(raffle.getRaffle(id).nftHeld);
        raffle.refund(id, _addresses(alice, bob));
        assertEq(_raffle(id).balance, 0);
    }

    /// @dev However late it is, one failed delivery never costs the winner the prize. It only starts the three days.
    function test_oneFailureLongAfterTheDrawDoesNotVoidAWin() public {
        uint256 id = _moodyDrawn();
        vm.warp(block.timestamp + 30 days);
        moody.set(MoodyNft.Mood.Refuse);
        vm.prank(bob);
        raffle.settle(id);
        _assertPhase(id, LabxRaffleV4.Phase.Drawn);
        moody.set(MoodyNft.Mood.Normal);
        vm.warp(block.timestamp + 30 days);
        raffle.settle(id);
        assertEq(moody.ownerOf(7), alice);
        assertEq(usdc.balanceOf(seller), 71.25e6);
    }

    function test_aTemporaryRefusalDelaysThePayoutAndNothingElse() public {
        uint256 id = _moodyDrawn();
        moody.set(MoodyNft.Mood.Refuse);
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

    /// @dev Someone who lost would like a refund instead. Sweep the gas they could send, right after the draw and long
    ///      after a real failure: a prize that can be delivered is delivered or the call fails. Nothing else changes.
    function test_starvingADeliveryOfGasNeverTurnsAWinIntoARefund() public {
        uint256 id = _moodyDrawn();
        _sweepGas(id);
        moody.set(MoodyNft.Mood.Refuse);
        raffle.settle(id);
        moody.set(MoodyNft.Mood.Normal);
        vm.warp(block.timestamp + 3 days);
        _sweepGas(id);
    }

    function _sweepGas(uint256 id) internal {
        uint256 settled;
        bytes32 before = keccak256(abi.encode(raffle.getRaffle(id)));
        for (uint256 gasLimit = 20_000; gasLimit < 4_000_000; gasLimit += gasLimit < 900_000 ? 4_000 : 100_000) {
            uint256 snapshot = vm.snapshotState();
            vm.cool(address(raffle));
            vm.cool(address(moody));
            vm.prank(bob);
            (bool ok,) = address(raffle).call{gas: gasLimit}(abi.encodeCall(raffle.settle, (id)));
            if (ok) {
                _assertPhase(id, LabxRaffleV4.Phase.Settled);
                assertEq(moody.ownerOf(7), alice);
                assertEq(usdc.balanceOf(seller), 71.25e6);
                ++settled;
            } else {
                assertEq(keccak256(abi.encode(raffle.getRaffle(id))), before, "a failed call changed something");
            }
            assertTrue(vm.revertToState(snapshot));
        }
        assertGt(settled, 0);
    }

    /// @dev A wallet sends the least gas a call succeeds with. Whatever that is, a cancel that succeeds has returned the NFT.
    function test_aCancelNeverLeavesTheNftBehindForLackOfGas() public {
        uint256 id = _moodyListed();
        uint256 cancelled;
        for (uint256 gasLimit = 20_000; gasLimit < 600_000; gasLimit += 2_000) {
            uint256 snapshot = vm.snapshotState();
            vm.cool(address(raffle));
            vm.cool(address(moody));
            vm.prank(seller);
            (bool ok,) = address(raffle).call{gas: gasLimit}(abi.encodeCall(raffle.cancel, (id)));
            if (ok) {
                assertEq(moody.ownerOf(7), seller);
                assertFalse(raffle.getRaffle(id).nftHeld);
                ++cancelled;
            } else {
                _assertPhase(id, LabxRaffleV4.Phase.Open);
            }
            assertTrue(vm.revertToState(snapshot));
        }
        assertGt(cancelled, 0);
    }

    /// @dev The other direction: a failure is recorded, and later leads to refunds, only if the delivery had all its gas.
    function test_aFailureCountsOnlyIfTheDeliveryHadAllItsGas() public {
        uint256 id = _moodyDrawn();
        moody.set(MoodyNft.Mood.BurnGas);
        for (uint256 i; i < 2; ++i) {
            (bool ok,) = address(raffle).call{gas: 3_150_000}(abi.encodeCall(raffle.settle, (id)));
            assertFalse(ok);
            _assertPhase(id, LabxRaffleV4.Phase.Drawn);
            assertEq(_raffle(id).deliveryFailed, i == 1);
            // Calling the raffle off also tries to return the NFT, which needs the same gas again.
            (ok,) = address(raffle).call{gas: 3_600_000 * (i + 1)}(abi.encodeCall(raffle.settle, (id)));
            assertTrue(ok);
            vm.warp(block.timestamp + 3 days);
        }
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
        calls[4] = abi.encodeCall(raffle.withdraw, (alice));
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

        // Anyone can send it on for them, and it can only go to them.
        vm.startPrank(stranger);
        vm.expectRevert();
        raffle.withdraw(seller);
        assertEq(raffle.owed(seller), 71.25e6);
        usdc.setBlocked(seller, false);
        raffle.withdraw(seller);
        assertEq(usdc.balanceOf(seller), 71.25e6);
        vm.expectRevert(LabxRaffleV4.NothingOwed.selector);
        raffle.withdraw(seller);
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
        raffle.withdraw(alice);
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
            raffle.withdraw(seller);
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
