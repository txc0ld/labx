import type { Page } from "playwright";

/**
 * What stands a little out of line on a page. A wide gap is a decision, and a gap of three pixels is a mistake. It compares, as
 * they are drawn: the edges of what is in the same box, rows and columns that repeat, headings beside each other, and words with
 * the button, the dot or the icon they belong to. It also finds what does not fit into its box, and what lies over words.
 */
export function misaligned(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    await document.fonts.ready;
    /** Less than this cannot be seen. More than NEAR is far enough to be meant. */
    const [SAME, NEAR] = [0.75, 7];
    /** The eye finds the middle of a word less exactly than an edge. */
    const LEVEL = 1.3;
    const CONTROLS = ".btn, .go, .choice, .slide, .status, .knob, .winning b, .logo, summary, .wallet, svg";
    const PLATES = ".btn, .go > span, .choice a, .choice label, .status, .slide-thumb, .knob, .winning b";
    const REPEATED = ".packs, .list, .facts, .offers, .entrants, .steps, .points, .wallets, .cards, .nfts, .partners, .pair";

    const found = new Set<string>();
    const name = (element: Element) => (element.classList.length > 0 ? `.${element.classList[0]}` : element.tagName.toLowerCase());
    const say = (element: Element) => `${name(element)} "${(element.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 32)}"`;
    const px = (value: number) => `${Math.round(value * 10) / 10}px`;
    const near = (off: number) => Math.abs(off) > SAME && Math.abs(off) < NEAR;
    const spread = (values: number[]) => Math.max(...values) - Math.min(...values);

    const shown = (element: Element) => {
      const { width, height } = element.getBoundingClientRect();
      if (width < 2 || height < 2 || element.closest(".sr, .skip")) return false;
      return element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    };
    const all = [...document.querySelectorAll("body *")].filter(shown);

    // --- boxes: whatever has an edge that can be seen ---
    const boxes = new Set(
      all.filter(element => {
        if (element.matches("svg *, html, body, main, .slide *, .bar *, .lines *, .drawing")) return false;
        const style = getComputedStyle(element);
        const see = (colour: string) => !/^(transparent|rgba\(.*, 0\))$/.test(colour);
        const framed = parseFloat(style.borderLeftWidth) > 0 && style.borderLeftStyle !== "none" && see(style.borderLeftColor);
        return see(style.backgroundColor) || framed || style.boxShadow !== "none" || element.matches("img, .art");
      })
    );
    const boxOf = (element: Element): Element => {
      let up = element.parentElement;
      while (up?.parentElement && !boxes.has(up) && !up.matches("main, header, footer")) up = up.parentElement;
      return up ?? document.body;
    };
    /** The box whose edge the eye compares it with. A sheet that reaches the edge of what it lies on has the same edge. */
    const frameOf = (inner: Element, side: "left" | "right"): Element => {
      let box = inner;
      while (boxes.has(box)) {
        const around = boxOf(box);
        if (!boxes.has(around) || Math.abs(around.getBoundingClientRect()[side] - box.getBoundingClientRect()[side]) > SAME) break;
        box = around;
      }
      return box;
    };

    // --- text: what stands in one block, as it is drawn ---
    type Text = { block: Element; rects: DOMRect[]; left: number; right: number; lines: number; level: number };
    const pen = document.createElement("canvas").getContext("2d")!;
    /** The browser's own short form is empty as soon as a font has something that does not fit into it, such as ligatures. */
    const fontOf = ({ fontWeight, fontSize, fontFamily }: CSSStyleDeclaration) => `${fontWeight} ${fontSize} ${fontFamily}`;
    const nodesOf = new Map<Element, Text2D[]>();
    type Text2D = { node: Node; rects: DOMRect[] };
    for (const element of all) {
      if (element.closest("svg, option")) continue;
      for (const node of element.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const rects = [...range.getClientRects()].filter(({ width }) => width > 0.5);
        let block = element;
        while (getComputedStyle(block).display === "inline" && block.parentElement) block = block.parentElement;
        if (rects.length > 0) nodesOf.set(block, [...(nodesOf.get(block) ?? []), { node, rects }]);
      }
    }
    const texts: Text[] = [...nodesOf].map(([block, nodes]) => {
      const rects = nodes.flatMap(({ rects }) => rects);
      let [lines, below] = [0, -Infinity];
      for (const { top, bottom } of [...rects].sort((a, b) => a.top + a.bottom - b.top - b.bottom)) {
        if ((top + bottom) / 2 > below) lines++;
        below = Math.max(below, bottom);
      }
      const [{ node, rects: [first] }] = nodes; // prettier-ignore
      const style = getComputedStyle(node.parentElement!);
      pen.font = fontOf(style);
      const { fontBoundingBoxAscent: up, fontBoundingBoxDescent: down } = pen.measureText("H");
      const [capital, small] = ["H", "x"].map(letter => pen.measureText(letter).actualBoundingBoxAscent);
      const loud = style.textTransform === "uppercase" || !/[a-z]/.test(node.textContent!);
      const baseline = first.top + (first.height - up - down) / 2 + up;
      return {
        block,
        rects,
        left: Math.min(...rects.map(({ left }) => left)),
        right: Math.max(...rects.map(({ right }) => right)),
        lines,
        // Where the eye takes the middle of the first line to be.
        level: baseline - (loud ? capital : (capital + small) / 2) / 2
      };
    });

    // --- edges of what is in the same box ---
    /** Whether it stands in the middle on purpose. What a box holds in its own middle says nothing about the box. */
    const centred = (element: Element) => {
      if (!boxes.has(element) && getComputedStyle(element).textAlign === "center") return true;
      for (let at = element; at.parentElement && !at.matches("main, header, footer, dialog"); at = at.parentElement) {
        const { display, justifyItems, justifyContent, textAlign } = getComputedStyle(at.parentElement);
        if (getComputedStyle(at).justifySelf === "center") return true;
        if (
          /grid/.test(display)
            ? justifyItems === "center"
            : /flex/.test(display)
              ? /center|space-evenly/.test(justifyContent)
              : textAlign === "center"
        )
          return true;
      }
      return false;
    };
    /** Whether it stands at the right on purpose. In a row that is spread out, that takes something to its left. */
    const toTheRight = (element: Element) => {
      if (/right|end/.test(getComputedStyle(element).textAlign)) return true;
      const row = element.parentElement!;
      if (getComputedStyle(row).justifyContent !== "space-between") return false;
      const { left, top, bottom } = element.getBoundingClientRect();
      return [...row.children]
        .map(other => other.getBoundingClientRect())
        .some(other => other.right <= left && other.top < bottom && other.bottom > top);
    };
    type Edge = { at: number; of: Element };
    const frames = new Map<Element, Record<"left" | "right", Edge[]>>();
    const note = (element: Element, inside: Element, side: "left" | "right", at: number) => {
      const frame = frameOf(inside, side);
      if (!frames.has(frame)) frames.set(frame, { left: [], right: [] });
      frames.get(frame)![side].push({ at, of: element });
    };
    for (const box of boxes) {
      if (centred(box) || box.parentElement!.closest(CONTROLS)) continue;
      const { left, right } = box.getBoundingClientRect();
      note(box, boxOf(box), "left", left);
      // One as wide as its words ends wherever they do, unless it stands at the right.
      const row = box.parentElement!;
      const end = row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight);
      if (!box.matches(".btn, .status, .choice, .nfts") || toTheRight(box) || Math.abs(right - end) <= SAME)
        note(box, boxOf(box), "right", right);
    }
    for (const { block, left, right } of texts) {
      if (block.closest(CONTROLS) || centred(block)) continue;
      const inside = boxes.has(block) ? block : boxOf(block);
      if (toTheRight(block)) note(block, inside, "right", right);
      else note(block, inside, "left", left);
    }
    for (const [frame, sides] of frames) {
      for (const side of ["left", "right"] as const) {
        const edges = sides[side].sort((a, b) => a.at - b.at);
        for (let i = 1; i < edges.length; i++) {
          const [a, b] = [edges[i - 1], edges[i]];
          if (near(b.at - a.at) && !a.of.contains(b.of) && !b.of.contains(a.of))
            found.add(`${side} edges ${px(b.at - a.at)} apart in ${name(frame)}: ${say(a.of)} and ${say(b.of)}`);
        }
      }
    }

    // --- rows and columns that repeat ---
    for (const list of document.querySelectorAll(REPEATED)) {
      const rows = [...list.children].filter(shown).map(row => ({ row, at: row.getBoundingClientRect() }));
      if (rows.length < 2) continue;
      const firstLine = rows.filter(({ at }) => Math.abs(at.top - rows[0].at.top) < 2);
      for (const { row, at } of rows)
        if (at.width < list.clientWidth - 40 && !firstLine.some(({ at: { left } }) => Math.abs(left - at.left) <= SAME))
          found.add(`${say(row)} is under nothing in the first row of ${name(list)}`);
      const cells = rows.map(({ row, at }) => {
        const pictures = [...row.querySelectorAll("svg:not(.verified *), input:not(.sr), .knob, .art")]
          .filter(shown)
          .map(of => ({ of, ...edges(of) }));
        const words = texts.filter(({ block }) => row.contains(block)).map(({ block: of, left, right }) => ({ of, left, right }));
        return [...pictures, ...words].map(({ of, left, right }) => ({
          of,
          kind: `${name(of)}/${name(of.parentElement!)}`,
          edges: [left - at.left, at.right - right, (left + right) / 2 - at.left]
        }));
      });
      for (const kind of new Set(cells.flat().map(cell => cell.kind))) {
        const column = cells.map(row => row.filter(cell => cell.kind === kind)).filter(row => row.length > 0);
        for (let nth = 0; nth < Math.min(...column.map(row => row.length)); nth++) {
          const same = column.map(row => row[nth]);
          const off = Math.min(...[0, 1, 2].map(edge => spread(same.map(({ edges }) => edges[edge]))));
          if (off > SAME) found.add(`a column of ${name(list)} is ${px(off)} out of line: ${say(same[0].of)} and ${say(same.at(-1)!.of)}`);
        }
      }
    }
    function edges(element: Element) {
      const { left, right } = element.getBoundingClientRect();
      return { left, right };
    }

    // --- headings beside each other ---
    const headed = [...boxes].flatMap(box => {
      const first = box.querySelector("h1, h2, h3") === box.querySelector("h1, h2, h3, p, input") && box.querySelector("h2, h3");
      const text = first && texts.find(({ block }) => block === first);
      return text && boxOf(first) === box ? [{ box, at: box.getBoundingClientRect(), text }] : [];
    });
    for (const [i, a] of headed.entries())
      for (const b of headed.slice(i + 1)) {
        const off = b.text.level - a.text.level;
        const beside = Math.abs(a.at.top - b.at.top) < 2 && (a.at.right <= b.at.left || b.at.right <= a.at.left);
        if (beside && Math.abs(off) > SAME && Math.abs(off) < 2 * NEAR)
          found.add(`headings beside each other are ${px(Math.abs(off))} apart: ${say(a.text.block)} and ${say(b.text.block)}`);
      }

    // --- words on a button or a plate, and beside an icon ---
    for (const { block, left, right, lines, level } of texts) {
      const plate = block.closest(PLATES);
      if (plate) {
        const { top, height, left: from, right: to } = plate.getBoundingClientRect();
        const off = level - (top + height / 2);
        if (lines === 1 && Math.abs(off) > LEVEL) found.add(`${say(plate)} has its words ${px(off)} below its middle`);
        if (left < from + 3 || right > to - 3) found.add(`${say(plate)} is too small for its words`);
        if (lines > 1 && !plate.matches(".go > span") && innerWidth > 380) found.add(`${say(plate)} takes ${lines} lines`);
        continue;
      }
      const row = [block, block.parentElement!].find(
        at => /flex/.test(getComputedStyle(at).display) && getComputedStyle(at).alignItems === "center"
      );
      const icon = row && [...row.children].find(child => shown(child) && child.matches("svg, .knob, .plus, .lamp"));
      if (!icon || lines > 1 || row.closest(CONTROLS)?.matches(".btn, .go")) continue;
      const { top, height } = icon.getBoundingClientRect();
      const off = level - (top + height / 2);
      if (Math.abs(off) > LEVEL && Math.abs(off) < 2 * NEAR) found.add(`${say(block)} is ${px(off)} below the middle of its ${name(icon)}`);
    }

    // --- what does not fit ---
    for (const { block, left, right, lines } of texts) {
      if (lines > 2 * block.textContent!.trim().split(/\s+/).length) found.add(`${say(block)} falls apart into ${lines} lines`);
      const box = boxOf(block);
      const { left: from, right: to } = box.getBoundingClientRect();
      if (left < from - 0.5 || right > to + 0.5) found.add(`${say(block)} sticks out of ${name(box)}`);
      if (getComputedStyle(block).overflowX === "hidden" && block.scrollWidth > block.clientWidth + 1)
        found.add(`${say(block)} is cut off`);
    }
    // Only what opens over a page may cover it, and a sheet covers what it lies on.
    const layer = (element: Element) => element.closest("dialog, .menu ul");
    const things = all
      .filter(element => element.matches(".art, .btn, .knob, .plus, input:not(.sr)"))
      .map(of => {
        const { left, right, top, bottom } = of.getBoundingClientRect();
        // What has been scrolled out of its tray is not there.
        const tray = of.closest(".nfts, .entrants")?.getBoundingClientRect();
        return { of, left, right, top: Math.max(top, tray?.top ?? top), bottom: Math.min(bottom, tray?.bottom ?? bottom) };
      });
    for (const { block, rects } of texts) {
      if (block.closest(PLATES)) continue;
      for (const { of, ...at } of things) {
        if (of.contains(block) || block.contains(of) || layer(of) !== layer(block) || !boxOf(block).contains(of)) continue;
        const over = (rect: DOMRect) =>
          Math.min(rect.right, at.right) - Math.max(rect.left, at.left) > 2 &&
          Math.min(rect.bottom, at.bottom) - Math.max(rect.top, at.top) > 2;
        if (rects.some(over)) found.add(`${name(of)} lies over ${say(block)}`);
      }
    }
    for (const field of document.querySelectorAll<HTMLInputElement>("input[placeholder]")) {
      const style = getComputedStyle(field);
      // Browsers do not agree on whether the inner width of a field has its padding in it.
      const around = [style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth];
      const room = field.getBoundingClientRect().width - around.reduce((sum, value) => sum + parseFloat(value), 0);
      pen.font = fontOf(style);
      if (shown(field) && pen.measureText(field.placeholder).width > room) found.add(`the hint "${field.placeholder}" is cut off`);
    }
    return [...found];
  });
}
