"use client";

import { useEffect, useRef } from "react";

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ#%&+";
const MILLISECONDS = 700;

/** A page's heading. Its letters settle into place once, unless the visitor prefers less motion. */
export function Title({ children }: { children: string }) {
  const shown = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const node = shown.current;
    if (!node || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let frame = 0;
    const start = performance.now();
    const draw = (now: number) => {
      const settled = Math.floor(((now - start) / MILLISECONDS) * children.length);
      node.textContent = [...children]
        .map((letter, i) => (i < settled || letter === " " ? letter : LETTERS[Math.floor(Math.random() * LETTERS.length)]))
        .join("");
      if (settled < children.length) frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      node.textContent = children;
    };
  }, [children]);

  return (
    <h1>
      <span className="sr">{children}</span>
      <span ref={shown} aria-hidden="true">
        {children}
      </span>
    </h1>
  );
}
