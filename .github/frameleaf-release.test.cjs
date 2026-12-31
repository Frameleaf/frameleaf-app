const assert = require("node:assert/strict");
// FL-1683: these cases model GitHub; a CI runner's own GITHUB_SERVER_URL (a Forgejo address) must not
// switch them to the Forgejo path. frameleaf-release-forgejo.test.cjs sets it explicitly per case.
delete process.env.GITHUB_SERVER_URL;
const test = require("node:test");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const {
  commitsSince,
  VARIANTS,
  SOURCE,
  INSTALL_FILES,
  MANAGER_ASSETS,
  missingManagerAssets,
  checkReleaseAssets,
  validateBuildInput,
  validateIndex,
  validateImageConfig,
  trustedRun,
  requireTestQualification,
  chooseTag,
  previousReleaseTag,
  releaseNotesBody,
  deployTestImages,
  verifyImage,
  createBundle,
  verifyDependencyImages,
  checkedResponse,
  hash,
  Registry,
  reserveAndStage,
  releaseFlags,
} = require("./frameleaf-release.cjs");
const sha = "a".repeat(40);
const digest = (n) => `sha256:${String(n).repeat(64)}`;
const clone = (v) => structuredClone(v);

test("deployment images use current server and ML archives without published release lookup", async (t) => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "frameleaf-current-archives-"),
  );
  const fetch = t.mock.method(globalThis, "fetch", () => {
    assert.fail(
      "Current-source archive deployment must not read published releases",
    );
  });
  const registry = {
    read: () =>
      assert.fail(
        "Current-source archive deployment must not resolve registry images",
      ),
  };
  try {
    for (const directory of ["server", "ml"]) {
      await fs.mkdir(path.join(root, directory));
      await fs.writeFile(
        path.join(root, directory, "image.tar"),
        "fixture-only archive sentinel",
      );
    }
    const envFile = path.join(root, "github-env");
    const env = {
      GITHUB_REPOSITORY: "Frameleaf/frameleaf-app",
      GITHUB_SHA: sha,
      RUNNER_TEMP: root,
      GITHUB_ENV: envFile,
      SERVER_BUILT: "true",
      ML_BUILT: "true",
    };
    await deployTestImages(env, registry);
    assert.equal(
      await fs.readFile(envFile, "utf8"),
      `SERVER_ARCHIVE=${path.join(root, "server/image.tar")}\nML_ARCHIVE=${path.join(root, "ml/image.tar")}\n`,
    );
    assert.equal(fetch.mock.callCount(), 0);
    await fs.unlink(path.join(root, "ml/image.tar"));
    await fs.writeFile(envFile, "existing environment\n");
    await assert.rejects(deployTestImages(env, registry), { code: "ENOENT" });
    assert.equal(await fs.readFile(envFile, "utf8"), "existing environment\n");
    assert.equal(fetch.mock.callCount(), 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

function fixture(spec = VARIANTS[0]) {
  const entries = new Map();
  const manifests = spec.platforms.map((platform, i) => {
    const [os, architecture] = platform.split("/");
    const config = {
      os,
      architecture,
      config: {
        Labels: {
          "org.opencontainers.image.source": SOURCE,
          "org.opencontainers.image.revision": sha,
          "org.frameleaf.build.variant": spec.device + spec.suffix,
        },
      },
    };
    const configBytes = JSON.stringify(config);
    const configDigest = hash(configBytes);
    entries.set(configDigest, {
      digest: configDigest,
      json: config,
      size: configBytes.length,
    });
    const manifest = {
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      config: { digest: configDigest, size: configBytes.length },
    };
    const manifestBytes = JSON.stringify(manifest);
    const manifestDigest = hash(manifestBytes);
    entries.set(manifestDigest, {
      digest: manifestDigest,
      json: manifest,
      size: manifestBytes.length,
    });
    return {
      mediaType: manifest.mediaType,
      digest: manifestDigest,
      size: manifestBytes.length,
      platform: { os, architecture },
    };
  });
  const index = {
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.index.v1+json",
    annotations: {
      "org.opencontainers.image.source": SOURCE,
      "org.opencontainers.image.revision": sha,
      "org.frameleaf.build.variant": spec.device + spec.suffix,
    },
    manifests,
  };
  const result = {
    json: index,
    digest: hash(JSON.stringify(index)),
    size: JSON.stringify(index).length,
  };
  const registry = {
    read: async (_image, ref) =>
      ref.startsWith("commit-") ? result : entries.get(ref),
  };
  return { index, entries, registry, result };
}

test("every supported image variant has an explicit native build contract", () => {
  assert.equal(VARIANTS.length, 5);
  for (const spec of VARIANTS) {
    const env = {
      IMAGE: spec.image,
      SUFFIX: spec.suffix,
      DEVICE: spec.device,
      PLATFORMS: spec.platforms.join(","),
      TARGET: spec.target,
      CONTEXT: spec.context,
      DOCKERFILE: spec.dockerfile,
      SOURCE_SHA: sha,
      GITHUB_SHA: sha,
      GITHUB_REPOSITORY: "Frameleaf/frameleaf-app",
      GITHUB_REF: "refs/heads/main",
      GITHUB_EVENT_NAME: "push",
    };
    assert.deepEqual(
      validateBuildInput(env).map(({ platform, runner }) => ({
        platform,
        runner,
      })),
      spec.platforms.map((platform) => ({
        platform,
        runner:
          platform === "linux/amd64" ? "ubuntu-24.04" : "ubuntu-24.04-arm",
      })),
    );
    for (const patch of [
      { GITHUB_REF: "refs/heads/feature" },
      { GITHUB_EVENT_NAME: "pull_request" },
      { GITHUB_REPOSITORY: "attacker/app" },
      { SOURCE_SHA: "b".repeat(40) },
      { TARGET: "" },
      { CONTEXT: "../other" },
      { PLATFORMS: "linux/ppc64le" },
    ])
      assert.throws(() => validateBuildInput({ ...env, ...patch }));
  }
  assert.equal(
    VARIANTS.some((v) => v.target !== "prod"),
    false,
  );
});

test("index requires every expected platform, once, with actual source metadata", () => {
  const { index } = fixture();
  assert.equal(validateIndex(index, VARIANTS[0], sha).size, 2);
  for (const mutate of [
    (v) => v.manifests.pop(),
    (v) => v.manifests.push(v.manifests[0]),
    (v) => {
      v.annotations["org.opencontainers.image.revision"] = "b".repeat(40);
    },
    (v) => {
      v.annotations["org.opencontainers.image.source"] =
        "https://github.com/immich-app/immich";
    },
    (v) => {
      v.manifests[0].platform.architecture = "ppc64le";
    },
    (v) => {
      v.manifests[0].size = -1;
    },
    (v) => {
      v.mediaType = "application/vnd.oci.image.manifest.v1+json";
    },
  ]) {
    const invalid = clone(index);
    mutate(invalid);
    assert.throws(() => validateIndex(invalid, VARIANTS[0], sha));
  }
});

test("only attestation descriptors linked to an actual image can have unknown platform", () => {
  const { index } = fixture();
  const attestation = {
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    size: 200,
    digest: digest(5),
    platform: { os: "unknown", architecture: "unknown" },
    annotations: {
      "vnd.docker.reference.type": "attestation-manifest",
      "vnd.docker.reference.digest": index.manifests[0].digest,
    },
  };
  index.manifests.push(attestation);
  assert.equal(validateIndex(index, VARIANTS[0], sha).size, 2);
  attestation.annotations["vnd.docker.reference.digest"] = digest(9);
  assert.throws(() => validateIndex(index, VARIANTS[0], sha), /Orphan/);
  delete attestation.annotations["vnd.docker.reference.type"];
  assert.throws(
    () => validateIndex(index, VARIANTS[0], sha),
    /not an attestation/,
  );
});

test("full verification follows each platform manifest through its image config", async () => {
  const { registry, result, entries } = fixture();
  const verified = await verifyImage(registry, VARIANTS[0], sha);
  assert.equal(verified.digest, result.digest);
  assert.deepEqual(verified.platforms, ["linux/amd64", "linux/arm64"]);
  const config = [...entries.values()].find((e) => e.json.config?.Labels);
  config.json.config.Labels["org.opencontainers.image.revision"] = "b".repeat(
    40,
  );
  await assert.rejects(
    verifyImage(registry, VARIANTS[0], sha),
    /Wrong image source revision/,
  );
});

test("an existing same-source ML tag must contain the qualified amd64 worker", async () => {
  for (const device of ["cpu", "openvino"]) {
    const spec = VARIANTS.find(
      (v) => v.image === "frameleaf-machine-learning" && v.device === device,
    );
    const { registry, index } = fixture(spec);
    const amd64 = index.manifests.find(
      ({ platform }) => platform.architecture === "amd64",
    );
    await verifyImage(registry, spec, sha, undefined, amd64.digest);
    await verifyImage(registry, spec, sha, undefined, "");
    await assert.rejects(
      verifyImage(registry, spec, sha, undefined, hash("substituted manifest")),
      /Candidate tag differs from the qualified worker manifest/,
    );
    await assert.rejects(
      verifyImage(registry, spec, sha, undefined, "not-a-digest"),
      /Invalid qualified worker digest/,
    );
  }
});

test("index labels cannot disguise wrong image configuration or descriptor size", async () => {
  const first = fixture();
  first.index.manifests[0].size++;
  await assert.rejects(
    verifyImage(first.registry, VARIANTS[0], sha),
    /size differs/,
  );
  const second = fixture();
  const config = [...second.entries.values()].find(
    (e) => e.json.config?.Labels,
  );
  config.json.architecture = "s390x";
  await assert.rejects(
    verifyImage(second.registry, VARIANTS[0], sha),
    /platform differs/,
  );
  assert.throws(() =>
    validateImageConfig({ config: { Labels: {} } }, VARIANTS[0], sha),
  );
});

test("all seven ML manifests qualify only for their declared variant/platform set", async () => {
  for (const spec of VARIANTS.slice(1)) {
    const f = fixture(spec);
    const result = await verifyImage(f.registry, spec, sha);
    assert.equal(result.suffix, spec.suffix);
    assert.deepEqual(result.platforms, [...spec.platforms].sort());
    if (spec.suffix)
      assert.throws(() => validateIndex(f.index, VARIANTS[1], sha), /variant/);
  }
});

test("manual releases require a successful canonical exact-SHA Docker run", () => {
  const run = {
    head_sha: sha,
    head_branch: "main",
    head_repository: { full_name: "Frameleaf/frameleaf-app" },
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
    path: ".github/workflows/docker.yml",
  };
  assert.equal(trustedRun(run, sha), true);
  for (const patch of [
    { conclusion: "failure" },
    { event: "pull_request" },
    { path: ".github/workflows/other.yml" },
    { head_sha: "b".repeat(40) },
    { status: "in_progress" },
    { head_repository: { full_name: "attacker/app" } },
  ])
    assert.equal(trustedRun({ ...run, ...patch }, sha), false);
});

// Names are the resolved Test workflow jobs, including both native runner matrix members.
// These fixtures model GitHub responses; only the production validator decides qualification.
const testJobNames = [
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
];
function testQualificationFixture() {
  const run = {
    id: 42,
    run_attempt: 2,
    updated_at: "2026-10-04T04:00:00Z",
    head_sha: sha,
    head_branch: "main",
    head_repository: { full_name: "Frameleaf/frameleaf-app" },
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
    path: ".github/workflows/test.yml",
  };
  const jobs = testJobNames.map((name, index) => ({
    id: 100 + index,
    run_id: 42,
    head_sha: sha,
    head_branch: "main",
    workflow_name: "Test",
    name,
    status: "completed",
    conclusion: "success",
  }));
  const fixture = { run, runs: [run], jobs, finalRun: undefined };
  fixture.request = async (endpoint) => {
    if (
      endpoint ===
      `actions/workflows/test.yml/runs?head_sha=${sha}&per_page=100`
    )
      return { total_count: fixture.runs.length, workflow_runs: fixture.runs };
    if (endpoint === "actions/runs/42") return fixture.finalRun || fixture.run;
    const page =
      /^actions\/runs\/42\/attempts\/2\/jobs\?per_page=50&page=(\d+)$/.exec(
        endpoint,
      );
    if (page)
      return {
        total_count: fixture.jobs.length,
        jobs: fixture.jobs.slice((page[1] - 1) * 50, page[1] * 50),
      };
    throw new Error(`Unexpected qualification endpoint: ${endpoint}`);
  };
  return fixture;
}
test("same-SHA Test qualification requires every real non-mobile job, including every E2E lane and shard", async () => {
  const fixture = testQualificationFixture();
  const evidence = await requireTestQualification(sha, fixture.request);
  assert.equal(evidence.runId, 42);
  assert.equal(evidence.attempt, 2);
  assert.equal(evidence.jobs.length, 76);
  assert.equal(
    evidence.jobs.filter((job) =>
      job.name.startsWith("End-to-End Tests (Server & CLI)"),
    ).length,
    17,
  );
  assert.equal(
    evidence.jobs.filter((job) => job.name.startsWith("End-to-End Tests (Web)"))
      .length,
    14,
  );
  assert.equal(
    evidence.jobs.some(
      (job) =>
        job.name ===
        "End-to-End Tests (Server & CLI) (ubuntu-24.04-arm, buddy)",
    ),
    false,
  );
});
test("the qualification job catalog covers every Test workflow axis, shard and exclusion", async () => {
  const source = await fs.readFile(
    path.join(__dirname, "workflows/test.yml"),
    "utf8",
  );
  const { load } = createRequire(
    path.join(__dirname, "../server/package.json"),
  )("js-yaml");
  const workflow = load(source);
  const scopeRun = workflow.jobs["e2e-scope"].steps[0].run;
  const scopeFor = (event) => {
    const directory = fsSync.mkdtempSync(path.join(os.tmpdir(), "e2e-scope-"));
    const output = path.join(directory, "output");
    execFileSync("bash", ["-euc", scopeRun], {
      env: { ...process.env, EVENT_NAME: event, GITHUB_OUTPUT: output },
    });
    const values = Object.fromEntries(
      fsSync
        .readFileSync(output, "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), JSON.parse(line.slice(index + 1))];
        }),
    );
    fsSync.rmSync(directory, { recursive: true });
    return values;
  };
  const resolvedFor = (event) => {
    const scope = scopeFor(event);
    return Object.values(workflow.jobs).flatMap(({ name, strategy }) => {
      if (!name || name === "End-to-End Scope") return [];
      if (!strategy?.matrix) return [name];
      const { exclude: declared = [], ...axes } = strategy.matrix;
      const output =
        typeof declared === "string"
          ? /^\$\{\{ fromJSON\(needs\.e2e-scope\.outputs\.([a-z-]+)\) \}\}$/.exec(
              declared,
            )?.[1]
          : undefined;
      const exclude = output ? scope[output] : declared;
      assert(Array.isArray(exclude), `Unresolved matrix exclude for ${name}`);
      const combinations = Object.entries(axes).reduce(
        (rows, [key, values]) =>
          rows.flatMap((row) =>
            values.map((value) => ({ ...row, [key]: value })),
          ),
        [{}],
      );
      return combinations
        .filter(
          (row) =>
            !exclude.some((entry) =>
              Object.entries(entry).every(([key, value]) => row[key] === value),
            ),
        )
        .map(
          (row) =>
            `${name} (${Object.keys(axes)
              .map((key) => row[key])
              .join(", ")})`,
        );
    });
  };
  // FL-1733: the dispatched candidate is exactly what the release gate requires.
  assert.deepEqual(
    resolvedFor("workflow_dispatch").sort(),
    [...testJobNames].sort(),
  );
  // Pull requests and hourly main runs use the same lanes minus every Arm e2e lane.
  for (const event of ["pull_request", "schedule"])
    assert.deepEqual(
      resolvedFor(event).sort(),
      testJobNames.filter((name) => !name.includes("ubuntu-24.04-arm")).sort(),
    );
});
test("FL-1733: an x86-only push run cannot qualify a release, and cannot retire its candidate", async () => {
  const pushOnly = testQualificationFixture();
  pushOnly.run.event = "push";
  await assert.rejects(
    requireTestQualification(sha, pushOnly.request),
    /no dispatched release-candidate run/,
  );
  // A dispatch without its Arm lanes is refused by name.
  const noArm = testQualificationFixture();
  noArm.jobs = noArm.jobs.filter(
    (job) => !job.name.includes("ubuntu-24.04-arm"),
  );
  await assert.rejects(
    requireTestQualification(sha, noArm.request),
    /missing or duplicate End-to-End/,
  );
  // A push run of the same commit that finishes after the candidate changes nothing.
  const later = testQualificationFixture();
  later.runs = [
    later.run,
    {
      ...later.run,
      id: 43,
      event: "push",
      conclusion: "failure",
      updated_at: "2026-10-04T05:00:00Z",
    },
  ];
  assert.equal((await requireTestQualification(sha, later.request)).runId, 42);
  // A newer failed candidate of the same commit still retires the older green one.
  const retried = testQualificationFixture();
  retried.runs = [
    retried.run,
    {
      ...retried.run,
      id: 44,
      conclusion: "failure",
      updated_at: "2026-10-04T05:00:00Z",
    },
  ];
  await assert.rejects(
    requireTestQualification(sha, retried.request),
    /not trusted and successful/,
  );
});
test("a green Test rollup cannot qualify missing, failed, skipped or wrong-SHA jobs", async () => {
  for (const name of testJobNames) {
    for (const defect of [
      "missing",
      "failure",
      "skipped",
      "wrong-sha",
      "older-attempt",
    ]) {
      const fixture = testQualificationFixture();
      const job = fixture.jobs.find((job) => job.name === name);
      if (defect === "missing")
        fixture.jobs = fixture.jobs.filter(
          (candidate) => candidate.name !== name,
        );
      if (["failure", "skipped"].includes(defect)) job.conclusion = defect;
      if (defect === "wrong-sha") job.head_sha = "b".repeat(40);
      if (defect === "older-attempt") job.run_attempt = 1;
      await assert.rejects(
        requireTestQualification(sha, fixture.request),
        /Test qualification/,
      );
    }
  }
});
test("Test qualification rejects missing, failed, stale and untrusted runs without falling back to old success", async () => {
  for (const patch of [
    { head_sha: "b".repeat(40) },
    { head_branch: "feature" },
    { head_repository: { full_name: "attacker/app" } },
    { event: "pull_request" },
    { status: "in_progress" },
    { conclusion: "failure" },
    { conclusion: "skipped" },
    { path: ".github/workflows/docker.yml" },
    { run_attempt: 0 },
  ]) {
    const fixture = testQualificationFixture();
    Object.assign(fixture.run, patch);
    await assert.rejects(
      requireTestQualification(sha, fixture.request),
      /Test qualification/,
    );
  }
  const absent = testQualificationFixture();
  absent.runs = [];
  await assert.rejects(
    requireTestQualification(sha, absent.request),
    /Test qualification/,
  );
  const newer = testQualificationFixture();
  newer.runs.push({ ...newer.run, id: 43, conclusion: "failure" });
  await assert.rejects(
    requireTestQualification(sha, newer.request),
    /Test qualification/,
  );
  const rerun = testQualificationFixture();
  rerun.finalRun = { ...rerun.run, run_attempt: 3 };
  await assert.rejects(
    requireTestQualification(sha, rerun.request),
    /Test qualification/,
  );
  const olderRunRerun = testQualificationFixture();
  olderRunRerun.runs.push({
    ...olderRunRerun.run,
    id: 41,
    updated_at: "2026-10-04T05:00:00Z",
    conclusion: "failure",
  });
  await assert.rejects(
    requireTestQualification(sha, olderRunRerun.request),
    /Test qualification/,
  );
});
test("Test qualification refuses newer run evidence created during job validation", async (t) => {
  for (const change of [
    { id: 43, status: "in_progress", conclusion: null },
    { id: 43, conclusion: "failure" },
    { id: 43 },
    { id: 41, run_attempt: 3, conclusion: "failure" },
    { id: 42, run_attempt: 3, status: "in_progress", conclusion: null },
  ]) {
    await t.test(JSON.stringify(change), async () => {
      const fixture = testQualificationFixture();
      const request = async (endpoint) => {
        const response = await fixture.request(endpoint);
        if (response.jobs) {
          fixture.runs = [
            fixture.run,
            {
              ...fixture.run,
              ...change,
              updated_at: "2026-10-04T05:00:00Z",
            },
          ];
        }
        return response;
      };
      await assert.rejects(
        requireTestQualification(sha, request),
        /Test qualification/,
      );
    });
  }
});
test("Test qualification refuses incomplete final run inventory", async () => {
  for (const total of [undefined, null, 101, "1"]) {
    const fixture = testQualificationFixture();
    let reads = 0;
    const request = async (endpoint) => {
      const response = await fixture.request(endpoint);
      if (response.workflow_runs && ++reads === 2)
        return { ...response, total_count: total };
      return response;
    };
    await assert.rejects(
      requireTestQualification(sha, request),
      /Test qualification: incomplete runs response/,
    );
  }
});
test("Test qualification rejects untrusted, duplicate and incomplete job evidence", async () => {
  for (const patch of [
    { run_id: 41 },
    { head_branch: "feature" },
    { workflow_name: "Deploy" },
    { status: "in_progress" },
    { id: 0 },
  ]) {
    const fixture = testQualificationFixture();
    Object.assign(fixture.jobs[0], patch);
    await assert.rejects(
      requireTestQualification(sha, fixture.request),
      /Test qualification/,
    );
  }
  const duplicate = testQualificationFixture();
  duplicate.jobs.push({ ...duplicate.jobs[0], id: 500 });
  await assert.rejects(
    requireTestQualification(sha, duplicate.request),
    /Test qualification/,
  );
  const sameIdentity = testQualificationFixture();
  sameIdentity.jobs[1].id = sameIdentity.jobs[0].id;
  await assert.rejects(
    requireTestQualification(sha, sameIdentity.request),
    /Test qualification/,
  );
  const partial = testQualificationFixture();
  await assert.rejects(
    requireTestQualification(sha, async (endpoint) => {
      const response = await partial.request(endpoint);
      return response.jobs ? { ...response, total_count: 21 } : response;
    }),
    /Test qualification/,
  );
});
test("Test qualification rejects a truncated run list that could hide a newer failed older-ID attempt", async () => {
  const fixture = testQualificationFixture();
  fixture.runs.push(
    ...Array.from({ length: 99 }, (_, index) => ({
      ...fixture.run,
      id: 43 + index,
      updated_at: "2026-10-04T03:00:00Z",
    })),
  );
  // The omitted 101st record can be an older run ID rerun after the visible green run.
  await assert.rejects(
    requireTestQualification(sha, async (endpoint) => {
      const response = await fixture.request(endpoint);
      return response.workflow_runs
        ? { ...response, total_count: 101 }
        : response;
    }),
    /Test qualification: incomplete runs response/,
  );
});
test("Test qualification rejects missing or malformed run total metadata", async () => {
  for (const total of [undefined, null, -1, 0, "1", 1.5, Infinity]) {
    const fixture = testQualificationFixture();
    await assert.rejects(
      requireTestQualification(sha, async (endpoint) => {
        const response = await fixture.request(endpoint);
        return response.workflow_runs
          ? { ...response, total_count: total }
          : response;
      }),
      /Test qualification: incomplete runs response/,
    );
  }
});
test("promotion revalidation rejects a different Test attempt than the captured qualification", async () => {
  const fixture = testQualificationFixture();
  await assert.rejects(
    requireTestQualification(sha, fixture.request, {
      runId: 42,
      attempt: 1,
      jobs: [],
    }),
    /Test qualification changed/,
  );
  const unchanged = await requireTestQualification(sha, fixture.request);
  assert.deepEqual(
    await requireTestQualification(sha, fixture.request, unchanged),
    unchanged,
  );
});

test("release notes list every commit of a release, however many pages that takes", async () => {
  const all = Array.from({ length: 263 }, (_, n) => ({
    commit: { message: `FL-${n}` },
  }));
  const asked = [];
  const request = async (endpoint) => {
    asked.push(endpoint);
    const query = new URLSearchParams(endpoint.split("?")[1]);
    const size = Number(query.get("per_page"));
    const from = (Number(query.get("page")) - 1) * size;
    assert(size <= 100);
    return {
      total_commits: all.length,
      commits: all.slice(from, from + size),
    };
  };
  const sha = "a".repeat(40);
  assert.deepEqual(await commitsSince("frameleaf-v1.2.0", sha, request), all);
  assert.equal(asked.length, 3);
  assert.match(
    asked[0],
    new RegExp(`^compare/frameleaf-v1\\.2\\.0\\.\\.\\.${sha}\\?`),
  );
  await assert.rejects(
    commitsSince("frameleaf-v1.2.0", sha, async () => ({
      total_commits: 2,
      commits: [],
    })),
    /incomplete/,
  );
});

test("release notes compare from the previous app release, never a manager release", () => {
  const releases = [
    { tag_name: "manager-v0.2.2" },
    { tag_name: "frameleaf-v1.1.0" },
    { tag_name: "frameleaf-v1.1.1" },
    { tag_name: "frameleaf-v1.2.0-rc.1", prerelease: true },
    { tag_name: "frameleaf-v1.1.3", draft: true },
    { tag_name: "frameleaf-v1.10.0" },
  ];
  assert.equal(
    previousReleaseTag("frameleaf-v1.1.2", releases),
    "frameleaf-v1.1.1",
  );
  assert.equal(
    previousReleaseTag("frameleaf-v1.11.0", releases),
    "frameleaf-v1.10.0",
  );
  assert.equal(previousReleaseTag("frameleaf-v1.0.0", releases), null);
  assert.throws(
    () => previousReleaseTag("manager-v0.2.3", releases),
    /Invalid/,
  );
});

test("release notes lead with the user summary and the Jira issues, then build evidence", () => {
  const body = releaseNotesBody({
    summary: "\nDeleting a user now removes all of their files.\n",
    messages: [
      "FL-569 fix: purge every file a deleted user owned (#516)\n\nbody FL-1",
      "FL-10, FC-2: share links (#515)",
      "Merge branch 'main'",
    ],
    evidence: "Source: abc\n",
  });
  assert.equal(
    body,
    "## What's improved\n\nDeleting a user now removes all of their files.\n\n" +
      "## Jira issues resolved\n\n- FL-569: fix: purge every file a deleted user owned (#516)\n- FL-10, FC-2: share links (#515)\n\n" +
      "Source: abc",
  );
  assert.match(
    releaseNotesBody({ summary: "x", messages: [], evidence: "e" }),
    /resolved\n\nNone\n\ne$/,
  );
});

test("independent versions are immutable and only the same source can resume", () => {
  assert.equal(chooseTag("1.0.0", [], [], sha), "frameleaf-v1.0.0");
  assert.equal(chooseTag("1.1.0-rc.1", [], [], sha), "frameleaf-v1.1.0-rc.1");
  const releases = [{ tag_name: "frameleaf-v1.0.0", target_commitish: sha }];
  assert.equal(chooseTag("1.0.0", releases, [], sha), "frameleaf-v1.0.0");
  assert.throws(() => chooseTag("1.0.0", releases, [], "b".repeat(40)), /bump/);
  assert.throws(
    () => chooseTag("1.0.0", [], [{ ref: "refs/tags/frameleaf-v1.0.0" }], sha),
    /bump/,
  );
  assert.equal(
    chooseTag("1.0.0", [{ tag_name: "frameleaf-v3.2.0-15" }], [], sha),
    "frameleaf-v1.0.0",
  );
  for (const invalid of [
    "$(touch surprise)",
    "../1.0.0",
    "1.0",
    "1.0.0+unsafe",
    "1.0.0-1",
  ])
    assert.throws(() => chooseTag(invalid, [], [], sha));
});

test("install bundle keeps :latest in Compose and env and preserves data configuration", async () => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "frameleaf-bundle-test-"),
  );
  try {
    await fs.mkdir(path.join(root, "docker"));
    const installFiles = [
      "docker-compose.yml",
      "docker-compose.rootless.yml",
      "docker-compose.ml-isolated.yml",
      "example.env",
      "hwaccel.ml.yml",
      "hwaccel.transcoding.yml",
    ];
    assert.deepEqual(INSTALL_FILES, installFiles);
    const databaseImage = `ghcr.io/frameleaf/frameleaf-postgres:19beta4-pgvector0.8.7@${digest(2)}`;
    const composeFixture = [
      "services:",
      "  frameleaf-server:",
      "    image: ghcr.io/frameleaf/frameleaf-server:${FRAMELEAF_VERSION:-latest}",
      "    volumes: ['${UPLOAD_LOCATION}:/data']",
      "  frameleaf-machine-learning:",
      "    image: ghcr.io/frameleaf/frameleaf-machine-learning:${FRAMELEAF_VERSION:-latest}",
      "    volumes: ['model-cache:/cache']",
      "  database:",
      `    image: ${databaseImage}`,
      "    environment:",
      "      POSTGRES_DB: ${DB_DATABASE_NAME}",
      "      POSTGRES_USER: ${DB_USERNAME}",
      "      POSTGRES_PASSWORD: ${DB_PASSWORD}",
      "    volumes: ['${DB_DATA_LOCATION}:/var/lib/postgresql']",
      "volumes: {model-cache: {}}",
      "",
    ].join("\n");
    const originals = new Map();
    for (const name of installFiles) {
      const text = name.startsWith("docker-compose")
        ? composeFixture
        : name === "example.env"
          ? "FRAMELEAF_VERSION=latest\nUPLOAD_LOCATION=./library\nDB_DATA_LOCATION=./postgres19\nDB_USERNAME=postgres\nDB_DATABASE_NAME=frameleaf\nDB_PASSWORD=fixture-only\n"
          : "services: {}\n";
      originals.set(name, text);
      await fs.writeFile(path.join(root, "docker", name), text);
    }
    const dir = path.join(root, "bundle");
    const tag = "frameleaf-v3.1.0-12";
    const manifest = {
      schemaVersion: 3,
      repository: "Frameleaf/frameleaf-app",
      tag,
      sourceCommit: sha,
      buildRun: `${SOURCE}/actions/runs/123`,
      provenance: "Fixture-only unsigned build evidence",
      dependencies: [{ reference: databaseImage, digest: digest(2) }],
      images: [
        {
          image: "ghcr.io/frameleaf/frameleaf-server",
          suffix: "",
          digest: digest(3),
          platforms: ["linux/amd64", "linux/arm64"],
          sourceCommit: sha,
        },
        {
          image: "ghcr.io/frameleaf/frameleaf-machine-learning",
          suffix: "",
          digest: digest(4),
          platforms: ["linux/amd64", "linux/arm64"],
          sourceCommit: sha,
        },
        {
          image: "ghcr.io/frameleaf/frameleaf-machine-learning",
          suffix: "-cuda",
          digest: digest(5),
          platforms: ["linux/amd64", "linux/arm64"],
          sourceCommit: sha,
        },
      ],
    };
    const originalManifest = clone(manifest);
    const files = await createBundle(dir, root, tag, manifest);
    const checksummedFiles = [
      ...installFiles,
      "nas-manifest.json",
      "release-manifest.json",
    ];
    const bundleFiles = [...checksummedFiles, "SHA256SUMS"];
    assert.deepEqual(
      files.map((file) => path.relative(dir, file)).sort(),
      [...bundleFiles].sort(),
    );
    assert.deepEqual((await fs.readdir(dir)).sort(), [...bundleFiles].sort());
    const nas = JSON.parse(
      await fs.readFile(path.join(dir, "nas-manifest.json"), "utf8"),
    );
    assert.equal(
      nas.images.server,
      `ghcr.io/frameleaf/frameleaf-server@${digest(3)}`,
    );
    assert.equal(
      nas.images.machineLearning,
      `ghcr.io/frameleaf/frameleaf-machine-learning@${digest(4)}`,
    );
    assert.equal(nas.images.postgres, databaseImage);
    assert.deepEqual(Object.keys(nas).sort(), [
      "buildRun",
      "images",
      "minimumVersions",
      "platforms",
      "schemaVersion",
      "sourceCommit",
      "tag",
    ]);
    assert.deepEqual(Object.keys(nas.images).sort(), [
      "machineLearning",
      "machineLearningVariantPlatforms",
      "machineLearningVariants",
      "postgres",
      "server",
    ]);
    assert.deepEqual(nas.images.machineLearningVariants, {
      cuda: `ghcr.io/frameleaf/frameleaf-machine-learning@${digest(5)}`,
    });
    assert.deepEqual(nas.images.machineLearningVariantPlatforms, {
      cuda: ["linux/amd64", "linux/arm64"],
    });
    assert.equal(nas.sourceCommit, sha);
    assert.equal(nas.buildRun, originalManifest.buildRun);
    assert.deepEqual(nas.platforms, ["linux/amd64", "linux/arm64"]);
    for (const [name, original] of originals) {
      const bundled = await fs.readFile(path.join(dir, name), "utf8");
      // Never pinned to the release (owner 2026-10-18): bundles ship sources unchanged, except a
      // comment naming the exact tag above FRAMELEAF_VERSION=latest.
      assert.equal(
        bundled,
        name === "example.env"
          ? original.replace(
              /^FRAMELEAF_VERSION=latest$/m,
              `# This release: FRAMELEAF_VERSION=${tag}\n$&`,
            )
          : original,
        `${name}: bundle must not pin the release`,
      );
      assert.equal(
        await fs.readFile(path.join(root, "docker", name), "utf8"),
        original,
        `${name}: source configuration changed`,
      );
    }
    const release = JSON.parse(
      await fs.readFile(path.join(dir, "release-manifest.json"), "utf8"),
    );
    const authenticatedAssets = {};
    for (const name of [...installFiles, "nas-manifest.json"])
      authenticatedAssets[name] = hash(await fs.readFile(path.join(dir, name)));
    assert.deepEqual(release, {
      ...originalManifest,
      assets: authenticatedAssets,
    });
    const sums = (await fs.readFile(path.join(dir, "SHA256SUMS"), "utf8"))
      .trim()
      .split("\n");
    // The checksum file covers the other seven assets; it cannot hash itself.
    assert.deepEqual(
      sums.map((line) => line.split("  ")[1]).sort(),
      [...checksummedFiles].sort(),
    );
    for (const line of sums) {
      const [expected, name] = line.split("  ");
      assert.match(expected, /^[a-f0-9]{64}$/);
      assert.equal(
        hash(await fs.readFile(path.join(dir, name))).slice(7),
        expected,
      );
    }
    for (const name of installFiles) {
      const source = path.join(root, "docker", name);
      await fs.unlink(source);
      await assert.rejects(
        createBundle(
          path.join(root, `missing-${name}`),
          root,
          tag,
          clone(originalManifest),
        ),
        { code: "ENOENT" },
        `${name}: missing required input must fail bundling`,
      );
      await fs.writeFile(source, originals.get(name));
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Manager asset check names every asset Manager downloads that a release lacks", async () => {
  // The asset list published on frameleaf-v3.2.0-15, which Manager refused with release_bundle_missing.
  const published = [
    "docker-compose.rootless.yml",
    "docker-compose.yml",
    "example.env",
    "hwaccel.ml.yml",
    "hwaccel.transcoding.yml",
    "release-manifest.json",
    "SHA256SUMS",
    "supported-versions.json",
  ].map((name) => ({ name }));
  assert.deepEqual(missingManagerAssets({ assets: published }), [
    "docker-compose.ml-isolated.yml",
    "nas-manifest.json",
  ]);
  assert.deepEqual(
    missingManagerAssets({ assets: MANAGER_ASSETS.map((name) => ({ name })) }),
    [],
  );
  await assert.rejects(
    checkReleaseAssets("frameleaf-v3.2.0-15", async () => ({
      assets: published,
    })),
    /missing Manager assets: docker-compose\.ml-isolated\.yml, nas-manifest\.json/,
  );
});

test("registry reads reject errors and oversized chunked responses without printing credentials", async () => {
  await assert.rejects(
    checkedResponse(new Response("denied", { status: 403 })),
    /403/,
  );
  await assert.rejects(
    checkedResponse(new Response("too big"), 3),
    /too large/,
  );
  await assert.rejects(
    checkedResponse(
      new Response("ok", { headers: { "content-length": "1024" } }),
      10,
    ),
    /too large/,
  );
  assert.equal(
    (await checkedResponse(new Response("valid"))).toString(),
    "valid",
  );
});

test("registry verifies SHA-256 against the actual received manifest bytes", async (t) => {
  const body = JSON.stringify({ schemaVersion: 2 });
  let reported = hash(body);
  let responseBody = body;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).startsWith("https://ghcr.io/token?"))
      return new Response(JSON.stringify({ token: "test-token" }));
    assert(
      String(url).startsWith(
        "https://ghcr.io/v2/frameleaf/frameleaf-server/manifests/",
      ),
    );
    return new Response(responseBody, {
      headers: { "docker-content-digest": reported },
    });
  });
  const client = new Registry({
    GITHUB_TOKEN: "not-a-real-token",
    GITHUB_ACTOR: "test",
  });
  assert.equal(
    (await client.read("frameleaf-server", "commit-" + sha)).digest,
    hash(body),
  );
  reported = digest(9);
  await assert.rejects(
    client.read("frameleaf-server", "commit-" + sha),
    /manifest hash differs/,
  );
  reported = hash(body);
  responseBody = body + " ";
  await assert.rejects(
    client.read("frameleaf-server", hash(body)),
    /content digest differs/,
  );
  await assert.rejects(
    client.read("other-owner/other-image", "release"),
    /Unknown registry image/,
  );
});

test("a partial version alias failure requires a version bump for a newer candidate", async () => {
  const releases = [];
  const aliases = new Map();
  const events = [];
  const tag = chooseTag("3.1.0", releases, [], sha);
  const specs = VARIANTS.slice(0, 3);
  const images = specs.map((_, i) => ({ digest: digest(i + 1) }));
  await assert.rejects(
    reserveAndStage({
      sha,
      tag,
      images,
      specs,
      reserve: async () => {
        const record = { tag_name: tag, target_commitish: sha, draft: true };
        events.push("reserve");
        releases.push(record);
        return record;
      },
      readVersion: async (spec, ref) => {
        const value = aliases.get(spec.image + ":" + ref);
        if (!value) throw Object.assign(new Error("missing"), { status: 404 });
        return value;
      },
      writeVersion: async (spec, image) => {
        events.push("alias");
        if (events.length === 3)
          throw new Error("interrupted after first alias");
        aliases.set(spec.image + ":" + tag + spec.suffix, image);
      },
    }),
    /interrupted/,
  );
  assert.deepEqual(events, ["reserve", "alias", "alias"]);
  assert.equal(aliases.size, 1);
  assert.throws(() => chooseTag("3.1.0", releases, [], "b".repeat(40)), /bump/);
  assert.equal(chooseTag("3.1.0", releases, [], sha), tag);
  let resumed = 0;
  await reserveAndStage({
    existing: releases[0],
    sha,
    tag,
    images,
    specs,
    reserve: async () => {
      throw new Error("must reuse reserved release");
    },
    readVersion: async (spec, ref) => {
      const value = aliases.get(spec.image + ":" + ref);
      if (!value) throw Object.assign(new Error("missing"), { status: 404 });
      return value;
    },
    writeVersion: async (spec, image) => {
      aliases.set(spec.image + ":" + tag + spec.suffix, image);
      resumed++;
    },
  });
  assert.equal(resumed, 2);
});

test("reserved release mismatch and existing version conflicts never overwrite aliases", async () => {
  const args = {
    sha,
    tag: "frameleaf-v3.1.0-1",
    images: [{ digest: digest(1) }],
    specs: [VARIANTS[0]],
    reserve: async () => {
      throw new Error("not expected");
    },
    readVersion: async () => ({ digest: digest(2) }),
    writeVersion: async () => assert.fail("must not overwrite"),
  };
  await assert.rejects(
    reserveAndStage({
      ...args,
      existing: {
        tag_name: args.tag,
        target_commitish: "b".repeat(40),
        draft: true,
      },
    }),
    /another target/,
  );
  await assert.rejects(
    reserveAndStage({
      ...args,
      existing: { tag_name: args.tag, target_commitish: sha, draft: true },
    }),
    /different content/,
  );
});

test("qualified unchanged reuse retains immutable build source and rejects altered evidence", async () => {
  const { verifyReuse } = require("./frameleaf-release.cjs");
  const f = fixture();
  f.entries.set(f.result.digest, f.result);
  const qualified = "b".repeat(40);
  const manifest = {
    schemaVersion: 3,
    repository: "Frameleaf/frameleaf-app",
    tag: "frameleaf-v3.2.0-1",
    sourceCommit: sha,
    images: [
      {
        image: "ghcr.io/frameleaf/frameleaf-server",
        suffix: "",
        sourceCommit: sha,
        digest: f.result.digest,
      },
    ],
  };
  const inputs = [];
  const result = await verifyReuse(
    f.registry,
    VARIANTS[0],
    qualified,
    manifest,
    (_spec, built, current) => inputs.push([built, current]),
  );
  assert.equal(result.sourceCommit, qualified);
  assert.equal(result.buildSourceCommit, sha);
  assert.equal(result.buildDigest, f.result.digest);
  assert.equal(f.index.annotations["org.opencontainers.image.revision"], sha);
  assert.deepEqual(inputs, [
    [sha, qualified],
    [sha, qualified],
  ]);
  await assert.rejects(
    verifyReuse(f.registry, VARIANTS[0], qualified, manifest, () => {
      throw Error("Image build inputs changed");
    }),
    /inputs changed/,
  );
  for (const mutate of [
    (m) => {
      m.repository = "foreign/app";
    },
    (m) => {
      m.images[0].sourceCommit = qualified;
    },
    (m) => {
      m.images.push(m.images[0]);
    },
    (m) => {
      m.images[0].buildDigest = "latest";
    },
    (m) => {
      m.images[0].buildSourceCommit = qualified;
    },
  ]) {
    const invalid = clone(manifest);
    mutate(invalid);
    await assert.rejects(
      verifyReuse(f.registry, VARIANTS[0], qualified, invalid, () => {}),
    );
  }
  const config = [...f.entries.values()].find((e) => e.json.config?.Labels);
  config.json.config.Labels["org.opencontainers.image.source"] =
    "https://github.com/foreign/app";
  await assert.rejects(
    verifyReuse(f.registry, VARIANTS[0], qualified, manifest, () => {}),
    /source repository/,
  );
});

test("reuse compares original inputs and ancestry, including non-obvious Docker inputs", () => {
  const { identicalBuildInputs } = require("./frameleaf-release.cjs");
  const calls = [];
  identicalBuildInputs(VARIANTS[0], sha, "b".repeat(40), (...args) => {
    calls.push(args);
    return Buffer.from("");
  });
  assert.deepEqual(calls[0], [
    "merge-base",
    "--is-ancestor",
    sha,
    "b".repeat(40),
  ]);
  for (const input of [
    ".pnpmfile.cjs",
    "mise.toml",
    "mise.lock",
    "LICENSE",
    ".dockerignore",
    "packages",
    ".github/workflows/local-multi-runner-build.yml",
  ])
    assert(calls[1].includes(input), input);
  assert.throws(
    () =>
      identicalBuildInputs(VARIANTS[0], sha, "b".repeat(40), (...args) => {
        if (args[0] === "merge-base") throw Error("Non-ancestor stale source");
        return Buffer.from("");
      }),
    /Non-ancestor/,
  );
  assert.throws(
    () =>
      identicalBuildInputs(VARIANTS[0], sha, "b".repeat(40), (...args) =>
        Buffer.from(args[0] === "diff" ? "server/Dockerfile" : ""),
      ),
    /inputs changed/,
  );
});

test("a reused candidate restates the index annotations validateIndex requires", () => {
  const release = require("./frameleaf-release.cjs");
  const spec = release.variant("frameleaf-server", "");
  const image = {
    buildSourceCommit: "a".repeat(40),
    buildDigest: `sha256:${"b".repeat(64)}`,
  };
  const args = release.reuseAnnotations(spec, image, {
    GITHUB_SHA: "c".repeat(40),
    REUSE_RELEASE: "frameleaf-v1.0.0",
  });
  const values = args.filter((_, index) => index % 2 === 1);
  assert.ok(
    args.every((arg, index) => index % 2 === 1 || arg === "--annotation"),
  );
  assert.deepEqual(values, [
    `index:org.opencontainers.image.source=${release.SOURCE}`,
    `index:org.opencontainers.image.revision=${"a".repeat(40)}`,
    `index:org.frameleaf.build.variant=${spec.device}${spec.suffix}`,
    `index:org.frameleaf.reuse.revision=${"c".repeat(40)}`,
    "index:org.frameleaf.reuse.release=frameleaf-v1.0.0",
    `index:org.frameleaf.build.digest=sha256:${"b".repeat(64)}`,
  ]);
});

test("release accepts truthful reused candidate index and rejects changed release provenance or children", async () => {
  const { candidateImage } = require("./frameleaf-release.cjs");
  const f = fixture();
  f.entries.set(f.result.digest, f.result);
  const qualified = "b".repeat(40);
  const manifest = {
    schemaVersion: 3,
    repository: "Frameleaf/frameleaf-app",
    tag: "frameleaf-v3.2.0-1",
    sourceCommit: sha,
    images: [
      {
        image: "ghcr.io/frameleaf/frameleaf-server",
        suffix: "",
        sourceCommit: sha,
        digest: f.result.digest,
      },
    ],
  };
  const index = clone(f.index);
  Object.assign(index.annotations, {
    "org.frameleaf.reuse.release": manifest.tag,
    "org.frameleaf.reuse.revision": qualified,
    "org.frameleaf.build.digest": f.result.digest,
  });
  const candidate = {
    json: index,
    digest: hash(JSON.stringify(index)),
    size: JSON.stringify(index).length,
  };
  f.entries.set(candidate.digest, candidate);
  const registry = {
    read: async (image, reference) =>
      reference === `commit-${qualified}`
        ? candidate
        : f.registry.read(image, reference),
  };
  const result = await candidateImage(
    registry,
    VARIANTS[0],
    qualified,
    async () => manifest,
    () => {},
  );
  assert.equal(result.digest, candidate.digest);
  assert.equal(result.buildDigest, f.result.digest);
  assert.equal(result.buildSourceCommit, sha);
  assert.equal(result.sourceCommit, qualified);
  index.annotations["org.frameleaf.reuse.revision"] = sha;
  await assert.rejects(
    candidateImage(
      registry,
      VARIANTS[0],
      qualified,
      async () => manifest,
      () => {},
    ),
    /reuse revision/,
  );
  index.annotations["org.frameleaf.reuse.revision"] = qualified;
  index.manifests.pop();
  await assert.rejects(
    candidateImage(
      registry,
      VARIANTS[0],
      qualified,
      async () => manifest,
      () => {},
    ),
    /manifest content/,
  );
});

test("manual dispatch rejects existing fresh or reused same-SHA candidates before scheduling builds", async () => {
  const { planReuse } = require("./frameleaf-release.cjs");
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "frameleaf-manual-"),
  );
  const output = path.join(directory, "outputs");
  const env = {
    GITHUB_REPOSITORY: "Frameleaf/frameleaf-app",
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: sha,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_OUTPUT: output,
  };
  try {
    for (const reused of [false, true]) {
      const f = fixture();
      if (reused)
        f.index.annotations["org.frameleaf.reuse.revision"] = "b".repeat(40);
      await fs.writeFile(output, "");
      await assert.rejects(
        planReuse(
          { ...env, GITHUB_SHA: reused ? "b".repeat(40) : sha },
          { read: async () => f.result },
        ),
        /requires a new source revision/,
      );
      assert.equal(await fs.readFile(output, "utf8"), "");
    }
    const refs = [];
    await planReuse(env, {
      read: async (image, ref) => {
        refs.push([image, ref]);
        throw Object.assign(Error("Missing"), { status: 404 });
      },
    });
    assert.equal(refs.length, VARIANTS.length);
    assert.equal(
      await fs.readFile(output, "utf8"),
      "server=true\nserver-release=\nmachine-learning=true\nmachine-learning-release=\n",
    );
    await fs.writeFile(output, "");
    await assert.rejects(
      planReuse(env, {
        read: async () => {
          throw Object.assign(Error("Forbidden"), { status: 403 });
        },
      }),
      /Forbidden/,
    );
    assert.equal(await fs.readFile(output, "utf8"), "");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

// FL-191: the database and CLI images are published separately, so promotion must prove they exist.
async function dependencyRoot(databaseImage) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "frameleaf-deps-"));
  await fs.mkdir(path.join(root, "docker"));
  await fs.mkdir(path.join(root, "server/src/fork-schema"), {
    recursive: true,
  });
  for (const name of INSTALL_FILES) {
    const text = name.startsWith("docker-compose")
      ? [
          "services:",
          "  frameleaf-server:",
          "    image: ghcr.io/frameleaf/frameleaf-server:${FRAMELEAF_VERSION:-latest}",
          "  database:",
          `    image: ${databaseImage}`,
          "",
        ].join("\n")
      : name === "example.env"
        ? "FRAMELEAF_VERSION=latest\n"
        : "services: {}\n";
    await fs.writeFile(path.join(root, "docker", name), text);
  }
  await fs.mkdir(path.join(root, "packaging/nas"), { recursive: true });
  return root;
}
const database = "ghcr.io/frameleaf/frameleaf-postgres:19beta4-pgvector0.8.7";
const published = (entries) => ({
  read: async (image, reference) => {
    const found = entries[`${image}:${reference}`];
    if (!found)
      throw Object.assign(new Error("Remote request failed (404)"), {
        status: 404,
      });
    return { digest: found, json: {}, size: 1 };
  },
});

test("promotion refuses a bundle whose database or CLI image is not published", async () => {
  const root = await dependencyRoot(database);
  try {
    await assert.rejects(
      verifyDependencyImages(
        published({ "frameleaf-cli:latest": digest(2) }),
        root,
      ),
      /frameleaf-postgres:19beta4-pgvector0\.8\.7 is not published/,
    );
    await assert.rejects(
      verifyDependencyImages(
        published({
          "frameleaf-postgres:19beta4-pgvector0.8.7": digest(1),
        }),
        root,
      ),
      /frameleaf-cli:latest is not published/,
    );
    const resolved = await verifyDependencyImages(
      published({
        "frameleaf-postgres:19beta4-pgvector0.8.7": digest(1),
        "frameleaf-cli:latest": digest(2),
      }),
      root,
    );
    assert.equal(resolved.get(database), digest(1));
    // The bundle pins the verified digest; the source Compose file is left as written.
    const dir = path.join(root, "bundle");
    await createBundle(
      dir,
      root,
      "frameleaf-v3.1.0-1",
      {
        sourceCommit: sha,
        images: [
          {
            image: "ghcr.io/frameleaf/frameleaf-server",
            suffix: "",
            digest: digest(3),
            platforms: ["linux/amd64", "linux/arm64"],
          },
          {
            image: "ghcr.io/frameleaf/frameleaf-machine-learning",
            suffix: "",
            digest: digest(4),
            platforms: ["linux/amd64", "linux/arm64"],
          },
        ],
      },
      resolved,
    );
    const nas = JSON.parse(
      await fs.readFile(path.join(dir, "nas-manifest.json"), "utf8"),
    );
    assert.equal(nas.images.postgres, `${database}@${digest(1)}`);
    for (const name of ["docker-compose.yml", "docker-compose.rootless.yml"]) {
      const bundled = await fs.readFile(path.join(dir, name), "utf8");
      assert(bundled.includes(`image: ${database}@${digest(1)}\n`), name);
    }
    await assert.rejects(
      createBundle(
        path.join(root, "unverified"),
        root,
        "frameleaf-v3.1.0-1",
        {},
      ),
      /was not verified and pinned by digest/,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("promotion rejects stale pins, upstream images and unpinned third-party images", async () => {
  for (const [image, pattern] of [
    [`${database}@${digest(3)}`, /no longer resolves to the pinned digest/],
    [
      // Built from parts so the repository-wide upstream-image guard does not match this test.
      ["ghcr.io", "immich-app", "postgres:14-vectorchord0.4.3"].join("/"),
      /must not pull upstream images/,
    ],
    ["docker.io/library/postgres:14", /must be digest-pinned/],
    ["ghcr.io/frameleaf/unknown-image:1", /not a known Frameleaf dependency/],
    // A release-version placeholder never exempts an upstream or third-party image.
    [
      [
        "ghcr.io",
        "immich-app",
        "frameleaf-machine-learning:${FRAMELEAF_VERSION:-latest}",
      ].join("/"),
      /must not pull upstream images/,
    ],
    [
      "docker.io/example/server:${FRAMELEAF_VERSION:-latest}",
      /only the Frameleaf server and ML images may follow the release version/,
    ],
    [
      "ghcr.io/frameleaf/frameleaf-postgres:${FRAMELEAF_VERSION:-latest}",
      /only the Frameleaf server and ML images may follow the release version/,
    ],
  ]) {
    const root = await dependencyRoot(image);
    try {
      await assert.rejects(
        verifyDependencyImages(
          published({
            "frameleaf-postgres:19beta4-pgvector0.8.7": digest(1),
            "frameleaf-cli:latest": digest(2),
          }),
          root,
        ),
        pattern,
        image,
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

test("promotion names private, missing and transient dependency failures separately", async () => {
  const root = await dependencyRoot(database);
  const failing = (status, message = "Remote request failed") => ({
    read: async (image, reference, kind, options) => {
      assert.deepEqual(options, { anonymous: true });
      if (image === "frameleaf-cli") return { digest: digest(2), json: {} };
      throw Object.assign(new Error(message), status ? { status } : {});
    },
  });
  try {
    for (const [registry, pattern] of [
      [failing(401), /is not public \(anonymous registry status 401\)/],
      [failing(403), /is not public \(anonymous registry status 403\)/],
      [failing(404), /is not published \(registry status 404\)/],
      [failing(503), /Transient registry failure reading .*status 503/],
      [
        failing(undefined, "fetch failed"),
        /Transient registry failure .*fetch failed/,
      ],
    ])
      await assert.rejects(verifyDependencyImages(registry, root), pattern);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("dependency reads use an anonymous registry token, as an installation would", async (t) => {
  const body = JSON.stringify({ schemaVersion: 2 });
  const tokenRequests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).startsWith("https://ghcr.io/token?")) {
      tokenRequests.push(init.headers);
      return new Response(JSON.stringify({ token: "anonymous-token" }));
    }
    assert.equal(init.headers.Authorization, "Bearer anonymous-token");
    return new Response(body, {
      headers: { "docker-content-digest": hash(body) },
    });
  });
  const client = new Registry({ GITHUB_TOKEN: "job-token", GITHUB_ACTOR: "x" });
  await client.read("frameleaf-postgres", "latest", "manifests", {
    anonymous: true,
  });
  assert.equal(tokenRequests.length, 1);
  assert.equal(tokenRequests[0].Authorization, undefined);
});

test("public provenance reads omit missing tokens while authenticated calls retain them", async (t) => {
  const { github } = require("./frameleaf-release.cjs");
  const previous = process.env.GITHUB_TOKEN;
  const headers = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    headers.push(options.headers);
    return new Response("{}", { status: 200 });
  });
  try {
    delete process.env.GITHUB_TOKEN;
    await github("actions/runs/123");
    assert.equal(headers[0].Authorization, undefined);
    process.env.GITHUB_TOKEN = "test-token";
    await github("actions/runs/123");
    assert.equal(headers[1].Authorization, "Bearer test-token");
  } finally {
    if (previous === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previous;
  }
});

test("rollback binds each image to its qualified release source while preserving reused builds", async (t) => {
  const qualified = "b".repeat(40);
  const restoreTag = "frameleaf-v3.2.0-1";
  const withdrawnTag = "frameleaf-v3.2.0-2";
  for (const [name, sourceCommit, dryRun] of [
    ["mismatched source in rehearsal", sha, true],
    ["mismatched source before publication", sha, false],
    ["qualified reused build", qualified, true],
  ]) {
    await t.test(name, async (t) => {
      const entries = new Map();
      const images = VARIANTS.map((spec) => {
        const f = fixture(spec);
        entries.set(f.result.digest, f.result);
        for (const [digest, item] of f.entries) entries.set(digest, item);
        return {
          image: `ghcr.io/frameleaf/${spec.image}`,
          suffix: spec.suffix,
          digest: f.result.digest,
          sourceCommit,
          buildSourceCommit: sha,
        };
      });
      const manifest = {
        schemaVersion: 3,
        repository: "Frameleaf/frameleaf-app",
        tag: restoreTag,
        sourceCommit: qualified,
        buildRun: `${SOURCE}/actions/runs/42`,
        images,
      };
      const writes = [];
      t.mock.method(globalThis, "fetch", async (url, options = {}) => {
        const prefix = "https://api.github.com/repos/Frameleaf/frameleaf-app/";
        assert.ok(String(url).startsWith(prefix));
        const endpoint = String(url).slice(prefix.length);
        if ((options.method || "GET") !== "GET") {
          writes.push(endpoint);
          assert.fail(
            "Invalid rollback must fail before any publication write",
          );
        }
        let value;
        if (endpoint === `releases/tags/${withdrawnTag}`)
          value = { id: 2, draft: false, body: "Notes" };
        else if (endpoint === `releases/tags/${restoreTag}`)
          value = {
            tag_name: restoreTag,
            target_commitish: qualified,
            draft: false,
            prerelease: false,
            assets: [{ id: 10, name: "release-manifest.json" }],
          };
        else if (endpoint === "releases/assets/10") value = manifest;
        else if (endpoint === "actions/runs/42")
          value = {
            head_sha: qualified,
            head_branch: "main",
            head_repository: { full_name: "Frameleaf/frameleaf-app" },
            event: "push",
            status: "completed",
            conclusion: "success",
            path: ".github/workflows/docker.yml",
          };
        else assert.fail(`Unexpected rollback fixture endpoint: ${endpoint}`);
        return new Response(JSON.stringify(value), { status: 200 });
      });
      const operation = releaseFlags(
        {
          GITHUB_REPOSITORY: "Frameleaf/frameleaf-app",
          ACTION: "withdraw",
          RELEASE_TAG: withdrawnTag,
          RESTORE_TAG: restoreTag,
          REASON: "Offline fixture",
          DRY_RUN: String(dryRun),
        },
        {
          read: async (_image, reference) => {
            assert.ok(entries.has(reference));
            return entries.get(reference);
          },
        },
        () =>
          assert.fail("Rehearsal or invalid rollback must not sign or publish"),
      );
      if (sourceCommit !== qualified)
        await assert.rejects(operation, /Restored image source differs/);
      else await operation;
      assert.deepEqual(writes, []);
    });
  }
});

test("a rollout without a percentage is refused instead of offering the release to every server", async (t) => {
  const tag = "frameleaf-v3.2.0-2";
  const writes = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    if ((options.method || "GET") !== "GET") writes.push(String(url));
    return new Response(
      JSON.stringify({ id: 2, draft: false, body: "rollout: 10%\n\nNotes" }),
      { status: 200 },
    );
  });
  for (const value of [undefined, "", " "])
    await assert.rejects(
      releaseFlags({
        GITHUB_REPOSITORY: "Frameleaf/frameleaf-app",
        ACTION: "rollout",
        RELEASE_TAG: tag,
        ROLLOUT_PERCENT: value,
        DRY_RUN: "false",
      }),
      /Rollout must be a whole percentage from 0 to 100/,
    );
  assert.deepEqual(writes, []);
});

test("a withdrawal without a restore tag or reason is refused before any release lookup", async (t) => {
  const tag = "frameleaf-v3.2.0-2";
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(String(url));
    return new Response(
      JSON.stringify({ id: 2, draft: false, body: "Notes" }),
      {
        status: 200,
      },
    );
  });
  const base = {
    GITHUB_REPOSITORY: "Frameleaf/frameleaf-app",
    ACTION: "withdraw",
    RELEASE_TAG: tag,
    RESTORE_TAG: "frameleaf-v3.2.0-1",
    REASON: "Broken upgrade",
    DRY_RUN: "false",
  };
  for (const [change, message] of [
    [{ RESTORE_TAG: undefined }, /Give the release tag to restore/],
    [{ RESTORE_TAG: "latest" }, /Give the release tag to restore/],
    [{ RESTORE_TAG: tag }, /Restore another release than the one withdrawn/],
    [{ REASON: undefined }, /A withdrawal needs a reason/],
    [{ REASON: " " }, /A withdrawal needs a reason/],
    [{ REASON: "x".repeat(301) }, /at most 300 characters/],
  ])
    await assert.rejects(
      releaseFlags({ ...base, ...change }, {}, () =>
        assert.fail("must not run"),
      ),
      message,
    );
  assert.deepEqual(calls, []);
});

test("channel version guardrails keep beta prereleases and stable production versions separated", () => {
  const {
    assertChannelVersion,
    isPrereleaseVersion,
    releaseChannel,
  } = require("./frameleaf-release.cjs");
  assert.equal(releaseChannel({}), "stable");
  assert.equal(releaseChannel({ RELEASE_CHANNEL: "beta" }), "beta");
  assert.throws(
    () => releaseChannel({ RELEASE_CHANNEL: "canary" }),
    /Unsupported release channel/,
  );

  assert.equal(isPrereleaseVersion("2.0.0-beta.1"), true);
  assert.equal(isPrereleaseVersion("frameleaf-v2.0.0-rc.2"), true);
  assert.equal(isPrereleaseVersion("2.0.0"), false);
  assert.equal(isPrereleaseVersion("frameleaf-v3.2.0-1"), false);

  assert.doesNotThrow(() => assertChannelVersion("2.0.0", "stable"));
  assert.throws(
    () => assertChannelVersion("2.0.0-beta.1", "stable"),
    /use Deploy beta for prereleases/,
  );
  assert.doesNotThrow(() => assertChannelVersion("2.0.0-beta.1", "beta"));
  assert.doesNotThrow(() => assertChannelVersion("2.0.0-rc.1", "beta"));
  assert.throws(
    () => assertChannelVersion("2.0.0", "beta"),
    /Beta releases require a prerelease version/,
  );
});

test("previousReleaseTag includes prior prereleases only when requested for beta notes", () => {
  const releases = [
    { tag_name: "frameleaf-v1.4.13", prerelease: false },
    { tag_name: "frameleaf-v2.0.0-beta.1", prerelease: true },
    { tag_name: "frameleaf-v2.0.0-beta.2", prerelease: true, draft: true },
  ];
  assert.equal(
    previousReleaseTag("frameleaf-v2.0.0-beta.2", releases),
    "frameleaf-v1.4.13",
  );
  assert.equal(
    previousReleaseTag("frameleaf-v2.0.0-beta.2", releases, {
      includePrerelease: true,
    }),
    "frameleaf-v2.0.0-beta.1",
  );
});

test("beta releaseFlags refuses stable releases and beta withdraw restores only the beta tag", async (t) => {
  const { REPOSITORY } = require("./frameleaf-release.cjs");
  const tag = "frameleaf-v2.0.0-beta.2";
  const restoreTag = "frameleaf-v2.0.0-beta.1";
  const qualified = "a".repeat(40);
  const entries = new Map();
  const images = VARIANTS.map((spec, index) => {
    const configDigest = `sha256:${String(index + 1).padStart(64, "a")}`;
    const config = {
      os: "linux",
      architecture: "amd64",
      config: {
        Labels: {
          "org.opencontainers.image.source": SOURCE,
          "org.opencontainers.image.revision": qualified,
          "org.frameleaf.build.variant": spec.device + spec.suffix,
        },
      },
    };
    const manifests = spec.platforms.map((platform, pIndex) => {
      const arch = platform.split("/")[1];
      const pConfigDigest = `sha256:${String(index * 10 + pIndex + 1).padStart(64, "c")}`;
      const pConfig = {
        ...config,
        architecture: arch,
      };
      const pManifestDigest = `sha256:${String(index * 10 + pIndex + 1).padStart(64, "b")}`;
      entries.set(pConfigDigest, {
        digest: pConfigDigest,
        size: 100,
        json: pConfig,
      });
      entries.set(pManifestDigest, {
        digest: pManifestDigest,
        size: 200,
        json: {
          schemaVersion: 2,
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          config: { digest: pConfigDigest, size: 100 },
        },
      });
      return {
        digest: pManifestDigest,
        size: 200,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        platform: {
          os: "linux",
          architecture: arch,
          ...(arch === "arm64" ? { variant: "v8" } : {}),
        },
      };
    });
    const indexDigest = `sha256:${String(index + 1).padStart(64, "d")}`;
    entries.set(indexDigest, {
      digest: indexDigest,
      size: 300,
      json: {
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        annotations: {
          "org.opencontainers.image.source": SOURCE,
          "org.opencontainers.image.revision": qualified,
          "org.frameleaf.build.variant": spec.device + spec.suffix,
        },
        manifests,
      },
    });
    return {
      image: `ghcr.io/frameleaf/${spec.image}`,
      suffix: spec.suffix,
      digest: indexDigest,
      platforms: spec.platforms,
      sourceCommit: qualified,
    };
  });
  const manifest = {
    schemaVersion: 3,
    repository: REPOSITORY,
    tag: restoreTag,
    sourceCommit: qualified,
    buildRun: `${SOURCE}/actions/runs/777`,
    images,
  };

  // Stable tag is refused on beta channel before any network call.
  await assert.rejects(
    releaseFlags(
      {
        GITHUB_REPOSITORY: REPOSITORY,
        RELEASE_CHANNEL: "beta",
        ACTION: "rollout",
        RELEASE_TAG: "frameleaf-v1.4.13",
        ROLLOUT_PERCENT: "50",
        DRY_RUN: "true",
      },
      {},
      () => assert.fail("must not run"),
    ),
    /Beta rollout\/withdraw requires a prerelease tag/,
  );

  // Dry-run beta withdraw allows restoring a prior prerelease without touching anything.
  const writes = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const endpoint = String(url).replace(
      "https://api.github.com/repos/Frameleaf/frameleaf-app/",
      "",
    );
    if ((options.method || "GET") !== "GET") writes.push(endpoint);
    let value;
    if (endpoint === `releases/tags/${encodeURIComponent(tag)}`)
      value = { id: 20, draft: false, prerelease: true, body: "Beta notes" };
    else if (endpoint === `releases/tags/${encodeURIComponent(restoreTag)}`)
      value = {
        id: 19,
        draft: false,
        prerelease: true,
        tag_name: restoreTag,
        target_commitish: qualified,
        assets: [{ id: 100, name: "release-manifest.json" }],
      };
    else if (endpoint === "releases/assets/100") value = manifest;
    else if (endpoint === "actions/runs/777")
      value = {
        head_sha: qualified,
        head_branch: "main",
        head_repository: { full_name: REPOSITORY },
        event: "workflow_dispatch",
        status: "completed",
        conclusion: "success",
        path: ".github/workflows/docker.yml",
      };
    else assert.fail(`Unexpected beta rollback endpoint: ${endpoint}`);
    return new Response(JSON.stringify(value), { status: 200 });
  });

  await releaseFlags(
    {
      GITHUB_REPOSITORY: REPOSITORY,
      RELEASE_CHANNEL: "beta",
      ACTION: "withdraw",
      RELEASE_TAG: tag,
      RESTORE_TAG: restoreTag,
      REASON: "Beta regression",
      DRY_RUN: "true",
    },
    {
      read: async (_image, reference) => {
        assert.ok(entries.has(reference));
        return entries.get(reference);
      },
    },
    () => assert.fail("Dry run must not sign or tag"),
  );
  assert.deepEqual(writes, []);
});
