#!/usr/bin/env node
// FL-1816: new and changed web styles use the spacing scale (--fl-space-*) and the colour role
// tokens, never literal px gaps or colour codes. Only added lines are checked, so the existing
// sweep backlog does not block unrelated work. A line can opt out with a comment that gives a
// reason, `/* fl-tokens-allow: <reason> */` (a 1px hairline offset, a third-party override).

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repository = resolve(import.meta.dirname, "..");
// The files that define the tokens themselves.
const tokenFiles = new Set([
  "web/src/lib/frameleaf/tokens.css",
  "web/src/lib/frameleaf/look2.css",
  "web/src/lib/frameleaf/base.css",
  "web/src/app.css",
]);
const spacingProperty =
  /^(?:(?:padding|margin)(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?|gap|row-gap|column-gap)$/i;
const nonZeroPx = /(?<![\w.])(?!0+(?:\.0+)?px)\d*\.?\d+px\b/i;
const hex = /(?<![\w&-])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b/i;
const allow = /\/\*\s*fl-tokens-allow:\s*[^\s*][^*]*\*\//;

// Per line of style text: the declaration pieces it holds, as { property, value }. Comments are
// dropped (block-comment state carries across lines), and a value that runs onto later lines keeps
// its property, so `box-shadow:\n  0 2px #000a;` still reads the colour on the second line.
function declarations(lines) {
  const out = [];
  let inComment = false;
  let property = null;
  for (const raw of lines) {
    let code = "";
    for (let i = 0; i < raw.length; i++) {
      if (inComment) {
        if (raw.startsWith("*/", i)) ((inComment = false), i++);
      } else if (raw.startsWith("/*", i)) ((inComment = true), i++);
      else code += raw[i];
    }
    const pieces = [];
    let rest = code;
    while (rest.length > 0) {
      if (property === null) {
        const m = rest.match(/(?:^|[\s;{])([\w-]+)\s*:(?![\w-]*\s*[^;{}]*\{)/);
        if (!m) break;
        property = m[1];
        rest = rest.slice(m.index + m[0].length);
      }
      const stop = rest.search(/[;{}]/);
      pieces.push({
        property,
        value: stop === -1 ? rest : rest.slice(0, stop),
      });
      if (stop === -1) break;
      property = null;
      rest = rest.slice(stop + 1);
    }
    out.push(pieces);
  }
  return out;
}

function problemsIn(pieces) {
  const problems = [];
  for (const { property, value } of pieces) {
    if (spacingProperty.test(property) && nonZeroPx.test(value)) {
      problems.push(`${property} uses px; use var(--fl-space-*)`);
    }
    // `url(#id)` names an SVG resource, not a colour.
    if (hex.test(value.replace(/url\([^)]*\)/gi, ""))) {
      problems.push("colour code; use a colour role token");
    }
  }
  return problems;
}

export function checkLine(line) {
  return line.match(allow) ? [] : problemsIn(declarations([line])[0]);
}

// Line numbers (1-based) that sit inside a <style> block of a .svelte file.
function styleLines(text) {
  const lines = new Set();
  let inside = false;
  for (const [index, line] of text.split("\n").entries()) {
    if (/<style[\s>]/.test(line)) inside = true;
    if (inside) lines.add(index + 1);
    if (/<\/style>/.test(line)) inside = false;
  }
  return lines;
}

export function scanFile(file, text, changedLines) {
  if (tokenFiles.has(file)) return [];
  const all = text.split("\n");
  const inStyle = file.endsWith(".svelte") ? styleLines(text) : null;
  // Outside <style> a .svelte line is markup or script: blank it so it parses as nothing.
  const pieces = declarations(
    all.map((line, i) => (!inStyle || inStyle.has(i + 1) ? line : "")),
  );
  const violations = [];
  for (const number of changedLines) {
    if (inStyle && !inStyle.has(number)) continue;
    if (allow.test(all[number - 1] ?? "")) continue;
    for (const message of problemsIn(pieces[number - 1] ?? [])) {
      violations.push({ file, line: number, message });
    }
  }
  return violations;
}

// Added line numbers per web style file between base and the working tree.
export function changedLines(base, root = repository) {
  const diff = execFileSync(
    "git",
    [
      "diff",
      "--unified=0",
      "--no-color",
      base,
      "--",
      "web/src/*.svelte",
      "web/src/*.css",
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const files = new Map();
  let current = null;
  for (const line of diff.split("\n")) {
    const file = line.match(/^\+\+\+ b\/(.+)$/);
    if (file) {
      current = [];
      files.set(file[1], current);
      continue;
    }
    if (line.startsWith("+++ ")) current = null;
    const hunk = line.match(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/);
    if (hunk && current) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      for (let n = start; n < start + count; n++) current.push(n);
    }
  }
  return files;
}

function defaultBase(root) {
  // A pull_request checkout is a merge commit whose first parent is the base branch tip.
  if (process.env.GITHUB_BASE_REF) return "HEAD^1";
  return execFileSync("git", ["merge-base", "origin/main", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const base = process.argv[2] ?? defaultBase(repository);
  const violations = [];
  for (const [file, lines] of changedLines(base)) {
    const path = resolve(repository, file);
    if (!existsSync(path)) continue;
    violations.push(...scanFile(file, readFileSync(path, "utf8"), lines));
  }
  for (const { file, line, message } of violations) {
    console.error(`${file}:${line}: ${message}`);
  }
  if (violations.length > 0) {
    console.error(
      "\nSpacing scale: 4 8 12 16 20 24 32 40 48 64 = --fl-space-1..16. Colours: --fl-text, --fl-muted, --fl-border, --fl-canvas, --fl-panel, --fl-raised, --fl-accent, --fl-warning, --fl-danger (FL-1816).",
    );
    process.exit(1);
  }
}
