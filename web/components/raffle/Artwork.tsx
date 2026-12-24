"use client";

import { useState, type ReactNode } from "react";
import type { NftView } from "@/lib/raffle/api";

/** An NFT's picture, whole and never cropped. A drawn frame stands in for one that is missing or does not load. */
export function Artwork({ nft, eager = false, children }: { nft: NftView; eager?: boolean; children?: ReactNode }) {
  const [broken, setBroken] = useState(false);
  return (
    <div className="art">
      {nft.image && !broken ? (
        // Pictures come from anywhere or from the chain itself, so Next cannot resize them.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={nft.image}
          alt={nft.name}
          loading={eager ? "eager" : "lazy"}
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setBroken(true)}
        />
      ) : (
        <div className="art-none" role="img" aria-label={`${nft.name}, without a picture`}>
          <svg viewBox="0 0 120 120" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true">
            <rect x="10" y="10" width="100" height="100" rx="26" />
            <rect x="19" y="19" width="82" height="82" rx="18" />
            <path d="M19 84 46 56l20 21 13-13 22 22" strokeLinejoin="round" />
            <circle cx="76" cy="42" r="8" />
          </svg>
        </div>
      )}
      {children}
    </div>
  );
}

export function Verified({ nft }: { nft: NftView }) {
  const { source, url } = nft.verifiedBy;
  return (
    <span className="verified">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="11" fill="#0b0b0c" />
        <path d="m7 12.5 3.4 3.4L17 9" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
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
