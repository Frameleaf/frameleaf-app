# Improving Facial Recognition Clusters

Large photo libraries can accumulate fragmented face clusters when photos arrive gradually. This staged clustering workflow builds dense core clusters first and then absorbs smaller appearances, cutting down on manual merging afterward.

:::warning[Resets existing people labels]
Running face recognition from scratch clears all previously named people. Take a [database backup](/administration/backup-and-restore#database-backups) before starting, and perform this tuning right after bulk importing before naming clusters.
:::

## Step 1: raise the initial cluster density

1. Open **Settings → Search & intelligence → Faces & identity** and expand **Advanced: face model and numbers**.
2. Optionally tighten **How alike two faces must be** (for instance, to `0.4`) if your library includes close relatives or look-alikes.
3. Raise **Photos needed before someone appears** to a strict starting threshold—roughly `20` for large libraries (~100,000+ assets) or `10` for medium libraries (~40,000+ assets)—so initial clusters form only around frequently photographed people.

## Step 2: rebuild clusters from scratch

1. Open **Settings → Computers & background work → Background work**.
2. Run **Face recognition → Start again from scratch** and wait for the queue to finish.

## Step 3: step the threshold down in passes

After the initial reset completes, gradually relax **Photos needed before someone appears** under **Faces & identity** and run **Catch up** jobs so less frequent faces attach cleanly to established clusters:

1. Lower **Photos needed before someone appears** to `10` (or `5` for medium libraries), save, and run **Face recognition → Catch up** in **Background work**.
2. Once that pass completes, lower the threshold again to `3`, save, and run **Face recognition → Catch up** once more.

:::tip[Experiment before naming people]
Optimal thresholds vary with library size and composition. Test a few passes before investing time naming people so you start from the cleanest clusters possible.
:::
