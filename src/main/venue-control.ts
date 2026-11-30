import { app } from 'electron';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { VenuePoll, VenueReply } from '../shared/types/venue-control';

interface Pairing {
    deviceId: string;
    origin: string;
    token: string;
    userId: string;
}

let savedPairing: Pairing | undefined;

export async function pollVenueMonitor(input: VenuePoll): Promise<VenueReply> {
    let pairing: Pairing;
    try {
        pairing =
            savedPairing ??
            JSON.parse(
                await readFile(path.join(app.getPath('userData'), 'venue-monitor.json'), 'utf8'),
            );
    } catch {
        return { command: null, enabled: false };
    }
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
        pairing.userId !== input.userId ||
        pairing.deviceId !== input.deviceId
    )
        return { command: null, enabled: false };

    savedPairing = pairing;
    const response = await fetch(new URL('/api/playlist-player', origin), {
        body: JSON.stringify(input),
        headers: {
            Authorization: 'Bearer ' + pairing.token,
            'Content-Type': 'application/json',
            Origin: origin.origin,
        },
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(4500),
    });
    if (response.status === 401 || response.status === 403)
        return { command: null, enabled: false };
    if (!response.ok) throw new Error('Venue Monitor is unavailable');
    const { command, controlCommand } = await response.json();
    if (
        command &&
        (!['after', 'now'].includes(command.timing) ||
            !['album', 'playlist'].includes(command.kind) ||
            typeof command.name !== 'string' ||
            !/^[\w-]{1,128}$/.test(command.target) ||
            typeof command.id !== 'string' ||
            !Number.isFinite(command.remainingMs))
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
    return { command, controlCommand, enabled: true };
}
