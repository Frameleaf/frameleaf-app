import { chunkStream } from './chunker.js';
import { blobId } from './keys.js';
import { PackWriter, checkSnapshotId } from './repository.js';
import { encodeTree, safeName } from './tree.js';
const INLINE_CHUNKS = 1024;
const LIST_CHUNKS = 32_768;
class SourceError extends Error {
}
async function* guarded(open) {
    try {
        for await (const part of open()) {
            yield part;
        }
    }
    catch (error) {
        throw new SourceError(error instanceof Error ? error.message : String(error));
    }
}
const same = (before, now) => before.type === 'file' &&
    (before.key !== undefined && now.key !== undefined
        ? before.key === now.key
        : before.size === now.size && before.mtime === now.mtime);
export async function backup(repository, source, options = {}) {
    options.signal?.throwIfAborted();
    checkSnapshotId(options.snapshotId);
    await repository.loadIndex(options.knownDamaged);
    const data = new PackWriter(repository, options.packTarget);
    const trees = new PackWriter(repository, options.packTarget);
    const problems = [];
    const stats = { files: 0, folders: 0, bytes: 0, storedBytes: 0 };
    const unnoted = [];
    let unchanged = 0;
    const parent = options.parent === undefined ? await repository.newestSnapshot() : options.parent;
    const store = async (writer, plain) => {
        const id = blobId(repository.keys, plain);
        await writer.add(id, plain);
        return id.toString('hex');
    };
    const report = (reading = 0) => options.onProgress?.({ files: stats.files, bytes: stats.bytes + reading, storedBytes: data.storedBytes });
    const readFile = async (path) => {
        const ids = [];
        let bytes = 0;
        for await (const chunk of chunkStream(guarded(() => source.read(path)), repository.config.chunker, repository.gear)) {
            options.signal?.throwIfAborted();
            ids.push(await store(data, chunk));
            bytes += chunk.length;
            report(bytes);
        }
        return { ids, bytes };
    };
    const readList = async (id) => {
        try {
            return await repository.readBlob(id);
        }
        catch (error) {
            const damaged = await repository.assertDamage(error).then(() => true, () => false);
            const pack = repository.index.get(id)?.pack;
            if (damaged && pack) {
                await repository.recordDamagedPacks([pack]).catch(() => {
                    unnoted.push(pack);
                    repository.suspectPacks.add(pack);
                });
            }
            return null;
        }
    };
    const held = async (before) => {
        if (before.type !== 'file' || !(before.chunks ?? []).every((id) => repository.holds(id))) {
            return false;
        }
        for (const list of before.lists ?? []) {
            const ids = repository.holds(list) ? await readList(list) : null;
            if (!ids) {
                return false;
            }
            for (let at = 0; at < ids.length; at += 32) {
                if (!repository.holds(ids.toString('hex', at, at + 32))) {
                    return false;
                }
            }
        }
        return true;
    };
    const file = async (path, now, before) => {
        const { size: _, ...rest } = now;
        if (before && same(before, now) && (await held(before))) {
            unchanged++;
            return {
                ...rest,
                size: before.size,
                ...(before.lists ? { lists: before.lists } : { chunks: before.chunks ?? [] }),
            };
        }
        let read;
        try {
            read = await readFile(path);
            if (read.bytes !== now.size) {
                read = await readFile(path);
                if (read.bytes !== now.size) {
                    problems.push({ path, message: 'This file changed while it was being backed up' });
                }
            }
        }
        catch (error) {
            if (!(error instanceof SourceError)) {
                throw error;
            }
            problems.push({ path, message: error.message });
            if (before && (await held(before))) {
                options.onKept?.(path, before.size);
                return before;
            }
            return null;
        }
        if (read.ids.length <= INLINE_CHUNKS) {
            return { ...rest, size: read.bytes, chunks: read.ids };
        }
        const lists = [];
        for (let at = 0; at < read.ids.length; at += LIST_CHUNKS) {
            lists.push(await store(trees, Buffer.from(read.ids.slice(at, at + LIST_CHUNKS).join(''), 'hex')));
        }
        return { ...rest, size: read.bytes, lists };
    };
    const totals = (tree, entries) => ({
        tree,
        files: entries.reduce((sum, entry) => sum + (entry.type === 'file' ? 1 : (entry.files ?? 0)), 0),
        bytes: entries.reduce((sum, entry) => sum + (entry.type === 'symlink' ? 0 : entry.size), 0),
    });
    const folder = async (path, beforeTree) => {
        const before = new Map();
        const listing = beforeTree ? await readList(beforeTree) : null;
        const earlierTree = listing && JSON.parse(listing.toString()).entries;
        for (const entry of earlierTree ?? []) {
            before.set(entry.name, entry);
        }
        const entries = [];
        let listed = [];
        try {
            listed = await source.list(path);
        }
        catch (error) {
            problems.push({ path, message: error instanceof Error ? error.message : String(error) });
            if (earlierTree) {
                return totals(await store(trees, encodeTree(earlierTree)), earlierTree);
            }
        }
        let suspects = repository.suspectPacks.size;
        for (let at = 0;; at++) {
            if (path.length === 0) {
                const tree = before.get(listed[at]?.name ?? '')?.tree;
                if (tree) {
                    await readList(tree);
                }
                if (repository.suspectPacks.size > suspects) {
                    suspects = repository.suspectPacks.size;
                    await data.flush();
                    await trees.flush();
                    entries.length = 0;
                    problems.length = 0;
                    Object.assign(stats, { files: 0, folders: 0, bytes: 0 });
                    unchanged = 0;
                    options.onRestart?.();
                    at = -1;
                    continue;
                }
            }
            const now = listed[at];
            if (!now) {
                break;
            }
            options.signal?.throwIfAborted();
            const child = [...path, now.name];
            if (!safeName(now.name)) {
                problems.push({ path: child, message: 'This name can’t be stored: it would not restore inside its folder' });
                continue;
            }
            const earlier = before.get(now.name);
            if (now.unreadable !== undefined) {
                problems.push({ path: child, message: now.unreadable });
                if (earlier) {
                    if (earlier.type === 'symlink') {
                        entries.push(earlier);
                    }
                    else if (earlier.type === 'file') {
                        if (await held(earlier)) {
                            entries.push(earlier);
                            stats.files++;
                            stats.bytes += earlier.size;
                            options.onKept?.(child, earlier.size);
                        }
                    }
                    else if (earlier.type === 'dir' && earlier.tree && repository.holds(earlier.tree)) {
                        entries.push(earlier);
                        stats.folders++;
                        stats.files += earlier.files ?? 0;
                        stats.bytes += earlier.size;
                        options.onKept?.(child, earlier.size);
                    }
                }
                continue;
            }
            if (now.type === 'dir') {
                const { size: _, ...rest } = now;
                const below = await folder(child, earlier?.type === 'dir' ? earlier.tree : undefined);
                entries.push({ ...rest, size: below.bytes, files: below.files, tree: below.tree });
                stats.folders++;
            }
            else if (now.type === 'symlink') {
                entries.push({ ...now, size: 0 });
            }
            else {
                const stored = await file(child, now, earlier);
                if (stored) {
                    entries.push(stored);
                    stats.files++;
                    stats.bytes += stored.size;
                    report();
                }
            }
        }
        return totals(await store(trees, encodeTree(entries)), entries);
    };
    let tree;
    try {
        tree = (await folder([], parent?.snapshot.tree)).tree;
        options.signal?.throwIfAborted();
    }
    catch (error) {
        if (options.signal?.aborted) {
            await data.flush();
        }
        throw error;
    }
    await data.flush();
    await trees.flush();
    await repository.writeIndex([...data.written, ...trees.written]);
    options.signal?.throwIfAborted();
    stats.storedBytes = data.storedBytes + trees.storedBytes;
    const written = await repository.writeSnapshot({
        time: (options.time ?? new Date()).toISOString(),
        tree,
        parent: parent?.key ?? null,
        stats,
    }, options.sequence, options.signal, options.snapshotId);
    return { ...written, problems, unchanged, unnoted };
}
