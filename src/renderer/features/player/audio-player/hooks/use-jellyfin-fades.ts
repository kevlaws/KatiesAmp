import type { FadeScope, JellyfinFadeStatus } from '/@/shared/types/smart-fades';

import { useEffect } from 'react';
import { create } from 'zustand';

import { controller } from '/@/renderer/api/controller';
import { useCurrentServer } from '/@/renderer/store/auth.store';
import { ServerType } from '/@/shared/types/domain-types';

type LibraryStatus = JellyfinFadeStatus & {
    cached?: boolean;
    refresh?: () => void;
    scope?: FadeScope;
};
const useSnapshot = create<LibraryStatus>(() => ({ count: 0 }));
let confirmLibrary: (() => Promise<void>) | undefined;
let initialSync: Promise<void> | undefined;

export async function confirmAutomaticLibrary(
    serverId: string,
    userId?: null | string,
    reason: 'scheduled' | 'startup' = 'scheduled',
) {
    const confirm = confirmLibrary;
    if (!confirm) return;
    // The startup report can share the sign-in request without triggering another sync.
    if (reason === 'startup') await initialSync;
    else await confirm();
    const { cached, revision, scope } = useSnapshot.getState();
    if (
        confirm === confirmLibrary &&
        revision &&
        scope &&
        scope.serverId === serverId &&
        scope.userId === userId
    )
        return { cached, revision, scope };
    return undefined;
}
export function useJellyfinFades() {
    const server = useCurrentServer();
    const status = useSnapshot();
    return status.scope &&
        status.scope.serverId === server?.id &&
        status.scope.serverUrl === server.url &&
        status.scope.userId === server.userId
        ? status
        : undefined;
}

export function useJellyfinFadeSync(enabled: boolean) {
    const server = useCurrentServer();
    const serverId = server?.id;
    const userId = server?.userId;
    const serverUrl = server?.url;
    const type = server?.type;
    useEffect(() => {
        const offline = window.api?.offline;
        if (
            !offline?.jellyfinFades ||
            type !== ServerType.JELLYFIN ||
            !serverId ||
            !userId ||
            !serverUrl
        )
            return;
        const scope = { serverId, serverUrl, userId };
        const abort = new AbortController();
        let running: Promise<void> | undefined;
        let timer: ReturnType<typeof setTimeout>;
        let local: JellyfinFadeStatus | undefined;
        // Share the in-flight check when startup coincides with an automatic window.
        const sync = (): Promise<void> => {
            running ??= refresh().finally(() => {
                running = undefined;
            });
            return running;
        };
        const refresh = async () => {
            try {
                if (!local) {
                    local = await offline.jellyfinFades(scope);
                    if (abort.signal.aborted) return;
                    if (local.revision || local.denied)
                        useSnapshot.setState(
                            { ...local, cached: true, refresh: sync, scope },
                            true,
                        );
                }
                if (!enabled) return;
                const update = await controller.getJellyfinFades({
                    apiClientProps: { serverId, signal: abort.signal },
                    revision: local.revision,
                });
                if (abort.signal.aborted) return;
                if (!update) {
                    if (local.revision) useSnapshot.setState({ cached: true });
                    return;
                }
                local = await offline.jellyfinFades(scope, update);
                if (!abort.signal.aborted)
                    useSnapshot.setState({ ...local, refresh: sync, scope }, true);
            } catch {
                // A temporary outage must not clear previously verified offline data.
                if (!abort.signal.aborted && local?.revision)
                    useSnapshot.setState({ cached: true });
            }
        };
        const clearScope = () => {
            if (confirmLibrary === sync) {
                confirmLibrary = undefined;
                initialSync = undefined;
            }
            abort.abort();
            useSnapshot.setState({ count: 0 }, true);
        };
        const initial = sync();
        if (!enabled) return clearScope;

        initialSync = initial;
        confirmLibrary = sync;
        const interval = setInterval(sync, 15 * 60_000);
        const unsubscribe = offline.onDownloadProgress((task) => {
            if (task.serverId !== serverId || task.state !== 'complete') return;
            clearTimeout(timer);
            timer = setTimeout(sync, 5000);
        });
        window.addEventListener('online', sync);
        return () => {
            clearScope();
            clearInterval(interval);
            clearTimeout(timer);
            unsubscribe();
            window.removeEventListener('online', sync);
        };
    }, [enabled, serverId, serverUrl, type, userId]);
}
