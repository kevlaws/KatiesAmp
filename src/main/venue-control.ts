import { app, type BrowserWindow, dialog, safeStorage } from 'electron';
import { existsSync } from 'node:fs';
import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type {
    PairingResult,
    VenueIdentity,
    VenuePoll,
    VenueReply,
} from '../shared/types/venue-control';
import type { MorningUpdates, SoftwareReport } from './morning-updates';

interface Pairing {
    deviceId: string;
    origin: string;
    token: string;
    userId: string;
}

let savedPairing: Pairing | undefined;
let importing = false;
const encryptedFile = () => path.join(app.getPath('userData'), 'venue-monitor.bin');
export const hasPlayerPairing = () =>
    existsSync(encryptedFile()) ||
    existsSync(path.join(app.getPath('userData'), 'venue-monitor.json'));

export async function importVenuePairing(
    window: BrowserWindow,
    identity: VenueIdentity,
): Promise<PairingResult> {
    if (importing) return 'cancelled';
    importing = true;
    try {
        const { filePaths } = await dialog.showOpenDialog(window, {
            filters: [{ extensions: ['json'], name: 'Venue Monitor pairing file' }],
            properties: ['openFile'],
            title: 'Import Venue Monitor pairing file',
        });
        const file = filePaths[0];
        if (!file) return 'cancelled';
        let pairing: Pairing | undefined;
        try {
            const info = await stat(file);
            if (!info.isFile() || info.size > 4096) return 'invalid';
            pairing = parsePairing(await readFile(file, 'utf8'), identity);
        } catch {
            return 'invalid';
        }
        if (!pairing) return 'invalid';
        const { response } = await dialog.showMessageBox(window, {
            buttons: ['Cancel', 'Connect'],
            cancelId: 0,
            defaultId: 0,
            detail: 'Only connect if this is your Venue Monitor address. This replaces any saved pairing on this PC.',
            message: 'Allow playlist changes from ' + pairing.origin + '?',
            type: 'question',
        });
        if (response !== 1) return 'cancelled';
        // Verify without reporting playback or consuming a pending switch.
        const { deviceId, userId } = pairing;
        const check = await post(pairing, '/api/playlist-player/check', { deviceId, userId });
        if (check.status === 401 || check.status === 403) return 'rejected';
        if (!check.ok || (await check.json())?.paired !== true) return 'unavailable';
        const filePath = encryptedFile();
        const data = safeStorage.encryptString(JSON.stringify(pairing));
        await writeFile(filePath + '.tmp', data, { mode: 0o600 });
        await rename(filePath + '.tmp', filePath);
        savedPairing = pairing;
        return 'paired';
    } catch {
        return 'unavailable';
    } finally {
        importing = false;
    }
}

export async function pollVenueMonitor(
    input: VenuePoll,
    fullControls: boolean,
    updates?: MorningUpdates,
): Promise<VenueReply> {
    let pairing: Pairing | undefined;
    try {
        pairing = savedPairing ?? parsePairing(await readPairing(), input);
    } catch {
        return { command: null, enabled: false };
    }
    const { current, deviceId, receipt, userId } = input;
    if (!pairing || pairing.userId !== userId || pairing.deviceId !== deviceId)
        return { command: null, enabled: false };
    savedPairing ??= pairing;
    const software = updates?.report();
    const requested = performance.now();
    // A server predating playlist-only access must not deliver commands to a stable player.
    const response = fullControls
        ? await post(pairing, '/api/playlist-player', input)
        : await post(pairing, '/api/playlist-player/switches', {
              current,
              deviceId,
              downloadHealth: input.downloadHealth,
              downloadIssues: input.downloadIssues,
              receipt,
              software,
              userId,
          });
    if (savedPairing !== pairing) return { command: null, enabled: false };
    if (response.status === 401 || response.status === 403)
        return { command: null, enabled: false };
    if (!response.ok) throw new Error('Venue Monitor is unavailable');
    const reply = await response.json();
    const { command } = reply;
    const controlCommand = fullControls ? reply.controlCommand : undefined;
    if (
        command &&
        (!['after', 'now'].includes(command.timing) ||
            !['album', 'playlist'].includes(command.kind) ||
            typeof command.name !== 'string' ||
            !/^[\w-]{1,128}$/.test(command.target) ||
            typeof command.id !== 'string' ||
            typeof command.track !== 'string' ||
            !['paused', 'playing', 'stopped'].includes(command.playback) ||
            !Number.isFinite(command.remainingMs) ||
            command.remainingMs <= 0)
    )
        throw new Error('Invalid venue playlist change');
    if (
        controlCommand &&
        (!['fade-in', 'fade-out', 'pause', 'play', 'queue', 'skip', 'volume'].includes(
            controlCommand.action,
        ) ||
            typeof controlCommand.id !== 'string' ||
            typeof controlCommand.track !== 'string' ||
            !Number.isFinite(controlCommand.remainingMs) ||
            controlCommand.remainingMs <= 0 ||
            (controlCommand.action === 'queue' &&
                (!Array.isArray(controlCommand.ids) ||
                    controlCommand.ids.length > 5 ||
                    controlCommand.ids.some(
                        (id: unknown) => typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id),
                    ) ||
                    typeof controlCommand.expectedQueue !== 'string')) ||
            (controlCommand.action === 'volume' &&
                (!Number.isInteger(controlCommand.volume) ||
                    controlCommand.volume < 0 ||
                    controlCommand.volume > 100)))
    )
        throw new Error('Invalid venue player control');
    if (software && updates && performance.now() - requested < 5000 && savedPairing === pairing) {
        updates.receive(
            deviceId,
            reply.updatePlan,
            software,
            current.playback !== 'stopped' && current.playback !== 'paused',
            !!command || !!controlCommand,
        );
    }
    return {
        command,
        controlCommand,
        downloadIssueRequest: reply.downloadIssueRequest,
        enabled: true,
    };
}

function parsePairing(text: string, input: VenueIdentity): Pairing | undefined {
    const pairing: Pairing = JSON.parse(text.replace(/^\uFEFF/, ''));
    const origin = new URL(pairing.origin);
    const local = ['127.0.0.1', '[::1]', 'localhost'].includes(origin.hostname);
    if (
        !(origin.protocol === 'https:' || (local && origin.protocol === 'http:')) ||
        origin.username ||
        origin.password ||
        origin.pathname !== '/' ||
        origin.search ||
        origin.hash ||
        typeof pairing.token !== 'string' ||
        !/^[\w-]{43}$/.test(pairing.token) ||
        !input.userId ||
        !input.deviceId ||
        pairing.userId !== input.userId ||
        pairing.deviceId !== input.deviceId
    )
        return undefined;
    return {
        deviceId: input.deviceId,
        origin: origin.origin,
        token: pairing.token,
        userId: input.userId,
    };
}

function post(
    pairing: Pairing,
    endpoint: string,
    body: VenueIdentity | (VenuePoll & { software?: SoftwareReport }),
) {
    let payload = JSON.stringify(body);
    // Preserve playback receipts if unusually long queue labels fill the 16 KiB request.
    if (
        'downloadIssues' in body &&
        body.downloadIssues?.tracks &&
        Buffer.byteLength(payload) > 16384
    ) {
        const { checkedAt, offset, tracks } = body.downloadIssues;
        payload = JSON.stringify({
            ...body,
            downloadIssues: { checkedAt, offset, tracks: tracks.slice(0, 1) },
        });
        if (Buffer.byteLength(payload) > 16384)
            payload = JSON.stringify({ ...body, downloadIssues: undefined });
    }
    return fetch(new URL(endpoint, pairing.origin), {
        body: payload,
        headers: {
            Authorization: 'Bearer ' + pairing.token,
            'Content-Type': 'application/json',
            Origin: pairing.origin,
        },
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(4500),
    });
}

async function readPairing() {
    try {
        return safeStorage.decryptString(await readFile(encryptedFile()));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        // Existing manually paired players can upgrade without another trip to the venue.
        return readFile(path.join(app.getPath('userData'), 'venue-monitor.json'), 'utf8');
    }
}
