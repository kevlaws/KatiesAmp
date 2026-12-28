import clsx from 'clsx';
import formatDuration from 'format-duration';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import styles from './katies-wrapped.module.css';

import videoUrl from '/@/renderer/features/search/assets/katies-wrapped-2026.mp4';
import gold from '/@/renderer/features/shared/components/gold-button.module.css';
import { ActionIcon } from '/@/shared/components/action-icon/action-icon';
import { Button } from '/@/shared/components/button/button';
import { Icon } from '/@/shared/components/icon/icon';
import { Modal } from '/@/shared/components/modal/modal';
import { useDisclosure } from '/@/shared/hooks/use-disclosure';

// A single campaign. Both UK midnights fall in GMT.
const START = Date.parse('2026-12-01T00:00:00Z');
const END = Date.parse('2027-01-08T00:00:00Z');
const inSeason = (now: number) => now >= START && now < END;

export const KatiesWrapped = () => {
    const [visible, setVisible] = useState(() => inSeason(Date.now()));

    useEffect(() => {
        let timer: number;
        const refresh = () => {
            window.clearTimeout(timer);
            const now = Date.now();
            setVisible(inSeason(now));
            if (now >= END) return;

            // The whole campaign is longer than the maximum browser timeout.
            const next = now < START ? START : END;
            timer = window.setTimeout(refresh, Math.min(next - now, 86_400_000));
        };

        refresh();
        window.addEventListener('focus', refresh);
        document.addEventListener('visibilitychange', refresh);
        return () => {
            window.clearTimeout(timer);
            window.removeEventListener('focus', refresh);
            document.removeEventListener('visibilitychange', refresh);
        };
    }, []);

    return visible ? <WrappedLauncher /> : null;
};

const WrappedLauncher = () => {
    const { t } = useTranslation();
    const [opened, handlers] = useDisclosure(false);
    const title = t('common.wrapped.title');

    return (
        <>
            <Button
                aria-haspopup="dialog"
                aria-label={title}
                className={clsx(gold.button, styles.launch)}
                onClick={handlers.open}
                onKeyDown={(event) => {
                    if (event.key === ' ' || event.key === 'Enter') event.stopPropagation();
                }}
                title={title}
                type="button"
                variant="outline"
            >
                <Icon fill="inherit" icon="mediaPlay" size={14} />
                <span className={styles.label}>{title}</span>
            </Button>
            <Modal
                classNames={{
                    body: styles.body,
                    close: styles.close,
                    content: styles.dialog,
                    header: styles.header,
                    inner: styles.inner,
                    title: styles.title,
                }}
                closeButtonProps={{
                    'aria-label': t('common.wrapped.close'),
                    icon: <Icon icon="x" />,
                }}
                handlers={handlers}
                onKeyDown={(event) => event.stopPropagation()}
                opened={opened}
                overlayProps={{ backgroundOpacity: 0.65, blur: 1.5 }}
                scrollAreaComponent={undefined}
                size="min(43dvh, calc(100vw - 120px), 488px)"
                title={title}
                transitionProps={{ duration: 120, exitDuration: 0, transition: 'fade' }}
                yOffset={0}
            >
                {opened && <WrappedVideo />}
            </Modal>
        </>
    );
};

const WrappedVideo = () => {
    const { t } = useTranslation();
    const ref = useRef<HTMLVideoElement>(null);
    const [paused, setPaused] = useState(true);
    const [position, setPosition] = useState(0);
    const [duration, setDuration] = useState(0);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        const video = ref.current!;
        video.src = videoUrl;
        return () => {
            video.pause();
            video.removeAttribute('src');
            video.load();
        };
    }, []);

    const toggleVideo = (restart = false) => {
        const video = ref.current!;
        if (restart) video.currentTime = 0;
        if (restart || video.paused) {
            void video.play().catch((error) => {
                if (error.name !== 'AbortError') setFailed(true);
            });
        } else {
            video.pause();
        }
    };

    if (failed) return <p role="alert">{t('common.wrapped.unavailable')}</p>;

    return (
        <>
            <video
                aria-label={t('common.wrapped.title')}
                autoPlay
                className={styles.film}
                disablePictureInPicture
                disableRemotePlayback
                muted
                onClick={() => toggleVideo()}
                onError={() => setFailed(true)}
                onLoadedMetadata={(event) => setDuration(event.currentTarget.duration)}
                onPause={() => setPaused(true)}
                onPlay={() => setPaused(false)}
                onTimeUpdate={(event) => setPosition(event.currentTarget.currentTime)}
                playsInline
                ref={ref}
            />
            <div className={styles.controls}>
                <ActionIcon
                    aria-label={paused ? t('common.wrapped.play') : t('common.wrapped.pause')}
                    data-autofocus
                    icon={paused ? 'mediaPlay' : 'mediaPause'}
                    onClick={() => toggleVideo()}
                    variant="subtle"
                />
                <input
                    aria-label={t('common.wrapped.position')}
                    aria-valuetext={formatDuration(position * 1000)}
                    className={styles.seek}
                    disabled={!duration}
                    max={duration}
                    min={0}
                    onChange={(event) => {
                        ref.current!.currentTime = event.currentTarget.valueAsNumber;
                        setPosition(event.currentTarget.valueAsNumber);
                    }}
                    step={0.1}
                    type="range"
                    value={position}
                />
                <span className={styles.time}>
                    {formatDuration(position * 1000)} / {formatDuration(duration * 1000)}
                </span>
                <ActionIcon
                    aria-label={t('common.wrapped.replay')}
                    icon="refresh"
                    onClick={() => toggleVideo(true)}
                    variant="subtle"
                />
                <span className={styles.silent} title={t('common.wrapped.silent')}>
                    <Icon icon="volumeMute" size={16} />
                </span>
            </div>
        </>
    );
};
