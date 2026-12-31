#!/usr/bin/env node
// Canonical Frameleaf delivery contracts. Importing this module performs no I/O.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const REPOSITORY = "Frameleaf/frameleaf-app";
const SOURCE = `https://github.com/${REPOSITORY}`;
const MAIN = "main";
const PRERELEASE_SUFFIX = /-(?:alpha|beta|rc)\.\d+$/;
const isPrereleaseVersion = (value) => PRERELEASE_SUFFIX.test(String(value));
function releaseChannel(env = process.env) {
  const channel = (env.RELEASE_CHANNEL || "stable").trim();
  assert(
    channel === "stable" || channel === "beta",
    "Unsupported release channel",
  );
  return channel;
}
function assertChannelVersion(version, channel = "stable") {
  assert(
    /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/.test(version),
    "Unsupported base version",
  );
  if (channel === "beta") {
    assert(
      isPrereleaseVersion(version),
      "Beta releases require a prerelease version such as 2.0.0-beta.1 or 2.0.0-rc.1",
    );
  } else {
    assert(
      !isPrereleaseVersion(version),
      "Production releases require a stable version without a prerelease suffix; use Deploy beta for prereleases",
    );
  }
}
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const SHA = /^[a-f0-9]{40}$/;
const INDEX_TYPES = new Set([
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
]);
const IMAGE_TYPES = new Set([
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
]);
const VARIANTS = Object.freeze(
  [
    {
      image: "frameleaf-server",
      suffix: "",
      device: "cpu",
      platforms: ["linux/amd64", "linux/arm64"],
      target: "prod",
      context: ".",
      dockerfile: "server/Dockerfile",
    },
    {
      image: "frameleaf-machine-learning",
      suffix: "",
      device: "cpu",
      platforms: ["linux/amd64", "linux/arm64"],
      target: "prod",
    },
    {
      image: "frameleaf-machine-learning",
      suffix: "-cuda",
      device: "cuda",
      // FL-997: Deploy builds CUDA for arm64 too (Grace and other arm64 NVIDIA servers).
      platforms: ["linux/amd64", "linux/arm64"],
      target: "prod",
    },
    {
      image: "frameleaf-machine-learning",
      suffix: "-openvino",
      device: "openvino",
      platforms: ["linux/amd64"],
      target: "prod",
    },
    {
      image: "frameleaf-machine-learning",
      suffix: "-rocm",
      device: "rocm",
      platforms: ["linux/amd64"],
      target: "prod",
    },
  ].map((v) =>
    Object.freeze({
      context: "machine-learning",
      dockerfile: "machine-learning/Dockerfile",
      ...v,
    }),
  ),
);
const INSTALL_FILES = [
  "docker-compose.yml",
  "docker-compose.rootless.yml",
  "docker-compose.ml-isolated.yml",
  "example.env",
  "hwaccel.ml.yml",
  "hwaccel.transcoding.yml",
];
// Every asset Frameleaf Manager downloads before it reviews an install or update (manager/src/releases.ts).
const MANAGER_ASSETS = Object.freeze([
  ...INSTALL_FILES,
  "nas-manifest.json",
  "release-manifest.json",
  "SHA256SUMS",
]);
// FL-191: Frameleaf images a release depends on besides the versioned server/ML variants. They are
// published separately (Postgres Image and CLI Build dispatches), so promotion proves each exists
// and the bundle pins the database by digest.
const DEPENDENCY_IMAGES = Object.freeze([
  "frameleaf-postgres",
  "frameleaf-cli",
]);
// Referenced by the installation documentation rather than the Compose files.
const REQUIRED_TOOL_IMAGES = Object.freeze([
  "ghcr.io/frameleaf/frameleaf-cli:latest",
]);
// Only the server and ML variants follow the release version; their candidates are verified above.
const RELEASE_MANAGED_IMAGE =
  /^ghcr\.io\/frameleaf\/(?:frameleaf-server|frameleaf-machine-learning):\$\{FRAMELEAF_VERSION:-latest\}$/;
const OWNED_IMAGE =
  /^ghcr\.io\/frameleaf\/([a-z0-9-]+)(?::([A-Za-z0-9_][A-Za-z0-9_.-]{0,127}))?(?:@(sha256:[a-f0-9]{64}))?$/;
const hash = (bytes) =>
  `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`;
function installImageReferences(text) {
  return [...text.matchAll(/^\s*image:\s*["']?([^\s"'#]+)/gm)].map(
    (match) => match[1],
  );
}
// Every image an installation pulls must exist before its bundle is promoted. Returns the verified
// digest of each owned dependency reference, keyed by the reference as written.
async function verifyDependencyImages(registry, root) {
  const references = new Set(REQUIRED_TOOL_IMAGES);
  for (const name of INSTALL_FILES.filter((file) => file.endsWith(".yml")))
    for (const reference of installImageReferences(
      await fs.readFile(path.join(root, "docker", name), "utf8"),
    ))
      references.add(reference);
  const resolved = new Map();
  for (const reference of references) {
    assert(
      !/immich-app/.test(reference),
      `${reference}: installations must not pull upstream images`,
    );
    if (RELEASE_MANAGED_IMAGE.test(reference)) continue;
    assert(
      !reference.includes("${"),
      `${reference}: only the Frameleaf server and ML images may follow the release version`,
    );
    const owned = reference.match(OWNED_IMAGE);
    if (!owned) {
      assert.match(
        reference,
        /@sha256:[a-f0-9]{64}$/,
        `${reference}: third-party installation images must be digest-pinned`,
      );
      continue;
    }
    const [, image, tag, pinned] = owned;
    assert(
      DEPENDENCY_IMAGES.includes(image),
      `${reference}: not a known Frameleaf dependency image`,
    );
    assert(tag || pinned, `${reference}: needs a tag or digest`);
    let found;
    try {
      // Anonymous, as an installation pulls it: the job token could also read a private package.
      found = await registry.read(image, tag ?? pinned, "manifests", {
        anonymous: true,
      });
    } catch (error) {
      if ([401, 403].includes(error.status))
        throw new Error(
          `${reference} is not public (anonymous registry status ${error.status}). Make the package public before promoting a release.`,
        );
      if (error.status === 404)
        throw new Error(
          `${reference} is not published (registry status 404). Publish it with its workflow's manual dispatch before promoting a release.`,
        );
      // Integrity failures (digest mismatches) are not transient; report them as they are.
      if (error.code === "ERR_ASSERTION") throw error;
      throw new Error(
        `Transient registry failure reading ${reference} (${error.status ? `status ${error.status}` : error.message}); promotion stopped, retry the release job.`,
      );
    }
    if (pinned)
      assert.equal(
        found.digest,
        pinned,
        `${reference}: tag no longer resolves to the pinned digest`,
      );
    resolved.set(reference, found.digest);
  }
  return resolved;
}
const imageName = (spec) => `ghcr.io/frameleaf/${spec.image}`;
const commitTag = (sha, spec) => `commit-${sha}${spec.suffix}`;
function variant(image, suffix = "") {
  const found = VARIANTS.find((v) => v.image === image && v.suffix === suffix);
  assert(found, "Unsupported Frameleaf image/variant");
  return found;
}
function validateBuildInput(env) {
  const spec = variant(env.IMAGE, env.SUFFIX);
  assert(SHA.test(env.SOURCE_SHA), "Invalid source SHA");
  assert.equal(
    env.SOURCE_SHA,
    env.GITHUB_SHA,
    "Build SHA differs from event SHA",
  );
  assert.equal(env.GITHUB_REPOSITORY, REPOSITORY, "Wrong build repository");
  assert.equal(env.GITHUB_REF, `refs/heads/${MAIN}`, "Wrong build branch");
  assert(
    // FL-1683: Forgejo reports `workflow_call` inside the reusable build workflow that Deploy calls.
    ["push", "workflow_dispatch"].includes(buildEvent(env)),
    "Unsupported build event",
  );
  for (const [key, expected] of Object.entries({
    DEVICE: spec.device,
    PLATFORMS: spec.platforms.join(","),
    TARGET: spec.target,
    CONTEXT: spec.context,
    DOCKERFILE: spec.dockerfile,
  })) {
    assert.equal(env[key], expected, `Invalid ${key} for image variant`);
  }
  return spec.platforms.map((platform) => ({
    platform,
    architecture: platform.split("/")[1],
    runner: platform === "linux/amd64" ? "ubuntu-24.04" : "ubuntu-24.04-arm",
  }));
}
function validateIndex(index, spec, sha) {
  assert(SHA.test(sha), "Invalid source SHA");
  assert(
    INDEX_TYPES.has(index.mediaType) && index.schemaVersion === 2,
    "Expected an OCI/Docker image index",
  );
  assert.equal(
    index.annotations?.["org.opencontainers.image.source"],
    SOURCE,
    "Wrong index source repository",
  );
  assert.equal(
    index.annotations?.["org.opencontainers.image.revision"],
    sha,
    "Wrong index source revision",
  );
  assert.equal(
    index.annotations?.["org.frameleaf.build.variant"],
    spec.device + spec.suffix,
    "Wrong index variant",
  );
  assert(
    Array.isArray(index.manifests) &&
      index.manifests.length > 0 &&
      index.manifests.length <= 24,
    "Invalid image index size",
  );
  const platforms = new Map();
  const attestations = [];
  for (const item of index.manifests) {
    assert(
      DIGEST.test(item.digest) &&
        Number.isSafeInteger(item.size) &&
        item.size > 0 &&
        item.size <= 16 * 1024 * 1024,
      "Invalid manifest descriptor",
    );
    assert(IMAGE_TYPES.has(item.mediaType), "Unsupported nested manifest type");
    const platform = `${item.platform?.os}/${item.platform?.architecture}`;
    if (platform === "unknown/unknown") {
      assert.equal(
        item.annotations?.["vnd.docker.reference.type"],
        "attestation-manifest",
        "Unknown platform is not an attestation",
      );
      attestations.push(item);
      continue;
    }
    assert(spec.platforms.includes(platform), "Unexpected platform");
    assert(!platforms.has(platform), "Duplicate platform");
    assert(
      !item.platform.variant ||
        (platform === "linux/arm64" && item.platform.variant === "v8"),
      "Unsupported architecture variant",
    );
    platforms.set(platform, item);
  }
  assert.deepEqual(
    [...platforms.keys()].sort(),
    [...spec.platforms].sort(),
    "Missing required platform",
  );
  const digests = new Set([...platforms.values()].map((p) => p.digest));
  for (const attestation of attestations)
    assert(
      digests.has(attestation.annotations["vnd.docker.reference.digest"]),
      "Orphan attestation",
    );
  return platforms;
}
function validateImageConfig(config, spec, sha) {
  const labels = config.config?.Labels;
  assert.equal(
    labels?.["org.opencontainers.image.source"],
    SOURCE,
    "Wrong image source repository",
  );
  assert.equal(
    labels?.["org.opencontainers.image.revision"],
    sha,
    "Wrong image source revision",
  );
  assert.equal(
    labels?.["org.frameleaf.build.variant"],
    spec.device + spec.suffix,
    "Wrong image variant",
  );
}
function trustedRun(run, sha, workflow = ".github/workflows/docker.yml") {
  return (
    run?.head_sha === sha &&
    run.head_branch === MAIN &&
    run.head_repository?.full_name === REPOSITORY &&
    ["push", "workflow_dispatch"].includes(run.event) &&
    run.status === "completed" &&
    run.conclusion === "success" &&
    run.path === workflow
  );
}
// FL-24: Docker publication does not establish application qualification. The Test workflow must
// complete every non-mobile lane, including each native E2E matrix member, on the same source.
const REQUIRED_TEST_JOBS = Object.freeze([
  "Scripts unit tests",
  "Test & Lint Server",
  "Server Lane (format-types)",
  "Server Lane (lint)",
  "Server Lane (unit-1)",
  "Server Lane (unit-2)",
  "Server Lane (unit-3)",
  "Server Lane (runtime)",
  "Unit Test CLI",
  "Unit Test CLI (Windows)",
  "Lint Web",
  "Lint Web Half (components)",
  "Lint Web Half (rest)",
  "Test Web",
  "Web Lane (format-build)",
  "Web Lane (check)",
  "Web Lane (unit-1)",
  "Web Lane (unit-2)",
  "Web Lane (unit-3)",
  "Test i18n",
  "End-to-End Lint",
  "Medium Test Image",
  "Medium Core Shard (1)",
  "Medium Core Shard (2)",
  "Medium Core Shard (3)",
  "Medium Core Shard (4)",
  "Medium Core Shard (5)",
  "Medium Core Shard (6)",
  "Medium Scale Shard (1)",
  "Medium Scale Shard (2)",
  "Medium Scale Shard (3)",
  "Medium Scale Shard (4)",
  "Medium Scale Shard (5)",
  "Medium Scale Shard (6)",
  "Medium Tests (Server)",
  "Medium Scale Tests (Server)",
  "End-to-End Tests (Server & CLI) (ubuntu-24.04, api-1)",
  "End-to-End Tests (Server & CLI) (ubuntu-24.04, api-2)",
  "End-to-End Tests (Server & CLI) (ubuntu-24.04, api-3)",
  "End-to-End Tests (Server & CLI) (ubuntu-24.04, api-4)",
  "End-to-End Tests (Server & CLI) (ubuntu-24.04, maintenance)",
  "End-to-End Tests (Server & CLI) (ubuntu-24.04, transport)",
  "End-to-End Tests (Server & CLI) (ubuntu-24.04, buddy)",
  "End-to-End Tests (Server & CLI) (ubuntu-24.04, cloud)",
  "End-to-End Tests (Server & CLI) (ubuntu-24.04, accounting)",
  "End-to-End Tests (Server & CLI) (ubuntu-24.04-arm, api-1)",
  "End-to-End Tests (Server & CLI) (ubuntu-24.04-arm, api-2)",
  "End-to-End Tests (Server & CLI) (ubuntu-24.04-arm, api-3)",
  "End-to-End Tests (Server & CLI) (ubuntu-24.04-arm, api-4)",
  "End-to-End Tests (Server & CLI) (ubuntu-24.04-arm, maintenance)",
  "End-to-End Tests (Server & CLI) (ubuntu-24.04-arm, transport)",
  "End-to-End Tests (Server & CLI) (ubuntu-24.04-arm, cloud)",
  "End-to-End Tests (Server & CLI) (ubuntu-24.04-arm, accounting)",
  "End-to-End Image (ubuntu-24.04)",
  "End-to-End Image (ubuntu-24.04-arm)",
  "End-to-End Tests (Web) (ubuntu-24.04, 1)",
  "End-to-End Tests (Web) (ubuntu-24.04, 2)",
  "End-to-End Tests (Web) (ubuntu-24.04, 3)",
  "End-to-End Tests (Web) (ubuntu-24.04, ui-1)",
  "End-to-End Tests (Web) (ubuntu-24.04, ui-2)",
  "End-to-End Tests (Web) (ubuntu-24.04, maintenance)",
  "End-to-End Tests (Web) (ubuntu-24.04, icloud)",
  "End-to-End Tests (Web) (ubuntu-24.04-arm, 1)",
  "End-to-End Tests (Web) (ubuntu-24.04-arm, 2)",
  "End-to-End Tests (Web) (ubuntu-24.04-arm, 3)",
  "End-to-End Tests (Web) (ubuntu-24.04-arm, ui-1)",
  "End-to-End Tests (Web) (ubuntu-24.04-arm, ui-2)",
  "End-to-End Tests (Web) (ubuntu-24.04-arm, maintenance)",
  "End-to-End Tests (Web) (ubuntu-24.04-arm, icloud)",
  "End-to-End Tests Success",
  "Unit Test ML",
  "Test Home Assistant integration",
  ".github Files Formatting",
  "ShellCheck",
  "OpenAPI Clients",
  "SQL Schema Checks",
]);
async function requireTestQualification(sha, request = ci, expected) {
  assert(SHA.test(sha), "Test qualification: invalid source SHA");
  const latestRun = async () => {
    // Do not filter to success: a newer failed/running run must never fall back to an older green run.
    const response = await request(
      `actions/workflows/test.yml/runs?head_sha=${sha}&per_page=100`,
    );
    const runs = response.workflow_runs;
    assert(
      Array.isArray(runs) && runs.length > 0,
      "Test qualification: missing run",
    );
    assert(
      Number.isSafeInteger(response.total_count) &&
        response.total_count === runs.length,
      "Test qualification: incomplete runs response",
    );
    assert(
      runs.every(
        (run) =>
          Number.isSafeInteger(run.id) &&
          run.id > 0 &&
          Number.isFinite(Date.parse(run.updated_at)),
      ),
      "Test qualification: invalid run identity",
    );
    // FL-1733: only a dispatched candidate runs the Arm e2e lanes. An x86-only push run of this commit,
    // even one that finishes later, neither qualifies it nor retires the candidate's evidence.
    const candidates = runs.filter((run) => run.event === "workflow_dispatch");
    assert(
      candidates.length > 0,
      "Test qualification: no dispatched release-candidate run for this commit",
    );
    // A rerun of an older run ID can be newer evidence than a later-created run.
    const run = [...candidates].sort(
      (a, b) =>
        Date.parse(b.updated_at) - Date.parse(a.updated_at) || b.id - a.id,
    )[0];
    assert(
      trustedRun(run, sha, ".github/workflows/test.yml") &&
        Number.isSafeInteger(run.run_attempt) &&
        run.run_attempt > 0,
      "Test qualification: latest same-SHA run is not trusted and successful",
    );
    return run;
  };
  const run = await latestRun();
  // FL-1964: GitHub answers 502 when one page asks for 100 jobs of a ~80-job run, so read 50 at a time.
  const result = { jobs: [], total_count: undefined };
  for (let page = 1; page <= 10; page++) {
    const batch = await request(
      `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=50&page=${page}`,
    );
    assert(
      Array.isArray(batch.jobs) &&
        Number.isSafeInteger(batch.total_count) &&
        (result.total_count === undefined ||
          batch.total_count === result.total_count),
      "Test qualification: incomplete jobs response",
    );
    result.total_count = batch.total_count;
    result.jobs.push(...batch.jobs);
    if (batch.jobs.length < 50) break;
  }
  // Fail closed if a response is incomplete instead of certifying a partial list.
  assert(
    result.total_count === result.jobs.length,
    "Test qualification: incomplete jobs response",
  );
  const required = onForgejo()
    ? REQUIRED_TEST_JOBS.filter((name) => !NO_FORGEJO_RUNNER.has(name))
    : REQUIRED_TEST_JOBS;
  const jobs = required.map((name) => {
    const matches = result.jobs.filter((job) => job.name === name);
    assert.equal(
      matches.length,
      1,
      `Test qualification: missing or duplicate ${name}`,
    );
    const job = matches[0];
    assert(
      Number.isSafeInteger(job.id) &&
        job.id > 0 &&
        job.run_id === run.id &&
        job.head_sha === sha &&
        job.head_branch === MAIN &&
        job.workflow_name === "Test" &&
        job.status === "completed" &&
        job.conclusion === "success" &&
        // GitHub's attempt-specific endpoint is authoritative; reject mismatched attempt metadata if supplied.
        (job.run_attempt === undefined || job.run_attempt === run.run_attempt),
      `Test qualification: ${name} is not successful same-SHA attempt evidence`,
    );
    return { id: job.id, name };
  });
  assert.equal(
    new Set(jobs.map((job) => job.id)).size,
    jobs.length,
    "Test qualification: duplicate job identity",
  );
  // A rerun begun while fetching jobs retires this evidence, even if its previous attempt was green.
  const current = await request(`actions/runs/${run.id}`);
  assert(
    trustedRun(current, sha, ".github/workflows/test.yml") &&
      current.id === run.id &&
      current.run_attempt === run.run_attempt,
    "Test qualification: run changed during validation",
  );
  const latest = await latestRun();
  assert(
    latest.id === run.id && latest.run_attempt === run.run_attempt,
    "Test qualification: latest run changed during validation",
  );
  const evidence = { runId: run.id, attempt: run.run_attempt, jobs };
  if (expected)
    assert.deepEqual(
      evidence,
      expected,
      "Test qualification changed before promotion",
    );
  return evidence;
}
// GitHub's generated notes otherwise compare from the newest release of any kind, which can be a
// manager-v* release. The previous app release is the highest published frameleaf-v* below this one.
function previousReleaseTag(tag, releases, { includePrerelease = false } = {}) {
  const parse = (value) => {
    const match = /^frameleaf-v(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(value);
    return match && [...match.slice(1, 4).map(Number), match[4]];
  };
  const compare = (a, b) => {
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
    if (a[3] === b[3]) return 0;
    if (a[3] === undefined) return 1;
    if (b[3] === undefined) return -1;
    return a[3].localeCompare(b[3], "en", { numeric: true });
  };
  const current = parse(tag);
  assert(current, "Invalid release tag");
  return (
    releases
      .filter(
        (release) =>
          !release.draft && (includePrerelease || !release.prerelease),
      )
      .map((release) => [release.tag_name, parse(release.tag_name)])
      .filter(([, version]) => version && compare(version, current) < 0)
      .sort(([, a], [, b]) => compare(b, a))[0]?.[0] ?? null
  );
}
// What users read first (Manager's update screen shows this body): the summary written for the
// version in .github/release-notes/<version>.md, then every Jira key in the squash subjects since
// the previous release. Build evidence and GitHub's generated notes follow.
function releaseNotesBody({ summary, messages, evidence }) {
  const key = /\b[A-Z][A-Z0-9]+-\d+\b/g;
  const issues = messages.flatMap((message) => {
    const subject = message.split("\n")[0];
    const keys = subject.match(key);
    if (!keys) return [];
    const title = subject.replace(/^(?:[A-Z][A-Z0-9]+-\d+[\s,:]*)+/, "");
    return [`- ${keys.join(", ")}: ${title.trim()}`];
  });
  return [
    `## What's improved\n\n${summary.trim()}`,
    `## Jira issues resolved\n\n${issues.length ? issues.join("\n") : "None"}`,
    evidence.trim(),
  ].join("\n\n");
}
async function releaseSummary(version) {
  const file = `.github/release-notes/${version}.md`;
  const summary = await fs.readFile(file, "utf8").catch(() => "");
  assert(
    summary.trim(),
    `Missing ${file}: write a short user-facing summary of what improved in the version bump PR`,
  );
  return summary;
}
function chooseTag(version, releases, refs, sha) {
  assert(SHA.test(sha), "Invalid source SHA");
  assert(
    /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/.test(version),
    "Unsupported base version",
  );
  const tag = `frameleaf-v${version}`;
  assert(!/-[0-9]+$/.test(version), "Use a named prerelease such as rc.1");
  const existing = releases.filter((release) => release.tag_name === tag);
  assert(existing.length <= 1, "Multiple releases for the same version");
  if (existing.length) {
    assert.equal(
      existing[0].target_commitish,
      sha,
      "Version already reserved; bump the Frameleaf version",
    );
    return tag;
  }
  assert(
    !refs.some((ref) => ref.ref === `refs/tags/${tag}`),
    "Version tag already exists; bump the Frameleaf version",
  );
  return tag;
}

async function checkedResponse(response, limit = 16 * 1024 * 1024) {
  if (!response.ok)
    throw Object.assign(
      new Error(`Remote request failed (${response.status})`),
      { status: response.status },
    );
  assert(
    Number(response.headers.get("content-length") || 0) <= limit,
    "Remote payload too large",
  );
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error("Remote payload too large");
    }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
}
class Registry {
  constructor(env = process.env) {
    this.env = env;
    this.tokens = new Map();
  }
  async token(image, anonymous = false) {
    assert(
      VARIANTS.some((v) => v.image === image) ||
        DEPENDENCY_IMAGES.includes(image),
      "Unknown registry image",
    );
    const key = anonymous ? `anonymous:${image}` : image;
    if (!this.tokens.has(key)) {
      const headers = {};
      // FL-1683: on Forgejo the candidate check holds no GHCR token and reads the public images anonymously.
      if (!anonymous && !(onForgejo(this.env) && !this.env.GITHUB_TOKEN)) {
        assert(this.env.GITHUB_TOKEN, "GITHUB_TOKEN is required");
        headers.Authorization = `Basic ${Buffer.from(
          `${this.env.GITHUB_ACTOR || "frameleaf"}:${this.env.GITHUB_TOKEN}`,
        ).toString("base64")}`;
      }
      const response = await fetch(
        `https://ghcr.io/token?service=ghcr.io&scope=repository:frameleaf/${image}:pull`,
        { headers, signal: AbortSignal.timeout(60_000) },
      );
      const body = JSON.parse(await checkedResponse(response, 1024 * 1024));
      assert(
        typeof body.token === "string" && body.token.length > 0,
        "Missing registry token",
      );
      this.tokens.set(key, body.token);
    }
    return this.tokens.get(key);
  }
  async read(image, reference, kind = "manifests", { anonymous = false } = {}) {
    assert(
      DIGEST.test(reference) ||
        /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(reference),
      "Invalid image reference",
    );
    assert(["manifests", "blobs"].includes(kind));
    const response = await fetch(
      `https://ghcr.io/v2/frameleaf/${image}/${kind}/${reference}`,
      {
        headers: {
          Authorization: `Bearer ${await this.token(image, anonymous)}`,
          Accept: [...INDEX_TYPES, ...IMAGE_TYPES].join(","),
        },
        signal: AbortSignal.timeout(60_000),
      },
    );
    const bytes = await checkedResponse(response);
    const digest = hash(bytes);
    if (DIGEST.test(reference))
      assert.equal(digest, reference, "Registry content digest differs");
    const reported = response.headers.get("docker-content-digest");
    if (kind === "manifests")
      assert.equal(reported, digest, "Registry manifest hash differs");
    else if (reported)
      assert.equal(reported, digest, "Registry blob hash differs");
    return { digest, json: JSON.parse(bytes), size: bytes.length };
  }
}
async function verifyImage(
  registry,
  spec,
  sha,
  reference = commitTag(sha, spec),
  testedAmd64Manifest,
) {
  const index = await registry.read(spec.image, reference);
  const platforms = validateIndex(index.json, spec, sha);
  if (testedAmd64Manifest) {
    assert(DIGEST.test(testedAmd64Manifest), "Invalid qualified worker digest");
    assert.equal(
      platforms.get("linux/amd64")?.digest,
      testedAmd64Manifest,
      "Candidate tag differs from the qualified worker manifest",
    );
  }
  for (const [platform, descriptor] of platforms) {
    const manifest = await registry.read(spec.image, descriptor.digest);
    assert.equal(
      manifest.size,
      descriptor.size,
      "Platform manifest size differs",
    );
    assert(
      IMAGE_TYPES.has(manifest.json.mediaType) &&
        manifest.json.schemaVersion === 2,
      "Expected image manifest",
    );
    assert(
      DIGEST.test(manifest.json.config?.digest) &&
        Number.isSafeInteger(manifest.json.config.size) &&
        manifest.json.config.size > 0 &&
        manifest.json.config.size <= 16 * 1024 * 1024,
      "Invalid image configuration",
    );
    const config = await registry.read(
      spec.image,
      manifest.json.config.digest,
      "blobs",
    );
    assert.equal(
      config.size,
      manifest.json.config.size,
      "Image configuration size differs",
    );
    validateImageConfig(config.json, spec, sha);
    assert.equal(
      `${config.json.os}/${config.json.architecture}`,
      platform,
      "Image configuration platform differs",
    );
  }
  return {
    image: imageName(spec),
    suffix: spec.suffix,
    digest: index.digest,
    platforms: [...platforms.keys()].sort(),
    sourceCommit: sha,
    buildSourceCommit: sha,
    buildDigest: index.digest,
  };
}
// Keep the original build identity. Release provenance may advance without rebuilding.
const BUILD_INPUTS = {
  "frameleaf-server": [
    "server",
    "packages",
    "web",
    "i18n",
    "open-api",
    "studio",
    "icloud-bridge",
    "manager",
    "licenses",
    "scripts/frameleaf-studio-contracts.mjs",
    "scripts/frameleaf-studio-rights.mjs",
    "docker/scripts",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ".pnpmfile.cjs",
    "mise.toml",
    "mise.lock",
    "LICENSE",
    ".dockerignore",
  ],
  // FL-408: the image also builds the bundled Studio worker from the repository context
  "frameleaf-machine-learning": [
    "machine-learning",
    "studio",
    "licenses",
    "scripts/frameleaf-studio-contracts.mjs",
    "scripts/frameleaf-studio-rights.mjs",
    "server/resources/studio-fonts",
    ".dockerignore",
  ],
};
function identicalBuildInputs(
  spec,
  built,
  qualified,
  git = (...args) => execFileSync("git", args),
) {
  assert(SHA.test(built) && SHA.test(qualified), "Invalid reuse source SHA");
  git("merge-base", "--is-ancestor", built, qualified);
  const inputs = [
    ...BUILD_INPUTS[spec.image],
    ".gitattributes",
    ".github/frameleaf-release.cjs",
    ".github/workflows/docker.yml",
    ".github/workflows/local-multi-runner-build.yml",
  ];
  assert.equal(
    git("diff", "--name-only", built, qualified, "--", ...inputs)
      .toString()
      .trim(),
    "",
    "Image build inputs changed",
  );
}
async function releaseEvidence(
  tag = "latest",
  { allowPrerelease = false } = {},
) {
  const record = await github(
    tag === "latest"
      ? "releases/latest"
      : `releases/tags/${encodeURIComponent(tag)}`,
  );
  assert(
    !record.draft && (allowPrerelease || !record.prerelease),
    allowPrerelease
      ? "Restore requires a published release"
      : "Reuse requires a published stable release",
  );
  assert(
    /^frameleaf-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(record.tag_name),
    "Invalid reuse release tag",
  );
  const asset = record.assets?.find((a) => a.name === "release-manifest.json");
  assert(Number.isSafeInteger(asset?.id), "Missing release manifest");
  const manifest = await github(`releases/assets/${asset.id}`, {
    headers: { Accept: "application/octet-stream" },
  });
  assert.equal(
    manifest.schemaVersion,
    3,
    "Unsupported release manifest version",
  );
  assert.equal(manifest.repository, REPOSITORY, "Foreign reuse repository");
  assert.equal(manifest.tag, record.tag_name, "Reuse release tag differs");
  assert.equal(
    manifest.sourceCommit,
    record.target_commitish,
    "Reuse release source differs",
  );
  assert(
    trustedRun(await runFromUrl(manifest.buildRun), manifest.sourceCommit),
    "Reuse release run is not trusted",
  );
  return manifest;
}
async function verifyReuse(
  registry,
  spec,
  sha,
  manifest,
  checkInputs = identicalBuildInputs,
) {
  assert.equal(
    manifest.schemaVersion,
    3,
    "Unsupported release manifest version",
  );
  assert.equal(manifest.repository, REPOSITORY, "Foreign reuse repository");
  assert(SHA.test(manifest.sourceCommit), "Invalid qualified source");
  checkInputs(spec, manifest.sourceCommit, sha);
  const records = manifest.images?.filter(
    (r) => r.image === imageName(spec) && r.suffix === spec.suffix,
  );
  assert.equal(records?.length, 1, "Missing or duplicate reuse variant");
  const prior = records[0];
  assert.equal(
    prior.sourceCommit,
    manifest.sourceCommit,
    "Reuse image source differs",
  );
  const built = prior.buildSourceCommit || prior.sourceCommit;
  const digest = prior.buildDigest || prior.digest;
  assert(DIGEST.test(digest), "Invalid reusable digest");
  checkInputs(spec, built, sha);
  const image = await verifyImage(registry, spec, built, digest);
  assert.equal(image.digest, digest, "Reuse digest differs");
  return {
    ...image,
    sourceCommit: sha,
    buildSourceCommit: built,
    buildDigest: digest,
    reusedFromRelease: manifest.tag,
  };
}
async function candidateImage(
  registry,
  spec,
  sha,
  evidence = releaseEvidence,
  checkInputs = identicalBuildInputs,
) {
  const index = await registry.read(spec.image, commitTag(sha, spec));
  const tag = index.json.annotations?.["org.frameleaf.reuse.release"];
  if (!tag) return verifyImage(registry, spec, sha, index.digest);
  const image = await verifyReuse(
    registry,
    spec,
    sha,
    await evidence(tag),
    checkInputs,
  );
  assert.equal(
    index.json.annotations["org.frameleaf.reuse.revision"],
    sha,
    "Wrong reuse revision",
  );
  assert.equal(
    index.json.annotations["org.frameleaf.build.digest"],
    image.buildDigest,
    "Wrong original build digest",
  );
  const original = await registry.read(spec.image, image.buildDigest);
  assert.deepEqual(
    index.json.manifests,
    original.json.manifests,
    "Reused manifest content differs",
  );
  const verified = await verifyImage(
    registry,
    spec,
    image.buildSourceCommit,
    index.digest,
  );
  return { ...image, digest: verified.digest };
}
async function planReuse(env = process.env, registry = new Registry(env)) {
  assert.equal(env.GITHUB_REPOSITORY, REPOSITORY);
  assert.equal(env.GITHUB_REF, `refs/heads/${MAIN}`);
  assert(SHA.test(env.GITHUB_SHA));
  if (buildEvent(env) === "workflow_dispatch") {
    // Commit tags are immutable. A manual refresh needs an unpublished source
    // revision; reject before spending runners on digests we cannot publish.
    for (const spec of VARIANTS) {
      try {
        await registry.read(spec.image, commitTag(env.GITHUB_SHA, spec));
      } catch (error) {
        if (error.status === 404) continue;
        throw error;
      }
      throw new Error(
        "Manual rebuild requires a new source revision: a candidate already exists for this SHA. Retry failed jobs from the original run to recover publication.",
      );
    }
  }
  let manifest;
  try {
    manifest = await releaseEvidence();
  } catch (error) {
    console.log(`Build required: ${error.message}`);
  }
  for (const image of Object.keys(BUILD_INPUTS)) {
    let reuse = false;
    if (manifest) {
      try {
        for (const spec of VARIANTS.filter((v) => v.image === image))
          await verifyReuse(registry, spec, env.GITHUB_SHA, manifest);
        reuse = true;
      } catch (error) {
        console.log(`${image}: build required: ${error.message}`);
      }
    }
    const key = image.replace("frameleaf-", "");
    await fs.appendFile(
      env.GITHUB_OUTPUT,
      `${key}=${!reuse}\n${key}-release=${reuse ? manifest.tag : ""}\n`,
    );
  }
}
// `imagetools create` writes a new index and does not carry the source index's own annotations, so
// the reused tag restates the ones validateIndex requires (as mergeCandidate does) besides the
// reuse record; the revision stays the commit the image was built from.
function reuseAnnotations(spec, image, env) {
  return [
    "--annotation",
    `index:org.opencontainers.image.source=${SOURCE}`,
    "--annotation",
    `index:org.opencontainers.image.revision=${image.buildSourceCommit}`,
    "--annotation",
    `index:org.frameleaf.build.variant=${spec.device}${spec.suffix}`,
    "--annotation",
    `index:org.frameleaf.reuse.revision=${env.GITHUB_SHA}`,
    "--annotation",
    `index:org.frameleaf.reuse.release=${env.REUSE_RELEASE}`,
    "--annotation",
    `index:org.frameleaf.build.digest=${image.buildDigest}`,
  ];
}
async function reuseCandidate(env = process.env) {
  assert.equal(env.GITHUB_REPOSITORY, REPOSITORY);
  assert.equal(env.GITHUB_REF, `refs/heads/${MAIN}`);
  assert(["push", "workflow_dispatch"].includes(buildEvent(env)));
  const spec = variant(env.IMAGE, env.SUFFIX);
  assert(/^frameleaf-v/.test(env.REUSE_RELEASE || ""), "Missing reuse release");
  const registry = new Registry(env);
  const image = await verifyReuse(
    registry,
    spec,
    env.GITHUB_SHA,
    await releaseEvidence(env.REUSE_RELEASE),
  );
  const ref = commitTag(env.GITHUB_SHA, spec);
  let exists = true;
  try {
    await registry.read(spec.image, ref);
  } catch (error) {
    if (error.status !== 404) throw error;
    exists = false;
  }
  if (!exists)
    docker(
      "create",
      ...reuseAnnotations(spec, image, env),
      "--tag",
      `${image.image}:${ref}`,
      `${image.image}@${image.buildDigest}`,
    );
  const verified = await candidateImage(registry, spec, env.GITHUB_SHA);
  if (await currentMainline(env.GITHUB_SHA))
    await tagImage(registry, spec, verified, "edge");
  console.log(JSON.stringify(verified));
}
async function github(endpoint, options = {}) {
  const response = await fetch(
    `https://api.github.com/repos/${REPOSITORY}/${endpoint}`,
    {
      ...options,
      headers: {
        Accept: "application/vnd.github+json",
        ...(process.env.GITHUB_TOKEN && {
          Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        }),
        "X-GitHub-Api-Version": "2022-11-28",
        ...options.headers,
      },
      signal: AbortSignal.timeout(60_000),
    },
  );
  return JSON.parse(await checkedResponse(response));
}
// FL-1678: CI runs on Forgejo (code.heroapps.ca) while GitHub stays the source of truth for
// main, tags and releases. Run evidence is read from whichever server ran the workflow, shaped like
// GitHub's API so trustedRun and requireTestQualification apply unchanged.
const FORGEJO = "https://code.heroapps.ca";
const FORGEJO_SOURCE = `${FORGEJO}/${REPOSITORY}`;
// Lanes Forgejo has no runner for; required only on GitHub.
const NO_FORGEJO_RUNNER = new Set(["Unit Test CLI (Windows)"]);
// FL-1683: runners that register with Forgejo's LAN address (the Unraid slots: its compose-network IP and
// the host port) see that address as GITHUB_SERVER_URL; they are the same Forgejo.
const FORGEJO_SERVER_URLS = new Set([
  FORGEJO,
  "http://192.168.176.2:3000",
  "http://192.168.0.58:3300",
]);
function onForgejo(env = process.env) {
  return FORGEJO_SERVER_URLS.has(
    (env.GITHUB_SERVER_URL || "").replace(/\/+$/, ""),
  );
}
// FL-1683: Forgejo reports `workflow_call` inside a called workflow where GitHub reports the caller's
// event. Deploy (docker.yml) is dispatch-only, so on Forgejo that is a dispatch.
function buildEvent(env = process.env) {
  return onForgejo(env) && env.GITHUB_EVENT_NAME === "workflow_call"
    ? "workflow_dispatch"
    : env.GITHUB_EVENT_NAME;
}
async function forgejo(endpoint) {
  const response = await fetch(
    `${FORGEJO}/api/v1/repos/${REPOSITORY}/${endpoint}`,
    {
      headers: {
        Accept: "application/json",
        ...(process.env.FORGEJO_TOKEN && {
          Authorization: `token ${process.env.FORGEJO_TOKEN}`,
        }),
      },
      signal: AbortSignal.timeout(60_000),
    },
  );
  return JSON.parse(await checkedResponse(response));
}
const FORGEJO_DONE = new Set(["success", "failure", "cancelled", "skipped"]);
function forgejoRun(run, jobs) {
  const attempt = Math.max(1, ...jobs.map((job) => job.attempt || 1));
  return {
    id: run.id,
    head_sha: run.commit_sha,
    head_branch: run.prettyref,
    head_repository: { full_name: run.repository?.full_name ?? REPOSITORY },
    event: run.trigger_event || run.event,
    status: FORGEJO_DONE.has(run.status) ? "completed" : run.status,
    conclusion: FORGEJO_DONE.has(run.status) ? run.status : null,
    path: `.github/workflows/${run.workflow_id}`,
    run_attempt: attempt,
    updated_at: run.updated,
    html_url: run.html_url,
  };
}
// Forgejo names matrix members "Name", "Name-1", "Name-2" where GitHub writes "Name (a, b)". Members
// map in order onto the GitHub names that start with that group's name; a group whose size differs
// from the required list maps nothing, so the qualification fails closed on a missing or extra lane.
function githubJobNames(jobs, required = REQUIRED_TEST_JOBS) {
  const group = (name) => name.replace(/-\d+$/, "");
  const groups = new Map();
  for (const job of jobs) {
    const key = jobs.some((j) => j !== job && group(j.name) === group(job.name))
      ? group(job.name)
      : job.name;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(job);
  }
  const names = new Map();
  for (const [key, members] of groups) {
    const exact = required.filter((name) => name === key);
    const wanted = exact.length
      ? exact
      : required.filter(
          (name) =>
            name.startsWith(`${key} (`) &&
            ![...groups.keys()].some(
              (other) =>
                other.length > key.length &&
                other.startsWith(key) &&
                (name === other || name.startsWith(`${other} (`)),
            ),
        );
    if (wanted.length !== members.length) continue;
    const order = (job) => Number(/-(\d+)$/.exec(job.name)?.[1] ?? 0);
    [...members]
      .sort((a, b) => order(a) - order(b))
      .forEach((job, i) => names.set(job, wanted[i]));
  }
  return names;
}
// Answers the GitHub run endpoints this script uses from Forgejo's API.
async function forgejoAsGithub(endpoint, request = forgejo) {
  const [path, query = ""] = endpoint.split("?");
  const params = new URLSearchParams(query);
  const jobsOf = async (id) => {
    const jobs = await request(`actions/runs/${id}/jobs`);
    assert(Array.isArray(jobs), "Invalid Forgejo jobs response");
    return jobs;
  };
  let match = /^actions\/workflows\/([\w.-]+)\/runs$/.exec(path);
  if (match) {
    assert(
      SHA.test(params.get("head_sha") || ""),
      "Forgejo run query needs a SHA",
    );
    const response = await request(
      `actions/runs?workflow_id=${match[1]}&head_sha=${params.get("head_sha")}&limit=50`,
    );
    const rows = response.workflow_runs;
    assert(
      Array.isArray(rows) && rows.length < 50,
      "Incomplete Forgejo runs response",
    );
    let runs = [];
    for (const run of rows) runs.push(forgejoRun(run, await jobsOf(run.id)));
    if (params.get("status"))
      runs = runs.filter((run) => run.conclusion === params.get("status"));
    return { total_count: runs.length, workflow_runs: runs };
  }
  match = /^actions\/runs\/(\d+)$/.exec(path);
  if (match)
    return forgejoRun(
      await request(`actions/runs/${match[1]}`),
      await jobsOf(match[1]),
    );
  match = /^actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/.exec(path);
  if (match) {
    const run = forgejoRun(
      await request(`actions/runs/${match[1]}`),
      await jobsOf(match[1]),
    );
    // FL-1687: Forgejo reruns one job at a time and numbers attempts per job, where a GitHub
    // attempt lists every job (rerun or carried over). The run's attempt is its highest job attempt,
    // and its job list is each job's latest result; any other attempt is not evidence.
    const all =
      Number(match[2]) === run.run_attempt ? await jobsOf(match[1]) : [];
    const names = githubJobNames(all);
    const jobs = all.map((job) => ({
      id: job.id,
      name: names.get(job) ?? job.name,
      run_id: job.run_id,
      head_sha: run.head_sha,
      head_branch: run.head_branch,
      workflow_name:
        run.path === ".github/workflows/test.yml" ? "Test" : run.path,
      status: FORGEJO_DONE.has(job.status) ? "completed" : job.status,
      conclusion: FORGEJO_DONE.has(job.status) ? job.status : null,
      run_attempt: run.run_attempt,
    }));
    // FL-1964: callers page through jobs like GitHub; give each page its slice, not the whole list.
    const size = Number(params.get("per_page")) || jobs.length;
    const page = Number(params.get("page")) || 1;
    return {
      total_count: jobs.length,
      jobs: jobs.slice((page - 1) * size, page * size),
    };
  }
  throw new Error(`No Forgejo equivalent for ${endpoint}`);
}
// Run evidence: Forgejo when this job runs there, GitHub otherwise.
function ci(endpoint, options) {
  return onForgejo() ? forgejoAsGithub(endpoint) : github(endpoint, options);
}
// The manifest links a run on the server that ran it; reuse reads it back from the same server.
function runUrl(id) {
  return `${onForgejo() ? FORGEJO_SOURCE : SOURCE}/actions/runs/${id}`;
}
async function runFromUrl(url) {
  const github_ = new RegExp(`^${SOURCE}/actions/runs/([0-9]+)$`).exec(url);
  if (github_) return github(`actions/runs/${github_[1]}`);
  const forgejo_ = new RegExp(`^${FORGEJO_SOURCE}/actions/runs/([0-9]+)$`).exec(
    url,
  );
  return forgejo_ ? forgejoAsGithub(`actions/runs/${forgejo_[1]}`) : undefined;
}
async function currentMainline(sha) {
  const branch = await github(`git/ref/heads/${MAIN}`);
  return branch.object?.sha === sha;
}
/** Every commit after `previous` up to `sha`: the release notes list the Jira issues of them all. */
async function commitsSince(previous, sha, request = github) {
  const commits = [];
  for (let page = 1; ; page++) {
    const range = await request(
      `compare/${previous}...${sha}?per_page=100&page=${page}`,
    );
    assert(
      Array.isArray(range.commits) && Number.isSafeInteger(range.total_commits),
      "Invalid GitHub comparison response",
    );
    commits.push(...range.commits);
    if (commits.length >= range.total_commits || range.commits.length === 0) {
      assert.equal(
        commits.length,
        range.total_commits,
        "The commits since the previous release are incomplete",
      );
      return commits;
    }
  }
}
async function listAll(endpoint) {
  const rows = [];
  for (let page = 1; page <= 1000; page++) {
    const batch = await github(
      `${endpoint}${endpoint.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
    );
    assert(Array.isArray(batch), "Invalid GitHub pagination response");
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
  throw new Error("GitHub pagination limit reached");
}
function docker(...args) {
  execFileSync("docker", ["buildx", "imagetools", ...args], {
    stdio: "inherit",
  });
}
const TRANSIENT_REGISTRY_STATUSES = new Set([404, 429, 500, 502, 503, 504]);
async function readTagAfterWrite(
  registry,
  image,
  reference,
  expectedDigest,
  attempts = 6,
  delayMs = 1500,
) {
  let lastError;
  let lastDigest;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const actual = await registry.read(image, reference);
      if (actual.digest === expectedDigest) return actual;
      lastDigest = actual.digest;
    } catch (error) {
      if (
        !TRANSIENT_REGISTRY_STATUSES.has(error?.status) ||
        attempt === attempts
      )
        throw error;
      lastError = error;
    }
    if (attempt < attempts)
      await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
  }
  if (lastDigest !== undefined)
    assert.equal(lastDigest, expectedDigest, "Promoted tag digest differs");
  throw lastError;
}
async function tagImage(registry, spec, record, tag) {
  docker(
    "create",
    "--tag",
    `${record.image}:${tag}${spec.suffix}`,
    `${record.image}@${record.digest}`,
  );
  await readTagAfterWrite(
    registry,
    spec.image,
    `${tag}${spec.suffix}`,
    record.digest,
  );
}
async function mergeCandidate(env = process.env) {
  assert.equal(env.GITHUB_REPOSITORY, REPOSITORY);
  assert.equal(env.GITHUB_REF, `refs/heads/${MAIN}`);
  assert.equal(env.SOURCE_SHA, env.GITHUB_SHA);
  assert(SHA.test(env.SOURCE_SHA));
  assert(["push", "workflow_dispatch"].includes(buildEvent(env)));
  const spec = variant(env.IMAGE, env.SUFFIX);
  const registry = new Registry(env);
  const files = await fs.readdir(env.DIGEST_DIR);
  assert.equal(
    files.length,
    spec.platforms.length,
    "Unexpected digest artifact count",
  );
  const sources = [];
  const platforms = new Set();
  for (const file of files) {
    assert(/^[a-z0-9-]+\.json$/.test(file), "Invalid digest artifact filename");
    const entry = JSON.parse(
      await fs.readFile(path.join(env.DIGEST_DIR, file), "utf8"),
    );
    assert(
      spec.platforms.includes(entry.platform) && !platforms.has(entry.platform),
      "Duplicate/unexpected build platform",
    );
    assert(DIGEST.test(entry.digest), "Invalid build digest");
    platforms.add(entry.platform);
    sources.push(`${imageName(spec)}@${entry.digest}`);
  }
  const ref = commitTag(env.SOURCE_SHA, spec);
  let exists = true;
  try {
    await registry.read(spec.image, ref);
  } catch (error) {
    if (error.status !== 404) throw error;
    exists = false;
  }
  if (!exists) {
    docker(
      "create",
      "--annotation",
      `index:org.opencontainers.image.source=${SOURCE}`,
      "--annotation",
      `index:org.opencontainers.image.revision=${env.SOURCE_SHA}`,
      "--annotation",
      `index:org.frameleaf.build.variant=${spec.device}${spec.suffix}`,
      "--tag",
      `${imageName(spec)}:${ref}`,
      ...sources,
    );
  }
  // An existing index with missing/corrupt child content fails verification; a
  // child 404 must never be mistaken for permission to overwrite its commit tag.
  const result = await verifyImage(
    registry,
    spec,
    env.SOURCE_SHA,
    ref,
    env.TESTED_AMD64_MANIFEST,
  );
  // A retry never overwrites a previously verified same-SHA commit tag.
  // Only the current mainline tip may advance the edge channel.
  if (await currentMainline(env.SOURCE_SHA))
    await tagImage(registry, spec, result, "edge");
  console.log(
    JSON.stringify({
      ...result,
      provenance:
        "BuildKit metadata and SBOM; no signed attestation is claimed",
    }),
  );
}
// FL-142: the images the deployment test runs on this runner. A built image is the OCI archive its
// build job left (never pushed); an unchanged image is the digest a published release qualified, verified
// exactly as reuse-candidate verifies it. Writes SERVER_*/ML_* for frameleaf-deploy-test.cjs to GITHUB_ENV.
async function deployTestImages(
  env = process.env,
  registry = new Registry(env),
) {
  assert.equal(env.GITHUB_REPOSITORY, REPOSITORY);
  assert(SHA.test(env.GITHUB_SHA), "Invalid source SHA");
  const lines = [];
  for (const [key, image, built, release, directory] of [
    [
      "SERVER",
      "frameleaf-server",
      env.SERVER_BUILT,
      env.SERVER_RELEASE,
      "server",
    ],
    ["ML", "frameleaf-machine-learning", env.ML_BUILT, env.ML_RELEASE, "ml"],
  ]) {
    if (built === "true") {
      const archive = path.join(env.RUNNER_TEMP, directory, "image.tar");
      await fs.access(archive);
      lines.push(`${key}_ARCHIVE=${archive}`);
      continue;
    }
    if (built === "released") {
      // The integration image pairs its server with the machine-learning image of the latest
      // published release, as recorded in that release's verified manifest (never a rolling tag).
      const manifest = await releaseEvidence();
      const spec = variant(image, "");
      const records = manifest.images.filter(
        (r) => r.image === imageName(spec) && r.suffix === spec.suffix,
      );
      assert.equal(records.length, 1, "Missing or duplicate released image");
      const verified = await verifyImage(
        registry,
        spec,
        records[0].buildSourceCommit || records[0].sourceCommit,
        records[0].digest,
      );
      lines.push(`${key}_IMAGE=${verified.image}@${verified.digest}`);
      if (key === "SERVER")
        lines.push(
          `SERVER_SOURCE_SHA=${records[0].buildSourceCommit || records[0].sourceCommit}`,
        );
      continue;
    }
    assert.equal(built, "false", `Unknown ${key} build plan`);
    assert(/^frameleaf-v/.test(release || ""), `Missing ${key} reuse release`);
    const reused = await verifyReuse(
      registry,
      variant(image, ""),
      env.GITHUB_SHA,
      await releaseEvidence(release),
    );
    lines.push(`${key}_IMAGE=${reused.image}@${reused.buildDigest}`);
    if (key === "SERVER")
      lines.push(`SERVER_SOURCE_SHA=${reused.buildSourceCommit}`);
  }
  await fs.appendFile(env.GITHUB_ENV, lines.join("\n") + "\n");
  console.log(lines.filter((line) => !line.includes("ARCHIVE")).join("\n"));
}

// Installs and Manager pull the versioned images anonymously; a private package would publish an
// uninstallable release.
async function requirePublicImages(registry, images) {
  for (let i = 0; i < VARIANTS.length; i++) {
    try {
      await registry.read(VARIANTS[i].image, images[i].digest, "manifests", {
        anonymous: true,
      });
    } catch (error) {
      throw new Error(
        `${VARIANTS[i].image} is not publicly pullable (status ${error.status}). Make the package public before promoting a release.`,
      );
    }
  }
}

// FL-146 "Deploy production": the verified candidate a dispatch names, by its exact main commit or
// by the digest of its frameleaf-server candidate. Only the current main head with a successful
// same-SHA Deploy run qualifies (the release rules below); rolling tags are never evidence.
async function resolveCandidate(
  env = process.env,
  registry = new Registry(env),
) {
  assert.equal(env.GITHUB_REPOSITORY, REPOSITORY);
  const input = (env.CANDIDATE || "").trim();
  let sha = input;
  const server = variant("frameleaf-server", "");
  if (DIGEST.test(input)) {
    const index = await registry.read(server.image, input);
    sha =
      index.json.annotations?.["org.frameleaf.reuse.revision"] ||
      index.json.annotations?.["org.opencontainers.image.revision"];
    assert(SHA.test(sha || ""), "The digest names no source revision");
    const tagged = await registry.read(server.image, commitTag(sha, server));
    assert.equal(
      tagged.digest,
      input,
      "The digest is not the verified server candidate of its commit",
    );
  }
  assert(
    SHA.test(sha),
    "Give the exact 40-character commit SHA or a sha256 digest",
  );
  assert(await currentMainline(sha), `${sha} is not the current ${MAIN} head`);
  const { workflow_runs: runs } = await ci(
    `actions/workflows/docker.yml/runs?head_sha=${sha}&status=success&per_page=100`,
  );
  const run = (Array.isArray(runs) ? runs : []).find((r) => trustedRun(r, sha));
  assert(
    run,
    "No successful same-SHA build run exists for this commit; run the Deploy workflow on main first",
  );
  const testQualification = await requireTestQualification(sha);
  const images = [];
  for (const spec of VARIANTS)
    images.push(await candidateImage(registry, spec, sha));
  await requirePublicImages(registry, images);
  const [serverImage, mlImage] = images;
  const outputs = {
    sha,
    run: String(run.id),
    "test-run": String(testQualification.runId),
    "test-attempt": String(testQualification.attempt),
    "server-image": `${serverImage.image}@${serverImage.digest}`,
    "server-source": serverImage.buildSourceCommit,
    "ml-image": `${mlImage.image}@${mlImage.digest}`,
  };
  if (env.GITHUB_OUTPUT)
    await fs.appendFile(
      env.GITHUB_OUTPUT,
      Object.entries(outputs)
        .map(([key, value]) => `${key}=${value}`)
        .join("\n") + "\n",
    );
  console.log(JSON.stringify({ ...outputs, images }, null, 2));
  return outputs;
}

// FL-145: every promoted image digest is signed with the Frameleaf cosign key (the production
// environment's COSIGN_PRIVATE_KEY/COSIGN_PASSWORD; cosign reads them from the environment and they are
// never passed on a command line or printed), the release manifest is attached as an attestation, and
// both are verified against the committed public key before anything is promoted.
const COSIGN_PUBLIC_KEY = "cosign.pub";
const COSIGN_PREVIOUS_PUBLIC_KEY = "cosign-previous.pub";
const ATTESTATION_TYPE =
  "https://frameleaf.app/attestations/release-manifest/v3";
function cosign(args, run = execFileSync) {
  return run("cosign", args, {
    stdio: ["ignore", "pipe", "inherit"],
    encoding: "utf8",
  });
}
function signImages(images, manifestFile, run = execFileSync) {
  const signed = [];
  for (const image of images) {
    assert(DIGEST.test(image.digest), "Invalid image digest to sign");
    const reference = `${image.image}@${image.digest}`;
    cosign(
      [
        "sign",
        "--yes",
        "--recursive",
        "--key",
        "env://COSIGN_PRIVATE_KEY",
        reference,
      ],
      run,
    );
    cosign(
      [
        "attest",
        "--yes",
        "--key",
        "env://COSIGN_PRIVATE_KEY",
        "--type",
        ATTESTATION_TYPE,
        "--predicate",
        manifestFile,
        reference,
      ],
      run,
    );
    cosign(["verify", "--key", COSIGN_PUBLIC_KEY, reference], run);
    cosign(
      [
        "verify-attestation",
        "--key",
        COSIGN_PUBLIC_KEY,
        "--type",
        ATTESTATION_TYPE,
        reference,
      ],
      run,
    );
    signed.push(reference);
  }
  return signed;
}

// FL-142 staged rollout and kill switch: lines in the GitHub release body that servers read
// (server/src/utils/frameleaf-release.ts parseReleaseBodyFlags) and the release feed passes on.
function releaseFlagsBody(body, { rolloutPercent, withdrawnReason } = {}) {
  let text = (body || "")
    .split("\n")
    .filter(
      (line) =>
        !/^[ \t]*rollout:/i.test(line) &&
        !(withdrawnReason !== undefined && /^[ \t]*withdrawn:/i.test(line)),
    )
    .join("\n")
    .replace(/^\n+|\n+$/g, "");
  const flags = [];
  if (withdrawnReason !== undefined) {
    const reason = String(withdrawnReason).replace(/\s+/g, " ").trim();
    assert(
      reason.length > 0 && reason.length <= 300,
      "A withdrawal needs a reason of at most 300 characters",
    );
    flags.push(`withdrawn: ${reason}`);
  }
  if (rolloutPercent !== undefined && rolloutPercent !== null) {
    assert(
      Number.isInteger(rolloutPercent) &&
        rolloutPercent >= 0 &&
        rolloutPercent <= 100,
      "Rollout must be a whole percentage from 0 to 100",
    );
    if (rolloutPercent < 100) flags.push(`rollout: ${rolloutPercent}%`);
  }
  return flags.length
    ? `${flags.join("\n")}\n\n${text}`.trim() + "\n"
    : text + "\n";
}
function parsePercent(value) {
  if (value === undefined || value === "") return undefined;
  assert(
    /^\d{1,3}$/.test(String(value).trim()),
    "Rollout must be a whole percentage from 0 to 100",
  );
  return Number(value);
}

// Deploy production's rollout and withdraw actions. Withdraw marks the release withdrawn and a
// prerelease (servers stop offering it), and restores an earlier published release: its verified image
// digests are re-verified from its manifest, signed if they predate signing, and become `release` and
// `latest` again; the GitHub release is marked latest. Nothing is rebuilt or deleted.
async function releaseFlags(
  env = process.env,
  registry = new Registry(env),
  run = execFileSync,
) {
  assert.equal(env.GITHUB_REPOSITORY, REPOSITORY);
  const channel = releaseChannel(env);
  const isBeta = channel === "beta";
  const tag = env.RELEASE_TAG;
  assert(
    /^frameleaf-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag || ""),
    "Invalid release tag",
  );
  if (isBeta)
    assert(
      isPrereleaseVersion(tag),
      "Beta rollout/withdraw requires a prerelease tag (e.g. frameleaf-v2.0.0-beta.1)",
    );
  const restoreTag = env.RESTORE_TAG;
  if (env.ACTION === "withdraw") {
    // Check the inputs before any lookup: a missing restore tag would otherwise fall back to `latest`.
    assert(
      /^frameleaf-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(restoreTag || ""),
      "Give the release tag to restore",
    );
    assert(
      typeof env.REASON === "string" && env.REASON.trim(),
      "A withdrawal needs a reason",
    );
    assert(
      env.REASON.replace(/\s+/g, " ").trim().length <= 300,
      "A withdrawal needs a reason of at most 300 characters",
    );
    assert.notEqual(
      restoreTag,
      tag,
      "Restore another release than the one withdrawn",
    );
  }
  const record = await github(`releases/tags/${encodeURIComponent(tag)}`);
  assert(!record.draft, "The release is still a draft");
  if (isBeta)
    assert(
      record.prerelease,
      "Beta rollout/withdraw can only modify a prerelease",
    );
  const dryRun = env.DRY_RUN === "true";
  if (env.ACTION === "rollout") {
    // A blank percentage would drop the rollout line and offer the release to every server.
    const rolloutPercent = parsePercent(env.ROLLOUT_PERCENT);
    assert(
      rolloutPercent !== undefined,
      "Rollout must be a whole percentage from 0 to 100",
    );
    const body = releaseFlagsBody(record.body, { rolloutPercent });
    console.log(
      `${dryRun ? "Would set" : "Setting"} ${tag} rollout to ${env.ROLLOUT_PERCENT}%`,
    );
    if (!dryRun)
      await github(`releases/${record.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body }),
      });
    return;
  }
  assert.equal(env.ACTION, "withdraw", "Expected rollout or withdraw");
  const evidence = await releaseEvidence(restoreTag, {
    allowPrerelease: isBeta,
  });
  assert.notEqual(
    evidence.tag,
    tag,
    "Restore another release than the one withdrawn",
  );
  const restore = [];
  for (const spec of VARIANTS) {
    const records = evidence.images.filter(
      (r) => r.image === imageName(spec) && r.suffix === spec.suffix,
    );
    assert.equal(
      records.length,
      1,
      `${restoreTag}: missing or duplicate ${spec.image}${spec.suffix}`,
    );
    assert.equal(
      records[0].sourceCommit,
      evidence.sourceCommit,
      "Restored image source differs",
    );
    const digest = records[0].digest;
    const verified = await verifyImage(
      registry,
      spec,
      records[0].buildSourceCommit || records[0].sourceCommit,
      digest,
    );
    assert.equal(verified.digest, digest, "Restored digest differs");
    restore.push({ spec, record: verified });
  }
  const body = releaseFlagsBody(record.body, { withdrawnReason: env.REASON });
  console.log(
    `${dryRun ? "Would withdraw" : "Withdrawing"} ${tag} and restore ${restoreTag} (${restore.length} verified images)`,
  );
  if (dryRun) return;
  await github(`releases/${record.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ body, prerelease: true, make_latest: "false" }),
  });
  for (const { spec, record: image } of restore) {
    const reference = `${image.image}@${image.digest}`;
    try {
      cosign(["verify", "--key", COSIGN_PUBLIC_KEY, reference], run);
    } catch {
      cosign(
        [
          "sign",
          "--yes",
          "--recursive",
          "--key",
          "env://COSIGN_PRIVATE_KEY",
          reference,
        ],
        run,
      );
    }
    if (isBeta) {
      await tagImage(registry, spec, image, "beta");
    } else {
      await tagImage(registry, spec, image, "release");
      await tagImage(registry, spec, image, "latest");
    }
  }
  if (isBeta) {
    if (env.GITHUB_OUTPUT)
      await fs.appendFile(env.GITHUB_OUTPUT, `tag=${restoreTag}\n`);
    console.log(`Withdrew beta ${tag}; ${restoreTag} is beta again.`);
    return;
  }
  run("gh", ["release", "edit", restoreTag, "--repo", REPOSITORY, "--latest"], {
    stdio: "inherit",
  });
  console.log(`Withdrew ${tag}; ${restoreTag} is release and latest again.`);
}

async function createBundle(
  directory,
  root,
  tag,
  manifest,
  dependencies = new Map(),
  { channel = "stable" } = {},
) {
  assert(
    channel === "stable" || channel === "beta",
    "Unsupported release channel",
  );
  assert(
    /^frameleaf-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag),
    "Invalid release tag",
  );
  await fs.mkdir(directory, { recursive: true });
  const files = [];
  for (const name of INSTALL_FILES) {
    let body = await fs.readFile(path.join(root, "docker", name), "utf8");
    if (name === "example.env") {
      // Bundles never pin the release (owner 2026-10-18): stable installs follow :latest, beta installs follow :beta.
      assert(
        /^FRAMELEAF_VERSION=latest$/m.test(body),
        "Version setting must be latest",
      );
      const envChannelTag = channel === "beta" ? "beta" : "latest";
      // Name this bundle's exact tag for anyone who pins it.
      body = body.replace(
        /^FRAMELEAF_VERSION=latest$/m,
        `# This release: FRAMELEAF_VERSION=${tag}\nFRAMELEAF_VERSION=${envChannelTag}`,
      );
    } else if (name.startsWith("docker-compose")) {
      assert(
        body.includes("${FRAMELEAF_VERSION:-latest}"),
        "Missing Compose latest fallback",
      );
    }
    if (name.endsWith(".yml")) {
      // Pin each verified Frameleaf dependency (the database) to the digest promotion checked.
      body = body.replace(
        /^(\s*image:\s*)(\S+)$/gm,
        (line, prefix, reference) => {
          const verified = dependencies.get(reference);
          return verified && !reference.includes("@")
            ? `${prefix}${reference}@${verified}`
            : line;
        },
      );
      for (const reference of installImageReferences(body)) {
        const owned = reference.match(OWNED_IMAGE);
        if (owned && !RELEASE_MANAGED_IMAGE.test(reference))
          assert(
            owned[3],
            `${name}: ${reference} was not verified and pinned by digest`,
          );
      }
    }
    await fs.writeFile(path.join(directory, name), body);
    files.push(name);
  }
  const compose = await fs.readFile(
    path.join(directory, "docker-compose.yml"),
    "utf8",
  );
  const dependency = (service) => {
    const section = compose.match(
      new RegExp(
        `^  ${service}:\\n([\\s\\S]*?)(?=^  [a-z-]+:|^volumes:|(?![\\s\\S]))`,
        "m",
      ),
    )?.[1];
    const image = section?.match(/^    image: (\S+)$/m)?.[1];
    assert(
      image && /@sha256:[a-f0-9]{64}$/.test(image),
      `Unpinned ${service} image`,
    );
    return image;
  };
  const server = manifest.images.find(
    (image) =>
      image.image === "ghcr.io/frameleaf/frameleaf-server" &&
      image.suffix === "",
  );
  const ml = manifest.images.find(
    (image) =>
      image.image === "ghcr.io/frameleaf/frameleaf-machine-learning" &&
      image.suffix === "",
  );
  assert(
    server && ml && DIGEST.test(server.digest) && DIGEST.test(ml.digest),
    "Missing NAS images",
  );
  for (const platform of ["linux/amd64", "linux/arm64"])
    assert(
      server.platforms?.includes(platform) && ml.platforms?.includes(platform),
      `NAS images are missing ${platform}`,
    );
  const nas = {
    schemaVersion: 3,
    tag,
    sourceCommit: manifest.sourceCommit,
    buildRun: manifest.buildRun,
    images: {
      server: `${server.image}@${server.digest}`,
      machineLearning: `${ml.image}@${ml.digest}`,
      machineLearningVariants: Object.fromEntries(
        manifest.images
          .filter((image) => image.image === ml.image && image.suffix)
          .map((image) => [
            image.suffix.slice(1),
            `${image.image}@${image.digest}`,
          ]),
      ),
      // FL-997: which platforms each variant was built for, so Manager picks one an arm64 host can run.
      machineLearningVariantPlatforms: Object.fromEntries(
        manifest.images
          .filter((image) => image.image === ml.image && image.suffix)
          .map((image) => [image.suffix.slice(1), image.platforms ?? []]),
      ),
      postgres: dependency("database"),
    },
    platforms: server.platforms.filter((platform) =>
      ml.platforms.includes(platform),
    ),
    minimumVersions: {
      synologyDsm: "7.2.1",
      truenas: "24.10.2.2",
      unraid: "7.0",
    },
  };
  // Review M2: a release that swaps the database image in place (a rebuild whose data directory the new image
  // still opens) declares it in docker/postgres/database-image-change.json; it is attested with the rest of
  // the manifest and Manager swaps the image only when this declaration names the installed image. Any other
  // image change (e.g. 19 beta 4 to 19 RC 1) is moved by Manager with a dump and restore (FL-1265). The file
  // is removed again once no supported release runs the previous image.
  const change = await fs
    .readFile(
      path.join(root, "docker/postgres/database-image-change.json"),
      "utf8",
    )
    .then(JSON.parse, (error) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
  if (change !== undefined) {
    const {
      verifyDatabaseImageChange,
    } = require("./verify-release-bundle.cjs");
    verifyDatabaseImageChange(change, nas.images.postgres);
    nas.databaseImageChange = change;
  }
  await fs.writeFile(
    path.join(directory, "nas-manifest.json"),
    JSON.stringify(nas, null, 2) + "\n",
  );
  files.push("nas-manifest.json");
  // The image attestation authenticates these hashes, including NAS image references.
  manifest.assets = Object.fromEntries(
    await Promise.all(
      files.map(async (name) => [
        name,
        hash(await fs.readFile(path.join(directory, name))),
      ]),
    ),
  );
  await fs.writeFile(
    path.join(directory, "release-manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );
  files.push("release-manifest.json");
  const sums = [];
  for (const name of files)
    sums.push(
      `${hash(await fs.readFile(path.join(directory, name))).slice(7)}  ${name}`,
    );
  await fs.writeFile(
    path.join(directory, "SHA256SUMS"),
    sums.join("\n") + "\n",
  );
  files.push("SHA256SUMS");
  return files.map((name) => path.join(directory, name));
}
function missingManagerAssets(release) {
  const names = new Set((release.assets ?? []).map((asset) => asset.name));
  return MANAGER_ASSETS.filter((name) => !names.has(name));
}
async function checkReleaseAssets(tag, request = github) {
  const missing = missingManagerAssets(await request(`releases/tags/${tag}`));
  assert.deepEqual(
    missing,
    [],
    `${tag} is missing Manager assets: ${missing.join(", ")}`,
  );
  console.log(`${tag} has every asset Frameleaf Manager requires.`);
}
async function reserveAndStage({
  existing,
  sha,
  tag,
  images,
  reserve,
  readVersion,
  writeVersion,
  specs = VARIANTS,
}) {
  assert.equal(images.length, specs.length, "Incomplete release image set");
  // Reserve the sequence in GitHub first. A crash after one registry write must
  // not strand that sequence where a newer source would choose it again.
  const record = existing || (await reserve());
  assert.equal(
    record.target_commitish,
    sha,
    "Existing release has another target",
  );
  assert.equal(record.tag_name, tag, "Reserved release has another tag");
  for (let i = 0; i < specs.length; i++) {
    try {
      const prior = await readVersion(specs[i], tag + specs[i].suffix);
      assert.equal(
        prior.digest,
        images[i].digest,
        "Version tag already references different content",
      );
    } catch (error) {
      if (error.status !== 404) throw error;
      // A published release cannot silently grow/repair missing image aliases.
      assert(record.draft, "Published release is missing a versioned image");
      await writeVersion(specs[i], images[i], tag);
    }
  }
  return record;
}
async function release(env = process.env) {
  assert.equal(env.GITHUB_REPOSITORY, REPOSITORY);
  const channel = releaseChannel(env);
  const isBeta = channel === "beta";
  assert(SHA.test(env.SOURCE_SHA));
  assert(/^\d+$/.test(env.BUILD_RUN_ID), "Missing build run");
  assert(
    trustedRun(await ci(`actions/runs/${env.BUILD_RUN_ID}`), env.SOURCE_SHA),
    "Build run is not trusted",
  );
  assert(await currentMainline(env.SOURCE_SHA), "Stale release candidate");
  const testQualification = await requireTestQualification(env.SOURCE_SHA);
  const registry = new Registry(env);
  const images = [];
  // Verify every source before creating any release or floating image alias.
  for (const spec of VARIANTS)
    images.push(await candidateImage(registry, spec, env.SOURCE_SHA));
  await requirePublicImages(registry, images);
  // The database and CLI images are published separately; a bundle that names a missing image is
  // never reserved, tagged or promoted.
  const dependencies = await verifyDependencyImages(registry, process.cwd());
  const version = JSON.parse(await fs.readFile("server/package.json")).version;
  assertChannelVersion(version, channel);
  const summary = await releaseSummary(version);
  const releases = await listAll("releases");
  const refs = await github("git/matching-refs/tags/frameleaf-v");
  assert(Array.isArray(refs), "Invalid tag reference response");
  const tag = chooseTag(version, releases, refs, env.SOURCE_SHA);
  let existing = releases.find((r) => r.tag_name === tag);
  const matchingRef = refs.find((r) => r.ref === `refs/tags/${tag}`);
  if (matchingRef)
    assert.equal(
      matchingRef.object?.sha,
      env.SOURCE_SHA,
      "Release tag targets another commit",
    );
  const manifest = {
    schemaVersion: 3,
    repository: REPOSITORY,
    sourceCommit: env.SOURCE_SHA,
    tag,
    buildRun: runUrl(env.BUILD_RUN_ID),
    testRun: `${runUrl(testQualification.runId)}/attempts/${testQualification.attempt}`,
    testValidation: testQualification,
    images,
    dependencies: [...dependencies].map(([reference, digest]) => ({
      reference,
      digest,
    })),
    provenance:
      env.SIGN === "1"
        ? `Image/index revision labels and SHA-256 content verified; every image digest is signed with the Frameleaf cosign key (${COSIGN_PUBLIC_KEY}) and carries this manifest as a ${ATTESTATION_TYPE} attestation.`
        : "Image/index revision labels and SHA-256 content verified; BuildKit metadata/SBOM are not a signed provenance claim.",
  };
  if (env.DEPLOY_RUN_ID) {
    assert(/^\d+$/.test(env.DEPLOY_RUN_ID), "Invalid deployment run");
    manifest.deploymentRun = runUrl(env.DEPLOY_RUN_ID);
  }
  const rolloutPercent = parsePercent(env.ROLLOUT_PERCENT);
  assert(
    await currentMainline(env.SOURCE_SHA),
    "Mainline changed during candidate verification",
  );
  existing = await reserveAndStage({
    existing,
    sha: env.SOURCE_SHA,
    tag,
    images,
    reserve: async () => {
      const previous = previousReleaseTag(tag, releases, {
        includePrerelease: isBeta,
      });
      const notes = await github("releases/generate-notes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tag_name: tag,
          target_commitish: env.SOURCE_SHA,
          ...(previous ? { previous_tag_name: previous } : {}),
        }),
      });
      const commits = previous
        ? await commitsSince(previous, env.SOURCE_SHA)
        : [];
      const body = {
        tag_name: tag,
        target_commitish: env.SOURCE_SHA,
        name: tag,
        draft: true,
        prerelease: isBeta,
        body: releaseFlagsBody(
          releaseNotesBody({
            summary,
            messages: commits.map((c) => c.commit.message),
            evidence: `Source: ${env.SOURCE_SHA}\n\nBuild evidence: ${manifest.buildRun}\n\nUse the attached version-matched installation files and release-manifest.json. Verify an image with: cosign verify --key ${COSIGN_PUBLIC_KEY} <image>@<digest>\n\n${notes.body ?? ""}`,
          }),
          { rolloutPercent },
        ),
      };
      return github("releases", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    },
    readVersion: (spec, reference) => registry.read(spec.image, reference),
    writeVersion: (spec, image, versionTag) =>
      tagImage(registry, spec, image, versionTag),
  });
  if (!existing.draft) {
    if (env.GITHUB_OUTPUT)
      await fs.appendFile(env.GITHUB_OUTPUT, `tag=${tag}\n`);
    console.log(
      `Release ${tag} already exists for this verified source; existing installation assets are retained.`,
    );
    return;
  }
  const directory = path.join(
    env.RUNNER_TEMP || ".cache",
    "frameleaf-release",
    tag,
  );
  const assets = await createBundle(
    directory,
    process.cwd(),
    tag,
    manifest,
    dependencies,
    { channel },
  );
  if (env.SIGN === "1") {
    const signed = signImages(
      images,
      path.join(directory, "release-manifest.json"),
    );
    console.log(`Signed and verified ${signed.length} image digests.`);
  }
  // Check the bundle exactly as Manager will (signatures included when signed) before anything is uploaded.
  const { verifyBundle } = require("./verify-release-bundle.cjs");
  await verifyBundle(directory, tag, {
    authenticate: env.SIGN === "1",
    channel,
  });
  await requireTestQualification(env.SOURCE_SHA, ci, testQualification);
  assert(
    await currentMainline(env.SOURCE_SHA),
    "Mainline changed before promotion; draft/version tags retained for inspection",
  );
  // Registry aliases cannot be atomic across eight repositories/variants.
  // Install assets pin a version tag that this workflow refuses to overwrite; a retry resumes any partial alias update.
  execFileSync(
    "gh",
    ["release", "upload", tag, ...assets, "--repo", REPOSITORY, "--clobber"],
    { stdio: "inherit" },
  );
  // The draft is not visible at releases/tags/{tag}; read it by id.
  const missing = missingManagerAssets(await github(`releases/${existing.id}`));
  assert.deepEqual(
    missing,
    [],
    `Draft ${tag} is missing Manager assets: ${missing.join(", ")}`,
  );
  if (isBeta) {
    for (let i = 0; i < VARIANTS.length; i++) {
      await tagImage(registry, VARIANTS[i], images[i], "beta");
    }
    execFileSync(
      "gh",
      [
        "release",
        "edit",
        tag,
        "--repo",
        REPOSITORY,
        "--draft=false",
        "--prerelease",
        "--latest=false",
      ],
      { stdio: "inherit" },
    );
    if (env.GITHUB_OUTPUT)
      await fs.appendFile(env.GITHUB_OUTPUT, `tag=${tag}\n`);
    console.log(
      `Published beta ${tag} with ${images.length} verified image variants and ${assets.length} installation assets.`,
    );
    return;
  }
  for (let i = 0; i < VARIANTS.length; i++) {
    await tagImage(registry, VARIANTS[i], images[i], "release");
    await tagImage(registry, VARIANTS[i], images[i], "latest");
  }
  execFileSync(
    "gh",
    ["release", "edit", tag, "--repo", REPOSITORY, "--draft=false", "--latest"],
    { stdio: "inherit" },
  );
  if (env.GITHUB_OUTPUT) await fs.appendFile(env.GITHUB_OUTPUT, `tag=${tag}\n`);
  console.log(
    `Published ${tag} with ${images.length} verified image variants and ${assets.length} installation assets.`,
  );
}
module.exports = {
  commitsSince,
  reuseAnnotations,
  REPOSITORY,
  SOURCE,
  VARIANTS,
  INSTALL_FILES,
  MANAGER_ASSETS,
  missingManagerAssets,
  checkReleaseAssets,
  variant,
  validateBuildInput,
  onForgejo,
  buildEvent,
  validateIndex,
  validateImageConfig,
  trustedRun,
  requireTestQualification,
  forgejoAsGithub,
  githubJobNames,
  runFromUrl,
  FORGEJO_SOURCE,
  isPrereleaseVersion,
  releaseChannel,
  assertChannelVersion,
  chooseTag,
  previousReleaseTag,
  releaseNotesBody,
  verifyImage,
  createBundle,
  DEPENDENCY_IMAGES,
  verifyDependencyImages,
  hash,
  checkedResponse,
  Registry,
  reserveAndStage,
  identicalBuildInputs,
  verifyReuse,
  candidateImage,
  planReuse,
  deployTestImages,
  resolveCandidate,
  releaseFlagsBody,
  releaseFlags,
  signImages,
  cosign,
  github,
  COSIGN_PUBLIC_KEY,
  COSIGN_PREVIOUS_PUBLIC_KEY,
  parsePercent,
  ATTESTATION_TYPE,
};
if (require.main === module) {
  (async () => {
    if (process.argv[2] === "build-matrix") {
      const matrix = validateBuildInput(process.env);
      await fs.appendFile(
        process.env.GITHUB_OUTPUT,
        `matrix=${JSON.stringify(matrix)}\n`,
      );
    } else if (process.argv[2] === "merge-candidate") await mergeCandidate();
    else if (process.argv[2] === "release") await release();
    else if (process.argv[2] === "plan-reuse") await planReuse();
    else if (process.argv[2] === "reuse-candidate") await reuseCandidate();
    else if (process.argv[2] === "deploy-test-images") await deployTestImages();
    else if (process.argv[2] === "resolve-candidate") await resolveCandidate();
    else if (process.argv[2] === "release-flags") await releaseFlags();
    else if (process.argv[2] === "check-release-assets")
      await checkReleaseAssets(process.argv[3]);
    else
      throw new Error(
        "Expected build-matrix, merge-candidate, plan-reuse, reuse-candidate, deploy-test-images, resolve-candidate, release, release-flags or check-release-assets",
      );
  })().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
