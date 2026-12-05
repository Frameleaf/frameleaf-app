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
  assert.deepEqual(
    checkLine("  margin-top: -1px; /* fl-tokens-allow: hairline overlap */"),
    [],
  );
});

test("an allow comment needs a reason", () => {
  assert.equal(checkLine("  padding: 12px; /* fl-tokens-allow */").length, 1);
  assert.equal(
    checkLine("  content: 'fl-tokens-allow'; padding: 12px;").length,
    1,
  );
});

test("universal selectors and url fragments", () => {
  assert.equal(checkLine("* { margin: 12px; color: #fff; }").length, 2);
  assert.deepEqual(checkLine("  filter: url(#fade);"), []);
  assert.equal(checkLine("  fill: url(#a) #fff;").length, 1);
});

test("comments and declarations carry across lines", () => {
  const text = [
    "/*",
    "  padding: 12px;",
    "*/ .a { gap: 6px; }",
    ".b {",
    "  box-shadow:",
    "    0 30px 120px #000a;",
    "}",
  ].join("\n");
  const found = scanFile("web/src/x.css", text, [2, 3, 6]);
  assert.deepEqual(
    found.map((v) => [v.line, v.message.split(" ")[0]]),
    [
      [3, "gap"],
      [6, "colour"],
    ],
  );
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
  assert.deepEqual(
    scanFile("web/src/lib/frameleaf/tokens.css", "--fl-x: #fff;", [1]),
    [],
  );
});
