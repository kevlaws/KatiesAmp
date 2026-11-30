import type { QueueSong } from '/@/shared/types/domain-types';
import type { RefObject } from 'react';

import isElectron from 'is-electron';
import { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';

import { playerHandoff } from './player-handoff';

import { eventEmitter } from '/@/renderer/events/event-emitter';
import { usePlayerEvents } from '/@/renderer/features/player/audio-player/hooks/use-player-events';
import {
    getSongSource,
    type SongSource,
} from '/@/renderer/features/player/audio-player/hooks/use-stream-url';
import { AudioPlayer, PlayerOnProgressProps } from '/@/renderer/features/player/audio-player/types';
import {
    AUDIO_OUTPUT_RETRY_DELAYS_MS,
    resolveAudioOutputDeviceId,
} from '/@/renderer/features/player/audio-player/utils/audio-output';
import { isCurrentMpvQueuePair } from '/@/renderer/features/player/audio-player/utils/mpv-queue-sync';
import {
    getMpvTrackAudioConfiguration,
    getMpvTrackAudioProperties,
    hasMpvQueueEntry,
    MPV_AUDIO_CONFIGURATION_CHANGED,
    setMpvQueueGains,
} from '/@/renderer/features/player/audio-player/utils/mpv-track-audio';
import { registerVenueOutput } from '/@/renderer/features/player/audio-player/utils/venue-switch-fade';
import { useRadioStore } from '/@/renderer/features/radio/hooks/use-radio-player';
import { getMpvProperties } from '/@/renderer/features/settings/components/playback/mpv-properties';
import {
    clearMpvLoudnessTelemetry,
    setMpvInitialized,
    setMpvLoudnessTelemetry,
    useMpvInitialized,
    usePlaybackSettings,
    usePlayerActions,
    usePlayerSong,
    usePlayerStore,
    useSettingsStore,
    useSettingsStoreActions,
} from '/@/renderer/store';
import { logger } from '/@/renderer/utils/logger';
import { PlayerStatus } from '/@/shared/types/types';

export interface MpvPlayerEngineHandle extends AudioPlayer {
    waitForQueueSync: () => Promise<void>;
}

interface MpvPlayerEngineProps {
    isMuted: boolean;
    isTransitioning: boolean;
    onEnded: () => void;
    onProgress: (e: PlayerOnProgressProps) => void;
    playerRef: RefObject<MpvPlayerEngineHandle | null>;
    playerStatus: PlayerStatus;
    preservePitch?: boolean;
    speed?: number;
    volume: number;
}

const mpvPlayer = isElectron() ? window.api.mpvPlayer : null;
const mpvPlayerListener = isElectron() ? window.api.mpvPlayerListener : null;
const ipc = isElectron() ? window.api.ipc : null;

const PROGRESS_UPDATE_INTERVAL = 250;

const resolveMpvSongAudio = (song: QueueSong | undefined) =>
    getMpvTrackAudioConfiguration(song, useSettingsStore.getState().playback);

const publishMpvLoudnessTelemetry = (
    song: QueueSong | undefined,
    configuration: ReturnType<typeof resolveMpvSongAudio>,
) => {
    if (!song) {
        clearMpvLoudnessTelemetry();
        return;
    }

    setMpvLoudnessTelemetry({
        adjustment: configuration.adjustment,
        audioFilters: configuration.audioFilters,
        configuredAt: Date.now(),
        replayGainMode: configuration.replayGainMode,
        songId: song.id,
        songUniqueId: song._uniqueId,
    });
};

export const MpvPlayerEngine = (props: MpvPlayerEngineProps) => {
    const {
        isMuted,
        isTransitioning,
        onEnded,
        onProgress,
        playerRef,
        playerStatus,
        preservePitch,
        speed,
        volume,
    } = props;

    const internalVolume = useRef(volume);
    const venueSwitchGain = useRef(1);
    const setOutputVolume = useCallback((value: number) => {
        internalVolume.current = value;
        mpvPlayer?.volume(value * venueSwitchGain.current);
    }, []);
    const isInitialized = useMpvInitialized();
    const currentSong = usePlayerSong();
    const { setSettings } = useSettingsStoreActions();

    const progressIntervalRef = useRef<NodeJS.Timeout | null>(null);
    const hasPopulatedQueueRef = useRef<boolean>(false);
    const isMountedRef = useRef<boolean>(true);
    const queueSyncGenerationRef = useRef(0);
    const queueSyncPromiseRef = useRef<Promise<void>>(Promise.resolve());
    const [initializationTick, setInitializationTick] = useState(0);

    const { mpvAudioDeviceId, mpvAudioDeviceLabel, transcode } = usePlaybackSettings();
    const mpvExtraParameters = useSettingsStore((store) => store.playback.mpvExtraParameters);
    const mpvProperties = useSettingsStore((store) => store.playback.mpvProperties);
    const [reloadTrigger, setReloadTrigger] = useState(0);

    useEffect(() => {
        const handleMpvReload = () => {
            setMpvInitialized(false);
            setReloadTrigger((prev) => prev + 1);
        };

        const handleMpvReconnect = () => {
            handleMpvReload();
        };

        eventEmitter.on('MPV_RELOAD', handleMpvReload);
        // The main process notifies us after the OS resumes from sleep, since the
        // stream mpv had open is likely on a now-dead connection.
        mpvPlayerListener?.rendererMpvReconnect(handleMpvReconnect);

        return () => {
            eventEmitter.off('MPV_RELOAD', handleMpvReload);
            ipc?.removeAllListeners('renderer-mpv-reconnect');
        };
    }, []);

    // Start the mpv instance on startup
    useEffect(() => {
        isMountedRef.current = true;
        setMpvInitialized(false);
        let isCancelled = false;

        const initializeMpv = async () => {
            // Always quit mpv first to ensure clean state, especially during HMR remounts
            const isRunning: boolean | undefined = await mpvPlayer?.isRunning();
            if (isRunning) {
                mpvPlayer?.quit();

                let attempts = 0;
                const maxAttempts = 20;
                while (attempts < maxAttempts) {
                    await new Promise((resolve) => setTimeout(resolve, 100));
                    const stillRunning = await mpvPlayer?.isRunning();
                    if (!stillRunning) {
                        break;
                    }
                    attempts++;
                }
            }

            // Reset initialization state
            hasPopulatedQueueRef.current = false;

            // Initialize mpv with fresh state
            const properties: Record<string, any> = {
                ...getMpvProperties(mpvProperties),
                'audio-pitch-correction': preservePitch === false ? 'no' : 'yes',
                // Per-file load options apply the resolved gain once.
                replaygain: 'no',
                speed: speed,
                volume: volume,
            };

            const extraParameters: string[] = [...mpvExtraParameters];

            const audioDevice = mpvAudioDeviceId?.trim() || 'auto';
            extraParameters.push(`--audio-device=${audioDevice}`);

            await mpvPlayer?.initialize({
                extraParameters,
                properties,
            });

            const playerData = usePlayerStore.getState().getPlayerData();
            mpvPlayer?.setProperties(
                getMpvTrackAudioProperties(resolveMpvSongAudio(playerData.currentSong)),
            );

            // After initialization, populate the queue if currentSrc is available
            // Don't override queue if radio is active
            const radioState = useRadioStore.getState();

            if (!radioState.currentStreamUrl) {
                let currentSource: SongSource | undefined;
                let nextSource: SongSource | undefined;
                try {
                    [currentSource, nextSource] = await Promise.all([
                        playerData.currentSong &&
                            getSongSource(playerData.currentSong, transcode, {
                                skipAutoTranscode: true,
                            }),
                        playerData.nextSong &&
                            getSongSource(playerData.nextSong, transcode, {
                                skipAutoTranscode: true,
                            }),
                    ]);
                } catch (err) {
                    logger.error('mpv re-init: getSongUrl failed, queue left unpopulated', {
                        error: err,
                    });
                }

                if (
                    currentSource?.url &&
                    !isCancelled &&
                    !hasPopulatedQueueRef.current &&
                    mpvPlayer
                ) {
                    const isDifferentNextSong =
                        playerData.nextSong &&
                        playerData.nextSong.id !== playerData.currentSong?.id;
                    const safeNextUrl = isDifferentNextSong ? nextSource?.url : undefined;
                    const shouldPause =
                        usePlayerStore.getState().player.status !== PlayerStatus.PLAYING;
                    setMpvQueueGains(
                        playerData.currentSong,
                        playerData.nextSong,
                        nextSource,
                        currentSource,
                    );
                    const currentAudioConfiguration = resolveMpvSongAudio(playerData.currentSong);
                    const nextAudioConfiguration = resolveMpvSongAudio(playerData.nextSong);
                    await mpvPlayer.setQueue(
                        currentSource.url,
                        safeNextUrl,
                        shouldPause,
                        currentAudioConfiguration.loadOptions,
                        nextAudioConfiguration.loadOptions,
                    );
                    publishMpvLoudnessTelemetry(playerData.currentSong, currentAudioConfiguration);
                    hasPopulatedQueueRef.current = true;
                    let seekToAfterInit = -1;
                    if (playerHandoff.pendingLocalSeek > 0 && isMountedRef.current) {
                        seekToAfterInit = playerHandoff.pendingLocalSeek;
                        playerHandoff.pendingLocalSeek = -1;
                    }
                    await new Promise((r) => setTimeout(r, 400));
                    if (isMountedRef.current) {
                        setInitializationTick((t) => t + 1);
                        if (seekToAfterInit > 0) {
                            setTimeout(() => {
                                if (isMountedRef.current) mpvPlayer?.seekTo(seekToAfterInit);
                            }, 800);
                        }
                    }
                }
            }

            if (!isCancelled) {
                setMpvInitialized(true);
            }
        };

        // Guard against an unhandled rejection (e.g. a failed getSongUrl / initialize
        // call); the player simply stays uninitialized and a reload can retry.
        initializeMpv().catch(() => undefined);

        return () => {
            isCancelled = true;
            isMountedRef.current = false;
            // Quit mpv on unmount
            mpvPlayer?.quit();
            setMpvInitialized(false);
            clearMpvLoudnessTelemetry();
            hasPopulatedQueueRef.current = false;
        };
        // Note: volume, speed, preservePitch, and transcode are intentionally not in dependencies.
        // Volume speed, and preservePitch changes are handled by separate useEffects below to avoid
        // reinitializing the entire player. Transcode changes are handled by queue
        // update callbacks in usePlayerEvents.
        // reloadTrigger is included to allow manual reload via MPV_RELOAD event.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [mpvExtraParameters, mpvProperties, mpvAudioDeviceId, reloadTrigger]);

    useEffect(() => {
        if (!mpvPlayer || !isInitialized) {
            return;
        }

        let isCancelled = false;
        const retryTimers = new Set<ReturnType<typeof setTimeout>>();
        const mediaDevices = navigator.mediaDevices;

        const applyPreferredOutput = async () => {
            let devices: Awaited<ReturnType<typeof mpvPlayer.getAudioDevices>> = [];
            try {
                devices = await mpvPlayer.getAudioDevices();
            } catch (error) {
                logger.warn('Failed to enumerate MPV audio outputs while restoring selection', {
                    error: String(error),
                });
            }

            if (isCancelled) {
                return;
            }

            if (mpvAudioDeviceId && !mpvAudioDeviceLabel) {
                const selectedDevice = devices.find((device) => device.value === mpvAudioDeviceId);
                if (selectedDevice?.label) {
                    setSettings({
                        playback: { mpvAudioDeviceLabel: selectedDevice.label },
                    });
                }
            }

            const resolvedDeviceId = resolveAudioOutputDeviceId(
                {
                    deviceId: mpvAudioDeviceId,
                    deviceLabel: mpvAudioDeviceLabel,
                },
                devices,
            );

            try {
                mpvPlayer.setProperties({
                    'audio-device': resolvedDeviceId?.trim() || 'auto',
                });
            } catch (error) {
                logger.warn('Failed to restore selected MPV audio output', {
                    error: String(error),
                    mpvAudioDeviceId,
                });
            }
        };

        const scheduleRetries = () => {
            for (const timer of retryTimers) {
                clearTimeout(timer);
            }
            retryTimers.clear();

            for (const delay of AUDIO_OUTPUT_RETRY_DELAYS_MS) {
                const timer = setTimeout(() => {
                    retryTimers.delete(timer);
                    void applyPreferredOutput();
                }, delay);
                retryTimers.add(timer);
            }
        };

        scheduleRetries();
        mediaDevices?.addEventListener?.('devicechange', scheduleRetries);

        return () => {
            isCancelled = true;
            for (const timer of retryTimers) {
                clearTimeout(timer);
            }
            retryTimers.clear();
            mediaDevices?.removeEventListener?.('devicechange', scheduleRetries);
        };
    }, [isInitialized, mpvAudioDeviceId, mpvAudioDeviceLabel, setSettings]);

    // Update volume
    useEffect(() => {
        if (!mpvPlayer || !isInitialized) {
            return;
        }

        setOutputVolume(volume);
    }, [isInitialized, setOutputVolume, volume]);

    useEffect(() => {
        if (!mpvPlayer || !isInitialized) return;
        const unregister = registerVenueOutput({
            pause: mpvPlayer.pause,
            setGain: (gain) => {
                venueSwitchGain.current = gain;
                setOutputVolume(internalVolume.current);
            },
        });
        return () => {
            unregister();
            venueSwitchGain.current = 1;
        };
    }, [isInitialized, setOutputVolume]);

    // Update mute status
    useEffect(() => {
        if (!mpvPlayer || !isInitialized) {
            return;
        }

        mpvPlayer.mute(isMuted);
    }, [isInitialized, isMuted]);

    // Update speed/playback rate
    useEffect(() => {
        if (!mpvPlayer || !isInitialized) {
            return;
        }

        if (!speed) {
            return;
        }

        mpvPlayer.setProperties({ speed });
    }, [isInitialized, speed]);

    // Update pitch correction status
    useEffect(() => {
        if (!mpvPlayer || !isInitialized) {
            return;
        }

        if (preservePitch === false) {
            mpvPlayer.setProperties({ 'audio-pitch-correction': 'no' });
        } else {
            mpvPlayer.setProperties({ 'audio-pitch-correction': 'yes' });
        }
    }, [isInitialized, preservePitch]);

    // Handle play/pause status
    useEffect(() => {
        if (!mpvPlayer || !isInitialized) {
            return;
        }

        if (playerStatus === PlayerStatus.PLAYING) {
            mpvPlayer.play();
        } else {
            mpvPlayer.pause();
        }
    }, [initializationTick, isInitialized, playerStatus]);

    const hasCurrentSong = !!currentSong?.id;

    // File-local options make automatic next deterministic. Re-assert the
    // matching current configuration when the renderer advances its queue and
    // publish exactly what MPV was configured to apply for Signal Path.
    useEffect(() => {
        if (!mpvPlayer || !isInitialized || !currentSong || !hasMpvQueueEntry(currentSong)) {
            clearMpvLoudnessTelemetry();
            return;
        }

        const configuration = resolveMpvSongAudio(currentSong);
        mpvPlayer.setProperties(getMpvTrackAudioProperties(configuration));
        publishMpvLoudnessTelemetry(currentSong, configuration);
    }, [currentSong, isInitialized]);

    // Set up progress tracking
    useEffect(() => {
        if (progressIntervalRef.current) {
            clearInterval(progressIntervalRef.current);
        }
        if (!hasCurrentSong) {
            return;
        }
        let cancelled = false;

        if (playerStatus !== PlayerStatus.PLAYING) {
            return;
        }

        const updateProgress = async () => {
            if (!mpvPlayer || cancelled) {
                return;
            }

            try {
                const time = await mpvPlayer.getCurrentTime();
                if (time !== undefined && !cancelled) {
                    onProgress({
                        played: time / (time + 10),
                        playedSeconds: time,
                    });
                }
            } catch {
                // Catch
            }
        };
        progressIntervalRef.current = setInterval(updateProgress, PROGRESS_UPDATE_INTERVAL);
        updateProgress();
        return () => {
            cancelled = true;
            if (progressIntervalRef.current) {
                clearInterval(progressIntervalRef.current);
                progressIntervalRef.current = null;
            }
        };
    }, [hasCurrentSong, isTransitioning, onProgress, playerStatus]);

    const { mediaAutoNext } = usePlayerActions();

    const scheduleQueueSync = useCallback((sync: () => Promise<void>) => {
        const queued = queueSyncPromiseRef.current.catch(() => undefined).then(sync);
        queueSyncPromiseRef.current = queued;
        return queued;
    }, []);

    const replaceCurrentMpvQueue = useCallback(() => {
        const generation = ++queueSyncGenerationRef.current;
        return scheduleQueueSync(() =>
            replaceMpvQueue(transcode, () => generation === queueSyncGenerationRef.current),
        );
    }, [scheduleQueueSync, transcode]);

    const refreshMpvAudioConfiguration = useCallback(() => {
        if (!mpvPlayer || !isInitialized) return;

        const playerData = usePlayerStore.getState().getPlayerData();
        const currentConfiguration = resolveMpvSongAudio(playerData.currentSong);
        mpvPlayer.setProperties(getMpvTrackAudioProperties(currentConfiguration));
        publishMpvLoudnessTelemetry(playerData.currentSong, currentConfiguration);

        const expectedCurrentUniqueId = playerData.currentSong?._uniqueId;
        const expectedNextUniqueId = playerData.nextSong?._uniqueId;
        const generation = ++queueSyncGenerationRef.current;
        void scheduleQueueSync(async () => {
            const nextSource = playerData.nextSong
                ? await getSongSource(playerData.nextSong, transcode, { skipAutoTranscode: true })
                : undefined;
            const latestPlayerData = usePlayerStore.getState().getPlayerData();
            if (
                generation !== queueSyncGenerationRef.current ||
                !isCurrentMpvQueuePair(
                    expectedCurrentUniqueId,
                    expectedNextUniqueId,
                    latestPlayerData.currentSong?._uniqueId,
                    latestPlayerData.nextSong?._uniqueId,
                )
            ) {
                return;
            }

            setMpvQueueGains(latestPlayerData.currentSong, latestPlayerData.nextSong, nextSource);
            const nextConfiguration = resolveMpvSongAudio(latestPlayerData.nextSong);
            mpvPlayer.setQueueNext(nextSource?.url, nextConfiguration.loadOptions);
        });
    }, [isInitialized, scheduleQueueSync, transcode]);

    useEffect(() => {
        eventEmitter.on(MPV_AUDIO_CONFIGURATION_CHANGED, refreshMpvAudioConfiguration);
        return () => {
            eventEmitter.off(MPV_AUDIO_CONFIGURATION_CHANGED, refreshMpvAudioConfiguration);
        };
    }, [refreshMpvAudioConfiguration]);

    useEffect(() => {
        if (!mpvPlayerListener) {
            return;
        }

        const handleOnAutoNext = () => {
            if (isTransitioning) {
                return;
            }

            mediaAutoNext();
            const generation = ++queueSyncGenerationRef.current;
            void scheduleQueueSync(() =>
                handleMpvAutoNext(transcode, () => generation === queueSyncGenerationRef.current),
            );
        };

        const handleTrackEnded = () => {
            if (isTransitioning) {
                return;
            }

            const { player } = usePlayerStore.getState();
            // mpv often emits `stopped` before this event, which already set STOPPED
            // via mediaStop. Still run mediaAutoNext so end-of-queue seek/reset runs.
            if (player.status !== PlayerStatus.PLAYING && player.status !== PlayerStatus.STOPPED) {
                return;
            }

            mediaAutoNext();
        };

        mpvPlayerListener.rendererAutoNext(handleOnAutoNext);
        mpvPlayerListener.rendererTrackEnded(handleTrackEnded);

        return () => {
            ipc?.removeAllListeners('renderer-player-auto-next');
            ipc?.removeAllListeners('renderer-player-track-ended');
        };
    }, [isTransitioning, mediaAutoNext, onEnded, scheduleQueueSync, transcode]);

    usePlayerEvents(
        {
            onMediaNext: () => {
                void replaceCurrentMpvQueue();
            },
            onMediaPrev: () => {
                void replaceCurrentMpvQueue();
            },
            onNextSongInsertion: (song) => {
                const radioState = useRadioStore.getState();

                if (radioState.currentStreamUrl) {
                    return;
                }

                const playerData = usePlayerStore.getState().getPlayerData();
                const expectedCurrentUniqueId = playerData.currentSong?._uniqueId;
                const expectedNextUniqueId = song?._uniqueId;
                const generation = ++queueSyncGenerationRef.current;
                void scheduleQueueSync(async () => {
                    const nextSource = song
                        ? await getSongSource(song, transcode, { skipAutoTranscode: true })
                        : undefined;
                    const currentPlayerData = usePlayerStore.getState().getPlayerData();

                    if (
                        generation !== queueSyncGenerationRef.current ||
                        !isCurrentMpvQueuePair(
                            expectedCurrentUniqueId,
                            expectedNextUniqueId,
                            currentPlayerData.currentSong?._uniqueId,
                            currentPlayerData.nextSong?._uniqueId,
                        )
                    ) {
                        return;
                    }

                    setMpvQueueGains(
                        currentPlayerData.currentSong,
                        currentPlayerData.nextSong,
                        nextSource,
                    );
                    const nextConfiguration = resolveMpvSongAudio(currentPlayerData.nextSong);
                    mpvPlayer?.setQueueNext(nextSource?.url, nextConfiguration.loadOptions);
                });
            },
            onPlayerPlay: () => {
                void replaceCurrentMpvQueue();
            },
            onQueueCleared: () => {},
            onQueueRestored: () => {
                void replaceCurrentMpvQueue();
            },
        },
        [replaceCurrentMpvQueue, scheduleQueueSync, transcode],
    );

    useImperativeHandle<MpvPlayerEngineHandle, MpvPlayerEngineHandle>(playerRef, () => ({
        decreaseVolume(by: number) {
            setOutputVolume(Math.max(0, internalVolume.current - by));
        },
        increaseVolume(by: number) {
            setOutputVolume(Math.min(100, internalVolume.current + by));
        },
        pause() {
            if (mpvPlayer) {
                mpvPlayer.pause();
            }
        },
        play() {
            if (mpvPlayer) {
                mpvPlayer.play();
            }
        },
        seekTo(seekTo: number) {
            if (mpvPlayer) {
                mpvPlayer.seekTo(seekTo);
            }
        },
        setVolume(vol: number) {
            setOutputVolume(vol);
        },
        waitForQueueSync() {
            return queueSyncPromiseRef.current;
        },
    }));

    return <div id="mpv-player-engine" style={{ display: 'none' }} />;
};

MpvPlayerEngine.displayName = 'MpvPlayerEngine';

async function handleMpvAutoNext(
    transcode: {
        bitrate?: number | undefined;
        enabled: boolean;
        format?: string | undefined;
    },
    isCurrent: () => boolean,
) {
    const storeStatus = usePlayerStore.getState().player?.status;
    if (storeStatus !== PlayerStatus.PLAYING) {
        return;
    }
    const playerData = usePlayerStore.getState().getPlayerData();
    const nextSource = playerData.nextSong
        ? await getSongSource(playerData.nextSong, transcode, { skipAutoTranscode: true })
        : undefined;
    if (isCurrent()) {
        setMpvQueueGains(playerData.currentSong, playerData.nextSong, nextSource);
        const nextConfiguration = resolveMpvSongAudio(playerData.nextSong);
        mpvPlayer?.autoNext(nextSource?.url, nextConfiguration.loadOptions);
    }
}

async function replaceMpvQueue(
    transcode: {
        bitrate?: number | undefined;
        enabled: boolean;
        format?: string | undefined;
    },
    isCurrent: () => boolean,
) {
    // Don't override queue if radio is active
    const radioState = useRadioStore.getState();

    if (radioState.currentStreamUrl) {
        return;
    }

    const playerData = usePlayerStore.getState().getPlayerData();
    const isDifferentNextSong =
        playerData.nextSong && playerData.nextSong.id !== playerData.currentSong?.id;
    const [currentSource, nextSource] = await Promise.all([
        playerData.currentSong &&
            getSongSource(playerData.currentSong, transcode, { skipAutoTranscode: true }),
        isDifferentNextSong
            ? getSongSource(playerData.nextSong!, transcode, { skipAutoTranscode: true })
            : undefined,
    ]);
    if (isCurrent()) {
        setMpvQueueGains(playerData.currentSong, playerData.nextSong, nextSource, currentSource);
        const currentConfiguration = resolveMpvSongAudio(playerData.currentSong);
        const nextConfiguration = resolveMpvSongAudio(playerData.nextSong);
        await mpvPlayer?.setQueue(
            currentSource?.url,
            nextSource?.url,
            false,
            currentConfiguration.loadOptions,
            nextConfiguration.loadOptions,
        );
        publishMpvLoudnessTelemetry(playerData.currentSong, currentConfiguration);
    }
}
