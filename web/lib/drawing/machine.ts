import { BALL, type Ball } from "./balls";
import { around, camera, circle, closed, dots, line, overlap, tile, turned, type Outline, type Point } from "./space";

/**
 * LABx's machine, as an engineering drawing: the prize in its window, the drum with everyone's entries under glass, the board
 * whose chip asks Chainlink, and the tray that pays out. Closed it is seen from above. Open, its parts hang in the air in the
 * order in which they are put together.
 */

const BODY = 160;
/** The drum sits towards one corner, which leaves room for the prize in the other. */
export const DRUM: Point = [-26, -26];
export const INSIDE = 90;
const WINDOW: Point = [93, 93];

type Hole = { outline: Outline; /** The height of its floor. Without one it goes right through. */ floor?: number };
type Part = {
  name: string;
  /** The heights of its underside and its top while the machine is closed. */
  from: number;
  to: number;
  /** How far it moves when the machine opens. */
  opens: number;
  outline: Outline;
  holes?: readonly Hole[];
  /** Fine lines on its top: shapes, strokes and dots. */
  shapes?: readonly Outline[];
  strokes?: readonly (readonly Point[])[];
  dots?: readonly Point[];
};

/** Letters made of dots, five across and seven down, as on the site's headings. */
const LETTERS: Record<string, string> = {
  L: "10000100001000010000100001000011111",
  A: "01110100011000111111100011000110001",
  B: "11110100011000111110100011000111110",
  x: "00000000001000101010001000101010001"
};
function lettering(text: string, size: number, [x, y]: Point): Point[] {
  return [...text].flatMap((letter, index) =>
    [...LETTERS[letter]].flatMap((on, i) => (on === "1" ? [[x + (index * 6 + (i % 5)) * size, y - Math.floor(i / 5) * size] as const] : []))
  );
}
const grid = (columns: number, rows: number, gap: number, [x, y]: Point): Point[] =>
  Array.from({ length: columns * rows }, (_, i) => [x + (i % columns) * gap, y - Math.floor(i / columns) * gap] as const);

/** The board's copper: from the chip out to its edges. */
const TRACES: Point[][] = [
  [
    [-60, 14],
    [-96, 14],
    [-116, 34],
    [-116, 76]
  ],
  [
    [-60, 4],
    [-104, 4],
    [-126, 26]
  ],
  [
    [-60, -14],
    [-88, -14],
    [-112, -38],
    [-112, -84]
  ],
  [
    [8, 14],
    [40, 14],
    [62, 36],
    [62, 112]
  ],
  [
    [8, 4],
    [48, 4],
    [78, 34],
    [78, 96]
  ],
  [
    [8, -14],
    [70, -14],
    [100, -44],
    [100, -90]
  ],
  [
    [-36, 30],
    [-36, 70],
    [-56, 90],
    [-56, 124]
  ],
  [
    [-16, 30],
    [-16, 64],
    [8, 88],
    [8, 124]
  ],
  [
    [-36, -62],
    [-36, -92],
    [-58, -114]
  ],
  [
    [-16, -62],
    [-16, -84],
    [14, -114],
    [60, -114]
  ]
];

export const PARTS: readonly Part[] = [
  {
    name: "tray",
    from: 0,
    to: 58,
    opens: -300,
    outline: tile(BODY, 92),
    holes: [{ outline: tile(BODY - 11, 83), floor: 10 }],
    shapes: []
  },
  {
    name: "coin",
    from: 12,
    to: 24,
    opens: -206,
    outline: circle(66),
    shapes: [circle(58), circle(38)],
    dots: Array.from({ length: 24 }, (_, i) => [48 * Math.cos((i / 24) * Math.PI * 2), 48 * Math.sin((i / 24) * Math.PI * 2)] as const)
  },
  {
    name: "board",
    from: 30,
    to: 35,
    opens: -118,
    outline: tile(BODY - 16, 78),
    shapes: [
      ...TRACES.map(trace => circle(3.2, trace[trace.length - 1], 12)),
      tile(15, 3, [112, 12], 26),
      tile(9, 2, [36, 78], 15),
      tile(15, 3, [20, -92], 8),
      circle(11, [-92, 98], 24),
      circle(6, [-92, 98], 16),
      circle(7, [118, -112 + 40], 18),
      circle(7, [-118, -118 + 40], 18)
    ],
    strokes: TRACES
  },
  {
    name: "chip",
    from: 35,
    to: 48,
    opens: -118,
    outline: turned(circle(44, [0, 0], 6), Math.PI / 6).map(([x, y]) => [x + DRUM[0], y + DRUM[1] + 10] as const),
    shapes: [turned(circle(33, [0, 0], 6), Math.PI / 6).map(([x, y]) => [x + DRUM[0], y + DRUM[1] + 10] as const)]
  },
  {
    name: "drum",
    from: 40,
    to: 84,
    opens: 6,
    outline: circle(INSIDE + 18, DRUM),
    holes: [{ outline: circle(INSIDE, DRUM), floor: 45 }]
  },
  {
    name: "case",
    from: 60,
    to: 92,
    opens: 150,
    outline: tile(BODY, 92),
    holes: [{ outline: circle(106, DRUM) }, { outline: tile(34, 12, WINDOW) }],
    shapes: [tile(BODY - 11, 83), circle(13, [116, -62], 32), circle(5, [116, -22], 16), circle(3.4, [116, 24], 12)],
    dots: [...lettering("LABx", 3.5, [-62, 122]), ...grid(4, 3, 9, [-118, 92])]
  },
  { name: "glass", from: 87, to: 93, opens: 246, outline: circle(106, DRUM), shapes: [circle(97, DRUM)] },
  { name: "prize", from: 78, to: 94, opens: 318, outline: tile(32, 11, WINDOW), shapes: [] }
];

/** Numbers for the parts that a visitor should know, each at the end of a line that starts at the part. */
const NUMBERED: { part: string; at: Point; away: Point }[] = [
  { part: "prize", at: [WINDOW[0] + 32, WINDOW[1]], away: [74, -22] },
  { part: "drum", at: [DRUM[0] - 104, DRUM[1] - 30], away: [-58, 62] },
  { part: "chip", at: [DRUM[0] + 18, DRUM[1] + 40], away: [104, -118] },
  { part: "coin", at: [-20, -63], away: [-74, 66] }
];

/** A part's outlines on the page. Each is an SVG path. */
export type Drawn = {
  name: string;
  /** What is seen of its sides. */
  side: string;
  /** The inside of its holes, and their floors. */
  wall: string;
  floor: string;
  /** Its top. */
  face: string;
  lines: string;
  dots: string;
  /** Where its middle is, below and above: the line on which everything is put together runs through both. */
  axis: readonly [Point, Point];
};
export type Frame = {
  parts: Drawn[];
  /** The balls, the farthest first, and the opening they are seen through. */
  balls: { x: number; y: number; r: number; red: boolean }[];
  opening: string;
  /** Lays a picture onto the prize. It is 2 wide, around the middle. */
  picture: string;
  shadow: string;
  numbers: { from: Point; to: Point }[];
  /** Where the balls roll. */
  pull: Point;
};

const between = (from: number, to: number, t: number) => from + (to - from) * t;
export const smooth = (t: number) => t * t * (3 - 2 * t);

/** Draws the machine. `open` runs from 0 to 1. `lean` is how far a finger presses it down at the right and at the top. */
export function drawMachine(open: number, balls: readonly Ball[], lean: Point = [0, 0]): Frame {
  const t = smooth(open);
  // The viewer steps back before the parts have spread.
  const zoom = between(1.42, 0.84, t * (2 - t));
  // Taken apart it is as tall as its picture, so it tips less.
  const give = between(1, 0.4, t);
  const eye = camera({
    turn: between(0, 0.62, t),
    tilt: between(0, 1, t),
    roll: between(0, -0.92, t),
    lean: [lean[0] * give, lean[1] * give]
  });
  /** In the air, the parts hang around the middle of the page. */
  const middle = between(46, 40, t);
  const put = (outline: readonly Point[], z: number) =>
    outline.map(([x, y]) => {
      const [px, py] = eye.at(x, y, z - middle);
      return [px * zoom - 16 * t, py * zoom - 18 * t] as const;
    });

  let opening = "";
  const parts = PARTS.map(part => {
    const lift = part.opens * t;
    const [low, high] = [part.from + lift, part.to + lift];
    const [bottom, top] = [put(part.outline, low), put(part.outline, high)];
    const holes = (part.holes ?? []).map(({ outline, floor }) => {
      const mouth = put(outline, high);
      const seen = overlap(mouth, put(outline, floor === undefined ? low : floor + lift));
      return { mouth, seen, through: floor === undefined };
    });
    if (part.name === "drum") opening = closed(holes[0].mouth);
    const [cx, cy] = part.name === "drum" || part.name === "chip" || part.name === "glass" ? DRUM : [0, 0];
    const drawn: Drawn = {
      name: part.name,
      side:
        closed(around([...bottom, ...top])) +
        holes
          .filter(({ through }) => through)
          .map(({ seen }) => closed(seen))
          .join(""),
      wall: holes.map(({ mouth, seen }) => closed(mouth) + closed(seen)).join(""),
      floor: holes
        .filter(({ through }) => !through)
        .map(({ seen }) => closed(seen))
        .join(""),
      face: closed(top) + holes.map(({ mouth }) => closed(mouth)).join(""),
      lines:
        (part.shapes ?? []).map(shape => closed(put(shape, high))).join("") +
        (part.strokes ?? []).map(stroke => line(put(stroke, high))).join(""),
      dots: dots(put(part.dots ?? [], high)),
      axis: [put([[cx, cy]], low)[0], put([[cx, cy]], high)[0]]
    };
    return drawn;
  });

  const drum = PARTS.find(({ name }) => name === "drum")!;
  const height = drum.holes![0].floor! + drum.opens * t + BALL;
  const shown = balls
    .map(({ x, y }, index) => {
      const [px, py] = put([[x + DRUM[0], y + DRUM[1]]], height)[0];
      return { x: px, y: py, r: BALL * zoom, red: index === 0, near: eye.near(x, y, height) };
    })
    .sort((a, b) => a.near - b.near)
    .map(({ x, y, r, red }) => ({ x, y, r, red }));

  const prize = PARTS.find(({ name }) => name === "prize")!;
  const [o, e1, e2] = put([WINDOW, [WINDOW[0] + 26, WINDOW[1]], [WINDOW[0], WINDOW[1] - 26]], prize.to + prize.opens * t);
  const base = PARTS[0];
  return {
    parts,
    balls: shown,
    opening,
    picture: `matrix(${[e1[0] - o[0], e1[1] - o[1], e2[0] - o[0], e2[1] - o[1], o[0], o[1]].map(v => v.toFixed(3)).join(" ")})`,
    shadow: closed(put(base.outline, base.from + base.opens * t - 26)),
    numbers: NUMBERED.map(({ part, at, away }) => {
      const { to, opens } = PARTS.find(({ name }) => name === part)!;
      const [from] = put([at], to + opens * t);
      return { from, to: [from[0] + away[0], from[1] + away[1]] };
    }),
    // Even lying flat, the balls gather a little towards the viewer.
    pull: [between(eye.flat[0], eye.upright[0], t), between(eye.flat[1] - 0.12, eye.upright[1], t)]
  };
}
