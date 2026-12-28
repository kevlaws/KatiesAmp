export type CompanionEdges = {
    duration: number;
    intro: number[];
    size: number;
    tail: number[];
    version: number;
};
export type CompanionPairingStatus = {
    endpoint?: string;
    error?: string;
    lastSync?: number;
    paired: boolean;
};
export type FadeRecording =
    | { edges: CompanionEdges; hash: string; protectIntro: boolean }
    | { edges?: undefined; hash: null; protectIntro: true };

export type FadeRequest = {
    duration: number;
    id: string;
    offline: boolean;
    serverId: string;
    serverUrl: string;
    size: number;
    userId?: string;
};

export type FadeScope = { serverId: string; serverUrl: string; userId: string };
export type FadeUpdate = { body: string; kind: 'changed' } | { kind: 'denied' | 'unchanged' };
export type JellyfinFadeStatus = {
    count: number;
    denied?: boolean;
    lastSync?: number;
    revision?: string;
};
