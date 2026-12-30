import { expect, getSongCell, login, navigateTo, test } from '../fixtures/katiesamp-test.mjs';

const DEFAULT_VENUE_OUTPUT_MULTIPLIER = 10 ** (3 / 20);
const ONE_DECIBEL_RATIO = 10 ** (1 / 20);
const SAMPLE_CEILING = 10 ** (-1 / 20);

const waitForActiveAudio = async (page, expectedTitle) => {
    await expect(
        page.locator('.media-player').getByText(expectedTitle, { exact: true }),
    ).toBeVisible();
    await expect
        .poll(() =>
            page.evaluate(() =>
                [...document.querySelectorAll('audio')].some(
                    (audio) => !audio.paused && audio.currentTime > 0,
                ),
            ),
        )
        .toBe(true);
};

const waitForSettledSingleTrack = async (page, expectedSongId) => {
    const hasOnlyExpectedTrackPlaying = () =>
        page.evaluate((songId) => {
            const activeAudio = [...document.querySelectorAll('audio')].filter(
                (audio) => !audio.paused && audio.currentTime > 0,
            );
            if (activeAudio.length !== 1) return false;

            const source = decodeURIComponent(activeAudio[0].currentSrc).toLowerCase();
            return (
                source.includes(`/audio/${songId.toLowerCase()}/`) ||
                source.includes(`/items/${songId.toLowerCase()}/`)
            );
        }, expectedSongId);

    await expect.poll(hasOnlyExpectedTrackPlaying, { timeout: 20_000 }).toBe(true);

    // Require the single-track state to remain stable before sampling. This avoids
    // measuring the tail of the previous element during a manual crossfade.
    await page.waitForTimeout(300);
    await expect.poll(hasOnlyExpectedTrackPlaying).toBe(true);
};

const measureOutput = (page, sampleCount = 16) =>
    page.evaluate(async (count) => {
        const automation = window.__katiesAmpAudioAutomation;
        if (!automation?.dsp?.outputAnalyser) {
            throw new Error('KatiesAmp Web Audio automation probe is unavailable');
        }
        if (automation.context.state !== 'running') await automation.context.resume();

        const analyser = automation.dsp.outputAnalyser;
        const samples = new Float32Array(analyser.fftSize);
        let peak = 0;
        let sumOfSquares = 0;
        let values = 0;
        for (let sample = 0; sample < count; sample += 1) {
            analyser.getFloatTimeDomainData(samples);
            for (const value of samples) {
                peak = Math.max(peak, Math.abs(value));
                sumOfSquares += value * value;
                values += 1;
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
        }

        return {
            peak,
            rms: Math.sqrt(sumOfSquares / values),
        };
    }, sampleCount);

test('@full keeps the selected Windows audio output through an update and reasserts it', async ({
    page,
}) => {
    await page.addInitScript(() => {
        window.__katiesAmpSinkCalls = [];
        window.__katiesAmpActiveSink = '';
        window.__katiesAmpSinkAvailable = sessionStorage.getItem('sink-available') === 'true';

        if (sessionStorage.getItem('audio-output-seeded') !== 'true') {
            const persistedSettings = JSON.parse(
                localStorage.getItem('store_settings') || '{"state":{}}',
            );
            localStorage.setItem(
                'store_settings',
                JSON.stringify({
                    ...persistedSettings,
                    state: {
                        ...persistedSettings.state,
                        playback: {
                            ...persistedSettings.state?.playback,
                            audioDeviceId: 'venue-output',
                            type: 'web',
                            webAudio: true,
                        },
                    },
                    // Simulate the persisted store from the immediately previous release.
                    version: 38,
                }),
            );
            sessionStorage.setItem('audio-output-seeded', 'true');
        }

        Object.defineProperty(AudioContext.prototype, 'setSinkId', {
            configurable: true,
            value: async function setSinkId(sinkId) {
                window.__katiesAmpSinkCalls.push(sinkId);
                if (!window.__katiesAmpSinkAvailable) {
                    throw new DOMException('Audio endpoint is not ready', 'NotFoundError');
                }
                window.__katiesAmpActiveSink = sinkId;
            },
        });

        Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
            configurable: true,
            value: async () => [
                {
                    deviceId: 'default',
                    groupId: 'default-group',
                    kind: 'audiooutput',
                    label: 'System default',
                    toJSON: () => ({}),
                },
                {
                    deviceId: 'venue-output',
                    groupId: 'venue-group',
                    kind: 'audiooutput',
                    label: 'Venue USB Audio',
                    toJSON: () => ({}),
                },
            ],
        });
    });

    await page.reload();
    await login(page);

    await expect
        .poll(() => page.evaluate(() => window.__katiesAmpSinkCalls.includes('venue-output')))
        .toBe(true);

    await page.evaluate(() => {
        window.__katiesAmpSinkAvailable = true;
        sessionStorage.setItem('sink-available', 'true');
        navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
    });
    await expect.poll(() => page.evaluate(() => window.__katiesAmpActiveSink)).toBe('venue-output');

    const storedPreference = await page.evaluate(() => {
        const playback = JSON.parse(localStorage.getItem('store_settings') || '{"state":{}}').state
            ?.playback;
        return {
            deviceId: playback?.audioDeviceId,
            deviceLabel: playback?.audioDeviceLabel,
        };
    });
    expect(storedPreference).toEqual({
        deviceId: 'venue-output',
        deviceLabel: 'Venue USB Audio',
    });

    await page.reload();
    await expect.poll(() => page.evaluate(() => window.__katiesAmpActiveSink)).toBe('venue-output');
});

test('@full routes HTML audio to the saved output when Web Audio is disabled', async ({ page }) => {
    await page.addInitScript(() => {
        window.__katiesAmpElementSinkCalls = [];
        if (sessionStorage.getItem('audio-output-seeded') !== 'true') {
            const persistedSettings = JSON.parse(
                localStorage.getItem('store_settings') || '{"state":{}}',
            );
            localStorage.setItem(
                'store_settings',
                JSON.stringify({
                    ...persistedSettings,
                    state: {
                        ...persistedSettings.state,
                        playback: {
                            ...persistedSettings.state?.playback,
                            audioDeviceId: 'venue-output',
                            audioDeviceLabel: 'Venue USB Audio',
                            type: 'web',
                            webAudio: false,
                        },
                    },
                }),
            );
            sessionStorage.setItem('audio-output-seeded', 'true');
        }
        Object.defineProperty(HTMLMediaElement.prototype, 'setSinkId', {
            configurable: true,
            value: async function setSinkId(sinkId) {
                window.__katiesAmpElementSinkCalls.push(sinkId);
            },
        });
        Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
            configurable: true,
            value: async () => [
                {
                    deviceId: 'venue-output',
                    groupId: 'venue-group',
                    kind: 'audiooutput',
                    label: 'Venue USB Audio',
                    toJSON: () => ({}),
                },
            ],
        });
    });

    await page.reload();
    await login(page);
    await navigateTo(page, '/library/songs');

    const firstSong = getSongCell(page, 'Automation Track 1');
    await expect(firstSong).toBeVisible({ timeout: 15_000 });
    await firstSong.dblclick();

    await expect
        .poll(() =>
            page.evaluate(() => window.__katiesAmpElementSinkCalls.includes('venue-output')),
        )
        .toBe(true);
});

test('@full measures levelling, limiting, and crossfade through the live Web Audio graph', async ({
    page,
}) => {
    await login(page);
    await navigateTo(page, '/library/songs');

    const firstSong = getSongCell(page, 'Automation Track 1');
    await expect(firstSong).toBeVisible({ timeout: 15_000 });
    await firstSong.dblclick();
    await waitForActiveAudio(page, 'Automation Track 1');
    await waitForSettledSingleTrack(page, 'song-1');
    await expect
        .poll(() =>
            page.evaluate(() => window.__katiesAmpAudioAutomation?.dsp?.venueOutputGain.gain.value),
        )
        .toBeCloseTo(DEFAULT_VENUE_OUTPUT_MULTIPLIER, 5);
    const quietTrack = await measureOutput(page);

    await page.getByRole('button', { name: 'View queue' }).click();
    await page
        .locator('#sidebar-queue')
        .getByText('Automation Track 2', { exact: true })
        .first()
        .dblclick();
    await waitForActiveAudio(page, 'Automation Track 2');
    await waitForSettledSingleTrack(page, 'song-2');
    const loudTrack = await measureOutput(page);

    expect(quietTrack.rms).toBeGreaterThan(0.01);
    expect(loudTrack.rms).toBeGreaterThan(0.01);
    const normalizedOutputRatio = loudTrack.rms / quietTrack.rms;
    expect(normalizedOutputRatio).toBeGreaterThanOrEqual(1 / ONE_DECIBEL_RATIO);
    expect(normalizedOutputRatio).toBeLessThanOrEqual(ONE_DECIBEL_RATIO);

    // Let the player own the gains throughout this real queue transition.
    await page.evaluate(() => {
        const active = [...document.querySelectorAll('audio')].find((audio) => !audio.paused);
        if (!active || !Number.isFinite(active.duration)) {
            throw new Error('No active audio element is available for the crossfade probe');
        }
        active.currentTime = Math.max(0, active.duration - 4);
    });

    await expect
        .poll(() =>
            page.evaluate(
                () =>
                    [...document.querySelectorAll('audio')].filter((audio) => !audio.paused).length,
            ),
        )
        .toBeGreaterThan(1);
    const crossfade = await measureOutput(page, 24);

    expect(crossfade.rms).toBeGreaterThan(0.005);
    for (const output of [quietTrack, loudTrack, crossfade]) {
        expect(output.peak).toBeLessThanOrEqual(SAMPLE_CEILING);
    }
});

// Schedule repeatable stereo transients in the actual player slots. Capture the
// entire burst on each channel so a mono downmix or a late poll cannot hide a peak.
const measureBurst = (page, slots, multiplier = 1) =>
    page.evaluate(
        async ({ multiplier, slots }) => {
            const { context, dsp, gains } = window.__katiesAmpAudioAutomation;
            await context.resume();
            const splitter = context.createChannelSplitter(2);
            dsp.outputAnalyser.connect(splitter);
            const meters = [0, 1].map((channel) => {
                const meter = context.createAnalyser();
                meter.fftSize = 32768;
                splitter.connect(meter, channel);
                return meter;
            });
            const before = context.createAnalyser();
            before.fftSize = 32768;
            dsp.limiter.connect(before);
            const rate = context.sampleRate;
            const length = Math.floor(rate * 0.2);
            const sources = gains.slice(0, slots).map((gain, index) => {
                const source = context.createBufferSource();
                const buffer = context.createBuffer(2, length, rate);
                const left = buffer.getChannelData(0);
                const right = buffer.getChannelData(1);
                for (let i = 0; i < length; i++) {
                    const angle = ((i / length) * Math.PI) / 2;
                    const fade = slots === 1 ? 1 : index === 0 ? Math.cos(angle) : Math.sin(angle);
                    // Short attacks every 50 ms over a much quieter sustained tone.
                    const age = (i / rate) % 0.05;
                    const envelope = 0.12 + 0.77 * Math.exp(-age / 0.004);
                    const sample =
                        multiplier * fade * envelope * Math.cos((2 * Math.PI * 440 * i) / rate);
                    left[i] = i < length / 2 ? sample : sample * 0.25;
                    right[i] = i < length / 2 ? sample * 0.25 : sample;
                }
                source.buffer = buffer;
                source.connect(gain);
                return source;
            });
            const start = context.currentTime + 0.04;
            for (const source of sources) source.start(start);
            let reduction = 0;
            while (context.currentTime < start + 0.26) {
                reduction = Math.min(reduction, dsp.limiter.reduction);
                await new Promise((resolve) => setTimeout(resolve, 15));
            }
            const samples = new Float32Array(before.fftSize);
            const peak = (meter) => {
                meter.getFloatTimeDomainData(samples);
                return samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
            };
            const peaks = meters.map(peak);
            const input = peak(before);
            if ((context.currentTime - start) * rate > samples.length)
                throw new Error('Incomplete capture');
            for (const source of sources) source.disconnect();
            dsp.outputAnalyser.disconnect(splitter);
            splitter.disconnect();
            dsp.limiter.disconnect(before);
            return {
                input,
                peaks,
                reduction,
                worklet: dsp.peakLimiter instanceof AudioWorkletNode,
            };
        },
        { multiplier, slots },
    );

test('@full limits solo and overlapping stereo peaks at every venue boost and levelling profile', async ({
    electronApp,
    page,
}) => {
    await electronApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].webContents.setAudioMuted(true),
    );
    await login(page);
    await page.locator('.media-player').getByRole('button', { name: 'Settings' }).click();
    for (const [profile, ratio] of [
        ['Natural', 1],
        ['Tavern', 1.5],
    ]) {
        if (profile === 'Tavern') {
            await page.getByRole('combobox', { name: 'Volume levelling profile' }).click();
            await page.getByRole('option', { exact: true, name: profile }).click();
        }
        for (const boost of [3, 6, 12]) {
            const control = page.getByRole('combobox', { name: 'Venue output boost' });
            const label = boost === 3 ? '+3 dB (default)' : `+${boost} dB`;
            if ((await control.inputValue()) !== label) {
                await control.click();
                await page.getByRole('option', { exact: true, name: label }).click();
            }
            await expect
                .poll(() =>
                    page.evaluate(() => {
                        const { dsp } = window.__katiesAmpAudioAutomation;
                        return [dsp.leveler.ratio.value, dsp.venueOutputGain.gain.value];
                    }),
                )
                .toEqual([ratio, Math.fround(10 ** (boost / 20))]);
            for (const slots of [1, 2]) {
                const burst = await measureBurst(page, slots);
                expect(burst.worklet).toBe(true);
                for (const peak of burst.peaks) {
                    expect(peak).toBeGreaterThan(0.1);
                    expect(peak, `${profile} +${boost} dB, ${slots} slots`).toBeLessThanOrEqual(
                        SAMPLE_CEILING,
                    );
                }
            }
        }
    }
});

test('@full catches a forced 40x overload even if the peak processor fails', async ({
    electronApp,
    page,
}) => {
    await electronApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].webContents.setAudioMuted(true),
    );
    await login(page);
    await page.waitForFunction(() => Boolean(window.__katiesAmpAudioAutomation?.dsp?.peakLimiter));
    for (const worklet of [true, false]) {
        if (!worklet) {
            await page.evaluate(() =>
                window.__katiesAmpAudioAutomation.dsp.peakLimiter.dispatchEvent(
                    new Event('processorerror'),
                ),
            );
        }
        const burst = await measureBurst(page, 2, 40);
        expect(burst.worklet).toBe(worklet);
        expect(burst.reduction).toBeLessThan(-0.1);
        expect(burst.input).toBeGreaterThan(SAMPLE_CEILING);
        for (const peak of burst.peaks) {
            expect(peak).toBeGreaterThan(0.8);
            expect(peak).toBeLessThanOrEqual(SAMPLE_CEILING);
        }
    }
});
