/** In place of something that has not been read yet. It goes on by itself. */
export function NotYet({ what, at }: { what: string; at: "loading" | "failing" }) {
  return (
    <div className="panel" role="status">
      {at === "failing" ? (
        <p>
          {what[0].toUpperCase()}
          {what.slice(1)} can&apos;t be loaded right now. Trying again.
        </p>
      ) : (
        <p className="waiting">Loading {what}</p>
      )}
    </div>
  );
}
