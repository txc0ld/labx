// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {LabxRaffleV4} from "../../src/LabxRaffleV4.sol";
import {RaffleFixture, TestNft} from "./Fixture.sol";

contract ListingTest is RaffleFixture {
    function test_oneTransferListsTheNftAndSalesAreOpen() public {
        uint256 endsAt = block.timestamp + 7 days;
        bytes memory data = _data(seller, address(nft), 1000, _listing(endsAt, 2, _packages()));
        nft.mint(seller, 1000);
        vm.expectEmit(address(raffle));
        emit LabxRaffleV4.Listed(1, seller, address(nft), 1000, 2, endsAt, false);
        vm.prank(seller);
        nft.safeTransferFrom(seller, address(raffle), 1000, data);

        uint256 id = 1;
        assertEq(raffle.raffleCount(), id);
        assertEq(nft.ownerOf(1000), address(raffle));
        assertEq(raffle.heldBy(address(nft), 1000), id);
        LabxRaffleV4.RaffleView memory v = raffle.getRaffle(id);
        (LabxRaffleV4.Raffle memory r, LabxRaffleV4.Package[] memory packages) = (v.raffle, v.packages);
        assertTrue(v.nftHeld);
        assertEq(v.winner, address(0));
        assertEq(v.totalEntries, 0);
        assertEq(uint256(r.phase), uint256(LabxRaffleV4.Phase.Open));
        assertEq(r.seller, seller);
        assertEq(r.nft, address(nft));
        assertEq(r.tokenId, 1000);
        assertEq(r.minEntrants, 2);
        assertEq(r.entrants, 0);
        assertEq(r.endsAt, endsAt);
        assertEq(r.openEnded, false);
        assertEq(r.feeBps, 500);
        assertEq(r.packagesLeft, 120);
        assertEq(r.listedAt, block.timestamp);
        assertEq(packages.length, 2);
        assertEq(packages[0].price, 10e6);
        assertEq(packages[0].entries, 1);
        assertEq(packages[0].supply, 100);
        assertEq(packages[1].price, 45e6);
        assertEq(packages[1].entries, 5);
        assertEq(packages[1].supply, 20);
        _buy(alice, id, 0, 1);
    }

    function test_withoutAnEndDateSalesStopAfter180Days() public {
        uint256 id = _openEnded();
        assertEq(_raffle(id).endsAt, block.timestamp + 180 days);
        assertTrue(_raffle(id).openEnded);
    }

    function test_endDateMustBeInTheFutureAndWithin180Days() public {
        _refuse(_listing(block.timestamp, 1, _packages()), LabxRaffleV4.BadListing.selector);
        _refuse(_listing(block.timestamp + 180 days + 1, 1, _packages()), LabxRaffleV4.BadListing.selector);
        _send(2, _listing(block.timestamp + 180 days, 1, _packages()));
        _send(3, _listing(block.timestamp + 1, 1, _packages()));
    }

    function test_minimumEntrantsMustBeReachable() public {
        _refuse(_listing(0, 0, _onePackage(1e6, 1, 5)), LabxRaffleV4.BadListing.selector);
        _refuse(_listing(0, 6, _onePackage(1e6, 1, 5)), LabxRaffleV4.BadListing.selector);
        _send(2, _listing(0, 5, _onePackage(1e6, 1, 5)));
        // Only the first package counts towards the minimum: 100 of it here, and 20 of the other.
        _refuse(_listing(0, 101, _packages()), LabxRaffleV4.BadListing.selector);
        _send(3, _listing(0, 100, _packages()));
    }

    function test_theCheapestPackageComesFirst() public {
        LabxRaffleV4.PackageInput[] memory packages = _repeat(3);
        packages[2].price = packages[0].price - 1;
        _refuse(_listing(0, 1, packages), LabxRaffleV4.BadListing.selector);
        packages[2].price = packages[0].price;
        _send(2, _listing(0, 1, packages));
    }

    function test_oneToFivePackagesEachWithAPriceEntriesAndSupply() public {
        _refuse(_listing(0, 1, new LabxRaffleV4.PackageInput[](0)), LabxRaffleV4.BadListing.selector);
        _refuse(_listing(0, 1, _repeat(6)), LabxRaffleV4.BadListing.selector);
        _refuse(_listing(0, 1, _onePackage(0, 1, 5)), LabxRaffleV4.BadListing.selector);
        _refuse(_listing(0, 1, _onePackage(1e6, 0, 5)), LabxRaffleV4.BadListing.selector);
        _refuse(_listing(0, 1, _onePackage(1e6, 1, 0)), LabxRaffleV4.BadListing.selector);
        _send(2, _listing(0, 1, _repeat(5)));
        // More than 2^32 - 1 packages in all would overflow the counters.
        LabxRaffleV4.PackageInput[] memory tooMany = _repeat(2);
        tooMany[0].supply = type(uint32).max;
        nft.mint(seller, 3);
        bytes memory data = _data(seller, address(nft), 3, _listing(0, 1, tooMany));
        vm.prank(seller);
        vm.expectRevert(stdError_arithmetic());
        nft.safeTransferFrom(seller, address(raffle), 3, data);
    }

    function test_permitMustComeFromTheVerifierForExactlyThisListing() public {
        bytes memory listing = _listing(0, 1, _packages());
        bytes32 hash = keccak256(listing);
        uint256 expiry = block.timestamp + 1 hours;
        (, uint256 otherKey) = makeAddrAndKey("impostor");
        address other = address(new TestNft());
        address here = address(raffle);
        uint256 chain = block.chainid;
        bytes[] memory permits = new bytes[](7);
        permits[0] = _signPermit(otherKey, here, chain, seller, address(nft), 1, hash, expiry);
        permits[1] = _signPermit(verifierKey, here, chain, alice, address(nft), 1, hash, expiry);
        permits[2] = _signPermit(verifierKey, here, chain, seller, other, 1, hash, expiry);
        permits[3] = _signPermit(verifierKey, here, chain, seller, address(nft), 2, hash, expiry);
        permits[4] = _signPermit(verifierKey, here, 1, seller, address(nft), 1, hash, expiry);
        permits[5] = _signPermit(verifierKey, other, chain, seller, address(nft), 1, hash, expiry);
        permits[6] = _signPermit(verifierKey, here, chain, seller, address(nft), 1, hash, expiry - 1);
        for (uint256 i; i < permits.length; ++i) {
            _refuseData(
                abi.encode(listing, expiry, permits[i]), abi.encodeWithSelector(LabxRaffleV4.BadPermit.selector)
            );
        }
        // Not a signature at all.
        _refuseData(
            abi.encode(listing, expiry, hex"1234"),
            abi.encodeWithSelector(ECDSA.ECDSAInvalidSignatureLength.selector, 2)
        );
        // The same permit with nothing changed works.
        bytes memory good = _signPermit(verifierKey, here, chain, seller, address(nft), 1, hash, expiry);
        nft.mint(seller, 1);
        vm.prank(seller);
        nft.safeTransferFrom(seller, address(raffle), 1, abi.encode(listing, expiry, good));
    }

    /// @dev What LABx checked is what goes live: no term can change between the check and the listing.
    function test_nothingInAListingCanChangeAfterLabxSignedIt() public {
        uint256 expiry = block.timestamp + 1 hours;
        bytes32 signed = keccak256(_listing(block.timestamp + 7 days, 2, _packages()));
        bytes memory permit =
            _signPermit(verifierKey, address(raffle), block.chainid, seller, address(nft), 1, signed, expiry);
        LabxRaffleV4.PackageInput[] memory cheaper = _packages();
        cheaper[0].price -= 1;
        LabxRaffleV4.PackageInput[] memory moreEntries = _packages();
        moreEntries[1].entries += 1;
        LabxRaffleV4.PackageInput[] memory moreSupply = _packages();
        moreSupply[1].supply += 1;
        bytes[] memory changed = new bytes[](5);
        changed[0] = _listing(block.timestamp + 8 days, 2, _packages());
        changed[1] = _listing(block.timestamp + 7 days, 1, _packages());
        changed[2] = _listing(block.timestamp + 7 days, 2, cheaper);
        changed[3] = _listing(block.timestamp + 7 days, 2, moreEntries);
        changed[4] = _listing(block.timestamp + 7 days, 2, moreSupply);
        for (uint256 i; i < changed.length; ++i) {
            _refuseData(abi.encode(changed[i], expiry, permit), abi.encodeWithSelector(LabxRaffleV4.BadPermit.selector));
        }
    }

    function test_permitExpires() public {
        bytes memory data = _data(seller, address(nft), 1, _listing(0, 1, _packages()));
        vm.warp(block.timestamp + 1 hours + 1);
        _refuseData(data, abi.encodeWithSelector(LabxRaffleV4.PermitExpired.selector));
        vm.warp(block.timestamp - 1);
        nft.mint(seller, 1);
        vm.prank(seller);
        nft.safeTransferFrom(seller, address(raffle), 1, data);
    }

    /// @dev The seller is never charged a share other than the one they were shown.
    function test_aListingFailsIfLabxsShareChangedInTheMeantime() public {
        bytes memory shownFivePercent = _listing(0, 1, _packages());
        vm.prank(safe);
        raffle.setFee(1000);
        _refuse(shownFivePercent, LabxRaffleV4.FeeChanged.selector);
        vm.prank(safe);
        raffle.setFee(400);
        _refuse(shownFivePercent, LabxRaffleV4.FeeChanged.selector);
    }

    function test_noVerifierMeansNoListings() public {
        vm.prank(safe);
        raffle.setVerifier(address(0));
        _refuse(_listing(0, 1, _packages()), LabxRaffleV4.BadPermit.selector);
    }

    function test_anApprovedThirdPartyCannotListForTheSeller() public {
        nft.mint(seller, 1);
        vm.prank(seller);
        nft.setApprovalForAll(stranger, true);
        bytes memory data = _data(seller, address(nft), 1, _listing(0, 1, _onePackage(1, 1, 1)));
        vm.prank(stranger);
        vm.expectRevert(LabxRaffleV4.OnlySellerCanList.selector);
        nft.safeTransferFrom(seller, address(raffle), 1, data);
    }

    function test_aSafeTransferWithoutAListingLeavesTheNftWithItsOwner() public {
        nft.mint(seller, 1);
        vm.startPrank(seller);
        vm.expectRevert();
        nft.safeTransferFrom(seller, address(raffle), 1);
        vm.expectRevert();
        nft.safeTransferFrom(seller, address(raffle), 1, "hello");
        vm.stopPrank();
        assertEq(nft.ownerOf(1), seller);
    }

    function test_nobodyCanListAnNftTheyDidNotSend() public {
        // Calling the hook directly makes the caller the "collection", which does not hold any token here.
        bytes memory data = _data(seller, address(nft), 1, _listing(0, 1, _packages()));
        vm.prank(seller);
        vm.expectRevert(LabxRaffleV4.BadPermit.selector);
        raffle.onERC721Received(seller, seller, 1, data);
        // Even the real collection must have handed the token over.
        nft.mint(seller, 1);
        vm.prank(address(nft));
        vm.expectRevert(LabxRaffleV4.NftNotReceived.selector);
        raffle.onERC721Received(seller, seller, 1, data);
    }

    function test_theSameNftCanBeListedAgainAfterItComesBack() public {
        uint256 id = _openEnded();
        bytes memory data = _data(seller, address(nft), 1000, _listing(0, 1, _packages()));
        vm.startPrank(seller);
        raffle.cancel(id);
        nft.safeTransferFrom(seller, address(raffle), 1000, data);
        vm.stopPrank();
        assertEq(raffle.heldBy(address(nft), 1000), 2);
        _assertPhase(2, LabxRaffleV4.Phase.Open);
    }

    function test_anUnknownRaffleHasNoPhaseAndAcceptsNothing() public {
        assertEq(uint256(_raffle(9).phase), uint256(LabxRaffleV4.Phase.None));
        assertFalse(raffle.getRaffle(9).nftHeld);
        assertFalse(raffle.getRaffle(0).nftHeld);
        vm.expectRevert(LabxRaffleV4.NotOnSale.selector);
        raffle.buy(9, 0, 1, TERMS);
        vm.expectRevert(LabxRaffleV4.NotEnded.selector);
        raffle.draw(9);
        vm.expectRevert(LabxRaffleV4.CannotCancel.selector);
        raffle.cancel(9);
        vm.expectRevert(LabxRaffleV4.NotDrawn.selector);
        raffle.settle(9);
        vm.prank(address(0));
        vm.expectRevert(LabxRaffleV4.CannotGoAhead.selector);
        raffle.goAhead(9);
    }

    function _refuse(bytes memory listing, bytes4 reason) internal {
        _refuseData(_data(seller, address(nft), 1, listing), abi.encodeWithSelector(reason));
    }

    function _refuseData(bytes memory data, bytes memory reason) internal {
        uint256 snapshot = vm.snapshotState();
        nft.mint(seller, 1);
        vm.prank(seller);
        vm.expectRevert(reason);
        nft.safeTransferFrom(seller, address(raffle), 1, data);
        assertEq(nft.ownerOf(1), seller);
        assertTrue(vm.revertToState(snapshot));
    }

    function _repeat(uint256 count) internal pure returns (LabxRaffleV4.PackageInput[] memory list) {
        list = new LabxRaffleV4.PackageInput[](count);
        for (uint256 i; i < count; ++i) {
            list[i] = LabxRaffleV4.PackageInput({price: uint64((i + 1) * 1e6), entries: uint24(i + 1), supply: 10});
        }
    }

    function stdError_arithmetic() internal pure returns (bytes memory) {
        return abi.encodeWithSignature("Panic(uint256)", 0x11);
    }
}
