/** Balls in a round drum, seen from above. They roll where the drum leans, and push each other aside. */

export type Ball = { x: number; y: number; vx: number; vy: number };

export const BALL = 14.5;
const STEP = 1 / 120;

/** Moves the balls on by `seconds`. `pull` is the slope they roll down. Returns how fast the fastest one has moved. */
export function roll(balls: Ball[], inside: number, pull: readonly [number, number], seconds: number): number {
  const room = inside - BALL;
  const before = balls.map(({ x, y }) => [x, y]);
  for (let left = Math.min(seconds, 0.05); left > 0; left -= STEP) {
    for (const ball of balls) {
      ball.vx = (ball.vx + pull[0] * STEP) * 0.992;
      ball.vy = (ball.vy + pull[1] * STEP) * 0.992;
      ball.x += ball.vx * STEP;
      ball.y += ball.vy * STEP;
    }
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < balls.length; i++) {
        const one = balls[i];
        for (let k = i + 1; k < balls.length; k++) bump(one, balls[k]);
        const far = Math.sqrt(one.x * one.x + one.y * one.y);
        if (far <= room) continue;
        const [nx, ny] = [one.x / far, one.y / far];
        one.x = nx * room;
        one.y = ny * room;
        const out = one.vx * nx + one.vy * ny;
        if (out > 0) {
          one.vx -= 1.3 * out * nx;
          one.vy -= 1.3 * out * ny;
        }
      }
    }
  }
  // Balls that lie on each other still push, so their speed never falls to zero. What counts is where they are.
  const farthest = Math.max(...balls.map(({ x, y }, i) => Math.hypot(x - before[i][0], y - before[i][1])));
  return farthest / Math.max(STEP, Math.min(seconds, 0.05));
}

/** Runs 370,000 times until the balls have settled. So most pairs, which are nowhere near each other, are done at once. */
function bump(one: Ball, other: Ball): void {
  const dx = other.x - one.x;
  const dy = other.y - one.y;
  const square = dx * dx + dy * dy;
  if (square >= 4 * BALL * BALL) return;
  const apart = Math.sqrt(square) || 0.01;
  const close = 2 * BALL - apart;
  const [nx, ny] = [dx / apart, dy / apart];
  one.x -= (nx * close) / 2;
  one.y -= (ny * close) / 2;
  other.x += (nx * close) / 2;
  other.y += (ny * close) / 2;
  const towards = (one.vx - other.vx) * nx + (one.vy - other.vy) * ny;
  if (towards <= 0) return;
  const push = 0.6 * towards;
  one.vx -= push * nx;
  one.vy -= push * ny;
  other.vx += push * nx;
  other.vy += push * ny;
}

/** Some balls at rest, spread evenly from the middle out. The first one is the red one. */
export function atRest(count: number, inside: number): Ball[] {
  const room = inside - BALL;
  return Array.from({ length: count }, (_, i) => {
    const far = room * Math.sqrt((i + 0.35) / count);
    const angle = i * 2.39996 + 0.6;
    return { x: far * Math.cos(angle), y: far * Math.sin(angle), vx: 0, vy: 0 };
  });
}
