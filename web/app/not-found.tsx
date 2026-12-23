import type { Metadata } from "next";
import Link from "next/link";
import { Title } from "@/components/Title";

export const metadata: Metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <div className="narrow stack" style={{ gap: "1.5rem" }}>
      <Title>Not found</Title>
      <p className="lede">There&apos;s nothing at this address.</p>
      <div>
        <Link className="btn" href="/">
          See all raffles
        </Link>
      </div>
    </div>
  );
}
