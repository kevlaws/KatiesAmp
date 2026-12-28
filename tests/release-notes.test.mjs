import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { generateReleaseNotes } from '../scripts/automation/generate-release-notes.mjs';

const stable = {
    changes: 'The label now reads **PLAYLIST**.',
    channel: 'release',
    customIntro: 'The album got asked for ID.',
    customTitle: 'Playlist, Actually',
    guidance: 'Your saved tracks are ready to play.',
    version: '1.24.2',
};

test('the title appears in the player body and the GitHub title for every stable release', () => {
    for (const version of ['1.24.2', '1.25.0', '2.0.0']) {
        const { notes, title } = generateReleaseNotes({ ...stable, version });
        assert.equal(title, `KatiesAmp v${version} - Playlist, Actually`);
        assert.deepEqual(notes.split('\n\n'), [
            '## Playlist, Actually',
            stable.customIntro,
            '### What’s changed',
            stable.changes,
            '### What you need to do',
            stable.guidance,
        ]);
    }
});

test('incomplete, internal or version-only notes cannot be used for a stable release', () => {
    for (const field of ['customTitle', 'customIntro', 'changes', 'guidance']) {
        assert.throws(() => generateReleaseNotes({ ...stable, [field]: '  ' }), /Stable releases/);
    }
    for (const customTitle of ['KatiesAmp 1.24.2', 'v1.24.2', '## Title', 'One\nTwo']) {
        assert.throws(() => generateReleaseNotes({ ...stable, customTitle }), /headline/);
    }
    for (const changes of [
        'PR #12',
        'https://example.org',
        'Beta only',
        'KAN-124',
        'Download health',
    ]) {
        assert.throws(() => generateReleaseNotes({ ...stable, changes }), /staff-facing/);
    }
});

test('beta releases retain the automatic soundcheck notes without needing a guide', () => {
    const beta = generateReleaseNotes({ channel: 'beta', version: '1.7.0-beta.2' });
    assert.match(beta.notes, /^## /);
    assert.match(beta.notes, /soundcheck|test bench|new beta/i);
});

test('invalid release-note inputs are rejected', () => {
    assert.throws(() => generateReleaseNotes({ ...stable, version: '1.6' }), /Invalid KatiesAmp/);
    assert.throws(() => generateReleaseNotes({ ...stable, channel: 'nightly' }), /Unsupported/);
    assert.throws(() => generateReleaseNotes({ ...stable, channel: 'beta' }), /must match/);
    assert.throws(() => generateReleaseNotes({ ...stable, version: '1.7.0-beta.1' }), /must match/);
});

test('stable workflow stages a draft and sends only the curated notes for all channels', () => {
    const workflow = readFileSync(
        new URL('../.github/workflows/automation-release.yml', import.meta.url),
        'utf8',
    );
    assert.doesNotMatch(workflow, /--generate-notes/);
    assert.match(workflow, /'--notes-file', '\.release-intro\.md'/);
    assert.match(workflow, /'--prerelease'\s*\} else \{\s*\$arguments \+= '--draft'/);
});
