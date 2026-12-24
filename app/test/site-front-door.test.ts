// What a search engine, a link preview and a visitor on a slow line get before
// the app runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const html = read("index.html");
const site = `${JSON.parse(read("../package.json")).homepage as string}/`;

/** The content of the meta tag named or propertied `key`. */
function meta(key: string): string | undefined {
  const tag = [...html.matchAll(/<meta\b[^>]*>/g)]
    .map(([match]) => match)
    .find((match) => new RegExp(`(?:name|property)="${key}"`).test(match));
  return tag?.match(/content="([^"]*)"/)?.[1];
}

test("the page says what it is, where it lives and how a shared link looks", () => {
  assert.match(html, /<title>AGI IS HERE — Sierra-style adventure games<\/title>/);
  assert.match(meta("description") ?? "", /Sierra-style adventure games/);
  assert.match(html, new RegExp(`<link rel="canonical" href="${site}"`));
  assert.equal(meta("og:url"), site);
  assert.equal(meta("og:type"), "website");
  assert.equal(meta("og:title"), "AGI IS HERE — Sierra-style adventure games");
  assert.equal(meta("og:description"), meta("description"));
  assert.equal(meta("twitter:card"), "summary_large_image");
  assert.ok(meta("og:image:alt"));
  // The page speaks for the project; the publisher has a link in the app's header.
  assert.doesNotMatch(html, /\bMonotio\b/);
});

test("the preview card is a 1200 by 630 picture served by the site", () => {
  const image = meta("og:image") ?? "";
  assert.ok(image.startsWith(site), image);
  const png = readFileSync(new URL(`../public/${image.slice(site.length)}`, import.meta.url));
  assert.equal(png.readUInt32BE(16), 1200);
  assert.equal(png.readUInt32BE(20), 630);
  assert.equal(meta("og:image:width"), "1200");
  assert.equal(meta("og:image:height"), "630");
});

test("crawlers are let in and pointed at the one page", () => {
  assert.equal(read("public/robots.txt"), `User-agent: *\nAllow: /\nSitemap: ${site}sitemap.xml\n`);
  assert.match(read("public/sitemap.xml"), new RegExp(`<loc>${site}</loc>`));
});

test("the page reads as three plain sentences before the app loads", () => {
  const mount = html.match(/<div id="app">([\s\S]*?)<\/div>/)?.[1] ?? "";
  const text = mount
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  assert.equal(text.match(/[.!?](?= |$)/g)?.length, 3, text);
  assert.match(text, /Sierra-style adventure games/);
});

test("a wrong address keeps status 404 and shows the site's own page with one link home", () => {
  const config = JSON.parse(read("staticwebapp.config.json")) as {
    responseOverrides?: Record<string, Record<string, unknown>>;
    navigationFallback?: unknown;
  };
  // A rewrite with no statusCode keeps the 404 the host was about to send.
  assert.deepEqual(config.responseOverrides, { "404": { rewrite: "/404.html" } });
  assert.equal(config.navigationFallback, undefined);
  const page = read("public/404.html");
  assert.match(page, /<title>Page not found \| AGI IS HERE<\/title>/);
  assert.deepEqual(
    [...page.matchAll(/<a\b[^>]*href="([^"]*)"/g)].map((match) => match[1]),
    ["/"],
  );
  // The host's policy allows no scripts from the page itself.
  assert.doesNotMatch(page, /<script\b/);
});
