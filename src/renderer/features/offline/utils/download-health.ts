import type { AutomaticAlbumResult } from '/@/shared/types/offline';
import type { DownloadHealth } from '/@/shared/types/venue-control';

// A track can belong to several albums. Report it once, and only for this player account.
let latest: undefined | { health: DownloadHealth; serverId: string; userId: string };
export function downloadReport(serverId: string, userId: string) {
    const tracks = new Map<string, 'current' | 'pending' | 'unverified'>();
    function publish(state: DownloadHealth['state'], overnightUnverified?: number) {
        const health: DownloadHealth = {
            checkedAt: Date.now(),
            current: 0,
            pending: 0,
            state,
            total: tracks.size,
            unverified: 0,
        };
        for (const status of tracks.values()) health[status]++;
        if (health.unverified && overnightUnverified !== undefined) {
            health.overnightUnverified = overnightUnverified;
        }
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
        finish(source: 'scheduled' | 'startup', storage: Pick<Storage, 'getItem' | 'setItem'>) {
            // Only the count leaves this PC. A new track must not inherit another track's warning.
            const key = 'katiesamp-overnight-unverified:' + JSON.stringify([serverId, userId]);
            const unresolved = new Set<string>();
            for (const [id, status] of tracks) {
                if (status === 'unverified') unresolved.add(id);
            }
            const scheduled = source === 'scheduled';
            let confirmed = scheduled ? unresolved.size : 0;
            try {
                if (scheduled) {
                    storage.setItem(key, JSON.stringify([...unresolved]));
                } else if (unresolved.size) {
                    const saved: unknown = JSON.parse(storage.getItem(key) ?? '[]');
                    if (Array.isArray(saved)) {
                        for (const id of saved) {
                            if (unresolved.delete(id)) confirmed++;
                        }
                    }
                }
            } catch {
                // Missing history is not evidence of a failed check. Never retry audio for it.
            }
            publish('complete', confirmed);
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
