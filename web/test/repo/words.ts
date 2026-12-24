import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export type Sentence = { file: string; line: number; text: string };

const PLACES = ["app", "components", "lib"];
/** For search engines. */
const NOT_SHOWN = ["app/robots.ts", "app/sitemap.ts"];
/** Whatever sends mail to LABx, and what the scheduler calls, speaks to the person who runs LABx and to nobody else. */
const forLabx = (file: string) => file.startsWith("app/api/cron/") || /\bmailLabx\(/.test(readFileSync(file, "utf8"));

function files(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
    const file = path.posix.join(folder, entry.name);
    if (entry.isDirectory()) return files(file);
    return /\.tsx?$/.test(entry.name) && !NOT_SHOWN.includes(file) && !forLabx(file) ? [file] : [];
  });
}

/** Every source file of the site and its server. */
export const sourceFiles = () => PLACES.flatMap(files);

/** Attributes whose value a person sees or hears. */
const SPOKEN = /^(aria-label|aria-valuetext|alt|title|placeholder|label|says)$/;

/** Every sentence of the site that a person can read or hear, taken from the source itself. */
export function sentences(): Sentence[] {
  const found: Sentence[] = [];
  for (const file of sourceFiles()) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const add = (node: ts.Node, raw: string) => {
      const text = raw.replace(/\s+/g, " ").trim();
      if (/[a-z]/i.test(text)) found.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, text });
    };
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;
      // What went wrong inside the program. People see the text of a Refusal or a WalletProblem instead.
      if (ts.isNewExpression(node) && node.expression.getText() === "Error") return;
      if (ts.isJsxText(node)) return add(node, node.text);
      if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
        const text = ts.isTemplateExpression(node)
          ? [node.head.text, ...node.templateSpans.map(({ literal }) => literal.text)].join("…")
          : node.text;
        const spoken = ts.isJsxAttribute(node.parent) && SPOKEN.test(node.parent.name.getText());
        const words = /[a-z]{2,}[,:]? [a-z'’]{1,}/i.test(text) && !/^(GET|POST) \/|^(function|event|error) |[{}]|var\(--|^M-?\d/.test(text);
        const style = ts.isJsxAttribute(node.parent) && !spoken;
        if (spoken || (words && !style)) add(node, text);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}
