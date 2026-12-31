const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {
  createBundle,
  hash,
  INSTALL_FILES,
  VARIANTS,
  REPOSITORY,
} = require("./frameleaf-release.cjs");
const {
  verifyBundle,
  verifyNasManifest,
  verifyDatabaseImageChange,
} = require("./verify-release-bundle.cjs");

test("NAS packaging accepts one complete version-matched release bundle", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "frameleaf-bundle-"));
  const tag = "frameleaf-v3.1.0-12";
  const sourceCommit = "a".repeat(40);
  try {
    await fs.mkdir(path.join(root, "docker"));
    await fs.mkdir(path.join(root, "server/src/fork-schema"), {
      recursive: true,
    });
    await fs.mkdir(path.join(root, "packaging/nas"), { recursive: true });
    for (const name of INSTALL_FILES)
      await fs.writeFile(
        path.join(root, "docker", name),
        name === "example.env"
          ? "FRAMELEAF_VERSION=latest\n"
          : name.startsWith("docker-compose")
            ? [
                "services:",
                "  frameleaf-server:",
                "    image: ghcr.io/frameleaf/frameleaf-server:${FRAMELEAF_VERSION:-latest}",
                "  frameleaf-machine-learning:",
                "    image: ghcr.io/frameleaf/frameleaf-machine-learning:${FRAMELEAF_VERSION:-latest}",
                "  database:",
                `    image: ghcr.io/frameleaf/frameleaf-postgres:19beta4-pgvector0.8.7@sha256:${"c".repeat(64)}`,
                "",
              ].join("\n")
            : "services: {}\n",
      );
    const manifest = {
      schemaVersion: 3,
      repository: REPOSITORY,
      tag,
      sourceCommit,
      buildRun: "https://github.com/Frameleaf/frameleaf-app/actions/runs/123",
      dependencies: [
        {
          reference:
            "ghcr.io/frameleaf/frameleaf-postgres:19beta4-pgvector0.8.7",
          digest: `sha256:${"c".repeat(64)}`,
        },
      ],
      images: VARIANTS.map((spec) => ({
        image: `ghcr.io/frameleaf/${spec.image}`,
        suffix: spec.suffix,
        platforms: spec.platforms,
        digest: `sha256:${"b".repeat(64)}`,
        sourceCommit,
      })),
    };
    const bundle = path.join(root, "bundle");
    await createBundle(bundle, root, tag, manifest);
    const sumsFile = path.join(bundle, "SHA256SUMS");
    const originalSums = await fs.readFile(sumsFile, "utf8");
    assert.equal(manifest.schemaVersion, 3);
    const generatedNas = JSON.parse(
      await fs.readFile(path.join(bundle, "nas-manifest.json"), "utf8"),
    );
    assert.equal(generatedNas.schemaVersion, 3);
    assert.equal(generatedNas.buildRun, manifest.buildRun);
    assert.equal(generatedNas.migration, undefined);
    assert.equal(generatedNas.images.valkey, undefined);
    assert.equal(
      await fs.stat(path.join(bundle, "supported-versions.json")).then(
        () => true,
        () => false,
      ),
      false,
    );
    const refreshSums = async () => {
      const lines = await Promise.all(
        originalSums
          .trimEnd()
          .split("\n")
          .map(async (line) => {
            const name = line.split("  ")[1];
            return `${hash(await fs.readFile(path.join(bundle, name))).slice(7)}  ${name}`;
          }),
      );
      await fs.writeFile(sumsFile, lines.join("\n") + "\n");
    };
    assert.equal((await verifyBundle(bundle, tag)).tag, tag);
    await assert.rejects(
      verifyBundle(bundle, "frameleaf-v3.1.0-13"),
      /Release tag differs/,
    );
    const composeFile = path.join(bundle, "docker-compose.yml");
    const originalCompose = await fs.readFile(composeFile, "utf8");
    await fs.appendFile(composeFile, "# changed\n");
    await assert.rejects(verifyBundle(bundle, tag), /checksum differs/);
    await fs.writeFile(composeFile, originalCompose);
    await refreshSums();

    const envFile = path.join(bundle, "example.env");
    const originalEnv = await fs.readFile(envFile, "utf8");
    for (const assignment of [
      "FRAMELEAF_VERSION=other",
      "FRAMELEAF_VERSION = other",
      "FRAMELEAF_VERSION: other",
      "export FRAMELEAF_VERSION=other",
      // a leftover deprecated name is a second setting too
      "IMMICH_VERSION=other",
    ]) {
      await fs.writeFile(envFile, `${originalEnv}${assignment}\n`);
      await refreshSums();
      await assert.rejects(
        verifyBundle(bundle, tag),
        /Environment version differs/,
      );
    }
    await fs.writeFile(envFile, originalEnv);
    await refreshSums();
    // The bundle names its own exact tag beside the latest setting.
    assert.ok(
      originalEnv.includes(
        `# This release: FRAMELEAF_VERSION=${tag}\nFRAMELEAF_VERSION=latest\n`,
      ),
    );
    await fs.writeFile(
      envFile,
      originalEnv.replace(tag, "frameleaf-v3.1.0-13"),
    );
    await refreshSums();
    await assert.rejects(
      verifyBundle(bundle, tag),
      /Environment release tag differs/,
    );
    await fs.writeFile(envFile, originalEnv);
    await refreshSums();

    for (const name of ["docker-compose.yml", "docker-compose.rootless.yml"])
      for (const image of ["frameleaf-server", "frameleaf-machine-learning"]) {
        const file = path.join(bundle, name);
        const valid = await fs.readFile(file, "utf8");
        await fs.writeFile(
          file,
          valid.replace(
            `ghcr.io/frameleaf/${image}:\${FRAMELEAF_VERSION:-latest}`,
            `ghcr.io/frameleaf/${image}:wrong`,
          ) + `# \${FRAMELEAF_VERSION:-latest}\n`,
        );
        await refreshSums();
        await assert.rejects(
          verifyBundle(bundle, tag),
          /image version differs/,
        );
        await fs.writeFile(file, valid);
        await refreshSums();
      }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

// Review M2: the database image tag is taken from the bundle, so a GA (or later beta) PostgreSQL build can
// ship without changing this verifier; the digest and dependency checks stay, and an in-place image change
// must be declared in the signed NAS manifest.
test("the verifier accepts any digest-pinned frameleaf-postgres build the release verified and checks declared image changes", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "frameleaf-bundle-pg-"));
  const tag = "frameleaf-v3.2.0-1";
  const sourceCommit = "a".repeat(40);
  const image = (name) => `ghcr.io/frameleaf/frameleaf-postgres:${name}`;
  const ga = `${image("19.0-pgvector0.8.7")}@sha256:${"d".repeat(64)}`;
  try {
    await fs.mkdir(path.join(root, "docker/postgres"), { recursive: true });
    for (const name of INSTALL_FILES)
      await fs.writeFile(
        path.join(root, "docker", name),
        name === "example.env"
          ? "FRAMELEAF_VERSION=latest\n"
          : name.startsWith("docker-compose")
            ? [
                "services:",
                "  frameleaf-server:",
                "    image: ghcr.io/frameleaf/frameleaf-server:${FRAMELEAF_VERSION:-latest}",
                "  frameleaf-machine-learning:",
                "    image: ghcr.io/frameleaf/frameleaf-machine-learning:${FRAMELEAF_VERSION:-latest}",
                "  database:",
                `    image: ${ga}`,
                "",
              ].join("\n")
            : "services: {}\n",
      );
    const manifest = {
      schemaVersion: 3,
      repository: REPOSITORY,
      tag,
      sourceCommit,
      buildRun: "https://github.com/Frameleaf/frameleaf-app/actions/runs/123",
      dependencies: [{ reference: ga.split("@")[0], digest: ga.split("@")[1] }],
      images: VARIANTS.map((spec) => ({
        image: `ghcr.io/frameleaf/${spec.image}`,
        suffix: spec.suffix,
        platforms: spec.platforms,
        digest: `sha256:${"b".repeat(64)}`,
        sourceCommit,
      })),
    };
    const bundle = path.join(root, "bundle");
    await createBundle(bundle, root, tag, manifest);
    const nas = JSON.parse(
      await fs.readFile(path.join(bundle, "nas-manifest.json"), "utf8"),
    );
    assert.equal(nas.images.postgres, ga);
    assert.equal(nas.databaseImageChange, undefined);
    assert.equal((await verifyBundle(bundle, tag)).tag, tag);
    // Tags the verifier accepts, each still digest-pinned and listed as a verified dependency.
    for (const name of [
      "19beta4-pgvector0.8.7",
      "19rc1-pgvector0.8.7",
      "19.0-pgvector0.8.7",
      "19.2-pgvector0.9.1",
      "20beta1-pgvector0.9.0",
    ]) {
      const postgres = `${image(name)}@sha256:${"e".repeat(64)}`;
      verifyNasManifest(
        { ...nas, images: { ...nas.images, postgres } },
        {
          ...manifest,
          dependencies: [
            { reference: image(name), digest: postgres.split("@")[1] },
          ],
        },
      );
    }
    for (const postgres of [
      image("19.0-pgvector0.8.7"),
      `${image("latest")}@sha256:${"e".repeat(64)}`,
      `${image("19.0")}@sha256:${"e".repeat(64)}`,
      `docker.io/library/postgres:19.0-pgvector0.8.7@sha256:${"e".repeat(64)}`,
      `${image("19.0-pgvector0.8.7")}@sha256:${"f".repeat(64)}`, // not the verified digest
    ])
      assert.throws(
        () =>
          verifyNasManifest(
            { ...nas, images: { ...nas.images, postgres } },
            manifest,
          ),
        /NAS database (?:image is not a digest-pinned|was not verified)/,
        postgres,
      );
    // A declared in-place change: same major, exact target, backup required, previous images listed once.
    const declared = {
      strategy: "in-place",
      from: [image("19beta4-pgvector0.8.7"), image("19rc1-pgvector0.8.7")],
      to: image("19.0-pgvector0.8.7"),
      requiresBackup: true,
      notes: "PostgreSQL 19 GA keeps the beta 4 on-disk format.",
    };
    verifyDatabaseImageChange(declared, ga);
    verifyDatabaseImageChange(undefined, ga);
    for (const [label, change] of [
      ["null", null],
      ["array", [declared]],
      ["strategy", { ...declared, strategy: "pg_upgrade" }],
      ["no backup", { ...declared, requiresBackup: false }],
      ["target differs", { ...declared, to: image("19.1-pgvector0.8.7") }],
      ["crosses a major", { ...declared, from: [image("18.4-pgvector0.8.7")] }],
      ["empty from", { ...declared, from: [] }],
      [
        "duplicate from",
        {
          ...declared,
          from: [
            image("19beta4-pgvector0.8.7"),
            image("19beta4-pgvector0.8.7"),
          ],
        },
      ],
      [
        "from is the target",
        { ...declared, from: [image("19.0-pgvector0.8.7")] },
      ],
      [
        "foreign from",
        { ...declared, from: ["docker.io/library/postgres:19beta4"] },
      ],
      ["extra field", { ...declared, pgUpgrade: true }],
      ["notes type", { ...declared, notes: 7 }],
    ])
      assert.throws(
        () => verifyDatabaseImageChange(change, ga),
        /NAS databaseImageChange/,
        label,
      );
    assert.throws(
      () =>
        verifyNasManifest(
          {
            ...nas,
            databaseImageChange: {
              ...declared,
              to: image("19.1-pgvector0.8.7"),
            },
          },
          manifest,
        ),
      /NAS databaseImageChange target differs/,
    );
    // createBundle embeds docker/postgres/database-image-change.json after validating it against the image.
    await fs.writeFile(
      path.join(root, "docker/postgres/database-image-change.json"),
      JSON.stringify(declared),
    );
    const changed = path.join(root, "bundle-change");
    await createBundle(changed, root, tag, manifest);
    const declaredNas = JSON.parse(
      await fs.readFile(path.join(changed, "nas-manifest.json"), "utf8"),
    );
    assert.deepEqual(declaredNas.databaseImageChange, declared);
    assert.equal((await verifyBundle(changed, tag)).tag, tag);
    await fs.writeFile(
      path.join(root, "docker/postgres/database-image-change.json"),
      JSON.stringify({ ...declared, to: image("19.1-pgvector0.8.7") }),
    );
    await assert.rejects(
      createBundle(path.join(root, "bundle-bad"), root, tag, manifest),
      /target differs/,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a release from before 1.4.0 still verifies, so Manager can go back to it", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "frameleaf-bundle-"));
  const tag = "frameleaf-v1.3.24";
  const sourceCommit = "a".repeat(40);
  const version = "${FRAMELEAF_VERSION:-latest}";
  const build = async (name, retired) => {
    const source = path.join(root, name);
    await fs.mkdir(path.join(source, "docker"), { recursive: true });
    await fs.mkdir(path.join(source, "server/src/fork-schema"), {
      recursive: true,
    });
    await fs.mkdir(path.join(source, "packaging/nas"), { recursive: true });
    for (const file of INSTALL_FILES)
      await fs.writeFile(
        path.join(source, "docker", file),
        file === "example.env"
          ? "FRAMELEAF_VERSION=latest\n"
          : file.startsWith("docker-compose")
            ? [
                "services:",
                "  frameleaf-server:",
                `    image: ghcr.io/frameleaf/frameleaf-server:${version}`,
                "  frameleaf-machine-learning:",
                `    image: ghcr.io/frameleaf/frameleaf-machine-learning:${version}`,
                "  database:",
                `    image: ghcr.io/frameleaf/frameleaf-postgres:19.0-pgvector0.8.7@sha256:${"c".repeat(64)}`,
                "",
              ].join("\n")
            : "services: {}\n",
      );
    const image = (spec) => ({
      image: `ghcr.io/frameleaf/${spec.image}`,
      suffix: spec.suffix,
      platforms: spec.platforms,
      digest: `sha256:${"b".repeat(64)}`,
      sourceCommit,
    });
    const bundle = path.join(source, "bundle");
    await createBundle(bundle, source, tag, {
      schemaVersion: 3,
      repository: REPOSITORY,
      tag,
      sourceCommit,
      buildRun: "https://github.com/Frameleaf/frameleaf-app/actions/runs/123",
      dependencies: [
        {
          reference: "ghcr.io/frameleaf/frameleaf-postgres:19.0-pgvector0.8.7",
          digest: `sha256:${"c".repeat(64)}`,
        },
      ],
      images: [
        ...VARIANTS.map(image),
        ...retired.map((suffix) =>
          image({
            image: "frameleaf-machine-learning",
            suffix,
            platforms: ["linux/arm64"],
          }),
        ),
      ],
    });
    // a new release never writes the old version fallback, so put it in as the old releases have it
    for (const file of ["docker-compose.yml", "docker-compose.rootless.yml"]) {
      const compose = path.join(bundle, file);
      await fs.writeFile(
        compose,
        (await fs.readFile(compose, "utf8")).replaceAll(
          version,
          "${FRAMELEAF_VERSION:-${IMMICH_VERSION:-latest}}",
        ),
      );
    }
    const manifestFile = path.join(bundle, "release-manifest.json");
    const written = JSON.parse(await fs.readFile(manifestFile, "utf8"));
    for (const file of ["docker-compose.yml", "docker-compose.rootless.yml"])
      written.assets[file] = hash(await fs.readFile(path.join(bundle, file)));
    await fs.writeFile(manifestFile, JSON.stringify(written));
    const sums = path.join(bundle, "SHA256SUMS");
    const lines = await Promise.all(
      (await fs.readFile(sums, "utf8"))
        .trimEnd()
        .split("\n")
        .map(async (line) => {
          const file = line.split("  ")[1];
          return `${hash(await fs.readFile(path.join(bundle, file))).slice(7)}  ${file}`;
        }),
    );
    await fs.writeFile(sums, lines.join("\n") + "\n");
    return bundle;
  };
  try {
    await verifyBundle(await build("old", ["-armnn", "-rknn"]), tag);
    // one retired image without the other is a cut-down set, not an old release
    await assert.rejects(
      verifyBundle(await build("partial", ["-armnn"]), tag),
      /Incomplete image set/,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("cosign key rotation accepts signatures and attestations from cosign-previous.pub", async () => {
  const { ATTESTATION_TYPE, SOURCE } = require("./frameleaf-release.cjs");
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "frameleaf-cosign-rot-"),
  );
  const tag = "frameleaf-v1.4.0";
  const sourceCommit = "a".repeat(40);
  const pgDigest = `sha256:${"c".repeat(64)}`;
  const primaryKey = path.resolve(__dirname, "..", "cosign.pub");
  const previousKey = path.resolve(__dirname, "..", "cosign-previous.pub");
  try {
    await fs.mkdir(path.join(root, "docker"));
    await fs.mkdir(path.join(root, "server/src/fork-schema"), {
      recursive: true,
    });
    await fs.mkdir(path.join(root, "packaging/nas"), { recursive: true });
    for (const name of INSTALL_FILES)
      await fs.writeFile(
        path.join(root, "docker", name),
        name === "example.env"
          ? "FRAMELEAF_VERSION=latest\n"
          : name.startsWith("docker-compose")
            ? [
                "services:",
                "  frameleaf-server:",
                "    image: ghcr.io/frameleaf/frameleaf-server:${FRAMELEAF_VERSION:-latest}",
                "  frameleaf-machine-learning:",
                "    image: ghcr.io/frameleaf/frameleaf-machine-learning:${FRAMELEAF_VERSION:-latest}",
                "  database:",
                `    image: ghcr.io/frameleaf/frameleaf-postgres:19.0-pgvector0.8.7@${pgDigest}`,
                "",
              ].join("\n")
            : "services: {}\n",
      );
    const manifest = {
      schemaVersion: 3,
      repository: REPOSITORY,
      tag,
      sourceCommit,
      buildRun: `${SOURCE}/actions/runs/456`,
      dependencies: [
        {
          reference: "ghcr.io/frameleaf/frameleaf-postgres:19.0-pgvector0.8.7",
          digest: pgDigest,
        },
      ],
      images: VARIANTS.map((spec) => ({
        image: `ghcr.io/frameleaf/${spec.image}`,
        suffix: spec.suffix,
        platforms: spec.platforms,
        digest: `sha256:${"b".repeat(64)}`,
        sourceCommit,
      })),
    };
    const bundle = path.join(root, "bundle");
    await createBundle(bundle, root, tag, manifest);
    const signedManifest = JSON.parse(
      await fs.readFile(path.join(bundle, "release-manifest.json"), "utf8"),
    );
    const keysTried = new Set();
    const runPreviousOnly = (program, args) => {
      assert.equal(program, "cosign");
      const key = args[args.indexOf("--key") + 1];
      keysTried.add(key);
      if (key === primaryKey)
        throw new Error("no matching signatures for primary key");
      assert.equal(key, previousKey);
      if (args[0] === "verify") return "[]";
      const [name, digest] = args.at(-1).split("@");
      return JSON.stringify({
        payload: Buffer.from(
          JSON.stringify({
            predicateType: ATTESTATION_TYPE,
            predicate: signedManifest,
            subject: [{ name, digest: { sha256: digest.slice(7) } }],
          }),
        ).toString("base64"),
      });
    };
    const request = async (endpoint) => {
      assert.equal(endpoint, "actions/runs/456");
      return {
        head_sha: sourceCommit,
        head_branch: "main",
        head_repository: { full_name: REPOSITORY },
        event: "push",
        status: "completed",
        conclusion: "success",
        path: ".github/workflows/docker.yml",
      };
    };
    await verifyBundle(bundle, tag, {
      authenticate: true,
      run: runPreviousOnly,
      request,
    });
    assert.ok(keysTried.has(primaryKey));
    assert.ok(keysTried.has(previousKey));
    await assert.rejects(
      verifyBundle(bundle, tag, {
        authenticate: true,
        run: () => {
          throw new Error("unsigned");
        },
        request,
      }),
      /unsigned/,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("beta release bundles set FRAMELEAF_VERSION=beta and reject latest", async () => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "frameleaf-beta-bundle-"),
  );
  const tag = "frameleaf-v2.0.0-beta.1";
  const sourceCommit = "a".repeat(40);
  const pgDigest = `sha256:${"c".repeat(64)}`;
  try {
    await fs.mkdir(path.join(root, "docker"));
    for (const name of INSTALL_FILES)
      await fs.writeFile(
        path.join(root, "docker", name),
        name === "example.env"
          ? "FRAMELEAF_VERSION=latest\n"
          : name.startsWith("docker-compose")
            ? [
                "services:",
                "  frameleaf-server:",
                "    image: ghcr.io/frameleaf/frameleaf-server:${FRAMELEAF_VERSION:-latest}",
                "  frameleaf-machine-learning:",
                "    image: ghcr.io/frameleaf/frameleaf-machine-learning:${FRAMELEAF_VERSION:-latest}",
                "  database:",
                `    image: ghcr.io/frameleaf/frameleaf-postgres:19.0-pgvector0.8.7@${pgDigest}`,
                "",
              ].join("\n")
            : "services: {}\n",
      );
    const manifest = {
      schemaVersion: 3,
      repository: REPOSITORY,
      tag,
      sourceCommit,
      buildRun: "https://github.com/Frameleaf/frameleaf-app/actions/runs/456",
      dependencies: [
        {
          reference: "ghcr.io/frameleaf/frameleaf-postgres:19.0-pgvector0.8.7",
          digest: pgDigest,
        },
      ],
      images: VARIANTS.map((spec) => ({
        image: `ghcr.io/frameleaf/${spec.image}`,
        suffix: spec.suffix,
        platforms: spec.platforms,
        digest: `sha256:${"b".repeat(64)}`,
        sourceCommit,
      })),
    };
    const bundle = path.join(root, "bundle");
    await createBundle(bundle, root, tag, manifest, new Map(), {
      channel: "beta",
    });
    const env = await fs.readFile(path.join(bundle, "example.env"), "utf8");
    assert.equal(
      env,
      `# This release: FRAMELEAF_VERSION=${tag}\nFRAMELEAF_VERSION=beta\n`,
    );
    await verifyBundle(bundle, tag);
    await verifyBundle(bundle, tag, { channel: "beta" });
    await assert.rejects(
      verifyBundle(bundle, tag, { channel: "stable" }),
      /Environment version differs/,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
