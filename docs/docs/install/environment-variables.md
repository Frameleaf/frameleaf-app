---
sidebar_position: 90
title: Environment Variables
---

# Environment Variables Reference

:::caution[Recreate containers after editing `.env`]
Restarting containers alone does not inject modified environment variables. Apply `.env` edits by recreating affected containers with `docker compose up -d` (or `docker compose up -d --force-recreate` if Compose does not detect the change).
:::

## Docker Compose bundle variables

These variables are interpolated by `docker-compose.yml` on the host rather than read directly by container processes:

| Variable            | Purpose                                  | Default  | Used by                  |
| ------------------- | ---------------------------------------- | -------- | ------------------------ |
| `FRAMELEAF_VERSION` | Release image tag                        | `latest` | server, machine learning |
| `UPLOAD_LOCATION`   | Host directory storing media and uploads | —        | server                   |
| `DB_DATA_LOCATION`  | Host directory for PostgreSQL 19 data    | —        | database                 |

## General {#general}

| Variable                              | Purpose                                                                                                                                                                                                   | Default             | Containers               | Workers            |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ------------------------ | ------------------ |
| `TZ`                                  | IANA timezone identifier (see [tz database list](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones#List), e.g., `Etc/UTC`), used as EXIF fallback, for log timestamps, and for cron schedules. | Host/system default | server                   | microservices      |
| `FRAMELEAF_ENV`                       | Runtime environment (`production` or `development`).                                                                                                                                                      | `production`        | server, machine learning | api, microservices |
| `FRAMELEAF_LOG_LEVEL`                 | Log verbosity (`verbose`, `debug`, `log`, `warn`, `error`).                                                                                                                                               | `log`               | server, machine learning | api, microservices |
| `FRAMELEAF_LOG_FORMAT`                | Log serialization format (`console` or `json`).                                                                                                                                                           | `console`           | server                   | api, microservices |
| `FRAMELEAF_LOG_REQUESTS`              | Set `false` to suppress per-request summary lines at `log` level (still emitted at `debug`).                                                                                                              | `true`              | server                   | api                |
| `FRAMELEAF_MEDIA_LOCATION`            | In-container media root—**do not override with a host path**; set `UPLOAD_LOCATION` in `.env` instead.                                                                                                    | `/data`             | server                   | api, microservices |
| `FRAMELEAF_CONFIG_FILE`               | In-container path to a JSON or YAML configuration file.                                                                                                                                                   | —                   | server                   | api, microservices |
| `FRAMELEAF_HELMET_FILE`               | HTTP security header policy: `true` uses `server/helmet.json`, `false` disables headers, or pass a path to custom [Helmet](https://www.npmjs.com/package/helmet) JSON options (see note below).           | `true`              | server                   | api                |
| `NO_COLOR`                            | Set `true` to suppress ANSI color codes in console logs.                                                                                                                                                  | `false`             | server, machine learning | —                  |
| `CPU_CORES`                           | Overrides the CPU core count detected by the server.                                                                                                                                                      | Auto-detected       | server                   | —                  |
| `FRAMELEAF_PROCESS_INVALID_IMAGES`    | When `true`, attempts thumbnail generation even for images flagged invalid.                                                                                                                               | —                   | server                   | microservices      |
| `FRAMELEAF_TRUSTED_PROXIES`           | Comma-separated proxy IPs or CIDRs trusted for forwarded client addresses; replaces default private/link-local ranges (loopback always stays trusted).                                                    | Private/link-local  | server                   | api                |
| `FRAMELEAF_BASE_PATH`                 | Optional URL sub-path when mounted behind a reverse proxy (e.g., `/frameleaf`); root remains active for direct and remote access.                                                                         | —                   | server                   | api                |
| `FRAMELEAF_IGNORE_MOUNT_CHECK_ERRORS` | Controls mount-integrity check behavior; see [System Integrity](/administration/system-integrity).                                                                                                        | —                   | server                   | api, microservices |
| `FRAMELEAF_IMPORT_ROOTS`              | Comma-separated container paths administrators may import from in addition to the built-in `imports` folder.                                                                                              | —                   | server                   | api, microservices |
| `FRAMELEAF_IMPORTS_HOST_PATH`         | Host path displayed to admins for the built-in `imports` directory (populated automatically by Frameleaf Manager).                                                                                        | —                   | server                   | api                |
| `FRAMELEAF_ALLOW_SETUP`               | Set `false` to disable `/auth/admin-sign-up` and `/admin/database-backups/start-restore`.                                                                                                                 | `true`              | server                   | api                |

**Security headers (`FRAMELEAF_HELMET_FILE`):** The built-in policy works over both HTTP and HTTPS, prevents clickjacking embeds, and restricts script/frame/plugin origins while allowing arbitrary map-style hosts. `upgrade-insecure-requests` and `Strict-Transport-Security` are intentionally omitted so plain-HTTP LAN deployments do not break; configure HSTS on your HTTPS reverse proxy. To embed Frameleaf inside another dashboard page, point `FRAMELEAF_HELMET_FILE` to a custom JSON file listing that origin under `frame-ancestors` with `"xFrameOptions": false`.

**Proxy rate limiting (`FRAMELEAF_TRUSTED_PROXIES`):** Per-IP rate limits (including login throttling) honor forwarded client IPs only from loopback, private, or link-local proxies by default. If your proxy connects from another range (such as Tailscale `100.64.0.0/10`), list it in `FRAMELEAF_TRUSTED_PROXIES` so visitors do not share one bucket. Authenticated Frameleaf edge traffic supplies visitor addresses automatically.

## Library Care

| Variable                   | Purpose                                                                                                                                                                                                      | Default | Containers | Workers            |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- | ---------- | ------------------ |
| `FRAMELEAF_RECOVERY_ROOTS` | Read-only container paths Library Care may scan for exact matching copies (`Label=/path;Label=/path`); matches are copied into library storage before relinking. See [Library Care](/features/library-care). | —       | server     | api, microservices |

## App store links

Override the iOS and Android store URLs linked from the web UI (must use `https://` or the server refuses to start):

| Variable                      | Purpose                                           | Default     | Containers | Workers |
| ----------------------------- | ------------------------------------------------- | ----------- | ---------- | ------- |
| `FRAMELEAF_IOS_APP_URL`       | HTTPS App Store or TestFlight link for iOS/iPadOS | App Store   | server     | api     |
| `FRAMELEAF_ANDROID_STORE_URL` | HTTPS store listing URL for Android               | Google Play | server     | api     |

## Frameleaf Cloud

| Variable                             | Purpose                                                                                                                                                                                                                                                                                  | Default                       | Containers | Workers                  |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ---------- | ------------------------ |
| `FRAMELEAF_CLOUD_URL`                | Frameleaf Cloud API base URL (override only for test fixtures; leave unset in production).                                                                                                                                                                                               | `https://api.frameleaf.cloud` | server     | api, microservices, edge |
| `FRAMELEAF_PUSH_URL`                 | Overrides the Cloud push gateway URL for native mobile notifications (test fixtures only).                                                                                                                                                                                               | —                             | server     | api, microservices, edge |
| `FRAMELEAF_CLOUD_PUSH_REQUIRES_PLAN` | When `true`, sends push notifications through Frameleaf Cloud only if the server has an active Cloud plan (does not affect self-hosted UnifiedPush).                                                                                                                                     | `false`                       | server     | api, microservices       |
| `FRAMELEAF_CLOUD_BACKUP_JXL`         | When `true`, re-encodes JPEG originals into lossless JPEG XL for Cloud Backup (~20% smaller), verifying exact round-trip reconstruction before upload (unverifiable JPEGs store unmodified). Older versions without support refuse JXL restores cleanly; toggling re-uploads JPEGs once. | `false`                       | server     | microservices            |
| `FRAMELEAF_IDENTITY_DIR`             | Persistent directory holding this server's identity key (losing this key creates a new server identity and invalidates existing links and licences).                                                                                                                                     | `<media>/frameleaf/identity`  | server     | api, microservices, edge |
| `FRAMELEAF_LINK_TOKEN`               | Single-use `fll_...` token (created under **Servers → Add server**, valid for 1 hour) to link a server headlessly at startup; clear once linked. Malformed tokens, ports, or networks halt startup.                                                                                      | —                             | server     | microservices            |
| `FRAMELEAF_EDGE_PORT`                | Listening port for the direct remote-access edge listener.                                                                                                                                                                                                                               | `2443`                        | server     | edge                     |
| `FRAMELEAF_EDGE_BIND`                | Bind address for the direct remote-access edge listener.                                                                                                                                                                                                                                 | `0.0.0.0`                     | server     | edge                     |
| `FRAMELEAF_ACME_DIRECTORY_URL`       | Custom ACME directory URL for Let's Encrypt staging or test CAs.                                                                                                                                                                                                                         | Let's Encrypt                 | server     | edge                     |
| `FRAMELEAF_TRUSTED_LAN_CIDRS`        | Additional comma-separated CIDRs treated as local home networks alongside RFC 1918 IPv4 and IPv6 ULAs.                                                                                                                                                                                   | —                             | server     | edge                     |
| `FRAMELEAF_EDGE_SECRET`              | Per-boot shared secret identifying edge-routed requests; auto-generated when co-located, and must be set identically in both containers only when running `edge` separately.                                                                                                             | Auto-generated                | server     | api, edge                |
| `FRAMELEAF_LOCAL_URL`                | Local LAN URL offered to remote-access visitors on the same network; when IPv4, the edge worker also publishes its LAN name.                                                                                                                                                             | —                             | server     | api, edge                |

## Custom help links

Help, settings, and login views display these links only when defined (every value must be an `https://` URL without embedded credentials or startup halts):

| Variable                    | Purpose                                 | Default | Containers | Workers |
| --------------------------- | --------------------------------------- | ------- | ---------- | ------- |
| `FRAMELEAF_DOCS_URL`        | Documentation URL for this installation | —       | server     | api     |
| `FRAMELEAF_SUPPORT_URL`     | Support portal URL                      | —       | server     | api     |
| `FRAMELEAF_BUG_FEATURE_URL` | Issue tracker / feature-request URL     | —       | server     | api     |
| `FRAMELEAF_SOURCE_URL`      | Source repository URL                   | —       | server     | api     |

## Workers

Control which internal server workers launch in a container (see [Jobs and Workers](/administration/jobs-workers)):

| Variable                    | Purpose                                                                                    | Default | Containers |
| --------------------------- | ------------------------------------------------------------------------------------------ | ------- | ---------- |
| `FRAMELEAF_WORKERS_INCLUDE` | Whitelist of workers to start                                                              | All     | server     |
| `FRAMELEAF_WORKERS_EXCLUDE` | Workers to omit (applied against defaults or against `FRAMELEAF_WORKERS_INCLUDE` when set) | None    | server     |

## Graceful shutdown

| Variable                              | Purpose                                                                                                           | Default | Containers |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------- | ---------- |
| `FRAMELEAF_SHUTDOWN_GRACE_SECONDS`    | Seconds granted to finish active requests and running jobs before returning unfinished jobs to the waiting queue. | `5`     | server     |
| `FRAMELEAF_SHUTDOWN_DEADLINE_SECONDS` | Hard exit deadline in seconds; must exceed `FRAMELEAF_SHUTDOWN_GRACE_SECONDS`.                                    | `9`     | server     |

Both values must be positive with the grace window strictly shorter than the deadline, and Docker's `stop_grace_period` must exceed the deadline (official Compose files and NAS packages use `10s`). See [Stopping the server](/administration/jobs-workers#stopping-the-server).

## Locked encryption scratch space

| Variable               | Purpose                                                                                                                               | Default                     | Containers |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ---------- |
| `FRAMELEAF_LOCKED_TMP` | RAM-backed (`tmpfs`) staging path used transiently to decrypt Locked media for thumbnailing, playback, or ML analysis; never on disk. | `/dev/shm/frameleaf-locked` | server     |

This RAM directory must fit the largest single Locked file. Because Docker defaults `/dev/shm` to 64 MB, Frameleaf's Compose files and NAS packages configure `shm_size: 2gb`. On memory-constrained systems you may lower `shm_size`; oversized Locked files then fail cleanly referencing `FRAMELEAF_LOCKED_TMP` without ever writing plaintext to disk.

## Listening host and port

| Variable         | Purpose            | Default                                    | Containers               |
| ---------------- | ------------------ | ------------------------------------------ | ------------------------ |
| `FRAMELEAF_HOST` | Bind interface     | `0.0.0.0`                                  | server, machine learning |
| `FRAMELEAF_PORT` | Listening TCP port | `2283` (server), `3003` (machine learning) | server, machine learning |

## Database {#database}

Every Frameleaf worker connects to one canonical **PostgreSQL 19** database with `pgvector 0.8.7` and HNSW indexes (mounted at `/var/lib/postgresql`—never reuse older major-version PostgreSQL data directories). Background queues, rate limits, upload leases, and Socket.IO broadcasts all coordinate through PostgreSQL.

| Variable             | Purpose                                                                                                                   | Default     | Containers       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------- | ---------------- |
| `DB_URL`             | Complete PostgreSQL connection URI (overrides `DB_HOSTNAME`, `DB_PORT`, `DB_USERNAME`, `DB_PASSWORD`, `DB_DATABASE_NAME`) | —           | server           |
| `DB_HOSTNAME`        | PostgreSQL hostname                                                                                                       | `database`  | server           |
| `DB_PORT`            | PostgreSQL port                                                                                                           | `5432`      | server           |
| `DB_USERNAME`        | Database role (mapped to `POSTGRES_USER` in the database container)                                                       | `postgres`  | server, database |
| `DB_PASSWORD`        | Database password (mapped to `POSTGRES_PASSWORD` in the database container)                                               | `postgres`  | server, database |
| `DB_DATABASE_NAME`   | Database name (mapped to `POSTGRES_DB` in the database container)                                                         | `frameleaf` | server, database |
| `DB_SSL_MODE`        | PostgreSQL TLS mode                                                                                                       | —           | server           |
| `DB_SKIP_MIGRATIONS` | Skip automatic startup migrations (`true` or `false`)                                                                     | `false`     | server           |

:::info[Connection URI and SSL options]
Pass all `DB_*` variables to every `api` and `microservices` worker. Format `DB_URL` as `postgresql://dbusername:dbpassword@postgreshost:postgresport/databasename`. Append `?sslmode=require` to enforce TLS, or `?sslmode=require&uselibpqcompat=true` to require TLS without certificate verification so both Node (`pg-connection-string`) and PostgreSQL 19 `pg_dump` connect consistently ([connection URI reference](https://github.com/brianc/node-postgres/tree/master/packages/pg-connection-string#tcp-connections)).
:::

## Machine learning

| Variable                                                    | Purpose                                                                                                                                              | Default                     |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `MACHINE_LEARNING_MODEL_TTL`                                | Idle seconds before unloading cached models (`<= 0` disables unloading)                                                                              | `300`                       |
| `MACHINE_LEARNING_MODEL_TTL_POLL_S`                         | Seconds between TTL eviction checks (`<= 0` disables polling)                                                                                        | `10`                        |
| `MACHINE_LEARNING_CACHE_FOLDER`                             | Container directory storing downloaded weights                                                                                                       | `/cache`                    |
| `MACHINE_LEARNING_MODEL_DOWNLOADS`                          | Permit runtime model downloads (forced `false` by the isolated inference overlay)                                                                    | `True`                      |
| `MACHINE_LEARNING_MODEL_SOURCE_URL`                         | Hub-compatible base URL serving `frameleaf/<model>` repositories for search, faces, and OCR                                                          | `https://huggingface.co`    |
| `MACHINE_LEARNING_MODEL_SOURCE_TOKEN`                       | Auth token for a private model mirror (origin-bound, never sent across redirects, never logged)                                                      | —                           |
| `MACHINE_LEARNING_HUGGING_FACE_TOKEN`                       | Optional Hugging Face token to reduce download rate limits (sent exclusively to `https://huggingface.co`, never logged)                              | —                           |
| `MACHINE_LEARNING_TRANSCRIPTION_MODEL`                      | Whisper model for Studio captions and Automatic speech (`whisper-large-v3-turbo` or `whisper-small`; turbo by default on CUDA, else `whisper-small`) | Auto                        |
| `MACHINE_LEARNING_REQUEST_THREADS`                          | Request thread pool size (`<= 0` disables; best starting knob for concurrency tuning)                                                                | CPU core count              |
| `MACHINE_LEARNING_MODEL_INTER_OP_THREADS`                   | Parallel operator threads per model                                                                                                                  | `1`                         |
| `MACHINE_LEARNING_MODEL_INTRA_OP_THREADS`                   | Threads inside each operator                                                                                                                         | `2`                         |
| `MACHINE_LEARNING_WORKERS`                                  | Worker process count (each process duplicates loaded models in memory; increase mainly for multi-GPU hosts)                                          | `1`                         |
| `MACHINE_LEARNING_HTTP_KEEPALIVE_TIMEOUT_S`                 | HTTP keep-alive timeout in seconds (useful for horizontal autoscaling)                                                                               | `2`                         |
| `MACHINE_LEARNING_WORKER_TIMEOUT`                           | Unresponsive worker kill timeout in seconds                                                                                                          | `300` (`900` on ROCm)       |
| `MACHINE_LEARNING_PRELOAD__CLIP__TEXTUAL`                   | Comma-separated textual CLIP models to preload                                                                                                       | —                           |
| `MACHINE_LEARNING_PRELOAD__CLIP__VISUAL`                    | Comma-separated visual CLIP models to preload                                                                                                        | —                           |
| `MACHINE_LEARNING_PRELOAD__FACIAL_RECOGNITION__RECOGNITION` | Comma-separated facial recognition models to preload                                                                                                 | —                           |
| `MACHINE_LEARNING_PRELOAD__FACIAL_RECOGNITION__DETECTION`   | Comma-separated face detection models to preload                                                                                                     | —                           |
| `MACHINE_LEARNING_PRELOAD__OCR__RECOGNITION`                | Comma-separated OCR recognition models to preload                                                                                                    | —                           |
| `MACHINE_LEARNING_PRELOAD__OCR__DETECTION`                  | Comma-separated OCR detection models to preload                                                                                                      | —                           |
| `MACHINE_LEARNING_DEVICE_IDS`                               | Comma-separated GPU indices distributed round-robin across `MACHINE_LEARNING_WORKERS`                                                                | `0`                         |
| `MACHINE_LEARNING_MAX_BATCH_SIZE__FACIAL_RECOGNITION`       | Maximum faces batched per recognition call                                                                                                           | Unbounded (`1` on OpenVINO) |
| `MACHINE_LEARNING_MAX_BATCH_SIZE__OCR`                      | Maximum text boxes batched per OCR call                                                                                                              | `6`                         |
| `MACHINE_LEARNING_MODEL_ARENA`                              | Pre-allocate CPU arena memory to curb fragmentation                                                                                                  | `true`                      |
| `MACHINE_LEARNING_OPENVINO_PRECISION`                       | OpenVINO numeric precision (`FP16` or `FP32`)                                                                                                        | `FP32`                      |
| `MACHINE_LEARNING_OPENVINO_DEVICE`                          | OpenVINO target (`AUTO` prefers NPU → GPU → CPU; or force `NPU`, `GPU`, `CPU`; unsupported NPU models fall back automatically)                       | `AUTO`                      |

**Model acquisition & offline mirrors:** Model downloads check `MACHINE_LEARNING_MODEL_SOURCE_URL`, then `HF_ENDPOINT`, then `https://huggingface.co` (logged at startup), following standard Hub paths (`/{org}/{repo}/resolve/{revision}/{path}` and `/api/models/{org}/{repo}/revision/{revision}`). Public downloads never inherit ambient `HF_TOKEN` credentials. To authenticate with Hugging Face, configure a sealed token under **Settings → Computers → Advanced → Faster model downloads** or set `MACHINE_LEARNING_HUGGING_FACE_TOKEN` (which takes priority); private mirrors require `MACHINE_LEARNING_MODEL_SOURCE_TOKEN` bound to the exact HTTPS origin (keep it confined to the staging process when using [isolated model staging](/administration/model-staging)). OCR downloads pinned, checksum-verified `frameleaf/PP-OCRv5_mobile`, `frameleaf/PP-OCRv5_server`, and language packs (`EL`, `EN`, `ESLAV`, `KOREAN`, `LATIN`, `TH`) and fails cleanly if missing rather than falling back to another host. Image descriptions (on by default), NSFW detection (off by default), and pinned Florence weights honor `MACHINE_LEARNING_MODEL_SOURCE_URL` / `HF_ENDPOINT` or run strictly offline when the cache is pre-populated with `HF_HUB_OFFLINE=1`. No usage telemetry is ever transmitted.

:::info[Preloading models]
While only the textual search model is needed for instant text queries, loading visual, face-detection, or recognition models on demand during a backup can momentarily delay search queries. Preload those models if your server has sufficient RAM; additional ML settings live in the admin UI.
:::

## Studio render worker {#studio-render-worker}

By default the local `frameleaf-machine-learning` container also hosts Frameleaf Studio's render worker. On startup the server writes enrollment credentials to the shared `studio-worker` volume (mounted read-write on `frameleaf-server` and read-only on `frameleaf-machine-learning`), accepted only across the container network. The worker uses the container GPU when available or falls back to the CPU, where effects, looks, transitions and HDR films come out the same but take longer. A graphics card is not required. An HDR film takes the longest: without a graphics card even a short one can take hours, and the export window says so. HDR is written as MP4 (HEVC) at the project's own size. If a worker cannot draw effects at all, it refuses such a project with a reason instead of leaving them out. Clips its browser cannot decode, such as HEVC from a phone, are converted to H.264 on the worker's own disk for the length of the export. A recording cut between two key frames stays black until its first key frame, because the pictures before it cannot be decoded.

Update the two containers together. When the machine-learning container has a different version from the server, **Settings → Computers & background work** says so beside the worker. If the container is from before Frameleaf 1.4.14 and has no graphics card, Studio does not export a film with effects or transitions, as that container cannot draw them.

At admission time, the worker encodes verification samples to advertise only formats verified end-to-end: MP4/MOV/MKV with H.264 or HEVC, MP4/MKV/WebM with AV1, MKV/WebM with VP8 or VP9, ProRes 422 in MOV, plus audio-only AAC, MP3, or WAV (audio-only renders stay attached to the project). Captions support burn-in, companion `.srt`, or embedded subtitle tracks. Standard outputs are 8-bit SDR—10-bit HEVC Main10, 10-bit AV1, ProRes 422 HQ, and HDR require a worker verified for 10-bit output, and unavailable options show their reason directly in the export dialog.

Because `studio-worker` requires both containers on the same Docker host (configured automatically in Docker Compose, TrueNAS, Unraid, and Manager/Synology), a [remote machine-learning](/guides/remote-machine-learning) container logs `Cannot enrol: no studio-worker volume is mounted` once and stops only the Studio worker while keeping AI inference online. Paired home computers running Frameleaf Desktop can also render Studio exports ([Studio exports on a computer at home](/administration/workers-and-endpoints#studio-exports-on-a-computer-at-home)). If `studio-worker` is mounted but empty for 5 minutes, the worker logs that it is waiting for enrollment.

- `FRAMELEAF_STUDIO_WORKER` (machine learning, default `true`) — set `false` to disable the worker (web Studio reports no render worker available).
- `FRAMELEAF_STUDIO_WORKER` (server, default `true`) — set `false` to prevent server enrollment altogether.
- `FRAMELEAF_STUDIO_WORKER_SERVER_URL` (machine learning, default `http://frameleaf-server:2283`) — server URL reachable from the ML container.
- `FRAMELEAF_STUDIO_WORKER_MEMORY_BYTES` (machine learning, default half container RAM capped at `8 GiB`) — determines the maximum offered export resolution (`2 GiB` → 720p, `4 GiB` → 1080p, `6 GiB` → 1440p, `8 GiB` → 2160p).
- `FRAMELEAF_STUDIO_WORKER_MAX_INPUT_BYTES` (machine learning, default `8 GiB`) — maximum cumulative media bytes read by a single export.
- `FRAMELEAF_STUDIO_WORKER_TRUST_DIR` (both, default `/run/frameleaf/studio-worker`) — mount point for the enrollment volume.

When `frameleaf-server` runs as root, enrollment files are shared with group `10001`. If you customize `user:` on `frameleaf-machine-learning` while the server runs as root, add `group_add: ["10001"]`.

## Telemetry and OpenTelemetry

Metrics export and OpenTelemetry instrumentation are permanently removed in Frameleaf; setting `OTEL_*` variables has no effect.

## Loading database secrets from files

Database credentials can be supplied from files via [systemd credentials](https://systemd.io/CREDENTIALS/) or [Docker secrets](https://docs.docker.com/engine/swarm/secrets/). Either point `CREDENTIALS_DIRECTORY` (for example `/run/secrets`) at a directory of files named after the variables below, or set the corresponding `*_FILE` variable to each secret file's path (matching [official Postgres Docker secrets behavior](https://github.com/docker-library/docs/tree/master/postgres#docker-secrets)):

| Standard variable  | File-path secret variant |
| ------------------ | ------------------------ |
| `DB_HOSTNAME`      | `DB_HOSTNAME_FILE`       |
| `DB_DATABASE_NAME` | `DB_DATABASE_NAME_FILE`  |
| `DB_USERNAME`      | `DB_USERNAME_FILE`       |
| `DB_PASSWORD`      | `DB_PASSWORD_FILE`       |
| `DB_URL`           | `DB_URL_FILE`            |
