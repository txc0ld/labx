"use client";

import { memo, useCallback, useEffect, useId, useRef, useState } from "react";
import { atRest, roll } from "@/lib/drawing/balls";
import { drawMachine, INSIDE, type Frame } from "@/lib/drawing/machine";
import { Slide } from "./Slide";

const BALLS = 22;
/** How strongly the balls are pulled, and how far a finger tips the machine. */
const PULL = 1100;
const TIP = 0.24;
const still = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The machine as it arrives with the page: open, drawn once, before any script runs. */
const ARRIVES = drawMachine(1, settled(1));

function settled(open: number) {
  const balls = atRest(BALLS, INSIDE);
  const { pull } = drawMachine(open, []);
  for (let i = 0; i < 90; i++) roll(balls, INSIDE, [pull[0] * PULL, pull[1] * PULL], 0.05);
  return balls;
}

/**
 * "resting": it closes by itself, and a visitor can open it again. "numbered": it stays open, because its parts are pointed
 * out. "tumbling": its balls tumble, as they do while a winner is picked.
 */
type State = "resting" | "numbered" | "tumbling";

/** What moves the machine. The page changes it, and the drawing follows. */
type Hands = { open: number; spin: boolean; wake: () => void };

/**
 * LABx's machine. It puts itself together once when the page opens, tips towards a mouse or a finger, and opens with the slider
 * below it.
 */
export function Machine({ picture, state = "resting" }: { picture?: string | null; state?: State }) {
  const spin = state === "tumbling";
  const numbered = state === "numbered";
  const [open, setOpen] = useState(1);
  const hands = useRef<Hands>({ open: 1, spin, wake: () => {} });
  const gliding = useRef(0);

  const slideTo = useCallback((next: number) => {
    setOpen(next);
    hands.current.open = next;
    hands.current.wake();
  }, []);
  const stop = useCallback(() => cancelAnimationFrame(gliding.current), []);
  /** Opens or closes by itself. The slider moves along, which shows what it does. */
  const glide = useCallback(
    (to: 0 | 1, ms: number) => {
      stop();
      if (still()) return slideTo(to);
      const from = hands.current.open;
      let begin = 0;
      const move = (now: number) => {
        begin ||= now;
        const t = Math.min(1, (now - begin) / ms);
        slideTo(t < 1 ? to + (from - to) * (1 - t) ** 3 : to);
        if (t < 1) gliding.current = requestAnimationFrame(move);
      };
      gliding.current = requestAnimationFrame(move);
    },
    [slideTo, stop]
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
      <Drawing hands={hands} picture={picture ?? null} numbered={numbered} />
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

const Drawing = memo(function Drawing({
  hands,
  picture,
  numbered
}: {
  hands: React.RefObject<Hands>;
  picture: string | null;
  numbered: boolean;
}) {
  const page = useRef<SVGSVGElement>(null);
  const id = useId();

  useEffect(() => {
    const svg = page.current!;
    const paint = painter(svg);
    const balls = settled(1);
    const now = { open: 1, across: 0, up: 0 };
    const wanted = { across: 0, up: 0 };
    let [frame, last, visible] = [0, 0, true];

    function show() {
      const drawn = drawMachine(now.open, balls, [now.across, now.up]);
      paint(drawn);
      svg.style.setProperty("--open", now.open.toFixed(3));
      return drawn;
    }
    function move(time: number) {
      const seconds = last ? Math.min(0.05, (time - last) / 1000) : 1 / 60;
      last = time;
      const { open, spin } = hands.current;
      const quiet = still();
      const follow = quiet ? 1 : 1 - Math.exp(-seconds * 10);
      now.open += (open - now.open) * follow;
      now.across += (wanted.across - now.across) * follow * 0.6;
      now.up += (wanted.up - now.up) * follow * 0.6;
      const drawn = show();
      const turn = time / 240;
      const pull = spin && !quiet ? [2.4 * Math.cos(turn), 2.4 * Math.sin(turn)] : drawn.pull;
      let speed = 0;
      for (let i = 0; i < (quiet ? 60 : 1); i++) speed = roll(balls, INSIDE, [pull[0] * PULL, pull[1] * PULL], quiet ? 0.05 : seconds);
      const moving = Math.abs(open - now.open) + Math.abs(wanted.across - now.across) + Math.abs(wanted.up - now.up) > 0.002;
      if (quiet) show();
      frame = visible && !quiet && (moving || spin || speed > 1) ? requestAnimationFrame(move) : 0;
      if (!frame) last = 0;
    }
    const wake = () => void (frame ||= requestAnimationFrame(move));
    hands.current.wake = wake;

    function tip({ clientX, clientY }: PointerEvent) {
      if (!visible || still()) return;
      const { left, top, width, height } = svg.getBoundingClientRect();
      const side = (value: number) => Math.max(-1, Math.min(1, value));
      wanted.across = TIP * side(((clientX - left) / width - 0.5) * 1.6);
      wanted.up = -TIP * side(((clientY - top) / height - 0.5) * 1.6);
      wake();
    }
    const rest = () => {
      wanted.across = wanted.up = 0;
      wake();
    };
    // A mouse tips it from anywhere on the page, a finger only on the machine itself.
    const mouse = (event: PointerEvent) => event.pointerType === "mouse" && tip(event);
    window.addEventListener("pointermove", mouse);
    svg.addEventListener("pointerdown", tip);
    svg.addEventListener("pointermove", tip);
    for (const end of ["pointerup", "pointercancel"] as const) svg.addEventListener(end, rest);
    document.documentElement.addEventListener("pointerleave", rest);
    const seen = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible) wake();
    });
    seen.observe(svg);
    return () => {
      cancelAnimationFrame(frame);
      seen.disconnect();
      window.removeEventListener("pointermove", mouse);
      document.documentElement.removeEventListener("pointerleave", rest);
      svg.removeEventListener("pointerdown", tip);
      svg.removeEventListener("pointermove", tip);
      for (const end of ["pointerup", "pointercancel"] as const) svg.removeEventListener(end, rest);
    };
  }, [hands]);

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

type Mark = Frame["numbers"][number];
const leader = ({ from, to }: Mark) => `M${from[0].toFixed(1)} ${from[1].toFixed(1)}L${to[0].toFixed(1)} ${to[1].toFixed(1)}`;
const place = ({ to }: Mark) => `translate(${to[0].toFixed(1)} ${to[1].toFixed(1)})`;

/** The line on which everything is put together, between a part and the one below it. */
const axis = ({ parts }: Frame, index: number) => {
  const [below, above] = [parts[index - 1].axis[1], parts[index].axis[0]];
  return `M${below[0].toFixed(1)} ${below[1].toFixed(1)}L${above[0].toFixed(1)} ${above[1].toFixed(1)}`;
};

/** Puts a frame into the drawing that is already on the page. */
function painter(svg: SVGSVGElement) {
  const nodes = new Map([...svg.querySelectorAll("[data-k]")].map(node => [node.getAttribute("data-k")!, node]));
  const circles = [...svg.querySelectorAll<SVGCircleElement>("[data-ball]")];
  const [red, plain] = [true, false].map(which => circles.find(node => node.dataset.red === String(which))!.getAttribute("fill")!);
  const put = (key: string, value: string, name = "d") => nodes.get(key)?.setAttribute(name, value);
  return (frame: Frame) => {
    put("shadow", frame.shadow);
    put("opening", frame.opening);
    put("picture", frame.picture, "transform");
    frame.numbers.forEach((mark, index) => {
      put(`number/${index}`, leader(mark));
      put(`number/${index}/place`, place(mark), "transform");
    });
    frame.parts.forEach((part, index) => {
      if (index > 0) put(`${part.name}/axis`, axis(frame, index));
      for (const key of ["side", "wall", "floor", "face", "lines", "dots"] as const) put(`${part.name}/${key}`, part[key]);
    });
    frame.balls.forEach((ball, index) => {
      const node = circles[index];
      node.setAttribute("cx", ball.x.toFixed(1));
      node.setAttribute("cy", ball.y.toFixed(1));
      node.setAttribute("r", ball.r.toFixed(1));
      node.setAttribute("fill", ball.red ? red : plain);
      node.dataset.red = String(ball.red);
    });
  };
}
