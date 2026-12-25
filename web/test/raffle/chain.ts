import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  parseAbi,
  toHex,
  type Abi,
  type Address,
  type Hex,
  type PrivateKeyAccount
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { nftAbi, raffleAbi, usdcAbi, type Deployment } from "@/lib/raffle/contract";
import { listingTransaction, permitTypedData, type ListingTerms } from "@/lib/raffle/listing";
import { parseRaffle, type Raffle } from "@/lib/raffle/raffle";
import { person } from "./keys";
import { MULTICALL3, MULTICALL3_CODE } from "./multicall3";

const mocks = parseAbi([
  "function mint(address to, uint256 amount)",
  "function setPaused(bool next)",
  "function setBlocked(address account, bool value)",
  "function cancelAuthorization(bytes32 nonce)",
  "function calculateRequestPriceNative(uint32 callbackGas, uint32 words) view returns (uint256)",
  "function estimateRequestPriceNative(uint32 callbackGas, uint32 words, uint256 gasPrice) view returns (uint256)",
  "event DrawRequested(uint256 indexed id, uint256 indexed requestId)",
  "function fulfill(uint256 id, uint256 word) returns (bool ok)",
  "function mint() returns (uint256 tokenId)",
  "function totalSupply() view returns (uint256)"
]);

type Artifact = {
  abi: Abi;
  bytecode: { object: Hex };
  deployedBytecode: { object: Hex; immutableReferences: Record<string, { start: number; length: number }[]> };
};

/** A contract as `./check` compiles it for the site: from any file but the contracts' own tests, which end in .t.sol. */
export function artifact(file: string, name: string): Artifact {
  return JSON.parse(readFileSync(resolve(process.cwd(), `../contracts/out/${file}/${name}.json`), "utf8"));
}

/**
 * The port a program says it listens on. It chooses one itself, with port 0: one that was free a moment ago may be taken by
 * now, and then two tests share a chain or a site.
 */
export async function portOf(program: ChildProcess): Promise<number> {
  let said = "";
  const port = await new Promise<number>((done, reject) => {
    for (const stream of [program.stdout, program.stderr])
      stream?.on("data", chunk => {
        said += String(chunk);
        const found = said.match(/127\.0\.0\.1:(\d+)\D/);
        if (found) done(Number(found[1]));
      });
    program.on("error", reject);
    program.on("exit", () => reject(new Error(`It did not start:\n${said.slice(-2000)}`)));
  });
  // Whatever else it says is read and forgotten.
  for (const stream of [program.stdout, program.stderr]) stream?.removeAllListeners("data").resume();
  return port;
}

/** A local chain with the raffle contract, test USDC, a test collection and a stand-in for Chainlink. Its clock starts `at`, or now. */
export async function raffleChain({ at }: { at?: number } = {}) {
  const clock = at ? ["--timestamp", String(at)] : [];
  const node = spawn("anvil", ["--host", "127.0.0.1", "--port", "0", ...clock], { stdio: ["ignore", "pipe", "pipe"] });
  // Also when a test stops before it can close it.
  process.once("exit", () => node.kill());
  const url = `http://127.0.0.1:${await portOf(node)}`;
  const client = createPublicClient({ chain: foundry, transport: http(url), pollingInterval: 20, cacheTime: 0 });
  const rpc = (method: string, params: unknown[] = []) => client.request({ method, params } as never);
  await rpc("anvil_setCode", [MULTICALL3, MULTICALL3_CODE]);

  const people = {
    seller: person("seller"),
    alice: person("alice"),
    bob: person("bob"),
    carol: person("carol"),
    runner: person("runner")
  };
  const [owner, treasury, verifier] = ["owner", "treasury", "verifier"].map(person);
  for (const account of [...Object.values(people), owner]) await rpc("anvil_setBalance", [account.address, toHex(10n ** 20n)]);
  // The deployer is Anvil's own first account, so it never shares an address with a person in a test.
  const deployer = mnemonicToAccount("test test test test test test test test test test test junk");
  const wallet = (account: PrivateKeyAccount | typeof deployer) => createWalletClient({ account, chain: foundry, transport: http(url) });

  /**
   * Waits until a transaction is in a block. Viem's own way overlooks a block that comes at the wrong moment, about once in 800
   * on a busy machine. On this chain no other block follows, so the test would hang.
   */
  async function receipt(hash: Hex) {
    while (node.exitCode === null && node.signalCode === null) {
      const found = await client.getTransactionReceipt({ hash }).catch(() => null);
      if (found) return found;
      await new Promise(done => setTimeout(done, 20));
    }
    throw new Error("The chain has stopped.");
  }
  async function mined(hash: Hex) {
    const found = await receipt(hash);
    if (found.status !== "success") throw new Error(`Transaction ${hash} failed.`);
    return found;
  }
  async function deploy(file: string, name: string, args: readonly unknown[] = []): Promise<Address> {
    const { abi, bytecode } = artifact(file, name);
    const { contractAddress } = await mined(await wallet(deployer).deployContract({ abi, bytecode: bytecode.object, args } as never));
    if (!contractAddress) throw new Error(`${name} was not created.`);
    return getAddress(contractAddress);
  }

  const usdc = await deploy("Fixture.sol", "TestUsdc");
  const nft = await deploy("Fixture.sol", "TestNft");
  const vrf = await deploy("Fixture.sol", "TestVrf");
  const config = { owner: owner.address, treasury: treasury.address, verifier: verifier.address, feeBps: 500, usdc, vrf };
  const raffle = await deploy("LabxRaffleV4.sol", "LabxRaffleV4", [config]);
  const art = await deploy("LabxTestArt.sol", "LabxTestArt");
  const deployment: Deployment = { chainId: foundry.id, raffle, block: 0n, usdc, usdcName: "USDC", vrf };
  await mined(await wallet(owner).writeContract({ address: raffle, abi: mocks, functionName: "setPaused", args: [false] }));

  const now = async () => Number((await client.getBlock()).timestamp);

  return {
    id: foundry.id,
    client,
    url,
    deployment,
    nft,
    /** The free test NFTs, as anyone can mint them on Sepolia. */
    art,
    people,
    treasury,
    verifier,
    owner,
    wallet,
    receipt,
    mined,
    now,
    rpc,
    close: () => node.kill(),

    async warp(seconds: number) {
      await rpc("evm_increaseTime", [seconds]);
      await rpc("evm_mine");
    },
    async read(id: bigint): Promise<Raffle> {
      const found = parseRaffle(id, await client.readContract({ address: raffle, abi: raffleAbi, functionName: "getRaffle", args: [id] }));
      if (!found) throw new Error(`There is no raffle ${id}.`);
      return found;
    },
    /** Sends a transaction to the raffle contract and waits for it. */
    async call(account: PrivateKeyAccount, functionName: string, args: readonly unknown[], value?: bigint) {
      return mined(
        await wallet(account).writeContract({ address: raffle, abi: [...raffleAbi, ...mocks], functionName, args, value } as never)
      );
    },
    /** Pauses the contract with a transaction that goes to the front of the next block. Does not wait for it. */
    async pauseFirst() {
      const fees = { maxFeePerGas: 10n ** 12n, maxPriorityFeePerGas: 10n ** 11n, gas: 200_000n };
      await wallet(owner).writeContract({ address: raffle, abi: mocks, functionName: "setPaused", args: [true], ...fees });
    },
    balance: (account: Address) => client.readContract({ address: usdc, abi: usdcAbi, functionName: "balanceOf", args: [account] }),
    ownerOf: (tokenId: bigint, collection: Address = nft) =>
      client.readContract({ address: collection, abi: nftAbi, functionName: "ownerOf", args: [tokenId] }),
    /** How many test NFTs there are, which is also the number of the newest. */
    artCount: () => client.readContract({ address: art, abi: mocks, functionName: "totalSupply" }),
    async mintUsdc(to: Address, amount: bigint) {
      await mined(await wallet(deployer).writeContract({ address: usdc, abi: mocks, functionName: "mint", args: [to, amount] }));
    },
    async mintNft(to: Address, tokenId: bigint) {
      await mined(await wallet(deployer).writeContract({ address: nft, abi: mocks, functionName: "mint", args: [to, tokenId] }));
    },
    async mintArt(account: PrivateKeyAccount) {
      await mined(await wallet(account).writeContract({ address: art, abi: mocks, functionName: "mint" }));
    },
    async block(account: Address, value: boolean) {
      await mined(await wallet(deployer).writeContract({ address: usdc, abi: mocks, functionName: "setBlocked", args: [account, value] }));
    },
    /** Takes back a payment that was signed but not collected yet. */
    async cancelPayment(account: PrivateKeyAccount, nonce: Hex) {
      await mined(await wallet(account).writeContract({ address: usdc, abi: mocks, functionName: "cancelAuthorization", args: [nonce] }));
    },
    async approve(account: PrivateKeyAccount, amount: bigint) {
      await mined(await wallet(account).writeContract({ address: usdc, abi: usdcAbi, functionName: "approve", args: [raffle, amount] }));
    },
    /** LABx's signature for a listing, as its server gives it. */
    async permit(seller: Address, tokenId: bigint, terms: ListingTerms, collection: Address = nft) {
      const expiresAt = BigInt((await now()) + 3600);
      const signature = await verifier.signTypedData(permitTypedData({ deployment, seller, nft: collection, tokenId, terms, expiresAt }));
      return { expiresAt, signature };
    },
    /** Lists an NFT the seller already has, in one transaction. */
    async listOwned(seller: PrivateKeyAccount, collection: Address, tokenId: bigint, terms: ListingTerms): Promise<bigint> {
      const permit = await this.permit(seller.address, tokenId, terms, collection);
      await mined(
        await wallet(seller).sendTransaction(
          listingTransaction({ raffle, seller: seller.address, nft: collection, tokenId, terms, permit })
        )
      );
      return client.readContract({ address: raffle, abi: raffleAbi, functionName: "raffleCount" });
    },
    /** Mints an NFT to the seller and lists it. */
    async list(tokenId: bigint, terms: ListingTerms, seller: PrivateKeyAccount = people.seller): Promise<bigint> {
      await this.mintNft(seller.address, tokenId);
      return this.listOwned(seller, nft, tokenId, terms);
    },
    deploy,
    async drawFee(gasPrice: bigint) {
      const gas = await client.readContract({ address: raffle, abi: raffleAbi, functionName: "CALLBACK_GAS" });
      return client.readContract({ address: vrf, abi: mocks, functionName: "estimateRequestPriceNative", args: [gas, 1, gasPrice] });
    },
    /** The draws that Chainlink was asked for, the latest at the end. */
    async draws(): Promise<bigint[]> {
      const asked = await client.getContractEvents({
        address: raffle,
        abi: mocks,
        eventName: "DrawRequested",
        fromBlock: 0n,
        strict: true
      });
      return asked.map(({ args }) => args.requestId);
    },
    /** Answers the latest one, or another, as Chainlink would, always with enough gas for the callback. */
    async answer(word: bigint, draw?: bigint) {
      const id = draw ?? (await this.draws()).at(-1)!;
      await mined(
        await wallet(deployer).writeContract({ address: vrf, abi: mocks, functionName: "fulfill", args: [id, word], gas: 1_000_000n })
      );
    }
  };
}

export type RaffleChain = Awaited<ReturnType<typeof raffleChain>>;
