import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const pinned = require('../package.json').devDependencies.electron;

test('Electron is pinned to the installed version used by development and packaging', () => {
    assert.equal(pinned, require('electron/package.json').version);
});

for (const config of ['electron-builder.yml', 'electron-builder-beta.yml']) {
    test(`${config} inherits the installed Electron version`, () => {
        const yaml = readFileSync(new URL(`../${config}`, import.meta.url), 'utf8');
        assert.doesNotMatch(yaml, /^\s*['"]?electronVersion['"]?\s*:/m);
    });
}
