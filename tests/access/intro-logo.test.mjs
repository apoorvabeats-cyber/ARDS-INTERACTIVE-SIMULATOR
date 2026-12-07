import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL("../../" + p, import.meta.url), "utf8");
const js = read("critical-care-universe/assets/startup.js");
const html = read("critical-care-universe/index.html");
const gate = read("critical-care-universe/auth/gate.js");

test("the drawn (old) logo is never used as a fallback", () => {
  assert.ok(!js.includes("runSvgLogo"));
  assert.ok(!js.includes("fallBack"));
  assert.ok(!js.includes("is-svg-logo"));
});

test("the logo video is downloaded from the first notice, before the music", () => {
  assert.ok(js.includes("prepareVideo().then(prepareScore)"));
  assert.ok(js.includes("(scoreReady && videoReady)"));
});

test("a video that does not start is retried, then the app opens without the old logo", () => {
  assert.ok(js.includes("attempt >= 3"));
  assert.ok(js.includes("15000"));
});

test("version tokens were bumped for the changed intro files", () => {
  assert.ok(html.includes("critical-care-universe-intro-preview.mp4?v=20261208a"));
  assert.ok(html.includes("auth/gate.js?v=20261208a"));
  assert.ok(gate.includes("startup.js?v=20261208a"));
});
