"use client";

import { useState, type ReactNode } from "react";
import type { NftView } from "@/lib/raffle/api";

/** An NFT's picture, whole and never cropped. LABx's logo stands in for one that is missing or does not load. */
export function Artwork({ nft, eager = false, children }: { nft: NftView; eager?: boolean; children?: ReactNode }) {
  const [broken, setBroken] = useState(false);
  return (
    <div className="art">
      {/* Pictures come from anywhere or from the chain itself, so Next cannot resize them. */}
      {/* eslint-disable @next/next/no-img-element */}
      {nft.image && !broken ? (
        <img
          src={nft.image}
          alt={nft.name}
          loading={eager ? "eager" : "lazy"}
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setBroken(true)}
        />
      ) : (
        <img className="none" src="/brand/labx-logo.png" alt={`${nft.name}, without a picture`} />
      )}
      {/* eslint-enable @next/next/no-img-element */}
      {children}
    </div>
  );
}

export function Verified({ nft }: { nft: NftView }) {
  const { source, url } = nft.verifiedBy;
  return (
    <span className="verified">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="11" fill="#202124" />
        <path d="m7 12.5 3.4 3.4L17 9" fill="none" stroke="#b9ff87" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {url ? (
        <a className="link" href={url} target="_blank" rel="noreferrer">
          Verified by {source}
        </a>
      ) : (
        <span>Verified by {source}</span>
      )}
    </span>
  );
}
