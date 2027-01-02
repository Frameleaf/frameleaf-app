# Workers and Endpoints

Frameleaf sends machine-learning work to **destinations**: the machine-learning container that ships with the server and other machines on your network. They are managed in **Settings → Computers and Work**, which draws every computer with the work it does:

- **Move work** by dragging it to another computer, or by opening it and choosing under **Runs On**. While you drag, each computer says whether it can take the work, and if not, why. Every move can be undone.
- **Choose a computer** to open its settings beside the picture: its address, access token and limits, and what it is allowed to do. **Add a computer** connects a new one.
- **First One Free** holds the work that follows your list of places. Frameleaf Desktop joins in there only when your computers come before this server on the list; to use one for a kind of work whatever the list says, move the work to it.
- **No AI models yet** on a computer means Frameleaf Desktop is connected there but has no AI models, because no work is meant for it. Move work to it, then open Frameleaf Desktop on that computer to download them.
- **Can’t do Smart Search** on a computer means Frameleaf Desktop is connected there, but this server couldn’t use its search model. Smart Search work given to it waits; the server log says why. You can move Smart Search to another computer in the meantime.
- **Every Task** lists the queues themselves, with what is running, waiting and failed.
- **For Every Computer** holds what is not tied to one of them: what happens when a computer stops answering, limits for each person, and **Checks and Model Downloads**, which has the inventory below.

In the classic look, the same things are under **Computers & background work**, on the pages **Computers** and **Background work**.

## Two kinds of worker

Library analysis and restoration never share a worker.

| Work                                                               | Runs on                                                                     | Image                                     |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------- | ----------------------------------------- |
| Library analysis: faces, search and similarity, text, descriptions | The machine-learning endpoints or a `/predict` container on another machine | `frameleaf-machine-learning`              |
| Restoration (Faithful and Creative)                                | A restoration worker on this server or your network                         | Built from `Dockerfile.video-restoration` |

The rules the server enforces:

- A destination on this server or your network is allowed library-analysis work **or** restoration work, not both. The form closes one kind once you tick the other.
- A restoration is refused (never moved) when its destination is still allowed both kinds of work from before this rule, or points at an endpoint a library workload is routed to.
- Routed library work (such as smart search and face detection) is tried first on the worker it is routed to. If that worker is missing, disabled or unreachable when a job starts, the job moves to the next available destination in the processing order that is turned on and allowed that work, and waits only when none can take it. When no destination is available as the job starts, the job is assigned to the first destination in the processing order and waits for that one; its retries stay there rather than moving when another destination comes back. Once a job has been admitted to a destination it stays there: the request is sent only to that destination, it is not retried against another URL, and if that destination becomes unavailable before the job finishes, the job is refused rather than moved.
- A job sent to an explicitly chosen destination, such as a restoration, never falls back. If that destination is missing, disabled or unreachable, the job is refused and says why.
- **Video on Frameleaf Cloud.** Frameleaf Cloud restores a video at up to 2× and smooths motion 2× or 4×, or less when the chosen model's catalogue entry says so. Asking a Cloud job for 4× restoration or 8× Smooth motion is refused with that sentence before anything is prepared or sent; a restoration worker on this server or your network still takes 4× and 8×. When the chosen model makes less than 4K, the video is made at most that large: only sizes it can make are offered, and a video larger than that comes back smaller than the original, which is said before you confirm. It is saved as a new version; the original is kept. A clip sent to the cloud must have 1 to 120 frames a second, be at least 16 pixels a side and at most 7680×4320 for restoration or 3840×2160 for Smooth motion, and be at most 6 hours long; anything else is refused by name on this server. The server describes the clip it uploads (length, frame rate and size, measured from the uploaded file) and the cloud's worker refuses a clip that differs. Smooth motion is only sent at a factor the cloud runs as asked: the cloud never makes more than 120 frames a second, so 4× on a video above 30 frames a second, or 2× on one above 60, is refused here with the factor that would fit. What is uploaded is always the right way up with one frame for every frame the video shows: a video is copied as it is only when it is upright, even-sized, at one frame rate, with real presentation times and a keyframe at least every 10 seconds; anything else (a rotation, a trim made without re-encoding, a variable frame rate, an AVI remuxed with B-frames, a camcorder file with keyframes far apart, an odd size) is re-encoded once before upload (H.264, 8-bit, constant rate at the video's average, a keyframe every 2 seconds; an odd-sized frame loses at most one row and one column). Frameleaf Cloud's worker works in 8-bit, so this loses no colour depth it would have kept. That copy is larger than the original, often two to four times. A rate a hair over a limit, such as 30.0003 frames a second for 4×, counts as the limit.

Destinations saved before the separation that allow both kinds of work keep running library analysis and are listed under **Workers allowed both kinds of work** until you limit them to one.

## The inventory

Each worker shows:

- **State.** _Not checked_ (no check yet), _Turned off_, _Unreachable_ (the last check got no answer, or there is no address), _No models ready_ (it answered but serves none of the work it is allowed), _CPU only_ (it serves its work without an accelerator) or _Model ready_. A configured address never counts as ready on its own.
- **Capabilities, GPU memory and acceleration** as the worker reported them. A restoration worker reports each GPU's memory; the `/predict` container reports its execution providers only, so its GPU memory shows as unknown.
- **Credentials** as a state only. Tokens are never shown after they are saved.
- **Routed here** and **Admission**: which kinds of library work are routed to this worker, and what the server would answer for each kind of work it is allowed, from the last check.
- **Load**: jobs running and waiting for this worker. For a library-analysis worker this is the backlog of the queues whose work is routed there; for a restoration worker it is its restoration jobs.

**Library analysis routes** lists each kind of library work with the worker it is routed to. An unrouted kind of work is shown as refused.

**Render workers** lists the Studio render workers by when they last checked in. They call the server, so there is no address to show. **Restoration runners on this server** lists the server processes holding restoration jobs right now.

The inventory refreshes every 30 seconds while the page is open. When a refresh fails it keeps the last snapshot on screen and says how old it is. **Check what it can run** checks exactly that worker now; nothing else is contacted.

### The machine-learning URL list

**Machine-learning endpoints** edits the machine-learning URL list from the machine-learning settings. Use each worker's base URL (HTTP or HTTPS, without a password, query or fragment); up to 32 are supported and at least one must remain. The server creates a destination for each URL on this network and routes library work that has no route yet to the first one; the order sets nothing else. When a URL leaves the list (removed, or edited to a new address) its destination is turned off; routes are not rewritten. New jobs routed to it move to the next available destination in the processing order and wait when none can take it, while a job already admitted to it is refused rather than moved. If the URL is added back, that destination is turned on again, unless an administrator turned it off, before or after the URL left the list. Removing a URL does not stop a remote worker, and existing restorations keep their chosen destination.

## Deployment: a separate restoration container

The restoration worker is not qualified yet; read `machine-learning/video-restoration/README.md` first. From a source checkout, start it next to the regular services with the overlay:

```sh
docker compose -f docker-compose.yml -f docker-compose.restoration.yml up -d
```

Then add a home-network destination at `http://frameleaf-restoration:3004`, allowed restoration only, with the token from `FRAMELEAF_RESTORATION_TOKEN` if you set one. The overlay reads:

| Variable                        | Purpose                                                             | Default                 |
| ------------------------------- | ------------------------------------------------------------------- | ----------------------- |
| `FRAMELEAF_RESTORATION_GPU`     | The GPU the restoration worker uses                                 | none: you must set it   |
| `FRAMELEAF_RESTORATION_TOKEN`   | Bearer token the worker requires; store it on the destination       | empty (no token)        |
| `FRAMELEAF_RESTORATION_CONFIG`  | Folder with the model manifest and qualification record (read-only) | `./restoration/config`  |
| `FRAMELEAF_RESTORATION_WEIGHTS` | Folder with the model weights (read-only)                           | `./restoration/weights` |

### Keeping library analysis responsive

- **Separate GPUs.** Set `FRAMELEAF_RESTORATION_GPU` to a GPU the machine-learning container does not use, and pin that container to its own GPU with `device_ids` in `hwaccel.ml.yml`.
- **One GPU for both.** Tick **This worker shares a GPU with library analysis** on the restoration destination. Full restorations bound to it then stay queued while face, search, text and description jobs have work, and start when that work is done. Previews still run, because someone is waiting for them and they are short. A paused library queue does not hold restoration back.
- **On the server.** Restoration jobs are not in the library-analysis queues. Each server process runs at most one restoration at a time on its own loop, so a restoration never takes a queue's concurrency slot; queue concurrency is set under **Settings → Computers and Work → Every Task**.

## Smart search and faces on Frameleaf Cloud

Smart search (image embeddings) and face detection and recognition can run on Frameleaf Cloud. Frameleaf Cloud is offered for them only when it runs exactly the model this server uses: the same model files at the same revision, prepared the same way. Each also needs its own choice in the Frameleaf Cloud processing terms (**Prepare smart search on Frameleaf Cloud**, **Find and recognise faces on Frameleaf Cloud**), and the work allowed on the Frameleaf Cloud destination and routed to it.

- **Batches, not single photos.** A photo whose job reaches the Frameleaf Cloud route waits for a batch. A batch is made once one person has 50 photos waiting for the same work, or ten minutes after the first one, and holds up to 500 photos. It appears under Activity, with what it cost.
- **What is sent.** The same preview the job reads on this server, with its metadata (location, camera, dates, text) removed and its pixels unchanged. Locked and hidden photos are never sent. What you search for is never sent: search text is always read on this server.
- **What is kept.** A result is stored only when Frameleaf Cloud says it was made by this server's own model, and it is stored exactly as this server's own result would be. People are grouped and named only on this server. A result made by another model is refused, and that photo is processed on this server instead.
- **Spending.** Each batch is estimated first and held against the AI Wallet. It waits for tomorrow when today's AI Wallet limit is reached, and stops at the destination's spending limit.
- **Turning it off.** Turning Frameleaf Cloud processing off, or routing the work elsewhere, stops every batch that has not finished; its photos are processed where they are routed then.

## Studio exports on a computer at home

Any computer paired through Frameleaf Desktop can render Studio exports, with nothing to approve or turn on. It needs a version of Frameleaf Desktop that includes the Studio renderer, built for the same Studio engine as your server; update Frameleaf Desktop after updating the server.

- **One queue.** Paired computers and the Studio worker in the server's machine learning container take exports from the same queue. Whichever is free first renders the next one, and each works on one export at a time.
- **What each can make.** An export goes only to a computer that has proved it can write that format at that size. The export sheet offers what any of them can make. An export no computer can make any more says so in **Activity** and in Studio; cancel it and export again with other settings.
- **A render worker of your own.** When its conformance report names a format it writes in HDR (`<format>+pq` for HDR10, `<format>+hlg` for HLG), it must name every one, HDR10 included: HDR exports then go to it in those formats only. A worker that names none is judged by its color precision alone.
- **Locked items.** An export that uses a Locked photo or video is rendered only by the server's own Studio worker or by a computer signed in to that person's account. If an item is moved to Locked while someone else's computer is rendering with it, that computer gets nothing more and another one takes over the export.
- **When one goes away or fails.** If a computer goes offline while rendering, the export goes back to the queue. If it reports that it could not render the export, another computer that can takes it; when there is none, you see the error.
- **Stopping a computer.** Unpair it, or sign it out. Its access ends at once. Paired computers are listed by name under **Render workers**.

## Playback copies on a computer at home

A computer running Frameleaf Desktop can make the versions of your videos that play smoothly on every device, so your server has less to do. It is off until an administrator turns on **Playback copies of videos** for that computer in **Settings → Computers and Work**. Turn it off and the computer stops at its next check-in, even partway through a video or an upload, and the server makes that copy instead.

- **Whose videos.** A computer makes copies of the videos of the person signed in on it. If it also works on everyone's photos, **Include other people's videos** lets it take everyone's. That copies full original videos to the computer for a while, and anyone who can use the computer could reach them during that time. Each original is removed when the work ends.
- **What can run on a computer.** Ordinary playback copies of videos.
- **What always stays on the server.** Locked videos, 360° videos, Dolby Vision videos, Cinema RAW and Log videos, video edits, HDR proxies and seek-bar previews.
- **Checked before it is used.** The server checks every finished file against what it asked for. If a file doesn't match, it is thrown away and the server makes the copy itself.

## API

`GET /api/admin/workers` returns the inventory for administrators. It reads stored state only: loads are counts, runner identities are process names, and no owner or credential is returned. The only media it names is the file a desktop is converting, and that name is left out for a Locked video or one its owner's rules hide from you. Destinations, routes and checks use the `/api/ml-destinations` endpoints.
