"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { callApi, type NftView } from "@/lib/raffle/api";
import type { Deployment } from "@/lib/raffle/contract";
import { listingTransaction, MAX_DURATION, type ListingTerms } from "@/lib/raffle/listing";
import { termsProblem } from "@/lib/raffle/rules";
import { TIERS } from "@/lib/raffle/raffle";
import { entrantsFor, leastYouReceive, mostYouReceive, suggestPackage, suggestTerms } from "@/lib/raffle/suggest";
import { parseUsdc, usdc } from "@/lib/site/format";
import { until, useChainTime, useLive, wentThrough, whatHappened } from "@/lib/site/live";
import { useWallet } from "@/lib/wallet/useWallet";
import { chooseWallet, sendTransaction } from "@/lib/wallet/wallet";
import { NftPicker } from "./NftPicker";

/** The fields as the seller typed them. */
type Offer = { price: string; entries: string; supply: string };
type Draft = { minimum: string; packages: Offer[] };

const typed = ({ price, entries, supply }: ListingTerms["packages"][number]): Offer => ({
  price: usdc(price).replace(/,/g, ""),
  entries: String(entries),
  supply: String(supply)
});
const draftOf = (terms: { minEntrants: number; packages: ListingTerms["packages"] }): Draft => ({
  minimum: String(terms.minEntrants),
  packages: terms.packages.map(typed)
});
const whole = (text: string) => (/^\d{1,10}$/.test(text.trim()) ? Number(text) : null);

/** A week from now on the hour, as a date field wants it. By the chain's clock, because that is the one that counts. */
function inAWeek(now: number): string {
  const date = new Date((now + 7 * 86_400) * 1000);
  date.setMinutes(0, 0, 0);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/** Listing a raffle on one page. The least the seller would accept stays in this component and goes nowhere else. */
export function SellForm({ deployment }: { deployment: Deployment }) {
  const router = useRouter();
  const { status, address } = useWallet();
  const { snapshot } = useLive("GET /api/raffles", "/api/raffles", { seconds: 60 });
  const now = useChainTime(snapshot?.now ?? 0);
  const feeBps = snapshot?.data.feeBps ?? 500;
  const paused = snapshot?.data.paused ?? false;
  const [nft, setNft] = useState<NftView | null>(null);
  const [least, setLeast] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  /** Once the seller changes a number, their numbers stay until they ask for a suggestion. */
  const [own, setOwn] = useState(false);
  const [dated, setDated] = useState(true);
  const [date, setDate] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const time = snapshot?.now;
  useEffect(() => {
    if (time) setDate(chosen => chosen || inAWeek(time));
  }, [time]);
  // Another wallet does not own the same NFT.
  useEffect(() => setNft(null), [address]);

  const reserve = parseUsdc(least);
  const wanted = reserve !== null && reserve > 0n ? reserve : null;

  function setReserve(text: string) {
    setLeast(text);
    const amount = parseUsdc(text);
    if (amount && !own) setDraft(draftOf(suggestTerms(amount, feeBps)));
  }
  function change(next: Draft) {
    setOwn(true);
    setProblem(null);
    setDraft(next);
  }
  const changeOffer = (index: number, field: keyof Offer, value: string) =>
    draft && change({ ...draft, packages: draft.packages.map((offer, i) => (i === index ? { ...offer, [field]: value } : offer)) });

  const packages = draft?.packages.map(({ price, entries, supply }) => ({
    price: parseUsdc(price) ?? 0n,
    entries: whole(entries) ?? 0,
    supply: whole(supply) ?? 0
  }));
  const endsAt = dated ? Math.floor(new Date(date).getTime() / 1000) : null;
  const terms: ListingTerms | null = packages
    ? { endsAt: endsAt === null || Number.isNaN(endsAt) ? endsAt && 0 : endsAt, minEntrants: whole(draft!.minimum) ?? 0, feeBps, packages }
    : null;
  const wrong = terms && now > 0 ? termsProblem(terms, now, feeBps) : null;
  const atLeast = terms && !wrong ? leastYouReceive(terms) : null;
  const below = atLeast !== null && wanted !== null && atLeast < wanted;

  /** Raises the minimum until it covers the seller's price, and Entry with it when there are too few. */
  function repair() {
    if (!draft || !packages || !wanted) return;
    const minimum = entrantsFor(wanted, packages[0].price, feeBps);
    const [entry, ...others] = draft.packages;
    change({ minimum: String(minimum), packages: [{ ...entry, supply: String(Math.max(packages[0].supply, minimum)) }, ...others] });
  }

  async function list() {
    if (!address || !nft || !terms || wrong) return;
    setProblem(null);
    const what = { seller: address, nft: nft.contract, tokenId: nft.tokenId, terms };
    try {
      setBusy("Checking your NFT");
      const { data } = await callApi("POST /api/raffles/permit", "/api/raffles/permit", what);
      setBusy("Confirm in your wallet");
      const hash = await sendTransaction(address, listingTransaction({ raffle: deployment.raffle, ...what, permit: data.permit }));
      setBusy("Listing your raffle");
      const listed = await until(async () => {
        const all = await callApi("GET /api/raffles", "/api/raffles").catch(() => null);
        const live = all?.data.raffles.find(
          ({ raffle }) => raffle.nftHeld && raffle.seller === address && raffle.nft === nft.contract && raffle.tokenId === nft.tokenId
        );
        if (live) return live;
        await wentThrough(hash);
        return null;
      }, 240);
      if (listed) return router.push(`/raffle/${listed.raffle.id}?new=1`);
      setProblem("This is taking longer than usual. Look under My raffles in a few minutes to see whether it was listed.");
    } catch (error) {
      setProblem(whatHappened(error, "Your NFT didn't move.", "Look under My raffles in a minute to see whether it was listed."));
    }
    setBusy(null);
  }

  return (
    <form
      className="sell"
      onSubmit={event => {
        event.preventDefault();
        void list();
      }}
    >
      <fieldset className="stack" disabled={busy !== null}>
        <section className="panel part" aria-labelledby="part-nft">
          <h2 id="part-nft">
            <span className="part-number">1</span> Your NFT
          </h2>
          {status === "connected" && address ? (
            <NftPicker seller={address} chosen={nft} onChoose={setNft} />
          ) : (
            <div>
              <button type="button" className="btn" aria-busy={status === "starting"} onClick={() => chooseWallet()}>
                Connect wallet
              </button>
            </div>
          )}
        </section>

        <section className="panel part" aria-labelledby="part-price">
          <h2 id="part-price">
            <span className="part-number" style={{ background: "var(--purple)" }}>
              2
            </span>{" "}
            Your price
          </h2>
          <div className="field">
            <label htmlFor="least">What&apos;s the least you&apos;d accept?</label>
            <div className="money">
              <input
                id="least"
                inputMode="decimal"
                autoComplete="off"
                placeholder="1000"
                value={least}
                aria-invalid={least !== "" && wanted === null}
                aria-describedby="least-help"
                onChange={event => setReserve(event.target.value)}
              />
            </div>
            <p id="least-help" className="small soft">
              Only you see this. It stays in this browser. We use it to suggest packages and how many people you need.
            </p>
          </div>
          {!draft && (
            <div>
              <button
                type="button"
                className="link"
                onClick={() => change({ minimum: "", packages: [0, 1, 2].map(() => ({ price: "", entries: "", supply: "" })) })}
              >
                Skip this and set my own numbers
              </button>
            </div>
          )}
        </section>

        {draft && (
          <>
            <section className="panel part" aria-labelledby="part-packages">
              <div className="row apart">
                <h2 id="part-packages">
                  <span className="part-number" style={{ background: "var(--pink)" }}>
                    3
                  </span>{" "}
                  Packages
                </h2>
                {own && wanted && (
                  <button
                    type="button"
                    className="btn compact quiet"
                    onClick={() => {
                      setOwn(false);
                      setProblem(null);
                      setDraft(draftOf(suggestTerms(wanted, feeBps)));
                    }}
                  >
                    Use our suggestion
                  </button>
                )}
              </div>
              {draft.packages.map((offer, index) => {
                const tier = TIERS[index];
                const field = (name: keyof Offer, label: string, mode: "decimal" | "numeric") => (
                  <div className="field">
                    <label htmlFor={`${tier}-${name}`}>{label}</label>
                    <input
                      id={`${tier}-${name}`}
                      inputMode={mode}
                      autoComplete="off"
                      value={offer[name]}
                      aria-invalid={offer[name] !== "" && !(name === "price" ? parseUsdc(offer.price) : whole(offer[name]))}
                      onChange={event => changeOffer(index, name, event.target.value)}
                    />
                  </div>
                );
                return (
                  <div key={tier} className="offer" data-tier={tier} role="group" aria-label={`${tier} package`}>
                    <strong>{tier}</strong>
                    {field("price", "Price in USDC", "decimal")}
                    {field("entries", "Entries", "numeric")}
                    {field("supply", "How many", "numeric")}
                    {draft.packages.length > 1 && index === draft.packages.length - 1 ? (
                      <button
                        type="button"
                        className="remove"
                        aria-label={`Remove ${tier}`}
                        onClick={() => change({ ...draft, packages: draft.packages.slice(0, -1) })}
                      >
                        ×
                      </button>
                    ) : null}
                  </div>
                );
              })}
              {draft.packages.length < TIERS.length && (
                <div>
                  <button
                    type="button"
                    className="btn compact quiet"
                    onClick={() => {
                      const next = suggestPackage(draft.packages.length, packages![0].price || 1_000_000n, whole(draft.minimum) || 10);
                      change({ ...draft, packages: [...draft.packages, typed(next)] });
                    }}
                  >
                    Add {TIERS[draft.packages.length]}
                  </button>
                </div>
              )}
            </section>

            <section className="panel part" aria-labelledby="part-rules">
              <h2 id="part-rules">
                <span className="part-number" style={{ background: "var(--mint)" }}>
                  4
                </span>{" "}
                Rules
              </h2>
              <div className="field">
                <label htmlFor="minimum">Minimum entrants</label>
                <input
                  id="minimum"
                  inputMode="numeric"
                  autoComplete="off"
                  value={draft.minimum}
                  aria-invalid={draft.minimum !== "" && !whole(draft.minimum)}
                  aria-describedby="minimum-help"
                  onChange={event => change({ ...draft, minimum: event.target.value })}
                />
                <p id="minimum-help" className="small soft">
                  If fewer people enter, everyone is refunded and you get your NFT back, unless you choose to go ahead.
                </p>
              </div>
              <div className="field">
                <span className="label" id="end-label">
                  End
                </span>
                <div className="row">
                  <div className="choice" role="radiogroup" aria-labelledby="end-label">
                    <label>
                      <input className="sr" type="radio" name="end" checked={dated} onChange={() => setDated(true)} />
                      On a date
                    </label>
                    <label>
                      <input className="sr" type="radio" name="end" checked={!dated} onChange={() => setDated(false)} />
                      No end date
                    </label>
                  </div>
                  {dated && (
                    <input
                      type="datetime-local"
                      aria-label="End date and time"
                      style={{ width: "auto", flex: "1 1 14rem" }}
                      value={date}
                      onChange={event => setDate(event.target.value)}
                    />
                  )}
                </div>
                <p className="small soft">
                  {dated
                    ? "In your own time zone. It ends sooner if everything sells."
                    : `It ends when everything sells or when you end it, after ${MAX_DURATION / 86_400} days at the latest.`}
                </p>
              </div>
            </section>
          </>
        )}
      </fieldset>

      <aside className="panel sell-side" aria-label="What you receive">
        <h2>You receive</h2>
        {atLeast !== null && terms ? (
          <dl className="facts">
            <div>
              <dt>At least, once the minimum is met</dt>
              <dd>{usdc(atLeast)} USDC</dd>
            </div>
            <div>
              <dt>If everything sells</dt>
              <dd>{usdc(mostYouReceive(terms))} USDC</dd>
            </div>
          </dl>
        ) : (
          <p className="soft">Type the least you&apos;d accept, and this shows what your raffle can bring in.</p>
        )}
        <p className="small soft">
          After LABx&apos;s {feeBps / 100}% of sales. If the raffle is called off, you get your NFT back instead.
        </p>
        <div aria-live="polite" className="stack">
          {below && wanted && packages && (
            <div className="notice bad">
              <p>That&apos;s less than the {usdc(wanted)} USDC you want.</p>
              <button type="button" className="btn compact" disabled={busy !== null} onClick={repair}>
                Ask for {entrantsFor(wanted, packages[0].price, feeBps).toLocaleString("en-US")} entrants
              </button>
            </div>
          )}
          {paused && <p className="notice">LABx has paused new raffles for now.</p>}
          {wrong && <p className="problem">{wrong}</p>}
          {problem && <p className="notice">{problem}</p>}
        </div>
        <button
          type="submit"
          className="btn wide"
          aria-busy={busy !== null}
          disabled={busy !== null || paused || !nft || !terms || wrong !== null}
        >
          {busy ?? (paused ? "Listing is paused" : nft ? "List raffle" : "Choose your NFT first")}
        </button>
        <p className="small soft">
          One confirmation. Your wallet shows your NFT being sent to the LABx raffle, where it stays until the raffle ends. Your terms
          can&apos;t change after that.
        </p>
      </aside>
    </form>
  );
}
