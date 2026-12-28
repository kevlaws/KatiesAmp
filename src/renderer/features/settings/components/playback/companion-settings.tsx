import { useEffect, useState } from 'react';

import { announceCompanionPairing } from '/@/renderer/features/player/audio-player/hooks/use-companion-pairing';
import { useJellyfinFades } from '/@/renderer/features/player/audio-player/hooks/use-jellyfin-fades';
import { SettingsSection } from '/@/renderer/features/settings/components/settings-section';
import { useCurrentServer } from '/@/renderer/store';
import { Button } from '/@/shared/components/button/button';
import { Stack } from '/@/shared/components/stack/stack';
import { TextInput } from '/@/shared/components/text-input/text-input';

export function CompanionSettings() {
    const server = useCurrentServer();
    const library = useJellyfinFades();
    const api = window.api?.offline;
    const [status, setStatus] = useState(() => api?.pairingStatus?.());
    const [code, setCode] = useState('');
    const [review, setReview] = useState<{ endpoint: string; fingerprint: string }>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    useEffect(() => {
        if (!status?.paired || !api) return;
        const timer = window.setInterval(() => setStatus(api.pairingStatus()), 10000);
        return () => window.clearInterval(timer);
    }, [api, status?.paired]);
    if (!status || !server || !api) return null;
    if (library)
        return (
            <SettingsSection
                options={[
                    {
                        control: (
                            <Button onClick={library.refresh} size="compact-sm">
                                Sync now
                            </Button>
                        ),
                        description: library.denied
                            ? 'Access denied. Check your Jellyfin login.'
                            : [
                                  library.count === 1
                                      ? '1 track analysed'
                                      : library.count.toLocaleString() + ' tracks analysed',
                                  library.cached ? 'Using cached data' : 'Synced',
                                  library.lastSync && new Date(library.lastSync).toLocaleString(),
                              ]
                                  .filter(Boolean)
                                  .join(' · '),
                        title: 'Smart Fades via Jellyfin',
                    },
                ]}
                title="Companion"
            />
        );
    const connect = async () => {
        setError('');
        setBusy(true);
        try {
            if (!review) {
                setReview(await api.reviewCompanion(code));
                return;
            }
            setStatus(await api.pairCompanion(code, server.url));
            announceCompanionPairing();
            setReview(undefined);
            setCode('');
        } catch (e) {
            setError(
                e instanceof Error
                    ? e.message.replace(/^Error invoking remote method '[^']+': Error: /, '')
                    : 'Unable to pair with Companion.',
            );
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
                            <TextInput
                                aria-label="Companion pairing code"
                                autoComplete="off"
                                onChange={(e) => {
                                    setCode(e.currentTarget.value);
                                    setError('');
                                    setReview(undefined);
                                }}
                                placeholder="Paste pairing code"
                                type="password"
                                value={code}
                            />
                            {review && (
                                <small>
                                    Compare this identity with Companion before pairing.{' '}
                                    {review.endpoint} · SHA-256{' '}
                                    {review.fingerprint.match(/.{1,8}/g)?.join(' ')}
                                </small>
                            )}
                            <Button
                                disabled={!code.trim() || busy}
                                onClick={connect}
                                size="compact-sm"
                            >
                                {review ? 'Pair and sync' : 'Review code'}
                            </Button>
                            {error && <small role="alert">{error}</small>}
                        </Stack>
                    ),
                    description: status.paired
                        ? [
                              status.endpoint,
                              status.error ||
                                  (status.lastSync
                                      ? 'Last synced ' +
                                        new Date(status.lastSync).toLocaleTimeString()
                                      : 'Waiting for sync'),
                          ].join(' · ')
                        : 'Create a one-time code in Companion under Settings → Connect other PCs.',
                    title: 'Smart Fades pairing',
                },
            ]}
            title="Companion"
        />
    );
}
