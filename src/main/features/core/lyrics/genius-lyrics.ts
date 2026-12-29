import { type DefaultTreeAdapterTypes, parse } from 'parse5';

const hiddenTags = new Set(['noscript', 'script', 'style', 'template']);

type Visit = {
    node: DefaultTreeAdapterTypes.Node;
    section?: string[];
};

export function extractGeniusLyrics(html: string): null | string {
    const legacy: string[][] = [];
    const sections: string[][] = [];
    const pending: Visit[] = [{ node: parse(html) }];

    // Walk in document order without recursing through arbitrarily nested markup.
    while (pending.length) {
        const visit = pending.pop()!;
        const { node } = visit;
        let { section } = visit;
        if ('value' in node) {
            section?.push(node.value);
            continue;
        }
        if (!('childNodes' in node)) continue;

        if ('tagName' in node) {
            const { attrs, tagName } = node;
            const attribute = (key: string) => attrs.find(({ name }) => name === key)?.value;
            if (hiddenTags.has(tagName) || attribute('data-exclude-from-selection') === 'true') {
                continue;
            }

            if (tagName === 'div' && !section) {
                if (attribute('class')?.split(/\s+/).includes('lyrics')) {
                    section = [];
                    legacy.push(section);
                } else if (attribute('data-lyrics-container') === 'true') {
                    section = [];
                    sections.push(section);
                }
            }
            if (tagName === 'br') section?.push('\n');
        }

        for (let i = node.childNodes.length - 1; i >= 0; i--) {
            pending.push({ node: node.childNodes[i], section });
        }
    }

    if (legacy.length) return legacy.flat().join('').trim() || null;
    const text = sections.map((parts) => parts.join('').trim()).filter(Boolean);
    return text.join('\n') || null;
}
