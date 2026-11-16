/**
 * App audit 2026-11-14, candidate AA-42: a local file-store write cut short by process death leaves a full store copy
 * that git does not ignore.
 *
 * writeAll (lib/store.ts:80-91) writes the whole store to data/store.json.<uuid>.tmp beside the store (line 84), renames
 * it over data/store.json (line 85) and removes the temporary only in a finally block (lines 86-90). When the process
 * dies between writeFile and rename (Ctrl-C, kill, or a crash of the local dev server on the default file store), the
 * finally block never runs, so the temporary stays behind holding every record in the store. .gitignore:9 ignores only
 * web/data/store.json, so git status lists the copy and git add -A commits it. Expected: whatever an interrupted write
 * leaves under web/ is gone or ignored by the repository's own ignore rules, as the store itself is.
 *
 * Each write runs the real lib/store.ts in its own Node process (native type stripping), through activeStore() with no
 * storage provider or VERCEL set, the way the API routes reach it under `next dev`. The process's working directory is a
 * fresh temporary directory standing in for web/. Only fs/promises rename is replaced, by a hook that reports the
 * pending rename and never settles, so the signal always lands between writeFile and rename. Leftover files are then
 * checked with `git check-ignore` at the same path under the real web/, with personal core.excludesFile disabled.
 * From web/:
 *   npx vitest run test/app-audit/AA-42.test.ts
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const WEB = path.resolve(__dirname, "..", "..");
const STORE_MODULE = pathToFileURL(path.join(WEB, "lib", "store.ts")).href;

/** Records already in the local store, as the agreement and reserve routes save them. */
const EARLIER = {
  "agreement:fixture": JSON.stringify({ wallet: "0x0dae6E01A88826b4E77d717d9639B64F749C0152", terms: "fixture" }),
  "reserve:fixture": JSON.stringify({ salt: "0x5a17", nonce: "7" })
};
/** The record the interrupted write is saving, as the receipt route claims a delivery slot. */
const RECEIPT = { "receipt:fixture": JSON.stringify({ recipient: "buyer@example.com" }) };

/**
 * The writer process. With a signal name as its mode, fs/promises rename reports the pending rename on stdout and never
 * settles, so the test can stop the process at exactly that point. The timer only keeps the process alive meanwhile.
 */
const WRITER = `
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

const [storeModule, mode, entries] = process.argv.slice(2);
if (mode !== "complete") {
  fsp.rename = (from, to) => {
    process.stdout.write(JSON.stringify({ paused: { from, to } }) + "\\n");
    setTimeout(() => process.exit(3), 20000);
    return new Promise(() => {});
  };
  syncBuiltinESMExports();
}
const { activeStore } = await import(storeModule);
const saved = await activeStore().setIfAbsent(JSON.parse(entries));
process.stdout.write(JSON.stringify({ saved }) + "\\n");
`;

type Outcome = {
  code: number | null;
  signal: NodeJS.Signals | null;
  paused: { from: string; to: string } | null;
  saved: boolean | null;
  stderr: string;
};

let base: string;
let devWeb: string;
let writer: string;
const running = new Set<ChildProcess>();

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "labx-aa42-")));
  devWeb = path.join(base, "web");
  writer = path.join(base, "writer.mjs");
  await mkdir(devWeb);
  await writeFile(writer, WRITER);
});

afterEach(async () => {
  for (const child of running) child.kill("SIGKILL");
  running.clear();
  await rm(base, { recursive: true, force: true });
});

/** Saves `entries` from a separate process whose working directory is the stand-in web/, stopping it with `stopWith` at rename. */
function storeWrite(entries: Record<string, string>, stopWith?: NodeJS.Signals): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-warnings", writer, STORE_MODULE, stopWith ?? "complete", JSON.stringify(entries)], {
      cwd: devWeb,
      env: { NODE_ENV: "development" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    running.add(child);
    let pending = "";
    let stderr = "";
    let paused: Outcome["paused"] = null;
    let saved: Outcome["saved"] = null;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      pending += chunk;
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        const message = JSON.parse(pending.slice(0, end)) as { paused?: { from: string; to: string }; saved?: boolean };
        pending = pending.slice(end + 1);
        if (message.paused) {
          paused = message.paused;
          if (stopWith) child.kill(stopWith);
        }
        if (message.saved !== undefined) saved = message.saved;
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      running.delete(child);
      resolve({ code, signal, paused, saved, stderr });
    });
  });
}

/** Every file under the stand-in web/, relative to it. */
async function filesLeft(): Promise<string[]> {
  const entries = await readdir(devWeb, { recursive: true, withFileTypes: true });
  return entries
    .filter(entry => entry.isFile())
    .map(entry => path.relative(devWeb, path.join(entry.parentPath, entry.name)))
    .sort();
}

/** Whether git would add `file` at that path under the real web/, that is, no repository ignore rule matches it. */
function gitWouldAdd(file: string): boolean {
  const check = spawnSync("git", ["-c", "core.excludesFile=/dev/null", "check-ignore", "--quiet", "--no-index", "--", file], {
    cwd: WEB,
    encoding: "utf8"
  });
  if (check.status === 0 || check.status === 1) return check.status === 1;
  throw new Error(`git check-ignore could not decide ${file}: ${check.error?.message ?? check.stderr}`);
}

/** The files left under the stand-in web/ that git would add under the real web/, with their contents. */
async function leftForGit(): Promise<{ file: string; content: string }[]> {
  const exposed = [];
  for (const file of await filesLeft()) {
    if (gitWouldAdd(file)) exposed.push({ file, content: await readFile(path.join(devWeb, file), "utf8") });
  }
  return exposed;
}

async function storeContents(): Promise<unknown> {
  return JSON.parse(await readFile(path.join(devWeb, "data", "store.json"), "utf8"));
}

describe("AA-42: an interrupted local file-store write", () => {
  it("control: a completed write leaves only data/store.json, which git ignores", async () => {
    expect(await storeWrite(EARLIER)).toMatchObject({ code: 0, signal: null, paused: null, saved: true });
    expect(await filesLeft()).toEqual(["data/store.json"]);
    expect(await storeContents()).toEqual(EARLIER);
    expect(gitWouldAdd("data/store.json")).toBe(false);
    expect(await leftForGit()).toEqual([]);
  });

  it.each(["SIGINT", "SIGTERM", "SIGKILL"] as const)(
    "a write stopped by %s between writeFile and rename leaves nothing git would add",
    async signal => {
      expect(await storeWrite(EARLIER)).toMatchObject({ code: 0, signal: null, saved: true });

      const outcome = await storeWrite(RECEIPT, signal);
      // Control: the signal stopped the process while the write was renaming its temporary over data/store.json.
      expect(outcome).toMatchObject({ code: null, signal, saved: null, paused: { to: path.join(devWeb, "data", "store.json") } });
      // Control: the interrupted write never reached the store.
      expect(await storeContents()).toEqual(EARLIER);

      // Expected: nothing the interrupted write left behind sits at a path git would add.
      expect(await leftForGit()).toEqual([]);
    },
    30_000
  );
});
