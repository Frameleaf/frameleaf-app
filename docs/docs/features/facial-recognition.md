---
title: Facial Recognition
---

# Face Detection and People Clustering

## How people are organized

Frameleaf detects faces across your photos and videos and clusters matching faces into named people so you can browse and search by person.

Open **People** from the sidebar to see everyone recognized in your library. Selecting a person opens every asset in which they appear, and any asset's info panel lists the people detected inside it.

## Managing a person

From an individual person's page you can:

- Pick a **Featured photo** as their cover thumbnail
- **Hide** the person from the Explore page and asset detail panels
- **Set date of birth** so Frameleaf displays their age at the time each photo was taken
- **Merge people** when the same individual appears under multiple clusters
- **Favorite** the person to pin them to the top of the **People** view
- **Reset** the person when other people's faces ended up on them

To change many people at once, open **People → Manage people**. Tick the people you want, then hide, merge or reset them together.

### Undoing a merge

**Undo** appears right after a merge made in **Manage people**. To undo older merges, choose **Reset** on the person:

- **Undo merges** separates the people who were merged in, with the names they had. You can undo every merge or only the days you tick.
- **Sort the faces again** takes the faces off the person and groups them by how alike they look. Use it when merging wasn't the cause.

No photos are moved or deleted, and **Undo reset** stays available until you choose **Done** or reset the same person again, for up to 30 days. People merged before Frameleaf kept a full merge history come back with their name and photos, but not their dates or notes, and faces found in videos stay where they are.

### Merge limits

You can merge up to 20 people at a time, counting the one you keep. Once more than 20 people have been merged into one person, Frameleaf asks you to confirm that you checked the faces before each further merge.

## Detection pipeline

During face detection, the server sends each asset's generated preview image to the machine-learning service. If the configured model is not cached yet, the service downloads it first. It then decodes and preprocesses the preview, runs the face detector (using GPU acceleration when enabled) to obtain bounding boxes and confidence scores, crops each detected face, and passes the crops through the recognition model to produce facial embeddings. Those embeddings, boxes, and scores are stored and indexed in PostgreSQL for fast similarity lookup during clustering.

## Clustering behavior

Frameleaf's clustering logic is adapted from [DBSCAN](https://www.youtube.com/watch?v=RDZUdRSDOok), treating each face embedding as a point in vector space and grouping nearby points together.

:::note[Core points and cluster density]
In DBSCAN, a _core point_ is a face surrounded by enough neighboring faces within the distance limit. Non-core faces can join a cluster only if they fall within range of a core point, and cannot expand a cluster on their own. In Frameleaf, **Photos needed before someone appears** (minimum recognized faces) defines this core-point threshold.
:::

When a face is processed, Frameleaf searches for nearby faces within the configured distance threshold:

1. If any matching face already belongs to a person, the new face is assigned to the closest matching person.
2. If no neighbor belongs to a person yet, Frameleaf checks whether the face qualifies as a _core point_ (at least 3 matching faces including itself by default). If so, a new person is created and assigned to that face so subsequent neighbors can join it.
3. If there are too few matches, no person is created immediately. After the remaining queued faces finish processing, Frameleaf checks again whether any neighbor gained a person assignment; otherwise the face remains unassigned (for example, passersby in the background).

Because libraries grow continuously, Frameleaf adapts classic DBSCAN in two practical ways:

- **Incremental updates** — standard DBSCAN clusters an entire dataset at once, whereas Frameleaf must integrate newly uploaded photos without discarding existing named people. Recognition therefore waits for queued thumbnail and face-detection jobs so batches are as large as possible; running recognition again across _All_ assets behaves closely to full DBSCAN.
- **Top-K vector search** — high-dimensional vector indexes optimize for retrieving the nearest _K_ neighbors rather than exhaustive range queries. Frameleaf fetches a bounded set of close candidates per face, and a scheduled nightly pass reconciles unassigned faces that may now match existing clusters.

:::tip[Improving early clusters]
If photos arrived in small dribbles and early clustering looks fragmented, re-running facial recognition across all assets gives the cleanest baseline before you invest time naming people. If you have already labeled clusters, manually assign a few unassigned faces and queue a _Missing_ facial recognition run to help Frameleaf attach similar faces automatically.
:::

## Tuning recognition settings

Go to **Settings → Search & intelligence → Faces & identity**. Start with the presets under **How carefully to group**, or expand **Advanced: face model and numbers** to adjust individual thresholds.

:::tip[Adjust gradually]
Make small, incremental changes unless you plan to compare several runs. Tightening one parameter often pairs well with relaxing another. See the [better facial clusters guide](/guides/better-facial-clusters) for a step-by-step tuning walkthrough.
:::

### Face model

Frameleaf offers multiple detection and recognition models. The default gives the best balance of accuracy and speed; on low-memory or CPU-constrained servers, choose a lighter model.

### Face clarity needed

Controls the minimum face-detection confidence score. Lowering it catches more partial or blurry faces, but going below `0.5` introduces false positives that pollute clusters. Raising it above `0.9` is also discouraged because the default already favors precision and very high cutoffs miss valid faces.

Changes affect only new detection jobs until you re-run face detection across all assets from **Background work**.

### How alike two faces must be

Sets the maximum embedding distance allowed when matching two faces. Lowering this number helps separate twins or close look-alikes—too low simply means merging extra clusters later, whereas too high merges unrelated people together. Stay within the `0.3` to `0.7` range.

### Photos needed before someone appears

Sets the minimum recognized faces required to form a core point and show a person in the UI. Raising this value hides sparse clusters immediately and makes grouping stricter by demanding denser matches—useful if you loosened the distance limit or lowered detection clarity. Setting it to `1` turns off core-point filtering when you prefer manual curation.
