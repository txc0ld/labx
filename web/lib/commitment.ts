import { encodeAbiParameters, keccak256, parseAbiParameters, type Address, type Hex } from "viem";

export function hashCommitment(args: {
  chainId: bigint;
  labx: Address;
  nonce: Hex;
  nft: Address;
  tokenId: bigint;
  publicHash: Hex;
  privateHash: Hex;
  salt: Hex;
}): Hex {
  return keccak256(
    encodeAbiParameters(parseAbiParameters("uint256, address, bytes32, address, uint256, bytes32, bytes32, bytes32"), [
      args.chainId,
      args.labx,
      args.nonce,
      args.nft,
      args.tokenId,
      args.publicHash,
      args.privateHash,
      args.salt
    ])
  );
}
