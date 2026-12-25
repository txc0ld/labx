import { keccak256, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

/** Everyone can work out these keys. They are for chains on this computer only. */
export const testKey = (name: string): Hex => keccak256(toHex(`LABx test account: ${name}`));
export const person = (name: string) => privateKeyToAccount(testKey(name));
