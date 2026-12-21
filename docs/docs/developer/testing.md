# Testing Guide

## Server Test Suites {#server}

### Unit Tests {#unit-tests}

Install server dependencies once (`mise //server:install`), then execute unit tests with:

```bash
mise //server:test
```

### End-to-End Tests {#end-to-end-tests}

Before your first e2e run, initialize dependencies and generate the OpenAPI client:

```bash
mise //e2e:ci-setup
mise //:open-api
```

Start the isolated test production stack:

```bash
mise e2e
```

Once healthy, run the API end-to-end suite:

```bash
mise //e2e:test
```

The e2e suite validates authentication and authorization, DTO and route parameter validation, HTTP response codes, thumbnail generation, metadata extraction, and library scanning.

### Medium Integration Tests {#medium-tests}

Medium tests under `server/test/medium` run against an ephemeral PostgreSQL 19 container managed by [Testcontainers](https://testcontainers.com). Invoke them via `pnpm --dir server test:medium`. Global setup builds `frameleaf-postgres:medium` from `docker/postgres`, applies migrations once, and tears down the container automatically when finished.

### Media Format Matrix {#format-matrix}

`server/test/fixtures/formats/manifest.json` declares expected decode outcomes—decoder rung, dimensions, and integrity results—for every supported format. `verify-formats.mjs` exercises each fixture through the server's real decode paths, while `verify-decoders.mjs` confirms every required decoder binary/library is present inside the container image:

```bash
bash scripts/checkout-test-assets.sh
sh server/test/fixtures/formats/fetch-fate.sh /tmp/fate # FFmpeg samples verified by pinned SHA-256
docker build --target native-raw-validation -f server/Dockerfile -t frameleaf-native-raw:formats .
run() { docker run --rm --network none --entrypoint node \
  -v "$PWD/server/base-image:/harness:ro" -v "$PWD/server/test/fixtures/formats:/fixtures/generated:ro" \
  -v "$PWD/e2e/test-assets:/fixtures/test-assets:ro" -v "$PWD/server/resources:/fixtures/resources:ro" -v /tmp/fate:/fixtures/fate:ro \
  frameleaf-native-raw:formats "$@"; }
run /harness/verify-decoders.mjs
run /harness/verify-formats.mjs /fixtures/generated/manifest.json \
  generated=/fixtures/generated test-assets=/fixtures/test-assets resources=/fixtures/resources fate=/fixtures/fate
```

Any omitted fixture root is skipped and reported in the summary; pass `--actual` to dump observed behavior. Fixtures awaiting a fix carry `expectedFailure` and `failsOn` fields—update or remove them when landing the fix, as unexpected passes or mismatched failure keys fail the suite. In CI, trigger the manual **Frameleaf quality** workflow with `raw_engine=formats`. Fixture provenance is recorded in `SOURCES.md` beside the manifest.

### Known-Bad File Corpus {#known-bad-file-corpus}

`server/test/fixtures/known-bad-corpus.json` tracks edge-case and malformed media (HEIC variants, HDR photos/videos, `hvc1`/`hev1` HEVC, truncated MP4s, unusual EXIF, 72 MP panoramas, RAW edge cases) alongside pinned per-stage outcomes. `server/test/medium/specs/corpus/known-bad-corpus.spec.ts` executes metadata extraction, thumbnail generation, and video playback encoding with realistic queue retries, asserting exact statuses (`ok`, `skipped`, `library-care`, `set-aside` with cause, or `failed`) plus pinned timestamps, time zones, resolutions, and codecs.

The **Known-bad file corpus** GitHub workflow runs automatically on PRs touching the media pipeline, server image, or corpus manifest (and can be triggered manually on any branch), uploading `known-bad-corpus-diff.md` and `known-bad-corpus-actual.json` in its `known-bad-corpus-report` artifact. Run locally with `mise run //server:corpus`; to match CI decoder builds exactly, build `docker build --target medium-test -f server/Dockerfile .` and run with `FRAMELEAF_MEDIUM_SUITE=corpus` and the workflow's fixture mounts.

When adding fixtures, use only permissively licensed/CC0/public-domain media or synthetic patterns generated via `server/test/fixtures/known-bad/generate.sh`. Record `file`, `root` (`test-assets` or `fixtures`), `type`, `note`, `source`, `licence`, `reproduces`, and per-step `outcome`, run the suite, inspect `known-bad-corpus-actual.json`, and pin verified values under `expect`.

## Container Registries and Mirrors {#container-images-and-mirrors}

Building `docker/postgres` pulls the base Postgres image from Docker Hub and fetches `pgvector` source from `codeload.github.com` (verified against a pinned SHA-256). To avoid anonymous Docker Hub `toomanyrequests` limits locally, configure the same mirrors CI uses:

| Target                                      | Configuration                                                                                                                                                |
| :------------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Postgres base image (medium & e2e builds)   | `export FRAMELEAF_CI_POSTGRES_IMAGE=docker.io/library/postgres@sha256:4c736732289da844c2ab892451adc1a6e376e7d0ac54ca9571a2e1cfd14176a1`                      |
| Postgres base image (manual `docker build`) | `docker build --build-arg POSTGRES_IMAGE=docker.io/library/postgres@sha256:4c736732289da844c2ab892451adc1a6e376e7d0ac54ca9571a2e1cfd14176a1 docker/postgres` |
| Testcontainers Ryuk reaper                  | `export RYUK_CONTAINER_IMAGE=mirror.gcr.io/testcontainers/ryuk@sha256:7c1a8a9a47c780ed0f983770a662f80deb115d95cce3e2daa3d12115b8cd28f0`                      |
| General Docker Hub pulls                    | Add `"registry-mirrors": ["https://mirror.gcr.io"]` in Docker daemon settings (Docker Desktop → Settings → Docker Engine)                                    |

Check `docker/postgres/Dockerfile` and `.github/workflows/test.yml` for the latest pinned digests.

For Compose stacks (`docker/docker-compose.dev.yml` or `e2e/docker-compose.yml`), you can skip compiling `pgvector` whenever your branch does not edit `docker/postgres` by pulling the prebuilt image named in `docker/postgres/image-lock.json` and re-tagging it locally as `frameleaf-postgres:local` or `frameleaf-postgres:e2e`. Medium tests always build `frameleaf-postgres:medium` from `docker/postgres` (leveraging Docker layer cache after the first build).

## Node.js Heap Limits for Server Checks {#memory-for-server-checks}

Running `pnpm --dir server check`, `pnpm --dir server build`, or `pnpm --dir server lint` exceeds Node.js's default heap ceiling. The package scripts default to a 12 GB `--max-old-space-size` limit (suitable for a 15 GB host running one check at a time). Override this as needed via `NODE_OPTIONS` (for example `NODE_OPTIONS=--max-old-space-size=10240 pnpm --dir server check`), which takes precedence over the script default.
