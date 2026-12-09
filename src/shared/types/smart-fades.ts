export type CompanionEdges = {
    duration: number;
    intro: number[];
    size: number;
    tail: number[];
    version: number;
};
export type CompanionPairingStatus = {
    available: boolean;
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
};
