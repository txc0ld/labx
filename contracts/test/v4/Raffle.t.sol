// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {LabxRaffleV4} from "../../src/LabxRaffleV4.sol";
import {RaffleFixture} from "./Fixture.sol";

/// @dev One raffle from the first sale to its end, by the rules in docs/build/raffle-v4-20261224.md.
contract RaffleTest is RaffleFixture {
    // --- buying ---

    function test_aBuyerPaysExactlyThePackagePriceAndGetsItsEntries() public {
        uint256 id = _dated();
        usdc.mint(alice, 100e6);
        vm.startPrank(alice);
        usdc.approve(address(raffle), 45e6);
        vm.expectEmit(address(raffle));
        emit LabxRaffleV4.Purchased(id, alice, 1, 1, 5, 45e6, TERMS);
        raffle.buy(id, 1, 1, TERMS);
        vm.stopPrank();

        assertEq(usdc.balanceOf(alice), 55e6);
        assertEq(usdc.balanceOf(address(raffle)), 45e6);
        (uint256 paid, uint256 entries) = raffle.entrantOf(id, alice);
        assertEq(paid, 45e6);
        assertEq(entries, 5);
        assertEq(raffle.totalEntries(id), 5);
        assertEq(_raffle(id).balance, 45e6);
        assertEq(_raffle(id).packagesLeft, 119);
    }

    function test_theTermsABuyerSendsAreRecordedAsSent() public {
        uint256 id = _dated();
        usdc.mint(alice, 10e6);
        vm.startPrank(alice);
        usdc.approve(address(raffle), 10e6);
        vm.expectEmit(address(raffle));
        emit LabxRaffleV4.Purchased(id, alice, 0, 1, 1, 10e6, keccak256("other terms"));
        raffle.buy(id, 0, 1, keccak256("other terms"));
        vm.stopPrank();
    }

    function test_entrantsAreCountedOncePerWallet() public {
        uint256 id = _dated();
        _buy(alice, id, 0, 1);
        _buy(alice, id, 0, 4);
        _buy(alice, id, 1, 1);
        assertEq(_raffle(id).entrants, 1);
        _buy(bob, id, 0, 1);
        assertEq(_raffle(id).entrants, 2);
    }

    function test_theSellerCannotEnterTheirOwnRaffle() public {
        uint256 id = _dated();
        vm.prank(seller);
        vm.expectRevert(LabxRaffleV4.SellerCannotEnter.selector);
        raffle.buy(id, 0, 1, TERMS);
    }

    function test_nobodyCanBuyMoreThanIsLeft() public {
        uint256 id = _dated();
        _buy(alice, id, 1, 19);
        vm.startPrank(bob);
        vm.expectRevert(LabxRaffleV4.NotEnoughLeft.selector);
        raffle.buy(id, 1, 2, TERMS);
        vm.expectRevert(LabxRaffleV4.NotEnoughLeft.selector);
        raffle.buy(id, 1, 0, TERMS);
        vm.expectRevert(LabxRaffleV4.NotEnoughLeft.selector);
        raffle.buy(id, 2, 1, TERMS);
        vm.stopPrank();
        _buy(bob, id, 1, 1);
    }

    /// @dev Once, anyone could buy every package of a raffle below its minimum, cancel it and take the money back, all with
    ///      borrowed USDC. Now the last packages are kept for as many new entrants as the raffle still needs.
    function test_nobodyCanBuyARaffleOutBelowItsMinimum() public {
        uint256 id = _send(1, _listing(block.timestamp + 7 days, 4, _onePackage(10e6, 1, 10)));
        usdc.mint(stranger, 1000e6);
        vm.startPrank(stranger);
        usdc.approve(address(raffle), 1000e6);
        vm.expectRevert(LabxRaffleV4.ReservedForNewEntrants.selector);
        raffle.buy(id, 0, 10, TERMS);
        vm.expectRevert(LabxRaffleV4.ReservedForNewEntrants.selector);
        raffle.buy(id, 0, 8, TERMS);
        raffle.buy(id, 0, 7, TERMS);
        vm.expectRevert(LabxRaffleV4.ReservedForNewEntrants.selector);
        raffle.buy(id, 0, 1, TERMS);
        vm.expectRevert(LabxRaffleV4.CannotCancel.selector);
        raffle.cancel(id);
        vm.stopPrank();

        // A new entrant can take one of the last three, but not two.
        usdc.mint(alice, 20e6);
        vm.startPrank(alice);
        usdc.approve(address(raffle), 20e6);
        vm.expectRevert(LabxRaffleV4.ReservedForNewEntrants.selector);
        raffle.buy(id, 0, 2, TERMS);
        vm.stopPrank();
        _buy(alice, id, 0, 1);
        _buy(bob, id, 0, 1);
        _buy(carol, id, 0, 1);
        assertEq(_raffle(id).entrants, 4);
        assertEq(_raffle(id).endsAt, block.timestamp);
        _draw(id);
    }

    /// @dev One wallet cannot take every cheap package and leave new entrants only the dear ones.
    function test_theCheapestPackageIsKeptForNewEntrants() public {
        LabxRaffleV4.PackageInput[] memory packages = new LabxRaffleV4.PackageInput[](2);
        packages[0] = LabxRaffleV4.PackageInput({price: 10e6, entries: 1, supply: 20});
        packages[1] = LabxRaffleV4.PackageInput({price: 1000e6, entries: 150, supply: 5});
        uint256 id = _send(1, _listing(block.timestamp + 7 days, 10, packages));
        usdc.mint(stranger, 10_000e6);
        vm.startPrank(stranger);
        usdc.approve(address(raffle), 10_000e6);
        vm.expectRevert(LabxRaffleV4.ReservedForNewEntrants.selector);
        raffle.buy(id, 0, 20, TERMS);
        raffle.buy(id, 0, 11, TERMS);
        vm.expectRevert(LabxRaffleV4.ReservedForNewEntrants.selector);
        raffle.buy(id, 0, 1, TERMS);
        // The dear ones are not kept for anyone.
        raffle.buy(id, 1, 5, TERMS);
        vm.stopPrank();
        for (uint160 i = 1; i <= 9; ++i) {
            _buy(address(0x2000 + i), id, 0, 1);
        }
        assertEq(_raffle(id).entrants, 10);
        _draw(id);
    }

    /// @dev Whatever people buy, new entrants can always reach the minimum with the cheapest package, nobody is refused
    ///      without that reason or empty stock, and a raffle that sells out can be drawn.
    function testFuzz_theMinimumStaysInReach(uint256 seed, uint32 supply, uint32 minimum) public {
        supply = uint32(bound(supply, 1, 20));
        minimum = uint32(bound(minimum, 1, supply));
        LabxRaffleV4.PackageInput[] memory packages = new LabxRaffleV4.PackageInput[](2);
        packages[0] = LabxRaffleV4.PackageInput({price: 1e6, entries: 1, supply: supply});
        packages[1] = LabxRaffleV4.PackageInput({price: 2e6, entries: 3, supply: 1 + supply / 2});
        uint256 id = _send(1, _listing(block.timestamp + 7 days, minimum, packages));
        uint256[2] memory left = [uint256(supply), 1 + supply / 2];
        uint256 entrants;
        for (uint256 i; left[0] + left[1] > 0; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            address buyer = address(uint160(0x1000 + r % 40));
            uint256 packageId = r >> 8 & 1;
            uint256 quantity = 1 + (r >> 16) % 4;
            (uint256 paid,) = raffle.entrantOf(id, buyer);
            uint256 entrantsAfter = entrants + (paid == 0 ? 1 : 0);
            uint256 cheapAfter = packageId == 0 && quantity <= left[0] ? left[0] - quantity : left[0];
            bool allowed = quantity <= left[packageId] && entrantsAfter + cheapAfter >= minimum;

            usdc.mint(buyer, 8e6);
            vm.startPrank(buyer);
            usdc.approve(address(raffle), 8e6);
            if (allowed) {
                left[packageId] -= quantity;
                entrants = entrantsAfter;
            } else {
                vm.expectRevert(
                    quantity > left[packageId]
                        ? LabxRaffleV4.NotEnoughLeft.selector
                        : LabxRaffleV4.ReservedForNewEntrants.selector
                );
            }
            raffle.buy(id, packageId, uint32(quantity), TERMS);
            vm.stopPrank();
            assertEq(_raffle(id).entrants, entrants);
            assertEq(_raffle(id).packagesLeft, left[0] + left[1]);
            assertGe(entrants + left[0], minimum, "the minimum went out of reach");
        }
        _draw(id);
    }

    function test_salesStopAtTheEndDate() public {
        uint256 id = _dated();
        vm.warp(_raffle(id).endsAt - 1);
        _buy(alice, id, 0, 1);
        vm.warp(_raffle(id).endsAt);
        vm.prank(bob);
        vm.expectRevert(LabxRaffleV4.NotOnSale.selector);
        raffle.buy(id, 0, 1, TERMS);
    }

    function test_withoutEnoughUsdcOrApprovalNothingChanges() public {
        uint256 id = _dated();
        usdc.mint(alice, 9e6);
        vm.startPrank(alice);
        vm.expectRevert();
        raffle.buy(id, 0, 1, TERMS);
        usdc.approve(address(raffle), 10e6);
        vm.expectRevert();
        raffle.buy(id, 0, 1, TERMS);
        vm.stopPrank();
        assertEq(_raffle(id).entrants, 0);
        assertEq(raffle.getPurchases(id, 0, 10).length, 0);
    }

    function test_theLargestPossibleRaffleDoesNotOverflow() public {
        uint256 id = _send(1, _listing(0, 1, _onePackage(type(uint64).max, type(uint24).max, type(uint32).max)));
        _buy(alice, id, 0, type(uint32).max);
        uint256 sales = uint256(type(uint64).max) * type(uint32).max;
        assertEq(_raffle(id).balance, sales);
        assertEq(_paid(id, alice), sales);
        assertEq(raffle.totalEntries(id), uint256(type(uint24).max) * type(uint32).max);
    }

    // --- ending ---

    function test_sellingOutEndsTheRaffleAtOnce() public {
        uint256 id = _send(1, _listing(block.timestamp + 7 days, 2, _onePackage(10e6, 1, 3)));
        _buy(alice, id, 0, 2);
        vm.warp(block.timestamp + 1 hours);
        usdc.mint(bob, 10e6);
        vm.startPrank(bob);
        usdc.approve(address(raffle), 10e6);
        vm.expectEmit(address(raffle));
        emit LabxRaffleV4.Ended(id);
        raffle.buy(id, 0, 1, TERMS);
        vm.stopPrank();
        assertEq(_raffle(id).endsAt, block.timestamp);
        _draw(id);
        _assertPhase(id, LabxRaffleV4.Phase.Drawing);
    }

    function test_theSellerEndsARaffleThatHasNoEndDate() public {
        uint256 id = _openEnded();
        _twoEntrants(id);
        vm.prank(stranger);
        vm.expectRevert(LabxRaffleV4.CannotGoAhead.selector);
        raffle.goAhead(id);
        vm.expectRevert(LabxRaffleV4.NotEnded.selector);
        raffle.draw(id);

        vm.prank(seller);
        vm.expectEmit(address(raffle));
        emit LabxRaffleV4.Ended(id);
        raffle.goAhead(id);
        assertFalse(_raffle(id).minimumWaived);
        vm.prank(carol);
        vm.expectRevert(LabxRaffleV4.NotOnSale.selector);
        raffle.buy(id, 0, 1, TERMS);
        vm.prank(seller);
        vm.expectRevert(LabxRaffleV4.CannotGoAhead.selector);
        raffle.goAhead(id);
        _draw(id);
    }

    function test_theSellerCannotEndADatedRaffleEarly() public {
        uint256 id = _dated();
        _twoEntrants(id);
        vm.prank(seller);
        vm.expectRevert(LabxRaffleV4.CannotGoAhead.selector);
        raffle.goAhead(id);
    }

    /// @dev Sales can pass what the seller wants for the NFT with fewer people than planned.
    function test_theSellerCanGoAheadWithFewerEntrantsThanPlanned() public {
        uint256 id = _list(block.timestamp + 7 days, 100);
        uint256 endsAt = _raffle(id).endsAt;
        _buy(alice, id, 0, 1);
        address[3] memory others = [stranger, alice, safe];
        for (uint256 i; i < others.length; ++i) {
            vm.prank(others[i]);
            vm.expectRevert(LabxRaffleV4.CannotGoAhead.selector);
            raffle.goAhead(id);
        }
        vm.prank(seller);
        vm.expectEmit(address(raffle));
        emit LabxRaffleV4.MinimumWaived(id, 1);
        raffle.goAhead(id);
        assertTrue(_raffle(id).minimumWaived);
        assertEq(_raffle(id).minEntrants, 100);

        // The end date stands, the seller is bound, and nothing is kept for new entrants any more.
        assertEq(_raffle(id).endsAt, endsAt);
        vm.startPrank(seller);
        vm.expectRevert(LabxRaffleV4.CannotGoAhead.selector);
        raffle.goAhead(id);
        vm.expectRevert(LabxRaffleV4.CannotCancel.selector);
        raffle.cancel(id);
        vm.stopPrank();
        _buy(bob, id, 0, 99);
        vm.expectRevert(LabxRaffleV4.NotEnded.selector);
        raffle.draw(id);

        uint256 requestId = _endAndDraw(id);
        assertTrue(vrf.fulfill(requestId, 0));
        raffle.settle(id);
        assertEq(nft.ownerOf(_raffle(id).tokenId), alice);
        assertEq(usdc.balanceOf(seller), 950e6);
    }

    function test_withoutAnEndDateGoingAheadWithFewerEndsItAtOnce() public {
        uint256 id = _openEnded();
        vm.prank(seller);
        vm.expectRevert(LabxRaffleV4.CannotGoAhead.selector);
        raffle.goAhead(id);
        _buy(alice, id, 0, 1);
        vm.prank(seller);
        raffle.goAhead(id);
        assertTrue(_raffle(id).minimumWaived);
        assertEq(_raffle(id).endsAt, block.timestamp);
        address[2] memory callers = [seller, stranger];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(LabxRaffleV4.CannotCancel.selector);
            raffle.cancel(id);
        }
        _draw(id);
    }

    /// @dev The end date decides. A seller cannot wait for it, look at the result and then still take the money.
    function test_goingAheadIsTooLateOnceSalesHaveStopped() public {
        uint256 id = _dated();
        _buy(alice, id, 0, 1);
        vm.warp(_raffle(id).endsAt);
        vm.prank(seller);
        vm.expectRevert(LabxRaffleV4.CannotGoAhead.selector);
        raffle.goAhead(id);
        raffle.cancel(id);
        raffle.refund(id, _addresses(alice));
        assertEq(usdc.balanceOf(alice), 10e6);
    }

    /// @dev Once in, always in: at no point can a buyer take money out, call the raffle off or give up their entries.
    function test_aPurchaseIsFinal() public {
        uint256 id = _dated();
        _buy(alice, id, 0, 3);
        _triesToLeave(id, "on sale below the minimum");
        _buy(bob, id, 1, 1);
        _triesToLeave(id, "on sale");
        vm.warp(_raffle(id).endsAt);
        _triesToLeave(id, "ended");
        _draw(id);
        _triesToLeave(id, "drawing");
        assertTrue(vrf.fulfill(vrf.lastId(), 3));
        assertEq(raffle.winnerOf(id), bob);
        _triesToLeave(id, "drawn, and lost");
        raffle.settle(id);
        _triesToLeave(id, "paid out");
        assertEq(usdc.balanceOf(alice), 0);
    }

    function _triesToLeave(uint256 id, string memory when) internal {
        bytes[6] memory calls = [
            abi.encodeCall(raffle.refund, (id, _addresses(alice))),
            abi.encodeCall(raffle.cancel, (id)),
            abi.encodeCall(raffle.withdraw, (alice)),
            abi.encodeCall(raffle.returnNft, (id)),
            abi.encodeCall(raffle.goAhead, (id)),
            abi.encodeCall(raffle.sendUsdc, (alice, 30e6))
        ];
        for (uint256 i; i < calls.length; ++i) {
            vm.prank(alice);
            (bool ok,) = address(raffle).call(calls[i]);
            assertFalse(ok, when);
        }
        (uint256 paid, uint256 entries) = raffle.entrantOf(id, alice);
        assertEq(paid, 30e6, when);
        assertEq(entries, 3, when);
    }

    function test_anOpenEndedRaffleCanBeDrawnByAnyoneAfter180Days() public {
        uint256 id = _openEnded();
        _twoEntrants(id);
        vm.warp(block.timestamp + 180 days);
        vm.startPrank(stranger);
        _draw(id);
        vm.stopPrank();
        _assertPhase(id, LabxRaffleV4.Phase.Drawing);
    }

    // --- drawing ---

    function test_drawAsksChainlinkOnceWithTheFixedSettings() public {
        uint256 id = _dated();
        _twoEntrants(id);
        vm.expectRevert(LabxRaffleV4.NotEnded.selector);
        raffle.draw(id);
        vm.warp(_raffle(id).endsAt);
        vm.startPrank(stranger);
        _draw(id);
        vm.stopPrank();

        assertEq(vrf.requestCount(), 1);
        (address consumer, uint32 gasLimit, uint16 confirmations, uint32 words, bytes memory extra,) = vrf.last();
        assertEq(consumer, address(raffle));
        assertEq(gasLimit, raffle.CALLBACK_GAS());
        assertEq(confirmations, 10);
        assertEq(words, 1);
        // Chainlink's own encoding of "paid in ETH": the tag from its client library, then true.
        assertEq(extra, abi.encodePacked(hex"92fd1338", uint256(1)));
        assertEq(_raffle(id).since, block.timestamp);
        // The slot the answer will use already holds something, so the answer never pays for new storage.
        assertEq(_raffle(id).randomWord, vrf.lastId());
        assertEq(raffle.winnerOf(id), address(0));

        vm.expectRevert(LabxRaffleV4.NotEnded.selector);
        raffle.draw(id);
    }

    function test_whoeverDrawsPaysChainlinkExactlyAndGetsTheRestBack() public {
        uint256 id = _dated();
        _twoEntrants(id);
        vm.warp(_raffle(id).endsAt);
        vm.txGasPrice(3 gwei);
        uint256 fee = vrf.calculateRequestPriceNative(raffle.CALLBACK_GAS(), 1);
        assertGt(fee, 1e12);
        uint256 before = stranger.balance;
        vm.startPrank(stranger);
        vm.expectRevert(abi.encodeWithSelector(LabxRaffleV4.DrawFeeTooLow.selector, fee));
        raffle.draw{value: fee - 1}(id);
        raffle.draw{value: 5 ether}(id);
        vm.stopPrank();
        assertEq(stranger.balance, before - fee);
        assertEq(address(vrf).balance, fee);
        assertEq(address(raffle).balance, 0);
    }

    /// @dev USDC sent in by mistake never changes what anyone is owed.
    function test_strayUsdcDoesNotDisturbARaffle() public {
        usdc.mint(address(raffle), 7e6);
        uint256 id = _drawn(0);
        raffle.settle(id);
        assertEq(usdc.balanceOf(seller), 71.25e6);
        assertEq(usdc.balanceOf(treasury), 3.75e6);
        assertEq(usdc.balanceOf(address(raffle)), 7e6);
    }

    function test_theContractTakesNoOtherEth() public {
        (bool ok,) = address(raffle).call{value: 1}("");
        assertFalse(ok);
    }

    function test_noDrawBelowTheMinimum() public {
        uint256 id = _dated();
        _buy(alice, id, 0, 50);
        vm.warp(_raffle(id).endsAt);
        vm.expectRevert(LabxRaffleV4.MinimumNotMet.selector);
        raffle.draw(id);
    }

    function test_everyEntryWinsForTheBuyerWhoHoldsIt() public {
        uint256 id = _dated();
        _twoEntrants(id);
        _buy(alice, id, 0, 2);
        uint256 requestId = _endAndDraw(id);
        address[10] memory holders = [alice, alice, alice, bob, bob, bob, bob, bob, alice, alice];
        assertEq(raffle.totalEntries(id), holders.length);
        for (uint256 entry; entry < holders.length; ++entry) {
            uint256 snapshot = vm.snapshotState();
            // Any word with this remainder must pick the same entry.
            uint256 word = entry + holders.length * (type(uint256).max / holders.length - 1);
            assertTrue(vrf.fulfill(requestId, word));
            assertEq(raffle.winnerOf(id), holders[entry]);
            assertEq(_raffle(id).randomWord, word);
            assertTrue(vm.revertToState(snapshot));
        }
    }

    /// @dev Compares the contract's search with counting through the purchases one by one.
    function testFuzz_winnerMatchesCountingThroughThePurchases(uint256 seed, uint8 rawCount, uint256 word) public {
        uint256 count = bound(rawCount, 1, 40);
        uint256 id = _send(1, _listing(block.timestamp + 1 days, 1, _packages()));
        address[] memory buyers = new address[](count);
        uint256[] memory entries = new uint256[](count);
        uint256 total;
        for (uint256 i; i < count; ++i) {
            uint256 draw = uint256(keccak256(abi.encode(seed, i)));
            buyers[i] = address(uint160(0x1000 + draw % 7));
            bool small = draw >> 8 & 1 == 0;
            uint32 quantity = small ? uint32(1 + (draw >> 16) % 2) : 1;
            if (!small && i >= 20) (small, quantity) = (true, 1);
            _buy(buyers[i], id, small ? 0 : 1, quantity);
            entries[i] = small ? quantity : 5 * uint256(quantity);
            total += entries[i];
        }
        assertEq(raffle.totalEntries(id), total);
        assertTrue(vrf.fulfill(_endAndDraw(id), word));
        uint256 entry = word % total;
        uint256 i;
        while (entry >= entries[i]) entry -= entries[i++];
        assertEq(raffle.winnerOf(id), buyers[i]);
    }

    /// @dev Chainlink's answer never needs more than half its gas, however many purchases the raffle has. It creates no
    ///      storage, which is what networks charge most for: Sepolia asks five times what mainnet does.
    function test_chainlinksAnswerNeedsLittleGasForAnyRaffle() public {
        assertApproxEqAbs(_answerWithHalfTheGas(2), _answerWithHalfTheGas(110), 100);
    }

    function _answerWithHalfTheGas(uint256 purchases) internal returns (uint256 used) {
        uint256 id = _list(block.timestamp + 1 days, 1);
        for (uint256 i; i < purchases; ++i) {
            _buy(alice, id, i < 100 ? 0 : 1, 1);
        }
        uint256[] memory words = new uint256[](1);
        words[0] = uint256(keccak256("a real random number is not zero"));
        bytes memory answer = abi.encodeCall(raffle.rawFulfillRandomWords, (_endAndDraw(id), words));
        // Chainlink answers some blocks later.
        vm.warp(block.timestamp + 2 minutes);
        uint256 half = raffle.CALLBACK_GAS() / 2;
        vm.cool(address(raffle));
        vm.prank(address(vrf));
        (bool ok,) = address(raffle).call{gas: half}(answer);
        used = vm.lastCallGas().gasTotalUsed;
        emit log_named_uint("gas for Chainlink's answer", used);
        assertTrue(ok);
        _assertPhase(id, LabxRaffleV4.Phase.Drawn);
        assertEq(_raffle(id).randomWord, words[0]);
    }

    function test_onlyChainlinkCanAnswerAndOnlyOnce() public {
        uint256 id = _dated();
        _twoEntrants(id);
        uint256 requestId = _endAndDraw(id);
        uint256[] memory words = new uint256[](1);
        vm.prank(safe);
        vm.expectRevert(LabxRaffleV4.NotChainlink.selector);
        raffle.rawFulfillRandomWords(requestId, words);

        // An unknown request changes nothing.
        vm.prank(address(vrf));
        raffle.rawFulfillRandomWords(requestId + 1, words);
        _assertPhase(id, LabxRaffleV4.Phase.Drawing);

        assertTrue(vrf.fulfill(requestId, 0));
        assertEq(raffle.winnerOf(id), alice);
        assertTrue(vrf.fulfill(requestId, 3));
        assertEq(raffle.winnerOf(id), alice);
    }

    /// @dev Before the limit only the result counts, from the limit on only the refund does.
    function test_aResultAndARefundAreNeverBothPossible() public {
        uint256 id = _dated();
        _twoEntrants(id);
        uint256 requestId = _endAndDraw(id);
        uint256 limit = block.timestamp + 3 days;

        vm.warp(limit - 1);
        vm.prank(stranger);
        vm.expectRevert(LabxRaffleV4.CannotCancel.selector);
        raffle.cancel(id);
        vm.prank(safe);
        vm.expectRevert(LabxRaffleV4.CannotCancel.selector);
        raffle.cancel(id);
        uint256 snapshot = vm.snapshotState();
        vrf.fulfill(requestId, 0);
        _assertPhase(id, LabxRaffleV4.Phase.Drawn);
        assertTrue(vm.revertToState(snapshot));

        vm.warp(limit);
        vrf.fulfill(requestId, 0);
        _assertPhase(id, LabxRaffleV4.Phase.Drawing);
        vm.prank(stranger);
        raffle.cancel(id);
        _assertPhase(id, LabxRaffleV4.Phase.Cancelled);
        vrf.fulfill(requestId, 0);
        _assertPhase(id, LabxRaffleV4.Phase.Cancelled);
        assertEq(raffle.winnerOf(id), address(0));
    }

    // --- paying out ---

    function test_settleSendsTheNftAndTheMoneyWithoutAnyClaim() public {
        uint256 id = _drawn(4); // Bob holds entries 3 to 7.
        vm.expectEmit(address(raffle));
        emit LabxRaffleV4.Settled(id, bob, seller, 71.25e6, 3.75e6);
        vm.prank(stranger);
        raffle.settle(id);

        assertEq(nft.ownerOf(1000), bob);
        assertEq(usdc.balanceOf(seller), 71.25e6); // 95% of 75 USDC
        assertEq(usdc.balanceOf(treasury), 3.75e6); // 5%
        assertEq(usdc.balanceOf(address(raffle)), 0);
        assertEq(raffle.heldBy(address(nft), 1000), 0);
        assertEq(_raffle(id).balance, 0);
        _assertPhase(id, LabxRaffleV4.Phase.Settled);

        vm.expectRevert(LabxRaffleV4.NotDrawn.selector);
        raffle.settle(id);
        vm.prank(safe);
        vm.expectRevert(LabxRaffleV4.CannotCancel.selector);
        raffle.cancel(id);
        vm.expectRevert(LabxRaffleV4.NotCancelled.selector);
        raffle.refund(id, _addresses(alice));
    }

    function test_settleNeedsAResult() public {
        uint256 id = _dated();
        _twoEntrants(id);
        vm.expectRevert(LabxRaffleV4.NotDrawn.selector);
        raffle.settle(id);
        _endAndDraw(id);
        vm.expectRevert(LabxRaffleV4.NotDrawn.selector);
        raffle.settle(id);
    }

    /// @dev Nobody can call off a raffle once its winner is known, however long the payout takes.
    function test_aWinIsNeverCancelled() public {
        uint256 id = _drawn(0);
        vm.warp(block.timestamp + 365 days);
        address[3] memory callers = [safe, seller, bob];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(LabxRaffleV4.CannotCancel.selector);
            raffle.cancel(id);
        }
        raffle.settle(id);
        assertEq(nft.ownerOf(1000), alice);
    }

    function testFuzz_sellerAndFeeAddUpToSales(uint64 price, uint32 quantity, uint16 feeBps) public {
        price = uint64(bound(price, 1, 1e15));
        quantity = uint32(bound(quantity, 1, 1e6));
        feeBps = uint16(bound(feeBps, 0, 1000));
        vm.prank(safe);
        raffle.setFee(feeBps);
        uint256 id = _send(1, _listing(0, 1, _onePackage(price, 1, quantity)));
        _buy(alice, id, 0, quantity);
        _draw(id);
        vrf.fulfill(vrf.lastId(), 0);
        raffle.settle(id);
        uint256 sales = uint256(price) * quantity;
        assertEq(usdc.balanceOf(treasury), sales * feeBps / 10_000);
        assertEq(usdc.balanceOf(seller) + usdc.balanceOf(treasury), sales);
        assertEq(usdc.balanceOf(address(raffle)), 0);
    }

    // --- calling it off ---

    function test_belowTheMinimumEveryoneGetsEverythingBack() public {
        uint256 id = _list(block.timestamp + 7 days, 3);
        _twoEntrants(id);
        vm.prank(stranger);
        vm.expectRevert(LabxRaffleV4.CannotCancel.selector);
        raffle.cancel(id);

        vm.warp(_raffle(id).endsAt);
        vm.prank(stranger);
        raffle.cancel(id);
        assertEq(nft.ownerOf(1000), seller);
        assertEq(raffle.heldBy(address(nft), 1000), 0);

        vm.prank(stranger);
        raffle.refund(id, _addresses(alice, bob));
        assertEq(usdc.balanceOf(alice), 30e6);
        assertEq(usdc.balanceOf(bob), 45e6);
        assertEq(usdc.balanceOf(address(raffle)), 0);
        assertEq(usdc.balanceOf(treasury), 0);
    }

    function test_aRefundIsPaidOnceHoweverOftenItIsAsked() public {
        uint256 id = _dated();
        _twoEntrants(id);
        vm.expectRevert(LabxRaffleV4.NotCancelled.selector);
        raffle.refund(id, _addresses(alice));
        vm.prank(safe);
        raffle.cancel(id);
        raffle.refund(id, _addresses(alice, alice));
        raffle.refund(id, _addresses(alice, stranger));
        assertEq(usdc.balanceOf(alice), 30e6);
        assertEq(usdc.balanceOf(stranger), 0);
        assertEq(usdc.balanceOf(address(raffle)), 45e6);
        assertEq(_raffle(id).balance, 45e6);
        (uint256 paid, uint256 entries) = raffle.entrantOf(id, alice);
        assertEq(paid, 0);
        assertEq(entries, 3);
        raffle.refund(id, _addresses(bob));
        assertEq(_raffle(id).balance, 0);
    }

    function test_theSellerCanCancelOnlyUntilTheMinimumIsMet() public {
        uint256 id = _dated();
        _buy(alice, id, 0, 1);
        uint256 snapshot = vm.snapshotState();
        vm.prank(seller);
        raffle.cancel(id);
        _assertPhase(id, LabxRaffleV4.Phase.Cancelled);
        assertTrue(vm.revertToState(snapshot));

        _buy(bob, id, 0, 1);
        vm.prank(seller);
        vm.expectRevert(LabxRaffleV4.CannotCancel.selector);
        raffle.cancel(id);
        vm.warp(_raffle(id).endsAt);
        vm.prank(seller);
        vm.expectRevert(LabxRaffleV4.CannotCancel.selector);
        raffle.cancel(id);
    }

    function test_theOwnerCanCancelUntilTheDrawIsRequested() public {
        uint256 id = _dated();
        _twoEntrants(id);
        uint256 snapshot = vm.snapshotState();
        vm.prank(safe);
        raffle.cancel(id);
        _assertPhase(id, LabxRaffleV4.Phase.Cancelled);
        assertTrue(vm.revertToState(snapshot));
        _endAndDraw(id);
        vm.prank(safe);
        vm.expectRevert(LabxRaffleV4.CannotCancel.selector);
        raffle.cancel(id);
    }

    function test_anUndrawnRaffleCanBeCalledOffByAnyoneAfterThreeDaysAndStillDrawnUntilThen() public {
        uint256 id = _dated();
        _twoEntrants(id);
        uint256 limit = uint256(_raffle(id).endsAt) + 3 days;
        vm.warp(limit - 1);
        vm.prank(stranger);
        vm.expectRevert(LabxRaffleV4.CannotCancel.selector);
        raffle.cancel(id);
        vm.warp(limit + 1);
        uint256 snapshot = vm.snapshotState();
        _draw(id);
        _assertPhase(id, LabxRaffleV4.Phase.Drawing);
        assertTrue(vm.revertToState(snapshot));
        vm.warp(limit);
        vm.prank(stranger);
        raffle.cancel(id);
        vm.expectRevert(LabxRaffleV4.NotEnded.selector);
        raffle.draw(id);
    }

    function test_aCancelledRaffleSellsNothing() public {
        uint256 id = _dated();
        vm.prank(seller);
        raffle.cancel(id);
        vm.prank(alice);
        vm.expectRevert(LabxRaffleV4.NotOnSale.selector);
        raffle.buy(id, 0, 1, TERMS);
        vm.expectRevert(LabxRaffleV4.NothingToReturn.selector);
        raffle.returnNft(id);
    }

    // --- reading ---

    function test_purchasesCanBeReadInPages() public {
        uint256 id = _dated();
        _twoEntrants(id);
        _buy(carol, id, 0, 2);
        LabxRaffleV4.Purchase[] memory page = raffle.getPurchases(id, 1, 5);
        assertEq(page.length, 2);
        assertEq(page[0].buyer, bob);
        assertEq(page[0].entriesEnd, 8);
        assertEq(page[0].packageId, 1);
        assertEq(page[0].quantity, 1);
        assertEq(page[1].buyer, carol);
        assertEq(page[1].entriesEnd, 10);
        assertEq(raffle.getPurchases(id, 0, 1).length, 1);
        assertEq(raffle.getPurchases(id, 3, 5).length, 0);
        assertEq(raffle.getPurchases(id, 1, type(uint256).max).length, 2);
    }
}
