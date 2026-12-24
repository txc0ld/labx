"use client";

import { useState } from "react";
import { encodeFunctionData, parseAbi, type Address } from "viem";
import { ApiError, callApi, type NftView } from "@/lib/raffle/api";
import { network } from "@/lib/raffle/deployments";
import { until, useLive, wentThrough, whatHappened } from "@/lib/site/live";
import { readNftLink } from "@/lib/site/nft-link";
import { sendTransaction } from "@/lib/wallet/wallet";
import { Artwork, Verified } from "../raffle/Artwork";

const keyOf = (nft: NftView) => `${nft.contract}/${nft.tokenId}`;

/** Choosing the NFT: one from the wallet, or any other by its link. LABx checks it before it can be chosen. */
export function NftPicker({
  seller,
  chosen,
  onChoose
}: {
  seller: Address;
  chosen: NftView | null;
  onChoose: (nft: NftView | null) => void;
}) {
  const wallet = useLive("GET /api/accounts/[address]/nfts", `/api/accounts/${seller}/nfts`, { seconds: 60 });
  const [link, setLink] = useState("");
  const [pasted, setPasted] = useState<NftView | null>(null);
  const [busy, setBusy] = useState<"check" | "mint" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const found = wallet.snapshot?.data.nfts ?? null;
  const nfts = [...(pasted && !found?.some(nft => keyOf(nft) === keyOf(pasted)) ? [pasted] : []), ...(found ?? [])];

  async function check(text: string) {
    setLink(text);
    setProblem(null);
    if (!text.trim()) return;
    const wanted = readNftLink(text);
    if (!wanted) return setProblem("Paste the link to one NFT, or its contract address and token number.");
    setBusy("check");
    try {
      const { data } = await callApi("POST /api/raffles/check", "/api/raffles/check", { seller, ...wanted });
      setPasted(data.nft);
      onChoose(data.nft);
      setLink("");
    } catch (error) {
      setProblem(error instanceof ApiError ? error.message : "That NFT couldn't be checked. Try again.");
    } finally {
      setBusy(null);
    }
  }

  async function mint(collection: Address) {
    if (busy) return;
    setBusy("mint");
    setProblem(null);
    try {
      const data = encodeFunctionData({ abi: parseAbi(["function mint() returns (uint256)"]), functionName: "mint" });
      const hash = await sendTransaction(seller, { to: collection, data });
      const before = found?.length ?? 0;
      const nft = await until(async () => {
        await wentThrough(hash);
        const next = (await wallet.refresh())?.data.nfts ?? [];
        return next.length > before && next[0];
      }, 120);
      if (nft) onChoose(nft);
    } catch (error) {
      setProblem(whatHappened(error, "", "Look here again in a minute."));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="stack">
      {!found ? (
        <p className={wallet.failed ? "notice" : "waiting"} role="status">
          {wallet.failed ? "Your NFTs can't be loaded right now. You can still paste a link." : "Looking for your NFTs"}
        </p>
      ) : nfts.length === 0 ? (
        <p>No NFTs that can be raffled were found in this wallet.</p>
      ) : null}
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
          onChange={event => void check(event.target.value)}
          placeholder="Link, or address and token number"
          autoComplete="off"
          spellCheck={false}
          aria-describedby="nft-link-answer"
        />
        <p id="nft-link-answer" className={problem ? "problem" : "small soft"} aria-live="polite">
          {busy === "check" ? "Checking it with a trusted source" : problem}
        </p>
      </div>
      {network.testArt && (
        <div className="row">
          <button
            type="button"
            className="btn compact"
            aria-busy={busy === "mint"}
            disabled={busy === "check"}
            onClick={() => void mint(network.testArt!)}
          >
            {busy === "mint" ? "Making your test NFT" : "Get a free test NFT"}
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
      )}
    </div>
  );
}
