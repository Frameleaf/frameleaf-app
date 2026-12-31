#!/usr/bin/env node
// Shared release integrity check; NAS packaging also requires signed build provenance.
const assert = require("node:assert/strict");
const fsSync = require("node:fs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { createRequire } = require("node:module");
const { isDeepStrictEqual, promisify } = require("node:util");
const { load } = createRequire(
  path.resolve(__dirname, "../server/package.json"),
)("js-yaml");
const {
  hash,
  MANAGER_ASSETS,
  VARIANTS,
  REPOSITORY,
  SOURCE,
  cosign,
  github,
  trustedRun,
  ATTESTATION_TYPE,
  COSIGN_PUBLIC_KEY,
  COSIGN_PREVIOUS_PUBLIC_KEY,
  runFromUrl,
  FORGEJO_SOURCE,
  isPrereleaseVersion,
} = require("./frameleaf-release.cjs");
const FORGEJO_RUN = new RegExp(`^${FORGEJO_SOURCE}/actions/runs/[0-9]+$`);
// One check is a few registry requests; a registry that stops answering must not hold the rest.
const COSIGN_TIMEOUT = 60_000;
const CHECKS_AT_ONCE = 4;
/**
 * Trusted signing keys for release verification: the current key first, then the rotated previous key
 * when present (FL-1678), so older releases and key rotations stay verifiable for rollbacks and recovery.
 */
function cosignKeys() {
  const primary = path.resolve(__dirname, "..", COSIGN_PUBLIC_KEY);
  const previous = path.resolve(__dirname, "..", COSIGN_PREVIOUS_PUBLIC_KEY);
  return fsSync.existsSync(previous) ? [primary, previous] : [primary];
}
async function verifyWithAnyKey(check) {
  let lastError;
  for (const key of cosignKeys()) {
    try {
      return await check(key);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}
/** Runs cosign without blocking; `cache` is where it keeps Sigstore's trust root (default ~/.sigstore). */
const cosignRunner = (cache) => async (file, args) =>
  (
    await promisify(execFile)(file, args, {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: COSIGN_TIMEOUT,
      env: { ...process.env, ...(cache && { TUF_ROOT: cache }) },
    })
  ).stdout;
/**
 * Runs every check, a few at a time, and starts no more after the first failure. cosign processes that share a
 * trust root cache fail when they refresh it together, so each lane has its own.
 */
async function runChecks(checks, run) {
  const caches =
    !run && (await fs.mkdtemp(path.join(os.tmpdir(), "frameleaf-cosign-")));
  const waiting = [...checks];
  const lane = async (_, index) => {
    const laneRun = run ?? cosignRunner(path.join(caches, String(index)));
    while (waiting.length > 0)
      try {
        await waiting.shift()(laneRun);
      } catch (error) {
        waiting.length = 0;
        throw error;
      }
  };
  try {
    // Every lane ends before its cache is removed.
    const lanes = await Promise.allSettled(
      Array.from({ length: CHECKS_AT_ONCE }, lane),
    );
    const failed = lanes.find(({ status }) => status === "rejected");
    if (failed) throw failed.reason;
  } finally {
    if (caches) await fs.rm(caches, { recursive: true, force: true });
  }
}
// FL-1885: mirror-release-images.sh copies every published image to Docker Hub under the same digest and
// signs the copy with the same key. Release files keep naming GHCR (the verifier in Managers already
// installed requires it); Manager downloads from Docker Hub when a release's copies are all there.
const mirrored = (reference) =>
  reference.replace(/^ghcr\.io\/frameleaf\//, "docker.io/frameleaf/");
function mirroredImages(images) {
  return {
    ...images,
    server: mirrored(images.server),
    machineLearning: mirrored(images.machineLearning),
    machineLearningVariants: Object.fromEntries(
      Object.entries(images.machineLearningVariants ?? {}).map(
        ([name, image]) => [name, mirrored(image)],
      ),
    ),
    postgres: mirrored(images.postgres),
  };
}

async function verifyBundle(
  directory,
  expectedTag,
  { authenticate = false, mirror = false, channel, run, request = github } = {},
) {
  assert.match(expectedTag, /^frameleaf-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  const names = MANAGER_ASSETS.filter((name) => name !== "SHA256SUMS");
  const lines = (await fs.readFile(path.join(directory, "SHA256SUMS"), "utf8"))
    .trimEnd()
    .split("\n");
  assert.equal(lines.length, names.length, "Incomplete release checksums");
  const checksums = new Map();
  for (const line of lines) {
    const match = /^([a-f0-9]{64})  ([A-Za-z0-9.-]+)$/.exec(line);
    assert(
      match && names.includes(match[2]),
      `Invalid checksum entry: ${line}`,
    );
    assert(!checksums.has(match[2]), `Duplicate checksum: ${match[2]}`);
    checksums.set(match[2], match[1]);
  }
  for (const name of names) {
    const file = path.join(directory, name);
    assert((await fs.lstat(file)).isFile(), `${name} is not a regular file`);
    assert.equal(
      hash(await fs.readFile(file)).slice(7),
      checksums.get(name),
      `${name} checksum differs`,
    );
  }
  const manifest = JSON.parse(
    await fs.readFile(path.join(directory, "release-manifest.json"), "utf8"),
  );
  assert.equal(manifest.schemaVersion, 3);
  assert.equal(manifest.repository, REPOSITORY);
  assert.equal(manifest.tag, expectedTag, "Release tag differs");
  assert.match(manifest.sourceCommit, /^[a-f0-9]{40}$/);
  // Releases before 1.4.0 also shipped these two machine-learning images. Manager still verifies
  // such a release to go back to it or to restore a recovery point taken on it.
  const retired = (manifest.images ?? []).filter(
    (item) =>
      item.image === "ghcr.io/frameleaf/frameleaf-machine-learning" &&
      ["-armnn", "-rknn"].includes(item.suffix),
  );
  assert(
    retired.length === 0 ||
      (retired.length === 2 && retired[0].suffix !== retired[1].suffix),
    "Incomplete image set",
  );
  for (const image of retired) {
    assert.match(image.digest, /^sha256:[a-f0-9]{64}$/);
    assert.equal(
      image.sourceCommit,
      manifest.sourceCommit,
      "Image source differs",
    );
  }
  assert.equal(
    manifest.images?.length,
    VARIANTS.length + retired.length,
    "Incomplete image set",
  );
  for (const spec of VARIANTS) {
    const image = manifest.images.find(
      (item) =>
        item.image === `ghcr.io/frameleaf/${spec.image}` &&
        item.suffix === spec.suffix,
    );
    assert(image, `Missing ${spec.image}${spec.suffix}`);
    assert.match(image.digest, /^sha256:[a-f0-9]{64}$/);
    assert.equal(
      image.sourceCommit,
      manifest.sourceCommit,
      "Image source differs",
    );
  }
  const nas = JSON.parse(
    await fs.readFile(path.join(directory, "nas-manifest.json"), "utf8"),
  );
  verifyNasManifest(nas, manifest);
  const env = await fs.readFile(path.join(directory, "example.env"), "utf8");
  const expectedEnvVersion =
    channel === "beta" ||
    (channel === undefined && isPrereleaseVersion(expectedTag))
      ? "beta"
      : "latest";
  assert.deepEqual(
    // FL-294: FRAMELEAF_VERSION only; a leftover IMMICH_VERSION line would be a second, ignored setting
    env.match(
      /^[ \t]*(?:export[ \t]+)?(?:FRAMELEAF|IMMICH)_VERSION[ \t]*(?:=|:).*$/gm,
    ),
    [`FRAMELEAF_VERSION=${expectedEnvVersion}`],
    "Environment version differs",
  );
  assert.deepEqual(
    env.match(/^# This release: .*$/gm),
    [`# This release: FRAMELEAF_VERSION=${expectedTag}`],
    "Environment release tag differs",
  );
  for (const name of ["docker-compose.yml", "docker-compose.rootless.yml"]) {
    const compose = await fs.readFile(path.join(directory, name), "utf8");
    const services = load(compose)?.services;
    for (const [service, image] of [["database", "postgres"]])
      assert.equal(
        services?.[service]?.image,
        nas.images[image],
        `${name}: NAS ${image} differs`,
      );
    for (const [service, image] of [
      ["frameleaf-server", "frameleaf-server"],
      ["frameleaf-machine-learning", "frameleaf-machine-learning"],
    ])
      assert(
        [
          `ghcr.io/frameleaf/${image}:\${FRAMELEAF_VERSION:-latest}`,
          // what releases before 1.4.0 were built with; never written by a new release
          `ghcr.io/frameleaf/${image}:\${FRAMELEAF_VERSION:-\${IMMICH_VERSION:-latest}}`,
        ].includes(services?.[service]?.image),
        `${name}: ${service} image version differs`,
      );
  }
  for (const name of names.filter((name) => name !== "release-manifest.json"))
    assert.equal(
      manifest.assets?.[name],
      `sha256:${checksums.get(name)}`,
      `${name} authenticated checksum differs`,
    );
  if (authenticate) {
    const checks = manifest.images.flatMap((image) => {
      const canonical = `${image.image}@${image.digest}`;
      const reference = mirror ? mirrored(canonical) : canonical;
      return [
        (run) =>
          verifyWithAnyKey((key) =>
            cosign(["verify", "--key", key, reference], run),
          ),
        // The attestation is copied unchanged, so its subject is the GHCR name on either registry.
        (run) =>
          verifyAttestedPredicate(
            reference,
            ATTESTATION_TYPE,
            manifest,
            run,
            image.image,
          ),
      ];
    });
    // The database is pinned by digest in the attested NAS manifest; this proves the copy is there to pull.
    if (mirror)
      checks.push((run) =>
        verifyWithAnyKey((key) =>
          cosign(
            [
              "verify",
              "--key",
              key,
              mirrored(nas.images.postgres).replace(/:[^/@]+(?=@)/, ""),
            ],
            run,
          ),
        ),
      );
    await runChecks(checks, run);
    const id = new RegExp(`^${SOURCE}/actions/runs/([0-9]+)$`).exec(
      manifest.buildRun,
    )?.[1];
    // FL-1678: a release built on Forgejo links its run there.
    // FL-1722: that server is private, so an install (no Forgejo token) cannot read the run. The cosign
    // signature and the signed attestation checked above already bind this manifest, its source commit
    // and its build run to the Frameleaf key; CI, which has a token, still checks the run itself.
    const unreadable =
      !id && !process.env.FORGEJO_TOKEN && FORGEJO_RUN.test(manifest.buildRun);
    if (!unreadable) {
      const buildRun = id
        ? await request(`actions/runs/${id}`)
        : await runFromUrl(manifest.buildRun);
      assert(
        buildRun && trustedRun(buildRun, manifest.sourceCommit),
        "Build provenance is not trusted",
      );
    }
  }
  return manifest;
}

async function verifyAttestedPredicate(
  reference,
  type,
  predicate,
  run = cosignRunner(),
  image = reference.split("@")[0],
) {
  const digest = reference.split("@")[1];
  await verifyWithAnyKey(async (key) => {
    const envelopes = (
      await cosign(
        ["verify-attestation", "--key", key, "--type", type, reference],
        run,
      )
    )
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert(
      envelopes.some((envelope) => {
        const statement = JSON.parse(
          Buffer.from(envelope.payload, "base64").toString("utf8"),
        );
        return (
          statement.predicateType === type &&
          statement.subject?.some(
            (subject) =>
              subject.name === image &&
              subject.digest?.sha256 === digest.slice(7),
          ) &&
          isDeepStrictEqual(statement.predicate, predicate)
        );
      }),
      "Signed attestation differs from expected evidence",
    );
  });
}

function verifyNasManifest(nas, release) {
  assert.equal(nas.schemaVersion, 3);
  for (const field of ["tag", "sourceCommit", "buildRun"])
    assert.equal(nas[field], release[field], `NAS ${field} differs`);
  for (const image of release.images) {
    const expected = image.image.endsWith("/frameleaf-server")
      ? nas.images.server
      : image.suffix
        ? nas.images.machineLearningVariants?.[image.suffix.slice(1)]
        : nas.images.machineLearning;
    assert.equal(
      expected,
      `${image.image}@${image.digest}`,
      "NAS release image differs",
    );
  }
  // The database image tag comes from the bundle (review M2): any frameleaf-postgres release build with a
  // PostgreSQL major, optional beta/rc or minor, and its pgvector version, pinned by digest and verified as a
  // dependency of this release. Which tag ships (e.g. the move from a beta to GA) is a release decision
  // declared below, not a constant in this verifier.
  assert.match(
    nas.images.postgres,
    POSTGRES_IMAGE,
    "NAS database image is not a digest-pinned frameleaf-postgres build",
  );
  assert(
    release.dependencies?.some(
      ({ reference, digest }) =>
        `${reference.split("@")[0]}@${digest}` === nas.images.postgres,
    ),
    "NAS database was not verified for this release",
  );
  verifyDatabaseImageChange(nas.databaseImageChange, nas.images.postgres);
}

const POSTGRES_IMAGE =
  /^ghcr\.io\/frameleaf\/frameleaf-postgres:(\d+)(?:beta\d+|rc\d+|\.\d+)?-pgvector\d+\.\d+\.\d+@sha256:[a-f0-9]{64}$/;
const POSTGRES_REFERENCE =
  /^ghcr\.io\/frameleaf\/frameleaf-postgres:(\d+)(?:beta\d+|rc\d+|\.\d+)?-pgvector\d+\.\d+\.\d+$/;

/**
 * A release that replaces the database image in place (same PostgreSQL major, no logical restore) must say
 * so in the signed NAS manifest: exactly which previous image references it may replace and that a
 * checkpoint backup precedes the change. Manager moves every undeclared database image change by dump and
 * restore into a new folder (FL-1265). Absent for releases that keep their database image or move it.
 */
function verifyDatabaseImageChange(change, postgres) {
  if (change === undefined) return;
  assert(
    change && typeof change === "object" && !Array.isArray(change),
    "NAS databaseImageChange must be an object",
  );
  assert.deepEqual(
    Object.keys(change)
      .filter((key) => key !== "notes")
      .sort(),
    ["from", "requiresBackup", "strategy", "to"],
    "NAS databaseImageChange has unexpected fields",
  );
  assert.equal(change.strategy, "in-place", "NAS databaseImageChange strategy");
  assert.equal(
    change.requiresBackup,
    true,
    "NAS databaseImageChange must require a backup",
  );
  assert.equal(
    change.to,
    postgres.split("@")[0],
    "NAS databaseImageChange target differs from the database image",
  );
  const major = POSTGRES_REFERENCE.exec(change.to)?.[1];
  assert(
    major,
    "NAS databaseImageChange target is not a frameleaf-postgres reference",
  );
  assert(
    Array.isArray(change.from) &&
      change.from.length > 0 &&
      new Set(change.from).size === change.from.length,
    "NAS databaseImageChange.from must list previous image references",
  );
  for (const previous of change.from) {
    const from = POSTGRES_REFERENCE.exec(previous)?.[1];
    assert(
      from,
      `NAS databaseImageChange.from entry is not a frameleaf-postgres reference: ${previous}`,
    );
    assert.equal(
      from,
      major,
      `NAS databaseImageChange crosses a PostgreSQL major (${previous}); that needs a restore`,
    );
    assert.notEqual(
      previous,
      change.to,
      "NAS databaseImageChange.from repeats the target",
    );
  }
  if (change.notes !== undefined)
    assert.equal(
      typeof change.notes,
      "string",
      "NAS databaseImageChange notes must be text",
    );
}

/**
 * Whether Docker Hub has every image of the release, by digest. HEAD requests do not use the 100 image requests an
 * hour Docker Hub allows an address without an account; one that has none left is refused here too, and gets GHCR.
 */
async function onDockerHub(references) {
  const tokens = new Map();
  const token = (repository) => {
    if (!tokens.has(repository))
      tokens.set(
        repository,
        fetch(
          `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repository}:pull`,
          { signal: AbortSignal.timeout(10_000) },
        ).then(async (response) => (await response.json()).token),
      );
    return tokens.get(repository);
  };
  const found = await Promise.all(
    references.map(async (reference) => {
      const [, repository, digest] =
        /^docker\.io\/([^:@]+)(?::[^@]+)?@(sha256:[a-f0-9]{64})$/.exec(
          reference,
        );
      const response = await fetch(
        `https://registry-1.docker.io/v2/${repository}/manifests/${digest}`,
        {
          method: "HEAD",
          headers: {
            Authorization: `Bearer ${await token(repository)}`,
            Accept:
              "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
          },
          signal: AbortSignal.timeout(10_000),
        },
      );
      return response.ok;
    }),
  ).catch(() => [false]);
  return found.every(Boolean);
}

/**
 * FL-1885: what Manager installs from. Docker Hub when every image of the release is there, GHCR otherwise (the
 * mirror is still copying, the release predates it, or Docker Hub is unreachable or rate limiting). Images are named
 * by digest, so signatures verified on one registry hold for the same digests on the other: they are read from GHCR,
 * because reading them from Docker Hub used up the allowance the download needs. Docker Hub's copies are verified
 * only when GHCR can't answer. The choice is kept beside the downloaded bundle, so checking the same download again
 * names the same images.
 */
async function verifyForInstall(
  directory,
  tag,
  { available = onDockerHub, ...options } = {},
) {
  const marker = path.join(directory, "registry");
  const read = await fs.readFile(marker, "utf8").catch(() => "");
  const kept = ["docker.io", "ghcr.io"].find((name) => name === read);
  let release;
  let onMirror = false;
  try {
    release = await verifyBundle(directory, tag, {
      ...options,
      authenticate: true,
    });
  } catch (error) {
    // An installation on GHCR needs GHCR.
    if (kept === "ghcr.io") throw error;
    // The message can quote the unverified download: one line, no control characters.
    const reason = String(error?.message ?? error)
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
      .slice(0, 300);
    console.error(
      `Release ${tag}: not verified on GHCR, checking Docker Hub (${reason})`,
    );
    release = await verifyBundle(directory, tag, {
      ...options,
      authenticate: true,
      mirror: true,
    });
    onMirror = true;
  }
  const nas = JSON.parse(
    await fs.readFile(path.join(directory, "nas-manifest.json"), "utf8"),
  );
  const copies = [
    ...release.images.map((image) => `${image.image}@${image.digest}`),
    nas.images.postgres,
  ].map(mirrored);
  const registry =
    kept ?? (onMirror || (await available(copies)) ? "docker.io" : "ghcr.io");
  // Best effort: without it the next check of this download simply chooses again.
  if (!kept)
    await fs.writeFile(marker, registry, { mode: 0o600 }).catch(() => {});
  if (registry === "docker.io") nas.images = mirroredImages(nas.images);
  return { release, nas };
}

module.exports = {
  verifyBundle,
  verifyForInstall,
  mirrored,
  mirroredImages,
  verifyNasManifest,
  verifyAttestedPredicate,
  verifyDatabaseImageChange,
  verifyWithAnyKey,
};
if (require.main === module)
  verifyBundle(process.argv[2], process.argv[3])
    .then((manifest) => console.log(`Verified ${manifest.tag} release assets`))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
