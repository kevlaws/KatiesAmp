/* eslint-disable @typescript-eslint/explicit-function-return-type -- AudioWorklet loads this file as plain JavaScript. */
// Keep the render thread free of imports and per-block allocations.
class PeakLimiter extends AudioWorkletProcessor {
    constructor({ processorOptions }) {
        super();
        this.ceiling = processorOptions.ceiling;
        this.gain = 1;
        this.pendingLimit = 1;
        this.resize(128);
    }

    process(inputs, outputs) {
        const input = inputs[0];
        const output = outputs[0];
        const frames = output[0].length;
        if (frames !== this.left.length) this.resize(frames);

        // One render quantum of look-ahead. A peak on either channel ducks both equally.
        const left = input[0];
        const right = input[1] ?? left;
        let peak = this.ceiling;
        if (left) {
            for (let i = 0; i < frames; i++) {
                peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
            }
        }

        // Both ends of the ramp are safe for the pending block. Its end must also
        // be safe for the next block, even if the first sample is the loudest.
        // Drop a corrupt block instead of letting a NaN poison every subsequent gain.
        const valid = left && Number.isFinite(peak);
        const nextLimit = valid ? this.ceiling / peak : 1;
        const end = Math.min(
            this.pendingLimit,
            nextLimit,
            this.gain + (1 - this.gain) * this.release,
        );
        const step = (end - this.gain) / frames;
        for (let i = 0; i < frames; i++) {
            const gain = this.gain + step * i;
            output[0][i] = this.left[i] * gain;
            output[1][i] = this.right[i] * gain;
            this.left[i] = valid ? left[i] : 0;
            this.right[i] = valid ? right[i] : 0;
        }
        this.gain = end;
        this.pendingLimit = nextLimit;
        return true;
    }

    resize(frames) {
        this.left = new Float32Array(frames);
        this.right = new Float32Array(frames);
        this.release = 1 - Math.exp(-frames / (sampleRate * 0.075));
    }
}

registerProcessor('katiesamp-peak-limiter', PeakLimiter);
