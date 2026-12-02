# Frameleaf containers

Install from a [published Frameleaf release](https://github.com/Frameleaf/frameleaf-app/releases), using its Compose files and environment example together. Files from a development checkout can differ from a published release.

ML-specific environment settings now belong in the optional `.env.ml` beside `.env`; the inference container does not inherit the server's credentials. Before upgrading, move existing ML-only customization there. Follow the [private backup storage guide](../docs/docs/administration/private-backup-storage.md) to qualify NAS ACLs and migrate identity/recovery files to a server-only private mount without changing keys.

| Component        | Container image                                |
| ---------------- | ---------------------------------------------- |
| Server and web   | `ghcr.io/frameleaf/frameleaf-server`           |
| Machine learning | `ghcr.io/frameleaf/frameleaf-machine-learning` |
| Database         | `ghcr.io/frameleaf/frameleaf-postgres`         |

Every image is also on Docker Hub under the same digest and signature, as `frameleaf/<name>` (for example `frameleaf/frameleaf-server`). Frameleaf Manager downloads from Docker Hub and uses GHCR only for a release Docker Hub does not have yet.

Compose and release bundles use the `latest` tag, which follows stable releases; `edge` follows development builds. Exact release tags are `frameleaf-vX.Y.Z` (there is no plain `X.Y.Z` tag), and each bundle's `example.env` names its own, for example `# This release: FRAMELEAF_VERSION=frameleaf-v1.1.12`. Hardware variants append `-cuda`, `-openvino`, `-armnn`, `-rknn` or `-rocm` to the selected ML tag. For example, the stable CUDA image is `ghcr.io/frameleaf/frameleaf-machine-learning:latest-cuda`. Select the matching hardware configuration and platform; a tag does not prove a particular GPU or model is supported.

The release includes `docker-compose.yml`, `docker-compose.rootless.yml`, `docker-compose.ml-isolated.yml`, `example.env`, `hwaccel.ml.yml` and `hwaccel.transcoding.yml`. Use the regular **or** rootless Compose file; `docker-compose.ml-isolated.yml` is an optional overlay. Copy `example.env` to `.env` only for a new installation. Read the [installation steps](../docs/docs/install/docker-compose.mdx) and review the release notes before starting or upgrading.

The server publishes host ports 2283 and 2443. To use others, set `FRAMELEAF_HOST_PORT` and `FRAMELEAF_HOST_HTTPS_PORT` in `.env`; if you change the HTTPS port, set the same port in the app's Remote access settings. Put other local changes in a `docker-compose.override.yml` beside the bundle, which Compose merges automatically. The container names stay `frameleaf_server`, `frameleaf_machine_learning` and `frameleaf_postgres`, so only one bundle stack can run per Docker host.

## Existing installations

The Compose project is named `frameleaf`. Stacks created by Frameleaf 1.1.12 or earlier run as project `immich`: before replacing the Compose file, add `COMPOSE_PROJECT_NAME=immich` to `.env` so Compose keeps the same containers, network and volumes (`immich_model-cache`, `immich_studio-worker`). Without it, `docker compose up` stops with a container-name conflict and changes nothing. Media and the database are host folders and do not depend on the project name.

For an existing canonical Frameleaf installation, changing application images does not require moving media or recreating the database. An Immich database requires a separate offline import into a fresh destination. Preserve the existing Compose project name, `.env`, upload/database paths, volume names, external-library mounts and database settings. Keep the existing stack directory: relative host paths are resolved from the Compose files. Do not start a second stack against the same PostgreSQL directory, and do not use `docker compose down --volumes` during this migration.

The application service is `frameleaf-server`. Keep the existing Compose project name, ML service/address and database service unchanged so Compose uses the same storage and network. If your current Compose file uses an older application service name, follow the service-name update below before replacing it. Frameleaf's environment variables are named `FRAMELEAF_*` (for example `FRAMELEAF_VERSION` and `FRAMELEAF_LOG_LEVEL`); the `IMMICH_*` names in a canonical Frameleaf installation's `.env` keep working as deprecated aliases, and the server logs one warning listing them with their new names. Setting an old and a new name to different values stops the server, which names the pair. The `immich-admin` and `immich-healthcheck` commands remain as aliases of `frameleaf-admin` and `frameleaf-healthcheck`. Preserve project overrides only when they meet the current canonical PostgreSQL 19 requirements. Displayed container names are `frameleaf_server`, `frameleaf_machine_learning`, `frameleaf_postgres`; update external scripts that address a container by its old name. Prefer service-based commands:

```sh
docker compose config --images
docker compose pull
docker compose up -d
docker compose logs frameleaf-server
docker compose exec frameleaf-server frameleaf-admin list-users
docker compose exec database pg_isready
```

### Updating the application service name

After verifying a database and media backup, run `docker compose down` **with your current Compose file**, before replacing it. Do not add `--volumes` or `-v`. This removes the old service container while retaining persistent volumes and host folders. Keep your `.env`, project name and storage paths, replace the Compose file with the matching release file, and update any custom overrides, proxy targets or scripts to use `frameleaf-server`. Validate with `docker compose config`, then run `docker compose up -d` and check the server logs. Follow the release upgrade requirements as well; a service-name change does not make an older database compatible.

Back up the database and originals before changing releases. Frameleaf uses PostgreSQL 19.0 with pgvector 0.8.7 and HNSW. Release bundles pin the owned database image by digest. These installation files create a fresh canonical database. Mount its parent directory at `/var/lib/postgresql` and retain the versioned PostgreSQL directory within it. An offline read-only Immich 2.0 or later export is supported separately as a one-time import; old database directories must not be attached as the Frameleaf database. An installation on PostgreSQL 19 beta 4 moves to RC 1 by dump and restore (Manager does this during the update); for a plain Compose stack follow [Moving to a new PostgreSQL build](../docs/docs/administration/postgres-standalone.md#moving-to-a-new-postgresql-build).

Cloud processing is Frameleaf Cloud, added and consented to by an administrator in the app; no image setting or Compose change enables it.

The inference and staging services are `frameleaf-machine-learning` and `frameleaf-model-staging`. When upgrading an existing Compose stack with the old service name, run `docker compose down` before replacing its files, then run `docker compose up -d --remove-orphans`; keep the same project name and volumes, and do not pass `--volumes` to `down`. The worker retains the old DNS alias so saved worker URLs continue to resolve. Manager handles this service transition during updates.

The machine learning container also runs Studio's render worker, so web Studio opens and exports with no extra setup. It enrols through the `studio-worker` volume the release Compose files mount on both containers (`./studio-worker` in the rootless file). For a rootless install, create `./studio-worker`, `./ml-model-cache` and the `UPLOAD_LOCATION` and `DB_DATA_LOCATION` folders from `.env` (`./library` and `./postgres19` by default) owned by `1000:1000` before the first start (see the [FAQ](../docs/docs/FAQ.mdx)); a folder Docker creates is owned by root, so the server, database and worker cannot write to it. An existing installation gets the worker when it moves to the release's Compose file. Set `FRAMELEAF_STUDIO_WORKER=false` in `.env.ml` to turn it off; see [environment variables](../docs/docs/install/environment-variables.md#studio-render-worker).

For local inference with internet access denied, use the release's `docker-compose.ml-isolated.yml` overlay (with the rootless file, first set `FRAMELEAF_ML_CACHE=./ml-model-cache` in `.env` so the overlay mounts the staged cache, not a new named volume) and the [model-staging procedure](../docs/docs/administration/model-staging.md). Acquisition runs separately, without media or backup mounts; the worker loads the verified cache offline. Keep the existing cache/project and follow the documented runtime/source environment split before enabling the overlay.

## Local builds

`docker-compose.prod.yml` and `docker-compose.dev.yml` build local `frameleaf-*:local` images, including the database from `docker/postgres`. They use a fresh `postgres19` directory beneath the upload location for the database and are not interchangeable with the release installation file. The server image builds its own media libraries from the sources in `server/base-image`, so a first build takes longer. ML builds explicitly use the `prod` stage. Neither a local image name nor successful compilation establishes release, hardware or model qualification.

## Restoration worker

`docker-compose.restoration.yml` adds a separate restoration container (`frameleaf-restoration`, port 3004 on the Compose network) built from `machine-learning/Dockerfile.video-restoration`. Library analysis stays in `frameleaf-machine-learning`; the two never share a worker. Use it from a source checkout with `docker compose -f docker-compose.yml -f docker-compose.restoration.yml up -d`, then add the worker under Administration > Processing destinations. No restoration image is published and the worker is not qualified; see [Workers and endpoints](../docs/docs/administration/workers-and-endpoints.md) and `machine-learning/video-restoration/README.md`.

Test fixtures are frozen at commit `63a12e4f97e7a1ce54bb72ebd9fa5c2c812480bf`. Hosted jobs use `bash scripts/checkout-test-assets.sh`; the manual Frameleaf frozen media fixtures workflow creates an attributed, checksummed archive for later authorized publication. No fixture tracking branch or submodule updates are followed.

### Finding the server from the mobile app

On Linux, the Compose stack includes a small `frameleaf-lan-discovery` companion. It uses the host network to publish Bonjour (`_frameleaf._tcp`) while the application, database and machine learning keep their private Docker network. The companion uses the same server image, mounts no media or database storage, and receives no database credentials. It withdraws the announcement when the server is unavailable or LAN discovery is disabled in Settings.

The companion is part of the regular `docker-compose.yml` only; with the rootless file, enter the server address in the app. If you change the published web port with `FRAMELEAF_HOST_PORT`, the companion's `FRAMELEAF_DISCOVERY_URL` follows it automatically. If you publish the port another way, for example in an override, set `FRAMELEAF_DISCOVERY_URL` to the full URL for that host port, such as `http://127.0.0.1:3000`, under `frameleaf-lan-discovery.environment` in the same override. Phones must be on a network that permits mDNS multicast (UDP 5353); discovery does not cross VLANs without a configured mDNS gateway. Docker Desktop needs host networking enabled to use the companion; entering the server address remains available.

## Local server logs

Frameleaf keeps redacted server logs on the library volume under `logs/`. API, job, maintenance and bundled machine-learning logs share a 200 MiB budget. The oldest segments are removed first within each worker's allocation. Logs are retained for seven UTC calendar days by default. Set `FRAMELEAF_LOG_RETENTION_DAYS` on the server to an integer from 1 to 30 to change retention.

An administrator with a signed-in session can read, follow or download the logs through the server's admin logs API. Remote access requires a recent Frameleaf sign-in. The ZIP download contains JSON Lines. Keep the machine-learning port on the private container network. Logs stay on the Library server.

Set `FRAMELEAF_ML_AUTH_TOKEN` on both the server and the ML worker to collect authenticated bundled worker logs. Configure a verified HTTPS URL in Machine learning settings. The accepted hostnames are `frameleaf-machine-learning`, `immich-machine-learning`, `127.0.0.1`, `[::1]` and `localhost`. For example, use `https://frameleaf-machine-learning:3444` when that service name reaches a private TLS listener with a matching certificate. The monitoring example below uses port 3443 for its metrics-only listener.

The ML URL serves normal worker routes such as `/predict` as well as `/logs`. A proxy must forward both, and strip the forwarding headers listed below on requests to `/logs`. Save the same bearer token on the HTTPS destination for inference and assign any workloads previously routed to the old URL. For a private CA, mount its certificate read-only into `frameleaf-server` and set `NODE_EXTRA_CA_CERTS` to the certificate's container path before startup. Prometheus has its own CA configuration.

With the token configured, Frameleaf skips HTTP workers for log collection. The default bundled worker can still supply logs over the private container network without a token.

## Local monitoring with Prometheus and Grafana

Local metrics are off by default. They are collected only while monitoring is enabled and are available for Prometheus to pull over the private network. Frameleaf does not send them anywhere. Keep ports 8081, 8082 and 3003 off the public network and out of reverse proxy rules.

For a release installation, copy `prometheus.yml` and `grafana/frameleaf-dashboard.json` from the `docker/` directory of the matching release tag. Put them beside `docker-compose.yml`, keeping the `grafana/` subdirectory. Save the following as a Compose override and start the stack with both Compose files. In Grafana, add a Prometheus data source using `http://prometheus:9090`, then import `grafana/frameleaf-dashboard.json` and select that data source.

```yaml
services:
  frameleaf-server:
    environment:
      FRAMELEAF_METRICS_ENABLED: "true"
  frameleaf-machine-learning:
    environment:
      FRAMELEAF_ML_METRICS_ENABLED: "true"
  prometheus:
    image: prom/prometheus:latest
    volumes:
      - ./prometheus.yml:/etc/prometheus/prometheus.yml:ro
      - prometheus-data:/prometheus
  grafana:
    image: grafana/grafana:latest
    ports:
      - "127.0.0.1:3001:3000"
    volumes:
      - grafana-data:/var/lib/grafana

volumes:
  prometheus-data:
  grafana-data:
```

If you also use `docker-compose.ml-isolated.yml`, apply the monitoring override after it and add the following networks to the Prometheus service. Prometheus needs both the default network for the Library workers and `ml-inference` to scrape the isolated ML worker.

```yaml
services:
  prometheus:
    networks:
      - default
      - ml-inference
```

`FRAMELEAF_METRICS_PORT` changes the API metrics port from 8081. The job worker uses the next port. Update the two targets in `prometheus.yml` if you change it. Native installs bind these listeners to loopback.

The example uses HTTP for scrapes on a trusted private network. Other services on that network can read unauthenticated metrics.

For credential-bearing scrapes, use a dedicated private TLS listener for each worker. A proxy can bind a separate port in the worker's network namespace and forward only `GET /metrics` over loopback to the worker's HTTP port. Restrict the proxy listener to the scraper's private network and remove `Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Frameleaf-Via` and `X-Frameleaf-Via-Auth` before forwarding. The metrics listeners return 404 when they receive any of these headers.

Change each protected job in `prometheus.yml` to `scheme: https` and replace its target port with the one configured on its TLS proxy. For example, if the proxies bind the following ports and use the Compose service names in their certificates, set these targets.

| Job                       | HTTPS target                      | Loopback upstream |
| ------------------------- | --------------------------------- | ----------------- |
| `frameleaf_api`           | `frameleaf-server:8443`           | `127.0.0.1:8081`  |
| `frameleaf_microservices` | `frameleaf-server:8444`           | `127.0.0.1:8082`  |
| `frameleaf_ml`            | `frameleaf-machine-learning:3443` | `127.0.0.1:3003`  |

If the proxies use a private certificate authority, mount its CA certificate in Prometheus and set `tls_config.ca_file` on the protected jobs.

Set `FRAMELEAF_METRICS_TOKEN` on the server and add `authorization.credentials_file` to the `frameleaf_api` and `frameleaf_microservices` jobs. If the ML worker uses `FRAMELEAF_ML_AUTH_TOKEN`, use its own credential file on the `frameleaf_ml` job. Mount the credential files read-only in Prometheus and keep these scrape endpoints on the private network.

The dashboard uses the three job names in the supplied `prometheus.yml`. Update any custom queries that reference the previous example’s job names. Library totals and queue counts refresh at intervals. The machine-learning panels populate after processing starts. Custom model identities are grouped together to keep private names out of labels.
