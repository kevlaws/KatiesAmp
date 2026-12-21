const HOUR_MS = 60 * 60 * 1000;

export const getPlaylistLookupStatus = (error: unknown) =>
    error instanceof Error && 'httpStatus' in error && typeof error.httpStatus === 'number'
        ? error.httpStatus
        : undefined;

// One instance per signed-in server session. Only background membership lookups wait.
export const createOfflinePlaylistBackoff = (now = Date.now) => {
    const retryAt = new Map<string, number>();

    return {
        clear: (id: string) => retryAt.delete(id),
        defer: (id: string, status: number | undefined) => {
            if (status !== 403 && status !== 404 && status !== 410) return;

            const hours = retryAt.has(id) ? 6 : 1;
            retryAt.set(id, now() + hours * HOUR_MS);
            return hours;
        },
        isDeferred: (id: string) => (retryAt.get(id) ?? 0) > now(),
    };
};
