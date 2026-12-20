# Searching Your Library

Frameleaf stores both structured metadata indexes and visual embeddings inside PostgreSQL. Contextual visual search uses `pgvector` HNSW indexes together with vision-language models such as [CLIP](https://openai.com/research/clip) and SigLIP2, letting you search by everyday descriptions without tagging files beforehand.

## Structured search filters

Open the filter panel from the search bar to combine exact criteria with visual queries:

| Filter criterion                    | What it matches                                                  |
| ----------------------------------- | ---------------------------------------------------------------- |
| People                              | Recognized faces appearing in photos or videos                   |
| Contextual                          | Visual scenes, subjects, and concepts via embeddings             |
| File name or extension              | Exact or partial filenames and extensions                        |
| Full path or folder                 | Substrings of original directory or file paths                   |
| Description                         | User-entered or imported asset descriptions                      |
| Optical Character Recognition (OCR) | Text recognized inside images                                    |
| Locations                           | Cities, states, and countries from reverse geocoding             |
| Tags                                | Assigned or sidecar-extracted hierarchical tags                  |
| Camera                              | Camera make, model, and lens model                               |
| Time frame                          | Start and end dates for a capture window                         |
| Media type                          | Images only, videos only, or both                                |
| Display options                     | Archived items, favorites, or items not in any album             |
| Star rating                         | User-assigned star rating                                        |

To browse images containing detected text or fix OCR output, see [Documents](./documents.md).

### Searching by original path or folder

Use the path/folder filter whenever you remember part of an asset's original directory hierarchy. For instance, an asset originally located at `/John/Projects/3D_Printing/2026-07-01/IMG_0001.jpg` matches queries such as `Projects`, `3D`, `Printing`, or `2026`.

## Frameleaf Assistant

When enabled on your server, open Search and type a natural-language question into **Ask about your photos**. Frameleaf returns matching photos and videos along with a brief explanation for each hit. Switch to **Classic search** beside the prompt whenever you prefer explicit filters or keyword search.

Frameleaf Assistant runs locally on your server and falls back to deterministic search rules when no planner model is available.

## Ask Search

Ask Search delivers natural-language photo discovery locally—without sending your library to a third-party cloud—by translating everyday queries into Frameleaf's native filters:

- `photos of Alice in Banff last summer`
- `receipts from 2024`
- `screenshots from last month`
- `favorite videos since 2020`
- `photos from April 2024`

Names of people, pets, albums, and places—along with explicit dates, months, seasons, favorites, and star ratings—resolve deterministically without invoking a machine-learning model (`last summer` refers to the most recently completed summer). Only remaining descriptive words (such as `lake`) trigger visual similarity matching, while receipt, document, and screenshot queries route through metadata and OCR filters. Each result explains what filters were applied and calls out any name or place that did not match.

Ask Search operates purely against your local Frameleaf server and ML configuration; for migrating Google Photos libraries, use Google Takeout with [Import Google Photos](/features/google-photos-import).

## Inferred landmarks

When reverse geocoding is enabled, Frameleaf can infer a landmark for photos missing GPS data in two privacy-preserving ways:

1. **Temporal camera proximity** — matches nearby geotagged photos taken within five minutes by the same camera make and model within the same owner's library (skipped if nearby coordinates conflict).
2. **Visual reference matching** — compares existing embeddings from the same verified search model against geotagged photos already in your library, requiring agreement from at least two independent reference photos (capable of recognizing distant landmarks without external requests or extra models).

Inferred matches display as **Inferred at** or **Likely showing** in asset details and appear in landmark searches and Places, while recorded GPS always takes precedence and continues driving exact map pins and visit memories. Inference never modifies original files or sidecars, respects manually removed locations, and never draws from locked, hidden, archived, deleted, or other users' photos.

## Visual search model configuration

Adjust visual search under **Settings → Search & intelligence → Visual search**, expanding **Advanced: search model** to pick a model.

### Choosing a CLIP or SigLIP model

The default model balances fast indexing with solid recall. Larger models improve nuanced or descriptive queries at the cost of additional RAM and slower indexing.

Pick a model based on the languages your users search in:

- **English-focused libraries** — SigLIP and SigLIP2 models offer the best speed-to-accuracy trade-off.
- **Single non-English primary language** — `nllb-clip` models achieve high recall when queries match the user's configured UI language.
- **Mixed-language queries** — `SigLIP2` and `XLM-Roberta` models understand multiple languages regardless of the active UI language setting.

The table below highlights Pareto-optimal models spanning lightweight to high-recall configurations (CPU benchmarks measured at `f32` precision on an AMD 7800X3D without GPU acceleration; recall averages zero-shot recall@1/5/10 across Crossmodal-3600, XTD-10, and Flickr30k):

| Model ID                                             | Language profile          | Est. RAM (MiB) | CPU Latency (ms) | English Recall (%) |
| ---------------------------------------------------- | ------------------------- | -------------- | ---------------- | ------------------ |
| `ViT-B-16-SigLIP__webli`                             | English (fast baseline)   | 1081           | 5.8              | 81.9               |
| `ViT-B-16-SigLIP-384__webli`                         | English (compact, sharp)  | 1128           | 13.5             | 83.2               |
| `ViT-B-16-SigLIP2__webli`                            | Multilingual (balanced)   | 3038           | 5.8              | 84.9               |
| `ViT-L-16-SigLIP2-256__webli`                        | Multilingual (high)       | 2830           | 23.8             | 85.0               |
| `ViT-L-16-SigLIP2-384__webli`                        | Multilingual (higher)     | 3057           | 51.7             | 85.5               |
| `ViT-SO400M-16-SigLIP2-384__webli`                   | Multilingual (top recall) | 3854           | 56.6             | 86.0               |
| `nllb-clip-large-siglip__v1`                         | Native UI language        | 4226           | 75.1             | 83.2               |
| `XLM-Roberta-Base-ViT-B-32__laion5b_s13b_b90k`       | Multilingual (fastest)    | 3030           | 3.2              | 75.2               |
| `XLM-Roberta-Large-ViT-H-14__frozen_laion5b_s13b_b90k` | Multilingual (broad)    | 4014           | 39.1             | 82.4               |

Memory and latency numbers are comparative estimates—actual usage varies with hardware acceleration, concurrency, and image decoding overhead.

### Switching to a different search model

1. Copy the desired model identifier (for example, `ViT-B-16-SigLIP2__webli`).
2. Open **Settings → Search & intelligence → Visual search → Advanced: search model**.
3. Paste the model name into **Search model** and save.
4. Open **Settings → Computers & background work → Background work** and run the **Visual search** job for **All** items to regenerate embeddings.
5. Optionally check server and machine-learning logs to verify clean processing.

If leftover embeddings from a prior model cause errors during re-indexing, revert to the previous model name, save, then repeat the steps above.

## Spoken words in videos

Search spoken dialogue inside your own videos using local Whisper transcription—speech audio is processed exclusively on this server or a home-network transcription worker and never leaves your network for Frameleaf Cloud.

### Enabling speech indexing

Open **Your preferences → Tools & sidebar → Spoken words**, pick a local server or LAN transcription worker supporting Whisper, and choose whether to index your entire library or specific albums you own. Indexing is off by default; once enabled, it backfills existing videos and automatically indexes newly added videos. Track progress and retry failed jobs in account controls or **Activity** after bringing a worker back online.

### Query syntax and results

Switch the search mode picker to **Spoken words**:

- **Literal terms** — typing `Paris 2024` requires both words to occur somewhere in the video (not necessarily adjacent).
- **Exact phrases** — wrap consecutive words in straight or smart double quotes (for example, `"ask not"`).
- **Normalization** — matching is case- and punctuation-insensitive without stemming; CJK characters match consecutively regardless of word segmentation (each character counts toward the 64-token query cap; oversized tokens and unclosed quotes are rejected).
- **Metadata filters** — combine spoken queries with date, album, and standard filter controls.

Matches group by video with quoted snippets and timestamps anchored to the original video timeline. Use **More videos** and **More moments in this video** to page through all hits without transcript-length truncation. Clicking a timestamp re-verifies access and jumps to the original timeline even if an edited version was trimmed (browsers unable to play the original format show the standard playback error rather than substituting an edited timeline).

### Scope, privacy, and index lifecycle

Only your own eligible videos are indexed and searchable—Locked items, owner suppression rules, trashed items, and unavailable sources are excluded from both matches and counts, and changing scope or privacy invalidates open result sets. Speech transcripts remain independent of Studio captions and edits. Silent videos complete cleanly with zero matches; long videos process in bounded audio chunks with resumable checkpoints (partial transcripts stay hidden until completion). Changing a source file's checksum, pinned Whisper model, or index version invalidates stale transcripts and schedules re-indexing automatically, with language auto-detected by the worker.

Disabling indexing hides results and cancels pending work while preserving stored transcripts; selecting **Delete speech index** permanently clears completed and partial transcripts without modifying original video files. Re-enabling indexing rebuilds the chosen scope cleanly. Concurrent setting edits from another tab or device are rejected until you refresh.

**Save Search**, **Create Workflow**, and **Play on TV** are not available in Spoken words mode, and opening a spoken-search link against an older server reports that the mode is unsupported rather than silently changing search modes.
