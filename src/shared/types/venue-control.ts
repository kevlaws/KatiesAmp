export interface VenueCommand {
    id: string;
    kind: 'album' | 'playlist';
    name: string;
    playback: VenuePlayback['playback'];
    remainingMs: number;
    target: string;
    timing: 'after' | 'now';
    track: string;
}

export interface VenuePlayback {
    collection: string;
    collectionId: string;
    playback: 'paused' | 'playing' | 'stopped';
    position: number;
    track: string;
}

export interface VenuePoll {
    current: VenuePlayback;
    deviceId: string;
    receipt?: { id: string; status: 'failed' | 'playing' | 'queued' | 'unconfirmed' };
    userId: string;
}

export interface VenueReply {
    command: null | VenueCommand;
    enabled: boolean;
}
