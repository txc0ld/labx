"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { callApi, type NftView } from "@/lib/raffle/api";
import type { Deployment } from "@/lib/raffle/contract";
import { listingTransaction, MAX_DURATION, type ListingTerms } from "@/lib/raffle/listing";
import { termsProblem } from "@/lib/raffle/rules";
import { canSellOut, TIERS, UNLIMITED } from "@/lib/raffle/raffle";
import { entrantsFor, leastYouReceive, mostYouReceive, suggestPackage, suggestTerms } from "@/lib/raffle/suggest";
import { parseUsdc, usdc } from "@/lib/site/format";
import { untilSeen, useChainTime, useLive, whatHappened } from "@/lib/site/live";
import { useTask } from "@/lib/site/task";
import { Trouble } from "@/lib/trouble";
import { useWallet } from "@/lib/wallet/useWallet";
import { sendTransaction } from "@/lib/wallet/wallet";
import { Go } from "../Go";
import { Icon } from "../Icon";
import { Connect } from "../WalletButton";
import { NftPicker } from "./NftPicker";

/** The fields as they were typed. Once the seller has changed one, their numbers stay until they ask for a suggestion. */
type Offer = { price: string; entries: string; supply: string };
type Draft = { by: "labx" | "seller"; minimum: string; packages: Offer[] };

const typed = ({ price, entries, supply }: ListingTerms["packages"][number]): Offer => ({
  price: usdc(price).replace(/,/g, ""),
  entries: String(entries),
  supply: String(supply)
});
function suggested(least: bigint, feeBps: number): Draft {
  const { minEntrants, packages } = suggestTerms(least, feeBps);
  return { by: "labx", minimum: String(minEntrants), packages: packages.map(typed) };
}
const whole = (text: string) => (/^\d{1,10}$/.test(text.trim()) ? Number(text) : null);

/** What was typed, in numbers. Where there is none it is zero, and the rules say in words what is missing. Only "How many" can stay empty. */
const termsOf = ({ minimum, packages }: Draft, unlimited: boolean, endsAt: number | null, feeBps: number): ListingTerms => ({
  endsAt,
  minEntrants: whole(minimum) ?? 0,
  feeBps,
  packages: packages.map(({ price, entries, supply }) => ({
    price: parseUsdc(price) ?? 0n,
    entries: whole(entries) ?? 0,
    supply: unlimited || supply === "" ? UNLIMITED : (whole(supply) ?? 0)
  }))
});

/** A week from now on the hour, as a date field wants it. By the chain's clock, because that is the one that counts. */
function inAWeek(now: number): string {
  const date = new Date((now + 7 * 86_400) * 1000);
  date.setMinutes(0, 0, 0);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/** Listing a raffle on one page. The least the seller would accept stays in this component and goes nowhere else. */
export function SellForm({ deployment }: { deployment: Deployment }) {
  const router = useRouter();
  const { address } = useWallet();
  const { snapshot } = useLive("GET /api/raffles", "/api/raffles", { seconds: 60 });
  const now = useChainTime(snapshot?.now ?? 0);
  const feeBps = snapshot?.data.feeBps ?? 500;
  const paused = snapshot?.data.paused ?? false;
  /** What each account has chosen. Another one does not own the same NFT, and an answer can come after the wallet has turned to it. */
  const [choices, setChoices] = useState<Record<string, NftView>>({});
  const nft = (address && choices[address]) || null;
  const [least, setLeast] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  /** Every package without a limit, or a number for those that have one. */
  const [unlimited, setUnlimited] = useState(true);
  const [dated, setDated] = useState(true);
  /** Suggested once, as soon as the chain's time is known. After that only the seller changes it. */
  const [date, setDate] = useState<string | null>(null);
  const time = snapshot?.now;
  useEffect(() => {
    if (time) setDate(seen => seen ?? inAWeek(time));
  }, [time]);
  const { task, run, clear, busy: doing } = useTask<"list">();
  const busy = doing("list");

  const wanted = parseUsdc(least) || null;
  const terms = draft && termsOf(draft, unlimited, dated ? Math.floor(Date.parse(date ?? "") / 1000) || 0 : null, feeBps);
  const wrong = terms && now > 0 ? termsProblem(terms, now, feeBps) : null;
  const atLeast = terms && !wrong ? leastYouReceive(terms) : null;
  const endless = terms !== null && !canSellOut(terms);
  const below = atLeast !== null && wanted !== null && atLeast < wanted;

  function setReserve(text: string) {
    setLeast(text);
    const amount = parseUsdc(text);
    if (amount && draft?.by !== "seller") setDraft(suggested(amount, feeBps));
  }
  function change(next: Omit<Draft, "by">) {
    clear();
    setDraft({ ...next, by: "seller" });
  }
  /** Without spaces around it, so that a field that looks empty is empty. */
  const changeOffer = (index: number, field: keyof Offer, value: string) =>
    draft && change({ ...draft, packages: draft.packages.map((offer, i) => (i === index ? { ...offer, [field]: value.trim() } : offer)) });

  /** Raises the minimum until it covers the seller's price, and Entry with it when there are too few. */
  function repair() {
    if (!draft || !terms || !wanted) return;
    const minimum = entrantsFor(wanted, terms.packages[0].price, feeBps);
    const [entry, ...others] = draft.packages;
    const supply = entry.supply && String(Math.max(whole(entry.supply) ?? 0, minimum));
    change({ minimum: String(minimum), packages: [{ ...entry, supply }, ...others] });
  }

  /** What the main button does, or what it still waits for. */
  function next(): string {
    if (paused) return "Listing is paused";
    if (!address) return "Connect your wallet first";
    if (!nft) return "Choose your NFT first";
    return terms ? "List raffle" : "Set your price first";
  }
  async function list() {
    if (!address || !nft || !terms || wrong) return;
    const what = { seller: address, nft: nft.contract, tokenId: nft.tokenId, terms };
    await run({
      what: "list",
      says: "Checking your NFT",
      async work(say) {
        const { data } = await callApi("POST /api/raffles/permit", "/api/raffles/permit", what);
        say("Confirm in your wallet");
        const hash = await sendTransaction(address, listingTransaction({ raffle: deployment.raffle, ...what, permit: data.permit }));
        say("Listing your raffle");
        const live = async () => {
          const all = await callApi("GET /api/raffles", "/api/raffles").catch(() => null);
          return all?.data.raffles.find(
            ({ raffle }) => raffle.nftHeld && raffle.seller === address && raffle.nft === nft.contract && raffle.tokenId === nft.tokenId
          );
        };
        const listed = await untilSeen(hash, live, 240);
        if (!listed)
          throw new Trouble("This is taking longer than usual. Look under My raffles in a few minutes to see whether it was listed.");
        router.push(`/raffle/${listed.raffle.id}?new=1`);
        // It stays busy until that page takes its place, so that nobody lists the same NFT again.
        await new Promise(() => {});
      },
      explain: error => whatHappened(error, "Your NFT didn't move.", "Look under My raffles in a minute to see whether it was listed.")
    });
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
        <section className="panel" aria-labelledby="part-nft">
          <h2 id="part-nft">
            <span className="knob">1</span> Your NFT
          </h2>
          {address ? (
            <NftPicker key={address} seller={address} chosen={nft} onChoose={mine => setChoices(all => ({ ...all, [address]: mine }))} />
          ) : (
            <div>
              <Connect />
            </div>
          )}
        </section>

        <section className="panel" aria-labelledby="part-price">
          <h2 id="part-price">
            <span className="knob">2</span>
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
            <section className="panel" aria-labelledby="part-packages">
              <div className="row apart">
                <h2 id="part-packages">
                  <span className="knob">3</span>
                  Packages
                </h2>
                {draft.by === "seller" && wanted && (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      clear();
                      setDraft(suggested(wanted, feeBps));
                    }}
                  >
                    Use our suggestion
                  </button>
                )}
              </div>
              <label className="check">
                <input
                  type="checkbox"
                  checked={unlimited}
                  onChange={event => {
                    clear();
                    setUnlimited(event.target.checked);
                  }}
                />
                <span>
                  Unlimited{" "}
                  <span className="small soft">
                    {unlimited
                      ? "Sells as many as people buy until the raffle ends."
                      : "Set how many of each there are. Empty means no limit."}
                  </span>
                </span>
              </label>
              <div className="offers" data-unlimited={unlimited}>
                {draft.packages.map((offer, index) => {
                  const tier = TIERS[index];
                  const field = (name: keyof Offer, label: string, mode: "decimal" | "numeric") => (
                    <div className="field">
                      <label htmlFor={`${tier}-${name}`}>{label}</label>
                      <input
                        id={`${tier}-${name}`}
                        inputMode={mode}
                        autoComplete="off"
                        placeholder={name === "supply" ? "∞" : undefined}
                        value={offer[name]}
                        aria-invalid={offer[name] !== "" && !(name === "price" ? parseUsdc(offer.price) : whole(offer[name]))}
                        onChange={event => changeOffer(index, name, event.target.value)}
                      />
                    </div>
                  );
                  return (
                    <div key={tier} className="offer" role="group" aria-label={`${tier} package`}>
                      <span className="offer-name">
                        <i className="orb" data-tier={tier} />
                        {tier}
                      </span>
                      {field("price", "Price in USDC", "decimal")}
                      {field("entries", "Entries", "numeric")}
                      {!unlimited && field("supply", "How many", "numeric")}
                      {draft.packages.length > 1 && index === draft.packages.length - 1 ? (
                        <button
                          type="button"
                          className="btn round remove"
                          aria-label={`Remove ${tier}`}
                          onClick={() => change({ ...draft, packages: draft.packages.slice(0, -1) })}
                        >
                          <Icon name="close" />
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
              {draft.packages.length < TIERS.length && (
                <div>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      const entryPrice = parseUsdc(draft.packages[0].price) || 1_000_000n;
                      const added = suggestPackage(draft.packages.length, entryPrice, whole(draft.minimum) || 10);
                      change({ ...draft, packages: [...draft.packages, typed(added)] });
                    }}
                  >
                    Add {TIERS[draft.packages.length]}
                  </button>
                </div>
              )}
            </section>

            <section className="panel" aria-labelledby="part-rules">
              <h2 id="part-rules">
                <span className="knob">4</span>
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
                <span id="end-label">End</span>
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
                      value={date ?? ""}
                      onChange={event => setDate(event.target.value)}
                    />
                  )}
                </div>
                <p className="small soft">
                  {dated
                    ? `In your own time zone.${endless ? "" : " It ends sooner if everything sells."}`
                    : `It ends when ${endless ? "" : "everything sells or when "}you end it, after ${MAX_DURATION / 86_400} days at the latest.`}
                </p>
              </div>
            </section>
          </>
        )}
      </fieldset>

      <aside className="panel sell-side" aria-label="What you receive">
        <h2>You receive</h2>
        {!terms && <p className="soft">Type the least you&apos;d accept, and this shows what your raffle can bring in.</p>}
        {terms && atLeast !== null && (
          <dl className="facts">
            <div>
              <dt>At least, once the minimum is met</dt>
              <dd>{usdc(atLeast)} USDC</dd>
            </div>
            <div>
              <dt>{endless ? "At most" : "If everything sells"}</dt>
              <dd>{endless ? "No limit" : `${usdc(mostYouReceive(terms))} USDC`}</dd>
            </div>
          </dl>
        )}
        <p className="small soft">
          After LABx&apos;s {feeBps / 100}% of sales. If the raffle is called off, you get your NFT back instead.
        </p>
        <p className="sr" aria-live="polite">
          {busy}
        </p>
        <div aria-live="polite" className="stack">
          {below && (
            <div className="notice bad">
              <p>That&apos;s less than the {usdc(wanted)} USDC you want.</p>
              <button type="button" className="btn" disabled={busy !== null} onClick={repair}>
                Ask for {entrantsFor(wanted, terms!.packages[0].price, feeBps).toLocaleString("en-US")} entrants
              </button>
            </div>
          )}
          {paused && <p className="notice">LABx has paused new raffles for now.</p>}
          {wrong && <p className="problem">{wrong}</p>}
          {task.at === "problem" && <p className="notice">{task.says}</p>}
        </div>
        <Go type="submit" aria-busy={busy !== null} disabled={busy === null && (paused || !nft || !terms || wrong !== null)}>
          {busy ?? next()}
        </Go>
        <p className="small soft">
          One confirmation. Your wallet shows your NFT being sent to the LABx raffle, where it stays until the raffle ends. Your terms
          can&apos;t change after that.
        </p>
      </aside>
    </form>
  );
}
