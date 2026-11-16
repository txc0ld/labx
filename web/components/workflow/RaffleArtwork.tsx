"use client";

import { useEffect, useRef, useState } from "react";
import type { ArtworkMetadata } from "@/lib/chain/metadata";
import type { RaffleService } from "@/lib/chain/ports";
import type { RaffleSnapshot } from "@/lib/chain/types";

// nft names the raffle and token the artwork was read for.
type ArtworkState =
  | { kind: "loading" }
  | { kind: "ready"; metadata: ArtworkMetadata; broken: boolean; nft: string }
  | { kind: "unavailable" };
/** A collection can change a token's URI, so the artwork is read again for a raffle read this much chain time after the last one. */
const ARTWORK_REREAD_SECONDS = 600n;

export function RaffleArtwork({
  service,
  snapshot,
  compact = false,
  showDescription = false
}: {
  service: RaffleService;
  snapshot: RaffleSnapshot;
  compact?: boolean;
  showDescription?: boolean;
}) {
  const [state, setState] = useState<ArtworkState>({ kind: "loading" });
  const request = useRef(0);
  // The raffle and token of the latest artwork read, once it succeeded, and the chain time of the raffle read it was pinned to.
  const lastRead = useRef<{ nft: string; at: bigint } | null>(null);
  useEffect(() => {
    const version = ++request.current,
      nft = `${snapshot.id}:${snapshot.raffle.nft}:${snapshot.raffle.tokenId}`,
      at = snapshot.block.timestamp;
    // A raffle read at a new block reads the artwork again only after a failed read or once enough chain time has passed.
    if (lastRead.current?.nft === nft && at < lastRead.current.at + ARTWORK_REREAD_SECONDS) return;
    // Until this read succeeds, no read is skipped: it may be for another token than the one shown, and may not finish.
    lastRead.current = null;
    // A re-read of the same raffle and token keeps the artwork shown while it reads again, and when that read fails.
    const shown = (current: ArtworkState) => current.kind === "ready" && current.nft === nft;
    setState(current => (shown(current) ? current : { kind: "loading" }));
    void service
      .readArtwork({ id: snapshot.id, block: snapshot.block })
      .then(metadata => {
        if (version !== request.current) return;
        // readArtwork reports a failed tokenURI or metadata read as no image, so only an image ends the re-reads; a token
        // without one is read again at each new raffle read.
        if (metadata.image !== null) lastRead.current = { nft, at };
        setState({ kind: "ready", metadata, broken: false, nft });
      })
      .catch(() => {
        if (version === request.current) setState(current => (shown(current) ? current : { kind: "unavailable" }));
      });
    return () => {
      request.current += 1;
    };
  }, [service, snapshot.block, snapshot.id, snapshot.raffle.nft, snapshot.raffle.tokenId]);

  const image = state.kind === "ready" && !state.broken ? state.metadata.image : null;
  // The artwork's title is the raffle's, which a draft edit can change between artwork reads.
  const imageAlt = snapshot.raffle.title;
  return (
    <div className={compact ? "chain-capsule-art" : "chain-art-placeholder"} data-artwork={image ? "ready" : state.kind}>
      {image ? (
        <img
          src={image}
          alt={imageAlt}
          loading={compact ? "lazy" : "eager"}
          decoding="async"
          crossOrigin="anonymous"
          referrerPolicy="no-referrer"
          onError={() => setState(current => (current.kind === "ready" ? { ...current, broken: true } : current))}
        />
      ) : (
        <>
          <span aria-hidden="true">{snapshot.raffle.title.slice(0, 2).toUpperCase()}</span>
          <p>{state.kind === "loading" ? "Loading NFT artwork" : "NFT artwork unavailable"}</p>
          <small>Token #{snapshot.raffle.tokenId.toString()}</small>
        </>
      )}
      {showDescription && state.kind === "ready" && state.metadata.description ? (
        <p className="artwork-description">{state.metadata.description}</p>
      ) : null}
    </div>
  );
}
