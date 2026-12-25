import { atRest, roll } from "./balls";
import { drawMachine, INSIDE, type Frame } from "./machine";

const BALLS = 22;
/** How strongly the balls are pulled, and how far a finger tips the machine. */
const PULL = 1100;
const TIP = 0.24;
export const still = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The machine as it arrives with the page: open, drawn once, before any script runs. */
const AT_FIRST = settled(1);
export const ARRIVES = drawMachine(1, AT_FIRST);

function settled(open: number) {
  const balls = atRest(BALLS, INSIDE);
  const { pull } = drawMachine(open, []);
  for (let i = 0; i < 90; i++) roll(balls, INSIDE, [pull[0] * PULL, pull[1] * PULL], 0.05);
  return balls;
}

type Mark = Frame["numbers"][number];
export const leader = ({ from, to }: Mark) => `M${from[0].toFixed(1)} ${from[1].toFixed(1)}L${to[0].toFixed(1)} ${to[1].toFixed(1)}`;
export const place = ({ to }: Mark) => `translate(${to[0].toFixed(1)} ${to[1].toFixed(1)})`;

/** The line on which everything is put together, between a part and the one below it. */
export const axis = ({ parts }: Frame, index: number) => {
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

/** How the machine moves: it follows how far it is wanted open, a mouse or a finger, and its balls roll along. */
export function machineMotion(spin: boolean) {
  let balls = structuredClone(AT_FIRST);
  let open = 1;
  let wakeUp = () => {};
  return {
    /** How far it is wanted open, from 0 to 1. */
    wanted: () => open,
    openTo(next: number) {
      open = next;
      wakeUp();
    },
    /** Moves the drawing in `svg` until the function it returns is called. At rest it does nothing. */
    attach(svg: SVGSVGElement): () => void {
      const paint = painter(svg);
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
        // Whoever prefers less motion sees it as it is wanted, with its balls at rest.
        if (still()) {
          balls = settled(open);
          Object.assign(now, { open, across: 0, up: 0 });
          frame = last = 0;
          show();
          return;
        }
        const seconds = last ? Math.min(0.05, (time - last) / 1000) : 1 / 60;
        last = time;
        const follow = 1 - Math.exp(-seconds * 10);
        now.open += (open - now.open) * follow;
        now.across += (wanted.across - now.across) * follow * 0.6;
        now.up += (wanted.up - now.up) * follow * 0.6;
        const drawn = show();
        const turn = time / 240;
        const pull = spin ? [2.4 * Math.cos(turn), 2.4 * Math.sin(turn)] : drawn.pull;
        const speed = roll(balls, INSIDE, [pull[0] * PULL, pull[1] * PULL], seconds);
        const moving = Math.abs(open - now.open) + Math.abs(wanted.across - now.across) + Math.abs(wanted.up - now.up) > 0.002;
        frame = visible && (moving || spin || speed > 1) ? requestAnimationFrame(move) : 0;
        if (!frame) last = 0;
      }
      const wake = () => void (frame ||= requestAnimationFrame(move));
      wakeUp = wake;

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
        wakeUp = () => {};
        cancelAnimationFrame(frame);
        seen.disconnect();
        window.removeEventListener("pointermove", mouse);
        document.documentElement.removeEventListener("pointerleave", rest);
        svg.removeEventListener("pointerdown", tip);
        svg.removeEventListener("pointermove", tip);
        for (const end of ["pointerup", "pointercancel"] as const) svg.removeEventListener(end, rest);
      };
    }
  };
}
export type Motion = ReturnType<typeof machineMotion>;
