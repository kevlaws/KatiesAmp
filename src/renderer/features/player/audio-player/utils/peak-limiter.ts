import workletUrl from '/@/renderer/features/player/audio-player/utils/peak-limiter.worklet.js?url&no-inline';
import {
    decibelsToLinear,
    OUTPUT_LIMITER,
} from '/@/renderer/features/player/audio-player/utils/volume-leveling';
import { logger } from '/@/renderer/utils/logger';

const ceiling = decibelsToLinear(OUTPUT_LIMITER.threshold);

// Preserve the ceiling even if the browser cannot load or run the audio worklet.
export function createPeakClamp(context: AudioContext, error: unknown) {
    logger.warn('Using fallback output peak clamp', { error: String(error) });
    const clamp = context.createWaveShaper();
    const curve = new Float32Array(8193);
    for (let i = 0; i < curve.length; i++) {
        curve[i] = Math.max(-ceiling, Math.min(ceiling, (2 * i) / (curve.length - 1) - 1));
    }
    clamp.curve = curve;
    return clamp;
}

export async function createPeakLimiter(context: AudioContext) {
    let timeout: number | undefined;
    try {
        await Promise.race([
            context.audioWorklet.addModule(workletUrl),
            new Promise<never>((_, reject) => {
                timeout = window.setTimeout(
                    () => reject(new Error('Peak limiter load timed out')),
                    3000,
                );
            }),
        ]);
        if (context.state === 'closed') return;
        return new AudioWorkletNode(context, 'katiesamp-peak-limiter', {
            channelCount: 2,
            channelCountMode: 'explicit',
            outputChannelCount: [2],
            processorOptions: { ceiling },
        });
    } catch (error) {
        if (context.state === 'closed') return;
        return createPeakClamp(context, error);
    } finally {
        window.clearTimeout(timeout);
    }
}
