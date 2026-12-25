// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";

/// @dev Collections out of the ordinary. The site's trusted-source check has to tell them apart, and the raffle to cope.

contract RunBySomeoneNft is ERC721("Run by someone", "RUN"), Ownable(msg.sender) {
    function mint(address to, uint256 tokenId) external {
        _mint(to, tokenId);
    }
}

/// @dev Announces EIP-5643: its tokens run out.
contract ExpiringNft is ERC721("Expiring", "EXP") {
    function mint(address to, uint256 tokenId) external {
        _mint(to, tokenId);
    }

    function supportsInterface(bytes4 id) public view override returns (bool) {
        return id == 0x8c65f84d || super.supportsInterface(id);
    }
}

/// @dev Fails instead of answering a question it does not know.
contract ShyNft is ERC721("Shy", "SHY") {
    function mint(address to, uint256 tokenId) external {
        _mint(to, tokenId);
    }

    function supportsInterface(bytes4 id) public view override returns (bool) {
        require(super.supportsInterface(id), "what?");
        return true;
    }
}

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
