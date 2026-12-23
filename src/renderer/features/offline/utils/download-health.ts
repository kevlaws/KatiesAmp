import type { AutomaticAlbumResult } from '/@/shared/types/offline';
import type { DownloadHealth } from '/@/shared/types/venue-control';

// A track can belong to several albums. Report it once, and only for this player account.
let latest: undefined | { health: DownloadHealth; serverId: string; userId: string };
export function downloadReport(serverId: string, userId: string) {
    const tracks = new Map<string, 'current' | 'pending' | 'unverified'>();
    function publish(state: DownloadHealth['state']) {
        const health: DownloadHealth = {
            checkedAt: Date.now(),
            current: 0,
            pending: 0,
            state,
            total: tracks.size,
            unverified: 0,
        };
        for (const status of tracks.values()) health[status]++;
        // Venue Monitor rejects a complete report with pending tracks and keeps the old result.
        if (state === 'complete' && health.pending > 0) health.state = 'deferred';
        latest = { health, serverId, userId };
    }
    return {
        enable() {
            // Keep the last result across restarts until a new scan begins.
            if (getDownloadHealth(serverId, userId)?.state === 'disabled') publish('waiting');
        },
        expect(id: string) {
            tracks.set(id, 'pending');
        },
        publish,
        record(ids: string[], result: Pick<AutomaticAlbumResult, 'pending' | 'verified'>) {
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
            publish('checking');
        },
    };
}

export function getDownloadHealth(serverId: string, userId: string) {
    if (latest?.serverId === serverId && latest.userId === userId) return latest.health;
    return undefined;
}
