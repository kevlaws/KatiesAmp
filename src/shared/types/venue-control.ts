import type { VerificationReason } from './offline';

export interface DownloadHealth {
    checkedAt: number;
    current: number;
    /** Subset of unverified tracks still unresolved after a completed scheduled check. */
    overnightUnverified?: number;
    pending: number;
    state: 'checking' | 'complete' | 'deferred' | 'disabled' | 'failed' | 'retrying' | 'waiting';
    total: number;
    unverified: number;
}

export interface DownloadIssue {
    album: string;
    artist: string;
    reason: 'previous-check' | VerificationReason;
    title: string;
}

export type PairingResult = 'cancelled' | 'invalid' | 'paired' | 'rejected' | 'unavailable';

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

export interface VenueControlCommand {
    action: 'fade-in' | 'fade-out' | 'pause' | 'play' | 'queue' | 'skip' | 'volume';
    expectedQueue?: string;
    id: string;
    ids?: string[];
    remainingMs: number;
    track: string;
    volume?: number;
}

export type VenueIdentity = Pick<VenuePoll, 'deviceId' | 'userId'>;

export interface VenuePlayback {
    collection: string;
    collectionId: string;
    playback: 'paused' | 'playing' | 'stopped';
    position: number;
    track: string;
}

export interface VenuePoll {
    controlReceipt?: { id: string; status: 'applied' | 'failed' };
    controls?: {
        artist: string;
        canSkip?: boolean;
        duration: number;
        fadeNext?: boolean;
        fading?: boolean;
        queueBlocked: boolean;
        requests: { artist: string; id: string; key: string; name: string }[];
        title: string;
        version: 1;
        volume: number;
    };
    current: VenuePlayback;
    deviceId: string;
    downloadHealth?: DownloadHealth;
    downloadIssues?: { checkedAt: number; offset?: number; tracks?: DownloadIssue[] };
    receipt?: { id: string; status: 'failed' | 'playing' | 'queued' | 'unconfirmed' };
    userId: string;
}
export interface VenueReply {
    command: null | VenueCommand;
    controlCommand?: null | VenueControlCommand;
    downloadIssueRequest?: { checkedAt: number; offset: number };
    enabled: boolean;
}
