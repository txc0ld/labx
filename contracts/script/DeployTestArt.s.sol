// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {LabxTestArt} from "../src/LabxTestArt.sol";

/// @notice Deploys the free test NFTs to Ethereum Sepolia. Nobody owns or controls them.
contract DeployTestArtSepolia is Script {
    function run() external returns (LabxTestArt art) {
        require(block.chainid == 11155111, "LABx: Sepolia only");
        vm.startBroadcast();
        art = new LabxTestArt();
        vm.stopBroadcast();
        console2.log("LabxTestArt", address(art));
    }
}
