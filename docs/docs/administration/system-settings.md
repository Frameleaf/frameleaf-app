# System Settings

Administrators configure server-wide options from **Settings** (also reachable via **Administration** in the account menu). Settings are organized into topical sections such as **Editing & playback** and **Server & updates**, written below as **Settings → Section → Page**.

## Draft Workflow and Change History {#saving-changes}

All administration pages share a single editable draft so you can adjust options across multiple pages before applying them together; modified pages display an indicator in the navigation list.

- **Review changes / Save changes:** Inspect a side-by-side summary of every modified setting and commit them in one transaction. Write-only server credentials are handled separately (see [Server Credentials](#server-credentials)).
- **Discard / Reset this page:** **Discard** drops all unsaved edits across every page; **Reset this page** stages default values for the active page inside your draft until you save.
- **Concurrent edits:** If another administrator saves while your draft is open, non-conflicting edits merge onto the newer configuration automatically. Conflicting keys are listed with both values so you can choose whether to keep yours or reload the latest saved state.
- **Browser persistence:** Navigating away with unsaved edits prompts before discarding. Refreshing the tab restores draft fields while excluding passwords, keys, and credentialed URLs, which are never written to browser storage.
- **JSON export/import:** **Export as JSON** and **Copy to clipboard** omit all secrets and keys. **Import from JSON** loads settings into your draft for review, flagging unrecognized keys and ignoring any embedded credentials.
- **Change history:** Stores the latest 50 configuration saves (including credential replacements and removals) on the server, showing administrator identity, timestamp, and before/after values with secrets redacted.
- **Immediate server actions:** Operations such as sending a test email or unlinking OAuth accounts execute immediately (sending a test email also persists email settings alone).

## Server Credentials {#server-credentials}

Sensitive secrets—such as the OAuth client secret and SMTP password—are **write-only**. The interface displays only **Stored** or **Not set** rather than revealing secret values:

- **Replace credential:** Opens a dedicated single-field prompt that validates and saves the secret directly (for example, verifying SMTP connectivity), then clears the input on close.
- **Clear:** Deletes the stored secret after confirmation.
- **Isolation from drafts/exports:** General saves, clipboard copies, JSON exports, and JSON imports never transmit or overwrite stored credentials.
- **Testing SMTP:** **Send test email** uses the stored SMTP password as long as the host, port, username, and TLS settings match the currently saved configuration.
- **Automatic secret clearing on endpoint change:** Changing the SMTP host or username clears the saved SMTP password; changing the OAuth issuer URL clears the saved OAuth client secret. If email delivery is active and the new mail server requires authentication, turn email off, save the new host details, replace the password, and re-enable email.
- **Audit logging:** Credential replacements and removals are logged by credential name and acting administrator—never by secret value.

Automation can inspect stored credential status via `GET /api/admin/config/credentials` and rotate or clear individual secrets using `PUT` or `DELETE /api/admin/config/credentials/{name}`. For compatibility, full-config payloads containing a non-empty secret still update it while empty values preserve the existing secret. When running with a read-only config file, credentials are supplied by that file and cannot be mutated from the UI.

## Authentication Settings {#authentication-settings}

Configure sign-in providers under **Settings → Access & security → Sign-in methods**.

### OAuth / OpenID Connect {#oauth-authentication}

See the dedicated [OAuth Authentication](/administration/oauth) guide for provider configuration, verified email rules, and mobile redirect URIs.

### Password Sign-In {#password-authentication}

Disabling password authentication blocks email/password sign-in for _every_ user, including administrators. If [OAuth](/administration/oauth) is also disabled, nobody will be able to sign in until an auth method is restored. Existing browser/app sessions remain valid until expiry.

:::tip Recovering lockout via CLI
You can re-enable password sign-in at any time using `frameleaf-admin enable-password-login`—see [Server Commands](/administration/server-commands).
:::

## Image Previews and Thumbnails {#image-settings-thumbnails-and-previews}

Configure derivative image generation under **Settings → Editing & playback → Image previews**.

- **Thumbnails:** Compact images rendered in timeline grids and album cards.
- **Previews:** Higher-resolution images displayed in the full-screen viewer and passed to machine learning inference.

Each ingested asset generates three derivatives: a blurred `thumbhash`, a small WebP/JPEG thumbnail, and a larger JPEG/WebP preview.

- **Thumbnail / Preview format:** Choose between `WebP` (smaller files, higher encode cost) and `JPEG`. See [Adobe's WebP overview](https://www.adobe.com/creativecloud/file-types/image/raster/webp-file.html) for trade-offs.
- **Thumbnail / Preview resolution:** Higher dimensions retain finer detail at the expense of disk space, encode time, and client bandwidth. Lowering preview resolution from `1440p` to `1080p` or `720p` significantly cuts storage overhead.
- **Video thumbnail selection:** For videos, Frameleaf evaluates multiple candidate frames (preferring timestamps at least 30 seconds in for longer clips, and proportional timestamps for short clips), scoring brightness, contrast, and sharpness to skip black, overexposed, or blank frames.
- **Quality (1–100):** Controls compression quality for both thumbnails and previews.
- **Prefer wide gamut:** Encodes wide-gamut images using Display P3 while leaving sRGB photos in sRGB to preserve vibrant colors on modern displays (older browsers may render wide-gamut images inconsistently).
- **Prefer embedded preview:** Uses camera-embedded JPEG previews inside RAW files when present. This often matches in-camera color profiles closely, though resolution and compression vary by camera body.

## Background Job Concurrency {#job-settings}

Tune per-queue concurrency in **Settings → Computers & background work → Background work**. Increasing concurrency raises batch processing throughput on multi-core servers with fast storage, though it does not shorten single-query latency.

Heavy queues—Smart Search, Face Detection, Facial Recognition, and Video Transcoding—consume substantial CPU and I/O; keep concurrency conservative to avoid starving web and mobile requests.

:::danger Respect host CPU limits
Avoid setting thumbnail or transcoding concurrency higher than your physical CPU core count; oversubscription degrades API responsiveness without speeding up overall throughput.
:::

:::info Facial Recognition concurrency
Facial Recognition runs a sequential [DBSCAN](https://www.youtube.com/watch?v=RDZUdRSDOok) clustering pass, so its concurrency is fixed at `1`.
:::

## External Library Scanning {#external-library}

### Filesystem Watching (Experimental) {#library-watching-experimental}

When enabled, Frameleaf subscribes to OS filesystem events to ingest new or modified external-library files immediately without waiting for a full scan. Network mounts (NFS/SMB) generally do not forward kernel watch events reliably.

### Scheduled Scans {#periodic-scanning}

Set a recurring scan cadence under **Settings → Libraries → Folder scanning** using presets or standard cron syntax (see [Crontab Guru](https://crontab.guru/)).

## Logging Level {#logging}

Adjust runtime verbosity under **Settings → Server & updates → Troubleshooting**. The default level is `Log` (`Info`); raise or lower verbosity temporarily when diagnosing issues.

## Machine Learning Settings {#machine-learning-settings}

Individual ML capabilities live under **Settings → Search & intelligence** (**Visual search**, **Faces & identity**, **Descriptions & tags**, **Locked-content detection**), while ML server endpoints live under **Settings → Computers & background work → Computers**. Each feature can be toggled independently.

### ML Endpoints {#url}

The bundled container (`http://frameleaf-machine-learning:3003`) is registered automatically. Add remote GPU workers or customize tokens and concurrency limits under **Details → AI helpers: addresses, access tokens and limits** on the **Computers** page (see [Workers and endpoints](/administration/workers-and-endpoints)).

Each workload executes strictly on the server assigned to it in **Where work runs** without silently failing over to another host. Unassigned workloads default to the first configured URL.

### Smart Search {#smart-search}

Under **Settings → Search & intelligence → Visual search**, choose the [CLIP](https://openai.com/research/clip) embedding model for [Smart Search](/features/searching). Larger models improve recall at higher CPU/RAM cost. Whenever you [change the CLIP model](/FAQ#can-i-use-a-custom-clip-model), re-run Smart Search across all assets so every vector matches the new embedding space.

:::info Model downloads
Internet access is needed only while downloading newly selected model weights. Once cached, Frameleaf runs completely offline unless automatic version checks are enabled.
:::

### Image Descriptions and Tags {#image-descriptions-and-tags}

Configure automated captioning and tagging under **Settings → Search & intelligence → Descriptions & tags** (see [Image Enrichment](/features/image-enrichment)). Existing manual descriptions remain untouched, generated descriptions append at most once, and generated tags deduplicate against existing tags. This pipeline runs independently of CLIP Smart Search.

### NSFW Detection {#nsfw-detection}

Configure safety classification under **Settings → Search & intelligence → Locked-content detection**. Classifications are recorded in a private flag alongside optional visible `nsfw` and reason tags.

Privacy enforcement always relies on the private flag rather than visible searchable tags. When **Hide detected NSFW assets** is active, flagged items are omitted from standard library views, shared links, downloads, and sync responses until the current session unlocks with the locked-folder PIN, while preserving album memberships.

### Duplicate Detection {#duplicate-detection}

Under **Settings → Library care → Duplicates**, adjust **Maximum detection distance** (`0.001`–`0.1`) to tune how closely CLIP embeddings must match to flag likely duplicates. Larger thresholds catch more near-duplicates at the risk of extra false positives.

### Facial Recognition {#facial-recognition}

Manage face detection and clustering parameters under **Settings → Search & intelligence → Faces & identity**:

- **Facial Recognition Model**
- **Min Detection Score**
- **Max Recognition Distance**
- **Min Recognized Faces**

See [Facial Recognition](/features/facial-recognition#detection-pipeline) for tuning guidance.

:::info Re-running jobs after tuning
Adjusting **Min Detection Score**, **Max Recognition Distance**, or **Min Recognized Faces** requires re-running **FACIAL RECOGNITION — ALL**. Switching the **Facial Recognition Model** requires re-running **FACE DETECTION — ALL**.
:::

:::tip Distinguishing identical twins
Slightly lowering **Max Recognition Distance** helps separate very similar faces such as twins.
:::

## Map and Reverse Geocoding {#map--gps-settings}

### Map Themes {#map-settings}

Customize light and dark map tile styles (for example using [OpenMapTiles](https://openmaptiles.org/styles/)) under **Settings → Server & updates → Maps & places**.

### Reverse Geocoding {#reverse-geocoding-settings}

Frameleaf resolves GPS coordinates to city, region, and country names offline using bundled [GeoNames](https://www.geonames.org/) data—see [Reverse Geocoding](/features/reverse-geocoding).

## Email Notifications and Templates {#notification-settings}

Configure SMTP delivery and customize email copy under **Settings → Notifications → Email delivery** (**The emails themselves**). See [Email Notifications](/administration/email-notification) for full details.

## Server Identity and Discovery {#server-settings}

### Public Server URL {#public-server-url}

Set the canonical base URL used in share links, emails, maintenance login links, and OAuth callbacks under **Frameleaf Cloud → Remote access → Public server URL** (omit any trailing slash). This setting requires no Frameleaf Cloud connection. Without it, emails omit clickable links (see [Links in emails](./email-notification.mdx#links-in-emails)).

### Local Network Discovery {#local-network-discovery}

Enabled by default under **Settings → Server & updates → Server name & welcome** (**Let phones on your Wi-Fi find this server**), local discovery advertises the server over DNS-SD (Bonjour/mDNS) so Frameleaf mobile apps can locate it on the same Wi-Fi without typing an IP address. Turning it off stops LAN broadcasts without affecting direct URLs or authentication.

Advertised DNS-SD record fields:

| Field        | Value                                                                         |
| ------------ | ----------------------------------------------------------------------------- |
| Service type | `_frameleaf._tcp`                                                             |
| Port         | HTTP port from `FRAMELEAF_PORT` (`2283` default) or `FRAMELEAF_LOCAL_URL`     |
| Service name | Configured display name, or `Frameleaf server` when unset                     |
| TXT `id`     | Frameleaf Cloud instance ID when linked, otherwise a stable local server ID   |
| TXT `name`   | Display name matching the service name                                        |
| TXT `scheme` | `http`, or `https` if `FRAMELEAF_LOCAL_URL` specifies `https://`              |
| TXT `setup`  | `needed` until an administrator exists, then `complete`                       |
| TXT `linked` | `true` when linked to Frameleaf Cloud, otherwise `false`                      |
| TXT `cloud`  | `available` when `FRAMELEAF_CLOUD_URL` is configured, otherwise `unavailable` |

`GET /api/server/ping` returns the same unauthenticated identity and setup status fields (`id`, `name`, `setup`, `linked`, `cloud`) so clients can confirm server identity across network transitions without exposing user or library data. Changes re-publish automatically. Note that bridged Docker containers usually cannot broadcast mDNS onto the host LAN unless host networking or the companion discovery container is used, and because the display name is visible to anyone on the LAN, avoid putting personal names in it.

## Setting Up a New Server {#setting-up-a-new-server}

A fresh installation has no administrator and can be claimed from its local network without a setup code—complete onboarding promptly after starting the containers.

- **Local-network restriction:** Setup endpoints reject remote-access requests and accept only private LAN addresses (or requests forwarded by a trusted local proxy setting `X-Forwarded-For`), with per-address rate limiting. For remote VPS installs, tunnel over SSH or whitelist your management subnet in `FRAMELEAF_TRUSTED_LAN_CIDRS`. Setup closes permanently as soon as an administrator exists.
- **Onboarding state:** `GET /api/server/config` exposes `isOnboarded` so clients know whether setup is complete.

Unclaimed servers discovered on Wi-Fi ([Local network discovery](#local-network-discovery)) can be set up in three ways:

- **Link with Frameleaf Cloud:** In the app, tap **Set up**, name the server, and choose **Link to Your Frameleaf Account** via Sign in with Frameleaf. The app passes a single-use link token (`fll_…`) matching `FRAMELEAF_LINK_TOKEN`; the linking Frameleaf account becomes the sole account eligible to create the first administrator on initial sign-in (with no local server password). The web first-run screen offers the same flow first.
- **Create a local password administrator:** Choose **Continue with local account** on the web setup screen, call `POST /api/auth/admin-sign-up` or `POST /api/server/setup/admin`, or use the mobile app on servers without Frameleaf Cloud configured.
- **Join a pre-linked server:** Servers already linked to a Frameleaf account skip setup and sign in directly via Sign in with Frameleaf, creating the administrator on the owner account's first sign-in if none exists yet.

Mobile apps default to Sign in with Frameleaf on cloud-enabled servers, while the web setup page and API still allow creating a local password administrator when desired. **Restore from backup** during first run enforces the same LAN-only, pre-admin gate.

Frameleaf Cloud linking is always optional—you can pre-link headless servers via `FRAMELEAF_LINK_TOKEN` or link an already-configured server later from Settings or the mobile app.

### Login Screen Welcome Message {#welcome-message}

Set an optional banner shown on the sign-in screen to all users under **Settings → Server & updates → Server name & welcome**.

## Storage Template {#storage-template}

Configure folder and filename patterns under **Settings → Storage & originals → Originals & folder structure**. See the [Storage Template](/administration/storage-template) guide for syntax and presets.

## Custom Web Styling {#theme-settings}

Inject custom CSS for all web app users under **Settings → Server & updates → Custom styling**:

```css title="Custom CSS example"
p {
  color: green;
}
```

## Trash Retention {#trash-settings}

Under **Settings → Storage & originals → Trash & retention**, configure how long trashed media is retained before permanent removal (`30` days by default). Disabling the trash makes every deletion immediate and irreversible and is strongly discouraged.

:::tip Permanent delete shortcut
In the photo viewer, press `Shift + Delete` to bypass the trash and permanently delete the current item.
:::

## Account Deletion Retention {#user-settings}

### Delete Delay {#delete-delay}

Set how long deleted accounts stay recoverable under **Settings → Storage & originals → Deleted accounts** (`7` days by default). Accounts marked for deletion in **Settings → Users** are purged permanently by the midnight cleanup job once their retention window expires.

## Automatic Update Checks {#version-check}

Configure release notifications under **Settings → Server & updates → Updates**. When enabled, Frameleaf queries `https://api.frameleaf.cloud/v1/releases/latest` daily (default) or weekly (**Check frequency**) and notifies administrators when a newer release exists. If that feed is unreachable, Frameleaf falls back to GitHub Releases (`https://api.github.com/repos/Frameleaf/frameleaf-app/releases`) and reads `frameleaf-v<version>-<n>` tags. No library metadata or instance identifiers are sent, and this check only notifies; it never installs an update. Frameleaf Manager on Docker has its own automatic updates, on by default: it looks for a newer release every 6 hours, counted from when Manager started, and installs it after a database checkpoint. Turn that off in Manager, not here. Choose **Stable** (`stable`) or **Beta** (`beta`) under **Update channel**, or disable checks completely while still retaining manual **Check for updates** in **About Frameleaf**.

## Video Transcoding Settings {#video-transcoding-settings}

Tune video playback copy generation under **Settings → Editing & playback → Video playback copies**. For deeper encoder details, consult FFmpeg's guides for [H.264](https://trac.ffmpeg.org/wiki/Encode/H.264), [HEVC](https://trac.ffmpeg.org/wiki/Encode/H.265), and [VP9](https://trac.ffmpeg.org/wiki/Encode/VP9).

Stream selection follows the active [Transcode Policy](#ffmpeg.transcode); streams that do not require conversion are copied untouched, and config-file keys appear in parentheses below.

### Accepted Containers (`ffmpeg.acceptedContainers`) {#ffmpeg.acceptedContainers}

Videos packaged in containers outside this list are remuxed into MP4 even when their audio and video streams need no re-encoding. Default accepted containers: `mov`, `ogg`, and `webm`.

### Encoder Preset (`ffmpeg.preset`) {#ffmpeg.preset}

Controls compression effort versus encode speed using [H.264 preset names](https://trac.ffmpeg.org/wiki/Encode/H.264#Preset) translated automatically for other encoders. Default: `ultrafast`.

### Target Audio Codec (`ffmpeg.targetAudioCodec`) {#ffmpeg.targetAudioCodec}

Codec applied when audio streams require transcoding: `mp3`, `aac` (default), or `opus`.

### Target Video Codec (`ffmpeg.targetVideoCodec`) {#ffmpeg.targetVideoCodec}

Codec applied when video streams require transcoding: `h264` (default), `hevc`, `vp9`, or `av1`.

### Target Resolution (`ffmpeg.targetResolution`) {#ffmpeg.targetResolution}

Maximum longest-edge dimension (in pixels) when scaling down transcoded video streams while keeping aspect ratio. Videos are never upscaled. Default: `1080`.

### Transcode Policy (`ffmpeg.transcode`) {#ffmpeg.transcode}

Evaluated independently for video and audio streams—for example, a video stream can be re-encoded while an already-compatible audio track is stream-copied. If neither stream requires transcoding and the container is accepted, no playback copy is written. Default policy: `required`.

#### Transcode All Videos (`all`) {#ffmpeg.transcode-all}

Always creates a standardized playback copy for every video for uniform client compatibility.

#### Disable Video Transcoding (`disabled`) {#ffmpeg.transcode-disabled}

Never generates transcoded copies. Saves CPU and storage, though unsupported codecs or high-bitrate streams may fail to play smoothly in browsers.

#### Only Incompatible Formats (`required`) {#ffmpeg.transcode-required}

Transcodes a video stream if any of these apply:

- The source is HDR.
- Its pixel format is not `yuv420p`.
- Its codec is absent from `acceptedVideoCodecs`.

Transcodes audio when its codec is absent from `acceptedAudioCodecs`.

#### Incompatible or Above Max Bitrate (`bitrate`) {#ffmpeg.transcode-bitrate}

Applies all `required` rules and also transcodes video streams exceeding `maxBitrate`.

#### Incompatible or Above Target Resolution (`optimal`) {#ffmpeg.transcode-optimal}

Applies all `required` rules and also transcodes video streams whose horizontal **and** vertical dimensions exceed [`targetResolution`](#ffmpeg.targetResolution).
