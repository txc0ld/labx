"use client";

import { memo, useCallback, useEffect, useId, useRef, useState } from "react";
import { ARRIVES, axis, leader, machineMotion, place, still, type Motion } from "@/lib/drawing/motion";
import { Slide } from "./Slide";

/**
 * "resting": it closes by itself, and a visitor can open it again. "numbered": it stays open, because its parts are pointed
 * out. "tumbling": its balls tumble, as they do while a winner is picked.
 */
type State = "resting" | "numbered" | "tumbling";

/**
 * LABx's machine. It puts itself together once when the page opens, tips towards a mouse or a finger, and opens with the slider
 * below it.
 */
export function Machine({ picture, state = "resting" }: { picture?: string | null; state?: State }) {
  const spin = state === "tumbling";
  const numbered = state === "numbered";
  const [motion] = useState(() => machineMotion(spin));
  const [open, setOpen] = useState(1);
  const gliding = useRef(0);

  const slideTo = useCallback(
    (next: number) => {
      setOpen(next);
      motion.openTo(next);
    },
    [motion]
  );
  const stop = useCallback(() => cancelAnimationFrame(gliding.current), []);
  /** Opens or closes by itself. The slider moves along, which shows what it does. */
  const glide = useCallback(
    (to: 0 | 1, ms: number) => {
      stop();
      if (still()) return slideTo(to);
      const from = motion.wanted();
      let begin = 0;
      const move = (now: number) => {
        begin ||= now;
        const t = Math.min(1, (now - begin) / ms);
        slideTo(t < 1 ? to + (from - to) * (1 - t) ** 3 : to);
        if (t < 1) gliding.current = requestAnimationFrame(move);
      };
      gliding.current = requestAnimationFrame(move);
    },
    [motion, slideTo, stop]
  );
  useEffect(() => {
    // With its parts numbered it stays open, because that is what the numbers are for. So it does for those who prefer less
    // motion, unless the balls are to tumble.
    if (numbered || (still() && !spin)) return;
    const wait = setTimeout(() => glide(0, 1500), still() ? 0 : 650);
    return () => {
      clearTimeout(wait);
      stop();
    };
  }, [glide, numbered, spin, stop]);

  return (
    <div className="machine">
      <Drawing motion={motion} picture={picture ?? null} numbered={numbered} />
      {!spin && (
        <Slide
          label="Open the machine"
          value={Math.round(open * 100)}
          most={100}
          says={open > 0.99 ? "Open" : open < 0.01 ? "Closed" : `${Math.round(open * 100)}% open`}
          onGrab={stop}
          onTap={() => glide(open > 0.5 ? 0 : 1, 900)}
          onChange={value => {
            stop();
            slideTo(value / 100);
          }}
          end={<span className="slide-parts" />}
        >
          <span className="label">{open > 0.99 ? "Slide to close" : "Slide to open"}</span>
        </Slide>
      )}
    </div>
  );
}

const Drawing = memo(function Drawing({ motion, picture, numbered }: { motion: Motion; picture: string | null; numbered: boolean }) {
  const page = useRef<SVGSVGElement>(null);
  const id = useId();

  useEffect(() => motion.attach(page.current!), [motion]);

  const [glare, shine, mouth, blur, frame] = ["glare", "shine", "mouth", "blur", "frame"].map(name => `${id}${name}`);
  return (
    <svg
      ref={page}
      className="drawing"
      viewBox="-300 -300 600 600"
      role="img"
      aria-label="LABx's draw machine: a drum of balls, one of them red"
    >
      <defs>
        <radialGradient id={glare} cx="34%" cy="28%" r="80%">
          <stop offset="0" stopColor="#fff" />
          <stop offset="0.55" stopColor="#efeef2" />
          <stop offset="1" stopColor="#c2c1c9" />
        </radialGradient>
        <radialGradient id={shine} cx="34%" cy="28%" r="80%">
          <stop offset="0" stopColor="#ff5d61" />
          <stop offset="0.45" stopColor="#e5222b" />
          <stop offset="1" stopColor="#b1111a" />
        </radialGradient>
        <clipPath id={mouth}>
          <path data-k="opening" d={ARRIVES.opening} />
        </clipPath>
        <clipPath id={frame}>
          <rect x="-1" y="-1" width="2" height="2" rx="0.28" />
        </clipPath>
        <filter id={blur} x="-40%" y="-40%" width="180%" height="180%">
          <feGaussianBlur stdDeviation="17" />
        </filter>
      </defs>
      <path data-k="shadow" className="shadow" d={ARRIVES.shadow} filter={`url(#${blur})`} />
      {ARRIVES.parts.map((part, index) => (
        <g key={part.name} data-part={part.name}>
          {index > 0 && <path data-k={`${part.name}/axis`} className="axis" d={axis(ARRIVES, index)} />}
          <path data-k={`${part.name}/side`} className="side" d={part.side} />
          {part.wall && <path data-k={`${part.name}/wall`} className="wall" d={part.wall} />}
          {part.floor && <path data-k={`${part.name}/floor`} className="floor" d={part.floor} />}
          {part.name === "drum" && (
            <g clipPath={`url(#${mouth})`}>
              {ARRIVES.balls.map(({ x, y, r, red }, ball) => (
                <circle
                  key={ball}
                  data-ball={ball}
                  className="ball"
                  cx={x.toFixed(1)}
                  cy={y.toFixed(1)}
                  r={r.toFixed(1)}
                  fill={`url(#${red ? shine : glare})`}
                  data-red={red}
                />
              ))}
            </g>
          )}
          <path data-k={`${part.name}/face`} className="face" d={part.face} />
          <path data-k={`${part.name}/lines`} className="lines" d={part.lines} />
          <path data-k={`${part.name}/dots`} className="dots" d={part.dots} />
          {part.name === "prize" && (
            <g data-k="picture" transform={ARRIVES.picture}>
              {picture ? (
                <image href={picture} x="-1" y="-1" width="2" height="2" preserveAspectRatio="xMidYMid slice" clipPath={`url(#${frame})`} />
              ) : (
                <path className="lines" d="M-0.7 0.6L-0.15 -0.2L0.2 0.25L0.4 0L0.75 0.6ZM0.35 -0.5a0.16 0.16 0 1 0 0.01 0" />
              )}
            </g>
          )}
        </g>
      ))}
      {numbered &&
        ARRIVES.numbers.map((mark, index) => (
          <g key={index} className="number">
            <path data-k={`number/${index}`} d={leader(mark)} />
            <g data-k={`number/${index}/place`} transform={place(mark)}>
              <circle r="17" />
              <text dy="0.34em">{index + 1}</text>
            </g>
          </g>
        ))}
    </svg>
  );
});
