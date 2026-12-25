import { existsSync } from "node:fs";
import { hexToBytes, keccak256, type AbiParameter } from "viem";
import { describe, expect, it } from "vitest";
import { raffleAbi } from "@/lib/raffle/contract";
import { artifact } from "./chain";

type Item = { type: string; name?: string; stateMutability?: string; inputs?: readonly AbiParameter[]; outputs?: readonly AbiParameter[] };

/** An ABI item without the compiler's extras, so that a hand-written one and a compiled one compare equal. */
function shape(item: Item) {
  const parameter = (p: AbiParameter & { indexed?: boolean; components?: readonly AbiParameter[] }): unknown => ({
    name: p.name || undefined,
    type: p.type,
    indexed: p.indexed || undefined,
    components: p.components?.map(parameter)
  });
  return {
    type: item.type,
    name: item.name,
    stateMutability: item.stateMutability,
    inputs: item.inputs?.map(parameter),
    outputs: item.outputs?.map(parameter)
  };
}

// The contract is compiled in CI and by anyone who works on it, but not for a website-only change.
const compiled = existsSync("../contracts/out/LabxRaffleV4.sol/LabxRaffleV4.json");

describe.runIf(compiled)("the raffle ABI", () => {
  const contract = compiled ? (artifact("LabxRaffleV4.sol", "LabxRaffleV4").abi as Item[]).map(shape) : [];
  it.each((raffleAbi as readonly Item[]).map(item => [`${item.type} ${item.name}`, item] as const))(
    "%s matches the contract",
    (_, item) => {
      expect(contract).toContainEqual(shape(item));
    }
  );
});

describe.runIf(compiled)("the compiled raffle contract", () => {
  it("is, byte for byte, the one on Sepolia", () => {
    // The compiler's settings count as well, and the source alone does not show them. At these places the contract keeps the
    // addresses that it was deployed with.
    const { object, immutableReferences } = artifact("LabxRaffleV4.sol", "LabxRaffleV4").deployedBytecode;
    const code = hexToBytes(object);
    for (const { start, length } of Object.values(immutableReferences).flat()) code.fill(0, start, start + length);
    expect(keccak256(code)).toBe("0x09b80792bfe7620bd3d65d0ba1f3f945cb87be2f062da43ab10c8148f146e53a");
  });
});
