/**
 * App audit AA-17: the artwork URL filter must reject loopback, .local, .internal and .test names written with a
 * trailing dot. The WHATWG parser keeps the dot in url.hostname ("localhost."), so the suffix test in safeArtworkUrl
 * (lib/chain/metadata.ts) has to reject these the same way it rejects https://localhost/a and
 * https://metadata.internal/art.png (test/metadata.test.ts, test/independent-service-boundaries.test.ts).
 * Every assertion below states the expected behavior; the tests fail while the defect exists.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserArtworkMetadata, inlineArtworkMetadata, safeArtworkUrl } from "../../lib/chain/metadata";
import { fetchWalletNfts } from "../../lib/wallet-nfts";
import { createWalletNftHandler } from "../../lib/wallet-nfts-server";

const OWNER = "0x1111111111111111111111111111111111111111";
const CONTRACT = "0x2222222222222222222222222222222222222222";

function jsonResponse(body: string) {
  return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("AA-17 trailing-dot artwork hosts", () => {
  it("control: the same names without a trailing dot are rejected and a public URL passes", () => {
    for (const target of [
      "https://localhost/x.png",
      "https://metadata.internal/art.png",
      "https://printer.local/a.png",
      "https://a.test/a"
    ]) {
      expect(safeArtworkUrl(target)).toBeNull();
    }
    expect(safeArtworkUrl("https://example.com/art.png")).toBe("https://example.com/art.png");
  });

  it.each(["https://localhost./x.png", "https://metadata.internal./art.png", "https://printer.local./a.png", "https://a.test./a"])(
    "rejects the trailing-dot artwork URL %s",
    target => {
      expect(safeArtworkUrl(target)).toBeNull();
    }
  );

  it("drops a trailing-dot image from inline data: JSON token metadata", () => {
    const metadata = (image: string) => JSON.stringify({ name: "Artwork", image });
    expect(inlineArtworkMetadata(`data:application/json;base64,${btoa(metadata("https://example.com/art.png"))}`)).toEqual({
      title: "Artwork",
      description: "",
      image: "https://example.com/art.png"
    });
    expect({
      base64: inlineArtworkMetadata(`data:application/json;base64,${btoa(metadata("https://localhost./x.png"))}`),
      percentEncoded: inlineArtworkMetadata(`data:application/json,${encodeURIComponent(metadata("https://metadata.internal./art.png"))}`)
    }).toEqual({
      base64: { title: "Artwork", description: "", image: null },
      percentEncoded: { title: "Artwork", description: "", image: null }
    });
  });

  it("gives no artwork for a trailing-dot tokenURI and never fetches trailing-dot metadata in the browser", async () => {
    vi.stubGlobal("window", {});
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse(JSON.stringify({ name: "Remote", image: "https://example.com/art.png" }))
    );
    vi.stubGlobal("fetch", fetchMock);

    // Control: a public metadata URL goes through the stubbed browser fetch.
    await expect(browserArtworkMetadata("https://example.com/meta.json")).resolves.toEqual({
      title: "Remote",
      description: "",
      image: "https://example.com/art.png"
    });
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(["https://example.com/meta.json"]);
    fetchMock.mockClear();

    const observed = {
      imageTokenUri: await browserArtworkMetadata("https://localhost./x.png"),
      metadataTokenUri: await browserArtworkMetadata("https://metadata.internal./meta.json"),
      fetched: fetchMock.mock.calls.map(([url]) => String(url))
    };
    expect(observed).toEqual({ imageTokenUri: null, metadataTokenUri: null, fetched: [] });
  });

  it("drops trailing-dot Alchemy previews through the wallet NFT route and client, keeping each NFT", async () => {
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "11155111");
    const nft = (tokenId: string, name: string, cachedUrl: string) => ({
      contract: { address: CONTRACT, name: "Collection" },
      tokenId,
      tokenType: "ERC721",
      name,
      image: { cachedUrl }
    });
    const alchemyPage = {
      ownedNfts: [
        nft("1", "Public art", "https://cdn.example/token.png"),
        nft("2", "Loopback art", "https://localhost./x.png"),
        nft("3", "Intranet art", "https://metadata.internal./art.png")
      ],
      pageKey: null
    };
    const handle = createWalletNftHandler({
      apiKey: "test_key_never_real",
      fetcher: async () => jsonResponse(JSON.stringify(alchemyPage))
    });
    const serverResponse = await handle(new Request(`https://labx.example/api/wallet-nfts?owner=${OWNER}`));
    expect(serverResponse.status).toBe(200);
    const body = await serverResponse.text();

    vi.stubGlobal("fetch", async () => jsonResponse(body));
    const clientPage = await fetchWalletNfts({ owner: OWNER, signal: new AbortController().signal });
    expect(clientPage.items.map(item => [item.name, item.image])).toEqual([
      ["Public art", "https://cdn.example/token.png"],
      ["Loopback art", null],
      ["Intranet art", null]
    ]);
  });

  it("re-checks a trailing-dot preview in a wallet NFT response on the client", async () => {
    vi.stubEnv("NEXT_PUBLIC_CHAIN_ID", "11155111");
    const item = (tokenId: string, image: string) => ({
      contract: CONTRACT,
      tokenId,
      name: `Token ${tokenId}`,
      collection: "Collection",
      image
    });
    const body = JSON.stringify({
      ok: true,
      chainId: 11155111,
      nextCursor: null,
      items: [item("1", "https://cdn.example/token.png"), item("2", "https://localhost./x.png")]
    });
    vi.stubGlobal("fetch", async () => jsonResponse(body));
    const clientPage = await fetchWalletNfts({ owner: OWNER, signal: new AbortController().signal });
    expect(clientPage.items.map(entry => entry.image)).toEqual(["https://cdn.example/token.png", null]);
  });
});
