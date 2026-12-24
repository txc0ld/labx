import Link from "next/link";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Icon } from "./Icon";

/** A page's one main button. Its raised part slides along when someone is about to press it. */
export function Go({ children, ...button }: ButtonHTMLAttributes<HTMLButtonElement> & { children: ReactNode }) {
  return (
    <button type="button" className="go" {...button}>
      <span>{children}</span>
      <Icon name="arrow" />
    </button>
  );
}

export function GoLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link className="go" href={href}>
      <span>{children}</span>
      <Icon name={href.startsWith("#") ? "down" : "arrow"} />
    </Link>
  );
}
