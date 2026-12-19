---
sidebar_position: 90
---

# Environment Variables

:::caution

To change environment variables, you must recreate the Frameleaf containers.
Just restarting the containers does not replace the environment within the container!

In order to recreate the container using docker compose, run `docker compose up -d`.
In most cases docker will recognize that the `.env` file has changed and recreate the affected containers.
If this does not work, try running `docker compose up -d --force-recreate`.

:::

## Docker Compose

| Variable                          | Description                     |  Default  | Containers               |
| :-------------------------------- | :------------------------------ | :-------: | :----------------------- |
| `FRAMELEAF_VERSION`<sup>\*1</sup> | Image tags                      | `release` | server, machine learning |
| `UPLOAD_LOCATION`                 | Host path for uploads           |           | server                   |
| `DB_DATA_LOCATION`                | Host path for Postgres database |           | database                 |

:::tip
These environment variables are used by the `docker-compose.yml` file and do **NOT** affect the containers directly.
:::

\*1: The Compose files use `${FRAMELEAF_VERSION:-${IMMICH_VERSION:-latest}}`, so an existing `IMMICH_VERSION` in your `.env` still selects the image tag when `FRAMELEAF_VERSION` is not set.

## General

| Variable                              | Description                                                                                                                                                                                                      |           Default            | Containers               | Workers            |
| :------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------: | :----------------------- | :----------------- |
| `TZ`                                  | Timezone                                                                                                                                                                                                         |        <sup>\*1</sup>        | server                   | microservices      |
| `FRAMELEAF_ENV`                       | Environment (production, development)                                                                                                                                                                            |         `production`         | server, machine learning | api, microservices |
| `FRAMELEAF_LOG_LEVEL`                 | Log level (verbose, debug, log, warn, error)                                                                                                                                                                     |            `log`             | server, machine learning | api, microservices |
| `FRAMELEAF_LOG_FORMAT`                | Log output format (`console`, `json`)                                                                                                                                                                            |          `console`           | server                   | api, microservices |
| `FRAMELEAF_LOG_REQUESTS`              | Set to `false` to hide the one-line log of each API request (it then shows at `debug` level)                                                                                                                     |            `true`            | server                   | api                |
| `FRAMELEAF_MEDIA_LOCATION`            | Media location inside the container ⚠️**You probably shouldn't set this**<sup>\*2</sup>⚠️                                                                                                                        |           `/data`            | server                   | api, microservices |
| `FRAMELEAF_CONFIG_FILE`               | Path to config file                                                                                                                                                                                              |                              | server                   | api, microservices |
| `FRAMELEAF_HELMET_FILE`               | Security headers sent with every page. `true` uses `server/helmet.json`, `false` turns them off, or give the path to your own JSON file of [helmet](https://www.npmjs.com/package/helmet) options<sup>\*3</sup>. |            `true`            | server                   | api                |
| `NO_COLOR`                            | Set to `true` to disable color-coded log output                                                                                                                                                                  |           `false`            | server, machine learning |                    |
| `CPU_CORES`                           | Number of cores available to the Frameleaf server                                                                                                                                                                | auto-detected CPU core count | server                   |                    |
| `IMMICH_API_METRICS_PORT`             | Unused: metrics are permanently disabled                                                                                                                                                                         |            `8081`            | server                   | api                |
| `IMMICH_MICROSERVICES_METRICS_PORT`   | Unused: metrics are permanently disabled                                                                                                                                                                         |            `8082`            | server                   | microservices      |
| `FRAMELEAF_PROCESS_INVALID_IMAGES`    | When `true`, generate thumbnails for invalid images                                                                                                                                                              |                              | server                   | microservices      |
| `FRAMELEAF_TRUSTED_PROXIES`           | Trusted proxy IP addresses or CIDRs, separated by commas. Replaces the default of private and link-local ranges (loopback is always trusted).                                                                    |                              | server                   | api                |
| `FRAMELEAF_BASE_PATH`                 | Sub-path to serve under behind a reverse proxy, such as `/frameleaf`. The root keeps working for the direct address and remote access.                                                                           |                              | server                   | api                |
| `FRAMELEAF_IGNORE_MOUNT_CHECK_ERRORS` | See [System Integrity](/administration/system-integrity)                                                                                                                                                         |                              | server                   | api, microservices |
| `FRAMELEAF_IMPORT_ROOTS`              | Comma-separated absolute paths administrators may import from, besides the built-in `imports` folder in the media location                                                                                       |                              | server                   | api, microservices |
| `FRAMELEAF_IMPORTS_HOST_PATH`         | Where the built-in `imports` folder is on the host, shown to administrators. Frameleaf Manager sets it                                                                                                           |                              | server                   | api                |
| `FRAMELEAF_ALLOW_SETUP`               | When `false` disables the `/auth/admin-sign-up` and `/admin/database-backups/start-restore` endpoints                                                                                                            |            `true`            | server                   | api                |

\*1: `TZ` should be set to a `TZ identifier` from [this list][tz-list]. For example, `TZ="Etc/UTC"`.
`TZ` is used by `exiftool` as a fallback in case the timezone cannot be determined from the image metadata. It is also used for logfile timestamps and cron job execution.

\*2: This path is where the Frameleaf code looks for the files, which is internal to the docker container. Setting it to a path on your host will certainly break things, you should use the `UPLOAD_LOCATION` variable instead.

\*3: The built-in headers work on HTTP and HTTPS. They stop other sites from showing Frameleaf inside their own pages, and limit where scripts, frames and plug-ins may load from. Maps may still load from any address, so a custom map style keeps working. `upgrade-insecure-requests` and `Strict-Transport-Security` are left out, because they break a server reached over plain HTTP; if yours is only ever reached over HTTPS, set `Strict-Transport-Security` in your reverse proxy. If you show Frameleaf inside another site's page, such as a dashboard, use your own file that lists that site under `frame-ancestors` and sets `"xFrameOptions": false`.

Per-address rate limits, including sign-in limits, use the visitor address that a reverse proxy forwards when the proxy connects from loopback or a private or link-local address. Forwarded addresses from any other address are ignored. If your reverse proxy connects from another address, such as a Tailscale `100.64.0.0/10` address, set `FRAMELEAF_TRUSTED_PROXIES` to its address so visitors do not share one counter. The authenticated Frameleaf edge supplies the visitor address automatically.

## Library Care

| Variable                   | Description                                                                                                              | Default | Containers | Workers            |
| :------------------------- | :----------------------------------------------------------------------------------------------------------------------- | :-----: | :--------- | :----------------- |
| `FRAMELEAF_RECOVERY_ROOTS` | Recovery locations Library Care may search for exact copies, as `Label=/path;Label=/path`. Only ever read.<sup>\*1</sup> |         | server     | api, microservices |

\*1: Each entry is an absolute path inside the container, optionally labelled. A copy found there is copied into library storage before an item is relinked to it; see [Library Care](/features/library-care).

## App releases

Frameleaf's phone apps come from the App Store and Google Play. These override the listings the web app links to.

| Variable                      | Description                                        |   Default   | Containers | Workers |
| :---------------------------- | :------------------------------------------------- | :---------: | :--------- | :------ |
| `FRAMELEAF_IOS_APP_URL`       | https App Store or TestFlight page of the iOS app. |  App Store  | server     | api     |
| `FRAMELEAF_ANDROID_STORE_URL` | https store listing of the Android app.            | Google Play | server     | api     |

A value that is set but is not an https address stops the server at startup.

## Frameleaf Cloud

| Variable                             | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |            Default            | Containers | Workers                  |
| :----------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------: | :--------- | :----------------------- |
| `FRAMELEAF_CLOUD_URL`                | Frameleaf Cloud address. Only override it to point at a test fixture.<sup>\*1</sup>                                                                                                                                                                                                                                                                                                                                                                                                              | `https://api.frameleaf.cloud` | server     | api, microservices, edge |
| `FRAMELEAF_PUSH_URL`                 | Overrides the push gateway address Frameleaf Cloud publishes for notifications to the Frameleaf apps. Leave unset; only a test fixture needs it.                                                                                                                                                                                                                                                                                                                                                 |                               | server     | api, microservices, edge |
| `FRAMELEAF_CLOUD_PUSH_REQUIRES_PLAN` | Set to `true` to send push through Frameleaf Cloud only for a server with a Cloud plan. Self-hosted push (UnifiedPush) is not affected.                                                                                                                                                                                                                                                                                                                                                          |            `false`            | server     | api, microservices       |
| `FRAMELEAF_CLOUD_BACKUP_JXL`         | Set to `true` to store JPEG originals in Cloud Backup as lossless JPEG XL, usually about a fifth smaller. Each file is checked to turn back into the exact original before it is stored; one that does not is stored as it is. A Frameleaf version without this setting cannot restore JPEGs stored this way; it refuses them rather than writing a wrong file. Turning it on or off sends each JPEG original once more on the next backup, which takes a while and some CPU on a large library. |            `false`            | server     | microservices            |
| `FRAMELEAF_IDENTITY_DIR`             | Folder holding this server's identity key. Must be persistent storage.<sup>\*2</sup>                                                                                                                                                                                                                                                                                                                                                                                                             | `<media>/frameleaf/identity`  | server     | api, microservices, edge |
| `FRAMELEAF_LINK_TOKEN`               | Single-use link token (`fll_…`) that links the server to a Frameleaf account when it starts, without a browser.<sup>\*3</sup>                                                                                                                                                                                                                                                                                                                                                                    |                               | server     | microservices            |
| `FRAMELEAF_EDGE_PORT`                | Port of the direct remote-access listener.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |            `2443`             | server     | edge                     |
| `FRAMELEAF_EDGE_BIND`                | Address the direct remote-access listener binds to.                                                                                                                                                                                                                                                                                                                                                                                                                                              |           `0.0.0.0`           | server     | edge                     |
| `FRAMELEAF_ACME_DIRECTORY_URL`       | ACME directory the edge worker obtains its certificates from. Only for Let's Encrypt staging or a test certificate authority.                                                                                                                                                                                                                                                                                                                                                                    |         Let's Encrypt         | server     | edge                     |
| `FRAMELEAF_TRUSTED_LAN_CIDRS`        | Extra networks, as comma-separated CIDRs, that count as home besides private IPv4 ranges and IPv6 unique local addresses.                                                                                                                                                                                                                                                                                                                                                                        |                               | server     | edge                     |
| `FRAMELEAF_EDGE_SECRET`              | Per-boot secret the edge worker sends with each request, so the server can tell how a visitor arrived. The server generates a new one on every start; set it only when the edge worker runs in another container, to the same value in both. Without it the edge worker serves nothing.                                                                                                                                                                                                          |                               | server     | api, edge                |
| `FRAMELEAF_LOCAL_URL`                | This server's address on the home network, offered to a remote-access visitor who is on the same network. The edge worker publishes the LAN name for its address when it is an IPv4 address; in a container, that is the only LAN name.                                                                                                                                                                                                                                                          |                               | server     | api, edge                |

\*1: Deployment configuration, never a setting. Leave it unset for Frameleaf Cloud; the e2e stacks point it at a fixture.

\*2: The key is created once, readable by the server only. Losing it gives the server a new identity: every link and licence tied to the old one stops working until you link and activate again.

\*3: Create the token in your Frameleaf account under Servers → Add server. It works once and expires within an hour; the server never sends a token it already used. Remove it, or leave it empty, after the server shows as linked. A malformed token, port or network stops the server at startup.

## Help links

| Variable                    | Description                                                       | Default | Containers | Workers |
| :-------------------------- | :---------------------------------------------------------------- | :-----: | :--------- | :------ |
| `FRAMELEAF_DOCS_URL`        | https address of this installation's documentation.<sup>\*1</sup> |         | server     | api     |
| `FRAMELEAF_SUPPORT_URL`     | https address where people get help with this installation.       |         | server     | api     |
| `FRAMELEAF_BUG_FEATURE_URL` | https address for reporting problems and requesting features.     |         | server     | api     |
| `FRAMELEAF_SOURCE_URL`      | https address of the source code this installation runs.          |         | server     | api     |

\*1: Help, settings and sign-in pages link to these addresses only when they are set; nothing falls back to another project's sites. A value that is not an https address, or that carries a user name or password, stops the server at startup. The older `IMMICH_THIRD_PARTY_DOCUMENTATION_URL`, `IMMICH_THIRD_PARTY_SUPPORT_URL`, `IMMICH_THIRD_PARTY_BUG_FEATURE_URL` and `IMMICH_THIRD_PARTY_SOURCE_URL` still work when the Frameleaf variable is not set, but only an https value is used.

## Workers

| Variable                    | Description                                                                                             | Default | Containers |
| :-------------------------- | :------------------------------------------------------------------------------------------------------ | :-----: | :--------- |
| `FRAMELEAF_WORKERS_INCLUDE` | Only run these workers.                                                                                 |         | server     |
| `FRAMELEAF_WORKERS_EXCLUDE` | Do not run these workers. Matches against default workers, or `FRAMELEAF_WORKERS_INCLUDE` if specified. |         | server     |

:::info
Information on the current workers can be found [here](/administration/jobs-workers).
:::

## Stopping

| Variable                              | Description                                                                                                                   | Default | Containers |
| :------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------- | :-----: | :--------- |
| `FRAMELEAF_SHUTDOWN_GRACE_SECONDS`    | How long running jobs and in-flight requests get to finish when the server stops. Jobs still running then go back to waiting. |   `5`   | server     |
| `FRAMELEAF_SHUTDOWN_DEADLINE_SECONDS` | When the server has exited after a stop, whatever is still running. Must be greater than `FRAMELEAF_SHUTDOWN_GRACE_SECONDS`.  |   `9`   | server     |

Both must be positive numbers, and the grace period must end before the deadline; otherwise the server refuses to start. Docker kills the container when its stop timeout ends, so the server's `stop_grace_period` must be longer than the deadline. The provided Compose files and NAS packages use 10 seconds, which fits the defaults; raise it with the deadline. See [Stopping the server](/administration/jobs-workers#stopping-the-server).

## Locked encryption

| Variable               | Description                                                                                                                                                 |           Default           | Containers |
| :--------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------: | :--------- |
| `FRAMELEAF_LOCKED_TMP` | Where the server briefly decrypts an encrypted Locked photo or video so it can make thumbnails, play video or run machine learning. Must be in RAM (tmpfs). | `/dev/shm/frameleaf-locked` | server     |

The folder must hold the largest Locked file at once. Docker gives a container only 64 MB of `/dev/shm`, so the provided Compose files and NAS packages set `shm_size: 2gb` for the server. On a NAS with little memory you can lower it; a file that doesn't fit then fails with a message naming `FRAMELEAF_LOCKED_TMP`, and is never written to an ordinary disk instead.

## Ports

| Variable         | Description    |                  Default                   | Containers               |
| :--------------- | :------------- | :----------------------------------------: | :----------------------- |
| `FRAMELEAF_HOST` | Listening host |                 `0.0.0.0`                  | server, machine learning |
| `FRAMELEAF_PORT` | Listening port | `2283` (server), `3003` (machine learning) | server, machine learning |

## Database

All Frameleaf workers share one canonical PostgreSQL 19 database with pgvector 0.8.7 and HNSW. The owned image mounts the parent directory at `/var/lib/postgresql`; old major-version clusters must not be reused. Queues, rate limits, upload leases and Socket.IO coordination use this database.

| Variable             | Description                                                              |   Default   | Containers                     |
| :------------------- | :----------------------------------------------------------------------- | :---------: | :----------------------------- |
| `DB_URL`             | Database URL                                                             |             | server                         |
| `DB_HOSTNAME`        | Database host                                                            | `database`  | server                         |
| `DB_PORT`            | Database port                                                            |   `5432`    | server                         |
| `DB_USERNAME`        | Database user                                                            | `postgres`  | server, database<sup>\*1</sup> |
| `DB_PASSWORD`        | Database password                                                        | `postgres`  | server, database<sup>\*1</sup> |
| `DB_DATABASE_NAME`   | Database name                                                            | `frameleaf` | server, database<sup>\*1</sup> |
| `DB_SSL_MODE`        | Database SSL mode                                                        |             | server                         |
| `DB_SKIP_MIGRATIONS` | Whether to skip running migrations on startup (one of [`true`, `false`]) |   `false`   | server                         |

\*1: The values of `DB_USERNAME`, `DB_PASSWORD`, and `DB_DATABASE_NAME` are passed to the Postgres container as the variables `POSTGRES_USER`, `POSTGRES_PASSWORD`, and `POSTGRES_DB` in `docker-compose.yml`.

:::info

All `DB_` variables must be provided to all Frameleaf workers, including `api` and `microservices`.

`DB_URL` must be in the format `postgresql://dbusername:dbpassword@postgreshost:postgresport/databasename`.
You can require SSL by adding `?sslmode=require` to the end of the `DB_URL` string, or require SSL and skip certificate verification by adding `?sslmode=require&uselibpqcompat=true`. This allows both Frameleaf and `pg_dump` (the PostgreSQL 19 client used for database backups) to [properly connect](https://github.com/brianc/node-postgres/tree/master/packages/pg-connection-string#tcp-connections) to your database.

When `DB_URL` is defined, the `DB_HOSTNAME`, `DB_PORT`, `DB_USERNAME`, `DB_PASSWORD` and `DB_DATABASE_NAME` database variables are ignored.

:::

## Machine Learning

| Variable                                                    | Description                                                                                                                                                                                                                             |           Default            | Containers       |
| :---------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------: | :--------------- |
| `MACHINE_LEARNING_MODEL_TTL`                                | Inactivity time (s) before a model is unloaded (disabled if \<= 0)                                                                                                                                                                      |            `300`             | machine learning |
| `MACHINE_LEARNING_MODEL_TTL_POLL_S`                         | Interval (s) between checks for the model TTL (disabled if \<= 0)                                                                                                                                                                       |             `10`             | machine learning |
| `MACHINE_LEARNING_CACHE_FOLDER`                             | Directory where models are downloaded                                                                                                                                                                                                   |           `/cache`           | machine learning |
| `MACHINE_LEARNING_MODEL_DOWNLOADS`                          | Allow model acquisition in this process; the isolated inference overlay forces `false` and uses a separately staged cache                                                                                                               |            `True`            | machine learning |
| `MACHINE_LEARNING_MODEL_SOURCE_URL`<sup>\*5</sup>           | Hub-compatible host that serves the `frameleaf/<model>` repositories for smart search, face recognition and OCR                                                                                                                         |   `https://huggingface.co`   | machine learning |
| `MACHINE_LEARNING_MODEL_SOURCE_TOKEN`<sup>\*5</sup>         | Token sent to a custom model source that needs authentication; never logged                                                                                                                                                             |                              | machine learning |
| `MACHINE_LEARNING_HUGGING_FACE_TOKEN`<sup>\*5</sup>         | Optional Hugging Face access token for faster, less rate-limited model downloads; sent only to `https://huggingface.co`, never logged                                                                                                   |                              | machine learning |
| `MACHINE_LEARNING_TRANSCRIPTION_MODEL`                      | Whisper model for Studio captions: `whisper-large-v3-turbo` or `whisper-small` (unset: large-v3-turbo with a CUDA GPU, small otherwise), downloaded from the model source                                                               |                              | machine learning |
| `MACHINE_LEARNING_REQUEST_THREADS`<sup>\*1</sup>            | Thread count of the request thread pool (disabled if \<= 0)                                                                                                                                                                             |     number of CPU cores      | machine learning |
| `MACHINE_LEARNING_MODEL_INTER_OP_THREADS`                   | Number of parallel model operations                                                                                                                                                                                                     |             `1`              | machine learning |
| `MACHINE_LEARNING_MODEL_INTRA_OP_THREADS`                   | Number of threads for each model operation                                                                                                                                                                                              |             `2`              | machine learning |
| `MACHINE_LEARNING_WORKERS`<sup>\*2</sup>                    | Number of worker processes to spawn                                                                                                                                                                                                     |             `1`              | machine learning |
| `MACHINE_LEARNING_HTTP_KEEPALIVE_TIMEOUT_S`<sup>\*3</sup>   | HTTP Keep-alive time in seconds                                                                                                                                                                                                         |             `2`              | machine learning |
| `MACHINE_LEARNING_WORKER_TIMEOUT`                           | Maximum time (s) of unresponsiveness before a worker is killed                                                                                                                                                                          | `300` (`900` if using ROCm)  | machine learning |
| `MACHINE_LEARNING_PRELOAD__CLIP__TEXTUAL`                   | Comma-separated list of (textual) CLIP model(s) to preload and cache                                                                                                                                                                    |                              | machine learning |
| `MACHINE_LEARNING_PRELOAD__CLIP__VISUAL`                    | Comma-separated list of (visual) CLIP model(s) to preload and cache                                                                                                                                                                     |                              | machine learning |
| `MACHINE_LEARNING_PRELOAD__FACIAL_RECOGNITION__RECOGNITION` | Comma-separated list of (recognition) facial recognition model(s) to preload and cache                                                                                                                                                  |                              | machine learning |
| `MACHINE_LEARNING_PRELOAD__FACIAL_RECOGNITION__DETECTION`   | Comma-separated list of (detection) facial recognition model(s) to preload and cache                                                                                                                                                    |                              | machine learning |
| `MACHINE_LEARNING_PRELOAD__OCR__RECOGNITION`                | Comma-separated list of (recognition) OCR model(s) to preload and cache                                                                                                                                                                 |                              | machine learning |
| `MACHINE_LEARNING_PRELOAD__OCR__DETECTION`                  | Comma-separated list of (detection) OCR model(s) to preload and cache                                                                                                                                                                   |                              | machine learning |
| `MACHINE_LEARNING_ANN`                                      | Enable ARM-NN hardware acceleration if supported                                                                                                                                                                                        |            `True`            | machine learning |
| `MACHINE_LEARNING_ANN_FP16_TURBO`                           | Execute operations in FP16 precision: increasing speed, reducing precision (applies only to ARM-NN)                                                                                                                                     |           `False`            | machine learning |
| `MACHINE_LEARNING_ANN_TUNING_LEVEL`                         | ARM-NN GPU tuning level (1: rapid, 2: normal, 3: exhaustive)                                                                                                                                                                            |             `2`              | machine learning |
| `MACHINE_LEARNING_DEVICE_IDS`<sup>\*4</sup>                 | Device IDs to use in multi-GPU environments                                                                                                                                                                                             |             `0`              | machine learning |
| `MACHINE_LEARNING_MAX_BATCH_SIZE__FACIAL_RECOGNITION`       | Set the maximum number of faces that will be processed at once by the facial recognition model                                                                                                                                          | None (`1` if using OpenVINO) | machine learning |
| `MACHINE_LEARNING_MAX_BATCH_SIZE__OCR`                      | Set the maximum number of boxes that will be processed at once by the OCR model                                                                                                                                                         |             `6`              | machine learning |
| `MACHINE_LEARNING_RKNN`                                     | Enable RKNN hardware acceleration if supported                                                                                                                                                                                          |            `True`            | machine learning |
| `MACHINE_LEARNING_RKNN_THREADS`                             | How many threads of RKNN runtime should be spun up while inferencing.                                                                                                                                                                   |             `1`              | machine learning |
| `MACHINE_LEARNING_MODEL_ARENA`                              | Pre-allocates CPU memory to avoid memory fragmentation                                                                                                                                                                                  |             true             | machine learning |
| `MACHINE_LEARNING_OPENVINO_PRECISION`                       | If set to FP16, uses half-precision floating-point operations for faster inference with reduced accuracy (one of [`FP16`, `FP32`], applies only to OpenVINO)                                                                            |            `FP32`            | machine learning |
| `MACHINE_LEARNING_OPENVINO_DEVICE`                          | Which Intel device OpenVINO uses: `AUTO` picks an Intel NPU when there is one, then a GPU, then the processor; `NPU`, `GPU` or `CPU` choose one. A model the NPU can't run uses the GPU or processor instead (applies only to OpenVINO) |            `AUTO`            | machine learning |

\*1: It is recommended to begin with this parameter when changing the concurrency levels of the machine learning service and then tune the other ones.

\*2: Since each process duplicates models in memory, changing this is not recommended unless you have abundant memory to go around.

\*3: For scenarios like HPA in K8S.

\*4: Using multiple GPUs requires `MACHINE_LEARNING_WORKERS` to be set greater than 1. A single device is assigned to each worker in round-robin priority.

\*5: Smart search, face recognition and text recognition (OCR) models are downloaded from the model source: `MACHINE_LEARNING_MODEL_SOURCE_URL` if set, otherwise `HF_ENDPOINT` if set (an existing Hub mirror keeps working), otherwise the Frameleaf organisation on Hugging Face (`https://huggingface.co`). The machine learning service logs which source it uses at startup. The source keeps the Hugging Face layout (`/{org}/{repo}/resolve/{revision}/{path}` and `/api/models/{org}/{repo}/revision/{revision}`), so you can point it at your own mirror or an offline copy. Public requests never inherit `HF_TOKEN` or a saved login. To download with a Hugging Face account (faster and less rate-limited), add a key in **Settings → Computers → Advanced → Faster model downloads** (the server checks it with Hugging Face, keeps it sealed, and passes it only to its own machine learning service), or set `MACHINE_LEARNING_HUGGING_FACE_TOKEN`, which takes precedence; either is sent only to `https://huggingface.co`. Intentional private-source credentials require `MACHINE_LEARNING_MODEL_SOURCE_TOKEN` and are bound to the exact HTTPS origin (scheme, hostname and port); redirects to other origins receive no token. Put this token only in the acquisition process when using [isolated model staging](/administration/model-staging). No usage statistics are sent to any host. OCR models use `frameleaf/PP-OCRv5_mobile` and `frameleaf/PP-OCRv5_server` (each holding `detection/model.onnx` and `recognition/model.onnx`) plus one `frameleaf/<LANG>__PP-OCRv5_mobile` repository per language pack (`EL`, `EN`, `ESLAV`, `KOREAN`, `LATIN`, `TH`, holding `recognition/model.onnx`); each file must match the pinned PP-OCRv5 checksum. If the source does not serve a model you choose, loading it fails with an error naming the model and the source; the service never falls back to another host. Repository-based image descriptions (on by default) and NSFW detection (off by default) retain their `huggingface.co` default and honor an explicit model source or `HF_ENDPOINT`. Built-in pinned Florence acquisition follows its manifest and the configured model source. To keep them off `huggingface.co`, set `HF_ENDPOINT` to your own mirror, or fill the model cache yourself and set `HF_HUB_OFFLINE=1`.

:::info

While the `textual` model is the only one required for smart search, some users may experience slow first searches
due to backups triggering loading of the other models into memory, which blocks other requests until completed.
To avoid this, you can preload the other models (`visual`, `recognition`, and `detection`) if you have enough RAM to do so.

Additional machine learning parameters can be tuned from the admin UI.

:::

## Studio render worker

The machine learning container also runs Studio's render worker, so web Studio opens and exports on a default install. The server enrols it at every start and writes its enrolment to the `studio-worker` volume, which only the server (read-write) and the machine learning container (read-only) mount. The worker accepts that enrolment only from the container network. It uses the container's GPU when it has one and the CPU otherwise. On the CPU, projects with effects are refused with a reason instead of being rendered differently.

When it is admitted, the worker encodes a short sample into every export format and offers only the ones whose file reads back as promised. With the image's ffmpeg that is MP4, MOV and MKV with H.264 or HEVC, MP4, MKV and WebM with AV1, MKV and WebM with VP8 or VP9, ProRes 422 in MOV, and the sound alone as AAC, MP3 or WAV. Captions can be burned in, written as an SRT file next to the export, or embedded as the container's own caption track. Every format is 8-bit SDR: HEVC Main10, 10-bit AV1, ProRes 422 HQ and HDR need a render worker that verified 10-bit output. The export sheet shows every format it cannot make as unavailable, with the reason. Sound-only exports stay with their project, because the library holds photos and videos.

The `studio-worker` volume only works when both containers run on the same Docker host. Docker Compose, TrueNAS, Unraid and Manager (including Synology) all mount it for you. A machine learning container on another host ([remote machine learning](/guides/remote-machine-learning)) cannot share it, so its worker cannot enrol. It logs `Cannot enrol: no studio-worker volume is mounted` once and stops; machine learning itself keeps working. Studio then stays unavailable unless a machine learning container on the server's host runs the worker. There is no network enrolment for a remote worker, but computers paired through Frameleaf Desktop can render Studio exports too ([Studio exports on a computer at home](/administration/workers-and-endpoints#studio-exports-on-a-computer-at-home)). If the volume is mounted but no enrolment appears within 5 minutes, the worker logs that it is still waiting.

- `FRAMELEAF_STUDIO_WORKER` (machine learning, default `true`): `false` stops the worker. Web Studio then reports that no render worker is available.
- `FRAMELEAF_STUDIO_WORKER` (server, default `true`): `false` stops the server enrolling the worker at all.
- `FRAMELEAF_STUDIO_WORKER_SERVER_URL` (machine learning, default `http://frameleaf-server:2283`): the server as the machine learning container reaches it.
- `FRAMELEAF_STUDIO_WORKER_MEMORY_BYTES` (machine learning, default half the container's memory, at most 8 GiB): the working memory the worker declares. It decides the largest export resolution offered (2 GiB for 720p, 4 GiB for 1080p, 6 GiB for 1440p, 8 GiB for 2160p).
- `FRAMELEAF_STUDIO_WORKER_MAX_INPUT_BYTES` (machine learning, default 8 GiB): the most media one export may read.
- `FRAMELEAF_STUDIO_WORKER_TRUST_DIR` (both, default `/run/frameleaf/studio-worker`): where the enrolment volume is mounted.

A server running as root shares the enrolment with group `10001`, which the machine learning container always keeps. If you run machine learning with your own `user:` while the server runs as root, add `group_add: ["10001"]` to it.

## Prometheus

Telemetry and metrics export are permanently disabled in Frameleaf.
`IMMICH_TELEMETRY_INCLUDE`, `IMMICH_TELEMETRY_EXCLUDE`, `IMMICH_API_METRICS_PORT`, and
`IMMICH_MICROSERVICES_METRICS_PORT` are accepted for compatibility but do not enable
collection, open a listener, or configure an exporter. `OTEL_*` variables cannot
activate the removed OpenTelemetry SDK.

## Deprecated names

Every `IMMICH_` variable in the table below still works as a deprecated alias of its `FRAMELEAF_` name. Use the Frameleaf release's example configuration for a fresh installation and point it at the canonical PostgreSQL 19 destination. Alias support does not make a source database or data volume a Frameleaf installation; use the [one-time offline importer](/administration/import-immich.md) for supported source libraries.

- If both names of a pair are set to different values, the server (and the machine learning service, and the CLI) refuses to start and names the pair.
- At startup, a single warning lists the old names in use together with their new names.
- An empty value counts as unset.
- The old variable names, and the old command names described under [server commands](/administration/server-commands.md#how-to-run-a-command), still work for the whole of the current major version and stop working in the next major release of Frameleaf. No date is set for that release.

| Deprecated name                      | Name to use                             | Read by                  |
| :----------------------------------- | :-------------------------------------- | :----------------------- |
| `IMMICH_VERSION`                     | `FRAMELEAF_VERSION`                     | Compose files            |
| `IMMICH_ENV`                         | `FRAMELEAF_ENV`                         | server                   |
| `IMMICH_LOG_LEVEL`                   | `FRAMELEAF_LOG_LEVEL`                   | server, machine learning |
| `IMMICH_LOG_FORMAT`                  | `FRAMELEAF_LOG_FORMAT`                  | server                   |
| `IMMICH_MEDIA_LOCATION`              | `FRAMELEAF_MEDIA_LOCATION`              | server                   |
| `IMMICH_CONFIG_FILE`                 | `FRAMELEAF_CONFIG_FILE`                 | server                   |
| `IMMICH_HELMET_FILE`                 | `FRAMELEAF_HELMET_FILE`                 | server                   |
| `IMMICH_TRUSTED_PROXIES`             | `FRAMELEAF_TRUSTED_PROXIES`             | server                   |
| `IMMICH_IGNORE_MOUNT_CHECK_ERRORS`   | `FRAMELEAF_IGNORE_MOUNT_CHECK_ERRORS`   | server                   |
| `IMMICH_PROCESS_INVALID_IMAGES`      | `FRAMELEAF_PROCESS_INVALID_IMAGES`      | server                   |
| `IMMICH_ALLOW_SETUP`                 | `FRAMELEAF_ALLOW_SETUP`                 | server                   |
| `IMMICH_WORKERS_INCLUDE`             | `FRAMELEAF_WORKERS_INCLUDE`             | server                   |
| `IMMICH_WORKERS_EXCLUDE`             | `FRAMELEAF_WORKERS_EXCLUDE`             | server                   |
| `IMMICH_HOST`                        | `FRAMELEAF_HOST`                        | server, machine learning |
| `IMMICH_PORT`                        | `FRAMELEAF_PORT`                        | server, machine learning |
| `IMMICH_IMPORT_ROOTS`                | `FRAMELEAF_IMPORT_ROOTS`                | server                   |
| `IMMICH_ALLOW_EXTERNAL_PLUGINS`      | `FRAMELEAF_ALLOW_EXTERNAL_PLUGINS`      | server                   |
| `IMMICH_PLUGINS_INSTALL_FOLDER`      | `FRAMELEAF_PLUGINS_INSTALL_FOLDER`      | server                   |
| `IMMICH_BUILD`                       | `FRAMELEAF_BUILD`                       | server                   |
| `IMMICH_BUILD_URL`                   | `FRAMELEAF_BUILD_URL`                   | server                   |
| `IMMICH_BUILD_IMAGE`                 | `FRAMELEAF_BUILD_IMAGE`                 | server                   |
| `IMMICH_BUILD_IMAGE_URL`             | `FRAMELEAF_BUILD_IMAGE_URL`             | server                   |
| `IMMICH_BUILD_DATA`                  | `FRAMELEAF_BUILD_DATA`                  | server                   |
| `IMMICH_REPOSITORY`                  | `FRAMELEAF_REPOSITORY`                  | server                   |
| `IMMICH_REPOSITORY_URL`              | `FRAMELEAF_REPOSITORY_URL`              | server                   |
| `IMMICH_SOURCE_REF`                  | `FRAMELEAF_SOURCE_REF`                  | server                   |
| `IMMICH_SOURCE_COMMIT`               | `FRAMELEAF_SOURCE_COMMIT`               | server                   |
| `IMMICH_SOURCE_URL`                  | `FRAMELEAF_SOURCE_COMMIT_URL`           | server                   |
| `IMMICH_MACHINE_LEARNING_ENABLED`    | `FRAMELEAF_MACHINE_LEARNING_ENABLED`    | server                   |
| `IMMICH_MACHINE_LEARNING_URL`        | `FRAMELEAF_MACHINE_LEARNING_URL`        | server                   |
| `IMMICH_MEDIA_VALIDATION_TIMEOUT_MS` | `FRAMELEAF_MEDIA_VALIDATION_TIMEOUT_MS` | server                   |
| `IMMICH_ICLOUD_BRIDGE_URL`           | `FRAMELEAF_ICLOUD_BRIDGE_URL`           | server                   |
| `IMMICH_ICLOUD_BRIDGE_TOKEN_FILE`    | `FRAMELEAF_ICLOUD_BRIDGE_TOKEN_FILE`    | server                   |
| `IMMICH_ICLOUD_KEY_FILE`             | `FRAMELEAF_ICLOUD_KEY_FILE`             | server                   |
| `IMMICH_ICLOUD_CA_FILE`              | `FRAMELEAF_ICLOUD_CA_FILE`              | server                   |
| `IMMICH_ICLOUD_STAGING_PATH`         | `FRAMELEAF_ICLOUD_STAGING_PATH`         | server                   |
| `IMMICH_ICLOUD_FREE_SPACE_BYTES`     | `FRAMELEAF_ICLOUD_FREE_SPACE_BYTES`     | server                   |
| `IMMICH_ICLOUD_MAX_CONCURRENCY`      | `FRAMELEAF_ICLOUD_MAX_CONCURRENCY`      | server                   |
| `IMMICH_ICLOUD_MAX_STAGING_BYTES`    | `FRAMELEAF_ICLOUD_MAX_STAGING_BYTES`    | server                   |
| `IMMICH_ML_AUTH_TOKEN`               | `FRAMELEAF_ML_AUTH_TOKEN`               | machine learning         |

`FRAMELEAF_SOURCE_URL` is not the new name of `IMMICH_SOURCE_URL`: it is the [help link](#help-links) to the source code. The CLI's variables are listed under [deprecated variable names](/features/command-line-interface#deprecated-variable-names) on the CLI page.

`IMMICH_TELEMETRY_INCLUDE`, `IMMICH_TELEMETRY_EXCLUDE`, `IMMICH_API_METRICS_PORT` and `IMMICH_MICROSERVICES_METRICS_PORT` keep their names because they have no effect (see [Prometheus](#prometheus)). The `IMMICH_THIRD_PARTY_*` help-link names keep working as described under [Help links](#help-links).

## Secrets

The following variables support reading from files, either via [Systemd Credentials][systemd-creds] or [Docker secrets][docker-secrets] for additional security.

To use any of these, either set `CREDENTIALS_DIRECTORY` to a directory that contains files whose name is the “regular variable” name, and whose content is the secret. If using Docker Secrets, setting `CREDENTIALS_DIRECTORY=/run/secrets` will cause all secrets present to be used. Alternatively, replace the regular variable with the equivalent `_FILE` environment variable as below. The value of the `_FILE` variable should be set to the path of a file containing the variable value.

| Regular Variable   | Equivalent Docker Secrets '\_FILE' Variable |
| :----------------- | :------------------------------------------ |
| `DB_HOSTNAME`      | `DB_HOSTNAME_FILE`<sup>\*1</sup>            |
| `DB_DATABASE_NAME` | `DB_DATABASE_NAME_FILE`<sup>\*1</sup>       |
| `DB_USERNAME`      | `DB_USERNAME_FILE`<sup>\*1</sup>            |
| `DB_PASSWORD`      | `DB_PASSWORD_FILE`<sup>\*1</sup>            |
| `DB_URL`           | `DB_URL_FILE`<sup>\*1</sup>                 |

\*1: See the [official documentation][docker-secrets-docs] for
details on how to use Docker Secrets in the Postgres image.

[tz-list]: https://en.wikipedia.org/wiki/List_of_tz_database_time_zones#List
[docker-secrets-docs]: https://github.com/docker-library/docs/tree/master/postgres#docker-secrets
[docker-secrets]: https://docs.docker.com/engine/swarm/secrets/
[systemd-creds]: https://systemd.io/CREDENTIALS/
