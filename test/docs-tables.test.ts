import { test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// The site scripts are plain JavaScript without type declarations.
const docsMap = "../site/scripts/docs-map.mjs";
const { rehypeFocusableTables } = (await import(docsMap)) as { rehypeFocusableTables: () => (tree: unknown) => void };

const text = (value: string) => ({ type: "text", value });
const cell = (tagName: string, ...children: unknown[]) => ({ type: "element", tagName, properties: {}, children });
const row = (...cells: unknown[]) => cell("tr", ...cells);

test("docs table cells carry their column heading so phone cards can label them", () => {
  const table = cell("table",
    cell("thead", row(cell("th", text("Key")), cell("th", text("Accepted "), cell("code", text("value"))), cell("th", text("Meaning")))),
    cell("tbody", row(cell("td", text("a")), cell("td", text("b")), cell("td", text("c")))));
  const tree = { type: "root", children: [table] };
  rehypeFocusableTables()(tree);
  const cells = (table as any).children[1].children[0].children;
  assert.deepEqual(cells.map((c: any) => c.properties.dataLabel), ["Key", "Accepted value", "Meaning"]);
  assert.equal((table as any).properties.tabIndex, 0);
});

test("on a phone, docs tables become one stacked card per row labelled from the headings", () => {
  const css = readFileSync("site/src/styles/starlight.css", "utf8");
  const phone = css.slice(css.indexOf("@media (max-width: 40rem)"));
  assert.ok(phone.length > 30, "a phone width rule exists");
  assert.match(phone, /\.sl-markdown-content :is\(table, tbody, tr, td\) \{[^}]*display: block/);
  assert.match(phone, /\.sl-markdown-content thead \{[^}]*display: none/);
  assert.match(phone, /td\[data-label\]::before \{[^}]*content: attr\(data-label\)/);
});
