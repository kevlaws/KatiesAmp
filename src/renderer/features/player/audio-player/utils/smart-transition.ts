export type Plan = {
    introOnset?: number;
    overlap: number;
    protected: boolean;
    tightEntry: boolean;
};
// The local catalogue contains one loudness estimate per 100 ms, after track levelling.
export type TrackEdges = { duration: number; intro: number[]; protect?: boolean; tail: number[] };
type IncomingTrack = { duration: number; intro?: number[]; protect?: boolean };

const endToStart: Plan = { overlap: 0, protected: false, tightEntry: false };

export function planSmartTransition(
    outgoing?: TrackEdges,
    incoming?: IncomingTrack,
    maximum = 21,
): Plan {
    if (!outgoing || !incoming || !validEdge(outgoing.tail)) return endToStart;
    const tail = outgoing.tail;
    const head = incoming.intro;
    const limit = Math.floor(
        10 * Math.min(maximum, outgoing.duration / 2, incoming.duration / 2, tail.length / 10),
    );
    if (!Number.isFinite(limit) || limit < 1) return endToStart;

    if (!validEdge(head)) {
        if (incoming.protect) return endToStart;
        // Use only evidence from the ending. A late returning note resets this quiet run.
        const lastSound = tail.findLastIndex((db) => db >= -45);
        const quietBins = tail.length - 1 - lastSound;
        if (lastSound < 0 || quietBins < 4) return endToStart;
        const foregroundFloor = Math.max(-36, Math.min(-26, percentile(tail, 0.85) - 9));
        const lastForeground = tail.findLastIndex((db) => db >= foregroundFloor);
        if (lastForeground < 0) return endToStart;
        // Start in the final decay, at most 1.5 s before the sustained quiet tail.
        const bins = Math.min(limit, quietBins + 15, tail.length - 1 - lastForeground);
        return bins > 0 ? { overlap: bins / 10, protected: false, tightEntry: true } : endToStart;
    }
    const analysedLimit = Math.min(limit, head.length);
    const lastStrong = tail.findLastIndex((db) => db > -23);
    const lastSound = tail.findLastIndex((db) => db > -51);
    const abrupt = lastStrong >= 0 && lastSound - lastStrong <= 8;
    const opening = percentile(head.slice(0, 30), 0.8);
    const firstSecond = percentile(head.slice(0, 10), 0.8);
    // A quiet but established opening that builds quickly is a candidate for protection.
    // An explicit per-track choice always takes precedence.
    const protect =
        incoming.protect ??
        (firstSecond >= -35 && firstSecond < -26 && opening >= firstSecond + 2.5);
    if (protect || abrupt) {
        // The final 12 seconds of a long fade can already be inaudible in the room.
        // Reference the full analysed ending for a protected handover into that decay.
        const ending = percentile(tail.slice(-120), 0.85);
        const foreground = protect && !abrupt ? Math.min(-24, percentile(tail, 0.85) - 8) : -48;
        const lastHit = tail.findLastIndex((db) => db >= Math.max(-48, ending - 8, foreground));
        const firstNote = head.findIndex((db) => db >= Math.min(-36, Math.max(-48, opening - 16)));
        if (lastHit < 0 || firstNote < 0) return endToStart;
        const leadIn = protect ? firstNote : Math.min(firstNote, 10);
        const bins = tail.length - 1 - lastHit + leadIn + (protect ? 0 : 1);
        if (!bins) return endToStart;
        return {
            ...(protect && firstNote > 0 ? { introOnset: firstNote / 10 } : {}),
            overlap: Math.min(analysedLimit, bins) / 10,
            protected: protect,
            tightEntry: true,
        };
    }

    for (let count = analysedLimit; count > 0; count--) {
        let competing = 0;
        let fits = true;
        for (let i = 0; i < count; i++) {
            const a = tail[tail.length - count + i],
                b = head[i];
            if (a > -25 && b > -25) competing++;
            if (competing >= count * 0.09 || 10 ** (a / 10) + 10 ** (b / 10) >= 10 ** (-12 / 10)) {
                fits = false;
                break;
            }
        }
        if (fits) return { overlap: count / 10, protected: false, tightEntry: false };
    }
    return endToStart;
}

export function protectedOutroGain(introTime: number, introOnset = 0) {
    const audibleTime = Math.max(0, introTime - introOnset);
    return 10 ** ((-9 * Math.min(1, audibleTime / 0.25)) / 20);
}

function percentile(values: number[], fraction: number) {
    const sorted = [...values].sort((a, b) => a - b);
    const position = (sorted.length - 1) * fraction;
    const lower = Math.floor(position);
    return sorted[lower] + (sorted[Math.ceil(position)] - sorted[lower]) * (position - lower);
}

function validEdge(edge: number[] | undefined): edge is number[] {
    return (
        !!edge && edge.length >= 30 && edge.every(Number.isFinite) && edge.some((db) => db > -51)
    );
}
