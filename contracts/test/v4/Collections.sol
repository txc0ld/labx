// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";

/// @dev Collections that the site's trusted-source check has to tell apart.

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
