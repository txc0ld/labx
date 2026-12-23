// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {LabxRaffleV4} from "../../src/LabxRaffleV4.sol";
import {RaffleFixture} from "./Fixture.sol";

/// @dev Random callers do random things in random order. This contract keeps its own books of what each raffle should
///      hold and pay, and the invariants compare them with the raffle contract.
contract InvariantTest is RaffleFixture {
    struct Book {
        uint256 tokenId;
        uint256 sales;
        uint256 feeBps;
        uint256 refunded;
        uint256 entrants;
        uint256 lastPhase;
        address winner;
        bool drawnOnce;
    }

    uint256 internal constant ACTORS = 5;
    address[ACTORS] internal actors;
    mapping(uint256 id => Book) internal book;
    mapping(uint256 id => mapping(address => uint256)) internal paidIn;
    mapping(uint256 id => LabxRaffleV4.Purchase[]) internal bought;
    mapping(uint256 id => uint256) internal requestOf;
    uint256 internal feesPaid;
    uint256 internal proceedsPaid;
    uint256 internal nextToken = 1;
    mapping(string => uint256) internal done;

    function setUp() public override {
        super.setUp();
        for (uint256 i; i < ACTORS; ++i) {
            actors[i] = makeAddr(string.concat("actor", vm.toString(i)));
        }
        bytes4[] memory selectors = new bytes4[](14);
        selectors[0] = this.doList.selector;
        selectors[1] = this.doBuy.selector;
        selectors[2] = this.doBuy.selector;
        selectors[3] = this.doBuy.selector;
        selectors[4] = this.doGoAhead.selector;
        selectors[5] = this.doDraw.selector;
        selectors[6] = this.doAnswer.selector;
        selectors[7] = this.doSettle.selector;
        selectors[8] = this.doCancel.selector;
        selectors[9] = this.doRefund.selector;
        selectors[10] = this.doWithdraw.selector;
        selectors[11] = this.doWarp.selector;
        selectors[12] = this.doBlock.selector;
        selectors[13] = this.doSettings.selector;
        targetSelector(FuzzSelector({addr: address(this), selectors: selectors}));
        targetContract(address(this));
    }

    // --- actions ---

    function doList(uint256 who, uint256 duration, uint256 minimum, uint256 supply, uint256 price) public {
        if (raffle.raffleCount() >= 4 || raffle.paused()) return;
        address from = actors[who % ACTORS];
        supply = bound(supply, 1, 12);
        uint256 endsAt = duration % 3 == 0 ? 0 : block.timestamp + bound(duration, 1 hours, 30 days);
        uint256 tokenId = nextToken++;
        LabxRaffleV4.PackageInput[] memory packages = new LabxRaffleV4.PackageInput[](2);
        price = bound(price, 1, 1e12);
        packages[0] = LabxRaffleV4.PackageInput(uint64(price), 1, uint32(supply));
        packages[1] = LabxRaffleV4.PackageInput(uint64(price * 5), 7, 2);
        bytes memory listing = _listing(endsAt, uint32(bound(minimum, 1, supply < 4 ? supply : 4)), packages);
        bytes memory data = _data(from, address(nft), tokenId, listing);
        nft.mint(from, tokenId);
        vm.prank(from);
        nft.safeTransferFrom(from, address(raffle), tokenId, data);
        uint256 id = raffle.raffleCount();
        (book[id].tokenId, book[id].feeBps, book[id].lastPhase) = (tokenId, raffle.feeBps(), 1);
        done["list"]++;
    }

    function doBuy(uint256 who, uint256 which, uint256 packageId, uint256 quantity) public {
        (uint256 id, LabxRaffleV4.Raffle memory r) = _pick(which);
        if (id == 0) return;
        address buyer = actors[who % ACTORS];
        LabxRaffleV4.Package[] memory packages = raffle.getRaffle(id).packages;
        packageId %= 2;
        quantity = bound(quantity, 1, 3);
        uint256 cost = uint256(packages[packageId].price) * quantity;
        if (usdc.blocked(buyer)) return;
        usdc.mint(buyer, cost);
        vm.startPrank(buyer);
        usdc.approve(address(raffle), cost);
        try raffle.buy(id, packageId, uint32(quantity), TERMS) {
            assertTrue(r.phase == LabxRaffleV4.Phase.Open && block.timestamp < r.endsAt && buyer != r.seller, "sale");
            if (paidIn[id][buyer] == 0) book[id].entrants++;
            paidIn[id][buyer] += cost;
            book[id].sales += cost;
            uint256 before = bought[id].length == 0 ? 0 : bought[id][bought[id].length - 1].entriesEnd;
            uint256 entriesEnd = before + quantity * (packageId == 0 ? 1 : 7);
            bought[id].push(LabxRaffleV4.Purchase(buyer, uint56(entriesEnd), uint8(packageId), uint32(quantity)));
            done["buy"]++;
        } catch {}
        vm.stopPrank();
    }

    function doGoAhead(uint256 which, uint256 mood) public {
        (uint256 id, LabxRaffleV4.Raffle memory r) = _pick(which);
        // Most sellers wait for their minimum.
        if (id == 0 || (r.entrants < r.minEntrants && mood % 4 != 0)) return;
        vm.prank(r.seller);
        try raffle.goAhead(id) {
            assertTrue(r.phase == LabxRaffleV4.Phase.Open && block.timestamp < r.endsAt && r.entrants > 0, "go ahead");
            LabxRaffleV4.Raffle memory next = _raffle(id);
            assertEq(next.endsAt, r.openEnded ? block.timestamp : r.endsAt, "an end date stands");
            assertEq(next.minimumWaived, r.entrants < r.minEntrants, "waived only below the minimum");
            done[next.minimumWaived ? "waive" : "end"]++;
        } catch {}
    }

    function doDraw(uint256 which) public {
        (uint256 id, LabxRaffleV4.Raffle memory r) = _pick(which);
        if (id == 0) return;
        uint256 fee = vrf.calculateRequestPriceNative(raffle.CALLBACK_GAS(), 1);
        vm.prank(stranger);
        try raffle.draw{value: fee}(id) {
            assertTrue(block.timestamp >= r.endsAt && (r.minimumWaived || r.entrants >= r.minEntrants), "draw");
            assertFalse(book[id].drawnOnce, "second draw");
            book[id].drawnOnce = true;
            requestOf[id] = vrf.lastId();
            done["draw"]++;
        } catch {}
    }

    function doAnswer(uint256 which, uint256 word) public {
        (uint256 id, LabxRaffleV4.Raffle memory r) = _pick(which);
        if (id == 0 || requestOf[id] == 0) return;
        assertTrue(vrf.fulfill(requestOf[id], word), "callback failed");
        address winner = raffle.winnerOf(id);
        if (book[id].winner != address(0)) {
            assertTrue(winner == book[id].winner || winner == address(0), "winner changed");
        } else if (winner != address(0)) {
            (book[id].winner = winner, done["answer"]++);
        }
    }

    function doSettle(uint256 which) public {
        (uint256 id, LabxRaffleV4.Raffle memory r) = _pick(which);
        if (id == 0) return;
        uint256 sellerBefore = usdc.balanceOf(r.seller) + raffle.owed(r.seller);
        uint256 treasuryBefore = usdc.balanceOf(treasury) + raffle.owed(treasury);
        vm.prank(stranger);
        try raffle.settle(id) {
            uint256 fee = book[id].sales * book[id].feeBps / 10_000;
            assertEq(usdc.balanceOf(treasury) + raffle.owed(treasury) - treasuryBefore, fee, "fee");
            assertEq(usdc.balanceOf(r.seller) + raffle.owed(r.seller) - sellerBefore, book[id].sales - fee, "seller");
            assertEq(nft.ownerOf(r.tokenId), book[id].winner, "winner has the NFT");
            assertGt(paidIn[id][book[id].winner], 0, "winner was an entrant");
            done["settle"]++;
        } catch {}
    }

    function doCancel(uint256 who, uint256 which) public {
        (uint256 id, LabxRaffleV4.Raffle memory r) = _pick(which);
        if (id == 0) return;
        address caller = who % 4 == 0 ? safe : who % 4 == 1 ? r.seller : stranger;
        // The owner cancelling everything would hide the rest, so it does so rarely.
        if (caller == safe && who % 16 != 0) return;
        vm.prank(caller);
        try raffle.cancel(id) {
            assertEq(uint256(r.phase) < uint256(LabxRaffleV4.Phase.Drawn), true, "a win was cancelled");
            bool goingAhead = r.minimumWaived || r.entrants >= r.minEntrants;
            assertFalse(goingAhead && caller == r.seller && block.timestamp < r.endsAt, "the seller backed out");
            assertEq(nft.ownerOf(r.tokenId), r.seller, "NFT went home");
            done["cancel"]++;
        } catch {}
    }

    function doRefund(uint256 which, uint256 who) public {
        (uint256 id,) = _pick(which);
        if (id == 0) return;
        address buyer = actors[who % ACTORS];
        uint256 before = usdc.balanceOf(buyer) + raffle.owed(buyer);
        try raffle.refund(id, _addresses(buyer, buyer)) {
            uint256 got = usdc.balanceOf(buyer) + raffle.owed(buyer) - before;
            assertTrue(got == 0 || got == paidIn[id][buyer], "refund is all or nothing");
            book[id].refunded += got;
            if (got > 0) done["refund"]++;
        } catch {}
    }

    function doWithdraw(uint256 who) public {
        // Start at a random account and take the first one that is owed something.
        address account = treasury;
        for (uint256 i; i < ACTORS && raffle.owed(account) == 0; ++i) {
            account = actors[(who % ACTORS + i) % ACTORS];
        }
        if (who % 2 == 0) usdc.setBlocked(account, false);
        vm.prank(stranger);
        try raffle.withdraw(account) {
            done["withdraw"]++;
        } catch {}
    }

    function doWarp(uint256 time) public {
        vm.warp(block.timestamp + bound(time, 1 minutes, 3 days + 1 hours));
    }

    function doBlock(uint256 who, bool value) public {
        usdc.setBlocked(who % 6 == 5 ? treasury : actors[who % ACTORS], value);
    }

    function doSettings(uint16 fee, bool paused) public {
        vm.startPrank(safe);
        raffle.setFee(fee % 1001);
        raffle.setPaused(paused && fee % 5 == 0);
        vm.stopPrank();
    }

    function _pick(uint256 which) internal view returns (uint256 id, LabxRaffleV4.Raffle memory r) {
        uint256 count = raffle.raffleCount();
        if (count == 0) return (0, r);
        id = 1 + which % count;
        r = _raffle(id);
    }

    // --- what must always hold ---

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 250
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_booksBalanceAndEveryPrizeIsWhereItShouldBe() public {
        uint256 shouldHold = raffle.owed(treasury);
        for (uint256 i; i < ACTORS; ++i) {
            shouldHold += raffle.owed(actors[i]);
        }
        for (uint256 id = 1; id <= raffle.raffleCount(); ++id) {
            shouldHold += _checkRaffle(id);
        }
        assertEq(usdc.balanceOf(address(raffle)), shouldHold, "the contract holds exactly what it owes");
    }

    /// @dev Returns the USDC this raffle should be holding.
    function _checkRaffle(uint256 id) internal returns (uint256 holds) {
        LabxRaffleV4.Raffle memory r = _raffle(id);
        Book storage b = book[id];
        assertEq(r.entrants, b.entrants, "entrants");
        assertEq(r.feeBps, b.feeBps, "a listed raffle keeps its fee");

        bool live = r.phase == LabxRaffleV4.Phase.Open || r.phase == LabxRaffleV4.Phase.Drawing
            || r.phase == LabxRaffleV4.Phase.Drawn;
        if (live) holds = b.sales;
        if (r.phase == LabxRaffleV4.Phase.Cancelled) holds = b.sales - b.refunded;
        assertEq(r.balance, holds, "each raffle knows what it holds");
        assertEq(raffle.heldBy(address(nft), b.tokenId), live ? id : 0, "a live raffle, and only it, holds the prize");
        if (live) assertEq(nft.ownerOf(b.tokenId), address(raffle), "prize is held");

        // A raffle only moves forward, and never leaves Settled or Cancelled.
        assertGe(uint256(r.phase), b.lastPhase, "phase went back");
        if (b.lastPhase >= uint256(LabxRaffleV4.Phase.Settled)) assertEq(uint256(r.phase), b.lastPhase, "reopened");
        b.lastPhase = uint256(r.phase);

        _checkEntries(id, r);
    }

    function _checkEntries(uint256 id, LabxRaffleV4.Raffle memory r) internal view {
        LabxRaffleV4.Package[] memory packages = raffle.getRaffle(id).packages;
        uint256 sold;
        uint256 left;
        for (uint256 i; i < packages.length; ++i) {
            sold += uint256(packages[i].sold) * packages[i].entries;
            left += packages[i].supply - packages[i].sold;
        }
        uint256 held;
        for (uint256 i; i < ACTORS; ++i) {
            (, uint256 entries) = raffle.entrantOf(id, actors[i]);
            held += entries;
        }
        // Purchase by purchase, the contract's public record is what really happened.
        LabxRaffleV4.Purchase[] memory record = raffle.getPurchases(id, 0, type(uint256).max);
        assertEq(keccak256(abi.encode(record)), keccak256(abi.encode(bought[id])), "the record of purchases");
        assertEq(raffle.totalEntries(id), sold, "entries sold");
        assertEq(held, sold, "entries held");
        assertEq(r.packagesLeft, left, "packages left");
        uint256 cheapLeft = packages[0].supply - packages[0].sold;
        assertTrue(r.minimumWaived || r.entrants + cheapLeft >= r.minEntrants, "the minimum can always be reached");
    }

    /// @dev The fuzzer picks actions blindly, so most of its runs never finish a raffle. These drive the same actions with
    ///      weights that do, check the same rules, and fail unless every outcome was really reached.
    function test_everyOutcomeIsReachedAndTheBooksBalance_1() public {
        _campaign(0);
    }

    function test_everyOutcomeIsReachedAndTheBooksBalance_2() public {
        _campaign(100);
    }

    function test_everyOutcomeIsReachedAndTheBooksBalance_3() public {
        _campaign(200);
    }

    function test_everyOutcomeIsReachedAndTheBooksBalance_4() public {
        _campaign(300);
    }

    function _campaign(uint256 firstSeed) internal {
        uint256[10] memory total;
        for (uint256 seed = firstSeed; seed < firstSeed + 20; ++seed) {
            uint256 snapshot = vm.snapshotState();
            // Its own call, so its memory is freed afterwards.
            uint256[10] memory counts = this.play(seed);
            assertTrue(vm.revertToState(snapshot));
            for (uint256 i; i < total.length; ++i) {
                total[i] += counts[i];
            }
        }
        for (uint256 i; i < total.length; ++i) {
            emit log_named_uint(_outcomes()[i], total[i]);
            assertGe(total[i], 2, _outcomes()[i]);
        }
    }

    function _outcomes() internal pure returns (string[10] memory) {
        return ["list", "buy", "end", "waive", "draw", "answer", "settle", "cancel", "refund", "withdraw"];
    }

    function play(uint256 seed) external returns (uint256[10] memory counts) {
        for (uint256 i; i < 240; ++i) {
            this.step(uint256(keccak256(abi.encode(seed, i))), i % 8 == 0);
        }
        invariant_booksBalanceAndEveryPrizeIsWhereItShouldBe();
        for (uint256 i; i < counts.length; ++i) {
            counts[i] = done[_outcomes()[i]];
        }
        afterInvariant();
    }

    /// @dev Its own call too, for the same reason.
    function step(uint256 r, bool check) external {
        _randomAction(r);
        if (check) invariant_booksBalanceAndEveryPrizeIsWhereItShouldBe();
    }

    function _randomAction(uint256 r) internal {
        uint256 kind = r % 40;
        uint256 a = uint256(keccak256(abi.encode(r, 1)));
        uint256 b = uint256(keccak256(abi.encode(r, 2)));
        uint256 c = uint256(keccak256(abi.encode(r, 3)));
        if (kind < 2) doList(a, b, c, a >> 64, b >> 64);
        else if (kind < 13) doBuy(a, b, c, a >> 64);
        else if (kind < 14) doGoAhead(a, b);
        else if (kind < 18) doDraw(a);
        else if (kind < 23) doAnswer(a, b);
        else if (kind < 28) doSettle(a);
        else if (kind < 29) doCancel(a, b);
        else if (kind < 32) doRefund(a, b);
        else if (kind < 35) doWithdraw(a);
        else if (kind < 37) doWarp(a);
        else if (kind < 39) doBlock(a, b % 2 == 0);
        else doSettings(uint16(a), b % 4 == 0);
    }

    /// @dev From any state, a stranger alone can bring every raffle to its end and every buyer to a refund or a result.
    function afterInvariant() public {
        for (uint256 i; i < ACTORS; ++i) {
            usdc.setBlocked(actors[i], false);
        }
        usdc.setBlocked(treasury, false);
        vm.prank(safe);
        raffle.setPaused(true);
        vm.warp(block.timestamp + 190 days);
        address[] memory everyone = new address[](ACTORS);
        for (uint256 i; i < ACTORS; ++i) {
            everyone[i] = actors[i];
        }
        for (uint256 id = 1; id <= raffle.raffleCount(); ++id) {
            LabxRaffleV4.Phase phase = _raffle(id).phase;
            vm.startPrank(stranger);
            if (phase == LabxRaffleV4.Phase.Open || phase == LabxRaffleV4.Phase.Drawing) raffle.cancel(id);
            if (phase == LabxRaffleV4.Phase.Drawn) raffle.settle(id);
            if (_raffle(id).phase == LabxRaffleV4.Phase.Cancelled) raffle.refund(id, everyone);
            vm.stopPrank();
            assertGe(uint256(_raffle(id).phase), uint256(LabxRaffleV4.Phase.Settled), "stuck raffle");
            assertTrue(nft.ownerOf(book[id].tokenId) != address(raffle), "stuck NFT");
        }
        for (uint256 i; i <= ACTORS; ++i) {
            address account = i == ACTORS ? treasury : actors[i];
            if (raffle.owed(account) > 0) raffle.withdraw(account);
        }
        assertEq(usdc.balanceOf(address(raffle)), 0, "stuck USDC");
    }
}
