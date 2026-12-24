/** Line icons in one weight. They only go along with words, so they are hidden from those who hear the page. */
const DRAWN = {
  arrow: "M4.5 12h15M13 5.5l6.5 6.5-6.5 6.5",
  down: "M12 4.5v15M5.5 13l6.5 6.5 6.5-6.5",
  close: "M6.5 6.5l11 11M17.5 6.5l-11 11",
  minus: "M6 12h12",
  plus: "M6 12h12M12 6v12",
  phone: "M8.5 3h7A1.5 1.5 0 0 1 17 4.5v15a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 7 19.5v-15A1.5 1.5 0 0 1 8.5 3ZM10.75 18h2.5",
  wallet: "M16.5 8V5.5H6A2 2 0 0 0 6 9.5M4 7.5V17a2.5 2.5 0 0 0 2.5 2.5H20v-10H6M16 14.5h.01",
  ticket: "M4 7.5h16v3a1.75 1.75 0 0 0 0 3v3H4v-3a1.75 1.75 0 0 0 0-3zM14 7.5v1.6M14 11.2v1.6M14 14.9v1.6"
} as const;

export function Icon({ name }: { name: keyof typeof DRAWN }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d={DRAWN[name]} />
    </svg>
  );
}
