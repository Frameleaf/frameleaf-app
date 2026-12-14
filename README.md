<p align="center">
  <a href="https://frameleaf.app">
    <img src="https://frameleaf.app/og.png" alt="Frameleaf — Your photos. Your server. Everywhere." width="100%">
  </a>
</p>

<h1 align="center">Frameleaf</h1>

<p align="center">
  <strong>Your photos. Your server. Everywhere.</strong><br>
  A self-hosted photo and video library: bring a lifetime of photos home, find any moment, edit it, and enjoy it on your phone, in any browser and on the TV.
</p>

<p align="center">
  <a href="https://apps.apple.com/us/app/frameleaf/id6821111014"><img src="https://frameleaf.app/badges/app-store-black.svg" alt="Download on the App Store" height="44"></a>
  &nbsp;
  <a href="https://play.google.com/store/apps/details?id=app.frameleaf.android"><img src="https://frameleaf.app/badges/google-play.png" alt="Get it on Google Play" height="44"></a>
</p>

<p align="center">
  <a href="https://frameleaf.app">Website</a> ·
  <a href="https://frameleaf.app/help/">Help Center</a> ·
  <a href="https://frameleaf.app/docs/start/introduction/">Docs</a> ·
  <a href="https://frameleaf.app/docs/start/install/">Install</a> ·
  <a href="https://frameleaf.app/platform/">Features</a> ·
  <a href="https://frameleaf.app/demo/">Demo</a> ·
  <a href="https://frameleaf.app/ask/">Ask Frameleaf</a> ·
  <a href="https://frameleaf.app/docs/help/faq/">FAQ</a>
</p>

---

> [!WARNING]
> **Frameleaf is in BETA testing and under heavy development.** Expect bugs, breaking changes and incomplete features. Keep independent backups of your photos and videos, and don't rely on Frameleaf as the only copy of your library.

<p align="center">
  <img src="https://frameleaf.app/web/library-grid.webp" alt="Frameleaf library timeline in the web app" width="100%">
</p>

## What's new in Frameleaf

*December 2026, up to [Frameleaf 1.3.10](https://github.com/Frameleaf/frameleaf-app/releases/tag/frameleaf-v1.3.10).* The biggest additions since November. Release by release, see the [release notes](https://github.com/Frameleaf/frameleaf-app/releases).

### Back up your whole server with Frameleaf Manager

**[Server Backup](https://frameleaf.app/docs/cloud/server-backup/)** protects more than your photos. Frameleaf Manager backs up the whole server — Manager's recovery points and settings, your photo library's backup keys, and any other folders you choose, such as documents, appdata and family shares — to Frameleaf Cloud on a schedule, with a speed limit and a time window. Everything is encrypted on your server before it leaves, and only you hold the key.

If a server is lost, a replacement restores everything at once from a list of what was protected, as it was on any kept date, or just the files you pick. A recovery kit and an optional locked copy of the recovery key in Frameleaf Cloud get the new server going, and it picks up the old server's backup settings. Server Backup is an early preview: it uses your server's existing licence, is off until you turn it on, and shows on every Docker install, Unraid, TrueNAS and HexOS included. Manager can also [go back](https://frameleaf.app/docs/admin/manager/) to the version before the last update, database and all.

<table>
  <tr>
    <td width="50%"><a href="https://frameleaf.app/docs/cloud/server-backup/"><img src="https://frameleaf.app/shots/docs/server-backup-overview-2026-11.jpg" alt="Server Backup in Frameleaf Manager, showing last night's backup and the protected folders"></a><br><sub><b>Server Backup</b> — Manager, its settings, your library's keys and your other folders, every night</sub></td>
    <td width="50%"><a href="https://frameleaf.app/docs/cloud/server-backup/"><img src="https://frameleaf.app/shots/docs/server-backup-restore-server-2026-11.jpg" alt="Restoring a server from Server Backup, choosing a date and what to restore"></a><br><sub><b>Restore this server</b> — pick a date, then everything or just what you need</sub></td>
  </tr>
</table>

### Generate in the photo editor

Describe a change in a few words, extend the frame to a new shape, change the light or swap the sky, or bring a person, pet or thing in from another photo. It runs on your own server, or on Frameleaf Cloud with a price you confirm first. Each try is a new version beside the untouched original, and a Redact pen hides faces, number plates and text. [Docs](https://frameleaf.app/docs/using/editing/#generate)

<table>
  <tr>
    <td width="50%"><a href="https://frameleaf.app/docs/using/editing/#generate"><img src="https://frameleaf.app/web/editor-generate-describe.webp" alt="The Generate panel in the photo editor, describing a change in a few words"></a><br><sub><b>Describe</b> — "make it warmer, like late afternoon"</sub></td>
    <td width="50%"><a href="https://frameleaf.app/docs/using/editing/#generate"><img src="https://frameleaf.app/web/editor-generate-move.webp" alt="Move in, bringing a dog from another photo onto a hiking trail"></a><br><sub><b>Move in</b> — bring someone in from another photo, blended to match</sub></td>
  </tr>
</table>

### Also new


<table>
  <tr>
    <td width="50%"><a href="https://frameleaf.app/docs/using/family-archive/"><img src="https://frameleaf.app/shots/docs/family-archive-split-2026-11.jpg" alt="Splitting a flatbed scan into four separate photos"></a><br><sub><b>Family archive</b> — split a flatbed scan into photos, keep the back of a print, date to a decade, build the family tree, repair and colourise</sub></td>
    <td width="50%"><a href="https://frameleaf.app/docs/using/sharing/"><img src="https://frameleaf.app/web/partner-library.webp" alt="People and sharing settings with a partner library"></a><br><sub><b>Partner sharing and Linked Households</b> — share only chosen albums, people, folders or dates, and share spaces with another Frameleaf household</sub></td>
  </tr>
  <tr>
    <td width="50%"><a href="https://frameleaf.app/docs/using/albums/"><img src="https://frameleaf.app/web/albums.webp" alt="The Albums page with collections"></a><br><sub><b>Albums</b> — one Albums page with Group by, Pinned and Recent in the sidebar, folder albums, your own order and text cards</sub></td>
    <td width="50%"><a href="https://frameleaf.app/docs/using/clients-contracts/"><img src="https://frameleaf.app/shots/docs/clients-contracts-sign-2026-11.png" alt="A client signing a portrait session agreement online"></a><br><sub><b>Clients: contracts, invoices and bookings</b> — signed online, paid online, booked from your studio website</sub></td>
  </tr>
</table>

- **[Automations](https://frameleaf.app/docs/admin/workflows/)** have their own page: pick when one runs, which photos and what to do, with a live count of matching photos. Start from a template, branch with If / otherwise, trigger on a named face, a favourite or an album add, and act on edits, sharing, messages, Boards and Cloud backup.
- **Household accounts** — household groups that share albums and spaces together, child and guest accounts with guardians, quotas and end dates, and a Legacy contact with a waiting period. A **Family feed** follows new shared photos, comments and reactions, and **upload-only links** let guests add photos with an expiry and a limit.
- **Burst stacks** — bursts and quick retakes stack themselves, with the best frame on top.
- **iCloud Photos** brings albums inside folders, album order and covers, Shared Albums, and each photo's captions, keywords, ratings and location.
- **Add to my library** saves photos from a shared album, space or link into your own library, and Favorites has Yours and Shared with you.
- **Run under a sub-path** such as `example.com/photos` behind a [reverse proxy](https://frameleaf.app/docs/admin/reverse-proxy/).
- **[Bring video projects into Studio](https://frameleaf.app/docs/studio/import-from-another-editor/)** from Premiere Pro, DaVinci Resolve, Final Cut Pro, Avid, OpenTimelineIO and EDL, and send them back out. Studio also has a new layout with Basic and Advanced views, sound crossfades, more colour tools and new transitions.
- **[Cloud Backup restores by date and folder](https://frameleaf.app/docs/cloud/cloud-backup/)**, brings back earlier versions of a file, and has a speed limit and set hours.
- **More ways to bring photos in:** Dropbox, Google Drive, OneDrive, WebDAV and Nextcloud folders, [location history](https://frameleaf.app/docs/using/location-history/), Lightroom and darktable edits, and a [Lightroom Classic publish plugin](https://frameleaf.app/docs/using/lightroom/). iCloud Photos syncs large libraries faster and keeps going after a photo it can't download.
- **Pets, one animal at a time** — each cat, dog, bird and horse in a photo is recognised on its own. People can be grouped as Family, Friends and Work, with a date of passing and private notes.
- **Places** — named places, missing locations filled in with Undo, and city and country names in your language.
- **More hardware** — Intel NPUs, NVIDIA GPUs on arm64 servers, DirectML on Windows desktops, and Frameleaf Desktop can make video playback copies and write photo descriptions.
- **Quieter drives** — file checks and nightly scans read each photo once, and finish much sooner on large libraries.

## What is Frameleaf?

Frameleaf runs on your NAS, home server or any Linux machine with Docker. Your originals stay as ordinary files on your own disks, faces and search are worked out on your own hardware, and there's no telemetry. No subscription or cloud account required.

One library, every screen:

- **Server and web app** — the Frameleaf Library and its API (open source, AGPLv3).
- **iPhone and iPad** — native app with backup, a built-in editor, widgets, Siri and Live Activities.
- **iPhone Duo** — fold-aware layouts, Compare, Frame mode and multiple windows.
- **Android** — native app with backup, offline library, editor and Google Cast.
- **Mac, Windows and Linux** — Frameleaf Desktop, which can also help your server with heavy work.
- **Apple TV and Android TV** — browse, play memories as shows, and turn your TV into a photo frame.
- **Frameleaf Cloud** *(optional)* — encrypted remote access, off-site backup and cloud GPU processing.

➡️ Read more in [What is Frameleaf?](https://frameleaf.app/docs/start/introduction/), browse [every feature](https://frameleaf.app/platform/), or [try the demo](https://frameleaf.app/demo/) in your browser.

## Your library

Every photo and video your family has taken, in one place that stays fast at any size.

- **Library & timeline** — years, months and days as cover cards; albums, folders, stacks, tags, RAW, Live and Motion Photos. [Docs](https://frameleaf.app/docs/using/library/)
- **Three layouts** — Timeline, a dense Browse grid, and Work for culling a shoot with stars and rejects.
- **Best photos** — your sharpest, best-exposed shots, scored privately on your server.
- **Burst stacks** — bursts and quick retakes stack themselves, with the best frame on top.
- **Change hundreds at once** — dates, places, tags, albums and stacks from one selection bar, a right-click menu, and [keyboard shortcuts](https://frameleaf.app/docs/using/library/#keyboard-shortcuts) for everything.
- **Tags** — nested, coloured, and browsable as cards on their own page. [Docs](https://frameleaf.app/docs/using/tags/)
- **Video that scrubs** — preview thumbnails on the seek bar, and live seeking as you drag. [Docs](https://frameleaf.app/docs/using/video-previews/)
- **Originals never change** — edits to dates, ratings and places go to the database and XMP sidecars.
- **Bring everything home** — import a Google Photos Takeout, sync iCloud Photos in the background, add folders already on your disks or in Dropbox, Google Drive and OneDrive, [switch from another photo app](https://frameleaf.app/docs/migrate/from-another-library/), or [move a whole library to a new server](https://frameleaf.app/docs/admin/move-to-a-new-server/).

<p align="center">
  <img src="https://frameleaf.app/web/best-photos.webp" alt="Best photos in the web app" width="100%">
</p>

## Find and rediscover

Search the way you remember, and let the library bring old moments back to you.

- **Ask in plain words** — "photos of Alice in Banff last summer" becomes the right filters. [Docs](https://frameleaf.app/docs/using/search/)
- **Text in photos and spoken words** — signs, receipts and screenshots, plus what was said in your videos, played from that moment. [Docs](https://frameleaf.app/docs/using/spoken-words/)
- **People & pets** — faces and pets recognised on your own server. Name someone once and find every moment with them. [Docs](https://frameleaf.app/docs/using/people/)
- **Memories, places & landmarks** — on this day, trips, a world map, named places, and "A day at…" memories for the parks and museums you visited. [Docs](https://frameleaf.app/docs/using/memories/)
- **Family archive** — split scans, keep the backs of prints, date photos to a decade, and record a family tree. [Docs](https://frameleaf.app/docs/using/family-archive/)
- **AI descriptions & smart albums** — optional on-server captions and tags that use the names of people you know, and albums for Travel, Receipts, Pets and more that fill themselves. [Docs](https://frameleaf.app/docs/using/ai-descriptions/)
- **Explore** — familiar faces, favourite places, documents and a few photos worth another look.

<table>
  <tr>
    <td width="50%"><img src="https://frameleaf.app/web/search-palette-typing.webp" alt="Search in plain words"><br><sub><b>Search</b> — describe what you remember</sub></td>
    <td width="50%"><img src="https://frameleaf.app/web/people.webp" alt="People and pets"><br><sub><b>People & pets</b> — recognised on your own hardware</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="https://frameleaf.app/web/explore.webp" alt="Explore"><br><sub><b>Explore</b> — what you forgot you had</sub></td>
    <td width="50%"><img src="https://frameleaf.app/web/places-landmarks.webp" alt="Places with landmarks"><br><sub><b>Places</b> — countries, cities and landmarks</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="https://frameleaf.app/web/memory-player.webp" alt="Memory player"><br><sub><b>Memories</b> — moments resurfaced</sub></td>
    <td width="50%"><img src="https://frameleaf.app/web/ai-descriptions.webp" alt="AI descriptions settings"><br><sub><b>AI descriptions</b> — a caption and tags for every photo and video</sub></td>
  </tr>
</table>

## Create

A photo editor, a video editor and a design workspace, all over the same library.

### Photo editor

Light, colour, crop, masks, looks, RAW development, generative edits and Redact, saved as a new version beside the untouched original — on web, iPhone and Android. RAW photos open in the [RAW editor](https://frameleaf.app/docs/using/raw-develop/). Or [edit in another app](https://frameleaf.app/docs/using/editing/#edit-in-another-app) and bring the results back as versions. [Docs](https://frameleaf.app/docs/using/editing/)

<p align="center">
  <img src="https://frameleaf.app/web/editor-masks.webp" alt="Photo editor with masks" width="100%">
</p>

### Studio

A real video editor inside your photo library. [Make a movie](https://frameleaf.app/docs/studio/make-a-movie/) from an album in one step, or edit on a multitrack timeline: colour wheels and scopes, [edit by transcript](https://frameleaf.app/docs/studio/edit-by-transcript/), word-by-word captions in eleven languages, music written for your film, [stabilising](https://frameleaf.app/docs/studio/stabilise/), [voice clean-up](https://frameleaf.app/docs/studio/clean-up-voice/), [subject cut-out](https://frameleaf.app/docs/studio/cut-out/), restoration for old footage, vertical or square exports that follow faces, and [projects imported from Premiere Pro, DaVinci Resolve and Final Cut Pro](https://frameleaf.app/docs/studio/import-from-another-editor/) — all rendered on your own hardware. [Studio guide](https://frameleaf.app/docs/studio/overview/)

<table>
  <tr>
    <td width="50%"><img src="https://frameleaf.app/studio/edit-timeline-clip-selected.webp" alt="Studio timeline editing"><br><sub><b>Timeline editing</b> — titles, video, camera audio and music on their own tracks</sub></td>
    <td width="50%"><img src="https://frameleaf.app/studio/color-wheels-adjust.webp" alt="Studio colour wheels"><br><sub><b>Colour grading</b> — wheels, curves, LUTs and scopes</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="https://frameleaf.app/studio/edit-by-transcript.webp" alt="Editing by transcript in Studio"><br><sub><b>Edit by transcript</b> — delete the words, Studio cuts the film</sub></td>
    <td width="50%"><img src="https://frameleaf.app/studio/cut-out.webp" alt="Cutting out the subject in Studio"><br><sub><b>Cut out the subject</b> — blur, remove or replace the background</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="https://frameleaf.app/studio/caption-styles.webp" alt="Studio caption styles"><br><sub><b>Captions</b> — every word lights up as it's said</sub></td>
    <td width="50%"><img src="https://frameleaf.app/studio/restore-faithful-compare.webp" alt="Studio restoration"><br><sub><b>Restoration</b> — give old footage another look</sub></td>
  </tr>
</table>

### Boards

A free workspace for references, mood boards and design files, on the same server as your photos. Save images, videos, design files and links; nest collections as deep as you like; find anything by colour, type, shape or source; annotate without touching the file; save from the web with the **Save to Frameleaf** Chrome extension; and import from Eagle. [Boards](https://frameleaf.app/boards/)

<table>
  <tr>
    <td width="50%"><img src="https://frameleaf.app/web/boards.webp" alt="Boards with nested collections"><br><sub><b>Collections</b> — as deep as the project</sub></td>
    <td width="50%"><img src="https://frameleaf.app/web/boards-annotate.webp?v=2026-12-12b" alt="Annotating a design in Boards"><br><sub><b>Annotations</b> — drawn over the picture, not into it</sub></td>
  </tr>
</table>

### Clients

For photography studios: take bookings from your website, send contracts that clients sign online and invoices they pay online, bring shoots into projects, cull and develop RAW files, proof with clients in branded, password-protected galleries, and deliver the exact version they approved — then publish a portfolio website. [Frameleaf for photographers](https://frameleaf.app/photographers/) · [Clients guide](https://frameleaf.app/docs/using/clients/)

<table>
  <tr>
    <td width="50%"><img src="https://frameleaf.app/pro/projects.webp" alt="Client projects overview"><br><sub><b>Projects</b> — every shoot and its next step</sub></td>
    <td width="50%"><img src="https://frameleaf.app/pro/client.webp" alt="A password-protected client gallery"><br><sub><b>Proofing</b> — favourites and notes from your client</sub></td>
  </tr>
</table>

## Share with the people who were there

Give each person their own library, then share exactly as much as you mean to.

- **Partner sharing** — see each other's photos in your own timeline, or share only chosen albums, people, folders or dates. [Docs](https://frameleaf.app/docs/using/sharing/)
- **Linked Households** — link with another Frameleaf household, share spaces, keep your own copies, and comment across homes. [Docs](https://frameleaf.app/docs/using/linked-households/)
- **Albums & shared spaces** — nested albums with custom icons, and shared spaces with roles. [Docs](https://frameleaf.app/docs/using/albums/)
- **Links** — with passwords, expiry and download control.
- **A library for everyone** — separate accounts with their own albums, favourites and storage limits; family copies of the same file are stored once.
- **Household accounts** — groups, child and guest accounts with guardians, a Family feed of what's new, upload-only links for guests, and a Legacy contact.
- **Casting** — Google Cast from web and Android, and Play on TV from iPhone or Android to Apple TV and Android TV. [Docs](https://frameleaf.app/docs/using/casting/)

## Keep it safe and tidy

Photos are a forty-year project. Frameleaf looks after the files and the people in them.

- **Library Care** — review photo and video duplicates side by side (preferring RAW, then HEIC, over a re-encoded JPG), and find, check and relink missing or damaged originals with evidence before anything changes. [Docs](https://frameleaf.app/docs/using/library-care/)
- **Date & Time Doctor** — finds photos in the wrong place on the timeline and fixes them a group at a time, with Undo for 30 days. [Docs](https://frameleaf.app/docs/using/date-and-time-doctor/)
- **Tidy up** — clutter such as memes, receipts and screenshots is suggested for the Archive; nothing is deleted. [Docs](https://frameleaf.app/docs/using/tidy-up/)
- **Locked content** — lock sensitive photos behind your PIN, with rules by tag or person, and optional [encryption](https://frameleaf.app/docs/using/locked-encryption/). [Docs](https://frameleaf.app/docs/using/private-content/)
- **Safe sign-in** — passkeys, [two-step sign-in](https://frameleaf.app/docs/using/two-step-sign-in/), and an [account activity](https://frameleaf.app/docs/using/account-activity/) page that shows every sign-in and change.
- **Backup** — encrypted off-site Cloud backup you can restore by date and folder, Buddy backup to a friend's server, and automatic database backups with a guided restore. [Docs](https://frameleaf.app/docs/admin/backup-and-restore/)
- **Server Backup** — Frameleaf Manager backs up the whole server, not just your photos, and restores it on a new machine. [Docs](https://frameleaf.app/docs/cloud/server-backup/)
- **A patient trash** — deleted items wait 30 days, and come back with their albums and tags.

<table>
  <tr>
    <td width="50%"><img src="https://frameleaf.app/web/duplicates-triage.webp" alt="Duplicate review"><br><sub><b>Duplicate review</b> — side by side, best copy suggested</sub></td>
    <td width="50%"><img src="https://frameleaf.app/web/backup-cloud.webp" alt="Cloud backup settings"><br><sub><b>Backups</b> — local, Cloud and Buddy backup</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="https://frameleaf.app/shots/docs/library-care-2026-12.jpg" alt="The Library care page"><br><sub><b>Library care</b> — file checks, things to fix, tidy up and duplicates in one place</sub></td>
    <td width="50%"><img src="https://frameleaf.app/shots/docs/date-and-time-doctor-2026-12.jpg" alt="Date and Time Doctor"><br><sub><b>Date & Time Doctor</b> — the old time crossed out, the right one below</sub></td>
  </tr>
</table>

## Run it your way

A server that looks after itself, with settings written for people, not operators.

- **Command Center** — health, storage, jobs, users and library analytics in one place. [Docs](https://frameleaf.app/docs/admin/command-center/)
- **Where work runs** — share heavy work with the desktops in your home, then Frameleaf Cloud GPU when you choose. You set the order. [Docs](https://frameleaf.app/docs/admin/workers/)
- **Quiet daytime, busy nights** — heavy work waits for the overnight schedule so browsing stays fast; new uploads are always processed first. [Docs](https://frameleaf.app/docs/admin/jobs/)
- **Connected apps** — let an AI assistant or Home Assistant into your library, each with its own limits, and see what it did. [Docs](https://frameleaf.app/docs/admin/connected-apps/)
- **Automations** — when it runs, which photos and what to do, with templates, branches and a live count of matching photos. [Docs](https://frameleaf.app/docs/admin/workflows/)
- **Hardware acceleration** — for AI and video, with a CPU fallback.
- **In-app help** — help for the screen you're on, and [Ask Frameleaf](https://frameleaf.app/docs/help/ask-frameleaf/) for anything else.

<table>
  <tr>
    <td width="50%"><img src="https://frameleaf.app/web/command-center.webp" alt="Command Center"><br><sub><b>Command Center</b> — your server at a glance</sub></td>
    <td width="50%"><img src="https://frameleaf.app/web/where-work-runs.webp" alt="Where work runs"><br><sub><b>Where work runs</b> — this server, home computers, then Cloud</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="https://frameleaf.app/shots/docs/background-work-2026-12.jpg" alt="The Background work page"><br><sub><b>Background work</b> — pace, overnight work and each feature's state</sub></td>
    <td width="50%"><img src="https://frameleaf.app/shots/docs/activity-log-2026-12.jpg" alt="The Activity log for administrators"><br><sub><b>Activity log</b> — sign-ins, sharing and connected apps for every account</sub></td>
  </tr>
</table>

## Apps

### iPhone, iPad and Android

Back up your camera roll to your own server, check every photo arrived safely, free up space, and carry your whole library with you — at home, away or offline. Sign in with Frameleaf, find servers on your Wi-Fi automatically, or set up a brand-new server straight from your phone.

<p align="center">
  <img src="https://frameleaf.app/shots/ios-library-months.webp" alt="Years and months on iPhone" width="24%">
  <img src="https://frameleaf.app/shots/ios-search-results.webp" alt="Search on iPhone" width="24%">
  <img src="https://frameleaf.app/shots/ios-editor-masks.webp" alt="Editor on iPhone" width="24%">
  <img src="https://frameleaf.app/shots/ios-backup-center.webp" alt="Backup on iPhone" width="24%">
</p>
<p align="center">
  <img src="https://frameleaf.app/shots/and-library-all.webp" alt="Library on Android" width="24%">
  <img src="https://frameleaf.app/shots/and-memories.webp" alt="Memories on Android" width="24%">
  <img src="https://frameleaf.app/shots/and-editor-adjust.webp" alt="Editor on Android" width="24%">
  <img src="https://frameleaf.app/shots/ios-memories.webp" alt="Memories on iPhone" width="24%">
</p>

[iPhone and iPad](https://frameleaf.app/docs/apps/iphone/) (iOS 26+) · [Android](https://frameleaf.app/docs/apps/android/) (Android 11+)

### iPhone Duo

Frameleaf reads the fold and lays your library out around it: open it like a book to see a photo beside the grid or compare two photos, prop it up to edit, turn any album into a desk photo frame with **Frame**, and drag photos between two windows.

<table>
  <tr>
    <td width="50%"><img src="https://frameleaf.app/duo/library-apple.webp" alt="Library beside a photo on the open iPhone Duo"><br><sub><b>Library</b> — grid and photo side by side</sub></td>
    <td width="50%"><img src="https://frameleaf.app/duo/editor-apple.webp" alt="Editor on iPhone Duo"><br><sub><b>Editor</b> — photo above the fold, controls below</sub></td>
  </tr>
</table>

[iPhone Duo and wide windows](https://frameleaf.app/docs/apps/iphone-duo/)

### Apple TV

Your memories on the biggest screen in the house. Browse Home, Memories, Places, Albums, People and Search from the couch, play memories as shows with title cards and music, or leave a slideshow running as a photo frame. Pick something on your iPhone and choose **Play on Apple TV**.

<table>
  <tr>
    <td width="50%"><img src="https://frameleaf.app/tv/home.webp" alt="Frameleaf Home on Apple TV"><br><sub><b>Home</b> — favourites, best photos, memories and places</sub></td>
    <td width="50%"><img src="https://frameleaf.app/tv/memory-show.webp" alt="A memory playing as a show on Apple TV"><br><sub><b>Memories</b> — played as shows</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="https://frameleaf.app/tv/person.webp" alt="A person's page on Apple TV"><br><sub><b>People</b> — everyone, on the big screen</sub></td>
    <td width="50%"><img src="https://frameleaf.app/tv/slideshow.webp" alt="Slideshow on Apple TV"><br><sub><b>Slideshow</b> — your TV as a photo frame</sub></td>
  </tr>
</table>

[Apple TV](https://frameleaf.app/docs/apps/apple-tv/) (tvOS 26+, uses Frameleaf Cloud remote access)

### Android TV

The same couch experience on Android TV and Google TV. Sign in by scanning a code with your phone, browse from the side rail, play memories as shows with music, or leave a slideshow running with the clock. Frameleaf shows up as a channel on the home screen, and **Play on TV** works from both iPhone and Android.

<table>
  <tr>
    <td width="50%"><img src=".github/readme/android-tv/home.webp" alt="Frameleaf Home on Android TV"><br><sub><b>Home</b> — favourites, best photos, memories and places</sub></td>
    <td width="50%"><img src=".github/readme/android-tv/memories.webp" alt="Memories on Android TV"><br><sub><b>Memories</b> — on this day, trips and years in review</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src=".github/readme/android-tv/people.webp" alt="People on Android TV"><br><sub><b>People</b> — everyone, and every pet, on the big screen</sub></td>
    <td width="50%"><img src=".github/readme/android-tv/slideshow.webp" alt="Slideshow on Android TV"><br><sub><b>Slideshow</b> — your TV as a photo frame</sub></td>
  </tr>
</table>

[Android TV](https://frameleaf.app/apps/android-tv/) (Android TV 11+), uses Frameleaf Cloud sign-in and connects to your server at home first, then directly or through Frameleaf Cloud remote access.

## Get started

1. **Check the [requirements](https://frameleaf.app/docs/start/requirements/)** — Linux with Docker and Docker Compose v2. Not sure what your GPU can run? [Ask Frameleaf](https://frameleaf.app/ask/) or see [Choose processing for your hardware](https://frameleaf.app/docs/help/choose-processing/).
2. **Install** with one of:
   - [**Frameleaf Manager**](https://frameleaf.app/docs/start/install/) — guided install and upgrades (recommended).
   - [**Docker Compose**](https://frameleaf.app/docs/start/manual-install/) — for experienced administrators.
   - **NAS apps** — [Unraid](https://frameleaf.app/docs/nas/unraid/), [Synology](https://frameleaf.app/docs/nas/synology/), [TrueNAS](https://frameleaf.app/docs/nas/truenas/) and [HexOS](https://frameleaf.app/docs/nas/hexos/).
3. **Open** `http://<server-ip>:2283`, or set the server up from the iPhone or Android app on the same Wi-Fi, then follow [First steps after installing](https://frameleaf.app/docs/start/first-steps/).

### Quick start with Docker Compose

```bash
mkdir frameleaf-app && cd frameleaf-app
curl -fL -o docker-compose.yml https://github.com/Frameleaf/frameleaf-app/releases/latest/download/docker-compose.yml
curl -fL -o .env https://github.com/Frameleaf/frameleaf-app/releases/latest/download/example.env
docker compose up -d
```

Edit `.env` first if you want your photos (`UPLOAD_LOCATION`) or database (`DB_DATA_LOCATION`) somewhere other than the current folder. To upgrade later, run `docker compose pull && docker compose up -d` — see [Upgrading](https://frameleaf.app/docs/admin/upgrading/).

> [!TIP]
> Your library on one server is a single copy. Protect it with [Cloud backup](https://frameleaf.app/docs/cloud/cloud-backup/), [Server Backup](https://frameleaf.app/docs/cloud/server-backup/), [Buddy backup](https://frameleaf.app/docs/cloud/buddy-backup/) or your own copies — see [Backup and restore](https://frameleaf.app/docs/admin/backup-and-restore/).

### Switching from another service?

- [Switch from your existing photo server](https://frameleaf.app/docs/migrate/from-immich/)
- [Import from iCloud Photos](https://frameleaf.app/docs/migrate/icloud-photos/) or [keep iCloud Photos in sync](https://frameleaf.app/docs/migrate/icloud-photos-sync/)
- [Import from Google Photos](https://frameleaf.app/docs/migrate/google-photos/)
- [Import from a folder](https://frameleaf.app/docs/migrate/from-a-folder/), or [try Frameleaf without moving your photos](https://frameleaf.app/docs/migrate/try-without-moving-your-photos/)
- [Switch from PhotoPrism, Nextcloud, Ente and other photo apps](https://frameleaf.app/docs/migrate/from-other-photo-apps/) (Beta)

## Frameleaf Cloud (optional)

Self-hosting is free. [Frameleaf Cloud](https://frameleaf.app/docs/cloud/overview/) adds:

- 🌐 [Remote access](https://frameleaf.app/docs/cloud/remote-access/) — encrypted access from anywhere, for the apps, Apple TV and Android TV
- ☁️ [Cloud backup](https://frameleaf.app/docs/cloud/cloud-backup/) — off-site backup of your library
- 🛡️ [Server Backup](https://frameleaf.app/docs/cloud/server-backup/) — your whole server, from Frameleaf Manager
- ⚡ [Cloud GPU](https://frameleaf.app/docs/cloud/cloud-gpu/) — run heavy AI jobs without local hardware

A Server licence on its own gives your server a Frameleaf direct address for remote access, and lets it trade backups with a friend's licensed server through [Buddy backup](https://frameleaf.app/docs/cloud/buddy-backup/) over a direct connection; Frameleaf Cloud adds the relay when a direct connection isn't possible. See [frameleaf.app](https://frameleaf.app/pricing/) for current pricing.

## Docs and help

The [Frameleaf docs and help center](https://frameleaf.app/docs/start/introduction/) cover everything from first install to the API.

| Topic | Where |
|---|---|
| Using Frameleaf | [Library, search, sharing, editing…](https://frameleaf.app/docs/using/library/) |
| Apps | [iPhone and iPad](https://frameleaf.app/docs/apps/iphone/) · [iPhone Duo](https://frameleaf.app/docs/apps/iphone-duo/) · [Android](https://frameleaf.app/docs/apps/android/) · [Desktop](https://frameleaf.app/docs/apps/desktop/) · [Apple TV](https://frameleaf.app/docs/apps/apple-tv/) · [Android TV](https://frameleaf.app/apps/android-tv/) |
| Studio | [Video editing guide](https://frameleaf.app/docs/studio/overview/) |
| Boards and Clients | [Boards](https://frameleaf.app/docs/using/boards/) · [Clients](https://frameleaf.app/docs/using/clients/) · [RAW editor](https://frameleaf.app/docs/using/raw-develop/) · [Frameleaf for photographers](https://frameleaf.app/photographers/) |
| Running your server | [Command Center, settings, upgrades…](https://frameleaf.app/docs/admin/command-center/) |
| Frameleaf Cloud | [Remote access, backup and GPU](https://frameleaf.app/docs/cloud/overview/) |
| Server API | [API overview](https://frameleaf.app/docs/api/overview/) |
| Help | [Help Center](https://frameleaf.app/help/) · [Ask Frameleaf](https://frameleaf.app/ask/) · [FAQ](https://frameleaf.app/docs/help/faq/) · [Troubleshooting](https://frameleaf.app/docs/help/troubleshooting/) · [Supported formats](https://frameleaf.app/docs/help/supported-formats/) |

## License

The Frameleaf Library server is open source under the [GNU AGPLv3](LICENSE).
