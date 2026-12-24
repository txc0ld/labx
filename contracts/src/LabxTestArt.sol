// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC721Enumerable} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721Enumerable.sol";
import {Base64} from "@openzeppelin/contracts/utils/Base64.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

/// @title LabxTestArt
/// @notice Free NFTs for trying LABx on a test network. Anyone can mint one. They have no value.
contract LabxTestArt is ERC721Enumerable {
    using Strings for uint256;

    constructor() ERC721("LABx Test Art", "LABTEST") {
        require(block.chainid != 1, "LABx: test networks only");
    }

    function mint() external returns (uint256 tokenId) {
        tokenId = totalSupply() + 1;
        _mint(msg.sender, tokenId);
    }

    /// @dev Drawn from the token's number and kept on the chain, so it always loads.
    function tokenURI(uint256 tokenId) public view override returns (string memory) {
        _requireOwned(tokenId);
        string[5] memory light = ["#D8BAFF", "#EAC098", "#F2F3F5", "#FFE7A3", "#E9FF91"];
        string[5] memory deep = ["#B37DF6", "#C78A50", "#C0C4CA", "#FDBD29", "#CCFF00"];
        uint256 seed = uint256(keccak256(abi.encode(tokenId)));
        uint256 tone = tokenId % 5;
        string memory circles;
        for (uint256 i; i < 7; ++i) {
            uint256 part = seed >> (i * 24);
            circles = string.concat(
                circles,
                '<circle cx="',
                (60 + (part & 0xff) * 480 / 255).toString(),
                '" cy="',
                (60 + (part >> 8 & 0xff) * 480 / 255).toString(),
                '" r="',
                (24 + (part >> 16 & 0xff) * 76 / 255).toString(),
                '" fill="url(#b)"/>'
            );
        }
        bytes memory svg = abi.encodePacked(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600"><defs><linearGradient id="a" x2="1" y2="1"><stop stop-color="',
            deep[tone],
            '"/><stop offset=".5" stop-color="',
            light[tone],
            '"/><stop offset="1" stop-color="',
            deep[tone],
            '"/></linearGradient><radialGradient id="b" cx=".32" cy=".24" r=".78"><stop stop-color="#626262"/><stop offset=".3" stop-color="#222"/><stop offset="1"/></radialGradient></defs><path fill="url(#a)" d="M0 0h600v600H0z"/>',
            circles,
            "</svg>"
        );
        return string.concat(
            "data:application/json;base64,",
            Base64.encode(
                abi.encodePacked(
                    '{"name":"LABx Test Art #',
                    tokenId.toString(),
                    '","description":"A free NFT for trying LABx on a test network. It has no value.","image":"data:image/svg+xml;base64,',
                    Base64.encode(svg),
                    '"}'
                )
            )
        );
    }
}
