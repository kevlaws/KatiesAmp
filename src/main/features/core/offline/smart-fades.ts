import type { CompanionEdges, FadeRecording, FadeRequest } from '/@/shared/types/smart-fades';

import { app } from 'electron';
import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import { join } from 'node:path';

const endpoint = process.env.KATIESAMP_FADE_COMPANION;
const server = process.env.KATIESAMP_FADE_SERVER_UUID;
const mediaUrl = process.env.KATIESAMP_FADE_MEDIA_URL;
const reader = process.env.KATIESAMP_FADE_READER;
export const companionFadesEnabled =
    (!app.isPackaged || /-beta(?:[.]|$)/.test(app.getVersion())) &&
    Boolean(
        endpoint && /^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint) && server && reader && mediaUrl,
    );
type Change = {
    track: {
        analysis?: { smartFades?: CompanionEdges };
        availability: string;
        contentSha256: string;
        externalReferences?: { itemId: string; serverId: string }[];
        id: string;
        protectIntro?: boolean;
    };
    type: string;
};
type FileEntry = { hash: string; ids: string[]; protectIntro?: boolean };
type Index = {
    byHash: Record<string, CompanionEdges>;
    cursor: string;
    files: Record<string, FileEntry>;
};
const empty = (): Index => ({ byHash: {}, cursor: '', files: {} });
let data = empty();
let byId = new Map<string, FileEntry>();
let initial: Promise<void> | undefined;
let syncing: Promise<void> | undefined;
const cachePath = () =>
    join(
        app.getPath('userData'),
        'smart-fades-' +
            createHash('sha256')
                .update(server + '|' + mediaUrl)
                .digest('hex') +
            '.json',
    );
function index(value: Index) {
    const ids = new Map<string, FileEntry>();
    for (const file of Object.values(value.files)) for (const id of file.ids) ids.set(id, file);
    data = value;
    byId = ids;
}
function load() {
    return (initial ??= fs
        .readFile(cachePath(), 'utf8')
        .then((s) => index(JSON.parse(s)))
        .catch(() => {}));
}
function refresh() {
    if (!syncing)
        syncing = update()
            .catch(() => {})
            .finally(() => {
                syncing = undefined;
            });
}
async function update() {
    await load();
    let cursor = data.cursor;
    let next: Index | undefined;
    for (let page = 0; page < 100; page++) {
        const url = new URL('/api/v1/changes', endpoint);
        if (cursor) url.searchParams.set('after', cursor);
        url.searchParams.set('limit', '50');
        const res = await fetch(url, {
            headers: { Authorization: 'Bearer ' + reader },
            redirect: 'error',
            signal: AbortSignal.timeout(3500),
        });
        if (res.status === 410 && cursor) {
            cursor = '';
            next = { ...empty(), byHash: { ...data.byHash } };
            continue;
        }
        if (!res.ok) throw new Error('Companion unavailable');
        const batch = (await res.json()) as { items: Change[]; nextCursor: string };
        if (!batch.items.length) break;
        next ??= { byHash: { ...data.byHash }, cursor, files: { ...data.files } };
        for (const { track, type } of batch.items) {
            const edges = track.analysis?.smartFades;
            delete next.files[track.id];
            if (type !== 'upsert' || !/^[0-9a-f]{64}$/.test(track.contentSha256)) continue;
            if (valid(edges)) next.byHash[track.contentSha256] = edges;
            if (track.availability === 'available')
                next.files[track.id] = {
                    hash: track.contentSha256,
                    ids: (track.externalReferences ?? [])
                        .filter((r) => r.serverId === server)
                        .map((r) => r.itemId),
                    protectIntro: track.protectIntro === true,
                };
        }
        if (batch.nextCursor === cursor) throw new Error('Companion cursor did not advance');
        next.cursor = cursor = batch.nextCursor;
        if (batch.items.length < 50) break;
    }
    if (next) {
        const file = cachePath();
        await fs.writeFile(file + '.tmp', JSON.stringify(next));
        await fs.rename(file + '.tmp', file);
        index(next);
    }
}
function valid(e: CompanionEdges | undefined): e is CompanionEdges {
    return (
        !!e &&
        e.version === 1 &&
        Number.isSafeInteger(e.size) &&
        e.size > 0 &&
        Number.isFinite(e.duration) &&
        e.duration > 0 &&
        [e.intro, e.tail].every(
            (b) => Array.isArray(b) && b.length <= 280 && b.every(Number.isFinite),
        )
    );
}
if (companionFadesEnabled)
    void app.whenReady().then(() => {
        refresh();
        setInterval(refresh, 10000).unref();
    });

const hashes = new Map<string, { result: Promise<string>; stamp: string }>();
export async function resolveFade(
    q: FadeRequest,
    localPath: () => Promise<string | undefined>,
): Promise<FadeRecording | null> {
    if (
        !companionFadesEnabled ||
        q.serverUrl.replace(/\/$/, '') !== mediaUrl ||
        typeof q.id !== 'string'
    )
        return null;
    await load();
    const file = q.offline ? await localPath() : undefined;
    const item = byId.get(q.id);
    const hash = q.offline ? (file ? await digest(file) : undefined) : item?.hash;
    const edges = hash ? data.byHash[hash] : undefined;
    const protectIntro = item?.protectIntro === true;
    if (
        !hash ||
        !edges ||
        (!q.offline && (edges.size !== q.size || Math.abs(edges.duration - q.duration / 1000) >= 1))
    ) {
        return protectIntro ? { hash: null, protectIntro: true } : null;
    }
    return { edges, hash, protectIntro };
}
async function digest(path: string) {
    const stat = await fs.stat(path, { bigint: true });
    const stamp = [stat.size, stat.ctimeNs, stat.mtimeNs, stat.ino].join('/');
    const saved = hashes.get(path);
    if (saved?.stamp === stamp) return saved.result;
    const result = (async () => {
        const hash = createHash('sha256');
        for await (const bytes of createReadStream(path)) hash.update(bytes);
        const after = await fs.stat(path, { bigint: true });
        if ([after.size, after.ctimeNs, after.mtimeNs, after.ino].join('/') !== stamp)
            throw new Error('Download changed during read');
        return hash.digest('hex');
    })();
    hashes.set(path, { result, stamp });
    try {
        return await result;
    } catch (error) {
        if (hashes.get(path)?.result === result) hashes.delete(path);
        throw error;
    }
}
