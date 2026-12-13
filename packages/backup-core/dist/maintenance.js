import { UnsealError, blobId, openBlob } from './keys.js';
import { MissingBlobError, PACK_TARGET, PackWriter } from './repository.js';
const DAY = 86_400_000;
export const DEFAULT_RETENTION = { keepLast: 3, keepDays: 90, keepMonthly: 12 };
export function retain(snapshots, policy, now) {
    const keep = new Set(snapshots.slice(-Math.max(1, policy.keepLast)).map((snapshot) => snapshot.key));
    const month = (date) => date.getUTCFullYear() * 12 + date.getUTCMonth();
    const months = new Set();
    for (const snapshot of snapshots.toReversed()) {
        const time = new Date(snapshot.time);
        if (Number.isNaN(time.getTime()) || now.getTime() - time.getTime() <= policy.keepDays * DAY) {
            keep.add(snapshot.key);
        }
        else if (month(now) - month(time) < policy.keepMonthly && !months.has(month(time))) {
            months.add(month(time));
            keep.add(snapshot.key);
        }
    }
    return keep;
}
async function mark(repository, tree, live, visited, damaged, signal) {
    signal?.throwIfAborted();
    if (visited.has(tree)) {
        return;
    }
    visited.add(tree);
    live.add(tree);
    const read = async (id) => {
        try {
            return await repository.readBlob(id);
        }
        catch (error) {
            if (!damaged) {
                throw error;
            }
            if (!(error instanceof MissingBlobError)) {
                await repository.assertDamage(error);
                damaged(repository.index.get(id).pack);
            }
            return null;
        }
    };
    const data = await read(tree);
    if (!data) {
        return;
    }
    for (const entry of JSON.parse(data.toString()).entries) {
        if (entry.tree) {
            await mark(repository, entry.tree, live, visited, damaged, signal);
        }
        for (const id of entry.chunks ?? []) {
            live.add(id);
        }
        for (const list of entry.lists ?? []) {
            live.add(list);
            const ids = await read(list);
            for (let at = 0; ids && at < ids.length; at += 32) {
                live.add(ids.toString('hex', at, at + 32));
            }
        }
    }
}
export async function verify(repository, options = {}) {
    await repository.loadIndex(options.knownDamaged);
    const live = new Set();
    const visited = new Set();
    const damagedPacks = new Set();
    const hurt = (pack) => {
        if (!damagedPacks.has(pack)) {
            damagedPacks.add(pack);
            options.onDamage?.(pack);
        }
    };
    const report = {
        snapshots: 0,
        blobs: 0,
        damagedSnapshots: [],
        missing: [],
        packsRead: 0,
        damagedPacks: [],
        unsafe: 0,
        damagedIndexes: [...repository.damagedIndexes],
        newestComplete: false,
    };
    const snapshots = await repository.listSnapshots();
    const packs = (await repository.store.list('p/'))
        .map((object) => object.key)
        .sort()
        .filter((pack, index) => options.readPack?.(pack, index));
    const total = snapshots.length + packs.length;
    let done = 0;
    const step = () => options.onProgress?.({ done: done++, total });
    let newest = 0;
    for (const { key } of snapshots.toReversed()) {
        options.signal?.throwIfAborted();
        step();
        let tree;
        try {
            tree = (await repository.readSnapshot(key)).tree;
        }
        catch (error) {
            await repository.assertDamage(error);
            report.damagedSnapshots.push(key);
            continue;
        }
        await mark(repository, tree, live, visited, hurt, options.signal);
        report.snapshots++;
        if (key === snapshots.at(-1).key) {
            newest = live.size;
        }
    }
    report.damagedSnapshots.sort();
    report.blobs = live.size;
    report.missing = [...live].filter((id) => !repository.index.has(id)).sort();
    for (const pack of packs) {
        options.signal?.throwIfAborted();
        step();
        report.packsRead++;
        try {
            const body = await repository.store.get(pack);
            for (const entry of await repository.readTrailer(pack)) {
                const id = Buffer.from(entry.id, 'hex');
                const plain = openBlob(repository.keys, id, body.subarray(entry.offset, entry.offset + entry.length));
                if (!blobId(repository.keys, plain).equals(id)) {
                    throw new UnsealError();
                }
            }
        }
        catch (error) {
            await repository.assertDamage(error);
            hurt(pack);
        }
    }
    report.damagedPacks = [...damagedPacks].sort();
    const damaged = new Set([...repository.suspectPacks, ...damagedPacks]);
    report.newestComplete = newest > 0;
    let at = 0;
    for (const id of live) {
        const pack = repository.index.get(id)?.pack;
        if (pack && damaged.has(pack)) {
            report.unsafe++;
        }
        if (at++ < newest && (!pack || damaged.has(pack))) {
            report.newestComplete = false;
        }
    }
    if (report.damagedPacks.length > 0 && options.recordDamage !== false) {
        report.damageRecorded = await repository.recordDamagedPacks(report.damagedPacks).then(() => true, () => false);
    }
    return report;
}
export async function prune(repository, options = {}) {
    const now = options.now ?? new Date();
    const minAge = (options.minAgeDays ?? 90) * DAY;
    await repository.loadIndex();
    const snapshots = [];
    for (const { key } of await repository.listSnapshots()) {
        const { time, tree } = await repository.readSnapshot(key);
        snapshots.push({ key, time, tree });
    }
    const keep = options.keep
        ? new Set(options.keep(snapshots.map(({ key, time }) => ({ key, time }))))
        : retain(snapshots, options.policy ?? DEFAULT_RETENTION, now);
    const newest = snapshots.at(-1);
    if (newest) {
        keep.add(newest.key);
    }
    for (const key of keep) {
        if (!snapshots.some((snapshot) => snapshot.key === key)) {
            keep.delete(key);
        }
    }
    const live = new Set();
    const visited = new Set();
    for (const snapshot of snapshots.filter((item) => keep.has(item.key))) {
        await mark(repository, snapshot.tree, live, visited);
    }
    for (const id of live) {
        if (!repository.index.has(id)) {
            throw new MissingBlobError(id);
        }
    }
    const needed = new Map();
    for (const [id, location] of repository.index) {
        if (live.has(id)) {
            const blobs = needed.get(location.pack) ?? [];
            blobs.push({ id, location });
            needed.set(location.pack, blobs);
        }
    }
    const writer = new PackWriter(repository, options.packTarget ?? PACK_TARGET);
    const remove = [];
    let repackedPacks = 0;
    let copiedBytes = 0;
    const moves = [];
    for (const pack of await repository.store.list('p/')) {
        if (now.getTime() - pack.modified.getTime() < minAge) {
            continue;
        }
        const blobs = needed.get(pack.key) ?? [];
        const bytes = blobs.reduce((sum, blob) => sum + blob.location.length, 0);
        if (bytes === 0) {
            remove.push(pack);
        }
        else if (bytes < pack.size * (options.repackBelow ?? 0.5)) {
            remove.push(pack);
            repackedPacks++;
            copiedBytes += bytes;
            moves.push(async () => {
                for (const { id, location } of blobs) {
                    const range = { start: location.offset, end: location.offset + location.length };
                    const blob = await repository.store.get(pack.key, range);
                    openBlob(repository.keys, Buffer.from(id, 'hex'), blob);
                    await writer.addSealed(Buffer.from(id, 'hex'), blob);
                }
            });
        }
    }
    const removedSnapshots = snapshots.filter((snapshot) => !keep.has(snapshot.key)).map((snapshot) => snapshot.key);
    if (options.dryRun) {
        return {
            keptSnapshots: keep.size,
            removedSnapshots,
            deletedPacks: remove.length,
            repackedPacks,
            freedBytes: remove.reduce((sum, pack) => sum + pack.size, 0) - copiedBytes,
        };
    }
    for (const key of removedSnapshots) {
        options.onRemove?.(key);
        await repository.store.delete(key);
    }
    for (const move of moves) {
        await move();
    }
    await writer.flush();
    const gone = new Set(remove.map((pack) => pack.key));
    for (const [id, location] of repository.index) {
        if (gone.has(location.pack)) {
            repository.index.delete(id);
        }
    }
    if (remove.length > 0 || repository.damagedIndexes.length > 0 || (await repository.store.list('i/')).length > 8) {
        await repository.rewriteIndex();
    }
    for (const pack of remove) {
        await repository.store.delete(pack.key);
    }
    if (remove.length > 0) {
        await repository.removeSettledDamageNotes();
    }
    return {
        keptSnapshots: keep.size,
        removedSnapshots,
        deletedPacks: remove.length,
        repackedPacks,
        freedBytes: remove.reduce((sum, pack) => sum + pack.size, 0) - writer.storedBytes,
    };
}
