// brand-tokens.test.ts -- the design tokens in .pHive/brand/design-tokens.json are the source of
// truth for the `minerva report --html` stylesheet and the Pages landing page. This test wires them
// together: the stylesheet must carry every colour token, and every text pair must stay readable.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { REPORT_CSS } from "./report.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tokens = JSON.parse(readFileSync(join(root, ".pHive/brand/design-tokens.json"), "utf8")) as {
  color: Record<"light" | "dark" | "brand", Record<string, { $value: string; $extensions?: { minerva?: { surface?: string } } }>>;
};
const siteOnly = (name: "light" | "dark", key: string) => tokens.color[name][key]?.$extensions?.minerva?.surface === "site";
const theme = (name: "light" | "dark" | "brand") => Object.fromEntries(Object.entries(tokens.color[name]).map(([k, v]) => [k, v.$value]));

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

// Split the stylesheet into its light block (the :root rule) and its dark block (the media query).
const darkStart = REPORT_CSS.indexOf("@media (prefers-color-scheme:dark)");
const cssFor = { light: REPORT_CSS.slice(0, darkStart), dark: REPORT_CSS.slice(darkStart, REPORT_CSS.indexOf("\n", darkStart)) };

for (const name of ["light", "dark"] as const) {
  test(`report stylesheet carries every ${name} colour token`, () => {
    for (const [key, value] of Object.entries(theme(name))) {
      if (siteOnly(name, key)) continue;
      assert.ok(cssFor[name].includes(`--mn-${key}:${value}`), `${name} --mn-${key} should be ${value}`);
    }
  });

  test(`${name} text pairs meet WCAG AA (4.5:1)`, () => {
    const c = theme(name);
    for (const bg of ["bg", "surface", "surface-2"]) {
      for (const fg of ["text", "muted", "accent"]) assert.ok(contrast(c[fg]!, c[bg]!) >= 4.5, `${name} ${fg} on ${bg}`);
    }
    for (const status of ["needs", "stuck", "ok", "progress", "off"]) {
      assert.ok(contrast(c[`${status}-fg`]!, c[`${status}-bg`]!) >= 4.5, `${name} ${status} badge`);
      assert.ok(contrast(c[`${status}-fg`]!, c.surface!) >= 4.5, `${name} ${status} on surface`);
    }
    for (const bg of ["bg", "surface"]) assert.ok(contrast(c["line-strong"]!, c[bg]!) >= 3, `${name} component border on ${bg} (3:1)`);
  });
}

test("the Pages landing page carries the site tokens", () => {
  const html = readFileSync(join(root, "site/index.html"), "utf8").toLowerCase();
  const split = html.indexOf("@media (prefers-color-scheme:light)");
  const part = { dark: html.slice(0, split), light: html.slice(split, html.indexOf("</style>")) };
  for (const name of ["light", "dark"] as const) {
    const c = theme(name);
    for (const key of ["bg", "surface", "surface-2", "text", "muted", "accent", "line-strong", "card-line", "needs-fg", "needs-bg", "ok-fg", "ok-bg"]) {
      assert.ok(part[name].includes(`--${key}:${c[key]!.toLowerCase()}`), `${name} --${key} should be ${c[key]} in site/index.html`);
    }
    assert.ok(contrast(c["card-line"]!, c.bg!) >= 3, `${name} card-line on bg`);
  }
});

test("the shipped logo is the design system's mark", () => {
  const svg = readFileSync(join(root, "assets/icon.svg"), "utf8");
  const brand = theme("brand");
  for (const hex of [brand.midnight!, brand.ivory!, brand.laurel!]) {
    assert.ok(svg.toUpperCase().includes(hex.toUpperCase()), `assets/icon.svg should use ${hex}`);
  }
  for (const f of ["favicon.ico", "favicon-16.png", "favicon-32.png", "apple-touch-icon.png"]) assert.ok(existsSync(join(root, "assets", f)), f);
});
