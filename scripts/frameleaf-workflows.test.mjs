import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import test from "node:test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { load } = createRequire(path.join(root, "server/package.json"))(
  "js-yaml",
);
const workflow = (name) =>
  load(readFileSync(path.join(root, ".github/workflows", name), "utf8"));
const excluded = new Set([
  "docker.yml",
  "local-multi-runner-build.yml",
  "deploy-production.yml",
  "frameleaf-quality.yml",
  "nsfw-unraid-docker.yml",
]);

test("E2E readiness waits for both the API and worker bootstrap", () => {
  const step = workflow("test.yml").jobs["e2e-tests-server-cli"].steps.find(
    (step) => step.id === "server-ready",
  );
  const directory = mkdtempSync(path.join(tmpdir(), "frameleaf-e2e-ready-"));
  try {
    for (const [name, body] of Object.entries({
      timeout:
        '[[ "$1" == 120s ]] || exit 42\nshift\n[[ "$NEVER_READY" != 1 ]] || exit 124\nexec "$@"',
      curl: 'echo api >> "$CALLS"\n[[ "$API_DELAY" != 1 || -f "$STATE/api" ]] && exit 0\ntouch "$STATE/api"\nexit 1',
      docker:
        'echo "docker $*" >> "$CALLS"\n[[ "$*" == "compose logs --no-color frameleaf-server" ]] || exit 0\nif [[ "$WORKER_DELAY" == 1 && ! -f "$STATE/worker" ]]; then\n  touch "$STATE/worker"\n  echo "Initializing metadata service"\nelse\n  echo "Frameleaf Microservices is running [testing]"\nfi',
      sleep: 'echo waiting >> "$CALLS"',
    })) {
      writeFileSync(path.join(directory, name), `#!/bin/bash\n${body}\n`, {
        mode: 0o755,
      });
    }
    for (const scenario of ["WORKER_DELAY", "API_DELAY", "NEVER_READY"]) {
      const calls = path.join(directory, "calls");
      writeFileSync(calls, "");
      const result = spawnSync(
        "bash",
        ["-e", "-o", "pipefail", "-c", step.run],
        {
          encoding: "utf8",
          timeout: 3000,
          env: {
            ...process.env,
            PATH: `${directory}:${process.env.PATH}`,
            SERVER_PING_URL: "http://fixture.invalid/api/server/ping",
            STATE: directory,
            CALLS: calls,
            [scenario]: "1",
          },
        },
      );
      assert.equal(result.error, undefined);
      const observed = readFileSync(calls, "utf8");
      if (scenario === "NEVER_READY") {
        assert.equal(result.status, 1);
        assert.match(observed, /compose ps/);
        assert.match(
          observed,
          /compose logs --no-color --tail 200 frameleaf-server/,
        );
      } else {
        assert.equal(result.status, 0, result.stderr);
        assert.match(
          observed,
          /waiting/,
          `${scenario} must delay test startup`,
        );
        assert.match(observed, /api/);
        assert.match(observed, /compose logs --no-color frameleaf-server/);
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Studio browser provisioning uses the exact official image and fails closed before qualification", () => {
  const engine = workflow("frameleaf-studio-engine.yml").jobs.engine;
  const step = engine.steps.find(
    (step) => step.name === "Install Chromium for compositor readback",
  );
  const version = JSON.parse(
    readFileSync(path.join(root, "studio/engine-package-lock.json"), "utf8"),
  ).packages["node_modules/playwright"].version;
  assert.equal(version, "1.64.0");
  assert.equal(
    step.env.PLAYWRIGHT_BROWSERS_PATH,
    "${{ runner.temp }}/studio-playwright",
  );
  assert.equal(engine.env.PLAYWRIGHT_BROWSERS_PATH, undefined);
  assert.equal(step["continue-on-error"], undefined);
  assert.ok(
    step.run.includes(
      `mcr.microsoft.com/playwright:v${version}-noble@sha256:06a9939e57531807f8d5fd76ce44b53165ffb7d7501d87ab10e285c20b1e971f`,
    ),
  );
  const directory = mkdtempSync(path.join(tmpdir(), "studio-browser-install-"));
  try {
    mkdirSync(path.join(directory, "bin"));
    mkdirSync(path.join(directory, "node_modules/playwright"), {
      recursive: true,
    });
    writeFileSync(
      path.join(directory, "node_modules/playwright/package.json"),
      JSON.stringify({ version }),
    );
    const calls = path.join(directory, "calls");
    writeFileSync(
      path.join(directory, "bin/docker"),
      `#!/bin/bash
echo "docker $*" >> "$CALLS"
case "$1" in
  create) echo studio-browser-container ;;
  cp)
    [ "$FAIL_COPY" != 1 ] || exit 41
    folder=$(basename "$2")
    mkdir -p "$3/$folder"
    touch "$3/$folder/INSTALLATION_COMPLETE"
    case "$folder" in
      chromium-1248) executable=chrome-linux64/chrome ;;
      chromium_headless_shell-1248) executable=chrome-headless-shell-linux64/chrome-headless-shell ;;
      ffmpeg-1013) executable=ffmpeg-linux ;;
      *) exit 42 ;;
    esac
    [ "$BAD_CACHE" != 1 ] || exit 0
    mkdir -p "$(dirname "$3/$folder/$executable")"
    touch "$3/$folder/$executable"
    chmod +x "$3/$folder/$executable" ;;
esac
`,
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(directory, "bin/npx"),
      '#!/bin/bash\necho "npx $*" >> "$CALLS"\n',
      { mode: 0o755 },
    );
    const env = {
      ...process.env,
      PATH: `${directory}/bin:${process.env.PATH}`,
      CALLS: calls,
      GITHUB_ENV: path.join(directory, "github-env"),
      PLAYWRIGHT_BROWSERS_PATH: path.join(directory, "browsers"),
    };
    const run = (overrides = {}) =>
      spawnSync("bash", ["-e", "-c", step.run], {
        cwd: directory,
        env: { ...env, ...overrides },
        encoding: "utf8",
      });
    assert.equal(run().status, 0);
    assert.equal(
      readFileSync(env.GITHUB_ENV, "utf8"),
      `PLAYWRIGHT_BROWSERS_PATH=${env.PLAYWRIGHT_BROWSERS_PATH}\n`,
    );
    const success = readFileSync(calls, "utf8");
    assert.equal((success.match(/docker cp /g) ?? []).length, 3);
    assert.ok(
      success.includes("npx --no-install playwright install-deps chromium"),
    );
    assert.ok(success.includes("docker rm studio-browser-container"));
    for (const failure of [{ FAIL_COPY: "1" }, { BAD_CACHE: "1" }]) {
      rmSync(env.PLAYWRIGHT_BROWSERS_PATH, { recursive: true, force: true });
      writeFileSync(calls, "");
      assert.notEqual(run(failure).status, 0);
      const failed = readFileSync(calls, "utf8");
      assert.ok(failed.includes("docker rm studio-browser-container"));
      assert.ok(!failed.includes("npx "));
    }
    writeFileSync(calls, "");
    writeFileSync(
      path.join(directory, "node_modules/playwright/package.json"),
      JSON.stringify({ version: "1.61.0" }),
    );
    assert.notEqual(run().status, 0);
    assert.equal(readFileSync(calls, "utf8"), "");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Studio graph recovery preserves the failed gate and generates only genuine fixture answers", () => {
  const steps = workflow("frameleaf-studio-engine.yml").jobs.engine.steps;
  const normal = steps.find((step) => step.id === "adapter_contracts");
  const recovery = steps.find((step) => step.id === "graph_fixture_recovery");
  const upload = steps.find(
    (step) => step.with?.name === "frameleaf-studio-graph-fixture-recovery",
  );
  assert.ok(normal.run.includes("COMMAND_MATRIX_REPORT="));
  assert.ok(normal.run.includes("node studio/tools/adapter.mjs test"));
  assert.equal(normal["continue-on-error"], undefined);
  assert.equal(normal.env?.GRAPH_CONFORMANCE_WRITE, undefined);
  assert.equal(
    recovery.if,
    "${{ failure() && steps.adapter_contracts.outcome == 'failure' }}",
  );
  assert.equal(recovery.env.GRAPH_CONFORMANCE_WRITE, "1");
  assert.equal(recovery["timeout-minutes"], 8);
  assert.equal(recovery["continue-on-error"], undefined);
  assert.ok(
    recovery.run.includes("test -f studio/engine/frameleaf-source.json"),
  );
  assert.ok(recovery.run.includes("cd studio/engine"));
  assert.ok(recovery.run.includes("./node_modules/.bin/vp test run"));
  assert.ok(recovery.run.includes("graph-conformance.test.ts"));
  assert.ok(
    recovery.run.includes(
      "--testNamePattern 'replays every fixture through the engine without drift'",
    ),
  );
  assert.ok(!recovery.run.includes("node studio/tools/adapter.mjs test"));
  assert.ok(recovery.run.includes("node studio/tools/engine.mjs verify"));
  assert.ok(
    recovery.run.includes(
      "git diff --binary -- studio/graph-conformance-v1.json",
    ),
  );
  assert.ok(recovery.run.includes("fixtureInputSha256="));
  assert.ok(recovery.run.includes("sha256sum"));
  assert.ok(
    !/git (?:commit|push)|continue-on-error|\|\| true/.test(recovery.run),
  );
  assert.equal(
    upload.if,
    "${{ always() && steps.graph_fixture_recovery.outcome == 'success' }}",
  );
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.equal(
    upload.uses,
    "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
  );
  assert.ok(
    steps.some((step) =>
      step.run?.includes("node studio/tools/adapter.mjs build"),
    ),
  );
});
test("Studio source recovery retains evidence without bypassing normal preparation", () => {
  const steps = workflow("frameleaf-studio-engine.yml").jobs.engine.steps;
  const prepare = steps.find((step) => step.id === "prepare_source");
  const probe = steps.find((step) => step.id === "source_recovery_receipt");
  const upload = steps.find(
    (step) => step.with?.name === "frameleaf-studio-source-recovery",
  );
  assert.equal(prepare.run, "node studio/tools/engine.mjs prepare");
  assert.equal(prepare.env.STUDIO_SOURCE_RECOVERY, "1");
  assert.equal(prepare["continue-on-error"], undefined);
  assert.ok(probe.if.includes("always()"));
  assert.ok(
    probe.run.includes("$RUNNER_TEMP/frameleaf-studio-source-recovery.json"),
  );
  assert.equal(
    upload.if,
    "${{ always() && steps.source_recovery_receipt.outputs.produced == 'true' }}",
  );
  assert.equal(
    upload.with.path,
    "${{ runner.temp }}/frameleaf-studio-source-recovery.json",
  );
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.equal(
    upload.uses,
    "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
  );
  for (const step of steps.filter((step) =>
    /npm --prefix studio\/engine (?:ci|run build)/.test(step.run ?? ""),
  )) {
    assert.equal(step.if, undefined);
    assert.equal(step["continue-on-error"], undefined);
  }
  const source = readFileSync(
    path.join(root, "studio/tools/engine.mjs"),
    "utf8",
  );
  assert.ok(
    source.indexOf(
      "await admitAdaptedSource(source, configuration.sourceSha256",
    ) < source.indexOf("await rename(generated, engine)"),
  );
  assert.ok(
    source.includes(
      "finally { await rm(scratch, { recursive: true, force: true }); }",
    ),
  );
  assert.ok(source.includes("'Adapted source digest mismatch'"));
});
const owned = readdirSync(path.join(root, ".github/workflows")).filter(
  (name) =>
    /\.ya?ml$/.test(name) &&
    !excluded.has(name) &&
    name !== "jira-issue-key.yml",
);
const required = {
  "Test & Lint Server": [
    "test.yml",
    "server-unit-tests",
    /test "\$RESULT" = success/,
  ],
  "Test Web": ["test.yml", "web-unit-tests", /test "\$RESULT" = success/],
  "Lint Web": ["test.yml", "web-lint", /test "\$RESULT" = success/],
  "Medium Tests (Server)": [
    "test.yml",
    "server-medium-tests",
    /test "\$RESULT" = success/,
  ],
  "Unit Test CLI": ["test.yml", "cli-unit-tests", /ci-unit/],
  "SQL Schema Checks": ["test.yml", "sql-schema-up-to-date", /migrations:run/],
  ShellCheck: ["test.yml", "shellcheck", /ludeeus\/action-shellcheck@/],
  "Docs Build": ["docs-build.yml", "build", /pnpm build/],
  "OpenAPI Clients": ["test.yml", "generated-api-up-to-date", /open-api/],
};
const admission = (
  expression,
  repository,
  headRepo = "external/contributor",
  event = "pull_request",
  extra = {},
) =>
  runInNewContext(expression.replace(/^\$\{\{\s*|\s*\}\}$/g, ""), {
    github: {
      repository,
      event_name: event,
      event: {
        pull_request: { head: { repo: { full_name: headRepo } } },
        created: false,
      },
      ...extra.github,
    },
    vars: extra.vars ?? {},
    inputs: extra.inputs ?? {},
    needs: {
      plan: { outputs: { app: "true", checks: "true" } },
      gate: { result: "success" },
    },
    always: () => true,
    cancelled: () => false,
  });

// FL-1442: the web lint runs in two halves (web-lint-shards) that together cover every file; Lint Web
// (web-lint) is green only when both are.
const WEB_LINT_COMMAND = `. ../scripts/web-lint-half.sh
pnpm exec eslint "$@" --max-warnings 0 --concurrency 2 --cache --cache-strategy content --cache-location .eslintcache
`;
const assertPrimaryWebLint = (job) => {
  assert.deepEqual(job.strategy?.matrix, { half: ["components", "rest"] });
  assert.equal(job.env?.HALF, "${{ matrix.half }}");
  // the two halves lint every file between them, each once
  const half = readFileSync(
    path.join(root, "scripts/web-lint-half.sh"),
    "utf8",
  );
  assert.match(half, /components\) set -- src\/lib\/components ;;/);
  assert.match(
    half,
    /rest\) set -- \. --ignore-pattern 'src\/lib\/components\/\*\*' ;;/,
  );
  const lint = job.steps.find((step) => step.name === "Run linter");
  assert.ok(lint, "Lint Web requires its primary linter step");
  assert.equal(lint.run, WEB_LINT_COMMAND);
  assert.equal(lint.if, "${{ !cancelled() }}");
  assert.equal(lint["continue-on-error"], undefined);
  assert.equal(job["continue-on-error"], undefined);
  assert.equal(
    lint["working-directory"] ?? job.defaults?.run?.["working-directory"],
    "./web",
  );
};

test("upstream roundtrip certification stays retired; Frameleaf quality gates stay (FL-418)", () => {
  for (const file of [
    ".github/workflows/fork-integration.yml",
    ".github/workflows/fork-roundtrip.yml",
    "e2e/docker-compose.fork-roundtrip.yml",
    "scripts/test-fork-roundtrip.sh",
  ]) {
    assert.equal(existsSync(path.join(root, file)), false, file);
  }
  const quality = workflow("frameleaf-quality.yml");
  for (const job of [
    "integration",
    "machine-learning",
    "machine-learning-containers",
    "native-raw",
  ]) {
    assert.ok(quality.jobs[job], `Frameleaf quality keeps ${job}`);
  }
  assert.equal(
    workflow("docker.yml").jobs.integration.uses,
    "./.github/workflows/frameleaf-quality.yml",
  );
  assert.equal(
    readdirSync(path.join(root, "e2e/src/specs/server")).some((name) =>
      /^fork-schema-(certification|roundtrip)/.test(name),
    ),
    false,
  );
});

test("all nine protected checks execute on Frameleaf main PRs", () => {
  for (const [name, [file, id, command]] of Object.entries(required)) {
    const w = workflow(file);
    const j = w.jobs[id];
    assert.equal(j.name, name);
    assert.deepEqual(w.on.pull_request.branches, ["main"]);
    assert.equal(
      w.on.pull_request.paths,
      undefined,
      `${name} must not remain pending due to path filters`,
    );
    const shards = [j.needs ?? []]
      .flat()
      .filter((need) => need !== "plan" && need !== "gate");
    assert.equal(
      shards[0],
      {
        "server-medium-tests": "server-medium-core-tests",
        "server-unit-tests": "server-unit-lanes",
        "web-lint": "web-lint-shards",
        "web-unit-tests": "web-unit-lanes",
      }[id],
      `${name} must execute directly or aggregate every isolated shard`,
    );
    assert.equal(admission(j.if, "Frameleaf/frameleaf-app"), true);
    assert.equal(admission(j.if, "immich-app/immich"), false);
    if (file === "test.yml") {
      for (const development_validation of [false, true]) {
        assert.equal(
          admission(j.if, "Frameleaf/frameleaf-app", "", "pull_request", {
            inputs: { development_validation },
          }),
          true,
        );
        assert.equal(
          admission(j.if, "Frameleaf/frameleaf-app", "", "workflow_dispatch", {
            inputs: { development_validation },
          }),
          !development_validation,
        );
      }
    }
    assert.deepEqual(j.permissions, { contents: "read" });
    assert.match(j.steps.map((s) => s.run ?? s.uses ?? "").join("\n"), command);
    assert.equal(
      j.steps.some((s) => s["continue-on-error"]),
      false,
    );
    if (id === "web-lint") assertPrimaryWebLint(w.jobs["web-lint-shards"]);
  }
});

test("the primary web lint gate cannot be replaced by diagnostics or weakened", () => {
  const job = workflow("test.yml").jobs["web-lint-shards"];
  const command = WEB_LINT_COMMAND;
  for (const change of [
    { run: `${command} || true` },
    { run: command.replace("--max-warnings 0", "--max-warnings 1") },
    { run: command.replace("--concurrency 2", "--concurrency auto") },
    { run: command.replace('eslint "$@"', "eslint src") },
    { if: "failure()" },
    { if: "false" },
    { "continue-on-error": true },
    { "working-directory": "./server" },
  ]) {
    const changed = structuredClone(job);
    Object.assign(
      changed.steps.find((step) => step.name === "Run linter"),
      change,
    );
    assert.throws(() => assertPrimaryWebLint(changed));
  }
  const diagnosticsOnly = structuredClone(job);
  diagnosticsOnly.steps = diagnosticsOnly.steps.filter(
    (step) => step.name !== "Run linter",
  );
  assert.throws(() => assertPrimaryWebLint(diagnosticsOnly));
  assert.throws(() =>
    assertPrimaryWebLint({ ...job, "continue-on-error": true }),
  );
  const oneHalf = structuredClone(job);
  oneHalf.strategy.matrix.half = ["components"];
  assert.throws(() => assertPrimaryWebLint(oneHalf));
});

const assertScriptTestWiring = (job) => {
  const scripts = job.steps;
  assert.equal(job["continue-on-error"], undefined);
  assert.equal(admission(job.if, "Frameleaf/frameleaf-app"), true);
  assert.equal(admission(job.if, "immich-app/immich"), false);
  for (const development_validation of [false, true]) {
    assert.equal(
      admission(job.if, "Frameleaf/frameleaf-app", "", "workflow_dispatch", {
        inputs: { development_validation },
      }),
      !development_validation,
    );
  }
  const install = scripts.findIndex(
    (step) =>
      step.run ===
      "pnpm --filter @frameleaf/scripts --filter 'frameleaf...' --filter 'frameleaf-e2e...' install --frozen-lockfile",
  );
  assert.ok(
    install >= 0,
    "Required locked install must include the server and E2E dependency closures",
  );
  for (const command of [
    "pnpm --filter @frameleaf/scripts test",
    "node --test scripts/frameleaf-workflows.test.mjs scripts/frameleaf-development-workflow.test.mjs scripts/frameleaf-cloud-consumer-workflow.test.mjs",
    "node --test --test-concurrency=1 e2e/src/harness-wait.test.mjs e2e/src/harness-reset.test.mjs e2e/src/harness-http.test.mjs",
    "pnpm --filter frameleaf-e2e exec vitest run --config vitest.harness.config.ts",
    "node --test scripts/frameleaf-branding.test.mjs",
    "node --test scripts/frameleaf-route-inventory.test.mjs",
    "node --test scripts/frameleaf-legacy-names.test.mjs",
  ]) {
    const index = scripts.findIndex((step) => step.run === command);
    assert.ok(
      index > install,
      `Required script command must follow locked install: ${command}`,
    );
    assert.equal(scripts[index].if, undefined);
    assert.equal(scripts[index]["continue-on-error"], undefined);
  }
  assert.equal(scripts[install].if, undefined);
  assert.equal(scripts[install]["continue-on-error"], undefined);
};

test("standalone script tests install locked dependencies and run every workflow contract together", () => {
  assertScriptTestWiring(workflow("test.yml").jobs["script-unit-tests"]);
});

test("script wiring rejects missing contracts, skipped coverage and suppressed failures", () => {
  const job = workflow("test.yml").jobs["script-unit-tests"];
  assertScriptTestWiring(job);
  const installCommand = job.steps.find(
    (step) => step.name === "Install script test dependencies",
  ).run;
  for (const change of [
    { run: installCommand.replace("'frameleaf...'", "frameleaf") },
    { run: installCommand.replace(" --filter 'frameleaf-e2e...'", "") },
    { run: installCommand.replace(" --frozen-lockfile", "") },
    { run: installCommand.replace("--filter @frameleaf/scripts ", "") },
    { run: `${installCommand} || true` },
    { if: "false" },
    { "continue-on-error": true },
  ]) {
    const changed = structuredClone(job);
    Object.assign(
      changed.steps.find(
        (step) => step.name === "Install script test dependencies",
      ),
      change,
    );
    assert.throws(
      () => assertScriptTestWiring(changed),
      JSON.stringify(change),
    );
  }
  const missingInstall = structuredClone(job);
  missingInstall.steps = missingInstall.steps.filter(
    (step) => step.name !== "Install script test dependencies",
  );
  assert.throws(() => assertScriptTestWiring(missingInstall));
  const command = job.steps.find(
    (step) => step.name === "Validate Frameleaf workflow contracts",
  ).run;
  for (const file of [
    "scripts/frameleaf-workflows.test.mjs",
    "scripts/frameleaf-development-workflow.test.mjs",
    "scripts/frameleaf-cloud-consumer-workflow.test.mjs",
  ]) {
    const changed = structuredClone(job);
    changed.steps.find(
      (step) => step.name === "Validate Frameleaf workflow contracts",
    ).run = command
      .split(" ")
      .filter((part) => part !== file)
      .join(" ");
    assert.throws(() => assertScriptTestWiring(changed), file);
  }
  for (const change of [
    { run: `${command} || true` },
    { if: "false" },
    { "continue-on-error": true },
  ]) {
    const changed = structuredClone(job);
    Object.assign(
      changed.steps.find(
        (step) => step.name === "Validate Frameleaf workflow contracts",
      ),
      change,
    );
    assert.throws(() => assertScriptTestWiring(changed));
  }
  for (const name of [
    "Validate E2E request and reset ownership",
    "Validate E2E test lifecycle ownership",
  ]) {
    const missing = structuredClone(job);
    missing.steps = missing.steps.filter((step) => step.name !== name);
    assert.throws(() => assertScriptTestWiring(missing), name);
    for (const change of [{ if: "false" }, { "continue-on-error": true }]) {
      const changed = structuredClone(job);
      Object.assign(
        changed.steps.find((step) => step.name === name),
        change,
      );
      assert.throws(() => assertScriptTestWiring(changed), name);
    }
  }
  const reordered = structuredClone(job);
  const install = reordered.steps.findIndex(
    (step) => step.name === "Install script test dependencies",
  );
  reordered.steps.push(...reordered.steps.splice(install, 1));
  assert.throws(() => assertScriptTestWiring(reordered));
  assert.throws(() =>
    assertScriptTestWiring({ ...job, "continue-on-error": true }),
  );
  assert.throws(() => assertScriptTestWiring({ ...job, if: "false" }));
});

test("delivery has no official-container compatibility lanes", () => {
  assert.equal(
    existsSync(path.resolve(root, ".github/workflows/fork-roundtrip.yml")),
    false,
  );
  assert.equal(
    workflow("frameleaf-quality.yml").jobs["cli-fork-to-official"],
    undefined,
  );
  assert.equal(workflow("docker.yml").jobs.certification, undefined);
  const entry = workflow("test.yml");
  assert.equal(entry.jobs["cloud-consumer-qualification"], undefined);
  assert.equal(entry.on.workflow_dispatch.inputs.candidate_sha, undefined);
  for (const file of readdirSync(path.join(root, ".github/workflows")).filter(
    (name) => /\.ya?ml$/.test(name),
  )) {
    assert.doesNotMatch(
      JSON.stringify(workflow(file)),
      /fork-roundtrip|cli-fork-to-official|cloud-consumer-qualification|inputs\.candidate_sha|fork-schema-(?:certification|origin-upgrade|current-fork-cutover)|test-fork-roundtrip|OFFICIAL_IMMICH_TAG|upstream-migration-manifest/,
      `${file} must not schedule unsupported compatibility or upstream tracking`,
    );
  }
  for (const file of [
    "e2e/docker-compose.fork-roundtrip.yml",
    "scripts/test-fork-roundtrip.sh",
    "scripts/test-fork-roundtrip.test.mjs",
    "e2e/src/specs/server/fork-schema-certification.e2e-spec.ts",
    "e2e/src/specs/server/fork-schema-origin-upgrade.e2e-spec.ts",
    "e2e/src/specs/server/fork-schema-current-fork-cutover.e2e-spec.ts",
  ]) {
    assert.equal(existsSync(path.join(root, file)), false, file);
  }
  const scripts = JSON.parse(
    readFileSync(path.join(root, "e2e/package.json"), "utf8"),
  ).scripts;
  assert.doesNotMatch(
    JSON.stringify(scripts),
    /fork-roundtrip|fork-schema-(?:certification|origin-upgrade|current-fork-cutover)/,
  );
});

test("server E2E diagnostics preserve the failure state before maintenance", () => {
  const steps = workflow("test.yml").jobs["e2e-tests-server-cli"].steps;
  const api = steps.findIndex(
    (step) => step.name === "Run e2e tests (api & cli)",
  );
  const capture = steps[api + 1];
  const prepare = steps[api - 1];
  assert.equal(prepare.name, "Prepare bounded fatal-signal evidence");
  assert.match(prepare.run, /\/sys\/kernel\/tracing\/instances\/frameleaf-/u);
  assert.match(prepare.run, /sig == 7 \|\| sig == 11 \|\| sig == 6/u);
  assert.ok(prepare.run.indexOf('/filter"') < prepare.run.indexOf('/enable"'));
  assert.match(prepare.run, /echo 64 > "\$instance\/buffer_size_kb"/u);
  assert.match(prepare.run, /docker compose ps --quiet frameleaf-server/u);
  assert.match(prepare.run, /docker top "\$container_id" -eo pid,comm/u);
  assert.match(prepare.run, /Server process names unavailable/u);
  assert.match(prepare.run, /Signal observation unavailable/u);
  assert.doesNotMatch(
    prepare.run,
    /strace|core_pattern|trace_pipe|\/proc\/.*environ|pid,args|trace_options/u,
  );
  assert.equal(capture.name, "Capture server diagnostics after API tests");
  assert.equal(
    capture.if,
    "${{ always() && startsWith(matrix.suite, 'api-') }}",
  );
  assert.equal(capture["working-directory"], "./e2e");
  assert.equal(steps[api + 2].name, "Run e2e tests (maintenance)");
  assert.match(capture.run, /docker compose ps --all --quiet/u);
  assert.ok(
    capture.run.includes(
      "docker inspect --format '{{json .Name}} {{json .State}} {{json .RestartCount}}'",
    ),
  );
  assert.match(capture.run, /docker compose logs --no-color --timestamps/u);
  assert.match(capture.run, /> docker-diagnostics-after-api-tests\.txt 2>&1/u);
  assert.match(capture.run, /sudo cat "\$trace_instance\/trace"/u);
  assert.match(capture.run, /sudo rmdir "\$trace_instance"/u);
  assert.doesNotMatch(
    capture.run,
    /docker stats|dmesg|free -h|df -h|\.Config|\.Env/u,
  );
  assert.equal(
    steps.find((step) => step.name === "Capture Docker logs").run,
    // FL-201: the logs include the fake Frameleaf Cloud service the consent specs run against.
    "docker compose -f docker-compose.yml -f docker-compose.frameleaf-cloud-fixture.yml logs --no-color > docker-compose-logs.txt",
  );
  const artifact = steps.find((step) => step.name === "Archive Docker logs");
  assert.equal(artifact.if, "always()");
  assert.deepEqual(artifact.with.path.trim().split("\n"), [
    "e2e/docker-compose-logs.txt",
    "e2e/docker-diagnostics-after-api-tests.txt",
    "e2e/docker-diagnostics-after-maintenance-tests.txt",
    "e2e/docker-upload-transport-logs.txt",
    "e2e/docker-buddy-diagnostics.txt",
    "e2e/docker-buddy-logs.txt",
    "e2e/buddy-evidence.json",
    "e2e/docker-cloud-accounting-logs.txt",
    "e2e/docker-base-path-logs.txt",
  ]);
});

test("hosted NAS fixtures require the pinned TrueNAS library and hashed renderer dependencies", () => {
  const steps = workflow("frameleaf-quality.yml").jobs.integration.steps;
  const python = steps.find(
    (step) => step.name === "Set up the pinned NAS renderer Python",
  );
  const prepare = steps.find(
    (step) => step.name === "Prepare the pinned TrueNAS rendering library",
  );
  const fixtures = steps.find(
    (step) => step.name === "Validate NAS package fixtures",
  );
  assert.ok(python && prepare && fixtures);
  assert.equal(python.with["python-version"], "3.11.17");
  assert.match(python.uses, /^actions\/setup-python@[a-f0-9]{40}$/);
  assert.ok(steps.indexOf(python) < steps.indexOf(prepare));
  assert.ok(steps.indexOf(prepare) < steps.indexOf(fixtures));
  for (const step of [python, prepare, fixtures]) {
    assert.equal(step["continue-on-error"], undefined);
    assert.equal(step.if, undefined);
  }
  assert.match(prepare.run, /https:\/\/github\.com\/truenas\/apps\.git/);
  assert.match(
    prepare.run,
    /fetch --depth=1 origin 99df68c9497e3966d33ee4e0990df7009e3f49a9/,
  );
  assert.match(
    prepare.run,
    /test "\$\(git -C "\$catalog" rev-parse HEAD\)" = 99df68c9497e3966d33ee4e0990df7009e3f49a9/,
  );
  assert.match(prepare.run, /python3 -m venv "\$RUNNER_TEMP\/nas-render-venv"/);
  assert.match(
    prepare.run,
    /python3 -m pip install --index-url https:\/\/pypi\.org\/simple --require-hashes --only-binary=:all: -r packaging\/nas\/requirements-render\.lock/,
  );
  assert.match(prepare.run, /python3 -m pip check/);
  assert.doesNotMatch(prepare.run, /\|\| true|--no-deps|--trusted-host/);
  assert.equal(fixtures.env.FRAMELEAF_REQUIRE_TRUENAS_RENDER, "true");
  assert.equal(fixtures.env.PYTHONDONTWRITEBYTECODE, "1");
  assert.equal(fixtures.env.TRUENAS_LIBRARY, "${{ runner.temp }}/base_v2_3_18");
  assert.equal(
    fixtures.run,
    "node --test --test-concurrency=1 packaging/nas/build.test.cjs",
  );
  const requirements = readFileSync(
    path.join(root, "packaging/nas/requirements-render.lock"),
    "utf8",
  )
    .split("\n")
    .filter((line) => line && !line.startsWith("#"));
  assert.equal(requirements.length, 10);
  for (const requirement of requirements) {
    assert.match(
      requirement,
      /^[A-Za-z0-9_-]+==[0-9.]+(?: --hash=sha256:[a-f0-9]{64})+$/,
    );
  }
});

test("Buddy acceptance runs only on x64 and refuses unsuccessful fixture prerequisites", () => {
  const job = workflow("test.yml").jobs["e2e-tests-server-cli"];
  const prepare = job.steps.find((step) => step.id === "buddy-prepare");
  const start = job.steps.find((step) => step.id === "buddy-fixture");
  const acceptance = job.steps.find((step) => step.id === "buddy-test");
  for (const step of [prepare, start, acceptance]) {
    assert.ok(step);
    assert.equal(step["continue-on-error"], undefined);
    // A failed earlier step must still enter the fail-closed prerequisite check.
    for (const runner of ["ubuntu-24.04", "ubuntu-24.04-arm"]) {
      for (const cancelled of [false, true]) {
        const admitted = runInNewContext(
          step.if.replace(/^\$\{\{\s*|\s*\}\}$/g, ""),
          { matrix: { runner, suite: "buddy" }, cancelled: () => cancelled },
        );
        assert.equal(admitted, runner === "ubuntu-24.04" && !cancelled);
      }
    }
  }
  assert.equal(prepare.run, "bash buddy-fixture-tls.sh");
  assert.equal(
    start.env.BUDDY_PREPARE_OUTCOME,
    "${{ steps.buddy-prepare.outcome }}",
  );
  assert.equal(
    acceptance.env.BUDDY_FIXTURE_OUTCOME,
    "${{ steps.buddy-fixture.outcome }}",
  );
  assert.equal(acceptance.env.FRAMELEAF_BUDDY_BACKUP, "true");
  assert.equal(acceptance["working-directory"], "./server");
  assert.match(
    acceptance.run,
    /pnpm exec vitest run --config test\/vitest\.config\.buddy\.mjs/,
  );
  assert.equal(job["continue-on-error"], undefined);
  for (const [step, key] of [
    [start, "BUDDY_PREPARE_OUTCOME"],
    [acceptance, "BUDDY_FIXTURE_OUTCOME"],
  ]) {
    for (const outcome of ["failure", "skipped", "cancelled", ""]) {
      const result = spawnSync("bash", ["-e", "-c", step.run], {
        encoding: "utf8",
        env: { ...process.env, [key]: outcome },
      });
      assert.equal(result.status, 1, `${step.id}:${outcome}`);
      assert.match(result.stdout, /::error::Two-server Buddy/);
      assert.equal(
        result.stderr,
        "",
        "must refuse before Docker or test execution",
      );
    }
  }
});

test("Buddy cleanup is always admitted on x64 and refuses an unowned directory", () => {
  const steps = workflow("test.yml").jobs["e2e-tests-server-cli"].steps;
  const capture = steps.find(
    (step) => step.name === "Capture redacted Buddy diagnostics",
  );
  const logs = steps.find((step) => step.name === "Capture Buddy app logs");
  const cleanup = steps.find(
    (step) => step.name === "Remove the owned Buddy fixture",
  );
  // The app logs are read before the fixture that produced them is removed.
  assert.ok(steps.indexOf(logs) < steps.indexOf(cleanup));
  for (const step of [capture, logs, cleanup]) {
    assert.ok(step);
    assert.equal(step["continue-on-error"], undefined);
    for (const runner of ["ubuntu-24.04", "ubuntu-24.04-arm"]) {
      assert.equal(
        runInNewContext(step.if.replace(/^\$\{\{\s*|\s*\}\}$/g, ""), {
          matrix: { runner, suite: "buddy" },
          always: () => true,
        }),
        runner === "ubuntu-24.04",
      );
    }
  }
  assert.match(cleanup.run, /test -f "\$BUDDY_ROOT\/\.fl310-buddy-fixture"/);
  assert.match(
    cleanup.run,
    /docker compose -f docker-compose\.buddy\.yml down --volumes --remove-orphans/,
  );
  const dir = mkdtempSync(path.join(tmpdir(), "frameleaf-unowned-buddy-"));
  try {
    // Even a marker cannot authorize deleting a path outside the owned prefix.
    writeFileSync(path.join(dir, ".fl310-buddy-fixture"), "");
    const result = spawnSync("bash", ["-e", "-c", cleanup.run], {
      encoding: "utf8",
      env: { ...process.env, RUNNER_TEMP: tmpdir(), BUDDY_ROOT: dir },
    });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, "", "must refuse before Docker or deletion");
    assert.equal(existsSync(dir), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Buddy artifacts retain sanitized state, evidence and the two app logs, never the environment", () => {
  const steps = workflow("test.yml").jobs["e2e-tests-server-cli"].steps;
  const capture = steps.find(
    (step) => step.name === "Capture redacted Buddy diagnostics",
  );
  assert.match(
    capture.run,
    /status=\{\{\.State\.Status\}\} exit=\{\{\.State\.ExitCode\}\} restarts=\{\{\.RestartCount\}\} image=\{\{\.Image\}\}/,
  );
  assert.match(
    capture.run,
    /\{\{index \.Config\.Labels "com\.docker\.compose\.service"\}\}/,
  );
  const sanitizedLogs = capture.run.match(
    /docker compose -f docker-compose\.buddy\.yml logs --no-color buddy-a buddy-b 2>\/dev\/null \|\n\s+grep -oE '([^'\n]+)' \|\| true/,
  );
  assert.ok(
    sanitizedLogs,
    "Buddy logs must pass through the fixed diagnostic filter",
  );
  const diagnosticFilter = new RegExp(sanitizedLogs[1], "g");
  const diagnostic =
    'BUDDY_RESTORE_DIAGNOSTIC {"category":"coded_error","code":"23505","status":null}';
  const sentinel = "private-fixture-sentinel";
  assert.deepEqual(
    `${sentinel} ${diagnostic} ${sentinel}`.match(diagnosticFilter),
    [diagnostic],
  );
  assert.equal(
    `BUDDY_RESTORE_DIAGNOSTIC {"category":"${sentinel}","code":"UNKNOWN","status":null}`.match(
      diagnosticFilter,
    ),
    null,
  );
  assert.equal(
    `BUDDY_RESTORE_DIAGNOSTIC {"category":"unexpected","code":"${sentinel}","status":null}`.match(
      diagnosticFilter,
    ),
    null,
  );
  assert.doesNotMatch(
    capture.run.replace(sanitizedLogs[0], ""),
    /docker (?:compose[^\n]* logs|logs|inspect(?! --format))|\.Config\.(?:Env|Cmd)|printenv|\benv\b|cat |tar /,
  );
  assert.match(capture.run, /> docker-buddy-diagnostics\.txt 2>&1/);
  assert.match(
    capture.run,
    /cp "\$BUDDY_ROOT\/evidence\/buddy\.json" buddy-evidence\.json/,
  );
  const paths = steps
    .find((step) => step.name === "Archive Docker logs")
    .with.path.trim()
    .split("\n");
  assert.deepEqual(
    paths.filter((entry) => entry.includes("buddy")),
    [
      "e2e/docker-buddy-diagnostics.txt",
      "e2e/docker-buddy-logs.txt",
      "e2e/buddy-evidence.json",
    ],
  );
  // The whole of both app logs, so a lock contender can be named; nothing else is read from the fixture.
  const logs = steps.find((step) => step.name === "Capture Buddy app logs").run;
  assert.match(
    logs,
    /docker compose -f docker-compose\.buddy\.yml logs --no-color --timestamps buddy-a buddy-b > docker-buddy-logs\.txt 2>&1 \|\| true/,
  );
  assert.match(logs, /-f "\$BUDDY_ROOT\/\.fl310-buddy-fixture"/);
  assert.doesNotMatch(
    logs,
    /inspect|\.Config\.(?:Env|Cmd)|printenv|\benv\b|cat |tar /,
  );
});

test("API generation refuses artifacts recreated outside Git tracking", () => {
  const artifacts = [
    "open-api/frameleaf-openapi.json",
    "packages/sdk/src/generated/index.ts",
  ];
  for (const [file, job, generation] of [
    ["test.yml", "generated-api-up-to-date", "Run API generation"],
    [
      "frameleaf-quality.yml",
      "integration",
      "Verify OpenAPI and TypeScript client freshness",
    ],
  ]) {
    const steps = workflow(file).jobs[job].steps;
    const guard = steps.findIndex(
      (step) => step.name === "Verify generated API artifacts are tracked",
    );
    assert.ok(
      guard >= 0 && guard < steps.findIndex((step) => step.name === generation),
    );
    const dir = mkdtempSync(path.join(tmpdir(), "frameleaf-api-tracking-"));
    try {
      execFileSync("git", ["init", "--quiet", dir]);
      for (const artifact of artifacts) {
        mkdirSync(path.dirname(path.join(dir, artifact)), { recursive: true });
        writeFileSync(path.join(dir, artifact), "generated content\n");
      }
      execFileSync("git", ["add", "--", ...artifacts], { cwd: dir });
      assert.equal(
        spawnSync("bash", ["-e", "-c", steps[guard].run], { cwd: dir }).status,
        0,
      );
      for (const artifact of artifacts) {
        execFileSync("git", ["rm", "--cached", "--", artifact], { cwd: dir });
        // A regenerated untracked file is invisible to the existing freshness diff.
        assert.equal(
          spawnSync("git", ["diff", "--exit-code", "--", artifact], {
            cwd: dir,
          }).status,
          0,
        );
        assert.notEqual(
          spawnSync("bash", ["-e", "-c", steps[guard].run], { cwd: dir })
            .status,
          0,
        );
        execFileSync("git", ["add", "--", artifact], { cwd: dir });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("retired mobile workflows and jobs remain absent", () => {
  for (const file of [
    "build-mobile.yml",
    "fdroid.yml",
    "static_analysis.yml",
  ]) {
    assert.equal(existsSync(path.join(root, ".github/workflows", file)), false);
  }
  assert.equal(workflow("test.yml").jobs["mobile-unit-tests"], undefined);
  assert.equal(workflow("frameleaf-quality.yml").jobs["mobile"], undefined);
  const apiGeneration = workflow("test.yml").jobs[
    "generated-api-up-to-date"
  ].steps.find((step) => step.name === "Run API generation").run;
  assert.doesNotMatch(
    apiGeneration,
    /open-api-dart|generate-dart|\/\/:open-api(?:\s|$)/u,
  );
  assert.match(apiGeneration, /\/\/server:sync-open-api/u);
  assert.match(apiGeneration, /\/\/:open-api-typescript/u);
  const mise = readFileSync(path.join(root, "mise.toml"), "utf8");
  assert.doesNotMatch(mise, /open-api-dart|openapi-generator-cli|^java\s*=/mu);
  for (const retired of [
    "mobile",
    "fastlane",
    ".devcontainer/mobile",
    "open-api/openapitools.json",
    "open-api/templates",
    "open-api/bin/generate-dart-sdk.sh",
  ]) {
    assert.equal(existsSync(path.join(root, retired)), false, retired);
  }
});

test("locked media tools include artifact URLs and checksums for hosted platforms", () => {
  const lockfile = readFileSync(path.join(root, "mise.lock"), "utf8");
  for (const tool of ['"github:jellyfin/jellyfin-ffmpeg"']) {
    for (const platform of ["linux-x64", "linux-arm64", "windows-x64"]) {
      const section = `[tools.${tool}."platforms.${platform}"]`;
      assert.ok(
        lockfile.includes(section),
        `${tool} requires ${platform} lock metadata`,
      );
      const fields = lockfile.split(section)[1].split(/\n\[/)[0];
      assert.match(fields, /checksum = "sha256:[a-f0-9]{64}"/);
      assert.match(fields, /url = "https:\/\//);
    }
  }
});

test("owned workflows have no upstream service secrets, write-trigger PR execution, unpinned actions or retained checkout credentials", () => {
  for (const file of owned) {
    const w = workflow(file);
    assert.equal(w.on.pull_request_target, undefined, file);
    for (const [id, j] of Object.entries(w.jobs)) {
      assert.doesNotMatch(
        JSON.stringify(j),
        /PUSH_O_MATIC|WEBLATE_TOKEN|FDROID_REPO_TOKEN|CLOUDFLARE_API_TOKEN|APP_STORE_CONNECT|KEY_JKS/,
      );
      for (const step of j.steps ?? []) {
        if (step.uses && !step.uses.startsWith("./"))
          assert.match(step.uses, /@[a-f0-9]{40}$/, `${file}:${id}`);
        if (step.uses?.startsWith("actions/checkout@"))
          assert.equal(step.with["persist-credentials"], false);
      }
      if (id !== "publish" && id !== "publish-results")
        assert.ok(
          Object.values(j.permissions ?? {}).every((value) => value === "read"),
          file,
        );
    }
  }
});

test("legacy publishing and upstream mutations are inert and cannot inherit secrets", () => {
  const mise = readFileSync(path.join(root, "mise.toml"), "utf8");
  assert.doesNotMatch(mise, /^\[tasks\.release\]$/mu);
  const disabled = [
    "sdk.yml",
    "docs-deploy.yml",
    "docs-destroy.yml",
    "weblate-lock.yml",
    "merge-translations.yml",
    "prepare-release.yml",
    "draft-release.yml",
    "backport.yml",
    "auto-close.yml",
    "close-duplicates.yml",
    "fix-format.yml",
    "cache-cleanup.yml",
    "pr-labeler.yml",
    "pr-label-validation.yml",
    "preview-label.yaml",
    "org-pr-require-conventional-commit.yml",
  ];
  for (const file of disabled) {
    const w = workflow(file);
    assert.deepEqual(Object.keys(w.on), ["workflow_dispatch"]);
    assert.deepEqual(w.permissions, {});
    assert.deepEqual(Object.keys(w.jobs), ["disabled"]);
    assert.equal(
      admission(w.jobs.disabled.if, "Frameleaf/frameleaf-app"),
      true,
    );
    assert.equal(admission(w.jobs.disabled.if, "immich-app/immich"), false);
    assert.deepEqual(w.jobs.disabled.permissions, {});
    assert.ok(
      w.jobs.disabled.steps.every(
        (step) => !step.uses && step.run.startsWith("printf '%s\\n' "),
      ),
    );
    assert.equal(JSON.stringify(w).includes("secrets."), false);
  }
});

test("OpenAPI compares immutable same-repository base commits, not the moving target branch", () => {
  const w = workflow("check-openapi.yml");
  assert.deepEqual(w.on.pull_request.branches, ["main"]);
  assert.ok(w.on.pull_request.types.includes("edited"));
  const steps = w.jobs["check-openapi"].steps;
  const baseline = steps.find((s) => s.name === "Checkout exact PR base");
  assert.equal(baseline.with.repository, "Frameleaf/frameleaf-app");
  assert.equal(
    baseline.with.ref,
    "${{ github.event.pull_request.base.sha || inputs.base_sha }}",
  );
  assert.equal(w.on.workflow_dispatch.inputs.base_sha.required, true);
  const comparison = steps.find(
    (s) => s.name === "Check for breaking API changes",
  );
  const derivation = steps.find(
    (s) => s.name === "Derive explicit legacy-dialect comparison base",
  );
  assert.equal(
    derivation.run.trim().replace(/\s+/g, " "),
    "node scripts/prepare-openapi-comparison-base.mjs .frameleaf-api-base/open-api/frameleaf-openapi.json .frameleaf-api-base/open-api/immich-openapi-comparison-base.json",
  );
  assert.ok(steps.indexOf(baseline) < steps.indexOf(derivation));
  assert.ok(steps.indexOf(derivation) < steps.indexOf(comparison));
  assert.equal(comparison.uses, undefined);
  assert.equal(comparison.with, undefined);
  assert.equal(
    comparison.if,
    "${{ !contains(github.event.pull_request.labels.*.name, 'api-breaking-approved') }}",
  );
  assert.equal(
    w.jobs["check-openapi"].env.OASDIFF_IMAGE,
    "mirror.gcr.io/tufin/oasdiff@sha256:6263a96dd2ef0726c54e21fea9b8e1607eac4841add0079324b424c1f52b819c",
  );
  assert.equal(
    comparison.run.replace(/\\\n/g, " ").trim().replace(/\s+/g, " "),
    'docker run --rm --network none -e OASDIFF_INTERNAL=1 -v "$GITHUB_WORKSPACE:/workspace:ro" -w /workspace "$OASDIFF_IMAGE" breaking --format json --fail-on ERR /workspace/.frameleaf-api-base/open-api/immich-openapi-comparison-base.json /workspace/open-api/frameleaf-openapi.json',
  );
  for (const file of [
    "frameleaf-openapi-policy.test.mjs",
    "openapi-comparison-base.test.mjs",
  ]) {
    const policy = steps.find((s) => s.run === `node --test scripts/${file}`);
    assert.ok(policy, `required OpenAPI policy caller ${file}`);
    assert.ok(steps.indexOf(policy) < steps.indexOf(comparison));
  }
  const guard = steps.find(
    (s) => s.name === "Validate immutable comparison commit",
  ).run;
  for (const [value, expected] of [
    ["a".repeat(40), 0],
    ["main", 1],
    ["$(echo bad)", 1],
    ["", 1],
  ]) {
    assert.equal(
      spawnSync("bash", ["-e", "-c", guard], {
        env: { ...process.env, BASE_SHA: value },
      }).status,
      expected,
    );
  }
});

test("migration authority validation runs on Frameleaf and failures cannot be converted to success", () => {
  const j = workflow("migration-order.yml").jobs["migration-order"];
  assert.equal(admission(j.if, "Frameleaf/frameleaf-app"), true);
  const verify = j.steps.find(
    (s) => s.name === "Verify canonical migration ORDER",
  );
  assert.equal(verify.if, undefined);
  assert.match(verify.run, /migrations:verify-order/);
  const sql = workflow("test.yml").jobs["sql-schema-up-to-date"];
  const generate = sql.steps.find((s) => s.name === "Generate new migrations");
  assert.equal(
    generate.run,
    "pnpm --filter frameleaf migrations:generate src/schema/migrations/TestMigration",
  );
  assert.equal(generate["continue-on-error"], undefined);
});

test("CLI has one opt-in GHCR publisher and read-only no-push PR builds", () => {
  const w = workflow("cli.yml");
  const publish = w.jobs.publish;
  assert.equal(admission(publish.if, "Frameleaf/frameleaf-app"), false);
  assert.equal(
    admission(publish.if, "Frameleaf/frameleaf-app", "", "release"),
    false,
  );
  // FL-191: releases are created with the workflow token and never trigger this workflow, so
  // publication is only the gated manual dispatch; promotion checks that the image exists.
  assert.equal(w.on.release, undefined);
  assert.equal(
    admission(publish.if, "Frameleaf/frameleaf-app", "", "release", {
      vars: { FRAMELEAF_ENABLE_CLI_PUBLISH: "true" },
    }),
    false,
  );
  assert.equal(
    admission(publish.if, "immich-app/immich", "", "release", {
      vars: { FRAMELEAF_ENABLE_CLI_PUBLISH: "true" },
    }),
    false,
  );
  assert.equal(admission(w.jobs.build.if, "Frameleaf/frameleaf-app"), true);
  assert.equal(
    admission(publish.if, "Frameleaf/frameleaf-app", "", "workflow_dispatch", {
      vars: { FRAMELEAF_ENABLE_CLI_PUBLISH: "true" },
      inputs: { publish: true },
      github: {
        repository: "Frameleaf/frameleaf-app",
        event_name: "workflow_dispatch",
        ref: "refs/heads/main",
      },
    }),
    true,
  );
  assert.equal(
    admission(publish.if, "Frameleaf/frameleaf-app", "", "workflow_dispatch", {
      vars: { FRAMELEAF_ENABLE_CLI_PUBLISH: "true" },
      inputs: { publish: true },
      github: {
        repository: "Frameleaf/frameleaf-app",
        event_name: "workflow_dispatch",
        ref: "refs/heads/other",
      },
    }),
    false,
  );
  assert.equal(w.on.workflow_dispatch.inputs.publish.default, false);
  assert.deepEqual(w.jobs.build.permissions, { contents: "read" });
  assert.equal(
    w.jobs.build.steps.find((s) => s.name === "Build without publishing").with
      .push,
    false,
  );
  assert.match(
    publish.steps.find(
      (s) => s.name === "Verify and publish only qualified digests",
    ).run,
    /image=ghcr\.io\/frameleaf\/frameleaf-cli/,
  );
  assert.doesNotMatch(
    JSON.stringify(w),
    /npm publish|ci-publish|docker\.io|immich-cli/,
  );
  const guardIndex = publish.steps.findIndex(
    (s) => s.name === "Verify release commit is the current delivery branch",
  );
  assert.ok(
    guardIndex <
      publish.steps.findIndex(
        (s) => s.name === "Verify and publish only qualified digests",
      ),
  );
  assert.ok(
    guardIndex <
      publish.steps.findIndex(
        (s) => s.name === "Download both qualified archives",
      ),
  );
  assert.equal(publish.needs, "build");
  assert.equal(publish.environment, "production");
  assert.deepEqual(
    w.jobs.build.strategy.matrix.include.map(({ runner }) => runner),
    ["ubuntu-24.04", "ubuntu-24.04-arm"],
  );
  const build = w.jobs.build.steps.find(
    (s) => s.name === "Build without publishing",
  );
  assert.equal(build.with.platforms, "linux/${{ matrix.architecture }}");
  assert.match(build.with.outputs, /type=oci/);
  assert.match(build.with.outputs, /type=docker/);
  assert.ok(
    !publish.steps.some((s) => s.uses?.startsWith("docker/build-push-action@")),
  );
  assert.ok(!JSON.stringify(w).includes("setup-qemu-action"));
  const smoke = w.jobs.build.steps.find(
    (s) =>
      s.name === "Smoke-test the exact native image and record qualification",
  ).run;
  assert.match(smoke, /docker load --input/);
  assert.match(
    smoke,
    /docker image inspect frameleaf-cli:ci --format '\{\{\.Id\}\}'/,
  );
  assert.match(smoke, /\.rootfs\.diff_ids==\$runtime\[0\]/);
  assert.match(smoke, /\.layers\[\]\.digest/);
  assert.match(smoke, /gzip -dc/);
  assert.match(smoke, /paste .*oci-layer-digests.*oci-diffids/);
  // the runtime archive's manifest carries the OCI config (containerd stores name images by it)
  assert.match(
    smoke,
    /jq -er '\.config\.digest' "\$runtime_manifest"\)" == "\$config"/,
  );
  assert.match(smoke, /frameleaf-cli:ci --version/);
  assert.match(smoke, /frameleaf-cli:ci migrate --help/);
  assert.match(smoke, /if docker run.*invalid-command/);
  const copy = publish.steps.find(
    (s) => s.name === "Verify and publish only qualified digests",
  ).run;
  for (const binding of [
    ".sourceCommit==$source",
    ".runId==$run",
    ".runAttempt==$attempt",
    ".architecture==$a",
    ".archiveSha256==$hash",
  ]) {
    assert.ok(copy.includes(binding), binding);
  }
  assert.match(copy, /sha256sum -c SHA256SUMS/);
  assert.match(copy, /oras cp --from-oci-layout/);
  assert.match(copy, /cosign verify --key cosign\.pub/);
  assert.ok(
    publish.steps.findIndex(
      (s) => s.name === "Attest published build provenance",
    ) <
      publish.steps.findIndex(
        (s) => s.name === "Update latest only after signature and provenance",
      ),
  );
});

test("CLI release guard rejects a stale tag, wrong checkout or non-SHA input before any publish", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "frameleaf-cli-guard-"));
  const guard = workflow("cli.yml").jobs.publish.steps.find(
    (s) => s.name === "Verify release commit is the current delivery branch",
  ).run;
  writeFileSync(
    path.join(dir, "git"),
    '#!/bin/sh\ncase "$*" in\n"fetch --no-tags origin refs/heads/main") exit 0;;\n"rev-parse FETCH_HEAD") printf "%s\\n" "$TEST_BRANCH_SHA";;\n"rev-parse HEAD") printf "%s\\n" "$TEST_HEAD_SHA";;\n*) exit 9;;\nesac\n',
    { mode: 0o755 },
  );
  try {
    const sha = "a".repeat(40);
    const other = "b".repeat(40);
    for (const [candidate, branch, head, expected] of [
      [sha, sha, sha, 0],
      [sha, other, sha, 1],
      [sha, sha, other, 1],
      ["main", sha, sha, 1],
    ]) {
      const r = spawnSync("bash", ["-e", "-c", guard], {
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          CANDIDATE_SHA: candidate,
          TEST_BRANCH_SHA: branch,
          TEST_HEAD_SHA: head,
        },
      });
      assert.equal(r.status, expected, r.stderr?.toString());
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Zizmor is a pinned failing scanner rather than a skipped success, and CodeQL needs no PR write permission", () => {
  const j = workflow("org-zizmor.yml").jobs.zizmor;
  assert.equal(admission(j.if, "Frameleaf/frameleaf-app"), true);
  assert.deepEqual(j.permissions, { contents: "read" });
  const step = j.steps.find((s) => s.name === "Audit workflow security");
  assert.match(step.run, /zizmor==1\.30\.1 --offline --format=github/);
  assert.match(step.run, /\.github\/workflows$/);
  assert.equal(step["continue-on-error"], undefined);
  assert.doesNotMatch(step.run, /\|\| true|--no-exit-codes|--format=sarif/);
  const codeql = workflow("codeql-analysis.yml").jobs.analyze;
  assert.deepEqual(codeql.permissions, { contents: "read" });
  assert.equal(
    codeql.steps.find((s) =>
      s.uses?.startsWith("github/codeql-action/analyze@"),
    ).with.upload,
    false,
  );
  const upload = workflow("codeql-analysis.yml").jobs["publish-results"];
  assert.equal(admission(upload.if, "Frameleaf/frameleaf-app"), false);
  assert.equal(
    admission(upload.if, "Frameleaf/frameleaf-app", "", "push", {
      github: {
        repository: "Frameleaf/frameleaf-app",
        event_name: "push",
        ref: "refs/heads/main",
      },
    }),
    true,
  );
  assert.ok(
    upload.steps.every(
      (step) => !step.run && !step.uses.startsWith("actions/checkout@"),
    ),
  );
  assert.deepEqual(upload.needs, ["analyze"]);
});

test("all inline bash steps remain syntactically valid", () => {
  for (const file of owned) {
    for (const [id, j] of Object.entries(workflow(file).jobs)) {
      if (j["runs-on"] === "windows-latest") continue;
      for (const s of j.steps ?? []) {
        if (!s.run || (s.shell && s.shell !== "bash")) continue;
        const script = s.run.replace(/\$\{\{[\s\S]*?\}\}/g, "EXPRESSION");
        try {
          execFileSync("bash", ["-n"], {
            input: script,
            stdio: ["pipe", "pipe", "pipe"],
          });
        } catch (e) {
          assert.fail(`${file}:${id}:${s.name}: ${e.stderr}`);
        }
      }
    }
  }
});

const assertIntegrationMlArchives = (w) => {
  // The hard-cut stack cannot pair current code with a retired v1 release manifest.
  const mlStep = w.jobs.build.steps.find(
    (step) => step.id === "machine-learning",
  );
  assert.ok(mlStep, "Missing current-source ML build");
  const ml = mlStep.with;
  assert.equal(mlStep.if, undefined);
  assert.equal(mlStep["continue-on-error"], undefined);
  assert.equal(ml.push, undefined);
  assert.match(mlStep.uses, /^docker\/build-push-action@[a-f0-9]{40}$/);
  for (const id of ["build", "deploy-test"]) {
    const checkout = w.jobs[id].steps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    assert.equal(checkout.with.ref, "${{ github.sha }}");
    assert.equal(checkout.with["persist-credentials"], false);
  }
  assert.equal(ml.context, "machine-learning");
  assert.equal(ml.file, "machine-learning/Dockerfile");
  assert.equal(ml.target, "prod");
  assert.equal(ml.platforms, "${{ matrix.platform }}");
  assert.match(ml["build-args"], /^DEVICE=cpu$/m);
  assert.match(
    ml.outputs,
    /^type=oci,dest=\$\{\{ runner\.temp \}\}\/archive\/ml\/image\.tar,/,
  );
  assert.doesNotMatch(ml.outputs, /push=true|type=image|type=registry/);
  assert.equal(ml["cache-to"], undefined);
  assert.equal(ml.provenance, "mode=min");
  assert.equal(ml.sbom, true);
  assert.match(
    ml.labels,
    /^org\.opencontainers\.image\.revision=\$\{\{ github\.sha \}\}$/m,
  );
  assert.match(ml.labels, /^org\.frameleaf\.build\.variant=cpu$/m);
  const records = w.jobs.build.steps.find(
    (step) => step.name === "Record the platform digests",
  );
  assert.equal(
    records.env.ML_DIGEST,
    "${{ steps.machine-learning.outputs.digest }}",
  );
  assert.match(
    records.run,
    /^\s*record "\$ML_DIGEST" "\$RUNNER_TEMP\/archive\/ml"$/m,
  );
  const resolveImages = w.jobs["deploy-test"].steps.find(
    (step) => step.name === "Resolve the images under test",
  );
  assert.equal(resolveImages.env.SERVER_BUILT, "true");
  assert.equal(resolveImages.env.ML_BUILT, "true");
  const prepareMl = w.jobs["deploy-test"].steps.find(
    (step) => step.name === "Prepare the CPU ML archive for deployment",
  );
  assert.match(
    prepareMl.run,
    /mv "\$RUNNER_TEMP\/server\/ml\/image\.tar" "\$RUNNER_TEMP\/ml\/image\.tar"/,
  );
  assert.ok(
    w.jobs["deploy-test"].steps.indexOf(prepareMl) <
      w.jobs["deploy-test"].steps.indexOf(resolveImages),
  );
  for (const step of [records, prepareMl, resolveImages]) {
    assert.equal(step.if, undefined);
    assert.equal(step["continue-on-error"], undefined);
  }
  assert.ok(
    w.jobs.build.steps.indexOf(mlStep) < w.jobs.build.steps.indexOf(records),
  );
  const upload = w.jobs.build.steps.find((step) =>
    /\/upload-artifact@/.test(step.uses ?? ""),
  );
  assert.equal(upload.with.path, "${{ runner.temp }}/archive/");
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.ok(
    w.jobs.build.steps.indexOf(records) < w.jobs.build.steps.indexOf(upload),
  );
  const download = w.jobs["deploy-test"].steps.find((step) =>
    /\/download-artifact@/.test(step.uses ?? ""),
  );
  assert.equal(
    download.with.name,
    "integration-archive-${{ matrix.architecture }}",
  );
  assert.equal(download.with.path, "${{ runner.temp }}/server");
  assert.ok(
    w.jobs["deploy-test"].steps.indexOf(download) <
      w.jobs["deploy-test"].steps.indexOf(prepareMl),
  );
  assert.doesNotMatch(
    JSON.stringify(w.jobs["deploy-test"]),
    /"ML_(?:IMAGE|RELEASE)"/,
  );
};

test("a superseded Test run skips the E2E gate instead of failing it", () => {
  const w = workflow("test.yml");
  // A newer PR commit cancels the running one; that run must not leave a red check behind.
  const cancels = (event_name) =>
    runInNewContext(
      w.concurrency["cancel-in-progress"].replace(/^\$\{\{\s*|\s*\}\}$/g, ""),
      {
        github: { event_name },
      },
    );
  assert.equal(cancels("pull_request"), true);
  assert.equal(cancels("schedule"), false);
  assert.match(w.jobs["success-check-e2e"].if, /&& !cancelled\(\) }}$/);
});

test("FL-1733: a dispatched release candidate has its own concurrency group per commit", () => {
  const group = workflow("test.yml").concurrency.group;
  const expression = /-\$\{\{ (.+) \}\}$/.exec(group)[1];
  const evaluate = (event_name, ref, sha) =>
    runInNewContext(expression, {
      github: { event_name, ref, sha },
      format: (text, value) => text.replace("{0}", value),
    });
  const push = evaluate("push", "refs/heads/main", "a".repeat(40));
  const candidate = evaluate(
    "workflow_dispatch",
    "refs/heads/main",
    "a".repeat(40),
  );
  assert.equal(push, "refs/heads/main");
  assert.equal(candidate, `candidate-${"a".repeat(40)}`);
  assert.notEqual(
    candidate,
    evaluate("workflow_dispatch", "refs/heads/main", "b".repeat(40)),
  );
});

test("FL-1733: Forgejo's string dispatch inputs cannot skip a candidate or start diagnostics", () => {
  const { jobs } = workflow("test.yml");
  for (const [id, job] of Object.entries(jobs)) {
    if (!job.if) continue;
    const admitted = (development_validation) =>
      runInNewContext(job.if.replace(/^\$\{\{\s*|\s*\}\}$/g, ""), {
        github: {
          repository: "Frameleaf/frameleaf-app",
          event_name: "workflow_dispatch",
          server_url: "https://code.heroapps.ca",
          event: {},
        },
        inputs: { development_validation },
        needs: {
          plan: { outputs: { app: "true", checks: "true" } },
          gate: { result: "success" },
        },
        always: () => true,
        cancelled: () => false,
        success: () => true,
      });
    if (id === "cli-unit-tests-win") continue;
    const expected = id !== "development-validation";
    assert.equal(!!admitted("false"), expected, `${id} with "false"`);
    assert.equal(!!admitted(false), expected, `${id} with false`);
    assert.equal(!!admitted("true"), !expected, `${id} with "true"`);
    assert.equal(!!admitted(true), !expected, `${id} with true`);
  }
});

test("integration image is a guarded manual pre-release that never writes release-pipeline tags", () => {
  const w = workflow("integration-image.yml");
  // Pushes to main build it; a manual dispatch on main rebuilds the current head.
  assert.deepEqual(Object.keys(w.on), ["push", "workflow_dispatch"]);
  assert.deepEqual(w.on.push, {
    branches: ["main"],
  });
  assert.equal(w.on.workflow_dispatch, null);
  assert.deepEqual(w.concurrency, {
    group: "integration-image",
    // A running build finishes; GitHub keeps only the newest queued run in the group.
    "cancel-in-progress": false,
  });
  assert.deepEqual(w.permissions, {});
  assert.equal(w.env.IMAGE, "ghcr.io/frameleaf/frameleaf-server");
  assert.equal(w.env.DATABASE_IMAGE, "ghcr.io/frameleaf/frameleaf-postgres");
  assert.deepEqual(Object.keys(w.jobs), [
    "guard",
    "build",
    "deploy-test",
    "publish",
  ]);
  assert.deepEqual(w.jobs.guard.permissions, {});
  // FL-142: nothing is pushed before the deployment test; only publish can write packages.
  for (const [id, packages] of [
    ["build", "read"],
    ["deploy-test", "read"],
    ["publish", "write"],
  ]) {
    const j = w.jobs[id];
    assert.deepEqual(j.permissions, { contents: "read", packages });
    const dispatch = (repository, ref, event = "workflow_dispatch") =>
      admission(j.if, repository, "", event, {
        github: { repository, event_name: event, ref },
      });
    const branch = "refs/heads/main";
    assert.equal(dispatch("Frameleaf/frameleaf-app", branch), true, id);
    assert.equal(dispatch("Frameleaf/frameleaf-app", branch, "push"), true, id);
    for (const [repository, ref, event] of [
      ["Frameleaf/frameleaf-app", "refs/heads/master/frameleaf-implementation"],
      [
        "Frameleaf/frameleaf-app",
        "refs/heads/master/frameleaf-implementation",
        "push",
      ],
      ["Frameleaf/frameleaf-app", "refs/heads/feature"],
      ["Frameleaf/frameleaf-app", "refs/tags/frameleaf-v1"],
      ["someone/frameleaf-app", branch],
      ["someone/frameleaf-app", branch, "push"],
      ["Frameleaf/frameleaf-app", branch, "pull_request"],
      ["Frameleaf/frameleaf-app", branch, "workflow_run"],
    ])
      assert.equal(dispatch(repository, ref, event), false, `${id} ${ref}`);
  }
  assert.deepEqual(w.jobs.build.needs, "guard");
  assert.deepEqual(w.jobs["deploy-test"].needs, "build");
  assert.deepEqual(w.jobs.publish.needs, "deploy-test");
  assert.equal(
    w.jobs["deploy-test"].steps.at(-1).run,
    "node .github/frameleaf-deploy-test.cjs",
  );
  assert.deepEqual(w.jobs["deploy-test"].strategy.matrix.runner, [
    "ubuntu-24.04",
    "ubuntu-24.04-arm",
  ]);
  const guard = w.jobs.guard.steps[0].run;
  const sha = "a".repeat(40);
  for (const [repository, ref, event, expected] of [
    ["Frameleaf/frameleaf-app", "refs/heads/main", "workflow_dispatch", 0],
    [
      "Frameleaf/frameleaf-app",
      "refs/heads/master/frameleaf-implementation",
      "workflow_dispatch",
      1,
    ],
    ["attacker/frameleaf-app", "refs/heads/main", "workflow_dispatch", 1],
    ["Frameleaf/frameleaf-app", "refs/heads/main", "push", 0],
    [
      "Frameleaf/frameleaf-app",
      "refs/heads/master/frameleaf-implementation",
      "push",
      1,
    ],
    ["Frameleaf/frameleaf-app", "refs/heads/main", "pull_request", 1],
  ])
    assert.equal(
      spawnSync("bash", ["-c", guard], {
        env: {
          ...process.env,
          REPOSITORY: repository,
          REF: ref,
          EVENT: event,
          SHA: sha,
        },
      }).status,
      expected,
      `${repository} ${ref} ${event}`,
    );

  // Same build as Deploy's server image: Dockerfile, target, device, native platforms.
  const deploy = workflow("docker.yml").jobs.server.with;
  const build = w.jobs.build.steps.find((s) => s.id === "build").with;
  assert.equal(build.file, deploy.dockerfile);
  assert.equal(build.context, deploy.context);
  assert.equal(build.target, deploy.target);
  assert.match(
    build["build-args"],
    new RegExp(`^DEVICE=${deploy.device}$`, "m"),
  );
  assert.deepEqual(
    w.jobs.build.strategy.matrix.include.map((row) => row.platform).join(","),
    deploy.platforms,
  );
  assert.match(build.outputs, /^type=oci,dest=/);
  assert.doesNotMatch(build.outputs, /push=true|type=image|type=registry/);
  const push = w.jobs.publish.steps.find((s) =>
    /oras cp --from-oci-layout/.test(s.run ?? ""),
  ).run;
  assert.match(push, /oras resolve/);
  assert.match(push, /^\s*push server "\$IMAGE" ""$/m);
  assert.match(push, /^\s*push database "\$DATABASE_IMAGE" \/postgres$/m);

  assertIntegrationMlArchives(w);
  assert.doesNotMatch(push, /^\s*push (?:ml|machine-learning) /m);

  // The database image is built from docker/postgres on the same runners, tested by the same
  // deployment test (DATABASE_ARCHIVE), and only then pushed: the pushed digest is the tested one.
  const database = w.jobs.build.steps.find((s) => s.id === "database").with;
  assert.equal(database.context, "docker/postgres");
  assert.equal(database.file, "docker/postgres/Dockerfile");
  assert.equal(database.platforms, "${{ matrix.platform }}");
  assert.match(
    database.outputs,
    /^type=oci,dest=\$\{\{ runner\.temp \}\}\/archive\/postgres\/image\.tar,/,
  );
  assert.equal(database["cache-to"], undefined);
  assert.match(
    database.labels,
    /^org\.opencontainers\.image\.version=integration-\$\{\{ github\.sha \}\}$/m,
  );
  assert.match(
    database.labels,
    /^org\.opencontainers\.image\.description=Pre-release integration build, not a release$/m,
  );
  assert.equal(
    w.jobs["deploy-test"].steps.at(-1).env.DATABASE_ARCHIVE,
    "${{ runner.temp }}/server/postgres/image.tar",
  );
  assert.equal(
    build["cache-to"],
    undefined,
    "must not write the Deploy build cache",
  );
  assert.match(
    build.labels,
    /^org\.opencontainers\.image\.version=integration-\$\{\{ github\.sha \}\}$/m,
  );
  assert.match(
    build.labels,
    /^org\.opencontainers\.image\.description=Pre-release integration build, not a release$/m,
  );
  assert.match(
    build["build-args"],
    /^BUILD_IMAGE=integration-\$\{\{ github\.sha \}\}$/m,
  );

  const publish = w.jobs.publish.steps.find((s) => s.id === "manifest").run;
  const tags = [...publish.matchAll(/--tag "([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tags, ["${IMAGE_REF}:${full}", "${IMAGE_REF}:${short}"]);
  assert.match(publish, /for name in server database; do/);
  assert.match(publish, /full="integration-\$\{SHA\}"/);
  assert.match(publish, /short="integration-\$\{SHA:0:12\}"/);
  assert.doesNotMatch(
    JSON.stringify(w),
    /:latest|:release|:edge|frameleaf-v|commit-\$|type=registry[^"]*mode=max/,
  );
});

test("integration ML source contract rejects released reuse, skipped builds and incomplete archive handoff", () => {
  const w = workflow("integration-image.yml");
  assertIntegrationMlArchives(w);
  const mlStep = (changed) =>
    changed.jobs.build.steps.find((step) => step.id === "machine-learning");
  const resolve = (changed) =>
    changed.jobs["deploy-test"].steps.find(
      (step) => step.name === "Resolve the images under test",
    );
  const prepare = (changed) =>
    changed.jobs["deploy-test"].steps.find(
      (step) => step.name === "Prepare the CPU ML archive for deployment",
    );
  for (const mutate of [
    (changed) => {
      resolve(changed).env.ML_BUILT = "released";
    },
    (changed) => {
      mlStep(changed).if = "false";
    },
    (changed) => {
      mlStep(changed)["continue-on-error"] = true;
    },
    (changed) => {
      mlStep(changed).with.provenance = false;
    },
    (changed) => {
      mlStep(changed).with.sbom = false;
    },
    (changed) => {
      mlStep(changed).with.labels = mlStep(changed).with.labels.replace(
        "${{ github.sha }}",
        "old-source",
      );
    },
    (changed) => {
      mlStep(changed).with.outputs = "type=registry,push=true";
    },
    (changed) => {
      mlStep(changed).with.push = true;
    },
    (changed) => {
      prepare(changed).run =
        'mv "$RUNNER_TEMP/server/image.tar" "$RUNNER_TEMP/ml/image.tar"';
    },
    (changed) => {
      prepare(changed)["continue-on-error"] = true;
    },
    (changed) => {
      changed.jobs.build.steps.find(
        (step) => step.name === "Record the platform digests",
      ).env.ML_DIGEST = "";
    },
    (changed) => {
      changed.jobs.build.steps.find((step) =>
        /\/upload-artifact@/.test(step.uses ?? ""),
      ).with.path = "${{ runner.temp }}/archive/postgres/";
    },
    (changed) => {
      const steps = changed.jobs["deploy-test"].steps;
      steps.push(...steps.splice(steps.indexOf(prepare(changed)), 1));
    },
  ]) {
    const changed = structuredClone(w);
    mutate(changed);
    assert.throws(() => assertIntegrationMlArchives(changed));
  }
});

test("only the integration image compiles the integration build channel (extra licence keys)", () => {
  // Owner decision 2026-09-27: an integration build may trust extra licence-signing keys from
  // FRAMELEAF_LICENSE_EXTRA_JWKS_FILE; a release build never does. The channel is a Docker build
  // argument compiled into the server, set by integration-image.yml and by nothing else.
  const channelSource = "server/src/utils/frameleaf-build-channel.ts";
  const releaseLine =
    "export const FRAMELEAF_BUILD_CHANNEL: FrameleafBuildChannel = 'release' as FrameleafBuildChannel;";
  const integrationLine =
    "export const FRAMELEAF_BUILD_CHANNEL: FrameleafBuildChannel = 'integration' as FrameleafBuildChannel;";
  const source = readFileSync(path.join(root, channelSource), "utf8");
  assert.equal(
    source
      .split("\n")
      .filter((line) => line.startsWith("export const FRAMELEAF_BUILD_CHANNEL"))
      .length,
    1,
  );
  assert.ok(
    source.split("\n").includes(releaseLine),
    "the source must say release",
  );

  // Every file that drives a build (.github, docker/, Dockerfiles, compose, mise, package scripts):
  // only integration-image.yml may name the argument, and it sets exactly integration.
  const tracked = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
  const buildFiles = tracked.filter(
    (file) =>
      file.startsWith(".github/") ||
      file.startsWith("docker/") ||
      /(^|\/)Dockerfile[^/]*$/.test(file) ||
      /(^|\/)(docker-)?compose[^/]*\.ya?ml$/.test(file) ||
      /(^|\/)mise\.toml$/.test(file) ||
      /(^|\/)package\.json$/.test(file) ||
      /\.(sh|bake\.hcl)$/.test(file),
  );
  const naming = buildFiles.filter((file) =>
    readFileSync(path.join(root, file), "utf8").includes(
      "FRAMELEAF_BUILD_CHANNEL",
    ),
  );
  assert.deepEqual(naming.sort(), [
    ".github/workflows/integration-image.yml",
    "server/Dockerfile",
  ]);

  const build = workflow("integration-image.yml").jobs.build.steps.find(
    (s) => s.id === "build",
  ).with;
  const channelArgs = build["build-args"]
    .split("\n")
    .filter((line) => line.includes("FRAMELEAF_BUILD_CHANNEL"));
  assert.deepEqual(channelArgs, ["FRAMELEAF_BUILD_CHANNEL=integration"]);
  // Release builds (Deploy -> local-multi-runner-build, Deploy production) pass no channel.
  for (const name of [
    "docker.yml",
    "local-multi-runner-build.yml",
    "deploy-production.yml",
  ])
    assert.doesNotMatch(
      readFileSync(path.join(root, ".github/workflows", name), "utf8"),
      /FRAMELEAF_BUILD_CHANNEL/,
    );

  // The Dockerfile defaults to release and rewrites only that one line; run its step as written.
  const dockerfile = readFileSync(path.join(root, "server/Dockerfile"), "utf8");
  assert.match(dockerfile, /^ARG FRAMELEAF_BUILD_CHANNEL=release$/m);
  assert.equal(
    (dockerfile.match(/^ARG FRAMELEAF_BUILD_CHANNEL/gm) ?? []).length,
    1,
  );
  assert.doesNotMatch(
    dockerfile,
    /^ENV .*FRAMELEAF_BUILD_CHANNEL/m,
    "never a runtime environment variable",
  );
  const step = dockerfile
    .split(/^ARG FRAMELEAF_BUILD_CHANNEL=release\n/m)[1]
    .split(/\n(?=RUN |FROM |COPY |ARG |ENV )/)[0]
    .replace(/^RUN /, "")
    .replaceAll("\\\n", "\n");
  const dir = mkdtempSync(path.join(tmpdir(), "frameleaf-channel-"));
  try {
    const run = (channel) => {
      mkdirSync(path.join(dir, "server/src/utils"), { recursive: true });
      writeFileSync(path.join(dir, channelSource), source);
      const status = spawnSync("sh", ["-c", step], {
        cwd: dir,
        env: { ...process.env, FRAMELEAF_BUILD_CHANNEL: channel },
      }).status;
      return {
        status,
        lines: readFileSync(path.join(dir, channelSource), "utf8").split("\n"),
      };
    };
    const release = run("release");
    assert.equal(release.status, 0);
    assert.ok(release.lines.includes(releaseLine));
    const integration = run("integration");
    assert.equal(integration.status, 0);
    assert.ok(integration.lines.includes(integrationLine));
    assert.ok(!integration.lines.includes(releaseLine));
    for (const channel of ["", "Integration", "production", "integration "])
      assert.notEqual(
        run(channel).status,
        0,
        `channel ${JSON.stringify(channel)}`,
      );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("media fixture source is immutable and the owned archive cannot publish", () => {
  const bootstrap = readFileSync(
    path.join(root, "scripts/checkout-test-assets.sh"),
    "utf8",
  );
  assert.match(
    bootstrap,
    /fixture_commit=63a12e4f97e7a1ce54bb72ebd9fa5c2c812480bf/,
  );
  assert.match(
    bootstrap,
    /fixture_source=https:\/\/github\.com\/Frameleaf\/frameleaf-test-assets\.git/,
  );
  assert.match(bootstrap, /fetch --no-tags --depth=1/);
  assert.match(
    bootstrap,
    /fetch --no-tags --depth=1 "\$fixture_source" "\$fixture_commit"/,
  );
  assert.match(bootstrap, /checkout --detach FETCH_HEAD/);
  assert.match(bootstrap, /rev-parse HEAD\)" == "\$fixture_commit"/);
  assert.match(
    bootstrap,
    /Original source: https:\/\/github\.com\/immich-app\/test-assets/,
  );
  assert.match(
    bootstrap,
    /Fixtures retain their original licenses and author attribution/,
  );
  assert.doesNotMatch(bootstrap, /git (?:pull|submodule)/);
  assert.equal(existsSync(path.join(root, ".gitmodules")), false);
  const fixtures = workflow("test-fixtures.yml");
  assert.deepEqual(Object.keys(fixtures.on), ["workflow_dispatch"]);
  assert.deepEqual(fixtures.permissions, { contents: "read" });
  assert.match(
    fixtures.jobs.archive.steps.find(
      (step) => step.name === "Archive the owned fixture input with checksums",
    ).run,
    /sha256sum/,
  );
  for (const [file, id] of [
    ["test.yml", "server-medium-core-tests"],
    ["test.yml", "server-medium-scale-tests"],
    ["test.yml", "e2e-tests-server-cli"],
    ["test.yml", "e2e-tests-web"],
    ["frameleaf-quality.yml", "integration"],
    ["frameleaf-quality.yml", "native-raw"],
  ]) {
    const steps = workflow(file).jobs[id].steps;
    const retrieve = steps.findIndex(
      (step) => step.name === "Retrieve frozen media fixtures",
    );
    assert.ok(retrieve > 0, `${file}:${id} must retrieve the frozen source`);
    assert.equal(steps[retrieve].run, "bash scripts/checkout-test-assets.sh");
    assert.equal(steps[retrieve]["working-directory"], ".");
    if (file === "test.yml" && id === "e2e-tests-server-cli") {
      // Only suites that touch e2e/test-assets (or import e2e/src/utils.ts) retrieve the frozen
      // fixture archive; buddy and transport do not consume frozen media fixtures.
      assert.equal(
        steps[retrieve].if,
        "${{ !cancelled() && (startsWith(matrix.suite, 'api-') || matrix.suite == 'maintenance' || matrix.suite == 'accounting' || matrix.suite == 'cloud') }}",
      );
    } else {
      assert.equal(steps[retrieve].if, undefined);
    }
    assert.equal(steps[retrieve]["continue-on-error"], undefined);
    assert.ok(
      steps
        .slice(0, retrieve)
        .some((step) => step.uses?.startsWith("actions/checkout@")),
    );
    for (const step of steps.filter((step) =>
      step.uses?.startsWith("actions/checkout@"),
    )) {
      assert.doesNotMatch(JSON.stringify(step.with), /submodules/);
    }
  }
});

for (const [file, name] of [
  ["frameleaf-quality.yml", "Generate OpenAPI and TypeScript client"],
  ["development-validation.yml", "Generate TypeScript API client"],
]) {
  test(`canonical TypeScript SDK workflow caller uses adapter: ${file}`, () => {
    const steps = Object.values(workflow(file).jobs).flatMap(
      (job) => job.steps ?? [],
    );
    const step = steps.find((item) => item.name === name);
    assert.ok(step, `${file}: generation step exists`);
    assert.match(step.run, /node scripts\/generate-typescript-sdk\.mjs/u, file);
    assert.doesNotMatch(step.run, /\boazapfts\s+--/u, file);
  });
}

test("canonical TypeScript SDK generation has no workflow or mise raw bypass", () => {
  for (const file of readdirSync(path.join(root, ".github/workflows")).filter(
    (name) => /\.ya?ml$/u.test(name),
  )) {
    for (const job of Object.values(workflow(file).jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (typeof step.run === "string") {
          assert.doesNotMatch(
            step.run,
            /\boazapfts\s+--/u,
            `${file}: ${step.name ?? "run"} bypasses canonical SDK adapter`,
          );
        }
      }
    }
  }
  const mise = readFileSync(path.join(root, "mise.toml"), "utf8");
  assert.match(mise, /node scripts\/generate-typescript-sdk\.mjs/u);
  assert.doesNotMatch(mise, /oazapfts\s+--/u);
});

test("action upgrades preserve scoped mise authentication and the existing uv cache policy", () => {
  for (const file of readdirSync(path.join(root, ".github/workflows")).filter(
    (file) => /\.ya?ml$/.test(file),
  )) {
    for (const job of Object.values(workflow(file).jobs)) {
      for (const step of job.steps ?? []) {
        if (step.uses?.startsWith("jdx/mise-action@")) {
          assert.equal(
            step.with.persist_github_token,
            file !== "library-import-qualification.yml",
            file,
          );
        }
      }
    }
  }
  const ml = workflow("frameleaf-quality.yml").jobs[
    "machine-learning"
  ].steps.find((step) => step.uses?.startsWith("astral-sh/setup-uv@"));
  // FL-1264: only main saves; a PR-scoped cache is readable by that PR alone and evicts useful ones.
  assert.equal(ml.with["save-cache"], "${{ github.ref == 'refs/heads/main' }}");
  const scanner = workflow("org-zizmor.yml").jobs.zizmor.steps.find((step) =>
    step.uses?.startsWith("astral-sh/setup-uv@"),
  );
  assert.equal(scanner.with["enable-cache"], false);
});

// FL-464: a main push that changed only one image skipped the other image's build, and GitHub's implicit
// success() then skipped every publish and re-tag job after it, so Deploy went red with nothing published.
test("image publish and re-tag jobs survive the other image's skipped build", () => {
  const jobs = workflow("docker.yml").jobs;
  for (const name of [
    "server-publish",
    "machine-learning-publish",
    "machine-learning-hardware",
    "machine-learning-openvino-publish",
    "retag-server",
    "retag-machine-learning",
  ]) {
    const condition = String(jobs[name].if);
    assert.match(
      condition,
      /!cancelled\(\)/,
      `${name} needs a status function`,
    );
    assert.match(
      condition,
      /needs\['deploy-test'\]\.result == 'success'/,
      `${name} still requires the deployment test`,
    );
  }
  assert.match(
    String(jobs["server-publish"].if),
    /needs\.server\.result == 'success'/,
  );
  assert.match(
    String(jobs["machine-learning-publish"].if),
    /needs\['machine-learning'\]\.result == 'success'/,
  );
});

test("all Docker publication routes require same-run Assistant qualification when pinned", () => {
  const jobs = workflow("docker.yml").jobs;
  const qualification = jobs["assistant-qualification"];
  assert.equal(jobs.changes.steps[0].with.ref, "${{ github.sha }}");
  assert.match(
    jobs.changes.outputs["machine-learning"],
    /steps.assistant.outputs.variant == 'cpu' \|\| steps.filter.outputs\['machine-learning'\] == 'true'/,
  );
  assert.deepEqual(qualification.needs, [
    "changes",
    "machine-learning",
    "machine-learning-openvino-archive",
  ]);
  assert.match(qualification.if, /!cancelled\(\)/);
  assert.match(
    qualification.if,
    /outputs.assistant-variant == 'cpu' && needs.machine-learning.result == 'success'/,
  );
  assert.match(
    qualification.if,
    /outputs.assistant-variant == 'openvino' && needs.machine-learning-openvino-archive.result == 'success'/,
  );
  assert.equal(qualification.steps[0].with.ref, "${{ github.sha }}");
  const archive = qualification.steps.find((step) =>
    /\/download-artifact@/.test(step.uses ?? ""),
  );
  assert.match(
    archive.with.name,
    /^frameleaf-machine-learning.*assistant-variant == 'openvino' && '-openvino'.*-archive-amd64$/,
  );
  assert.equal(archive.with["run-id"], undefined);
  assert.equal(archive.with["github-token"], undefined);
  assert.equal(
    qualification.steps.at(-2).run,
    "node .github/assistant-deploy-gate.mjs qualify",
  );
  assert.equal(qualification.steps.at(-2)["continue-on-error"], undefined);
  const evidence = qualification.steps.at(-1);
  assert.match(evidence.uses, /^actions\/upload-artifact@[a-f0-9]{40}$/);
  assert.equal(evidence.if, undefined);
  assert.equal(evidence["continue-on-error"], undefined);
  assert.equal(evidence.with["if-no-files-found"], "error");
  assert.equal(
    evidence.with.path,
    "${{ runner.temp }}/assistant-qualification-evidence.json",
  );
  assert.equal(
    qualification.steps.filter((step) =>
      /\/download-artifact@/.test(step.uses ?? ""),
    ).length,
    1,
  );
  assert.equal(
    qualification.outputs["amd64-manifest"],
    "${{ steps.qualify.outputs.amd64-manifest }}",
  );
  const deployment = jobs["deploy-test"];
  assert.ok(deployment.needs.includes("assistant-qualification"));
  assert.match(deployment.if, /outputs.amd64-manifest != ''/);
  const publisher = jobs["machine-learning-publish"];
  assert.ok(publisher.needs.includes("assistant-qualification"));
  assert.equal(
    publisher.with["tested-amd64-manifest"],
    "${{ needs.changes.outputs.assistant-variant == 'cpu' && needs.assistant-qualification.outputs.amd64-manifest || '' }}",
  );
  const merger = workflow("local-multi-runner-build.yml").jobs.merge.steps.at(
    -1,
  );
  assert.equal(
    merger.env.TESTED_AMD64_MANIFEST,
    "${{ inputs.tested-amd64-manifest }}",
  );
  assert.match(
    deployment.if,
    /outputs.assistant-qualification == 'false' && needs.assistant-qualification.result == 'skipped'/,
  );
  assert.match(
    deployment.if,
    /outputs.assistant-qualification == 'true' && needs.assistant-qualification.result == 'success'/,
  );
  for (const name of [
    "server-publish",
    "machine-learning-publish",
    "machine-learning-hardware",
    "machine-learning-openvino-publish",
    "retag-server",
    "retag-machine-learning",
  ]) {
    assert.ok(jobs[name].needs.includes("deploy-test"), name);
    assert.match(
      jobs[name].if,
      /needs\['deploy-test'\]\.result == 'success'/,
      name,
    );
  }
});

test("OpenVINO uses exactly one publication path for built and reused ML variants", () => {
  const jobs = workflow("docker.yml").jobs;
  const archive = jobs["machine-learning-openvino-archive"];
  const publisher = jobs["machine-learning-openvino-publish"];
  assert.equal(
    archive.if,
    "needs.changes.outputs.assistant-variant == 'openvino'",
  );
  const {
    mode,
    "tested-amd64-manifest": testedManifest,
    ...variantInputs
  } = publisher.with;
  assert.deepEqual(archive.with, { ...variantInputs, mode: "archive" });
  assert.match(
    publisher.if,
    /machine-learning'\] == 'true' \|\| needs.changes.outputs.assistant-variant == 'openvino'/,
  );
  assert.equal(
    mode,
    "${{ needs.changes.outputs.assistant-variant == 'openvino' && 'publish' || 'push' }}",
  );
  assert.equal(
    testedManifest,
    "${{ needs.changes.outputs.assistant-variant == 'openvino' && needs.assistant-qualification.outputs.amd64-manifest || '' }}",
  );
  assert.equal(
    jobs["machine-learning-hardware"].strategy.matrix.include.some(
      ({ device }) => device === "openvino",
    ),
    false,
  );
  const retag = jobs["retag-machine-learning"].strategy.matrix;
  assert.ok(retag.suffix.includes("-openvino"));
  assert.equal(
    retag.exclude,
    `\${{ fromJSON(needs.changes.outputs.assistant-variant == 'openvino' && '[{"suffix":"-openvino"}]' || '[]') }}`,
  );

  const summary = jobs["success-check-ml"];
  assert.ok(summary.needs.includes("machine-learning-openvino-publish"));
  for (const [variant, mlBuilt, openvino, expected] of [
    ["", false, "skipped", true],
    ["", true, "success", true],
    ["cpu", true, "success", true],
    ["openvino", true, "success", true],
    ["openvino", false, "success", true],
    ["openvino", false, "skipped", false],
    ["openvino", true, "failure", false],
    ["", true, "skipped", false],
  ]) {
    const results = {
      changes: {
        outputs: {
          "machine-learning": String(mlBuilt),
          "assistant-variant": variant,
        },
      },
      integration: { result: "success" },
      "deploy-test": { result: "success" },
      "machine-learning-publish": { result: mlBuilt ? "success" : "skipped" },
      "machine-learning-hardware": { result: mlBuilt ? "success" : "skipped" },
      "retag-machine-learning": { result: mlBuilt ? "skipped" : "success" },
      "machine-learning-openvino-publish": { result: openvino },
    };
    const result = spawnSync("bash", ["-c", summary.steps[0].run], {
      encoding: "utf8",
      env: { ...process.env, RESULTS: JSON.stringify(results) },
    });
    assert.equal(result.status, expected ? 0 : 1, JSON.stringify(results));
  }
});

test("AMD64 publication rejects a substituted archive before its first registry write", () => {
  const publish = workflow(
    "local-multi-runner-build.yml",
  ).jobs.publish.steps.find(
    (step) => step.name === "Push the tested archive by digest, byte for byte",
  );
  assert.equal(
    publish.env.TESTED_AMD64_MANIFEST,
    "${{ inputs.tested-amd64-manifest }}",
  );
  const directory = mkdtempSync(
    path.join(tmpdir(), "assistant-digest-publish-"),
  );
  const qualified = `sha256:${"a".repeat(64)}`;
  const archiveDigest = `sha256:${"b".repeat(64)}`;
  const different = `sha256:${"c".repeat(64)}`;
  try {
    const fixture = path.join(directory, "fixture");
    const temp = path.join(directory, "runner");
    mkdirSync(path.join(fixture, "blobs", "sha256"), { recursive: true });
    mkdirSync(path.join(temp, "archive"), { recursive: true });
    const archive = path.join(temp, "archive", "image.tar");
    const calls = path.join(directory, "oras-calls");
    writeFileSync(
      path.join(temp, "archive", "linux-amd64.json"),
      JSON.stringify({
        platform: "linux/amd64",
        digest: archiveDigest,
      }),
    );
    writeFileSync(
      path.join(fixture, "index.json"),
      JSON.stringify({ manifests: [{ digest: archiveDigest }] }),
    );
    writeFileSync(
      path.join(directory, "oras"),
      [
        "#!/bin/bash",
        'echo "$1" >> "$CALLS"',
        'case "$1" in login) cat >/dev/null ;; resolve) echo "$ARCHIVE_DIGEST" ;; esac',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    for (const [child, expected, success] of [
      [different, qualified, false],
      [different, "invalid", false],
      [qualified, qualified, true],
      [different, "", true],
    ]) {
      writeFileSync(
        path.join(fixture, "blobs", "sha256", archiveDigest.slice(7)),
        JSON.stringify({
          manifests: [
            { platform: { os: "linux", architecture: "amd64" }, digest: child },
            {
              platform: { os: "unknown", architecture: "unknown" },
              digest: qualified,
            },
          ],
        }),
      );
      execFileSync("tar", [
        "-cf",
        archive,
        "-C",
        fixture,
        "index.json",
        "blobs",
      ]);
      writeFileSync(calls, "");
      const result = spawnSync("bash", ["-c", publish.run], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${directory}:${process.env.PATH}`,
          RUNNER_TEMP: temp,
          PLATFORM: "linux/amd64",
          TESTED_AMD64_MANIFEST: expected,
          IMAGE: "frameleaf-machine-learning",
          REGISTRY_TOKEN: "fixture-token",
          ACTOR: "fixture",
          CALLS: calls,
          ARCHIVE_DIGEST: archiveDigest,
        },
      });
      assert.equal(
        result.status,
        success ? 0 : 1,
        result.stderr || result.stdout,
      );
      assert.equal(
        readFileSync(calls, "utf8"),
        success ? "login\ncp\nresolve\nlogout\n" : "",
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("isolated test lanes cover every shard and keep required gates fail-closed", () => {
  const jobs = workflow("test.yml").jobs;
  for (const [id, total] of [
    ["server-medium-core-tests", 6],
    ["server-medium-scale-tests", 6],
  ]) {
    const job = jobs[id];
    assert.ok(job, id);
    assert.deepEqual(
      job.strategy.matrix.shard,
      Array.from({ length: total }, (_, i) => i + 1),
    );
    assert.equal(job.strategy["fail-fast"], false);
    assert.equal(job.needs, "server-medium-image");
    const run = job.steps.find((s) => s.env?.FRAMELEAF_MEDIUM_SUITE);
    assert.equal(
      run.env.FRAMELEAF_MEDIUM_SHARD,
      "${{ matrix.shard }}/" + total,
    );
    assert.match(run.run, /--env FRAMELEAF_MEDIUM_SHARD/);
    assert.ok(job.steps.some((s) => s.run?.includes("docker load")));
    assert.equal(
      job.steps.some((s) => s.with?.target === "medium-test"),
      false,
    );
  }
  for (const [id, dependency, name] of [
    [
      "server-medium-tests",
      "server-medium-core-tests",
      "Medium Tests (Server)",
    ],
    [
      "server-medium-scale-success",
      "server-medium-scale-tests",
      "Medium Scale Tests (Server)",
    ],
  ]) {
    const gate = jobs[id];
    assert.equal(gate.name, name);
    assert.deepEqual(gate.needs, ["plan", "gate", dependency]);
    assert.match(gate.if, /always\(\)/);
    const run = gate.steps[0];
    for (const result of ["success", "failure", "cancelled", "skipped"]) {
      const checked = spawnSync("bash", ["-e", "-c", run.run], {
        env: { ...process.env, RESULT: result },
      });
      assert.equal(
        checked.status === 0,
        result === "success",
        id + ":" + result,
      );
    }
  }
  const api = jobs["e2e-tests-server-cli"];
  const install = api.steps.find(
    (step) => step.name === "Install dependencies",
  ).run;
  assert.match(install, /--filter 'frameleaf-e2e\.\.\.'/);
  assert.match(install, /--filter 'frameleaf\.\.\.'/);
  assert.deepEqual(api.strategy.matrix.suite, [
    "api-1",
    "api-2",
    "api-3",
    "api-4",
    "maintenance",
    "transport",
    "buddy",
    "cloud",
    "accounting",
  ]);
  // FL-1733: the scope job decides Arm; its outputs are pinned in frameleaf-release.test.cjs.
  assert.equal(
    api.strategy.matrix.exclude,
    "${{ fromJSON(needs.e2e-scope.outputs.server-exclude) }}",
  );
  assert.ok(
    api.steps
      .find((s) => s.name === "Archive Docker logs")
      .with.name.includes("matrix.suite"),
  );
  const web = jobs["e2e-tests-web"];
  assert.deepEqual(web.strategy.matrix.shard, [
    1,
    2,
    3,
    "ui-1",
    "ui-2",
    "maintenance",
    "icloud",
  ]);
  for (const job of [api, web]) assert.equal(job.strategy["fail-fast"], false);
  const image = jobs["e2e-image"].steps;
  const builds = image
    .find((s) => s.name === "Build the server image")
    .run.trim()
    .split("\n")
    .map((command) => command.replace(/^docker compose build /, "").split(" "));
  assert.deepEqual(
    builds[0],
    ["frameleaf-server"],
    "keep the server cache graph isolated",
  );
  const compose = load(
    readFileSync(path.join(root, "e2e/docker-compose.yml"), "utf8"),
  );
  const builtServices = builds.flat();
  const saved = image.find((s) => s.name === "Save the server image").run;
  for (const [name, service] of Object.entries(compose.services).filter(
    ([, service]) => service.build,
  )) {
    assert.equal(
      builtServices.filter((candidate) => candidate === name).length,
      1,
      `build ${name} explicitly exactly once`,
    );
    assert.ok(saved.includes(service.image), `export the built ${name} image`);
  }
  assert.match(
    image.find((s) => s.name === "Save the server image").run,
    /frameleaf-postgres:e2e frameleaf-e2e-auth:latest/,
  );
});

test("E2E matrix lanes execute each intended suite once per architecture", () => {
  const jobs = workflow("test.yml").jobs;
  const selected = (job, matrix) => {
    const steps = {};
    const names = [];
    for (const step of job.steps) {
      const expression = step.if
        ?.replace(/^\$\{\{\s*|\s*\}\}$/g, "")
        .replace(/steps\.([\w-]+)\.outcome/g, 'steps["$1"].outcome');
      const run =
        !expression ||
        runInNewContext(expression, {
          matrix,
          steps,
          cancelled: () => false,
          always: () => true,
          success: () => true,
          failure: () => false,
          startsWith: (value, prefix) => String(value).startsWith(prefix),
          github: {
            event_name: "pull_request",
            event: {
              pull_request: {
                head: { repo: { full_name: "Frameleaf/frameleaf-app" } },
              },
            },
            repository: "Frameleaf/frameleaf-app",
          },
        });
      if (step.id) steps[step.id] = { outcome: run ? "success" : "skipped" };
      if (run) names.push(step.name);
    }
    return names;
  };
  const server = jobs["e2e-tests-server-cli"];
  const serverRuns = [
    "Run e2e tests (api & cli)",
    "Run e2e tests (maintenance)",
    "Run upload relay and proxy transport tests",
    "Run two-server direct Buddy acceptance",
    "Run e2e tests (Frameleaf Cloud consent)",
    "Run e2e tests (Frameleaf Cloud description accounting)",
  ];
  for (const runner of server.strategy.matrix.runner) {
    for (const suite of server.strategy.matrix.suite) {
      if (runner === "ubuntu-24.04-arm" && suite === "buddy") continue;
      const names = selected(server, { runner, suite });
      const expected = suite.startsWith("api-")
        ? 0
        : ["maintenance", "transport", "buddy", "cloud", "accounting"].indexOf(
            suite,
          ) + 1;
      assert.deepEqual(
        names.filter((name) => serverRuns.includes(name)),
        [serverRuns[expected]],
        `${runner}:${suite}`,
      );
      assert.equal(
        names.includes("Start Docker Compose"),
        suite.startsWith("api-") || suite === "maintenance",
      );
      assert.equal(names.includes("Run setup web"), false);
    }
  }
  const browser = jobs["e2e-tests-web"];
  const browserRuns = [
    "Run e2e tests (web)",
    "Run ui tests (web)",
    "Run maintenance tests",
    "Run e2e tests (iCloud sync)",
  ];
  const reports = [
    "Archive e2e test (web) results",
    "Archive ui test (web) results",
    "Archive maintenance tests (web) results",
    "Archive e2e test (iCloud sync) results",
  ];
  for (const runner of browser.strategy.matrix.runner) {
    for (const shard of browser.strategy.matrix.shard) {
      const names = selected(browser, { runner, shard });
      const expected = Number.isInteger(shard)
        ? 0
        : ["ui", "maintenance", "icloud"].indexOf(
            shard.replace(/^ui-\d$/, "ui"),
          ) + 1;
      assert.deepEqual(
        names.filter((name) => browserRuns.includes(name)),
        [browserRuns[expected]],
        `${runner}:${shard}`,
      );
      assert.deepEqual(
        names.filter((name) => reports.includes(name)),
        [reports[expected]],
        `${runner}:${shard}`,
      );
      assert.equal(names.includes("Docker build"), shard !== "icloud");
    }
  }
  // FL-1148: without this variable both ui jobs would run the whole ui project.
  assert.equal(
    browser.steps.find((s) => s.name === "Run ui tests (web)").env
      .PLAYWRIGHT_UI_SHARD,
    "${{ matrix.shard }}",
  );
  assert.deepEqual(
    browser.strategy.matrix.shard.filter((shard) => /^ui-/.test(shard)),
    ["ui-1", "ui-2"],
    "e2e/playwright.config.ts selects files for exactly ui-1 and ui-2",
  );
});

test("FL-1764: Test skips app suites only when none of them can see the change", async () => {
  const { alreadyCovered, needsAppSuites, planRun } =
    await import("./ci-plan.mjs");
  for (const files of [
    ["README.md"],
    ["docs/docs/guide.md", ".github/workflows/docker.yml"],
    [".github/release-notes/1.2.26.md"],
  ])
    assert.equal(needsAppSuites(files), false, files.join());
  for (const files of [
    [],
    ["server/src/a.ts"],
    ["README.md", "web/src/a.ts"],
    ["design/frameleaf/README.md"],
    ["docs/package.json"],
    ["pnpm-lock.yaml"],
    ["a-new-folder/file.ts"],
    ["scripts/ci-plan.mjs"],
    [".github/actions/setup/action.yml"],
    [".github/workflows/test.yml"],
    [".github/workflows/frameleaf-cloud-consumers.yml"],
    [".github/workflows/development-validation.yml"],
  ])
    assert.equal(needsAppSuites(files), true, files.join());

  const sha = "a".repeat(40);
  const run = (id, extra = {}) => ({
    id,
    commit_sha: sha,
    workflow_id: "test.yml",
    status: "success",
    event: "schedule",
    ...extra,
  });
  assert.equal(alreadyCovered([run(1), run(2)], 2, sha), true);
  assert.equal(
    alreadyCovered([run(2), run(3, { status: "waiting" })], 2, sha),
    false,
  );
  assert.equal(
    alreadyCovered([run(1, { status: "cancelled" }), run(2)], 2, sha),
    false,
  );
  assert.equal(
    alreadyCovered([run(1, { event: "pull_request" }), run(2)], 2, sha),
    false,
  );
  assert.equal(alreadyCovered([run(1)], 2, sha), false);
  const dispatch = (event_payload) =>
    run(1, { event: "", trigger_event: "workflow_dispatch", event_payload });
  for (const [payload, covered] of [
    ['{"inputs":{"development_validation":"false"}}', true],
    ['{"inputs":{"development_validation":false}}', true],
    ['{"inputs":{"development_validation":"true"}}', false],
    ['{"inputs":{"development_validation":true}}', false],
    ["not json", false],
  ])
    assert.equal(
      alreadyCovered([dispatch(payload), run(2)], 2, sha),
      covered,
      payload,
    );

  const all = { checks: true, app: true };
  const decide = async (
    env,
    files = () => {
      throw new Error("no git");
    },
  ) => {
    const { checks, app } = await planRun(env, files);
    return { checks, app };
  };
  assert.deepEqual(await decide({ EVENT_NAME: "workflow_dispatch" }), all);
  assert.deepEqual(await decide({ EVENT_NAME: "pull_request" }), all);
  assert.deepEqual(
    await decide({ EVENT_NAME: "pull_request", BASE_SHA: sha }),
    all,
  );
  assert.deepEqual(
    await decide({ EVENT_NAME: "pull_request", BASE_SHA: sha }, () => [
      "README.md",
    ]),
    { checks: true, app: false },
  );
  assert.deepEqual(
    await decide({
      EVENT_NAME: "schedule",
      GITHUB_SERVER_URL: "http://127.0.0.1:1",
      GITHUB_REPOSITORY: "o/r",
    }),
    all,
  );
});

test("FL-1764: heavy Test jobs wait for every fast check, and main is tested only when a run is started", () => {
  const w = workflow("test.yml");
  assert.equal(w.on.push, undefined);
  // no timer: the hourly run on main took every runner and held up releases
  assert.equal(w.on.schedule, undefined);
  assert.equal(
    w.concurrency["cancel-in-progress"],
    "${{ github.event_name != 'schedule' }}",
  );
  for (const id of ["server-medium-image", "e2e-image"]) {
    assert.ok(w.jobs[id].needs.includes("gate"), id);
    assert.match(w.jobs[id].if, /needs\.gate\.result == 'success'/);
  }
  const aggregated = {
    "server-unit-lanes": "server-unit-tests",
    "web-lint-shards": "web-lint",
    "web-unit-lanes": "web-unit-tests",
  };
  const fast = Object.entries(w.jobs)
    .filter(
      ([id, job]) =>
        id !== "gate" &&
        id !== "cloud-consumer-tests" &&
        [job.needs ?? []].flat().includes("plan"),
    )
    .filter(([, job]) => ![job.needs].flat().includes("gate"))
    .map(([id]) => id)
    .filter((id) => !aggregated[id]);
  assert.deepEqual(
    [...w.jobs.gate.needs].sort(),
    ["plan", ...fast.filter((id) => id !== "plan")].sort(),
  );
});
