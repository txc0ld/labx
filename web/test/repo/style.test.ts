import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { TIERS } from "@/lib/raffle/raffle";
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
  it("has one accent, red, and green for what is on or reached. Only packages have a colour of their own", () => {
    expect(colours(css).length).toBeGreaterThan(60);
    const wrong = colours(css).filter(({ kind, index }) => kind === "another colour" && !css.slice(0, index).endsWith("--metal: "));
    expect(wrong.map(({ index, written }) => `app/globals.css:${lineOf(index)} ${written}`)).toEqual([]);
  });

  it("has a metal for every package, without which its orb could not be seen", () => {
    expect([...css.matchAll(/\.orb\[data-tier="(\w+)"\] \{ --metal: #/g)].map(([, tier]) => tier)).toEqual([...TIERS]);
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

  it("takes every size from the list at its top, so that things line up", () => {
    const [list] = css.match(/:root \{[\s\S]*?\n\}/)!;
    const rest = css.replace(list, list.replace(/[^\n]/g, " "));
    const wrong = (property: RegExp, fine: (value: string) => boolean, instead: string) =>
      [...rest.matchAll(property)]
        .filter(([, value]) => !fine(value.trim()))
        .map(({ 0: written, index }) => `app/globals.css:${lineOf(index)} "${written.trim()}" ${instead}`);
    const steps = (value: string) => [...value.matchAll(/(?<![\w.])(\d*\.?\d+)rem/g)].every(([, rem]) => Number.isInteger(Number(rem) * 4));

    expect([
      // The numbers in the drawing are as large as its own units say.
      ...wrong(
        /(?<![-\w])font(?:-size)?:([^;}]+)/g,
        value => /^(inherit|900 21px\/1 var\(--dots\))$|(^|\s)var\(--[td]-\w+\)/.test(value),
        "needs a size from the list: var(--t-…), or var(--d-…) in dots."
      ),
      ...wrong(
        /border-radius:([^;}]+)/g,
        value => value.split(/\s+(?![^(]*\))/).every(one => /^(0|50%|[1-8]px|calc\(var\(--r-.*|var\(--r-\w+\))$/.test(one)),
        "needs a corner from the list: var(--r-…)."
      ),
      ...wrong(
        /(?<![-\w])(?:gap|column-gap|padding(?:-\w+)*|margin(?:-\w+)*):([^;}]+)/g,
        value => value.includes("clamp(") || steps(value),
        "is no step of 0.25rem."
      )
    ]).toEqual([]);
  });

  it("has no class that nothing uses, and no page uses one that is not there", () => {
    const written = new Set(css.replace(/url\([^)]*\)|"[^"]*"/g, "").match(/(?<=\.)[a-z][\w-]*(?=[^{}]*\{)/g));
    /** The texts that an expression can turn into. A condition only decides between them. */
    const texts = (node: ts.Node | undefined): string[] => {
      if (!node) return [];
      if (ts.isStringLiteralLike(node)) return [node.text];
      if (ts.isConditionalExpression(node)) return [...texts(node.whenTrue), ...texts(node.whenFalse)];
      if (ts.isBinaryExpression(node)) {
        const either = [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind);
        return [...(either ? texts(node.left) : []), ...texts(node.right)];
      }
      if (ts.isTemplateExpression(node))
        return [node.head.text, ...node.templateSpans.flatMap(({ expression, literal }) => [...texts(expression), literal.text])];
      if (ts.isJsxExpression(node) || ts.isParenthesizedExpression(node)) return texts(node.expression);
      return [];
    };
    const used = new Set<string>();
    for (const file of sourceFiles().filter(name => name.endsWith(".tsx"))) {
      const visit = (node: ts.Node): void => {
        if (ts.isJsxAttribute(node) && node.name.getText() === "className")
          for (const name of texts(node.initializer).join(" ").split(/\s+/).filter(Boolean)) used.add(name);
        ts.forEachChild(node, visit);
      };
      visit(ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true));
    }
    expect(used.size).toBeGreaterThan(80);
    expect({ unused: [...written].filter(name => !used.has(name)), missing: [...used].filter(name => !written.has(name)) }).toEqual({
      unused: [],
      missing: []
    });
  });

  it("measures screens in the size of their text, so that large text gets the simple layout", () => {
    const pixels = lines.flatMap((text, at) =>
      /@(media|container)[^{]*\dpx/.test(text) ? [`app/globals.css:${at + 1} ${text.trim()}`] : []
    );
    expect(pixels).toEqual([]);
  });
});
