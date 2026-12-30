import isElectron from 'is-electron';
import { useEffect } from 'react';

import { eventEmitter } from '/@/renderer/events/event-emitter';
import { UserFavoriteEventPayload, UserRatingEventPayload } from '/@/renderer/events/events';
import { DiscordRpcHook } from '/@/renderer/features/discord-rpc/use-discord-rpc';
import { DlnaPlayer } from '/@/renderer/features/player/audio-player/dlna-player';
import { MainPlayerListenerHook } from '/@/renderer/features/player/audio-player/hooks/use-main-player-listener';
import { MpvPlayer } from '/@/renderer/features/player/audio-player/mpv-player';
import {
    applyAudioOutputPreference,
    AUDIO_OUTPUT_RECOVERY_RETRY_MS,
    AUDIO_OUTPUT_RETRY_DELAYS_MS,
    getWebAudioDevices,
    supportsAudioSinkSelection,
} from '/@/renderer/features/player/audio-player/utils/audio-output';
import {
    createPeakClamp,
    createPeakLimiter,
} from '/@/renderer/features/player/audio-player/utils/peak-limiter';
import {
    configureCompressorNode,
    decibelsToLinear,
    getVolumeLevelerParameters,
    OUTPUT_LIMITER,
    shouldEnableOutputLimiter,
} from '/@/renderer/features/player/audio-player/utils/volume-leveling';
import { WebPlayer } from '/@/renderer/features/player/audio-player/web-player';
import { AutosaveHook } from '/@/renderer/features/player/hooks/use-autosave';
import { MediaSessionHook } from '/@/renderer/features/player/hooks/use-media-session';
import { MPRISHook } from '/@/renderer/features/player/hooks/use-mpris';
import { PlaybackHotkeysHook } from '/@/renderer/features/player/hooks/use-playback-hotkeys';
import { PowerSaveBlockerHook } from '/@/renderer/features/player/hooks/use-power-save-blocker';
import {
    InitialTimestampRestoreHook,
    QueueRestoreTimestampHook,
} from '/@/renderer/features/player/hooks/use-queue-restore';
import { QueueSourceRefreshHook } from '/@/renderer/features/player/hooks/use-queue-source-refresh';
import { ScrobbleHook } from '/@/renderer/features/player/hooks/use-scrobble';
import { UpdateCurrentSongHook } from '/@/renderer/features/player/hooks/use-update-current-song';
import { useWebAudio } from '/@/renderer/features/player/hooks/use-webaudio';
import { RadioDlnaPlayer } from '/@/renderer/features/radio/components/radio-dlna-player';
import { RadioWebPlayer } from '/@/renderer/features/radio/components/radio-web-player';
import {
    RadioAudioInstanceHook,
    RadioMetadataHook,
    useIsRadioActive,
} from '/@/renderer/features/radio/hooks/use-radio-player';
import { RemoteHook } from '/@/renderer/features/remote/hooks/use-remote';
import { RemoteLibraryHook } from '/@/renderer/features/remote/hooks/use-remote-library';
import { RemoteQueuePushHook } from '/@/renderer/features/remote/hooks/use-remote-queue-push';
import { RemoteRadioPushHook } from '/@/renderer/features/remote/hooks/use-remote-radio-push';
import { RemoteSettingsPushHook } from '/@/renderer/features/remote/hooks/use-remote-settings-push';
import { ComponentErrorBoundary } from '/@/renderer/features/shared/components/component-error-boundary';
import { VisualizerSystemAudioBridgeHook } from '/@/renderer/features/visualizer/components/visualizer-system-audio-bridge';
import { useSettingsStore } from '/@/renderer/store';
import {
    type SettingsState,
    updateQueueFavorites,
    updateQueueRatings,
    useCurrentServerId,
    usePlaybackSettings,
    usePlaybackType,
    useSettingsStoreActions,
} from '/@/renderer/store';
import { logger } from '/@/renderer/utils/logger';
import { toast } from '/@/shared/components/toast/toast';
import { LibraryItem } from '/@/shared/types/domain-types';
import { PlayerType, type WebAudio } from '/@/shared/types/types';
const CODEC_PROBES = [
    { codec: 'mp3', container: 'mp3', mime: 'audio/mpeg' },

    { codec: 'aac', container: 'mp4', mime: 'audio/mp4; codecs="mp4a.40.2"' },
    { codec: 'aac', container: 'aac', mime: 'audio/aac' },
    { codec: 'aac', container: 'mp4', mime: 'audio/x-m4a' },

    { codec: 'opus', container: 'ogg', mime: 'audio/ogg; codecs="opus"' },
    { codec: 'opus', container: 'webm', mime: 'audio/webm; codecs="opus"' },

    { codec: 'vorbis', container: 'ogg', mime: 'audio/ogg; codecs="vorbis"' },
    { codec: 'vorbis', container: 'webm', mime: 'audio/webm; codecs="vorbis"' },

    { codec: 'flac', container: 'flac', mime: 'audio/flac' },

    { codec: ['pcm', 'wav'], container: 'wav', mime: 'audio/wav' },

    { codec: 'alac', container: 'mp4', mime: 'audio/mp4; codecs="alac"' },
];

const DEFAULT_TRANSCODING_PROFILES = [
    { audioCodec: 'flac', container: 'flac', protocol: 'http' },
    { audioCodec: 'opus', container: 'ogg', protocol: 'http' },
    { audioCodec: 'mp3', container: 'mp3', protocol: 'http' },
];

const SAFARI_TRANSCODING_PROFILES = [{ audioCodec: 'mp3', container: 'mp3', protocol: 'http' }];

const DIRECT_PLAY_PROFILES: {
    audioCodecs: string[];
    containers: string[];
    protocols: string[];
}[] = [];

const applyWebAudioDspSettings = (
    dsp: NonNullable<WebAudio['dsp']>,
    compressor: SettingsState['playback']['compressor'],
    equalizer: SettingsState['playback']['equalizer'],
    venueOutputBoostDB: SettingsState['playback']['venueOutputBoostDB'],
    volumeLevelingMode: SettingsState['playback']['volumeLevelingMode'],
) => {
    dsp.preampGain.gain.value = equalizer.enabled ? decibelsToLinear(equalizer.preamp) : 1;
    dsp.eqFilters.forEach((filter, index) => {
        filter.gain.value = equalizer.enabled ? (equalizer.bands[index]?.gain ?? 0) : 0;
    });

    configureCompressorNode(dsp.compressor, compressor.enabled ? compressor : null);
    dsp.compressorMakeup.gain.value = compressor.enabled ? decibelsToLinear(compressor.makeup) : 1;

    const levelerParameters = getVolumeLevelerParameters(volumeLevelingMode);
    configureCompressorNode(dsp.leveler, levelerParameters);
    dsp.levelerMakeup.gain.value = levelerParameters
        ? decibelsToLinear(levelerParameters.makeup)
        : 1;
    dsp.venueOutputGain.gain.value = decibelsToLinear(venueOutputBoostDB);

    configureCompressorNode(
        dsp.limiter,
        shouldEnableOutputLimiter(volumeLevelingMode, compressor.enabled, venueOutputBoostDB)
            ? OUTPUT_LIMITER
            : null,
    );
};

export function getDefaultTranscodingProfiles() {
    return isSafari() ? SAFARI_TRANSCODING_PROFILES : DEFAULT_TRANSCODING_PROFILES;
}

export function getDirectPlayProfiles() {
    return DIRECT_PLAY_PROFILES;
}

// Shamelessly taken from NavidromeUI
function detectBrowserProfile() {
    const audio = new Audio();

    for (const { codec, container, mime } of CODEC_PROBES) {
        if (audio.canPlayType(mime) === 'maybe' || audio.canPlayType(mime) === 'probably') {
            DIRECT_PLAY_PROFILES.push({
                audioCodecs: Array.isArray(codec) ? codec : [codec],
                containers: [container],
                protocols: ['http'],
            });
        }
    }

    logger.debug('DIRECT_PLAY_PROFILES', DIRECT_PLAY_PROFILES);

    return DIRECT_PLAY_PROFILES;
}

function isSafari() {
    const ua = navigator.userAgent;
    return ua.includes('Safari') && !ua.includes('Chrome') && !ua.includes('Chromium');
}

export const AudioPlayers = () => {
    const playbackType = usePlaybackType();
    const serverId = useCurrentServerId();
    const { resetSampleRate } = useSettingsStoreActions();
    const {
        audioDeviceId,
        audioDeviceLabel,
        mpvProperties: { audioSampleRateHz },
        webAudio,
    } = usePlaybackSettings();
    const { setWebAudio, webAudio: audioContext } = useWebAudio();
    useEffect(() => {
        detectBrowserProfile();
    }, []);
    return (
        <>
            <ScrobbleHook />
            <PowerSaveBlockerHook />
            <DiscordRpcHook />
            <MPRISHook />
            <MainPlayerListenerHook />
            <MediaSessionHook />
            <PlaybackHotkeysHook />
            <RemoteHook />
            <RemoteLibraryHook />
            <RemoteQueuePushHook />
            <RemoteRadioPushHook />
            <RemoteSettingsPushHook />
            <QueueSourceRefreshHook />
            <QueueRestoreTimestampHook />
            <InitialTimestampRestoreHook />
            <UpdateCurrentSongHook />
            <RadioAudioInstanceHook />
            <RadioMetadataHook />
            <VisualizerSystemAudioBridgeHook />
            <AutosaveHook />
            <AudioPlayersContent
                audioContext={audioContext}
                audioDeviceId={audioDeviceId}
                audioDeviceLabel={audioDeviceLabel}
                audioSampleRateHz={audioSampleRateHz}
                playbackType={playbackType}
                resetSampleRate={resetSampleRate}
                serverId={serverId}
                setWebAudio={setWebAudio}
                webAudio={webAudio}
            />
        </>
    );
};

const mpvPlayerListener = isElectron() ? window.api.mpvPlayerListener : null;

const AudioPlayersContent = ({
    audioContext,
    audioDeviceId,
    audioDeviceLabel,
    audioSampleRateHz,
    playbackType,
    resetSampleRate,
    serverId,
    setWebAudio,
    webAudio,
}: {
    audioContext: ReturnType<typeof useWebAudio>['webAudio'];
    audioDeviceId: null | string | undefined;
    audioDeviceLabel: null | string | undefined;
    audioSampleRateHz: number | undefined;
    playbackType: PlayerType;
    resetSampleRate: ReturnType<typeof useSettingsStoreActions>['resetSampleRate'];
    serverId: null | string;
    setWebAudio: ReturnType<typeof useWebAudio>['setWebAudio'];
    webAudio: boolean;
}) => {
    const isRadioActive = useIsRadioActive();
    const { setSettings } = useSettingsStoreActions();
    const { compressor, equalizer, venueOutputBoostDB, volumeLevelingMode } = usePlaybackSettings();

    useEffect(() => {
        logger.info('Playback engine', { playbackType });
    }, [playbackType]);

    useEffect(() => {
        if (!mpvPlayerListener) {
            return;
        }

        mpvPlayerListener.rendererPlayerFallback((isFallback: boolean) => {
            if (isFallback) {
                logger.warn('Playback engine fell back to web');
            } else {
                logger.info('Playback engine using local (mpv)');
            }
        });
    }, []);

    useEffect(() => {
        if (playbackType !== PlayerType.WEB || !webAudio || !('AudioContext' in window)) {
            return;
        }

        let context: AudioContext;

        try {
            context = new AudioContext({
                latencyHint: 'playback',
                sampleRate: audioSampleRateHz || undefined,
            });
        } catch (error) {
            // In practice, this should never be hit because the UI should validate
            // the range. However, the actual supported range is not guaranteed
            toast.error({ message: (error as Error).message });
            context = new AudioContext({ latencyHint: 'playback' });
            resetSampleRate();
        }

        const gains = [context.createGain(), context.createGain()];

        // Build DSP chain from persisted settings so EQ/compressor
        // are active immediately on first playback, not just after
        // the user opens the settings panel.
        const { compressor, equalizer, venueOutputBoostDB, volumeLevelingMode } =
            useSettingsStore.getState().playback;

        // Preamp gain — converts dB to linear
        const preampGain = context.createGain();
        preampGain.gain.value = equalizer.enabled ? Math.pow(10, equalizer.preamp / 20) : 1;

        // One peaking BiquadFilterNode per EQ band
        const eqFilters: BiquadFilterNode[] = equalizer.bands.map((band) => {
            const filter = context.createBiquadFilter();
            filter.type = 'peaking';
            filter.frequency.value = band.freq;
            // Q of 1.41 gives roughly 1-octave bandwidth per band
            filter.Q.value = 1.41;
            filter.gain.value = equalizer.enabled ? band.gain : 0;
            return filter;
        });

        // The manual compressor remains independent from automatic volume levelling.
        const compressorNode = context.createDynamicsCompressor();
        configureCompressorNode(compressorNode, compressor.enabled ? compressor : null);
        const compressorMakeup = context.createGain();
        compressorMakeup.gain.value = compressor.enabled ? decibelsToLinear(compressor.makeup) : 1;

        const levelerNode = context.createDynamicsCompressor();
        const levelerParameters = getVolumeLevelerParameters(volumeLevelingMode);
        configureCompressorNode(levelerNode, levelerParameters);
        const levelerMakeup = context.createGain();
        levelerMakeup.gain.value = levelerParameters
            ? decibelsToLinear(levelerParameters.makeup)
            : 1;
        const venueOutputGain = context.createGain();
        venueOutputGain.gain.value = decibelsToLinear(venueOutputBoostDB);

        const limiterNode = context.createDynamicsCompressor();
        configureCompressorNode(
            limiterNode,
            shouldEnableOutputLimiter(volumeLevelingMode, compressor.enabled, venueOutputBoostDB)
                ? OUTPUT_LIMITER
                : null,
        );
        const outputAnalyser = context.createAnalyser();
        outputAnalyser.fftSize = 2048;
        outputAnalyser.smoothingTimeConstant = 0;

        // Wire both player slots through one output chain so crossfades receive
        // the same EQ, manual compression, levelling, and peak protection.
        for (const gain of gains) {
            gain.connect(preampGain);
        }

        if (eqFilters.length > 0) {
            preampGain.connect(eqFilters[0]);
            for (let i = 0; i < eqFilters.length - 1; i++) {
                eqFilters[i].connect(eqFilters[i + 1]);
            }
            eqFilters[eqFilters.length - 1].connect(compressorNode);
        } else {
            preampGain.connect(compressorNode);
        }

        compressorNode.connect(compressorMakeup);
        compressorMakeup.connect(levelerNode);
        levelerNode.connect(levelerMakeup);
        levelerMakeup.connect(venueOutputGain);
        venueOutputGain.connect(limiterNode);
        outputAnalyser.connect(context.destination);

        const automationWindow = window as typeof window & {
            __katiesAmpAudioAutomation?: WebAudio;
        };
        let disposed = false;
        const connectOutput = (peakLimiter: AudioWorkletNode | WaveShaperNode) => {
            limiterNode.connect(peakLimiter).connect(outputAnalyser);
            const nextWebAudio = {
                context,
                dsp: {
                    compressor: compressorNode,
                    compressorMakeup,
                    eqFilters,
                    leveler: levelerNode,
                    levelerMakeup,
                    limiter: limiterNode,
                    outputAnalyser,
                    peakLimiter,
                    preampGain,
                    venueOutputGain,
                },
                gains,
            };
            setWebAudio?.(nextWebAudio);
            if (window.api.utils.automation) {
                automationWindow.__katiesAmpAudioAutomation = nextWebAudio;
            }
        };
        void createPeakLimiter(context).then((node) => {
            if (disposed || !node) return;
            if ('onprocessorerror' in node) {
                node.addEventListener(
                    'processorerror',
                    () => {
                        if (disposed) return;
                        limiterNode.disconnect(node);
                        node.disconnect();
                        connectOutput(createPeakClamp(context, 'Audio processor stopped'));
                    },
                    { once: true },
                );
            }
            connectOutput(node);
        });

        return () => {
            disposed = true;
            delete automationWindow.__katiesAmpAudioAutomation;
            void context.close().catch(() => {});
            setWebAudio?.(undefined);
        };

        // Intentionally ignore the sample rate dependency, as it makes things really messy
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [playbackType, webAudio]);

    useEffect(() => {
        const dsp = audioContext?.dsp;
        if (!dsp) return;

        applyWebAudioDspSettings(
            dsp,
            compressor,
            equalizer,
            venueOutputBoostDB,
            volumeLevelingMode,
        );
    }, [audioContext, compressor, equalizer, venueOutputBoostDB, volumeLevelingMode]);

    useEffect(() => {
        if (!audioContext?.context) return undefined;
        const ctx = audioContext.context;
        if (ctx.state === 'running') return undefined;

        const unlock = () => {
            ctx.resume().catch(() => {});
        };

        document.addEventListener('pointerdown', unlock, { capture: true, once: true });
        document.addEventListener('keydown', unlock, { capture: true, once: true });

        return () => {
            document.removeEventListener('pointerdown', unlock, { capture: true });
            document.removeEventListener('keydown', unlock, { capture: true });
        };
    }, [audioContext]);

    useEffect(() => {
        // Chromium can move an AudioContext back to the Windows default when an
        // endpoint is late to appear or briefly disconnects. Keep the saved
        // preference and actively reassert it instead of silently accepting that
        // fallback. When Web Audio is disabled, route the HTML audio elements.
        if (!isElectron() || playbackType !== PlayerType.WEB) {
            return;
        }

        let isCancelled = false;
        let hasShownUnavailableToast = false;
        const retryTimers = new Set<ReturnType<typeof setTimeout>>();
        const mediaDevices = navigator.mediaDevices;

        const getTargets = () => {
            if (
                audioContext?.context &&
                audioContext.context.state !== 'closed' &&
                supportsAudioSinkSelection(audioContext.context)
            ) {
                return [audioContext.context];
            }

            if (!webAudio) {
                return [...document.querySelectorAll('audio')].filter(supportsAudioSinkSelection);
            }

            return [];
        };

        const applyPreferredOutput = async (showUnavailableToast = false) => {
            const targets = getTargets();
            if (isCancelled || targets.length === 0) {
                return;
            }

            let devices: Awaited<ReturnType<typeof getWebAudioDevices>> = [];
            try {
                devices = await getWebAudioDevices();
            } catch (error) {
                logger.warn('Failed to enumerate audio outputs while restoring selection', {
                    error: String(error),
                });
            }

            if (isCancelled) {
                return;
            }

            if (audioDeviceId && !audioDeviceLabel) {
                const selectedDevice = devices.find((device) => device.value === audioDeviceId);
                if (selectedDevice?.label) {
                    setSettings({
                        playback: { audioDeviceLabel: selectedDevice.label },
                    });
                }
            }

            const preference = {
                deviceId: audioDeviceId,
                deviceLabel: audioDeviceLabel,
            };
            const results = await Promise.allSettled(
                targets.map((target) => applyAudioOutputPreference(target, preference, devices)),
            );
            const failures = results.filter((result) => result.status === 'rejected');

            if (failures.length === 0) {
                hasShownUnavailableToast = false;
                return;
            }

            logger.warn('Failed to restore selected audio output', {
                audioDeviceId,
                error: String((failures[0] as PromiseRejectedResult).reason),
            });

            if (showUnavailableToast && audioDeviceId) {
                if (!hasShownUnavailableToast) {
                    hasShownUnavailableToast = true;
                    toast.error({
                        message:
                            'Selected audio output is unavailable. KatiesAmp will keep retrying it.',
                    });
                }

                const recoveryTimer = setTimeout(() => {
                    retryTimers.delete(recoveryTimer);
                    void applyPreferredOutput(true);
                }, AUDIO_OUTPUT_RECOVERY_RETRY_MS);
                retryTimers.add(recoveryTimer);
            }
        };

        const scheduleRetries = () => {
            for (const timer of retryTimers) {
                clearTimeout(timer);
            }
            retryTimers.clear();

            AUDIO_OUTPUT_RETRY_DELAYS_MS.forEach((delay, index) => {
                const timer = setTimeout(() => {
                    retryTimers.delete(timer);
                    void applyPreferredOutput(index === AUDIO_OUTPUT_RETRY_DELAYS_MS.length - 1);
                }, delay);
                retryTimers.add(timer);
            });
        };

        const handleDeviceChange = () => {
            scheduleRetries();
        };

        scheduleRetries();
        mediaDevices?.addEventListener?.('devicechange', handleDeviceChange);

        const observer = !webAudio
            ? new MutationObserver((records) => {
                  const addedAudioElement = records.some((record) =>
                      [...record.addedNodes].some(
                          (node) =>
                              node instanceof HTMLAudioElement ||
                              (node instanceof Element && Boolean(node.querySelector('audio'))),
                      ),
                  );
                  if (addedAudioElement) {
                      void applyPreferredOutput();
                  }
              })
            : null;
        observer?.observe(document.body, { childList: true, subtree: true });

        return () => {
            isCancelled = true;
            for (const timer of retryTimers) {
                clearTimeout(timer);
            }
            retryTimers.clear();
            mediaDevices?.removeEventListener?.('devicechange', handleDeviceChange);
            observer?.disconnect();
        };
    }, [audioContext, audioDeviceId, audioDeviceLabel, playbackType, setSettings, webAudio]);

    // Listen to favorite and rating events to update queue songs
    useEffect(() => {
        const handleFavorite = (payload: UserFavoriteEventPayload) => {
            if (payload.itemType !== LibraryItem.SONG || payload.serverId !== serverId) {
                return;
            }

            updateQueueFavorites(payload.id, payload.favorite);
        };

        const handleRating = (payload: UserRatingEventPayload) => {
            if (payload.itemType !== LibraryItem.SONG || payload.serverId !== serverId) {
                return;
            }

            updateQueueRatings(payload.id, payload.rating);
        };

        eventEmitter.on('USER_FAVORITE', handleFavorite);
        eventEmitter.on('USER_RATING', handleRating);

        return () => {
            eventEmitter.off('USER_FAVORITE', handleFavorite);
            eventEmitter.off('USER_RATING', handleRating);
        };
    }, [serverId]);

    if (playbackType === PlayerType.LOCAL) {
        return <MpvPlayer />;
    }

    if (playbackType === PlayerType.WEB) {
        // A media element created before the graph is ready could start on the raw device.
        if (webAudio && 'AudioContext' in window && !audioContext) return null;

        if (isRadioActive) {
            return <RadioWebPlayer />;
        }

        return <WebPlayer />;
    }

    if (playbackType === PlayerType.DLNA) {
        return (
            <ComponentErrorBoundary>
                {isRadioActive ? <RadioDlnaPlayer /> : <DlnaPlayer />}
            </ComponentErrorBoundary>
        );
    }

    return null;
};
