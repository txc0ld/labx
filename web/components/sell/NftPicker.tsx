"use client";

import { useState } from "react";
import { encodeFunctionData, parseAbi, type Address } from "viem";
import { callApi, type NftView } from "@/lib/raffle/api";
import { network } from "@/lib/raffle/deployments";
import { untilSeen, useLive, whatHappened } from "@/lib/site/live";
import { readNftLink } from "@/lib/site/nft-link";
import { useTask } from "@/lib/site/task";
import { Trouble } from "@/lib/trouble";
import { sendTransaction } from "@/lib/wallet/wallet";
import { Artwork, Verified } from "../raffle/Artwork";

const keyOf = (nft: NftView) => `${nft.contract}/${nft.tokenId}`;

/**
 * Choosing the NFT: one from the wallet, or any other by its link. LABx checks it before it can be chosen. Give it a key of the
 * seller's address.
 */
export function NftPicker({ seller, chosen, onChoose }: { seller: Address; chosen: NftView | null; onChoose: (nft: NftView) => void }) {
  const wallet = useLive("GET /api/accounts/[address]/nfts", `/api/accounts/${seller}/nfts`, { seconds: 60 });
  const [link, setLink] = useState("");
  const [pasted, setPasted] = useState<NftView | null>(null);
  const check = useTask<"link">();
  const mint = useTask<"mint">();
  const found = wallet.snapshot?.data.nfts ?? null;
  const nfts = [...(pasted && !found?.some(nft => keyOf(nft) === keyOf(pasted)) ? [pasted] : []), ...(found ?? [])];

  async function paste(text: string) {
    setLink(text);
    const nft = await check.run({
      what: "link",
      says: "Checking it with a trusted source",
      async work() {
        if (!text.trim()) return null;
        const wanted = readNftLink(text);
        if (!wanted) throw new Trouble("Paste the link to one NFT, or its contract address and token number.");
        const { data } = await callApi("POST /api/raffles/check", "/api/raffles/check", { seller, ...wanted });
        return data.nft;
      },
      // Only what stands in the field now is wanted.
      instead: true
    });
    if (!nft) return;
    setPasted(nft);
    onChoose(nft);
    setLink("");
  }

  async function make(collection: Address) {
    const nft = await mint.run({
      what: "mint",
      says: "Making your test NFT",
      async work() {
        const data = encodeFunctionData({ abi: parseAbi(["function mint() returns (uint256)"]), functionName: "mint" });
        const hash = await sendTransaction(seller, { to: collection, data });
        const before = found?.length ?? 0;
        const arrived = async () => {
          const next = (await wallet.refresh())?.data.nfts ?? [];
          return next.length > before && next[0];
        };
        const made = await untilSeen(hash, arrived, 120);
        if (!made) throw new Trouble("This is taking longer than usual. Look here again in a minute.");
        return made;
      },
      explain: error => whatHappened(error, "", "Look here again in a minute.")
    });
    if (nft) onChoose(nft);
  }

  return (
    <div className="stack">
      {wallet.at === "loading" && (
        <p className="waiting" role="status">
          Looking for your NFTs
        </p>
      )}
      {wallet.at === "failing" && (
        <p className="notice" role="status">
          Your NFTs can&apos;t be loaded right now. You can still paste a link.
        </p>
      )}
      {wallet.at === "ready" && nfts.length === 0 && <p>No NFTs that can be raffled were found in this wallet.</p>}
      {nfts.length > 0 && (
        <fieldset>
          <legend className="sr">Your NFTs</legend>
          <div className="nfts">
            {nfts.map(nft => (
              <label key={keyOf(nft)} className="nft">
                <input
                  className="sr"
                  type="radio"
                  name="nft"
                  checked={chosen !== null && keyOf(chosen) === keyOf(nft)}
                  onChange={() => onChoose(nft)}
                />
                <Artwork nft={nft} />
                {nft.name}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      {chosen && (
        <p className="row small">
          <strong>{chosen.name}</strong> <Verified nft={chosen} />
        </p>
      )}
      <div className="field">
        <label htmlFor="nft-link">{nfts.length > 0 ? "Or paste a link to another one" : "Paste a link to your NFT"}</label>
        <input
          id="nft-link"
          value={link}
          onChange={event => void paste(event.target.value)}
          placeholder="Link, or address and token number"
          autoComplete="off"
          spellCheck={false}
          aria-describedby="nft-link-answer"
        />
        <p id="nft-link-answer" className={check.task.at === "problem" ? "problem" : "small soft"} aria-live="polite">
          {check.task.at !== "idle" && check.task.says}
        </p>
      </div>
      {network.testArt && (
        <div className="stack" style={{ gap: "0.6rem" }}>
          <div className="row">
            <button type="button" className="btn compact" aria-busy={mint.task.at === "busy"} onClick={() => void make(network.testArt!)}>
              {mint.busy("mint") ?? "Get a free test NFT"}
            </button>
            <span className="small soft">
              Only these can be raffled on the test site. Making and listing one takes a little test ETH.{" "}
              {network.etherFaucet && (
                <a className="link" href={network.etherFaucet} target="_blank" rel="noreferrer">
                  Get free test ETH
                </a>
              )}
            </span>
          </div>
          {mint.task.at === "problem" && (
            <p className="notice" role="alert">
              {mint.task.says}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
