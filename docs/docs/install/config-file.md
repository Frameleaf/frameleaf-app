---
sidebar_position: 100
title: Config File
---

# Declarative Configuration File

Instead of editing server settings through the web UI, you can manage Frameleaf declaratively with a JSON or YAML configuration file pointed to by `FRAMELEAF_CONFIG_FILE`.

:::note[Web UI becomes read-only]
Your file does not need to enumerate every key below, but setting `FRAMELEAF_CONFIG_FILE` locks all system settings in the web UI so configuration stays single-source-of-truth.
:::

## How file activation and hot reloads work

Frameleaf tracks the active file configuration using an immutable **activated epoch**. Simply editing the mounted file on disk does not alter already-running processes until you either restart or trigger an explicit reload.

### Restart activation

- **Valid file** — the server boots with the updated configuration and logs `The config file changed since it was last used`.
- **Missing, unreadable, or invalid file** — the server boots using the last successfully activated configuration, keeps settings read-only, and logs an error starting with `The config file in FRAMELEAF_CONFIG_FILE cannot be used`. Fix the file and restart to apply your changes.

Startup validation checks syntax and schema values without probing external services; live reloads additionally run the same connectivity checks as saving in the web UI (such as testing SMTP credentials).

### Live reload without restarting

An authenticated administrator session (never an API key or shared link) can reload the mounted config file on the fly:

1. Query `GET /api/system-config/config-file/activation` to obtain the current epoch.
2. Send `POST /api/system-config/config-file/reload` with body `{ "expectedEpoch": <epoch> }`.

Neither endpoint accepts arbitrary paths, inline contents, credentials, or environment overrides—the server reads its configured `FRAMELEAF_CONFIG_FILE`, validates the full candidate, and commits a new epoch only when `expectedEpoch` still matches.

- A stale epoch responds with HTTP `409` (re-read the activation endpoint before retrying).
- Invalid or unreachable files leave the current epoch untouched.
- If the new epoch commits but worker notification fails, the server returns HTTP `503` with `effective_config_activated_notification_pending`; the committed epoch remains authoritative—re-read the activation endpoint to reconcile before retrying. Responses are private and must not be cached.

Every server and worker container must share the exact same `FRAMELEAF_CONFIG_FILE` path and contents. Processes that already captured an epoch keep using their validated snapshot, while newly spawned processes or CLI tools refuse mismatched or missing files until a restart or reload reconciles them.

## Switching between web settings and a config file

Configuration ownership transitions only at server startup:

- **Enabling `FRAMELEAF_CONFIG_FILE` on a DB-configured server** — validates the file at boot, records a new file epoch, logs `Settings now come from the config file`, and marks web settings read-only. If the file is missing or invalid on that first boot, the server falls back to database settings (still read-only) and logs `FRAMELEAF_CONFIG_FILE is set, but the server cannot switch to the config file`.
- **Removing `FRAMELEAF_CONFIG_FILE`** — records a new database epoch, logs `FRAMELEAF_CONFIG_FILE is no longer set`, and re-enables editing in the web UI. Because every file activation copies the validated configuration (including passwords and keys) into PostgreSQL, the web UI starts from the last activated file values (replacing pre-file UI settings). If your file was last activated on an older release that did not copy settings to PostgreSQL, review **Settings** after switching back.

### Special guard after a Buddy Backup recovery

Buddy Backup recovery can override machine-learning settings so a recovered server does not talk to the previous server's ML endpoints. Restarts will not silently undo those recovered settings:

- Editing ML settings in the config file and restarting causes the server to stay on the previous activated settings and log why. Restore the previous ML entries to restart cleanly, then update ML settings while running via the reload endpoint above.
- If the database copy no longer preserves the recovered ML settings, removing `FRAMELEAF_CONFIG_FILE` or breaking the file halts startup with an explanatory log; restore `FRAMELEAF_CONFIG_FILE` or the last valid file and restart.

## Step 1: create your configuration file

Create either a JSON file (such as `frameleaf-config.json`) or YAML file (`frameleaf-config.yaml`) in a folder mounted into the container.

:::tip[Export your current configuration]
Open **Settings → Server & updates → Copy settings** and select **Copy as text** or **Save to a file** to export your active settings (with secrets redacted) as a ready-to-edit baseline.
:::

<details>
<summary>Default configuration reference (YAML equivalent; JSON uses identical keys)</summary>

```yaml
backup:
  database:
    cronExpression: '0 02 * * *'
    enabled: true
    keepLastAmount: 14
  schedule:
    cronExpression: ''

ffmpeg:
  accel: disabled
  accelDecode: true
  softwareFallback: []
  acceptedAudioCodecs: [aac, mp3, opus]
  acceptedContainers: [mov, ogg, webm]
  acceptedVideoCodecs: [h264]
  bframes: -1
  cqMode: auto
  crf: 23
  gopSize: 0
  maxBitrate: '0'
  preferredHwDevice: auto
  preset: ultrafast
  refs: 0
  targetAudioCodec: aac
  targetResolution: '1080'
  targetVideoCodec: h264
  temporalAQ: false
  threads: 0
  tonemap: hable
  transcode: required
  twoPass: false

image:
  colorspace: p3
  extractEmbedded: false
  fullsize: { enabled: false, format: jpeg, quality: 80 }
  preview: { format: jpeg, quality: 80, size: 1440 }
  thumbnail: { format: webp, quality: 80, size: 250 }

job:
  backgroundTask: { concurrency: 5 }
  faceDetection: { concurrency: 2 }
  library: { concurrency: 5 }
  metadataExtraction: { concurrency: 5 }
  migration: { concurrency: 5 }
  notifications: { concurrency: 5 }
  ocr: { concurrency: 1 }
  search: { concurrency: 5 }
  sidecar: { concurrency: 5 }
  smartSearch: { concurrency: 2 }
  thumbnailGeneration: { concurrency: 3 }
  videoConversion: { concurrency: 1 }

library:
  scan: { cronExpression: '0 0 * * *', enabled: true }
  watch: { enabled: false }

logging:
  enabled: true
  level: log

machineLearning:
  enabled: true
  urls: ['http://frameleaf-machine-learning:3003']
  availabilityChecks: { enabled: true, interval: 30000, timeout: 2000 }
  clip: { enabled: true, modelName: 'ViT-B-16-SigLIP-384__webli' }
  duplicateDetection: { enabled: true, maxDistance: 0.01 }
  facialRecognition:
    enabled: true
    maxDistance: 0.5
    minFaces: 3
    minScore: 0.7
    modelName: buffalo_l
  ocr:
    documentFields: false
    enabled: true
    maxResolution: 736
    minDetectionScore: 0.5
    minRecognitionScore: 0.8
    modelName: PP-OCRv5_mobile

map:
  enabled: true
  lightStyle: 'https://tiles.frameleaf.cloud/v1/style/light.json'
  darkStyle: 'https://tiles.frameleaf.cloud/v1/style/dark.json'

metadata:
  faces: { import: false }

newVersionCheck:
  enabled: false
  channel: stable

nightlyTasks:
  clusterNewFaces: true
  databaseCleanup: true
  days: [0, 1, 2, 3, 4, 5, 6]
  emptyTrash: true
  generateMemories: true
  missingThumbnails: true
  startTime: '00:00'
  stopTime: '06:00'
  syncQuotaUsage: true
  weeklyDay: 0
  steps:
    cleanup: nightly
    fileChecks: nightly
    folders: nightly
    icloud: nightly

notifications:
  smtp:
    enabled: false
    from: ''
    replyTo: ''
    transport:
      host: ''
      port: 587
      secure: false
      ignoreCert: false
      username: ''
      password: ''

oauth:
  enabled: false
  autoLaunch: false
  autoRegister: true
  buttonText: 'Sign in with your provider'
  issuerUrl: ''
  endSessionEndpoint: ''
  clientId: ''
  clientSecret: ''
  scope: 'openid email profile'
  signingAlgorithm: RS256
  profileSigningAlgorithm: none
  tokenEndpointAuthMethod: client_secret_post
  roleClaim: frameleaf_role
  storageLabelClaim: preferred_username
  storageQuotaClaim: frameleaf_quota
  defaultStorageQuota: null
  mobileOverrideEnabled: false
  mobileRedirectUri: ''
  timeout: 30000

passwordLogin:
  enabled: true

reverseGeocoding:
  enabled: true

server:
  externalDomain: ''
  loginPageMessage: ''
  publicUsers: true

storageTemplate:
  enabled: false
  hashVerificationEnabled: true
  template: '{{y}}/{{y}}-{{MM}}-{{dd}}/{{filename}}'

storageWarning:
  percent: 90

templates:
  email:
    albumInviteTemplate: ''
    albumUpdateTemplate: ''
    welcomeTemplate: ''

theme:
  customCss: ''
  customCssEnabled: true

trash:
  enabled: true
  days: 30

user:
  deleteDelay: 7
```

</details>

## Step 2: mount the file and set `FRAMELEAF_CONFIG_FILE`

Set `FRAMELEAF_CONFIG_FILE` in `.env` to the **in-container** path where you mount the file (unlike `UPLOAD_LOCATION` and `DB_DATA_LOCATION`, which are host paths). Mount the exact same file into any separate `microservices` worker containers as well. See [Environment Variables](/install/environment-variables.md).

```yaml title="docker-compose.yml"
services:
  frameleaf-server:
    volumes:
      - ./frameleaf-config.json:${FRAMELEAF_CONFIG_FILE}:ro
```
