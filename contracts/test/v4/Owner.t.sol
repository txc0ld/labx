// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {LabxRaffleV4} from "../../src/LabxRaffleV4.sol";
import {RaffleFixture} from "./Fixture.sol";

/// @dev What LABx can and cannot do.
contract OwnerTest is RaffleFixture {
    function test_aNewContractIsPausedAndOwnedByTheSafe() public {
        LabxRaffleV4 fresh = new LabxRaffleV4(_config());
        assertTrue(fresh.paused());
        assertEq(fresh.owner(), safe);
        assertEq(fresh.treasury(), treasury);
        assertEq(fresh.verifier(), verifier);
        assertEq(fresh.feeBps(), 500);
    }

    function test_theContractRefusesAWrongSetup() public {
        LabxRaffleV4.Config memory config = _config();
        config.feeBps = 1001;
        vm.expectRevert(LabxRaffleV4.BadConfig.selector);
        new LabxRaffleV4(config);
        config = _config();
        config.treasury = address(0);
        vm.expectRevert(LabxRaffleV4.BadConfig.selector);
        new LabxRaffleV4(config);
        config = _config();
        config.usdc = makeAddr("not a contract");
        vm.expectRevert(LabxRaffleV4.BadConfig.selector);
        new LabxRaffleV4(config);
        config = _config();
        config.vrf = makeAddr("not a contract");
        vm.expectRevert(LabxRaffleV4.BadConfig.selector);
        new LabxRaffleV4(config);
        config = _config();
        config.owner = address(0);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new LabxRaffleV4(config);
    }

    function test_onlyTheOwnerCanChangeSettings() public {
        bytes[] memory calls = new bytes[](6);
        calls[0] = abi.encodeCall(raffle.setPaused, (true));
        calls[1] = abi.encodeCall(raffle.setFee, (0));
        calls[2] = abi.encodeCall(raffle.setTreasury, (stranger));
        calls[3] = abi.encodeCall(raffle.setVerifier, (stranger));
        calls[4] = abi.encodeCall(raffle.returnStrayNft, (address(nft), 1, stranger));
        calls[5] = abi.encodeCall(raffle.transferOwnership, (stranger));
        address[3] memory callers = [stranger, seller, verifier];
        for (uint256 i; i < calls.length; ++i) {
            for (uint256 j; j < callers.length; ++j) {
                vm.prank(callers[j]);
                (bool ok, bytes memory reason) = address(raffle).call(calls[i]);
                assertFalse(ok);
                assertEq(reason, abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, callers[j]));
            }
        }
    }

    function test_theFeeCanChangeForNewRafflesOnlyAndNeverPassesTenPercent() public {
        uint256 id = _dated();
        vm.startPrank(safe);
        raffle.setFee(1000);
        vm.expectRevert(LabxRaffleV4.BadConfig.selector);
        raffle.setFee(1001);
        vm.stopPrank();
        assertEq(_raffle(id).feeBps, 500);
        _twoEntrants(id);
        vrf.fulfill(_endAndDraw(id), 0);
        raffle.settle(id);
        assertEq(usdc.balanceOf(treasury), 3.75e6);
        assertEq(_raffle(_openEnded()).feeBps, 1000);
    }

    function test_theFeeGoesToTheCurrentTreasury() public {
        uint256 id = _drawn(0);
        address next = makeAddr("next treasury");
        vm.startPrank(safe);
        vm.expectRevert(LabxRaffleV4.BadConfig.selector);
        raffle.setTreasury(address(0));
        vm.expectRevert(LabxRaffleV4.BadConfig.selector);
        raffle.setTreasury(address(raffle));
        raffle.setTreasury(next);
        vm.stopPrank();
        raffle.settle(id);
        assertEq(usdc.balanceOf(next), 3.75e6);
    }

    function test_pausingStopsListingAndBuyingAndNothingElse() public {
        uint256 ending = _openEnded();
        uint256 drawing = _dated();
        uint256 failing = _list(block.timestamp + 7 days, 3);
        _twoEntrants(ending);
        _twoEntrants(drawing);
        _twoEntrants(failing);
        vm.prank(safe);
        raffle.setPaused(true);

        nft.mint(seller, 1);
        bytes memory data = _data(seller, address(nft), 1, _listing(0, 1, _packages()));
        vm.prank(seller);
        vm.expectRevert(LabxRaffleV4.IsPaused.selector);
        nft.safeTransferFrom(seller, address(raffle), 1, data);
        vm.prank(alice);
        vm.expectRevert(LabxRaffleV4.IsPaused.selector);
        raffle.buy(drawing, 0, 1, TERMS);

        vm.prank(seller);
        raffle.goAhead(ending);
        assertTrue(vrf.fulfill(_endAndDraw(drawing), 0));
        raffle.settle(drawing);
        raffle.cancel(failing);
        raffle.refund(failing, _addresses(alice, bob));
        assertEq(nft.ownerOf(1001), alice);
        assertEq(nft.ownerOf(1002), seller);
    }

    /// @dev The owner's whole reach over a live raffle: it can only be called off before the draw.
    function test_theOwnerCannotTakeAPrizeOrMoney() public {
        uint256 id = _dated();
        _twoEntrants(id);
        vm.startPrank(safe);
        vm.expectRevert(LabxRaffleV4.NotStray.selector);
        raffle.returnStrayNft(address(nft), 1000, safe);
        // USDC's transferFrom has the same selector as an NFT's, so it is refused by name.
        vm.expectRevert(LabxRaffleV4.NotStray.selector);
        raffle.returnStrayNft(address(usdc), 75e6, safe);
        vm.expectRevert(LabxRaffleV4.OnlySelf.selector);
        raffle.deliver(address(nft), 1000, safe);
        vm.expectRevert(LabxRaffleV4.OnlySelf.selector);
        raffle.deliver(address(usdc), 75e6, safe);
        vm.expectRevert(LabxRaffleV4.OnlySelf.selector);
        raffle.sendUsdc(safe, 75e6);
        vm.expectRevert(LabxRaffleV4.NothingOwed.selector);
        raffle.withdraw(safe);
        vm.stopPrank();
        assertEq(nft.ownerOf(1000), address(raffle));
        assertEq(usdc.balanceOf(address(raffle)), 75e6);
    }

    function test_anNftSentByMistakeCanBeSentBack() public {
        nft.mint(alice, 5);
        vm.prank(alice);
        nft.transferFrom(alice, address(raffle), 5);
        assertEq(raffle.raffleCount(), 0);
        vm.prank(safe);
        raffle.returnStrayNft(address(nft), 5, alice);
        assertEq(nft.ownerOf(5), alice);
    }

    /// @dev Without an owner nobody could replace a leaked verifier key.
    function test_theContractAlwaysHasAnOwner() public {
        vm.prank(safe);
        vm.expectRevert(LabxRaffleV4.BadConfig.selector);
        raffle.renounceOwnership();
        assertEq(raffle.owner(), safe);
    }

    function test_ownershipMovesInTwoSteps() public {
        vm.prank(safe);
        raffle.transferOwnership(alice);
        assertEq(raffle.owner(), safe);
        vm.prank(alice);
        raffle.acceptOwnership();
        assertEq(raffle.owner(), alice);
    }
}
