import type { AutomaticAlbumResult } from '/@/shared/types/offline';
import type { DownloadHealth, DownloadIssue, VenueReply } from '/@/shared/types/venue-control';

function label(value: string | undefined, fallback: string) {
    const text = value?.replace(/\s+/g, ' ').trim();
    if (
        !text ||
        /\\|:\/\/|^\/|[?&](?:key|token|api_key)=/i.test(text) ||
        Array.from(text).some((char) => char.charCodeAt(0) < 32)
    )
        return fallback;
    return Array.from(text).slice(0, 160).join('');
}

function savedReason(value: unknown): DownloadIssue['reason'] {
    switch (value) {
        case 'analysis-missing':
        case 'catalogue-unavailable':
        case 'duration-mismatch':
        case 'size-mismatch':
        case 'track-not-indexed':
            return value;
        default:
            return 'previous-check';
    }
}

// A track can belong to several albums. Report it once, and only for this player account.
let latest:
    | undefined
    | { health: DownloadHealth; issues: DownloadIssue[]; serverId: string; userId: string };
export function downloadReport(serverId: string, userId: string) {
    const tracks = new Map<string, 'current' | 'pending' | 'unverified'>();
    const names = new Map<string, { album: string; artist: string; title: string }>();
    const reasons = new Map<string, DownloadIssue['reason']>();
    function publish(state: DownloadHealth['state'], issues?: DownloadIssue[]) {
        const health: DownloadHealth = {
            checkedAt: Date.now(),
            current: 0,
            pending: 0,
            state,
            total: tracks.size,
            unverified: 0,
        };
        for (const status of tracks.values()) health[status]++;
        if (health.unverified && issues) {
            health.overnightUnverified = issues.length;
        }
        // Venue Monitor rejects a complete report with pending tracks and keeps the old result.
        if (state === 'complete' && health.pending > 0) health.state = 'deferred';
        latest = { health, issues: issues ?? [], serverId, userId };
    }
    return {
        enable() {
            // Keep the last result across restarts until a new scan begins.
            if (getDownloadHealth(serverId, userId)?.state === 'disabled') publish('waiting');
        },
        expect(id: string, song: { artistName: string; name: string }, album: string) {
            if (song && !names.has(id))
                names.set(id, { album, artist: song.artistName, title: song.name });
            tracks.set(id, 'pending');
        },
        finish(source: 'scheduled' | 'startup', storage: Pick<Storage, 'getItem' | 'setItem'>) {
            // Store only IDs and reasons locally. Rejoin the current inventory on restart.
            const key = 'katiesamp-overnight-unverified:' + JSON.stringify([serverId, userId]);
            const scheduled = source === 'scheduled';
            const confirmed = new Map<string, DownloadIssue['reason']>();
            if (scheduled) {
                for (const [id, status] of tracks) {
                    if (status === 'unverified')
                        confirmed.set(id, reasons.get(id) ?? 'previous-check');
                }
            }
            try {
                if (scheduled) {
                    storage.setItem(key, JSON.stringify([...confirmed]));
                } else {
                    const saved: unknown = JSON.parse(storage.getItem(key) ?? '[]');
                    if (Array.isArray(saved)) {
                        for (const entry of saved) {
                            // Older players saved just the IDs.
                            const [id, reason] = Array.isArray(entry) ? entry : [entry];
                            if (tracks.get(id) === 'unverified')
                                confirmed.set(id, savedReason(reason));
                        }
                    }
                }
            } catch {
                // Missing history is not evidence of a failed check. Never retry audio for it.
            }
            const issues: DownloadIssue[] = [];
            for (const [id, reason] of confirmed) {
                const name = names.get(id);
                issues.push({
                    album: label(name?.album, 'Unknown collection'),
                    artist: label(name?.artist, 'Unknown artist'),
                    reason,
                    title: label(name?.title, 'Untitled track'),
                });
            }
            publish('complete', issues);
        },
        publish,
        record(
            ids: string[],
            result: Pick<AutomaticAlbumResult, 'pending' | 'reasons' | 'verified'>,
        ) {
            for (const { id, reason } of result.reasons ?? []) reasons.set(id, reason);
            const verified = new Set(result.verified);
            const pending = new Set(result.pending);
            for (const id of ids) {
                if (verified.has(id)) tracks.set(id, 'current');
                else if (!pending.has(id) && tracks.get(id) !== 'current')
                    tracks.set(id, 'unverified');
            }
            publish('checking');
        },
        start() {
            tracks.clear();
            names.clear();
            reasons.clear();
            publish('checking');
        },
    };
}

export function getDownloadHealth(serverId: string, userId: string) {
    if (latest?.serverId === serverId && latest.userId === userId) return latest.health;
    return undefined;
}

// Older monitors ignore the marker. Only send the next requested part of this exact report.
export function getDownloadIssues(
    serverId: string,
    userId: string,
    request?: VenueReply['downloadIssueRequest'],
) {
    if (latest?.serverId !== serverId || latest.userId !== userId || !latest.issues.length) return;
    const {
        health: { checkedAt },
        issues,
    } = latest;
    if (
        !request ||
        request.checkedAt !== checkedAt ||
        !Number.isSafeInteger(request.offset) ||
        request.offset < 0 ||
        request.offset >= issues.length
    )
        return { checkedAt };
    const { offset } = request;
    const tracks: DownloadIssue[] = [];
    const encoder = new TextEncoder();
    let bytes = 0;
    for (const issue of issues.slice(offset, offset + 25)) {
        bytes += encoder.encode(JSON.stringify(issue)).length + 1;
        if (bytes > 8192) break;
        tracks.push(issue);
    }
    return { checkedAt, offset, tracks };
}
