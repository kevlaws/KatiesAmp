import assert from 'node:assert/strict';
import test from 'node:test';

import { extractGeniusLyrics } from '../src/main/features/core/lyrics/genius-lyrics.ts';

test('legacy lyrics take precedence, with class tokens, entities and line breaks', () => {
    const html =
        '<div data-lyrics-container="true">duplicate</div>' +
        '<div class="old lyrics layout"> A &amp; B<br/>C<br>D<BR />E </div>';
    assert.equal(extractGeniusLyrics(html), 'A & B\nC\nD\nE');
});

test('modern sections retain annotations and omit controls, unrelated text and hidden code', () => {
    const html = `<div class="lyrics-other">Header</div>
        <div data-lyrics-container="true">A<a href="#">&#233;</a><br><span>B</span><!-- comment -->
            <div data-exclude-from-selection="true"><span>button</span></div></div>
        <div data-lyrics-container="true"><script>skip()</script><style>skip</style><template>skip</template><noscript>skip</noscript>C</div>`;
    assert.equal(extractGeniusLyrics(html), 'Aé\nB\nC');
});

test('missing and empty lyrics are unavailable', () => {
    for (const html of [
        '',
        '  ',
        '<p>Error</p>',
        '<div class="lyrics"><br /></div>',
        '<div data-lyrics-container="false">no</div>',
        '<div data-lyrics-container=',
        '<div data-lyrics-container="true"><i data-exclude-from-selection="true">UI</i></div>',
    ]) {
        assert.equal(extractGeniusLyrics(html), null);
    }
});

test('unclosed and nested containers do not duplicate text', () => {
    const html = '<div data-lyrics-container=true>A<br><div data-lyrics-container=true><b>B';
    assert.equal(extractGeniusLyrics(html), 'A\nB');
});

test('deep markup is processed without exhausting the call stack', () => {
    const html = '<div class="lyrics">' + '<span>'.repeat(12000) + 'Marker';
    assert.equal(extractGeniusLyrics(html), 'Marker');
});
