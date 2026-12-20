# Viewer and video player rewrite: design

Status: the mock was approved by the owner on 2026-12-20 and merged into the prototype
(frameleaf-prototype PR 164, `?viewer=v3`). Work is tracked in FL-2217; slice 1 is FL-2218.

## Why

The web viewer is the old Immich viewer with Frameleaf features layered on. Five problems were
reported by the owner:

1. A bar with slideshow controls is always at the bottom of the viewer. Slideshow should be
   something you start, not something that is always on screen.
2. A floating emoji bar covers part of the photo. It exists for family and shared reactions and
   feeds the family feed, but it is in the wrong place.
3. The rebuild should follow good practice and improve the viewer, not only move things around.
4. Arrow keys stop moving between items once a video has been touched, zoomed or scrolled,
   worst in an iPad browser.
5. Full screen does not work in Firefox on iPhone and iPad; it only hides the bars.

## What the code does today

| Area                | Where                                                                                                                           | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bottom bar          | `web/src/lib/components/frameleaf/ViewerFooter.svelte`, shown whenever the editor is closed (`AssetViewer.svelte` `showFooter`) | Always shows Play, slideshow settings, filmstrip toggle, key hints, video source switch, zoom and full screen. It was ported from the approved prototype, so removing it changes the design.                                                                                                                                                                                                                                                                                                                                                                                                                |
| Slideshow           | `SlideshowBar.svelte`, `SlideshowSettingsPanel.svelte`, `slideshow.store`, `slideshow-stage.svelte.ts`                          | The real slideshow bar already appears only while a slideshow runs. Only its start controls live in the footer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Reactions           | `AssetReactionsBar` at `AssetViewer.svelte:2194`                                                                                | Floats bottom-left over the picture for every signed-in item, whether or not anyone else can see it. One request per item opened (`GET /feed/:id/reactions`).                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Older activity      | `ActivityStatus`, `ActivityPanel`, `activityManager`                                                                            | A second likes and comments system for shared albums, also drawn over the picture.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Keys                | `AssetViewer.svelte` (document), `VideoNativeViewer.svelte` (body), `SlideshowBar.svelte`                                       | Three separate shortcut lists.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Arrow keys on video | `viewer-keys.ts` `isTypingTarget`, `VideoNativeViewer.svelte` `onplaying`                                                       | Cause found (FL-2218, 2026-12-20; owner's report: it starts when a video plays). The video took keyboard focus the first time it played, and iPadOS keeps the arrow keys of a focused playing video for itself, to skip through the video. The focus-on-play is removed. Not confirmed on a real iPad: desktop Chromium and WebKit with an iPad profile both moved to the next item before and after the change, so they do not show the fault. The first reading (sliders) was wrong. One WebKit difference found on the way: Escape with the player's settings menu open closes the viewer, not the menu. |
| Gestures            | Window pointer handlers in `AssetViewer.svelte`, `useSwipe` on the video element, `video-zoom.ts`, `viewer-zoom.ts`             | Swipe is handled twice, zoom in two places. Zoom above 1 cancels swipe. Likely the reason zoom and scroll break navigation; not reproduced.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Full screen         | `web/src/lib/frameleaf/fullscreen.ts`, `toggleFullscreen` in `AssetViewer.svelte`                                               | Asks the browser; on refusal or no support it silently hides the controls instead. Firefox and Chrome on iOS have no page full screen (Apple keeps it for Safari), so they always get the fallback. The refusal reason is discarded.                                                                                                                                                                                                                                                                                                                                                                        |
| Video player        | `VideoNativeViewer.svelte` (1,503 lines)                                                                                        | `media-chrome` control elements over a plain `<video>` or `hls-video-element` with `hls.js`. Streaming is behind the `realtimeTranscoding` flag (`video-stream.controller.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Size                | `AssetViewer.svelte` 2,901 lines, its spec 97 KB                                                                                | State, input, layout, slideshow, full screen and motion are all in one component.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Old names           | `#immich-asset-viewer`, `immich-dark-gray`, about 14 mentions in the viewer and player                                          | To be removed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

Nine files import `AssetViewer`. Its props (`cursor`, `album`, `person`, `preAction`, `onAction`,
`onClose`, `filmstripAssets`, `ownPage`, `onStep` and the rest) are the contract with those pages.

## Goals

- The picture or video is the screen. Nothing sits over it unless the person asked for it.
- Slideshow is started from the top bar and shows its own controls only while it runs.
- Sharing, reactions, comments and the family feed have one home in the viewer: a Sharing panel
  that also shows who can see the item.
- Arrow keys, swipe, zoom and Escape behave the same on photos and videos, on desktop, iPad and
  phones, whatever was touched last.
- Full screen is honest: real where the browser allows it, named for what it does where it does not.
- The viewer is made of small parts with one owner for state and one for input, so later changes
  are cheap.
- No Immich names remain in the viewer or player.

## Not in this work

- The native iOS and Android apps.
- The contents of the Information panel, the quick editor, the face tagger, Studio, the panorama
  viewers, and the separate viewers (memories, Boards, results, public shell). They keep working
  and are only touched where they plug into the viewer frame.
- New slideshow features. Slideshow keeps its current settings and transitions.

## Must not happen

- Locked items losing any protection. A Locked video must still never reach the lock screen or
  the system media controls.
- The pages that open the viewer needing changes to keep working.
- Loss of existing behaviour decided by the owner: Escape leaves full screen first and closes on
  the next press (2026-10-16); in the Work layout the second click opens the viewer (2026-11-01).
- A long-lived second viewer kept alive beside the old one.

## Constraints

- The prototype is the authority for UI. Changes to the footer, the Sharing panel and video controls are
  mocked in the prototype and approved before production code (standing owner rules of 2026-09-24
  and 2026-11-18). The prototype has its own repository, frameleaf-prototype.
- Svelte 5, the existing `@frameleaf/ui` shortcut action, the existing design tokens and motion
  helpers. No new dependencies are planned.
- Any server change that touches the schema goes through the one-at-a-time schema PR rule.

## Approaches considered

1. **Rebuild in place, in slices, behind the current props (chosen).** Each slice ships on its own
   and the pages that open the viewer do not change. Costs: some slices carry temporary glue
   between old and new parts.
2. **New viewer behind a switch, swapped in at the end.** Cleaner start, but two viewers would
   have to track Locked, stacks, the editor and the face tagger until the swap, and the swap
   itself is one large risky release.
3. **Adopt a lightbox library.** Rejected: none carries Locked items, stacks, the editor, the
   slideshow or the filmstrip, so most of the work would remain and the library would be in the way.

The owner chose approach 1 by approving the plan on 2026-12-20.

## Design

### 1. Screen layout

Top bar, left to right: Back, title with "N of M", then actions: Favourite, **Slideshow**,
**Sharing**, Information, More. No bottom bar.

Where the footer's controls go:

| Control                             | New home                                                                                                                                                                              |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Play slideshow                      | Top bar icon beside Favourite. On phones, where the toolbar has no room, it stays in the More menu.                                                                                   |
| Slideshow settings                  | Inside the slideshow bar while it runs, and under Slideshow in the More menu.                                                                                                         |
| Filmstrip toggle                    | More menu, keeping its current key. The filmstrip itself stays where it is when shown.                                                                                                |
| Key hints                           | Removed from the screen. Listed in the existing keyboard help.                                                                                                                        |
| Zoom buttons                        | A small zoom pill bottom-right that appears only while zoomed or while the pointer is over the picture on desktop. Not shown on touch devices, where pinch and double-tap do the job. |
| Video source (Original / Optimised) | The video player's settings menu.                                                                                                                                                     |
| Panorama look-around                | Stays as a button on the picture, as the Live Photo badge does.                                                                                                                       |
| Full screen                         | Top bar on desktop and iPad; More menu on phones, as now.                                                                                                                             |

Slideshow while running: a small bar under the top bar with Pause, Settings and End, and the
progress line. It sits at the top so it does not cover the caption. It hides with the rest of the
controls after a few seconds without input.

### 2. Sharing panel

The social side of an item gets one home: a **Sharing** panel, a sibling of Information, opened
from its own icon in the top bar. It replaces the floating emoji bar, the floating likes badge
and the old shared-album activity panel. Information goes back to being about the item only:
date, place, people, camera, file.

```
Top bar:  Back   Title · 3 of 40      Favourite  Slideshow  [Sharing 2]  Information  More

Sharing
  Who can see this
    Album "Summer 2026" · 4 people · in the family feed
    Partner · Sam
    [ Share… ]

  Reactions (Summer 2026)
    heart 2   laugh 1      [ + react ]
    Sam heart · Grandma heart · Lee laugh

  Comments (Summer 2026)
    Sam: love this one
    [ Write a comment… ]
```

- **Icon and badge.** The icon is always in the top bar for a signed-in person. Its badge is the
  number of reactions and comments in the place the item was opened from; no badge at zero.
- **Form.** A card beside the picture on desktop and iPad, a bottom sheet on a phone, built the
  same way as the Information card. Opening one closes the other. It has no key: `S` already
  starts the slideshow.
- **When it opens (owner, 2026-12-20).** Only when the person opens it, with one exception: on
  arriving at an item that has a reaction or comment they have not seen, it opens by itself, with
  the new ones marked. Opening it marks them seen, so it does not reopen for the same ones. Moving
  on to an item with nothing new closes a panel that opened by itself; a panel the person opened
  stays open as they browse, as Information does. It never opens by itself during a slideshow.
- **Who can see this.** Every place the item is shared that the person may know about: albums,
  spaces, partner sharing, direct shares, public links. Each row opens that place. A row says
  when that place puts the item in the family feed.
- **Share.** One Share action opens the existing share flows (add to an album or space, share
  with a person, make a link). The file actions (download, send a copy, copy image) stay in the
  More menu.
- **Family feed.** The feed is built by the server from shared albums, spaces and partner
  arrivals; there is no "post to feed" today and this work does not add one. Sharing an item to
  an album or space is how it reaches the feed, and the panel says so on the row.
- **Reactions and comments.** Shown for the place the item was opened from, named in the heading.
  Opened outside an album or space, they are the item's own (owner and direct shares), as today.
  Other places in the list show their own count on their row; opening the row goes there. Nothing
  from one audience is ever shown to another. Comments exist only in an album; an album with
  activity turned off behaves as it does now. Who may react is unchanged.
- **One list.** The older likes and comments (`activityManager`) and the newer reactions are
  shown together in this panel. Whether their stored data is merged on the server is left to the
  builder.
- **Private items.** The panel says only you can see the item and offers Share. No reactions or
  comments sections.
- **Locked items.** The panel follows the existing Locked sharing rules (partners only); it never
  offers a share those rules forbid.
- **Public-link visitors.** No Sharing icon, as they have no reactions today.
- **Callers that pass their own activity panel** (the `activityPanel` prop) keep working: their
  content is shown inside the Sharing panel's comments area until they are moved over.

### 3. Viewer state: one owner

A new module, `web/src/lib/frameleaf/viewer/viewer-session.svelte.ts`, owns:

- the open item, its neighbours and stack member
- mode: viewing, slideshow, editing, tagging faces, a caller's own page
- zoom and pan for photo and video
- whether the controls are hidden, and why
- full screen state (real, controls hidden, or off)
- which panel is open

`AssetViewer.svelte` becomes a frame that creates the session, reads it and lays out parts. The
existing `asset-viewer-manager` keeps its public members for now and forwards to the session, so
the Information panel, editor and other callers do not change; it is removed once nothing reads it.

Parts, each a small component reading the session: top bar, stage (photo, video, panorama,
Locked state), neighbour peeks, filmstrip and stack strips, Information panel, Sharing panel,
slideshow bar, zoom pill.

### 4. Input: one owner

One module, `viewer-input.ts`, replaces the three shortcut lists and the two swipe handlers.

Keys:

- One table of key to action, built from the session's mode. Photo, video and slideshow add or
  replace entries in that table instead of registering their own listeners.
- Left and Right always move between items, unless focus is in a text field, a select or a
  combobox, or a dialog is open.
- A slider (scrub, volume) takes Left and Right only when it was focused with the keyboard. After
  a pointer or touch interaction with any player control, focus returns to the viewer frame, so
  the next arrow moves between items.
- The video no longer takes focus when it starts playing.
- Shift with Left or Right keeps stepping chapters or nudging the video. Space plays or pauses
  the video, or the slideshow while one runs. Escape order is unchanged.
- Right-to-left languages keep the current reversed arrows.

Pointer and touch:

- One handler on the stage decides, per gesture, between pan (when zoomed), swipe to the next
  item, drag down to close, pinch, double-tap zoom and tap to show or hide controls.
- The same handler serves photo and video. The player's own surface handles only tap to play or
  pause and double-tap on the left or right third to skip 10 seconds.
- When zoomed, a swipe that starts with the picture already at its edge moves to the next item.
- Wheel and trackpad: scroll zooms the picture as now; a horizontal two-finger swipe moves
  between items.

### 5. Video player

Keep `hls.js` and `hls-video-element` for streaming and a plain `<video>` for direct play. Replace
the `media-chrome` control elements with Frameleaf controls built from the existing design
tokens: play and pause, scrub bar with the existing thumbnail and chapter tracks, time, volume,
speed, quality, source (Original or Optimised), captions where present, cast, full screen.

- The controls are ordinary buttons and one slider component, so focus follows the rules in
  section 4.
- The player reports state to the session (playing, time, duration, zoom) and takes commands from
  it. Slideshow, the Moments panel and chapters talk to the session, not to the video element.
- Resume is unchanged: a video reopened in the same session continues where it was left, as now.
  Remembering the position across sessions is not part of this work.
- Locked videos keep the current rule and never register with the system media controls.
- `media-chrome` is removed from the web package once nothing uses it.

This is the largest slice. A cheaper alternative is to keep `media-chrome`, restyle it and only
fix focus. It is not chosen because the controls would still not match the design and the focus
rules would depend on the library's internals. The owner can switch to it; the rest of the design
does not depend on the choice.

### 6. Full screen

Three cases, decided once per browser when the viewer opens:

| Browser                                                                                          | Photos                                                                           | Videos                                                                          |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Page full screen available (desktop browsers, Safari on iPad, Android browsers)                  | Real full screen, as now.                                                        | Real full screen of the viewer, so the Frameleaf controls stay.                 |
| No page full screen (Firefox and Chrome on iPhone and iPad; Safari on iPhone if it reports none) | The control is named **Hide controls**. It hides the bars and does nothing else. | The Full screen control hands the video to the system's own full-screen player. |

- A Locked video is never handed to the system player. It gets Hide controls only, in every
  browser without page full screen.
- A refusal from a browser that claims support is logged with its reason and then falls back to
  Hide controls, with the control renamed for that session.
- Viewport height uses the dynamic viewport unit throughout, so the picture fills the space when
  the browser's own bars collapse.

### 7. Server

Suggested, in order of expected value. None has been measured yet; the first step is to count
requests and bytes when opening an item and stepping through ten, on desktop and phone, and drop
any suggestion the numbers do not support.

1. **Sharing summary with the item.** The badge count for the place the item was opened from,
   the viewer's own reaction and whether any reaction or comment there is unseen by the caller,
   returned with the item instead of a separate request per item. Seen state is per person and
   per item; the feed already has an unseen count and a mark-seen call (`/feed/unseen-count`,
   `/feed/seen`), and whether they can answer this per item has not been checked.
   Needed by the Sharing icon; not gated on measurement.
   **Where an item is shared.** One response listing the albums, spaces, partner shares, direct
   shares and links for an item, with each place's reaction and comment count, limited to what
   the caller may see. Needed by "Who can see this". Whether any of this exists already has not
   been checked; today the viewer only has `GET /feed/:id/reactions`.
2. **One response for opening an item.** Item, neighbours, stack and playback sources together.
3. **Phone-sized preview.** A smaller preview size for narrow screens, or serving the existing
   sizes through `srcset` if they already fit.
4. **Direct-play start.** Check that stored videos can start playing before the whole file has
   arrived, and fix at import or in the playback copy if not.
5. **Tidy stream sessions.** Confirm a stream session is closed when the viewer moves to the next
   item or closes, so transcodes do not keep running.

### 8. Old names and dead code

Rename `#immich-asset-viewer` and the `immich-*` classes, remove the footer component and its
strings, the floating reactions variant (`compact`), the floating activity badge, the duplicate
swipe handler and the three shortcut lists. Update every test and stylesheet that refers to them.

## Order of work

| Slice          | What ships                                                                                                                                                                                                                                                                                                                                                                                                                  | Depends on                                                               |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 0. Mocks       | Done: approved 2026-12-20 and merged (frameleaf-prototype PR 164). Screens for the top bar, no footer, the Sharing panel (shared, private, Locked, unseen, phone sheet), video controls, Hide controls.                                                                                                                                                                                                                     | Nothing                                                                  |
| 1. Quick fixes | In the current code: the video no longer takes focus when it plays (the arrow-key fault; to be confirmed on a real iPad), system full screen for video on iOS browsers (not Locked videos), and refusal logging. One visible change: a Locked video loses the player's own full-screen button in a browser with no page full screen, because that button opens the system player. The Hide controls name waits for slice 4. | Nothing                                                                  |
| 2. Session     | State moved into the session module; no visible change.                                                                                                                                                                                                                                                                                                                                                                     | Nothing                                                                  |
| 3. Input       | One key table and one gesture handler; no visible change beyond fixes.                                                                                                                                                                                                                                                                                                                                                      | 2                                                                        |
| 4. Layout      | Footer removed, top bar and More menu updated, zoom pill, Sharing panel.                                                                                                                                                                                                                                                                                                                                                    | 0, 2, and the two Sharing responses from slice 6                         |
| 5. Video       | Frameleaf video controls; `media-chrome` removed.                                                                                                                                                                                                                                                                                                                                                                           | 0, 3                                                                     |
| 6. Server      | The measured suggestions from section 7 that hold up.                                                                                                                                                                                                                                                                                                                                                                       | Measurement, except the two Sharing responses, which come before slice 4 |
| 7. Clean-up    | Old names and dead code removed.                                                                                                                                                                                                                                                                                                                                                                                            | 4, 5                                                                     |

Section 4 describes the behaviour wanted. The causes in the findings table were read from the code,
so slice 1 starts by reproducing them on a device; if the cause turns out different, the fix
changes and the wanted behaviour does not.

The mocks in slice 0 also settle the phone-width top bar and the public-link viewer. The rule for
both: everything the footer offered stays reachable from the top bar or the More menu, and a
public-link visitor keeps slideshow, zoom and the video source choice.

If the owner keeps `media-chrome` or the video mocks are delayed, slice 7 still ships; only the
removal of `media-chrome` waits for slice 5.

## Testing

- Each slice keeps the existing viewer specs passing, rewriting only those that assert the removed
  footer or floating bar.
- New unit checks for the key table (every mode, focus in a field, slider focused by keyboard and
  by pointer, dialog open, right-to-left) and for the gesture decision (zoomed and not, at the
  edge and not, photo and video).
- End-to-end, in the existing `ui` and `ui-ipad-webkit` projects plus a Firefox project: open a
  video, touch the scrub bar, zoom, then press Right and expect the next item.
- Full screen without browser support is tested by removing the API in the test page. Firefox on
  iOS cannot be automated; it is checked by hand on a device once per release of slices 1 and 5.

## Left to the builder

- File and component names beyond the two modules named above.
- How the old manager forwards to the session during the move.
- Whether activity and reactions are merged in storage or only on screen.
- Exact timings, sizes and motion, following the approved mocks and existing tokens.
- How slices are split into pull requests.

## Calls made in this document, for the owner to check

- Sharing gets its own panel and top-bar icon (owner agreed 2026-12-20). Details chosen here:
  the badge counts reactions and comments for the place opened from; other places show their own
  counts on their rows; private items still show the icon.
- A Sharing panel that opened by itself closes again on the next item with nothing new, and never
  opens by itself during a slideshow.
- No "post to family feed" action is added; sharing to an album or space is how an item reaches
  the feed.
- Likes and comments on shared albums are shown together with reactions in the Sharing panel.
- Zoom buttons become a pill that appears only on desktop while useful.
- Key hints leave the screen.
- The video player gets its own controls and `media-chrome` is removed.
- Double-tap on the sides of a video skips 10 seconds.
- Reaction and comment scoping, and who may react, stay exactly as today.
- Locked videos never use the system full-screen player.
- Nothing visible changes before the mocks are approved; the Hide controls name ships with the
  new layout, not with the quick fixes.
- Server changes are gated on measuring first.
