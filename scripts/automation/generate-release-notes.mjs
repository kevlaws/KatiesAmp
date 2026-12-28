import { pathToFileURL } from 'node:url';

const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/;

const RELEASE_PERSONALITIES = {
    beta: [
        {
            intro: 'The soundcheck continues. Please ignore the mysterious cable by the bar.',
            title: 'Soundcheck Shenanigans',
        },
        {
            intro: 'Fresh from the test bench, where it behaved perfectly while somebody was watching.',
            title: 'Mind the Feedback',
        },
        {
            intro: 'A new beta has entered the venue. It has ID and appears old enough to install.',
            title: 'One for the Road Test',
        },
    ],
};

/* eslint-disable @typescript-eslint/explicit-function-return-type */
export const generateReleaseNotes = ({
    changes = '',
    channel,
    customIntro = '',
    customTitle = '',
    guidance = '',
    version,
}) => {
    const match = VERSION_PATTERN.exec(version);
    if (!match) {
        throw new Error(`Invalid KatiesAmp release version: ${version || '(missing)'}`);
    }

    if (channel !== 'beta' && channel !== 'release') {
        throw new Error(`Unsupported release channel: ${channel}`);
    }

    const [, majorValue, minorValue, patchValue, betaValue] = match;
    if ((channel === 'beta') !== Boolean(betaValue)) {
        throw new Error('The release version and channel must match.');
    }
    const fields = [customTitle, customIntro, changes, guidance].map((s) => s.trim());
    if (channel === 'release' && fields.some((s) => !s)) {
        throw new Error(
            'Stable releases need a headline, introduction, changes and staff guidance.',
        );
    }
    if (/[\r\n]/.test(customTitle) || /^(?:#|(?:KatiesAmp\s+)?v?\d+\.)/i.test(fields[0])) {
        throw new Error('Supply a one-line headline without a heading marker or version.');
    }
    const text = fields.join('\n');
    const compact = text.toLowerCase().replace(/[^a-z]/g, '');
    if (
        /https?:\/\/|\b(?:PR|pull request)\s*#?\d+|^#{1,6}\s|\bKAN-\d+/im.test(text) ||
        /venuemonitor|jellyfin|pairingfile|downloadhealth|remoteplaylist|venuecontrol/.test(
            compact,
        ) ||
        (channel === 'release' && /\b(?:beta|pre-?release)\b/i.test(text))
    ) {
        throw new Error('Use staff-facing release text without internal details or change lists.');
    }
    const major = Number(majorValue);
    const minor = Number(minorValue);
    const patch = Number(patchValue);
    const beta = Number(betaValue || 0);
    const personalities = RELEASE_PERSONALITIES.beta;
    const personality = personalities[(major + minor + patch + beta) % personalities.length];
    const subtitle = customTitle.trim() || personality.title;
    const intro = customIntro.trim() || personality.intro;

    // The player renders the notes body, independently of the GitHub release title.
    const sections = [`## ${subtitle}`, intro];
    if (changes.trim()) sections.push('### What’s changed', changes.trim());
    if (guidance.trim()) sections.push('### What you need to do', guidance.trim());
    return { notes: sections.join('\n\n'), title: `KatiesAmp v${version} - ${subtitle}` };
};
/* eslint-enable @typescript-eslint/explicit-function-return-type */

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
    console.log(
        JSON.stringify(
            generateReleaseNotes({
                changes: process.env.KATIESAMP_RELEASE_CHANGES,
                channel: process.env.KATIESAMP_RELEASE_CHANNEL || '',
                customIntro: process.env.KATIESAMP_RELEASE_INTRO || '',
                customTitle: process.env.KATIESAMP_RELEASE_TITLE || '',
                guidance: process.env.KATIESAMP_RELEASE_GUIDANCE,
                version: process.env.KATIESAMP_RELEASE_VERSION || '',
            }),
        ),
    );
}
