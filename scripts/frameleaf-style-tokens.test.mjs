import assert from "node:assert/strict";
import test from "node:test";
import { checkLine, scanFile } from "./frameleaf-style-tokens.mjs";

test("px spacing is flagged, tokens and zero are not", () => {
  assert.equal(checkLine("  padding: 12px 16px;").length, 1);
  assert.equal(checkLine("  margin-inline-start: 6px;").length, 1);
  assert.equal(checkLine("  gap: 0.5px;").length, 1);
  assert.equal(checkLine("  margin-top: -8px;").length, 1);
  assert.equal(checkLine("  margin: 0 -12px;").length, 1);
  assert.deepEqual(checkLine("  gap: var(--fl-space-3);"), []);
  assert.deepEqual(checkLine("  margin: 0px auto;"), []);
  assert.deepEqual(checkLine("  margin: 0;"), []);
  assert.deepEqual(checkLine("  width: 120px; border-radius: 8px;"), []);
  assert.deepEqual(checkLine("  scroll-padding: 0;"), []);
});

test("colour codes are flagged, including token fallbacks", () => {
  assert.equal(checkLine("  color: var(--fl-error, #c23442);").length, 1);
  assert.equal(checkLine("  background: #fff;").length, 1);
  assert.deepEqual(checkLine("  color: var(--fl-danger);"), []);
  assert.deepEqual(checkLine("  content: '&#123;';"), []);
  assert.deepEqual(checkLine("  #fade, #add {"), []);
  assert.deepEqual(checkLine("  a:hover #c0ffee {"), []);
  assert.deepEqual(checkLine("  /* see PR #133 */"), []);
  assert.deepEqual(checkLine("   * see #fade"), []);
  assert.equal(checkLine(".x { color: #fff; } /* #add */").length, 1);
});

test("an allow comment opts a line out", () => {
  assert.deepEqual(checkLine("  margin-top: -1px; /* fl-tokens-allow: hairline overlap */"), []);
});

test("svelte files are checked only inside <style>", () => {
  const text = [
    "<script>",
    "  const fill = '#ff0000';",
    "</script>",
    "<div></div>",
    "<style>",
    "  .a { padding: 10px; }",
    "</style>",
  ].join("\n");
  const found = scanFile("web/src/x.svelte", text, [2, 6]);
  assert.deepEqual(
    found.map((v) => v.line),
    [6],
  );
});

test("token definition files are exempt", () => {
  assert.deepEqual(scanFile("web/src/lib/frameleaf/tokens.css", "--fl-x: #fff;", [1]), []);
});
