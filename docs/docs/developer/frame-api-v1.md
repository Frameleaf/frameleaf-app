# Frame API v1

A photo frame (a tablet, a TV, a third-party frame, a Raspberry Pi, a browser in kiosk mode) can show a
household's best photos without signing in as anyone. The frame is paired once with a short code and then
holds a token that can do two things only: read its own feed, and read the preview or thumbnail of a photo
in that feed.

Every path below is under `/api/frames/v1`. The paths keep working as they are; a change that would
break a frame gets a new version.

## What a frame can never see

- Videos, screenshots, documents and trashed items. Archived items too, unless the household turned
  "Skip archived photos" off in frame settings.
- Locked items, sensitive items, and anything the Locked rules of the person who paired it hide.
- Any photo outside what the frame shows, from the library of the person who paired it: its own sources,
  or else the household mix (Highlights and Memories by default).
- Original files. A frame gets the preview or the thumbnail.

## Pairing

A code is six characters without O, 0, I, 1 or L. It works once and for ten minutes. Pairing works
both ways.

### Settings shows a code, the frame enters it

1. An adult chooses Add a frame in Settings, which shows a code and a square code to scan.
2. The frame sends the code, typed or scanned, and says what it is.

   ```bash
   curl -X POST https://photos.example.com/api/frames/v1/pair/redeem \
     -H 'Content-Type: application/json' -d '{"code":"K7M2QX","kind":"tablet","name":"Kitchen"}'
   ```

   ```json
   { "token": "…" }
   ```

   Store the token on the frame; it is not shown again. A wrong, used or expired code answers 400.

### The frame shows a code, an adult enters it

For a frame with no keyboard (a TV, a photo frame).

1. The frame asks for a code and shows it on screen. `kind` is free text shown in Settings.

   ```bash
   curl -X POST https://photos.example.com/api/frames/v1/pair/start \
     -H 'Content-Type: application/json' -d '{"kind":"androidtv"}'
   ```

   ```json
   { "code": "K7M2QX", "pollId": "p0V…", "expiresAt": "2026-12-11T18:10:00.000Z" }
   ```

2. An adult types the code into Settings.

3. The frame asks every few seconds whether it was paired.

   ```bash
   curl -X POST https://photos.example.com/api/frames/v1/pair/poll \
     -H 'Content-Type: application/json' -d '{"pollId":"p0V…"}'
   ```

   `{ "paired": false, "token": null }` until the code is entered, then
   `{ "paired": true, "token": "…" }` **once**. Store the token on the frame; it is not shown again.
   A pairing that ran out answers 404: start again. One removed in Settings before the frame collected
   its token answers 410 with the code `frame_removed`.

## Reading the feed

Send the token in the `x-frameleaf-frame-token` header.

```bash
curl https://photos.example.com/api/frames/v1/feed \
  -H 'x-frameleaf-frame-token: <token>'
```

```json
{
  "items": [
    {
      "assetId": "0b0e…",
      "width": 4032,
      "height": 3024,
      "takenAt": "2024-07-14T16:20:11.000Z",
      "caption": "Banff, 2024",
      "isPortrait": false,
      "reason": "On this day, 2 years ago"
    }
  ],
  "nextCursor": "WyIyMDI2…"
}
```

A page holds up to 50 photos. Pass `nextCursor` back as `?cursor=` for the next page. The feed starts
over when it runs out, so a frame can keep asking for ever; `nextCursor` is null only when there is
nothing to show. `reason`, when present, says why the photo was chosen, for the line shown with the
controls.

## How the frame should look

`GET /api/frames/v1/look`, with the same header, answers what the household chose under Settings > Frames >
How frames look: `intervalSeconds`, `clock` (`off`, `time` or `timeAndDate`), `captions`, `twoUp`, `night`
(`enabled`, `from`, `until`, `mode`) and `depthMotion`.

## Reading a photo

```bash
curl -o photo.jpg \
  'https://photos.example.com/api/frames/v1/assets/<assetId>/image?size=preview' \
  -H 'x-frameleaf-frame-token: <token>'
```

`size` is `preview` (fills a screen, the default) or `thumbnail`. A photo that is not in this frame's
feed answers 404.

## Answers a frame should handle

| Status | Meaning                                                                                                                                                                                                                  |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 401    | The token is wrong. Pair again.                                                                                                                                                                                          |
| 403    | The frame reached the server through Frameleaf's relay and the server's plan does not include it. Or `code: "frame_access_ended"`: the access of whoever paired the frame has ended. Keep the token and ask again later. |
| 404    | The photo is not in this frame's feed, or the pairing ran out.                                                                                                                                                           |
| 409    | `code: "frame_limit"`: the household already has 10 frames.                                                                                                                                                              |
| 410    | `code: "frame_removed"`: the frame was removed in Settings. Say so, forget saved photos, offer to pair again.                                                                                                            |
| 429    | Too many requests. Wait for the number of seconds in `Retry-After`.                                                                                                                                                      |

## Away from home

On the home network a frame always works. A frame somewhere else works when the server can be reached
at its own address, or through Frameleaf's relay when the server's Frameleaf Cloud plan includes the
relay.

## A browser as a frame

`/frame` on the server pairs a browser: it asks for the code Settings shows, or takes it from `?code=` when the
square was scanned, then shows the photos full screen. A browser that is signed in and not paired shows its own
account's frame mode there instead.

## For the household

Signed in with a session, as an administrator or an adult (child and guest accounts get 403):
`POST /api/frames/pair/offer` makes a code for a frame to enter and returns `{ code, expiresAt, offerId }`;
`GET /api/frames/pair/offer/{offerId}` answers `pending`, `paired` (with the frame) or `expired`.
`POST /api/frames/pair/claim` with `{ code, name?, sources? }` enters a code a frame shows.
`PATCH /api/frames/devices/{id}` with `{ name?, sources? }` renames any frame (at most 40 characters) or
changes what it shows (`sources: null` for the household mix), and `DELETE /api/frames/devices/{id}`
removes any frame. Anyone signed in can `GET /api/frames/devices`: name, kind, sources, who paired it and
when, and when it was last seen. A household pairs up to 10 frames.

The household's frame settings are `GET /api/frames/settings` (anyone signed in; frame mode reads them) and
`PUT /api/frames/settings` (administrators and adults): `sources` (the household mix: `highlights`,
`memories`, `albumIds`, `personIds`), `skips` (`videos`, `blurryAndNearCopies`, `archived`,
`sharedWithYou`, `unnamedPeople`) and `look` (`intervalSeconds`, `clock`, `captions`, `twoUp`, `night`,
`depthMotion`). A frame with no sources of its own shows the household mix, and the feed always applies the
`archived`, `sharedWithYou` and `unnamedPeople` skips; videos never show, and the best shot of a burst
comes before its others, whatever the other two say.
