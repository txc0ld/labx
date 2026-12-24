/**
 * The geometry behind LABx's drawings: solids with a flat top, seen without perspective, as in an engineering drawing. Every
 * line is worked out from the real shape, and what lies behind something is hidden, because nearer parts are drawn over it.
 */

export type Point = readonly [x: number, y: number];
/** A closed shape without dents, as points in order. */
export type Outline = readonly Point[];

const TURN = Math.PI * 2;

export function circle(radius: number, [cx, cy]: Point = [0, 0], points = 64): Outline {
  return Array.from({ length: points }, (_, i) => {
    const angle = (i / points) * TURN;
    return [cx + radius * Math.cos(angle), cy + radius * Math.sin(angle)] as const;
  });
}

/** A square with round corners, `half` as wide as the whole. */
export function tile(half: number, corner: number, [cx, cy]: Point = [0, 0], halfHeight = half): Outline {
  const steps = 12;
  return [0, 1, 2, 3].flatMap(quarter => {
    const [sx, sy] = [quarter === 0 || quarter === 3 ? 1 : -1, quarter < 2 ? 1 : -1];
    return Array.from({ length: steps + 1 }, (_, i) => {
      const angle = ((quarter + i / steps) / 4) * TURN;
      return [cx + sx * (half - corner) + corner * Math.cos(angle), cy + sy * (halfHeight - corner) + corner * Math.sin(angle)] as const;
    });
  });
}

export const turned = (outline: Outline, angle: number): Outline =>
  outline.map(([x, y]) => [x * Math.cos(angle) - y * Math.sin(angle), x * Math.sin(angle) + y * Math.cos(angle)] as const);

type Row = readonly [number, number, number];
type Rotation = readonly [Row, Row, Row];

const times = (a: Rotation, b: Rotation): Rotation =>
  a.map(row => [0, 1, 2].map(k => row[0] * b[0][k] + row[1] * b[1][k] + row[2] * b[2][k])) as unknown as Rotation;
const about = {
  x: (angle: number): Rotation => [
    [1, 0, 0],
    [0, Math.cos(angle), Math.sin(angle)],
    [0, -Math.sin(angle), Math.cos(angle)]
  ],
  y: (angle: number): Rotation => [
    [Math.cos(angle), 0, -Math.sin(angle)],
    [0, 1, 0],
    [Math.sin(angle), 0, Math.cos(angle)]
  ],
  z: (angle: number): Rotation => [
    [Math.cos(angle), -Math.sin(angle), 0],
    [Math.sin(angle), Math.cos(angle), 0],
    [0, 0, 1]
  ]
};

/**
 * How the thing is held. `turn` spins it on its base, `tilt` leans its far side away (0 is seen from above) and `roll` turns the
 * picture. `lean` then presses it down at the right and at the top, as far as a finger would.
 */
export type View = { turn: number; tilt: number; roll: number; lean?: Point };

export type Camera = {
  /** Where a point of the thing is on the page. */
  at: (x: number, y: number, z: number) => Point;
  /** How near a point is to the viewer. */
  near: (x: number, y: number, z: number) => number;
  /** Where loose things on it roll when it lies in front of the viewer, and when it hangs upright. */
  flat: Point;
  upright: Point;
};

export function camera({ turn, tilt, roll, lean = [0, 0] }: View): Camera {
  const held = times(about.z(-roll), times(about.x(tilt), about.z(turn)));
  const [across, up, near] = times(about.x(-lean[1]), times(about.y(-lean[0]), held));
  return {
    at: (x, y, z) => [across[0] * x + across[1] * y + across[2] * z, -(up[0] * x + up[1] * y + up[2] * z)],
    near: (x, y, z) => near[0] * x + near[1] * y + near[2] * z,
    flat: [-near[0], -near[1]],
    upright: [-up[0], -up[1]]
  };
}

/** The tightest shape without dents around some points. */
export function around(points: readonly Point[]): Point[] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (list: Point[]) => {
    const edge: Point[] = [];
    for (const point of list) {
      while (edge.length > 1 && side(edge[edge.length - 2], edge[edge.length - 1], point) <= 0) edge.pop();
      edge.push(point);
    }
    return edge.slice(0, -1);
  };
  return [...half(sorted), ...half(sorted.reverse())];
}

/** Which side of the line from a to b a point is on. */
const side = (a: Point, b: Point, [x, y]: Point) => (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);

/** Two edges that lie on each other cross nowhere, whatever the last decimal says. */
const NOTHING = 0.01;

/** What two shapes without dents have in common. */
export function overlap(one: readonly Point[], other: readonly Point[]): Point[] {
  const area = other.reduce((sum, [x, y], i) => {
    const [nx, ny] = other[(i + 1) % other.length];
    return sum + x * ny - nx * y;
  }, 0);
  const facing = Math.sign(area) || 1;
  let shape = [...one];
  for (let i = 0; i < other.length && shape.length > 0; i++) {
    const [a, b] = [other[i], other[(i + 1) % other.length]];
    const kept: Point[] = [];
    shape.forEach((point, k) => {
      const next = shape[(k + 1) % shape.length];
      const [here, there] = [side(a, b, point) * facing, side(a, b, next) * facing];
      if (here >= -NOTHING) kept.push(point);
      if ((here > NOTHING && there < -NOTHING) || (here < -NOTHING && there > NOTHING)) {
        const t = here / (here - there);
        kept.push([point[0] + (next[0] - point[0]) * t, point[1] + (next[1] - point[1]) * t]);
      }
    });
    shape = kept;
  }
  return shape;
}

const n = (value: number) => (Math.round(value * 10) / 10).toString();

export const closed = (points: readonly Point[]) => (points.length < 2 ? "" : `M${points.map(([x, y]) => `${n(x)} ${n(y)}`).join("L")}Z`);
export const line = (points: readonly Point[]) => (points.length < 2 ? "" : `M${points.map(([x, y]) => `${n(x)} ${n(y)}`).join("L")}`);
/** Round dots, drawn as lines without length, whose thickness is the size of a dot. */
export const dots = (points: readonly Point[]) => points.map(([x, y]) => `M${n(x)} ${n(y)}h0`).join("");
