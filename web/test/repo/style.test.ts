import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sourceFiles } from "./words";

const css = readFileSync("app/globals.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, " "));
const lines = css.split("\n");
const lineOf = (index: number) => css.slice(0, index).split("\n").length;

/** Red marks what matters now, green says that something is on or reached, and everything else is a grey. */
function kindOf(red: number, green: number, blue: number): "grey" | "red" | "green" | "another colour" {
  const [most, least] = [Math.max(red, green, blue), Math.min(red, green, blue)];
  // Shadows on pale plastic are a little violet.
  if (most - least <= 48) return "grey";
  if (red === most && Math.abs(green - blue) <= 40) return "red";
  if (green === most && blue < green * 0.75 && red < green * 0.5) return "green";
  return "another colour";
}
function colours(text: string): { index: number; written: string; kind: ReturnType<typeof kindOf> }[] {
  return [...text.matchAll(/#([0-9a-f]{3}|[0-9a-f]{6})\b|rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/gi)].map(match => {
    const hex = match[1]?.length === 3 ? [...match[1]].map(digit => digit + digit).join("") : match[1];
    const [red, green, blue] = hex ? [0, 2, 4].map(at => parseInt(hex.slice(at, at + 2), 16)) : match.slice(2, 5).map(Number);
    return { index: match.index, written: match[0], kind: kindOf(red, green, blue) };
  });
}

describe("the look", () => {
  it("has one accent, red, and green for what is on or reached", () => {
    expect(colours(css).length).toBeGreaterThan(60);
    const wrong = colours(css).filter(({ kind }) => kind === "another colour");
    expect(wrong.map(({ index, written }) => `app/globals.css:${lineOf(index)} ${written}`)).toEqual([]);
  });

  it("has its colours in one place", () => {
    // Shading of the two kinds of balls, the tick, and the colour of a phone's own bars.
    const drawn = ["components/Machine.tsx", "components/raffle/Artwork.tsx", "app/layout.tsx"];
    const wrong = sourceFiles()
      .filter(file => file.endsWith(".tsx") && !drawn.includes(file))
      .flatMap(file => colours(readFileSync(file, "utf8")).map(({ written }) => `${file}: ${written} belongs in app/globals.css`));
    expect(wrong).toEqual([]);
  });

  it("has two typefaces, both through their names", () => {
    const fonts = lines.flatMap((text, at) =>
      [...text.matchAll(/(?<![-\w])font(?:-family)?:\s*([^;}]+)/g)]
        .map(([, value]) => value)
        .filter(value => !/var\(--(dots|font-sans)\)|^inherit$/.test(value))
        .map(value => `app/globals.css:${at + 1} ${value}`)
    );
    expect(fonts).toEqual([]);
  });

  it("measures screens in the size of their text, so that large text gets the simple layout", () => {
    const pixels = lines.flatMap((text, at) =>
      /@(media|container)[^{]*\dpx/.test(text) ? [`app/globals.css:${at + 1} ${text.trim()}`] : []
    );
    expect(pixels).toEqual([]);
  });
});
