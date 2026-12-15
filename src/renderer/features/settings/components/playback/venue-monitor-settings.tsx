import { useState } from 'react';

import { useVenuePairing } from '/@/renderer/features/player/hooks/use-venue-playlist-control';
import { SettingsSection } from '/@/renderer/features/settings/components/settings-section';
import { useAuthStore, useCurrentServer } from '/@/renderer/store/auth.store';
import { Button } from '/@/shared/components/button/button';
import { Stack } from '/@/shared/components/stack/stack';
import { ServerType } from '/@/shared/types/domain-types';

const messages = {
    checking: 'Checking the connection…',
    connected: 'Connected. Venue Monitor can change this player’s playlist.',
    disconnected: 'Import the pairing file for this PC from Change playlist in Venue Monitor.',
    retrying: 'Waiting for Venue Monitor. This player will reconnect automatically.',
};

export function VenueMonitorSettings() {
    const server = useCurrentServer();
    const api = window.api?.venuePlaylists;
    const status = useVenuePairing((state) => state.status);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    if (!api || server?.type !== ServerType.JELLYFIN || !server.userId) return null;
    const { userId } = server;
    const connect = async () => {
        setBusy(true);
        setError('');
        try {
            const result = await api.importPairing({
                deviceId: useAuthStore.getState().deviceId,
                userId,
            });
            if (result === 'paired') {
                useVenuePairing.setState(({ revision }) => ({
                    revision: revision + 1,
                    status: 'checking',
                }));
            } else if (result === 'invalid') {
                setError('Choose a valid pairing file for this PC and venue account.');
            } else if (result === 'rejected') {
                setError('Venue Monitor rejected the file. Download a new one for this PC.');
            } else if (result !== 'cancelled') {
                setError('Could not save a verified pairing. Check the connection and try again.');
            }
        } catch {
            setError('Could not import the pairing file.');
        } finally {
            setBusy(false);
        }
    };
    return (
        <SettingsSection
            options={[
                {
                    control: (
                        <Stack gap="xs">
                            <Button disabled={busy} onClick={connect} size="compact-sm">
                                Import pairing file
                            </Button>
                            {error && <small role="alert">{error}</small>}
                        </Stack>
                    ),
                    description: messages[status],
                    title: 'Remote playlist changes',
                },
            ]}
            title="Venue Monitor"
        />
    );
}
