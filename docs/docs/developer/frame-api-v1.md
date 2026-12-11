# Frame API v1

A photo frame (a third-party frame, a Raspberry Pi, a browser in kiosk mode) can show a person's best
photos without signing in as them. The frame is paired once with a short code and then holds a token
that can do two things only: read its own feed, and read the preview or thumbnail of a photo in that feed.

Every path below is under `/api/frames/v1`. The paths keep working as they are; a change that would
break a frame gets a new version.

## What a frame can never see

- Videos, screenshots, documents, archived and trashed items.
- Locked items, sensitive items, and anything the owner's Locked rules hide.
- Any photo outside the sources its owner chose (highlights, memories, albums, people).
- Original files. A frame gets the preview or the thumbnail.

## Pairing

1. The frame asks for a code and shows it on screen.

   ```bash
   curl -X POST https://photos.example.com/api/frames/v1/pair/start
   ```

   ```json
   { "code": "K7M2QXHD", "pollId": "p0V…", "expiresAt": "2026-12-11T18:10:00.000Z" }
   ```

2. The owner enters the code in Frameleaf, names the frame and chooses what it shows. A code works once
   and for ten minutes.

3. The frame asks every few seconds whether it was paired.

   ```bash
   curl -X POST https://photos.example.com/api/frames/v1/pair/poll \
     -H 'Content-Type: application/json' -d '{"pollId":"p0V…"}'
   ```

   `{ "paired": false, "token": null }` until the owner enters the code, then
   `{ "paired": true, "token": "…" }` **once**. Store the token on the frame; it is not shown again.
   A pairing that ran out answers 404: start again.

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
      "isPortrait": false
    }
  ],
  "nextCursor": "WyIyMDI2…"
}
```

A page holds up to 50 photos. Pass `nextCursor` back as `?cursor=` for the next page. The feed starts
over when it runs out, so a frame can keep asking for ever; `nextCursor` is null only when there is
nothing to show.

## Reading a photo

```bash
curl -o photo.jpg \
  'https://photos.example.com/api/frames/v1/assets/<assetId>/image?size=preview' \
  -H 'x-frameleaf-frame-token: <token>'
```

`size` is `preview` (fills a screen, the default) or `thumbnail`. A photo that is not in this frame's
feed answers 404.

## Answers a frame should handle

| Status | Meaning                                                                                           |
| ------ | ------------------------------------------------------------------------------------------------- |
| 401    | The owner removed this frame, or the token is wrong. Pair again.                                  |
| 403    | The frame reached the server through Frameleaf's relay and the server's plan does not include it. |
| 404    | The photo is not in this frame's feed, or the pairing ran out.                                    |
| 429    | Too many requests. Wait for the number of seconds in `Retry-After`.                               |

## Away from home

On the home network a frame always works. A frame somewhere else works when the server can be reached
at its own address, or through Frameleaf's relay when the server's Frameleaf Cloud plan includes the
relay.

## For the owner

The owner's side (signed in): `POST /api/frames/pair/claim` with `{ code, name, sources }`,
`GET /api/frames/devices`, `PATCH /api/frames/devices/{id}` to rename a frame or change what it shows,
and `DELETE /api/frames/devices/{id}` to remove it. A removed frame stops getting photos with its next
request.
