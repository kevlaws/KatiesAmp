import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import {
    decibelsToLinear,
    OUTPUT_LIMITER,
} from '../src/renderer/features/player/audio-player/utils/volume-leveling.ts';

const ceiling = decibelsToLinear(OUTPUT_LIMITER.threshold);
const moduleUrl = new URL(
    '../src/renderer/features/player/audio-player/utils/peak-limiter.worklet.js',
    import.meta.url,
);

// Run the shipped processor, including its real state between render calls.
const createProcessor = (sampleRate) => {
    let processor;
    runInNewContext(readFileSync(moduleUrl, 'utf8'), {
        AudioWorkletProcessor: class {},
        registerProcessor(name, Processor) {
            assert.equal(name, 'katiesamp-peak-limiter');
            processor = new Processor({ processorOptions: { ceiling } });
        },
        sampleRate,
    });
    return (...channels) => {
        const output = [new Float32Array(128), new Float32Array(128)];
        assert.equal(processor.process([channels], [output]), true);
        return output;
    };
};

test('quiet stereo passes unchanged with one block of delay, including the final samples', () => {
    const render = createProcessor(44100);
    const left = Float32Array.from({ length: 128 }, (_, i) => 0.8 * Math.sin(i));
    const right = new Float32Array(128).fill(-0.125);
    assert.deepEqual(render(left, right), [new Float32Array(128), new Float32Array(128)]);
    assert.deepEqual(render(), [left, right]);
    assert.deepEqual(render(), [new Float32Array(128), new Float32Array(128)]);
});

test('a peak in either channel lowers both smoothly before it arrives and recovers', () => {
    for (const rate of [44100, 48000, 96000]) {
        const render = createProcessor(rate);
        const low = new Float32Array(128).fill(0.5);
        const peak = low.slice();
        peak[0] = -4;
        peak[127] = 4;
        render(low, low);
        const [ramp] = render(low, peak);
        assert.equal(ramp[0], 0.5);
        assert.ok(ramp[127] < ramp[64] && ramp[64] < ramp[0]);
        const [left, right] = render(peak, low);
        assert.equal(right[0], Math.fround(-ceiling));
        assert.equal(right[127], Math.fround(ceiling));
        assert.equal(left[0], -right[0] / 8);
        assert.deepEqual(render(low, low), [right, left]);
        const [release] = render(low, low);
        assert.ok(release[0] < release[127] && release[127] < 0.5);
        for (let i = 0; i < rate / 128; i++) render(low, low);
        assert.ok(render(low, low)[0][0] > 0.4999);
    }
});

test('opposite-polarity stereo overload stays within -1 dBFS at every block boundary', () => {
    const render = createProcessor(48000);
    const block = new Float32Array(128);
    for (let i = 0; i < 128; i++) {
        block.fill(0.3);
        block[i] = 40;
        const [left, right] = render(
            block,
            block.map((x) => -x),
        );
        for (let j = 0; j < 128; j++) {
            assert.ok(Math.abs(left[j]) <= ceiling && Math.abs(right[j]) <= ceiling);
            assert.equal(left[j] + right[j], 0);
        }
        if (i > 0) assert.equal(left[i - 1], Math.fround(ceiling));
    }
    assert.equal(render()[0][127], Math.fround(ceiling));
});

test('one non-finite block cannot silence subsequent audio', () => {
    const render = createProcessor(48000);
    const clean = new Float32Array(128).fill(0.2);
    const corrupt = clean.slice();
    corrupt[11] = NaN;
    render(clean, corrupt);
    assert.deepEqual(render(clean), [new Float32Array(128), new Float32Array(128)]);
    assert.deepEqual(render(), [clean, clean]);
});
