// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {console2} from "forge-std/console2.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LabxRaffleV4} from "../../src/LabxRaffleV4.sol";
import {DeployV4Sepolia} from "../../script/DeployV4.s.sol";
import {RaffleFixture} from "./Fixture.sol";

interface IRealUsdc is IERC20 {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function blacklister() external view returns (address);
    function blacklist(address account) external;
    function unBlacklist(address account) external;
    function pauser() external view returns (address);
    function pause() external;
    function unpause() external;
}

interface IRealVrf {
    function s_vrfCoordinator() external view returns (address);
    function calculateRequestPriceNative(uint32 callbackGasLimit, uint32 numWords) external view returns (uint256);
    function rawFulfillRandomWords(uint256 requestId, uint256[] calldata randomWords) external;
}

/// @dev The raffle against the live networks' own contracts, on a local copy of their latest state. Nothing is sent.
///
///          MAINNET_RPC=https://... SEPOLIA_RPC=https://... forge test --match-path test/v4/Fork.t.sol -vv
///
///      Each network is skipped unless its RPC is given.
contract ForkTest is RaffleFixture {
    IRealUsdc internal realUsdc;
    IRealVrf internal realVrf;
    address internal erin;
    uint256 internal erinKey;

    function setUp() public override {
        (verifier, verifierKey) = makeAddrAndKey("verifier");
        (erin, erinKey) = makeAddrAndKey("a buyer who has never held ETH");
    }

    function _fork(string memory rpc, address usdcAddress, address vrfAddress) internal {
        string memory url = vm.envOr(rpc, string(""));
        if (bytes(url).length == 0) vm.skip(true);
        vm.createSelectFork(url);
        realUsdc = IRealUsdc(usdcAddress);
        realVrf = IRealVrf(vrfAddress);
        LabxRaffleV4.Config memory config = LabxRaffleV4.Config({
            owner: safe, treasury: treasury, verifier: verifier, feeBps: 500, usdc: usdcAddress, vrf: vrfAddress
        });
        raffle = new LabxRaffleV4(config);
        vm.prank(safe);
        raffle.setPaused(false);
        vm.deal(address(this), 100 ether);
        vm.txGasPrice(20 gwei);
    }

    function _mainnet() internal {
        _fork("MAINNET_RPC", 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48, 0x02aae1A04f9828517b3007f83f6181900CaD910c);
    }

    /// @dev Lists a real token as its real owner, sells two packages, draws, answers and pays out.
    function _wholeRaffle(address collection, uint256 tokenId) internal returns (uint256 id) {
        // Foundry's usual addresses hold some USDC on the live networks too.
        uint256 held = realUsdc.balanceOf(address(raffle));
        id = _listAsOwner(collection, tokenId);
        _buyReal(alice, id, 0, 3);
        _buyWithSignature(id);
        _drawReal(id, 4);
        assertEq(raffle.winnerOf(id), erin);

        address from = _raffle(id).seller;
        uint256 before = realUsdc.balanceOf(from);
        uint256 gasBefore = gasleft();
        raffle.settle(id);
        console2.log("  payout gas", gasBefore - gasleft());
        assertEq(IERC721(collection).ownerOf(tokenId), erin);
        assertEq(realUsdc.balanceOf(from) - before, 71.25e6);
        assertEq(realUsdc.balanceOf(address(raffle)), held);
        assertEq(_raffle(id).balance, 0);
    }

    function _listAsOwner(address collection, uint256 tokenId) internal returns (uint256) {
        address from = IERC721(collection).ownerOf(tokenId);
        bytes memory data = _data(from, collection, tokenId, _listing(block.timestamp + 7 days, 2, _packages()));
        vm.prank(from);
        IERC721(collection).safeTransferFrom(from, address(raffle), tokenId, data);
        assertEq(IERC721(collection).ownerOf(tokenId), address(raffle));
        return raffle.raffleCount();
    }

    function _buyReal(address buyer, uint256 id, uint256 packageId, uint32 quantity) internal {
        deal(address(realUsdc), buyer, 1000e6);
        vm.startPrank(buyer);
        realUsdc.approve(address(raffle), 1000e6);
        raffle.buy(id, packageId, quantity, TERMS);
        vm.stopPrank();
    }

    /// @dev Signs against USDC's own domain. If the encoding were wrong, the real contract would refuse it.
    function _buyWithSignature(uint256 id) internal {
        deal(address(realUsdc), erin, 45e6);
        LabxRaffleV4.Order memory order = LabxRaffleV4.Order({
            buyer: erin,
            id: id,
            packageId: 1,
            quantity: 1,
            terms: TERMS,
            validBefore: block.timestamp + 10 minutes,
            salt: keccak256("salt")
        });
        bytes32 typehash = keccak256(
            "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
        );
        bytes32 payment = keccak256(
            abi.encode(typehash, erin, address(raffle), 45e6, 0, order.validBefore, keccak256(abi.encode(order)))
        );
        bytes memory signature = _sign(erinKey, realUsdc.DOMAIN_SEPARATOR(), payment);
        assertEq(erin.balance, 0);
        uint256 gasBefore = gasleft();
        raffle.buyFor(order, signature);
        console2.log("  one-signature purchase gas", gasBefore - gasleft());
        assertEq(realUsdc.balanceOf(erin), 0);
    }

    /// @dev Pays Chainlink's real price and answers through Chainlink's real contract, as its coordinator does.
    function _drawReal(uint256 id, uint256 word) internal {
        vm.warp(_raffle(id).endsAt);
        uint256 fee = realVrf.calculateRequestPriceNative(raffle.CALLBACK_GAS(), 1);
        console2.log("  Chainlink fee at 20 gwei (wei)", fee);
        // Foundry's usual addresses hold some ETH on the live networks.
        uint256 held = address(raffle).balance;
        uint256 mine = address(this).balance;
        vm.recordLogs();
        raffle.draw{value: fee + 1 ether}(id);
        uint256 requestId = uint256(_lastTopic(keccak256("DrawRequested(uint256,uint256)"), 2));
        assertEq(address(raffle).balance, held);
        assertEq(address(this).balance, mine - fee);
        uint256[] memory words = new uint256[](1);
        words[0] = word;
        address answering = realVrf.s_vrfCoordinator();
        vm.prank(answering);
        realVrf.rawFulfillRandomWords(requestId, words);
        _assertPhase(id, LabxRaffleV4.Phase.Drawn);
    }

    function _lastTopic(bytes32 signature, uint256 index) internal view returns (bytes32 found) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(raffle) && logs[i].topics[0] == signature) found = logs[i].topics[index];
        }
        assertTrue(found != 0, "event not found");
    }

    function test_mainnet_boredApeYachtClub() public {
        _mainnet();
        _wholeRaffle(0xBC4CA0EdA7647A8aB7C2061c2E118A18a936f13D, 1);
    }

    function test_mainnet_azuki_erc721A() public {
        _mainnet();
        _wholeRaffle(0xED5AF388653567Af2F388E6224dC7C4b3241C544, 5000);
    }

    function test_mainnet_pudgyPenguins() public {
        _mainnet();
        _wholeRaffle(0xBd3531dA5CF5857e7CfAA92426877b022e612cf8, 100);
    }

    function test_mainnet_digiDaigaku_erc721C() public {
        _mainnet();
        _wholeRaffle(0xd1258DB6Ac08eB0e625B75b371C023dA478E94A9, 1);
    }

    function test_mainnet_milady() public {
        _mainnet();
        _wholeRaffle(0x5Af0D9827E0c53E4799BB226655A1de152A425a5, 10);
    }

    function test_mainnet_aSellerUsdcHasBlockedDoesNotHoldUpTheWinner() public {
        _mainnet();
        address collection = 0xBC4CA0EdA7647A8aB7C2061c2E118A18a936f13D;
        uint256 id = _listAsOwner(collection, 1);
        address from = _raffle(id).seller;
        _buyReal(alice, id, 0, 3);
        _buyWithSignature(id);
        _drawReal(id, 4);
        vm.prank(realUsdc.blacklister());
        realUsdc.blacklist(from);
        raffle.settle(id);
        assertEq(IERC721(collection).ownerOf(1), erin);
        assertEq(raffle.owed(from), 71.25e6);
        assertEq(realUsdc.balanceOf(treasury), 3.75e6);
        vm.prank(realUsdc.blacklister());
        realUsdc.unBlacklist(from);
        uint256 before = realUsdc.balanceOf(from);
        raffle.withdraw(from);
        assertEq(realUsdc.balanceOf(from) - before, 71.25e6);
    }

    function test_mainnet_whileUsdcIsPausedThePrizeStillArrivesAndTheMoneyWaits() public {
        _mainnet();
        address collection = 0xBd3531dA5CF5857e7CfAA92426877b022e612cf8;
        uint256 id = _listAsOwner(collection, 100);
        address from = _raffle(id).seller;
        _buyReal(alice, id, 0, 3);
        _buyWithSignature(id);
        _drawReal(id, 4);
        vm.prank(realUsdc.pauser());
        realUsdc.pause();
        raffle.settle(id);
        assertEq(IERC721(collection).ownerOf(100), erin);
        assertEq(raffle.owed(from), 71.25e6);
        assertEq(raffle.owed(treasury), 3.75e6);
        vm.prank(realUsdc.pauser());
        realUsdc.unpause();
        raffle.withdraw(treasury);
        assertEq(realUsdc.balanceOf(treasury), 3.75e6);
    }

    /// @dev Runs the deployment script itself, then a whole raffle on the contract it made.
    function test_sepolia_theDeploymentScript() public {
        _fork("SEPOLIA_RPC", 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238, 0x195f15F2d49d693cE265b4fB0fdDbE15b1850Cc1);
        address labxSafe = 0x97C3C44378571FeE5D11593ee11f26a8626Bdfd1;
        vm.setEnv("VERIFIER_ADDRESS", vm.toString(verifier));
        raffle = new DeployV4Sepolia().run();
        assertEq(raffle.owner(), labxSafe);
        assertEq(raffle.pendingOwner(), address(0));
        assertEq(raffle.treasury(), labxSafe);
        assertEq(raffle.verifier(), verifier);
        assertEq(raffle.feeBps(), 500);
        assertEq(address(raffle.usdc()), address(realUsdc));
        assertEq(address(raffle.vrf()), address(realVrf));
        assertTrue(raffle.paused());
        vm.prank(labxSafe);
        raffle.setPaused(false);
        uint256 before = realUsdc.balanceOf(labxSafe);
        _wholeRaffle(0x7620a24f711b50B74A56e97235E089A8Bd5313A6, 1);
        assertEq(realUsdc.balanceOf(labxSafe) - before, 3.75e6);
    }

    function test_sepolia_theTestCollection() public {
        _fork("SEPOLIA_RPC", 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238, 0x195f15F2d49d693cE265b4fB0fdDbE15b1850Cc1);
        _wholeRaffle(0x7620a24f711b50B74A56e97235E089A8Bd5313A6, 1);
    }
}
