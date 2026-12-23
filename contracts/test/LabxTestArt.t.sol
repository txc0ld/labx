// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {LabxTestArt} from "../src/LabxTestArt.sol";

contract TestArtTest is Test {
    function test_anyoneCanMintAndSeeTheirArt() public {
        LabxTestArt art = new LabxTestArt();
        address alice = makeAddr("alice");
        vm.startPrank(alice);
        assertEq(art.mint(), 1);
        assertEq(art.mint(), 2);
        vm.stopPrank();
        assertEq(art.ownerOf(2), alice);
        assertEq(art.tokenOfOwnerByIndex(alice, 1), 2);
        assertEq(vm.indexOf(art.tokenURI(1), "data:application/json;base64,"), 0);
        assertTrue(keccak256(bytes(art.tokenURI(1))) != keccak256(bytes(art.tokenURI(2))));
        vm.expectRevert();
        art.tokenURI(3);
    }

    function test_neverOnMainnet() public {
        vm.chainId(1);
        vm.expectRevert(bytes("LABx: test networks only"));
        new LabxTestArt();
    }
}
