---
sidebar_position: 1
title: Mobile Backup
---

# Backing Up Photos from Mobile Devices

Frameleaf's native apps for iPhone, iPad, and Android continuously back up your camera roll and selected media folders to your server. Open the **Backup** tab anytime to inspect synced counts, see why pending items are waiting, or tap **Back Up Now** to trigger an immediate run.

For installation and server connection instructions, start with [iPhone and Android Apps](./mobile-app.mdx).

## Selecting what gets backed up

Configure your scope under **Backup choices** in the mobile app:

- **iPhone and iPad** — start from **Everything**, **Photos on Wi-Fi**, or **Chosen albums**, then refine:
  - Toggle **Photos** and **Videos** independently.
  - **Edited versions, stacked with the original** (enabled by default) backs up both the unmodified original and Apple Photos edits as a stack on the server.
  - **Only from a date** skips older items on the device.
- **Android** — pick **Everything on this phone**, **Camera photos and videos only**, or **Folders I choose**, optionally excluding specific folders. Filter by photos and videos, photos only, or videos only, and pick a cutoff (everything, from today forward, or a chosen start date).

## Network, battery, and power rules

Control when uploads run so backups respect data plans and battery life. Whenever an upload pauses for a condition below, the Backup view states the reason (for example, **Waiting for Wi-Fi** or **Waiting to charge**).

### iPhone and iPad defaults

| Setting                    | Default | Behavior                                                   |
| -------------------------- | ------- | ---------------------------------------------------------- |
| Photos on mobile data      | On      | Permits photo uploads over cellular as well as Wi-Fi.      |
| Videos on mobile data      | Off     | Holds video uploads until connected to Wi-Fi.              |
| Videos only while charging | Off     | Waits until the device is plugged in before sending video. |
| Pause in Low Power Mode    | On      | Suspends backup while iOS Low Power Mode is active.        |
| Pause in Low Data Mode     | On      | Suspends backup on networks flagged for Low Data Mode.     |

### Android defaults

| Setting               | Default | Behavior                                                       |
| --------------------- | ------- | -------------------------------------------------------------- |
| Only on Wi-Fi         | Off     | Disallows all uploads over cellular data when switched on.     |
| Videos wait for Wi-Fi | On      | Allows photos over mobile data while holding videos for Wi-Fi. |
| Only while charging   | Off     | Waits until the device is connected to power.                  |

## Integrity verification and resumable uploads

Before transferring bytes, the app computes a fingerprint for each original and checks whether your server already holds an identical copy—whether uploaded from this phone, another device, the web interface, or an import. Existing assets are skipped automatically without duplicate uploads.

An asset counts as backed up only after the server confirms its copy matches the device file. Interrupted transfers from network drops or phone restarts resume where they paused. Items that fail appear under **Not on Server** with an explicit cause—such as **Didn't arrive intact**, **Refused by your server**, or **Not in your backup choices**—alongside a one-tap retry.

## One-way safety: phone deletions stay local

Mobile backup is strictly additive. Deleting a photo, video, or album on your phone never deletes server assets or strips them from server albums (removing an item from a synced album without deleting it only removes it from the server album if the app originally placed it there). Signing out or removing a server entry in the app likewise leaves server media untouched.

Once items are safely verified on the server, reclaim phone storage with [Free Up Space](./mobile-app.mdx#free-up-space).

## Mirroring phone albums and folders

In backup settings under **Albums**, select **Off**, all albums/folders, or specific selections to mirror iOS Photos albums or Android folders onto your server. Assets already on the server join matching albums automatically, and existing server albums with the same name are reused rather than duplicated. See [Album sync](./mobile-app.mdx#album-sync).

## Local vs. away-from-home backups

On your home Wi-Fi, the app transfers directly to your Frameleaf server with no subscription needed.

Away from home, background and manual backups require linking your server to a Frameleaf Cloud plan with remote access. Without a plan, the app pauses until you reconnect to your home network and then catches up automatically.

With remote access enabled, the app uses a direct path whenever possible and falls back to Frameleaf's relay only when needed. Relay transfers count toward your plan's relay allowance, whereas home-network backups never do. On Android, full originals and videos wait for a direct connection unless you explicitly allow relay transfers in settings. Read [Direct mobile backup](./direct-mobile-backup.md) for connection mechanics.

## Background execution behavior

### Android scheduling

- New captures trigger an upload roughly 30 seconds after being saved, complemented by an hourly catch-up pass.
- Hourly catch-up defers when device battery is low.
- Aggressive OEM battery savers can terminate background tasks. If the Backup screen displays **Battery optimisation can pause backup**, exempt Frameleaf from battery restrictions (see [Don't Kill My App](https://dontkillmyapp.com/) for vendor steps).

### iOS and iPadOS scheduling

- iOS controls background scheduling windows: Frameleaf runs overnight when iOS grants background time and keeps **Back Up Now** running briefly after leaving the app. On iOS 26.1 and newer, iOS also drains remaining uploads autonomously in the background.
- Opening the app periodically—or tapping **Back Up Now**—triggers immediate progress.
- Ensure **Background App Refresh** stays enabled for Frameleaf under iOS **Settings → General → Background App Refresh**.

<div style={{textAlign: 'center'}}>
  <img
    src={require('./img/background-app-refresh.webp').default}
    width="30%"
    alt="iOS Background App Refresh setting for Frameleaf"
  />
</div>

#### Backing up iCloud-optimized originals

When Apple's **Optimize iPhone Storage** is turned on, some full-resolution files reside only in iCloud. Frameleaf fetches each original from iCloud (over Wi-Fi by default) before uploading it to your server, displaying how many iCloud items remain queued; temporary device space and bandwidth are used during retrieval.
