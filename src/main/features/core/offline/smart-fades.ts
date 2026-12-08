import type { CompanionEdges, FadeRecording, FadeRequest } from '/@/shared/types/smart-fades';

import { app, safeStorage } from 'electron';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createReadStream, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

import { companionRequest, parseCompanionPairing } from './companion-transport';

export const pairingAvailable = !app.isPackaged || /-beta(?:[.]|$)/.test(app.getVersion());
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
export let companionFadesEnabled = false;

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
if (pairingAvailable)
    void app.whenReady().then(() => {
        restore();
        active?.refresh();
        setInterval(() => active?.refresh(), 10000).unref();
    });

export async function pairCompanion(code: unknown, media: unknown) {
    if (!pairingAvailable || pairingBusy) throw new Error('Pairing is unavailable.');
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
        companionFadesEnabled = true;
        active.refresh();
        return pairingStatus();
    } finally {
        pairingBusy = false;
    }
}
export function pairingStatus() {
    restore();
    return {
        available: pairingAvailable,
        endpoint: active?.endpoint,
        error: active?.lastError(),
        lastSync: active?.lastSync(),
        paired: Boolean(active),
    };
}
function restore() {
    if (loaded || !pairingAvailable) return;
    loaded = true;
    try {
        if (existsSync(connectionFile())) {
            const saved = JSON.parse(
                safeStorage.decryptString(readFileSync(connectionFile())),
            ) as Connection;
            active = createSession(saved);
        } else if (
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
    companionFadesEnabled = Boolean(active);
}
const empty = (): Index => ({ byHash: {}, cursor: '', files: {} });
export async function resolveFade(
    q: FadeRequest,
    localPath: () => Promise<string | undefined>,
): Promise<FadeRecording | null> {
    restore();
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
const hashes = new Map<string, { result: Promise<string>; stamp: string }>();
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
