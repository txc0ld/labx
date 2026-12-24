import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const at = (file: string) => path.join(ROOT, file);
const read = (file: string) => readFileSync(at(file), "utf8");
/** Everything in the repository, without the libraries of others. */
const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1e8 })
  .split("\n")
  .filter(file => file && !file.startsWith("contracts/lib/") && existsSync(at(file)));

/** Every document, and who it is for. */
const DOCUMENTS: Record<string, string> = {
  "AGENTS.md": "whoever changes the code: what no check can catch",
  "CLAUDE.md": "Claude Code, which looks for this name. It only points to AGENTS.md",
  "README.md": "people who find the repository",
  "SECURITY.md": "people who want to report a problem",
  "LAUNCH.md": "the owner: what has to happen before real money",
  "LEGAL.md": "the owner's lawyer"
};
/** What to do with a text that would be the next one. */
const INSTEAD =
  "Text goes stale without anyone noticing, and whoever works here takes it for true. Make a rule a type, a lint or a test. Put a reason next to its code, and what you did and found into the commit.";
const LICENCES = /(^|\/)(OFL|doto-OFL)[^/]*\.txt$/;

describe("the documents", () => {
  it("has no documents but the ones somebody needs", () => {
    const text = tracked.filter(file => /\.(md|mdc|mdx|txt|rst)$|(^|\/)\.(agents|claude|cursor|codex)\//i.test(file));
    expect(
      text.filter(file => !(file in DOCUMENTS) && !LICENCES.test(file)),
      INSTEAD
    ).toEqual([]);
    expect(Object.keys(DOCUMENTS).filter(file => !tracked.includes(file))).toEqual([]);
  });

  it("asks nobody to read more than half a page before they start", () => {
    expect(read("CLAUDE.md").trim()).toBe("@AGENTS.md");
    expect(statSync(at("AGENTS.md")).size, INSTEAD).toBeLessThanOrEqual(1_500);
  });

  it("has no link that leads nowhere", () => {
    const broken = Object.keys(DOCUMENTS)
      .filter(file => tracked.includes(file))
      .flatMap(file =>
        [...read(file).matchAll(/\]\((?!https?:|#|mailto:)([^)#\s]+)|`((?:web|contracts|\.github)\/[\w./[\]-]+)`/g)]
          .map(([, link, code]) => link ?? code)
          .filter(link => !existsSync(path.join(ROOT, path.dirname(file), link)))
          .map(link => `${file}: ${link}`)
      );
    expect(broken).toEqual([]);
  });
});
