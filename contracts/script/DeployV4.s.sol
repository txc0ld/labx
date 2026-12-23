// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {LabxRaffleV4} from "../src/LabxRaffleV4.sol";

interface IVrfSubscriptions {
    function addConsumer(uint256 subId, address consumer) external;
    function getSubscription(uint256 subId)
        external
        view
        returns (uint96 balance, uint96 nativeBalance, uint64 requests, address owner, address[] memory consumers);
}

interface ISafe {
    function getThreshold() external view returns (uint256);
}

/// @notice Deploys LabxRaffleV4 to Ethereum Sepolia, owned by the LABx Safe from its first block, and registers it with
///         the existing Chainlink subscription. The contract starts paused, so the Safe still has to open it.
///         The sender must own the subscription. Run with --account or --keystore, never with a key on the command line.
contract DeployV4Sepolia is Script {
    address internal constant SAFE = 0x97C3C44378571FeE5D11593ee11f26a8626Bdfd1;
    // Chainlink VRF v2.5 and Circle USDC on Sepolia. The lane's price limit is 500 gwei.
    address internal constant USDC = 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238;
    address internal constant COORDINATOR = 0x9DdfaCa8183c41ad55329BdeeD9F6A8d53168B1B;
    bytes32 internal constant KEY_HASH = 0x787d74caea10b2b357790d5b5247c2f63d1d91572a9846f780606e4d953677ae;
    uint256 internal constant SUBSCRIPTION =
        87872268328198099397228888276383491550742527734296569403303774370612241641662;

    function run() external returns (LabxRaffleV4 raffle) {
        require(block.chainid == 11155111, "LABx: Sepolia only");
        require(ISafe(SAFE).getThreshold() > 0, "LABx: the owner is not a Safe");
        address verifier = vm.envAddress("VERIFIER_ADDRESS");
        (, uint96 funds,, address subscriptionOwner,) = IVrfSubscriptions(COORDINATOR).getSubscription(SUBSCRIPTION);
        require(subscriptionOwner == msg.sender, "LABx: the sender does not own the Chainlink subscription");

        vm.startBroadcast();
        raffle = new LabxRaffleV4(
            LabxRaffleV4.Config({
                owner: SAFE,
                treasury: SAFE,
                verifier: verifier,
                feeBps: 500,
                usdc: USDC,
                coordinator: COORDINATOR,
                keyHash: KEY_HASH,
                subscriptionId: SUBSCRIPTION,
                callbackGasLimit: 200_000,
                requestConfirmations: 3
            })
        );
        IVrfSubscriptions(COORDINATOR).addConsumer(SUBSCRIPTION, address(raffle));
        vm.stopBroadcast();

        console2.log("LabxRaffleV4", address(raffle));
        console2.log("Owner and treasury", SAFE);
        console2.log("Verifier", verifier);
        console2.log("Chainlink subscription balance (wei)", funds);
        console2.log("Paused. The Safe opens it with setPaused(false).");
    }
}
