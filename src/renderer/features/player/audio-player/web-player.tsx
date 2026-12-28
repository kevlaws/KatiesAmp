import type { Dispatch, MutableRefObject } from 'react';
import type ReactPlayer from 'react-player';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { playerHandoff } from './engine/player-handoff';
import { useCompanionFade } from './hooks/use-companion-fade';
import {
    planSmartTransition,
    protectedOutroGain,
    type Plan as SmartTransitionPlan,
} from './utils/smart-transition';

import { eventEmitter } from '/@/renderer/events/event-emitter';
import {
    WebPlayerEngine,
    WebPlayerEngineHandle,
} from '/@/renderer/features/player/audio-player/engine/web-player-engine';
import { useCompanionPairing } from '/@/renderer/features/player/audio-player/hooks/use-companion-pairing';
import { usePlayerEvents } from '/@/renderer/features/player/audio-player/hooks/use-player-events';
import {
    getSongSource,
    type SongSource,
    useSongSource,
} from '/@/renderer/features/player/audio-player/hooks/use-stream-url';
import { PlayerOnProgressProps } from '/@/renderer/features/player/audio-player/types';
import {
    calculateCrossfadeVolumes,
    captureCrossfadeTransitionSettings,
    type CrossfadeTransitionSettings,
    resolveAutomaticCrossfadeDuration,
    resolveCrossfadeTransitionSettings,
    resolveManualCrossfadeDuration,
} from '/@/renderer/features/player/audio-player/utils/crossfade-transition';
import {
    registerVenueHandoff,
    type VenueHandoff,
} from '/@/renderer/features/player/audio-player/utils/venue-switch-fade';
import {
    calculateReplayGainMultiplier,
    getReplayGainMode,
} from '/@/renderer/features/player/audio-player/utils/volume-leveling';
import { usePlayer } from '/@/renderer/features/player/context/player-context';
import { useWebAudio } from '/@/renderer/features/player/hooks/use-webaudio';
import {
    useMpvSettings,
    usePlaybackSettings,
    usePlayerActions,
    usePlayerData,
    usePlayerMuted,
    usePlayerProperties,
    usePlayerRepeat,
    usePlayerStoreBase,
    usePlayerVolume,
    useTimestampStoreBase,
} from '/@/renderer/store';
import { logger } from '/@/renderer/utils/logger';
import { toast } from '/@/shared/components/toast/toast';
import { QueueSong } from '/@/shared/types/domain-types';
import { CrossfadeStyle, PlayerRepeat, PlayerStatus, PlayerStyle } from '/@/shared/types/types';

const PLAY_PAUSE_FADE_DURATION = 300;
const PLAY_PAUSE_FADE_INTERVAL = 10;
const QUEUE_REFILL_PRELOAD_SECONDS = 10;
const MANUAL_CROSSFADE_END_PADDING_SECONDS = 0.25;
type ActiveCrossfade = CrossfadeTransitionSettings & { smartPlan?: SmartTransitionPlan };

export function WebPlayer() {
    const playerRef = useRef<null | WebPlayerEngineHandle>(null);
    const { t } = useTranslation();
    const { num, player1: queued1, player2: queued2, status } = usePlayerData();
    const venueRef = useRef<null | VenueHandoff>(null);
    const [venueHandoff, setVenueHandoff] = useState<null | VenueHandoff>(null);
    const player1 = num === 2 && venueHandoff ? venueHandoff.song : queued1;
    const player2 = num === 1 && venueHandoff ? venueHandoff.song : queued2;
    const repeat = usePlayerRepeat();
    const repeatOneProgressRef = useRef({ player1: 0, player2: 0 });
    const { finishFadeToNext, mediaAutoNext, mediaPause, prepareQueueRefill, setTimestamp } =
        usePlayerActions();
    const playback = useMpvSettings();
    const { webAudio } = useWebAudio();

    const { crossfadeDuration, crossfadeStyle, speed, transitionType } = usePlayerProperties();
    const { audioFadeOnStatusChange, preservePitch, transcode, volumeLevelingMode } =
        usePlaybackSettings();
    const resolvedPlayer1 = useSongSource(player1, num === 1, transcode);
    const resolvedPlayer2 = useSongSource(player2, num === 2, transcode);
    const [player1Fallback, setPlayer1Fallback] = useState<null | {
        songUniqueId: string;
        source: SongSource;
    }>(null);
    const [player2Fallback, setPlayer2Fallback] = useState<null | {
        songUniqueId: string;
        source: SongSource;
    }>(null);
    const source1 =
        player1Fallback && player1Fallback.songUniqueId === player1?._uniqueId
            ? player1Fallback.source
            : resolvedPlayer1;
    const source2 =
        player2Fallback && player2Fallback.songUniqueId === player2?._uniqueId
            ? player2Fallback.source
            : resolvedPlayer2;

    const player1Url = source1?.url;
    const player2Url = source2?.url;
    const paired = useCompanionPairing();
    const useSmartFades =
        paired &&
        transitionType === PlayerStyle.CROSSFADE &&
        crossfadeStyle === CrossfadeStyle.SMART;
    const first = useCompanionFade(useSmartFades, player1, source1);
    const second = useCompanionFade(useSmartFades, player2, source2);
    const queuePlan = useMemo(() => {
        if (!useSmartFades || !player1 || !player2) return undefined;
        const to = num === 1 ? player2 : player1;
        const levels = (record: typeof first, g: number) => {
            const e = record?.edges;
            return (
                e && {
                    ...e,
                    intro: e.intro.map((n) => n + g),
                    protect: record.protectIntro || undefined,
                    tail: e.tail.map((n) => n + g),
                }
            );
        };
        const a = levels(first, source1?.trackGainDB ?? player1.gain?.track ?? 0);
        const b = levels(second, source2?.trackGainDB ?? player2.gain?.track ?? 0);
        const [outgoing, incoming] = num === 1 ? [a, b] : [b, a];
        const incomingRecord = num === 1 ? second : first;
        return planSmartTransition(
            outgoing,
            incoming ?? {
                duration: to.duration / 1000,
                protect: incomingRecord?.protectIntro || undefined,
            },
            crossfadeDuration,
        );
    }, [
        crossfadeDuration,
        num,
        player1,
        player2,
        useSmartFades,
        first,
        second,
        source1?.trackGainDB,
        source2?.trackGainDB,
    ]);
    const isMuted = usePlayerMuted();
    const volume = usePlayerVolume();

    const pendingLocalSeekRef = useRef(-1);
    const pendingRecoverySeek1Ref = useRef(-1);
    const pendingRecoverySeek2Ref = useRef(-1);

    const [localPlayerStatus, setLocalPlayerStatus] = useState<PlayerStatus>(() => {
        if (playerHandoff.pendingLocalSeek > 0) {
            pendingLocalSeekRef.current = playerHandoff.pendingLocalSeek;
            playerHandoff.pendingLocalSeek = -1;
            return PlayerStatus.PAUSED;
        }
        return status;
    });
    const [isTransitioning, setIsTransitioning] = useState<boolean | string>(false);
    const activeCrossfadeSettingsRef = useRef<ActiveCrossfade | null>(null);
    const fadeIntervalRef = useRef<NodeJS.Timeout | null>(null);
    const manualCrossfadeFrameRef = useRef<null | number>(null);
    const manualCrossfadeActiveRef = useRef(false);
    const manualCrossfadeFinishingRef = useRef(false);

    const resetTransition = useCallback(() => {
        activeCrossfadeSettingsRef.current = null;
        setIsTransitioning(false);
    }, []);

    const [player1Source, setPlayer1Source] = useState<MediaElementAudioSourceNode | null>(null);
    const [player2Source, setPlayer2Source] = useState<MediaElementAudioSourceNode | null>(null);

    const fadeAndSetStatus = useCallback(
        async (startVolume: number, endVolume: number, duration: number, status: PlayerStatus) => {
            // Cancel any in-progress fade
            if (fadeIntervalRef.current) {
                clearInterval(fadeIntervalRef.current);
                fadeIntervalRef.current = null;
            }

            // Set initial volume immediately to ensure we start from the correct position
            // This is especially important when cancelling a previous fade
            playerRef.current?.setVolume(startVolume);

            const steps = duration / PLAY_PAUSE_FADE_INTERVAL;
            const volumeStep = (endVolume - startVolume) / steps;
            let currentStep = 0;

            const promise = new Promise<void>((resolve) => {
                fadeIntervalRef.current = setInterval(() => {
                    currentStep++;
                    const newVolume = startVolume + volumeStep * currentStep;

                    playerRef.current?.setVolume(newVolume);

                    if (currentStep >= steps) {
                        if (fadeIntervalRef.current) {
                            clearInterval(fadeIntervalRef.current);
                            fadeIntervalRef.current = null;
                        }
                        // Ensure final volume is exactly the target
                        playerRef.current?.setVolume(endVolume);
                        resolve();
                    }
                }, PLAY_PAUSE_FADE_INTERVAL);
            });

            if (status === PlayerStatus.PLAYING) {
                setLocalPlayerStatus(status);
                await promise;
            } else {
                await promise;
                setLocalPlayerStatus(status);
                playerRef.current?.setVolume(startVolume);
            }
        },
        [],
    );

    const handleRepeatOne = useCallback(
        (playerId: 1 | 2, playedSeconds: number, duration: number) => {
            if (repeat !== PlayerRepeat.ONE || duration <= 0 || num !== playerId) {
                return;
            }

            const key = playerId === 1 ? 'player1' : 'player2';
            const last = repeatOneProgressRef.current[key];
            repeatOneProgressRef.current[key] = playedSeconds;

            if (last > duration * 0.85 && playedSeconds < duration * 0.15) {
                setTimestamp(0);
                eventEmitter.emit('PLAYER_REPEATED', {
                    index: usePlayerStoreBase.getState().player.index,
                });
            }
        },
        [num, repeat, setTimestamp],
    );

    const prepareRefillNearTrackEnd = useCallback(
        (playedSeconds: number, duration: number) => {
            if (!Number.isFinite(duration) || duration <= 0) {
                return;
            }

            const transitionDuration =
                transitionType === PlayerStyle.CROSSFADE ? crossfadeDuration : 0;
            const prepareAt = duration - transitionDuration - QUEUE_REFILL_PRELOAD_SECONDS;

            if (playedSeconds >= Math.max(0, prepareAt)) {
                prepareQueueRefill();
            }
        },
        [crossfadeDuration, prepareQueueRefill, transitionType],
    );

    const onProgressPlayer1 = useCallback(
        (e: PlayerOnProgressProps) => {
            if (!playerRef.current?.player1()) {
                return;
            }

            const currentPlayer = usePlayerStoreBase.getState().player;
            if (currentPlayer.status !== PlayerStatus.PLAYING || currentPlayer.playerNum !== 1) {
                return;
            }

            setTimestamp(e.playedSeconds);

            if (venueRef.current) return;
            if (repeat === PlayerRepeat.ONE) {
                handleRepeatOne(1, e.playedSeconds, getDuration(playerRef.current.player1().ref));
                return;
            }

            prepareRefillNearTrackEnd(
                e.playedSeconds,
                getDuration(playerRef.current.player1().ref),
            );

            if (manualCrossfadeActiveRef.current) {
                return;
            }

            switch (transitionType) {
                case PlayerStyle.CROSSFADE:
                    crossfadeHandler({
                        activeCrossfadeSettingsRef,
                        crossfadeDuration: crossfadeDuration,
                        crossfadeStyle,
                        currentPlayer: playerRef.current.player1(),
                        currentPlayerNum: currentPlayer.playerNum,
                        currentTime: e.playedSeconds,
                        duration: getDuration(playerRef.current.player1().ref),
                        hasNextSong: Boolean(player2),
                        isTransitioning,
                        nextPlayer: playerRef.current.player2(),
                        playerNum: 1,
                        queuePlan,
                        setIsTransitioning,
                        volume,
                    });
                    break;
                case PlayerStyle.GAPLESS:
                    gaplessHandler({
                        currentTime: e.playedSeconds,
                        duration: getDuration(playerRef.current.player1().ref),
                        hasNextSong: Boolean(player2),
                        isFlac: false,
                        isTransitioning,
                        nextPlayer: playerRef.current.player2(),
                        setIsTransitioning,
                    });
                    break;
            }
        },
        [
            crossfadeDuration,
            crossfadeStyle,
            handleRepeatOne,
            isTransitioning,
            player2,
            queuePlan,
            prepareRefillNearTrackEnd,
            repeat,
            setTimestamp,
            transitionType,
            volume,
        ],
    );

    const onProgressPlayer2 = useCallback(
        (e: PlayerOnProgressProps) => {
            if (!playerRef.current?.player2()) {
                return;
            }

            const currentPlayer = usePlayerStoreBase.getState().player;
            if (currentPlayer.status !== PlayerStatus.PLAYING || currentPlayer.playerNum !== 2) {
                return;
            }

            setTimestamp(e.playedSeconds);

            if (venueRef.current) return;
            if (repeat === PlayerRepeat.ONE) {
                handleRepeatOne(2, e.playedSeconds, getDuration(playerRef.current.player2().ref));
                return;
            }

            prepareRefillNearTrackEnd(
                e.playedSeconds,
                getDuration(playerRef.current.player2().ref),
            );

            if (manualCrossfadeActiveRef.current) {
                return;
            }

            switch (transitionType) {
                case PlayerStyle.CROSSFADE:
                    crossfadeHandler({
                        activeCrossfadeSettingsRef,
                        crossfadeDuration: crossfadeDuration,
                        crossfadeStyle,
                        currentPlayer: playerRef.current.player2(),
                        currentPlayerNum: currentPlayer.playerNum,
                        currentTime: e.playedSeconds,
                        duration: getDuration(playerRef.current.player2().ref),
                        hasNextSong: Boolean(player1),
                        isTransitioning,
                        nextPlayer: playerRef.current.player1(),
                        playerNum: 2,
                        queuePlan,
                        setIsTransitioning,
                        volume,
                    });
                    break;
                case PlayerStyle.GAPLESS:
                    gaplessHandler({
                        currentTime: e.playedSeconds,
                        duration: getDuration(playerRef.current.player2().ref),
                        hasNextSong: Boolean(player1),
                        isFlac: false,
                        isTransitioning,
                        nextPlayer: playerRef.current.player1(),
                        setIsTransitioning,
                    });
                    break;
            }
        },
        [
            crossfadeDuration,
            crossfadeStyle,
            handleRepeatOne,
            isTransitioning,
            player1,
            queuePlan,
            prepareRefillNearTrackEnd,
            repeat,
            setTimestamp,
            transitionType,
            volume,
        ],
    );

    const cancelManualCrossfade = useCallback(() => {
        const venue = venueRef.current;
        if (!manualCrossfadeActiveRef.current && !venue) {
            return;
        }
        if (venue) {
            venueRef.current = null;
            setVenueHandoff(null);
            venue.reply('failed');
        }

        if (manualCrossfadeFrameRef.current !== null) {
            cancelAnimationFrame(manualCrossfadeFrameRef.current);
            manualCrossfadeFrameRef.current = null;
        }

        manualCrossfadeActiveRef.current = false;
        const activePlayer =
            num === 1 ? playerRef.current?.player1() : playerRef.current?.player2();
        const inactivePlayer =
            num === 1 ? playerRef.current?.player2() : playerRef.current?.player1();
        activePlayer?.setVolume(venue ? usePlayerStoreBase.getState().player.volume : volume);
        inactivePlayer?.setVolume(0);
        inactivePlayer?.ref?.getInternalPlayer()?.pause();
        finishFadeToNext();
        resetTransition();
    }, [finishFadeToNext, num, resetTransition, volume]);

    const finishManualCrossfade = useCallback(
        (activePlayerNum: 1 | 2) => {
            if (!manualCrossfadeActiveRef.current) {
                return;
            }

            if (manualCrossfadeFrameRef.current !== null) {
                cancelAnimationFrame(manualCrossfadeFrameRef.current);
                manualCrossfadeFrameRef.current = null;
            }

            manualCrossfadeActiveRef.current = false;
            manualCrossfadeFinishingRef.current = true;
            const currentPlayer =
                activePlayerNum === 1 ? playerRef.current?.player1() : playerRef.current?.player2();
            const nextPlayer =
                activePlayerNum === 1 ? playerRef.current?.player2() : playerRef.current?.player1();

            const venue = venueRef.current;
            const incoming = nextPlayer?.ref?.getInternalPlayer() as HTMLAudioElement | undefined;
            if (
                venue &&
                (!venue.isCurrent() || !incoming || incoming.paused || !incoming.currentTime)
            ) {
                manualCrossfadeFinishingRef.current = false;
                cancelManualCrossfade();
                return;
            }
            currentPlayer?.setVolume(0);
            currentPlayer?.ref?.getInternalPlayer()?.pause();
            nextPlayer?.setVolume(venue ? usePlayerStoreBase.getState().player.volume : volume);
            if (venue && incoming) {
                venueRef.current = null;
                setVenueHandoff(null);
                venue.commit(activePlayerNum === 1 ? 2 : 1, incoming.currentTime);
                venue.reply('playing');
            } else {
                mediaAutoNext({ ignoreRepeatOne: true });
            }
            manualCrossfadeFinishingRef.current = false;
            finishFadeToNext();
            resetTransition();
        },
        [cancelManualCrossfade, finishFadeToNext, mediaAutoNext, resetTransition, volume],
    );

    const startManualCrossfade = useCallback(
        (venue?: VenueHandoff) => {
            if (
                manualCrossfadeActiveRef.current ||
                (venueRef.current && venueRef.current !== venue)
            ) {
                return;
            }

            if (activeCrossfadeSettingsRef.current !== null || isTransitioning) {
                finishFadeToNext();
                return;
            }

            const playerData = usePlayerStoreBase.getState().getPlayerData();
            if (playerData.status !== PlayerStatus.PLAYING || (!venue && !playerData.nextSong)) {
                finishFadeToNext();
                return;
            }

            const activePlayerNum = playerData.num;
            const currentPlayer =
                activePlayerNum === 1 ? playerRef.current?.player1() : playerRef.current?.player2();
            const nextPlayer =
                activePlayerNum === 1 ? playerRef.current?.player2() : playerRef.current?.player1();
            const currentAudio = currentPlayer?.ref?.getInternalPlayer() as
                | HTMLAudioElement
                | undefined;
            const nextAudio = nextPlayer?.ref?.getInternalPlayer() as HTMLAudioElement | undefined;

            if (!currentPlayer || !nextPlayer || !currentAudio || !nextAudio) {
                finishFadeToNext();
                return;
            }

            // The automatic crossfade has already started the incoming slot. Starting a manual
            // fade here would seek that same song back to zero and make it sound repeated.
            if (!nextAudio.paused) {
                finishFadeToNext();
                return;
            }

            const transitionSettings = captureCrossfadeTransitionSettings(
                crossfadeDuration,
                crossfadeStyle,
            );
            const currentRemaining =
                currentAudio.duration -
                currentAudio.currentTime -
                MANUAL_CROSSFADE_END_PADDING_SECONDS;
            const nextDuration = nextAudio.duration - MANUAL_CROSSFADE_END_PADDING_SECONDS;
            const transitionDuration =
                venue && transitionType !== PlayerStyle.CROSSFADE
                    ? 0
                    : resolveManualCrossfadeDuration(transitionSettings.duration, [
                          currentRemaining / currentAudio.playbackRate,
                          nextDuration / nextAudio.playbackRate,
                      ]);

            manualCrossfadeActiveRef.current = true;
            activeCrossfadeSettingsRef.current = transitionSettings;
            nextPlayer.setVolume(0);
            if (venue) nextAudio.volume = 0;
            nextPlayer.ref?.seekTo(0, 'seconds');
            setIsTransitioning('manual');

            void nextAudio
                .play()
                .then(() => {
                    if (!manualCrossfadeActiveRef.current || (venue && venueRef.current !== venue))
                        return;
                    const startedAt = performance.now();
                    const transitionDurationMs = transitionDuration * 1000;
                    let lastPosition = nextAudio.currentTime;
                    let lastAdvance = startedAt;
                    let reported = false;

                    const updateVolumes = (now: number) => {
                        if (
                            !manualCrossfadeActiveRef.current ||
                            (venue && venueRef.current !== venue)
                        ) {
                            return;
                        }

                        if (venue && (!venue.isCurrent() || nextAudio.error || nextAudio.paused)) {
                            cancelManualCrossfade();
                            return;
                        }
                        if (venue && nextAudio.currentTime > lastPosition) {
                            lastPosition = nextAudio.currentTime;
                            lastAdvance = now;
                        } else if (venue && now - lastAdvance > 3000) {
                            cancelManualCrossfade();
                            return;
                        }
                        // Drive a remote handover from decoded media time. Buffering the new source
                        // must never fade a still-playing outgoing track into silence.
                        const elapsed = venue
                            ? (nextAudio.currentTime / nextAudio.playbackRate) * 1000
                            : now - startedAt;
                        const progress = Math.min(1, elapsed / Math.max(1, transitionDurationMs));
                        const volumes = calculateCrossfadeVolumes(
                            progress,
                            venue ? usePlayerStoreBase.getState().player.volume : volume,
                            transitionSettings.style,
                        );
                        currentPlayer.setVolume(volumes.current);
                        nextPlayer.setVolume(volumes.next);

                        if (venue && !reported && progress > 0 && now >= venue.deadline - 8000) {
                            // A 21s overlap outlasts the Monitor command. Acknowledge actual incoming
                            // playback while allowing the configured transition to finish locally.
                            venue.reply('playing');
                            reported = true;
                        }
                        if (progress >= 1) {
                            finishManualCrossfade(activePlayerNum);
                            return;
                        }

                        manualCrossfadeFrameRef.current = requestAnimationFrame(updateVolumes);
                    };

                    manualCrossfadeFrameRef.current = requestAnimationFrame(updateVolumes);
                })
                .catch(() => {
                    if (!venue || venueRef.current === venue) cancelManualCrossfade();
                });
        },
        [
            cancelManualCrossfade,
            crossfadeDuration,
            crossfadeStyle,
            finishFadeToNext,
            finishManualCrossfade,
            isTransitioning,
            transitionType,
            volume,
        ],
    );

    useEffect(() => {
        const start = () => startManualCrossfade();
        eventEmitter.on('MEDIA_FADE_NEXT', start);
        return () => {
            eventEmitter.off('MEDIA_FADE_NEXT', start);
        };
    }, [startManualCrossfade]);

    const handleOnEndedPlayer1 = useCallback(() => {
        const activePlayerNum = usePlayerStoreBase.getState().player.playerNum;
        if (manualCrossfadeActiveRef.current) {
            if (activePlayerNum === 1) {
                finishManualCrossfade(1);
            } else {
                cancelManualCrossfade();
            }
            return;
        }

        if (activePlayerNum !== 1) {
            return;
        }

        mediaAutoNext();
        const storeStatus = usePlayerStoreBase.getState().player.status;
        if (storeStatus === PlayerStatus.PAUSED) {
            setLocalPlayerStatus(PlayerStatus.PAUSED);
            playerRef.current?.pause();
        } else {
            playerRef.current?.player1()?.ref?.getInternalPlayer().pause();

            // If mediaAutoNext resulted in a stopped/paused state (e.g. end of queue,
            // or pauseOnNextSongEnd flag), stop all audio instead of restoring volume.
            const currentStatus = usePlayerStoreBase.getState().player.status;
            if (currentStatus !== PlayerStatus.PLAYING) {
                playerRef.current?.pause();
            } else {
                playerRef.current?.setVolume(volume);
            }
            resetTransition();
        }
    }, [cancelManualCrossfade, finishManualCrossfade, mediaAutoNext, resetTransition, volume]);
    const handleOnEndedPlayer2 = useCallback(() => {
        const activePlayerNum = usePlayerStoreBase.getState().player.playerNum;
        if (manualCrossfadeActiveRef.current) {
            if (activePlayerNum === 2) {
                finishManualCrossfade(2);
            } else {
                cancelManualCrossfade();
            }
            return;
        }

        if (activePlayerNum !== 2) {
            return;
        }

        mediaAutoNext();
        const storeStatus = usePlayerStoreBase.getState().player.status;
        if (storeStatus === PlayerStatus.PAUSED) {
            setLocalPlayerStatus(PlayerStatus.PAUSED);
            playerRef.current?.pause();
        } else {
            playerRef.current?.player2()?.ref?.getInternalPlayer().pause();

            const currentStatus = usePlayerStoreBase.getState().player.status;
            if (currentStatus !== PlayerStatus.PLAYING) {
                playerRef.current?.pause();
            } else {
                playerRef.current?.setVolume(volume);
            }
            resetTransition();
        }
    }, [cancelManualCrossfade, finishManualCrossfade, mediaAutoNext, resetTransition, volume]);

    const player = usePlayer();

    usePlayerEvents(
        {
            onCurrentSongChange: () => {
                if (!manualCrossfadeFinishingRef.current) {
                    cancelManualCrossfade();
                }
                resetTransition();
            },
            onPlayerQueueChange: (queue, previous) => {
                // Refreshing a song or album title doesn't change either deck's place in the queue.
                if (queue.default === previous.default && queue.shuffled === previous.shuffled)
                    return;
                const wasManualCrossfade = manualCrossfadeActiveRef.current;
                cancelManualCrossfade();

                if (wasManualCrossfade || !isTransitioning) {
                    return;
                }

                const previousNextSong = num === 1 ? player2 : player1;
                const currentNextSong = usePlayerStoreBase.getState().getPlayerData().nextSong;
                if (previousNextSong?._uniqueId === currentNextSong?._uniqueId) {
                    return;
                }

                const activePlayerNum = usePlayerStoreBase.getState().player.playerNum;
                const activePlayer =
                    activePlayerNum === 1
                        ? playerRef.current?.player1()
                        : playerRef.current?.player2();
                const inactivePlayer =
                    activePlayerNum === 1
                        ? playerRef.current?.player2()
                        : playerRef.current?.player1();
                activePlayer?.setVolume(volume);
                inactivePlayer?.setVolume(0);
                inactivePlayer?.ref?.getInternalPlayer()?.pause();
                resetTransition();
            },
            onPlayerSeekToTimestamp: (properties) => {
                cancelManualCrossfade();
                resetTransition();

                const timestamp = properties.timestamp;

                // Reset transition state if seeking during a crossfade transition
                if (isTransitioning && transitionType === PlayerStyle.CROSSFADE) {
                    resetTransition();

                    if (num === 1) {
                        playerRef.current?.player1()?.setVolume(volume);
                        playerRef.current?.player2()?.setVolume(0);
                        playerRef.current?.player2()?.ref?.getInternalPlayer()?.pause();
                    } else {
                        playerRef.current?.player2()?.setVolume(volume);
                        playerRef.current?.player1()?.setVolume(0);
                        playerRef.current?.player1()?.ref?.getInternalPlayer()?.pause();
                    }
                }

                let type: 'fraction' | 'seconds' | undefined = undefined;

                if (timestamp < 1) {
                    type = 'seconds';
                }

                if (num === 1) {
                    playerRef.current?.player1()?.ref?.seekTo(timestamp, type);
                } else {
                    playerRef.current?.player2()?.ref?.seekTo(timestamp, type);
                }
            },
            onPlayerStatus: async (properties) => {
                if (properties.status !== PlayerStatus.PLAYING) {
                    cancelManualCrossfade();
                }
                resetTransition();

                const status = properties.status;

                // Reset crossfade transition if paused/stopped during a crossfade transition
                if (
                    status !== PlayerStatus.PLAYING &&
                    isTransitioning &&
                    transitionType === PlayerStyle.CROSSFADE
                ) {
                    if (num === 1) {
                        playerRef.current?.player1()?.setVolume(volume);
                        playerRef.current?.player2()?.setVolume(0);
                        playerRef.current?.player2()?.ref?.getInternalPlayer()?.pause();
                    } else {
                        playerRef.current?.player2()?.setVolume(volume);
                        playerRef.current?.player1()?.setVolume(0);
                        playerRef.current?.player1()?.ref?.getInternalPlayer()?.pause();
                    }
                }

                if (audioFadeOnStatusChange || properties.fadeDuration) {
                    if (status === PlayerStatus.PLAYING) {
                        fadeAndSetStatus(
                            0,
                            volume,
                            properties.fadeDuration || PLAY_PAUSE_FADE_DURATION,
                            PlayerStatus.PLAYING,
                        );
                    } else {
                        fadeAndSetStatus(
                            volume,
                            0,
                            properties.fadeDuration || PLAY_PAUSE_FADE_DURATION,
                            status,
                        );
                    }
                } else {
                    if (status === PlayerStatus.PLAYING) {
                        playerRef.current?.setVolume(volume);
                        setLocalPlayerStatus(PlayerStatus.PLAYING);
                    } else {
                        playerRef.current?.setVolume(volume);
                        setLocalPlayerStatus(status);
                    }
                }
            },
            onPlayerVolume: (properties) => {
                const volume = properties.volume;
                playerRef.current?.setVolume(volume);
            },
            onQueueCleared: () => {
                player.mediaStop();
            },
        },
        [
            volume,
            num,
            isTransitioning,
            player1,
            player2,
            transitionType,
            audioFadeOnStatusChange,
            cancelManualCrossfade,
            resetTransition,
        ],
    );

    // Cleanup fade interval on unmount
    useEffect(() => {
        return () => {
            if (fadeIntervalRef.current) {
                clearInterval(fadeIntervalRef.current);
                fadeIntervalRef.current = null;
            }
            if (manualCrossfadeFrameRef.current !== null) {
                cancelAnimationFrame(manualCrossfadeFrameRef.current);
                manualCrossfadeFrameRef.current = null;
            }
            manualCrossfadeActiveRef.current = false;
            venueRef.current?.reply('failed');
            venueRef.current = null;
            finishFadeToNext();
        };
    }, [finishFadeToNext]);

    useEffect(() => {
        if (status !== PlayerStatus.PLAYING) {
            return;
        }

        const interval = setInterval(() => {
            const activePlayer =
                num === 1 ? playerRef.current?.player1() : playerRef.current?.player2();
            const internalPlayer =
                activePlayer?.ref?.getInternalPlayer() as HTMLAudioElement | null;

            if (!internalPlayer) {
                return;
            }

            const currentTime = internalPlayer.currentTime;

            if (
                transitionType === PlayerStyle.CROSSFADE ||
                transitionType === PlayerStyle.GAPLESS
            ) {
                setTimestamp(currentTime);
            }
        }, 500);

        return () => clearInterval(interval);
    }, [status, num, setTimestamp, transitionType]);

    useEffect(() => {
        if (status !== PlayerStatus.PLAYING || localPlayerStatus === PlayerStatus.PLAYING) {
            return;
        }
        if (fadeIntervalRef.current) {
            clearInterval(fadeIntervalRef.current);
            fadeIntervalRef.current = null;
        }
        playerRef.current?.setVolume(volume);
        setLocalPlayerStatus(PlayerStatus.PLAYING);
    }, [status, localPlayerStatus, volume]);

    useEffect(
        () =>
            registerVenueHandoff((request) => {
                const state = usePlayerStoreBase.getState();
                const idle =
                    state.player.playerNum === 1
                        ? playerRef.current?.player2()
                        : playerRef.current?.player1();
                const audio = idle?.ref?.getInternalPlayer() as HTMLAudioElement | undefined;
                if (
                    venueRef.current ||
                    state.fadeToNextActive ||
                    activeCrossfadeSettingsRef.current ||
                    audio?.paused === false
                ) {
                    request.reply('failed');
                    return;
                }
                venueRef.current = request;
                // Keep a late readiness event from restoring full volume before the first frame.
                idle?.setVolume(0);
                usePlayerStoreBase.setState({ fadeToNextActive: true });
                setVenueHandoff(request);
            }),
        [],
    );

    useEffect(() => {
        if (!venueHandoff) return;
        const url = num === 1 ? player2Url : player1Url;
        const interval = setInterval(() => {
            if (venueRef.current !== venueHandoff) return;
            const idle = num === 1 ? playerRef.current?.player2() : playerRef.current?.player1();
            const audio = idle?.ref?.getInternalPlayer() as HTMLAudioElement | undefined;
            // Once the incoming audio advances, the fade loop owns progress and cancellation.
            if (
                manualCrossfadeActiveRef.current &&
                audio &&
                !audio.paused &&
                audio.currentTime > 0
            ) {
                clearInterval(interval);
                return;
            }
            if (!venueHandoff.isCurrent() || performance.now() >= venueHandoff.deadline) {
                cancelManualCrossfade();
                return;
            }
            if (
                manualCrossfadeActiveRef.current ||
                !url ||
                !audio ||
                audio.currentSrc !== new URL(url, document.baseURI).href
            )
                return;
            if (audio.error) {
                cancelManualCrossfade();
            } else if (audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
                startManualCrossfade(venueHandoff);
            }
        }, 40);
        return () => clearInterval(interval);
    }, [cancelManualCrossfade, num, player1Url, player2Url, startManualCrossfade, venueHandoff]);

    const calculateReplayGain = useCallback(
        (song: QueueSong, source: SongSource): number => {
            return calculateReplayGainMultiplier({
                clip: playback.replayGainClip,
                fallbackDB: playback.replayGainFallbackDB,
                gainInfo: { ...song.gain, track: source.trackGainDB ?? song.gain?.track },
                mode: getReplayGainMode(volumeLevelingMode),
                peakInfo: song.peak,
                preampDB: playback.replayGainPreampDB,
            });
        },
        [
            playback.replayGainClip,
            playback.replayGainFallbackDB,
            playback.replayGainPreampDB,
            volumeLevelingMode,
        ],
    );

    useEffect(() => {
        if (!webAudio || !player1 || !player1Source || !source1?.url) return;

        const newGain = calculateReplayGain(player1, source1);

        // Apply per player slot whenever its song/source is ready so pre-started
        // inactive players have correct gain before gapless/crossfade transitions.
        try {
            webAudio.gains[0].gain.setValueAtTime(
                Math.max(0, newGain),
                webAudio.context.currentTime,
            );
        } catch (error) {
            console.error('Error setting gain', error);
        }
    }, [calculateReplayGain, player1, player1Source, source1, webAudio]);

    useEffect(() => {
        if (!webAudio || !player2 || !player2Source || !source2?.url) return;

        const newGain = calculateReplayGain(player2, source2);

        try {
            webAudio.gains[1].gain.setValueAtTime(
                Math.max(0, newGain),
                webAudio.context.currentTime,
            );
        } catch (error) {
            console.error('Error setting gain', error);
        }
    }, [calculateReplayGain, player2, player2Source, source2, webAudio]);

    const recoverOfflineSource = useCallback(
        async (song: QueueSong | undefined, position: number, slot: 1 | 2) => {
            if (!song) return false;

            try {
                const source = await getSongSource(song, transcode, {
                    allowOffline: false,
                    forRenderer: true,
                });
                if (!source.url) return false;

                const resumePosition =
                    slot === num
                        ? Math.max(position, useTimestampStoreBase.getState().timestamp)
                        : position;

                if (slot === 1) {
                    pendingRecoverySeek1Ref.current = resumePosition;
                    setPlayer1Fallback({ songUniqueId: song._uniqueId, source });
                } else {
                    pendingRecoverySeek2Ref.current = resumePosition;
                    setPlayer2Fallback({ songUniqueId: song._uniqueId, source });
                }
                return true;
            } catch (error) {
                logger.error('Failed to resolve streaming fallback for offline playback', {
                    error,
                    serverId: song._serverId,
                    songId: song.id,
                });
                return false;
            }
        },
        [num, transcode],
    );

    const applyRecoverySeekIfNeeded = useCallback((reactPlayer: ReactPlayer, slot: 1 | 2) => {
        const pendingSeekRef = slot === 1 ? pendingRecoverySeek1Ref : pendingRecoverySeek2Ref;
        if (pendingSeekRef.current < 0) return;

        const seekTo = pendingSeekRef.current;
        pendingSeekRef.current = -1;
        reactPlayer.seekTo(seekTo, 'seconds');
    }, []);

    const applyPendingSeekIfNeeded = useCallback(
        (reactPlayer: ReactPlayer, activeSlot: 1 | 2) => {
            if (pendingLocalSeekRef.current <= 0) return;
            if (activeSlot !== num) return;
            const seekTo = pendingLocalSeekRef.current;
            pendingLocalSeekRef.current = -1;
            reactPlayer.seekTo(seekTo, 'seconds');
            if (status === PlayerStatus.PLAYING) {
                playerRef.current?.setVolume(volume);
                setLocalPlayerStatus(PlayerStatus.PLAYING);
            }
        },
        [num, status, volume],
    );

    const handlePlayer1Start = useCallback(
        async (reactPlayer: ReactPlayer) => {
            applyRecoverySeekIfNeeded(reactPlayer, 1);
            applyPendingSeekIfNeeded(reactPlayer, 1);
            if (!webAudio || player1Source) return;
            if (player1Url) {
                // This should fire once, only if the source is real (meaning we
                // saw the dummy source) and the context is not ready
                if (webAudio.context.state !== 'running') {
                    await webAudio.context.resume();
                }
            }

            const internal = reactPlayer.getInternalPlayer() as HTMLMediaElement | undefined;
            if (internal) {
                const { context, gains } = webAudio;
                const source = context.createMediaElementSource(internal);
                source.connect(gains[0]);
                setPlayer1Source(source);
            }
        },
        [applyPendingSeekIfNeeded, applyRecoverySeekIfNeeded, player1Source, player1Url, webAudio],
    );

    const handlePlayer2Start = useCallback(
        async (reactPlayer: ReactPlayer) => {
            applyRecoverySeekIfNeeded(reactPlayer, 2);
            applyPendingSeekIfNeeded(reactPlayer, 2);
            if (!webAudio || player2Source) return;
            if (player2Url) {
                if (webAudio.context.state !== 'running') {
                    await webAudio.context.resume();
                }
            }

            const internal = reactPlayer.getInternalPlayer() as HTMLMediaElement | undefined;
            if (internal) {
                const { context, gains } = webAudio;
                const source = context.createMediaElementSource(internal);
                source.connect(gains[1]);
                setPlayer2Source(source);
            }
        },
        [applyPendingSeekIfNeeded, applyRecoverySeekIfNeeded, player2Source, player2Url, webAudio],
    );

    const handleOnErrorPause = useCallback(() => {
        mediaPause();
        toast.error({
            message: t('error.playbackPausedDueToError'),
        });
    }, [mediaPause, t]);

    const loopPlayer1 = repeat === PlayerRepeat.ONE && num === 1;
    const loopPlayer2 = repeat === PlayerRepeat.ONE && num === 2;

    return (
        <WebPlayerEngine
            isMuted={isMuted}
            isTransitioning={Boolean(isTransitioning)}
            loopPlayer1={loopPlayer1}
            loopPlayer2={loopPlayer2}
            onEndedPlayer1={handleOnEndedPlayer1}
            onEndedPlayer2={handleOnEndedPlayer2}
            onErrorPause={handleOnErrorPause}
            onOfflineSourceErrorPlayer1={(position) => recoverOfflineSource(player1, position, 1)}
            onOfflineSourceErrorPlayer2={(position) => recoverOfflineSource(player2, position, 2)}
            onProgressPlayer1={onProgressPlayer1}
            onProgressPlayer2={onProgressPlayer2}
            onStartedPlayer1={handlePlayer1Start}
            onStartedPlayer2={handlePlayer2Start}
            playerNum={num}
            playerRef={playerRef}
            playerStatus={localPlayerStatus}
            preservesPitch={preservePitch}
            songUniqueId1={player1?._uniqueId}
            songUniqueId2={player2?._uniqueId}
            speed={speed}
            src1={player1Url}
            src2={player2Url}
            tightSmartEntry={Boolean(queuePlan?.tightEntry)}
            trackGainDB1={source1?.trackGainDB}
            trackGainDB2={source2?.trackGainDB}
            venueHandoffPending={Boolean(venueHandoff)}
            volume={volume}
        />
    );
}

function crossfadeHandler(args: {
    activeCrossfadeSettingsRef: MutableRefObject<ActiveCrossfade | null>;
    crossfadeDuration: number;
    crossfadeStyle: CrossfadeStyle;
    currentPlayer: {
        ref: null | ReactPlayer;
        setVolume: (volume: number) => void;
    };
    currentPlayerNum: number;
    currentTime: number;
    duration: number;
    hasNextSong: boolean;
    isTransitioning: boolean | string;
    nextPlayer: {
        ref: null | ReactPlayer;
        setVolume: (volume: number) => void;
    };
    playerNum: number;
    queuePlan?: SmartTransitionPlan;
    setIsTransitioning: Dispatch<boolean | string>;
    volume: number;
}) {
    const {
        activeCrossfadeSettingsRef,
        crossfadeDuration,
        crossfadeStyle,
        currentPlayer,
        currentPlayerNum,
        currentTime,
        duration,
        hasNextSong,
        isTransitioning,
        nextPlayer,
        playerNum,
        setIsTransitioning,
        volume,
    } = args;
    const player = `player${playerNum}`;

    const upcomingPlan = args.queuePlan;
    const smartPlan = isTransitioning
        ? activeCrossfadeSettingsRef.current?.smartPlan
        : upcomingPlan;
    const naturalOverlap = smartPlan?.overlap;

    if (usePlayerStoreBase.getState().player.status !== PlayerStatus.PLAYING) {
        activeCrossfadeSettingsRef.current = null;
        if (isTransitioning) {
            setIsTransitioning(false);
        }
        return;
    }

    // If there is no next song to transition to, ensure we don't enter or stay in a transition
    if (!hasNextSong) {
        activeCrossfadeSettingsRef.current = null;
        currentPlayer.setVolume(volume);
        nextPlayer.setVolume(0);
        nextPlayer.ref?.getInternalPlayer()?.pause();

        if (isTransitioning) {
            setIsTransitioning(false);
        }

        return;
    }

    if (!isTransitioning) {
        const effectiveCrossfadeDuration =
            naturalOverlap ??
            resolveAutomaticCrossfadeDuration(crossfadeDuration, [
                duration,
                getDuration(nextPlayer.ref),
            ]);

        if (
            duration > 0 &&
            effectiveCrossfadeDuration > 0 &&
            currentTime > duration - effectiveCrossfadeDuration
        ) {
            // Skip pre-starting next player if pauseOnNextSongEnd is set
            if (usePlayerStoreBase.getState().player.pauseOnNextSongEnd) {
                return;
            }

            activeCrossfadeSettingsRef.current = {
                ...captureCrossfadeTransitionSettings(effectiveCrossfadeDuration, crossfadeStyle),
                smartPlan,
            };
            nextPlayer.setVolume(naturalOverlap === undefined ? 0 : volume);
            nextPlayer.ref?.getInternalPlayer().play();
            return setIsTransitioning(player);
        }

        return;
    }

    if (isTransitioning !== player && currentPlayerNum !== playerNum) {
        return;
    }

    const transitionSettings = resolveCrossfadeTransitionSettings(
        Boolean(isTransitioning),
        activeCrossfadeSettingsRef.current,
        crossfadeDuration,
        crossfadeStyle,
    );
    const timeLeft = duration - currentTime;

    const progress = (transitionSettings.duration - timeLeft) / transitionSettings.duration;

    // Make room for the first word by lowering only the outgoing decay.
    // Keep the outgoing track at its natural level during any silent lead-in.
    let outgoingVolume = volume;
    if (smartPlan?.protected) {
        const introTime = nextPlayer.ref?.getInternalPlayer()?.currentTime ?? 0;
        const tailGain = protectedOutroGain(introTime, smartPlan.introOnset);
        // The engine squares the volume control before setting media gain.
        outgoingVolume *= Math.sqrt(tailGain);
    }
    const crossfadeVolumes =
        naturalOverlap === undefined
            ? calculateCrossfadeVolumes(progress, volume, transitionSettings.style)
            : { current: outgoingVolume, next: volume };

    // Set volumes for both players
    currentPlayer.setVolume(crossfadeVolumes.current);
    nextPlayer.setVolume(crossfadeVolumes.next);
}

function gaplessHandler(args: {
    currentTime: number;
    duration: number;
    hasNextSong: boolean;
    isFlac: boolean;
    isTransitioning: boolean | string;
    nextPlayer: {
        ref: null | ReactPlayer;
        setVolume: (volume: number) => void;
    };
    setIsTransitioning: Dispatch<boolean | string>;
}) {
    const {
        currentTime,
        duration,
        hasNextSong,
        isFlac,
        isTransitioning,
        nextPlayer,
        setIsTransitioning,
    } = args;

    if (usePlayerStoreBase.getState().player.status !== PlayerStatus.PLAYING) {
        if (isTransitioning) {
            setIsTransitioning(false);
        }
        return null;
    }

    if (!hasNextSong) {
        nextPlayer.ref?.getInternalPlayer()?.pause();
        if (isTransitioning) setIsTransitioning(false);
        return null;
    }

    // Ignore invalid durations (e.g. during URL load or empty source placeholder)
    if (!Number.isFinite(duration) || duration < 2) {
        if (isTransitioning) {
            setIsTransitioning(false);
        }
        return null;
    }

    if (!isTransitioning) {
        if (currentTime > duration - 2) {
            return setIsTransitioning(true);
        }

        return null;
    }

    const durationPadding = getDurationPadding(isFlac);

    if (currentTime + durationPadding >= duration) {
        // Skip pre-starting next player if pauseOnNextSongEnd is set
        if (usePlayerStoreBase.getState().player.pauseOnNextSongEnd) {
            return null;
        }

        return nextPlayer.ref
            ?.getInternalPlayer()
            ?.play()
            .catch(() => {});
    }

    return null;
}

function getDuration(ref: null | ReactPlayer | undefined) {
    return ref?.getInternalPlayer()?.duration || 0;
}

function getDurationPadding(isFlac: boolean) {
    switch (isFlac) {
        case false:
            return 0.116;
        case true:
            return 0.065;
    }
}
