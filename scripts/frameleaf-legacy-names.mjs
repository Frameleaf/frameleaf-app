#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { flatten, stripComments } from "./frameleaf-branding.mjs";

/**
 * Canonical naming guard: all environment variables use FRAMELEAF_* and container CLI commands use
 * frameleaf-admin / frameleaf-healthcheck. Legacy IMMICH_* aliases and immich-admin / immich-healthcheck
 * command aliases are retired.
 *
 * This scan fails on an IMMICH_* variable or an immich-admin / immich-healthcheck command in:
 *
 * - shipped code outside comments (web/src, server/src, packages/cli/src, machine-learning/frameleaf_ml),
 *   which holds the log, error and help messages;
 * - every translation value (i18n/*.json);
 * - the documentation (docs/docs, docs/src), README.md, and the files people install from: the
 *   release Compose files, example.env and docker/README.md, the NAS packages, install.sh and the
 *   restoration worker README.
 *
 * The allowlist below names each exception and why.
 */
const repository = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/** An inherited variable name. `OFFICIAL_IMMICH_TAG` and `PUBLIC_IMMICH_*` are other names. */
export const LEGACY_VARIABLE = /(?<![\w$])IMMICH_[A-Z0-9][A-Z0-9_]*/g;
/** The old admin and healthcheck commands; `x-immich-admin-only` is an API extension key. */
export const LEGACY_COMMAND =
  /(?<![\w./-])immich-(?:admin|healthcheck)(?![\w-])/g;

/**
 * The explicit allowlist. Each entry names the files (or translation keys) it covers, the text it
 * removes before the scan, and why. `anywhere` entries apply to every scanned file.
 */
export const LEGACY_ALLOWLIST = [
  {
    reason:
      "Internal identifier for Frameleaf's canonical offline-import journal SQL; never a source schema restore or operator environment variable",
    files: /^server\/src\/immich-import\/state\.ts$/,
    allow: /\bIMMICH_IMPORT_SCHEMA_SQL\b/g,
  },
];

function allowed(text, { file, key }) {
  let result = text;
  for (const entry of LEGACY_ALLOWLIST) {
    if (!entry.anywhere) {
      if (entry.files && !(file && entry.files.test(file))) continue;
      if (entry.keys && !(key && entry.keys.test(key))) continue;
    }
    const before = result;
    result = result.replaceAll(entry.allow, "");
    if (result !== before) used.add(entry);
  }
  return result;
}

const used = new Set();

/** Every old variable or command in `text`, after the allowlist, with its line. */
export function scanLegacyText(text, context = {}) {
  const hits = [];
  for (const [index, line] of text.split("\n").entries()) {
    const remaining = allowed(line, context);
    for (const pattern of [LEGACY_VARIABLE, LEGACY_COMMAND]) {
      for (const match of remaining.matchAll(pattern)) {
        hits.push({ ...context, line: index + 1, match: match[0] });
      }
    }
  }
  return hits;
}

const tracked = (...paths) =>
  execFileSync("git", ["ls-files", "--", ...paths], {
    cwd: repository,
    encoding: "utf8",
  })
    .split("\n")
    .filter((file) => file && existsSync(path.resolve(repository, file)));

const read = (file) => readFileSync(path.resolve(repository, file), "utf8");

const CODE = /\.(?:svelte|html|[cm]?[jt]sx?|py)$/;
const NOT_SHIPPED =
  /\.(?:spec|test)\.[cm]?[jt]sx?$|^web\/src\/test-data\/|\/__tests__\/|\/test_[^/]*\.py$|\/conftest\.py$/;
const DOC_PAGE = /\.(?:mdx?|tsx?|jsx?|css)$/;

export function findLegacyNameViolations() {
  used.clear();
  const catalogues = tracked("i18n").filter((file) =>
    /^i18n\/[^/]+\.json$/.test(file),
  );
  const code = tracked(
    "web/src",
    "server/src",
    "packages/cli/src",
    "machine-learning/frameleaf_ml",
  ).filter((file) => CODE.test(file) && !NOT_SHIPPED.test(file));
  const text = [
    ...tracked("docs/docs", "docs/src").filter((file) => DOC_PAGE.test(file)),
    "README.md",
    "install.sh",
    "docker/README.md",
    "docker/example.env",
    "docker/docker-compose.yml",
    "docker/docker-compose.rootless.yml",
    "docker/docker-compose.restoration.yml",
    "machine-learning/video-restoration/README.md",
    ...tracked("packaging/nas").filter(
      (file) => !/\.(?:test\.)?c?js$|\.py$|\.json$/.test(file),
    ),
  ];

  return [
    ...catalogues.flatMap((file) =>
      flatten(JSON.parse(read(file))).flatMap(([key, value]) =>
        scanLegacyText(value, { file, key }),
      ),
    ),
    ...code.flatMap((file) =>
      scanLegacyText(stripComments(file, read(file)), { file }),
    ),
    ...text.flatMap((file) => scanLegacyText(read(file), { file })),
  ];
}

/** Allowlist entries that no longer remove anything from the repository. */
export function unusedLegacyAllowlist() {
  findLegacyNameViolations();
  return LEGACY_ALLOWLIST.filter((entry) => !used.has(entry)).map(
    (entry) => entry.reason,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const violations = findLegacyNameViolations();
  for (const { file, key, line, match } of violations) {
    console.log(
      `${file}${key ? ` ${key}` : ""}${line ? `:${line}` : ""}: ${match}`,
    );
  }
  console.log(`${violations.length} legacy name(s)`);
  process.exitCode = violations.length > 0 ? 1 : 0;
}
