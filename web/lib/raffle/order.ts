import { encodeAbiParameters, getAbiItem, keccak256, type Address, type Hex } from "viem";
import { raffleAbi, type Deployment } from "./contract";

/** One purchase. The buyer signs a USDC payment whose nonce is the hash of all of it, so nothing in it can be changed. */
export type Order = {
  buyer: Address;
  id: bigint;
  packageId: bigint;
  quantity: number;
  /** Hash of the terms the buyer accepted. */
  terms: Hex;
  /** The payment cannot be collected from this time on, in Unix seconds. */
  validBefore: bigint;
  /** Tells apart two otherwise identical purchases. */
  salt: Hex;
};

/** How long a signed purchase can be collected: long enough to find the phone, too short to turn up when it is forgotten. */
export const ORDER_SECONDS = 15 * 60;

const orderParameter = getAbiItem({ abi: raffleAbi, name: "buyFor" }).inputs[0];

export function orderHash(order: Order): Hex {
  return keccak256(encodeAbiParameters([orderParameter], [order]));
}

/** The one thing a buyer signs: a USDC payment (EIP-3009) that only the raffle contract can collect, and only for this order. */
export function paymentTypedData(deployment: Deployment, order: Order, cost: bigint) {
  return {
    domain: { name: deployment.usdcName, version: "2", chainId: deployment.chainId, verifyingContract: deployment.usdc },
    types: {
      ReceiveWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" }
      ]
    },
    primaryType: "ReceiveWithAuthorization",
    message: {
      from: order.buyer,
      to: deployment.raffle,
      value: cost,
      validAfter: 0n,
      validBefore: order.validBefore,
      nonce: orderHash(order)
    }
  } as const;
}
