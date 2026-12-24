/** In place of something that has not been read yet. It goes on by itself. */
export function NotYet({ what, at }: { what: string; at: "loading" | "failing" }) {
  return (
    <p role="status" className={at === "loading" ? "waiting" : undefined}>
      {at === "loading" ? `Loading ${what}` : `${what[0].toUpperCase()}${what.slice(1)} can't be loaded right now. Trying again.`}
    </p>
  );
}
