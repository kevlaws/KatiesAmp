import { useQueryClient } from '@tanstack/react-query';
import { Outlet } from 'react-router';

import { useAutomaticAlbumDownloads } from '/@/renderer/features/offline/hooks/use-automatic-album-downloads';
import { useJellyfinFadeSync } from '/@/renderer/features/player/audio-player/hooks/use-jellyfin-fades';
import { useVenuePlaylistControl } from '/@/renderer/features/player/hooks/use-venue-playlist-control';
import { useOfflinePlaylistSync } from '/@/renderer/features/playlists/hooks/use-offline-playlist-sync';
import { useServerLibraryAccessSync } from '/@/renderer/features/shared/hooks/use-server-library-controls';
import { useServerAuthenticated } from '/@/renderer/hooks/use-server-authenticated';
import { useCurrentServerId, useIsAdmin } from '/@/renderer/store';
import { useAutomaticAlbumDownloadSettings } from '/@/renderer/store/settings.store';
import { Center } from '/@/shared/components/center/center';
import { Spinner } from '/@/shared/components/spinner/spinner';
import { AuthState } from '/@/shared/types/types';

export const AuthenticationOutlet = () => {
    const authState = useServerAuthenticated();
    const automaticAlbumDownloads = useAutomaticAlbumDownloadSettings();
    const queryClient = useQueryClient();
    const serverId = useCurrentServerId();
    const { userId } = useIsAdmin();
    useVenuePlaylistControl(authState === AuthState.VALID, serverId, userId);
    useJellyfinFadeSync(authState === AuthState.VALID);
    useAutomaticAlbumDownloads({
        enabled: automaticAlbumDownloads.enabled,
        endTime: automaticAlbumDownloads.endTime,
        queryClient,
        serverId,
        startTime: automaticAlbumDownloads.startTime,
        userId: authState === AuthState.VALID ? userId : null,
    });
    useOfflinePlaylistSync(authState === AuthState.VALID, queryClient, serverId, userId);
    useServerLibraryAccessSync(authState === AuthState.VALID);

    if (authState === AuthState.LOADING) {
        return (
            <Center h="100vh" w="100%">
                <Spinner container />
            </Center>
        );
    }

    return <Outlet />;
};
