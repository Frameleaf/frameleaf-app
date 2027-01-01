# Jobs and Workers

## Server Workers {#workers}

### Runtime Roles {#architecture}

A single `frameleaf-server` container hosts three logical worker roles:

- **`api`:** Serves HTTP and WebSocket endpoints for the web interface, mobile apps, and CLI.
- **`microservices`:** Executes asynchronous background _jobs_ such as metadata extraction, thumbnail generation, transcoding, and indexing.
- **`edge`:** Handles configured remote access ingress and forwards traffic to `api`. It stays idle unless remote access is enabled on a linked server.

By default, `edge` runs alongside `api`—setting `FRAMELEAF_WORKERS_EXCLUDE: 'api'` disables both. To isolate `edge` in its own container, include it explicitly in `FRAMELEAF_WORKERS_INCLUDE` and configure the same `FRAMELEAF_EDGE_SECRET` on both the `edge` and `api` containers.

### Stopping the Server {#stopping-the-server}

When the server receives a shutdown signal (via `docker compose stop`, an upgrade, or a NAS restart), every worker stops claiming new work immediately. Active HTTP requests and jobs receive a configurable grace window—5 seconds by default (`FRAMELEAF_SHUTDOWN_GRACE_SECONDS`)—before the server exits at its hard deadline—9 seconds by default (`FRAMELEAF_SHUTDOWN_DEADLINE_SECONDS`). Ensure Docker's `stop_grace_period` exceeds that deadline (Frameleaf's official Compose and NAS definitions set 10 seconds).

PostgreSQL persists job claims, attempt records, run manifests, and completed stages. Recovery automatically retries safe, idempotent media jobs once after 30 seconds; non-idempotent work, remote submissions, and exhausted retries transition to `needs_attention`. Interrupted items remain visible in run summaries without blocking sibling items, and server restarts never reset retry budgets.

Once a claim lease expires, the stale attempt is fenced from publishing results. Automatic recovery also verifies that the previous handler returned or that its executor and registered native subprocesses exited, allowing one additional 30-second sweep for supervisor confirmation. If confirmation cannot be recorded (for example after sudden host power loss), the affected item and linked media operations require manual inspection before resubmission while independent work continues normally.

### Execution Deadlines and Admission Control {#execution-deadlines}

Each microservices worker limits how many jobs it runs at once across all queues. By default the limit is its CPU cores or its memory in GiB, whichever is lower, between 1 and 16. Settings can change it, and `FRAMELEAF_JOB_CAPACITY` (1 to 32) overrides both. Per-queue concurrency acts as an upper ceiling, and the worker rotates fairly across queues as slots open. Excess jobs stay queued in PostgreSQL without starting an attempt or consuming retries. Coordinator heartbeats and cancellation queries run on a separate connection pool.

Before claiming a database connection for publication, workers serialize publication locally. Waiting for local capacity does not count toward processing progress: jobs unable to enter the bounded admission queue defer immediately with `local-capacity` prior to handler invocation, and cancellation removes queued items right away. Jobs cancelled after their claim fence lapses remain under lease recovery with stop evidence preserved.

The coordinator operates independently of media executors. Leases last 5 minutes by default (`FRAMELEAF_JOB_LEASE_MS`) and renew every 15 seconds; reconciliation runs every 5 seconds and recovery sweeps every 30 seconds. Heartbeats prove liveness only—advancing the idle deadline requires measurable progress (bytes processed, frames encoded, or committed checkpoints), not repeated status pings.

| Environment Variable             | Default Value                                   | Allowed Range (ms) |
| -------------------------------- | ----------------------------------------------- | ------------------ |
| `FRAMELEAF_JOB_DEADLINE_MS`      | `600000` (10 minutes)                           | `1000–86400000`    |
| `FRAMELEAF_ML_DEADLINE_MS`       | `1800000` (30 minutes, including response body) | `1000–86400000`    |
| `FRAMELEAF_JOB_IDLE_DEADLINE_MS` | `600000` (10 minutes without progress)          | `1000–86400000`    |
| `FRAMELEAF_JOB_CANCEL_GRACE_MS`  | `10000` (10 seconds)                            | `1000–30000`       |
| `FRAMELEAF_JOB_LEASE_MS`         | `300000` (5 minutes without a renewal)          | `60000–3600000`    |

Keep these deadline values identical across every server container. Invalid, non-integer, infinite, or out-of-range settings abort startup and name the offending variable. Tighter per-operation timeouts remain enforced alongside these bounds. Actively progressing video encodes, hashes, and backups may exceed the standard wall-clock deadline, whereas opaque handlers observe a strict cap. If cancellation does not halt an executor within the cancel grace period, the supervisor terminates it before any replacement attempt can publish.

Derived media files are staged inside attempt-scoped directories. Minute-by-minute bounded cleanup sweeps reclaim orphaned attempt files only after a 24-hour grace window, confirmed execution stop, and verification that no live media, revision, profile, or backup records reference them. Detailed queue history retains the stop evidence needed for safe later cleanup.

## Splitting API and Microservices Containers {#split-workers}

To scale or isolate background processing from web/API responsiveness, run separate `frameleaf-server` containers controlled via [worker environment variables](/install/environment-variables).

Duplicate the `frameleaf-server` service block in `docker-compose.yml` to create a dedicated microservices service (omitting published HTTP ports on the worker copy):

```diff
- frameleaf-server:
-   container_name: frameleaf_server
...
-   ports:
-     - 2283:2283
+ frameleaf-microservices:
+   container_name: frameleaf_microservices
```

Then assign worker roles to each service:

```diff
services:
  frameleaf-server:
    ...
+   environment:
+     FRAMELEAF_WORKERS_INCLUDE: 'api'

  frameleaf-microservices:
    ...
+   environment:
+     FRAMELEAF_WORKERS_EXCLUDE: 'api'
```

## Machine Learning and Restoration Workers {#machine-learning-and-restoration-workers}

Machine learning executes outside the core server container on endpoints registered under **Settings → Computers and Work**, which also chooses the computer for each kind of work. Library analysis and restoration run on separate workers so restoration jobs never occupy standard library queue slots. Read [Workers and endpoints](/administration/workers-and-endpoints) for routing details.

## Background Jobs {#jobs}

Every uploaded asset triggers a coordinated pipeline covering metadata extraction, thumbnail creation, machine learning analysis, image enrichment, and storage template migration (when enabled). Monitor active and queued runs under **Settings → Computers and Work → Every Task**.

Recurring maintenance tasks run on an overnight schedule (midnight by default), configurable under **Settings → Overnight Schedule**. They start at that time even while new photos are still being processed:

- **Start time:** Daily schedule anchor (`00:00` by default).
- **Database cleanup tasks:** Purges expired records and stale state.
  - **Unused database space:** Deleted records leave empty space inside the database files that PostgreSQL reuses but does not give back. When the background work history (`job`, `job_attempt`) or the `system_metadata` table is over 1 GB on disk and more than ten times the size of the rows in it, the cleanup rebuilds that table in place with PostgreSQL 19's `REPACK (CONCURRENTLY)`, so the space returns to the disk. The server stays in use meanwhile. A rebuild needs free disk space for a copy of the rows that remain. It waits for another night while an import is busy, and while a database backup or another long-running read is connected: Frameleaf's own backups and a rebuild never run at the same time, and any other `pg_dump` that is already connected holds the rebuild off. If you run your own `pg_dump` on a schedule, keep it away from the overnight start time. With an external PostgreSQL server, the database role must be a superuser or a member of `pg_read_all_stats`; otherwise nothing is rebuilt. A rebuild that fails leaves the table as it was; the reason is in the server log.
- **Generate missing thumbnails:** Queues assets lacking generated previews or thumbnails.
- **Cluster new faces:** Runs facial clustering across newly detected face embeddings.
- **Generate memories:** Builds retrospective memory collections.
- **Sync quota usage:** Recomputes per-user storage totals against quotas.

:::note
Two schedules live on dedicated settings pages: [external library](/features/libraries) scans under **Settings → Libraries → Folder scanning**, and scheduled PostgreSQL backups under **Settings → Import & protection → Backup schedule**.
:::

## Asset Processing Pipeline {#job-processing-order}

Newly ingested assets flow through queues in this dependency order:

```mermaid
graph TD
    Upload[Asset Upload] --> Meta[Metadata Extraction]
    Meta --> Storage[Storage Template Migration]
    Storage --> Thumbs["Thumbnail Generation (Large, Small, Blurred, Person)"]
    Thumbs --> Search[Smart Search]
    Thumbs --> FaceDet[Face Detection]
    Thumbs --> Ocr[OCR]
    Thumbs --> Transcode[Video Transcoding]
    Thumbs --> Enrich["Image Enrichment (Descriptions, Tags, NSFW Detection)"]
    Search --> Dupes[Duplicate Detection]
    FaceDet --> FaceRec[Facial Recognition]
```

## Image Enrichment Queues {#image-enrichment-jobs}

Image enrichment exposes independent backfill queues for `NSFW Detection` and `Image descriptions and tags` under **Settings → Computers and Work → Every Task**. Administrators can run NSFW classification first, inspect results, and later backfill descriptions and tags without toggling global switches.

When both descriptions and NSFW detection are active, new uploads queue a single description job after thumbnail creation that runs NSFW classification first (if no private result exists yet) before invoking the captioning model. When only NSFW detection is enabled, uploads queue the NSFW job directly.

Backfill jobs scan images with existing previews while skipping trashed, hidden, and locked items. Standard backfills skip assets that already have a completed private result; forced backfills recompute outputs idempotently so `AI description:` blocks and tags are never duplicated.

Temporary ML worker saturation records an internal `destination-capacity` state and retries after 30 seconds without consuming failure retries, while surfacing `destination-unavailable` in public summaries for client compatibility. Unreachable endpoints retain exponential outage backoff. Before JSON parsing, the server bounds regular inference payloads to 32 MiB and bound inference payloads to 4 MiB.

Audio transcription pre-reserves memory for decoded PCM input plus one float sample buffer before decoding begins. `MACHINE_LEARNING_TRANSCRIPTION_MAX_MEMORY_MB` defines this per-worker input budget (default `1536` MiB, excluding Whisper weights and runtime overhead). Workers at budget temporarily decline new transcription jobs, while the 4-hour WAV duration cap remains enforced.
