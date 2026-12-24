import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const at = (file: string) => path.join(ROOT, file);
const read = (file: string) => readFileSync(at(file), "utf8");
/** Everything in the repository, without the libraries of others. */
const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1e8 })
  .split("\n")
  .filter(file => file && !file.startsWith("contracts/lib/") && existsSync(at(file)));

describe("the repository", () => {
  it("keeps the source of the contracts exactly as it is on the chain", () => {
    // Even a comment changes what a source proves. Something new is a new contract, in a file of its own.
    const deployed = {
      "contracts/src/LabxRaffleV4.sol": "3ee2bd953b86024524b5d110b31669d63a41e185b63dd58a4ed2f61f8c1d518e",
      "contracts/src/LabxTestArt.sol": "3de62159d5d197c5c91c411025ed0fac63f6305afd385d90e0219c1e5f518271"
    };
    for (const [file, sha256] of Object.entries(deployed)) expect(createHash("sha256").update(read(file)).digest("hex"), file).toBe(sha256);
  });

  it("gives its checks the names that main waits for", () => {
    // They are written into the rule for main on GitHub. Under another name a change could never be merged.
    const ci = read(".github/workflows/ci.yml");
    for (const job of ["contracts", "web"]) expect(ci).toMatch(new RegExp(`^  ${job}:$`, "m"));
    for (const name of ["chain-integration", "browser-acceptance (1)", "browser-acceptance (2)"]) expect(ci).toContain(`name: ${name}`);
  });

  it("holds no secrets", () => {
    expect(tracked.filter(file => /(^|\/)\.env/.test(file))).toEqual([".env.example"]);
    expect(read(".env.example").match(/^(?!NEXT_PUBLIC_)\w+=.+$/gm)).toBeNull();
    const secret =
      /-----BEGIN [A-Z ]*PRIVATE KEY|\b(re|sk|whsec)_[A-Za-z0-9]{20,}|(PRIVATE_KEY|SECRET|TOKEN|API_KEY)\w*["']?\s*[:=]\s*["']?(0x)?[0-9a-fA-F]{32,}/;
    const texts = tracked.filter(file => !/\.(png|webp|woff2|svg|ico|wav|zip|lock)$|package-lock\.json$/.test(file));
    expect(texts.filter(file => secret.test(read(file)))).toEqual([]);
  });
});
