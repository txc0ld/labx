import type { Page } from "playwright";

type Text = { text: string; color: string; opacity: number; size: number; x: number; y: number; w: number; h: number };

/**
 * Every text on a page whose contrast with what is really behind it is too low: less than 4.5 to 1, or 3 to 1 for large type.
 * The page is photographed without its text, and the least favourable tenth of the pixels behind each piece of text counts.
 */
export async function paleText(page: Page): Promise<{ checked: number; pale: string[] }> {
  // What opens on demand only gets its content then, and everything below it moves.
  await page.evaluate(() => document.querySelectorAll<HTMLDetailsElement>("main details").forEach(details => (details.open = true)));
  await page.waitForTimeout(500);
  const texts = await page.evaluate(() => {
    const found: Text[] = [];
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      const node = walk.currentNode as globalThis.Text;
      const parent = node.parentElement!;
      const style = getComputedStyle(parent);
      if (!node.data.trim() || style.visibility === "hidden") continue;
      if (parent.closest(".sr, .skip, script, style, svg, dialog:not([open]), :disabled")) continue;
      let opacity = 1;
      for (let above: Element | null = parent; above; above = above.parentElement) opacity *= Number(getComputedStyle(above).opacity);
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const { x, y, width: w, height: h } of range.getClientRects())
        if (w > 2 && h > 2)
          found.push({
            text: node.data.trim().slice(0, 40),
            color: style.color,
            opacity,
            size: parseFloat(style.fontSize),
            x: x + scrollX,
            y: y + scrollY,
            w,
            h
          });
    }
    return found;
  });
  await page.addStyleTag({
    content: "* { color: transparent !important; caret-color: transparent !important; transition: none !important; }"
  });
  const picture = (await page.screenshot({ fullPage: true, animations: "disabled" })).toString("base64");
  const pale = await page.evaluate(
    async ({ picture, texts }) => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${picture}`)).blob());
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d", { willReadFrequently: true })!;
      context.drawImage(bitmap, 0, 0);
      const light = (rgb: number[]) => {
        const [r, g, b] = rgb.map(value => (value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      return texts.flatMap(({ text, color, opacity, size, x, y, w, h }) => {
        const { data } = context.getImageData(Math.round(x), Math.round(y), Math.ceil(w), Math.ceil(h));
        const [r, g, b, a = 1] = color.match(/[\d.]+/g)!.map(Number);
        const ratios: number[] = [];
        for (let i = 0; i < data.length; i += 4 * 5) {
          if (data[i + 3] === 0) continue;
          const behind = [data[i], data[i + 1], data[i + 2]];
          const front = [r, g, b].map((value, at) => value * a * opacity + behind[at] * (1 - a * opacity));
          const [high, low] = [light(front), light(behind)].sort((one, other) => other - one);
          ratios.push((high + 0.05) / (low + 0.05));
        }
        ratios.sort((one, other) => one - other);
        const worst = ratios[Math.floor(ratios.length / 10)];
        return worst !== undefined && worst < (size >= 24 ? 3 : 4.5) ? [`${worst.toFixed(1)} to 1: "${text}"`] : [];
      });
    },
    { picture, texts }
  );
  return { checked: texts.length, pale: [...new Set(pale)] };
}
