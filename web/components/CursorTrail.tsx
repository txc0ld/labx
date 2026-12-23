"use client";

import { useEffect, useRef, useState } from "react";

const COLUMNS = 20;

/** Mint squares that light up behind a mouse. Not on touch screens, and not for those who prefer less motion. */
export function CursorTrail() {
  const layer = useRef<HTMLDivElement>(null);
  const [rows, setRows] = useState(0);

  useEffect(() => {
    const wanted = window.matchMedia("(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)");
    const measure = () => setRows(wanted.matches ? Math.ceil(window.innerHeight / (window.innerWidth / COLUMNS)) : 0);
    const light = ({ clientX, clientY }: MouseEvent) => {
      const size = window.innerWidth / COLUMNS;
      const cell = layer.current?.children[Math.floor(clientX / size)]?.children[Math.floor(clientY / size)];
      cell?.getAnimations().forEach(animation => animation.cancel());
      cell?.animate([{ backgroundColor: "#87ffb1" }, { backgroundColor: "transparent" }], { duration: 600, easing: "ease-out" });
    };
    measure();
    wanted.addEventListener("change", measure);
    window.addEventListener("resize", measure);
    window.addEventListener("mousemove", light);
    return () => {
      wanted.removeEventListener("change", measure);
      window.removeEventListener("resize", measure);
      window.removeEventListener("mousemove", light);
    };
  }, []);

  if (rows === 0) return null;
  return (
    <div ref={layer} className="trail" aria-hidden="true">
      {Array.from({ length: COLUMNS }, (_, column) => (
        <div key={column}>
          {Array.from({ length: rows }, (_, row) => (
            <div key={row} style={{ height: `${100 / COLUMNS}vw` }} />
          ))}
        </div>
      ))}
    </div>
  );
}
