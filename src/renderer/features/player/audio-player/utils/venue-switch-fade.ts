interface VenueOutput {
    pause: () => void;
    setGain: (gain: number) => void;
}

const FADE_MS = 1500;
let activeOutput: undefined | VenueOutput;

export function registerVenueOutput(output: VenueOutput) {
    activeOutput = output;
    return () => {
        if (activeOutput === output) activeOutput = undefined;
    };
}

export async function switchWithVenueFade(
    isCurrent: () => boolean,
    deadline: number,
    switchQueue: () => void,
) {
    const output = activeOutput;
    const start = performance.now();
    if (!output || start + FADE_MS >= deadline) return false;

    try {
        while (activeOutput === output && isCurrent()) {
            const remaining = Math.max(0, 1 - (performance.now() - start) / FADE_MS);
            output.setGain(remaining);
            if (remaining === 0) {
                // Silence the old source before restoring gain. Loading its replacement is async.
                output.pause();
                switchQueue();
                return true;
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        return false;
    } finally {
        if (activeOutput === output) output.setGain(1);
    }
}
