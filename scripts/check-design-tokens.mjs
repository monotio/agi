#!/usr/bin/env node
// Design-token enforcement: app chrome takes colours, font sizes and radii from
// app/src/styles/tokens.css. This counts raw values in every file that can
// style the page: stylesheets, whole Vue components (their styles, inline
// `style` attributes and the colours their scripts hand a canvas), the app's
// TypeScript (inline style strings, canvas `fillStyle`/`strokeStyle`) and its
// HTML entry pages, and fails on any raw value. Canvas code reads tokens from
// the computed style, or the AGI palette (app/src/render/palette.ts) when the
// colour is a game colour.
// An HTML page paints before tokens.css loads, so it may give a token a
// fallback, `var(--surface-0, #070b0d)`, only with the token's own value.
// It also refuses a scoped `:global(.a) .b`: Vue compiles that selector to the
// bare `.a`, so the rule styles the ancestor instead of `.b`.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const TOKENS_FILE = "app/src/styles/tokens.css";

if (process.argv.includes("--update")) {
  console.error("The design-token baseline is retired; replace raw values with tokens.");
  process.exit(1);
}

const RULES = [
  ["raw colour", /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(\s*\d/g],
  ["raw font size", /font(?:-size)?\s*:[^;{}]*?\b\d+(?:\.\d+)?(?:px|rem|em)\b/g],
  ["raw radius", /border(?:-[a-z]+)*-radius\s*:\s*[^;{}]*?\b[1-9]\d*(?:\.\d+)?px\b/g],
];

/** A Vue component's <style> blocks. */
const vueStyles = (text) =>
  [...text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n");

/** Only the line breaks of `text`, so what follows a removal keeps its line number. */
const lineBreaks = (text) => text.replace(/[^\n]+/g, "");

/** `text` with `pattern` removed until none is left: a removal can join two halves into a new match. */
const removeAll = (text, pattern) => {
  let before;
  do {
    before = text;
    text = text.replace(pattern, lineBreaks);
  } while (text !== before);
  return text;
};

/** Block, HTML and line comments out; a `//` counts only after whitespace or punctuation (not `https://`). */
const uncommented = (text) =>
  removeAll(removeAll(text, /\/\*[\s\S]*?\*\//g), /<!--[\s\S]*?-->/g).replace(
    /(^|[\s;{}(),])\/\/.*$/gm,
    "$1",
  );

/** Each token's value as tokens.css declares it first. */
function tokenValues() {
  const values = {};
  const css = readFileSync(join(root, TOKENS_FILE), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const [, name, value] of css.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g))
    values[name] ??= value.trim();
  return values;
}

/** An HTML page's `var(--token, fallback)` whose fallback is the token's own value, reduced to the token. */
function withoutTokenFallbacks(text, values) {
  return text.replace(
    /var\(\s*(--[\w-]+)\s*,\s*([^()]*(?:\([^()]*\))?[^()]*)\)/g,
    (all, name, fallback) =>
      values[name] !== undefined && values[name] === fallback.trim()
        ? `var(${name})${lineBreaks(all)}`
        : all,
  );
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (/\.(vue|css|ts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(path);
  }
  return out;
}

/** The HTML entry pages beside app/src (index.html and the harnesses). */
const htmlPages = () =>
  readdirSync(join(root, "app"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".html"))
    .map((entry) => join(root, "app", entry.name));

/** A `:global(...)` with more selector after it, which Vue drops. */
const GLOBAL_PREFIX = /:global\([^()]*\)(?!\s*[,{])[^,{]*/g;

const failures = [];
const globalPrefixes = [];
const legacyCustomProperties = [];
const tokens = tokenValues();
for (const path of [...walk(join(root, "app/src")), ...htmlPages()]) {
  const rel = relative(root, path);
  const raw = readFileSync(path, "utf8");
  for (const hit of new Set(uncommented(raw).match(/--ui-[\w-]+/g) ?? []))
    legacyCustomProperties.push(`${rel}: ${hit}`);
  if (rel === TOKENS_FILE) continue;
  if (rel.endsWith(".vue"))
    for (const hit of uncommented(vueStyles(raw)).match(GLOBAL_PREFIX) ?? [])
      globalPrefixes.push(`${rel}: ${hit.trim()}`);
  const text = rel.endsWith(".html")
    ? withoutTokenFallbacks(uncommented(raw), tokens)
    : uncommented(raw);
  for (const [label, pattern] of RULES)
    for (const { 0: hit, index } of text.matchAll(pattern)) {
      const line = text.slice(0, index).split("\n").length;
      const token = Object.keys(tokens).find((name) => tokens[name] === hit);
      failures.push(`${rel}:${line}: ${label} ${hit}${token ? `, which is var(${token})` : ""}`);
    }
}

if (legacyCustomProperties.length) {
  console.error("Legacy --ui-* custom properties are retired; use the design tokens directly:");
  for (const line of legacyCustomProperties) console.error(`  ${line}`);
  process.exit(1);
}

if (globalPrefixes.length) {
  console.error(
    "Scoped `:global(.a) .b` compiles to the bare `.a`; write `.a .b` (scoped) or `:global(.a .b)`:",
  );
  for (const line of globalPrefixes) console.error(`  ${line}`);
  process.exit(1);
}

if (failures.length) {
  console.error(`Raw style values. Use a token from ${TOKENS_FILE}, such as var(--text-sm):`);
  for (const line of failures) console.error(`  ${line}`);
  process.exit(1);
}
