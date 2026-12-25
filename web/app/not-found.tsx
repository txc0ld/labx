import type { Metadata } from "next";
import { GoLink } from "@/components/Go";
import { Machine } from "@/components/Machine";
import { Title } from "@/components/Title";

export const metadata: Metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <div className="pages">
      <section className="hero device">
        <div className="hero-words">
          <Title>Not found</Title>
          <p className="lede">There&apos;s nothing at this address.</p>
          <GoLink href="/">Go to the start page</GoLink>
        </div>
        <Machine state="tumbling" />
      </section>
    </div>
  );
}
