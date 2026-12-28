import type { VerificationReason } from '/@/shared/types/offline';
import type {
    CompanionEdges,
    FadeRecording,
    FadeRequest,
    FadeScope,
    FadeUpdate,
    JellyfinFadeStatus,
} from '/@/shared/types/smart-fades';

import { app, safeStorage } from 'electron';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createReadStream, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

import { companionRequest, parseCompanionPairing } from './companion-transport';

type Connection = {
    certificate?: string;
    endpoint: string;
    mediaUrl: string;
    reader: string;
    server: string;
};
const connectionFile = () => join(app.getPath('userData'), 'companion-player-pairing.bin');
const legacy = {
    endpoint: process.env.KATIESAMP_FADE_COMPANION,
    mediaUrl: process.env.KATIESAMP_FADE_MEDIA_URL,
    reader: process.env.KATIESAMP_FADE_READER,
    server: process.env.KATIESAMP_FADE_SERVER_UUID,
};
let active: ReturnType<typeof createSession> | undefined;
let loaded = false;
let pairingBusy = false;
let refreshTimer: NodeJS.Timeout | undefined;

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
function startSync() {
    if (!active) return;
    active.refresh();
    refreshTimer ??= setInterval(() => active?.refresh(), 10000).unref();
}

void app.whenReady().then(() => {
    restore();
    startSync();
});

export async function pairCompanion(code: unknown, media: unknown) {
    if (pairingBusy) throw new Error('Pairing is already in progress.');
    if (typeof media !== 'string') throw new Error('Sign in to the music library first.');
    const library = new URL(media);
    if (
        !['http:', 'https:'].includes(library.protocol) ||
        library.username ||
        library.password ||
        library.search ||
        library.hash
    )
        throw new Error('Invalid music server.');
    if (!safeStorage.isEncryptionAvailable())
        throw new Error('Windows credential storage is unavailable.');
    const invitation = parseCompanionPairing(code);
    restore();
    pairingBusy = true;
    try {
        const reply = z
            .object({ serverId: z.string().uuid(), token: z.string().regex(/^[a-f0-9]{64}$/) })
            .parse(
                await companionRequest(
                    invitation.url + '/api/v1/pair',
                    invitation.ticket,
                    invitation.certificate,
                    'POST',
                ),
            );
        const saved: Connection = {
            certificate: invitation.certificate,
            endpoint: invitation.url,
            mediaUrl: library.href.replace(/\/$/, ''),
            reader: reply.token,
            server: reply.serverId,
        };
        const path = connectionFile();
        await fs.writeFile(path + '.tmp', safeStorage.encryptString(JSON.stringify(saved)), {
            mode: 0o600,
        });
        await fs.rename(path + '.tmp', path);
        await active?.settle();
        active = createSession(saved);
        startSync();
        return pairingStatus();
    } finally {
        pairingBusy = false;
    }
}
export function pairingStatus() {
    restore();
    return {
        endpoint: active?.endpoint,
        error: active?.lastError(),
        lastSync: active?.lastSync(),
        paired: Boolean(active),
    };
}
function restore() {
    if (loaded) return;
    loaded = true;
    try {
        if (existsSync(connectionFile())) {
            const saved = JSON.parse(
                safeStorage.decryptString(readFileSync(connectionFile())),
            ) as Connection;
            active = createSession(saved);
        } else if (
            (!app.isPackaged || app.getVersion().includes('-beta.')) &&
            legacy.endpoint &&
            /^http:\/\/127\.0\.0\.1:\d+$/.test(legacy.endpoint) &&
            legacy.reader &&
            legacy.server &&
            legacy.mediaUrl
        ) {
            active = createSession(legacy as Connection);
        }
    } catch {
        /* A lost Windows profile key requires re-pairing. */
    }
}
const empty = (): Index => ({ byHash: {}, cursor: '', files: {} });
type LibraryCache = {
    byHash: Record<string, CompanionEdges>;
    files: Map<string, LibraryEntry>;
    key: string;
    status: JellyfinFadeStatus;
};
type LibraryEntry = { hash: string; id: string; protectIntro: boolean; stamp: string };
export async function resolveFade(
    q: FadeRequest,
    localPath: () => Promise<string | undefined>,
): Promise<FadeRecording | null> {
    restore();
    if (q.userId && libraryCache?.key === scopeKey({ ...q, userId: q.userId })) {
        const match = libraryCache.files.get(q.id.replaceAll('-', '').toLowerCase());
        if (!match) return null;
        const edges = libraryCache.byHash[match.hash];
        if (q.offline) {
            const path = await localPath();
            if (!path || (await digest(path)) !== match.hash) return null;
        } else if (edges.size !== q.size || Math.abs(edges.duration - q.duration / 1000) >= 1)
            return null;
        return { edges, hash: match.hash, protectIntro: match.protectIntro };
    }
    return active ? active.lookup(q, localPath) : null;
}

function createSession({ certificate, endpoint, mediaUrl, reader, server }: Connection) {
    let lastSync: number | undefined;
    let lastError: string | undefined;
    let data = empty();
    let byId = new Map<string, FileEntry>();
    let initial: Promise<void> | undefined;
    let syncing: Promise<void> | undefined;
    const cachePath = () =>
        join(
            app.getPath('userData'),
            'smart-fades-' +
                createHash('sha256')
                    .update(server + '|' + mediaUrl + (certificate ? '|' + certificate : ''))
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
                .then(() => {
                    lastSync = Date.now();
                    lastError = undefined;
                })
                .catch((err: unknown) => {
                    lastError =
                        (err as { status?: number })?.status === 401
                            ? 'Pairing was revoked. Create a new code in Companion.'
                            : 'Companion is unavailable. Cached fades are available.';
                })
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
            let batch: { items: Change[]; nextCursor: string };
            try {
                if (certificate) {
                    batch = (await companionRequest(url.href, reader, certificate)) as typeof batch;
                } else {
                    const res = await fetch(url, {
                        headers: { Authorization: 'Bearer ' + reader },
                        redirect: 'error',
                        signal: AbortSignal.timeout(3500),
                    });
                    if (!res.ok)
                        throw Object.assign(new Error('Companion unavailable'), {
                            status: res.status,
                        });
                    batch = (await res.json()) as typeof batch;
                }
            } catch (err) {
                if ((err as { status?: number })?.status !== 410 || !cursor) throw err;
                cursor = '';
                next = { ...empty(), byHash: { ...data.byHash } };
                continue;
            }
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
    async function lookup(
        q: FadeRequest,
        localPath: () => Promise<string | undefined>,
    ): Promise<FadeRecording | null> {
        if (q.serverUrl.replace(/\/$/, '') !== mediaUrl || typeof q.id !== 'string') return null;
        await load();
        const file = q.offline ? await localPath() : undefined;
        const item = byId.get(q.id);
        const hash = q.offline ? (file ? await digest(file) : undefined) : item?.hash;
        const edges = hash ? data.byHash[hash] : undefined;
        const protectIntro = item?.protectIntro === true;
        if (
            !hash ||
            !edges ||
            (!q.offline &&
                (edges.size !== q.size || Math.abs(edges.duration - q.duration / 1000) >= 1))
        ) {
            return protectIntro ? { hash: null, protectIntro: true } : null;
        }
        return { edges, hash, protectIntro };
    }
    return {
        endpoint,
        lastError: () => lastError,
        lastSync: () => lastSync,
        lookup,
        refresh,
        settle: () => syncing,
    };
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
let libraryCache: LibraryCache | undefined;
let pending: Promise<unknown> = Promise.resolve();
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const idSchema = z.string().regex(/^[a-f0-9]{32}$/);
const manifest = z.object({
    baseRevision: sha.nullish(),
    byHash: z.record(sha, z.unknown()),
    items: z
        .array(z.object({ hash: sha, id: idSchema, protectIntro: z.boolean(), stamp: sha }))
        .max(50000),
    revision: sha,
    userId: idSchema,
    version: z.literal(1),
});
const scopeKey = (scope: FadeScope) =>
    createHash('sha256')
        .update(JSON.stringify([scope.serverId, scope.serverUrl.replace(/\/$/, ''), scope.userId]))
        .digest('hex');

// Only a fresh, account-scoped server response can authorize a replacement.
export function expectedAudioHash(
    scope: FadeScope,
    revision: string,
    song: { _serverId: string; duration: null | number; id: string; size: null | number },
    unavailable?: (reason: VerificationReason) => void,
) {
    if (
        song._serverId !== scope.serverId ||
        !libraryCache ||
        libraryCache.key !== scopeKey(scope) ||
        libraryCache.status.revision !== revision
    ) {
        unavailable?.('catalogue-unavailable');
        return;
    }
    const item = libraryCache.files.get(song.id.replaceAll('-', '').toLowerCase());
    if (!item) {
        unavailable?.('track-not-indexed');
        return;
    }
    const audio = libraryCache.byHash[item.hash];
    if (!audio) unavailable?.('analysis-missing');
    else if (song.size && audio.size !== song.size) unavailable?.('size-mismatch');
    else if (song.duration && Math.abs(audio.duration - song.duration / 1000) >= 1)
        unavailable?.('duration-mismatch');
    else return item.hash;
    return undefined;
}

// Serialise the initial disk read, account switches and writes. No login credentials on disk.
export function syncJellyfinFades(
    scope: FadeScope,
    update?: FadeUpdate,
): Promise<JellyfinFadeStatus> {
    const task = pending.then(async () => {
        if (!scope?.serverId || !scope.userId || !scope.serverUrl)
            throw new Error('Missing fade account');
        const key = scopeKey(scope);
        const path = join(app.getPath('userData'), 'jellyfin-fades-' + key + '.json');
        if (libraryCache?.key !== key) {
            libraryCache = undefined;
            try {
                const saved = await fs.readFile(path, 'utf8');
                const parsed = parseSnapshot(saved);
                if (parsed.denied === true) {
                    libraryCache = {
                        byHash: {},
                        files: new Map(),
                        key,
                        status: { count: 0, denied: true },
                    };
                } else {
                    const { byHash, files, revision } = validateManifest(scope, parsed);
                    libraryCache = {
                        byHash,
                        files,
                        key,
                        status: { count: files.size, lastSync: parsed.lastSync, revision },
                    };
                }
            } catch {
                /* A missing or damaged snapshot requires a full refresh. */
            }
        }
        if (update?.kind === 'denied' || update?.kind === 'changed') {
            const payload =
                update.kind === 'changed'
                    ? validateManifest(scope, parseSnapshot(update.body), libraryCache)
                    : undefined;
            const status = {
                count: payload?.files.size ?? 0,
                denied: !payload,
                lastSync: Date.now(),
                revision: payload?.revision,
            };
            const next = {
                byHash: payload?.byHash ?? {},
                files: payload?.files ?? new Map<string, LibraryEntry>(),
                key,
                status,
            };
            const disk = payload
                ? {
                      byHash: payload.byHash,
                      items: [...payload.files.values()],
                      lastSync: status.lastSync,
                      revision: payload.revision,
                      userId: payload.userId,
                      version: 1,
                  }
                : { denied: true };
            if (!payload) libraryCache = next;
            await fs.writeFile(path + '.tmp', JSON.stringify(disk));
            await fs.rename(path + '.tmp', path);
            libraryCache = next;
        } else if (update?.kind === 'unchanged' && libraryCache?.status.revision) {
            libraryCache.status.lastSync = Date.now();
        }
        return libraryCache?.status ?? { count: 0 };
    });
    pending = task.catch(() => undefined);
    return task;
}
function parseSnapshot(body: string) {
    if (typeof body !== 'string' || body.length > 24 * 1024 * 1024)
        throw new Error('Invalid fade data');
    return JSON.parse(body);
}
function validateManifest(scope: FadeScope, data: unknown, previous?: LibraryCache) {
    const incoming = manifest.parse(data);
    if (
        incoming.userId !== scope.userId.replaceAll('-', '').toLowerCase() ||
        (incoming.baseRevision && previous?.status.revision !== incoming.baseRevision)
    )
        throw new Error('Wrong Smart Fades account or revision');
    const byHash: Record<string, CompanionEdges> = {};
    const files = new Map<string, LibraryEntry>();
    for (const entry of incoming.items) {
        const old = incoming.baseRevision ? previous?.files.get(entry.id) : undefined;
        const value =
            incoming.byHash[entry.hash] ??
            (old?.hash === entry.hash && old.stamp === entry.stamp
                ? previous?.byHash[entry.hash]
                : undefined);
        if (files.has(entry.id) || !valid(value as CompanionEdges | undefined))
            throw new Error('Incomplete Smart Fades data');
        byHash[entry.hash] = value as CompanionEdges;
        files.set(entry.id, entry);
    }
    return { byHash, files, revision: incoming.revision, userId: incoming.userId };
}

const hashes = new Map<string, { result: Promise<string>; stamp: string }>();
export async function fileDigest(path: string, previous?: { hash: string; stamp: string }) {
    const stamp = await fileStamp(path);
    if (previous?.stamp === stamp) return previous;
    const saved = hashes.get(path);
    if (saved?.stamp === stamp) return { hash: await saved.result, stamp };
    const result = (async () => {
        const hash = createHash('sha256');
        for await (const bytes of createReadStream(path)) hash.update(bytes);
        if ((await fileStamp(path)) !== stamp) throw new Error('Download changed during read');
        return hash.digest('hex');
    })();
    hashes.set(path, { result, stamp });
    try {
        return { hash: await result, stamp };
    } catch (error) {
        if (hashes.get(path)?.result === result) hashes.delete(path);
        throw error;
    }
}

export async function fileStamp(path: string) {
    const stat = await fs.stat(path, { bigint: true });
    return [stat.size, stat.ctimeNs, stat.mtimeNs, stat.ino].join('/');
}

async function digest(path: string) {
    return (await fileDigest(path)).hash;
}
