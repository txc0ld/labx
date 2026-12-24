// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {LabxRaffleV4} from "../src/LabxRaffleV4.sol";

interface ISafe {
    function getThreshold() external view returns (uint256);
}

/// @notice Deploys LabxRaffleV4 to Ethereum Sepolia, owned by the LABx Safe from its first block. The contract starts
///         paused, so the Safe still has to open it. Run with --account or --keystore, never with a key on the command line.
contract DeployV4Sepolia is Script {
    address internal constant SAFE = 0x97C3C44378571FeE5D11593ee11f26a8626Bdfd1;
    // Circle's USDC and Chainlink's VRF v2.5 wrapper (direct funding) on Sepolia.
    address internal constant USDC = 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238;
    address internal constant VRF = 0x195f15F2d49d693cE265b4fB0fdDbE15b1850Cc1;

    function run() external returns (LabxRaffleV4 raffle) {
        require(block.chainid == 11155111, "LABx: Sepolia only");
        require(ISafe(SAFE).getThreshold() > 0, "LABx: the owner is not a Safe");
        address verifier = vm.envAddress("VERIFIER_ADDRESS");

        vm.startBroadcast();
        raffle = new LabxRaffleV4(
            LabxRaffleV4.Config({owner: SAFE, treasury: SAFE, verifier: verifier, feeBps: 500, usdc: USDC, vrf: VRF})
        );
        vm.stopBroadcast();

        console2.log("LabxRaffleV4", address(raffle));
        console2.log("Owner and treasury", SAFE);
        console2.log("Verifier", verifier);
        console2.log("Paused. The Safe opens it with setPaused(false).");
    }
}
