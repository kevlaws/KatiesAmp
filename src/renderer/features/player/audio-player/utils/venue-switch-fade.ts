import type { prepareVenueQueue } from '/@/renderer/store/player.store';

export type VenueHandoff = ReturnType<typeof prepareVenueQueue> & {
    deadline: number;
    isCurrent: () => boolean;
    reply: (result: 'failed' | 'playing') => void;
};

let receive: ((handoff: VenueHandoff) => void) | undefined;

export function registerVenueHandoff(handler: NonNullable<typeof receive>) {
    receive = handler;
    return () => {
        if (receive === handler) receive = undefined;
    };
}

export function switchVenuePlaylist(handoff: Omit<VenueHandoff, 'reply'>) {
    return new Promise<'failed' | 'playing'>((reply) => {
        if (receive) receive({ ...handoff, reply });
        else reply('failed');
    });
}
