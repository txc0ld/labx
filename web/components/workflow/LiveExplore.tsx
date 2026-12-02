"use client";

import Link from "next/link";
import { useEffect } from "react";
import { useBench } from "@/lib/bench";
import { RaffleCatalogView, type CatalogState } from "./RaffleCatalog";
import { ResolvedTitle } from "@/components/ResolvedTitle";

export function LiveExplore() {
  const bench = useBench();
  useEffect(() => {
    if (bench.catalog.kind === "idle") void bench.refreshCatalog();
  }, [bench.catalog.kind, bench.refreshCatalog]);
  const catalog: CatalogState =
    bench.catalog.kind === "ready"
      ? { kind: "ready", items: bench.catalog.items, nextCursor: bench.catalog.nextCursor, loadingMore: false }
      : bench.catalog.kind === "idle" || bench.catalog.kind === "loading"
        ? { kind: "loading" }
        : { kind: bench.catalog.kind, message: bench.catalog.reason };
  return (
    <>
      <section className="collection-intro" aria-labelledby="hero-title" data-reveal>
        <div className="collection-title-block">
          <ResolvedTitle />
        </div>
        <div className="collection-intro-actions">
          <Link href="/guide" className="guide-link">
            How it works
          </Link>
        </div>
      </section>
      {bench.banner ? (
        <p className={`notice ${bench.banner.tone}`} role="status">
          {bench.banner.text}
        </p>
      ) : null}
      <section className="capsule-collection" id="bench">
        <RaffleCatalogView
          state={catalog}
          service={bench.browser.kind === "configured" ? bench.browser.service : undefined}
          onRetry={() => void bench.refreshCatalog()}
          onLoadMore={() => void bench.loadMoreCatalog()}
        />
      </section>
    </>
  );
}
