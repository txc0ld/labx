import { describe, expect, it } from "vitest";
import { atRest, BALL, roll } from "@/lib/drawing/balls";
import { drawMachine, INSIDE, PARTS } from "@/lib/drawing/machine";
import { around, camera, circle, overlap, tile, type Point } from "@/lib/drawing/space";

const COUNT = 22;
/** How close the closest two balls are, and how far out the farthest one is. */
function measure(balls: readonly { x: number; y: number }[]) {
  const apart = balls.flatMap((one, i) => balls.slice(i + 1).map(other => Math.hypot(one.x - other.x, one.y - other.y)));
  return { closest: Math.min(...apart), farthest: Math.max(...balls.map(({ x, y }) => Math.hypot(x, y))) };
}
const area = (shape: readonly Point[]) =>
  Math.abs(shape.reduce((sum, [x, y], i) => sum + x * shape[(i + 1) % shape.length][1] - shape[(i + 1) % shape.length][0] * y, 0) / 2);

describe("the balls in the drum", () => {
  it("stay in it, and beside each other, however long they tumble", () => {
    const balls = atRest(COUNT, INSIDE);
    for (let frame = 0; frame < 60 * 20; frame++) {
      const turn = frame / 14;
      roll(balls, INSIDE, [2640 * Math.cos(turn), 2640 * Math.sin(turn)], 1 / 60);
      const { closest, farthest } = measure(balls);
      expect(farthest).toBeLessThanOrEqual(INSIDE - BALL + 1.5);
      expect(closest).toBeGreaterThan(BALL * 1.5);
    }
  });

  it.each([0, 0.3, 0.6, 1])("come to rest, however far the machine is open (%d), so that nothing is drawn for nothing", open => {
    const { pull } = drawMachine(open, []);
    const balls = atRest(COUNT, INSIDE);
    let speed = Infinity;
    for (let frame = 0; frame < 60 * 12; frame++) speed = roll(balls, INSIDE, [pull[0] * 1100, pull[1] * 1100], 1 / 60);
    expect(speed).toBeLessThan(1);
    // On the side to which the drum leans, and beside each other.
    expect(balls.reduce((sum, { x, y }) => sum + x * pull[0] + y * pull[1], 0) / COUNT).toBeGreaterThan(0);
    expect(measure(balls).closest).toBeGreaterThan(BALL * 1.8);
  });

  it("are not thrown out by a page that slept for an hour", () => {
    const balls = atRest(COUNT, INSIDE);
    roll(balls, INSIDE, [2640, 2640], 3600);
    expect(measure(balls).farthest).toBeLessThanOrEqual(INSIDE - BALL + 1.5);
  });
});

describe("the machine", () => {
  const openings = Array.from({ length: 21 }, (_, i) => i / 20);
  const leans: Point[] = [[0, 0], [0.24, 0.24], [-0.24, 0.24], [0.24, -0.24], [-0.24, -0.24]]; // prettier-ignore

  it("stays in its picture however far it is opened and wherever it is pressed", () => {
    for (const open of openings)
      for (const lean of leans) {
        const { parts, numbers, balls } = drawMachine(open, atRest(COUNT, INSIDE), lean);
        const written = parts.flatMap(({ side, wall, floor, face, lines, dots }) => [side, wall, floor, face, lines, dots]).join(" ");
        expect(written).not.toMatch(/NaN|Infinity|undefined/);
        const values = (written.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);
        expect(values.length).toBeGreaterThan(1000);
        const far = [...values, ...balls.flatMap(({ x, y }) => [x, y]), ...numbers.flatMap(({ to }) => to)].map(Math.abs);
        expect(Math.max(...far), `open ${open}, pressed at ${lean}`).toBeLessThanOrEqual(300);
      }
  });

  it("has one red ball, and draws the nearest ball last", () => {
    for (const open of openings) {
      const { balls } = drawMachine(open, atRest(COUNT, INSIDE));
      expect(balls.filter(({ red }) => red)).toHaveLength(1);
      expect(balls).toHaveLength(COUNT);
    }
    // Opened, the drum hangs upright, and the balls at the bottom are the ones in front.
    const { balls } = drawMachine(1, atRest(COUNT, INSIDE));
    const [first, last] = [balls.slice(0, 5), balls.slice(-5)].map(some => some.reduce((sum, { y }) => sum + y, 0) / 5);
    expect(last).not.toBeCloseTo(first, 0);
  });

  it("is put together without gaps: closed, no part sticks out of the case", () => {
    const [bottom, top] = [Math.min(...PARTS.map(({ from }) => from)), Math.max(...PARTS.map(({ to }) => to))];
    expect(bottom).toBe(0);
    for (const { from, to, name } of PARTS) expect(to, name).toBeGreaterThan(from);
    expect(top - 92).toBeLessThanOrEqual(2);
    // Opened, the parts hang in the order in which they are put together.
    const heights = PARTS.map(({ from, opens }) => from + opens);
    expect(heights).toEqual([...heights].sort((a, b) => a - b));
  });
});

describe("shapes", () => {
  it("seen from above, a thing is as it is, however high it lies", () => {
    const { at } = camera({ turn: 0, tilt: 0, roll: 0 });
    for (const height of [0, 50]) {
      const [x, y] = at(12, 7, height);
      expect(x).toBeCloseTo(12);
      // The page counts downwards.
      expect(y).toBeCloseTo(-7);
    }
  });

  it("finds the outline around points", () => {
    const square: Point[] = [[0, 0], [10, 0], [10, 10], [0, 10]]; // prettier-ignore
    const found = around([...square, [5, 5], [2, 9], [5, 0]]);
    expect(area(found)).toBeCloseTo(100);
    expect(found).toHaveLength(4);
  });

  it("finds what two shapes have in common", () => {
    const one = tile(10, 0);
    expect(area(overlap(one, tile(10, 0, [10, 0])))).toBeCloseTo(200, 0);
    expect(area(overlap(one, one))).toBeCloseTo(400, 0);
    expect(overlap(one, tile(10, 0, [50, 0]))).toHaveLength(0);
    expect(area(overlap(one, circle(4)))).toBeCloseTo(area(circle(4)), 0);
  });
});
