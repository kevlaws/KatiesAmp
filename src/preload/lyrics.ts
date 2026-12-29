import { ipcRenderer } from 'electron';

import {
    InternetProviderLyricSearchResponse,
    LyricGetQuery,
    LyricSearchQuery,
    LyricSource,
} from '../main/features/core/lyrics';

import { QueueSong } from '/@/shared/types/domain-types';

const getRemoteLyricsBySong = (song: QueueSong, requestId: string) => {
    const result = ipcRenderer.invoke('lyric-by-song', song, requestId);
    return result;
};

const searchRemoteLyrics = (
    params: LyricSearchQuery,
    requestId: string,
): Promise<Record<LyricSource, InternetProviderLyricSearchResponse[]>> => {
    const result = ipcRenderer.invoke('lyric-search', params, requestId);
    return result;
};

const getRemoteLyricsByRemoteId = (id: LyricGetQuery, requestId: string) => {
    const result = ipcRenderer.invoke('lyric-by-remote-id', id, requestId);
    return result;
};

const convertFurigana = (text: string): Promise<string> => {
    return ipcRenderer.invoke('lyric-convert-furigana', text);
};

const convertFuriganaFragment = (text: string): Promise<string> => {
    return ipcRenderer.invoke('lyric-convert-furigana-fragment', text);
};

const parseLyricsTextTokens = (text: string) => {
    return ipcRenderer.invoke('lyric-parse-text-tokens', text);
};

const convertRomaji = (text: string): Promise<string> => {
    return ipcRenderer.invoke('lyric-convert-romaji', text);
};

const convertRomajiTokens = (text: string) => {
    return ipcRenderer.invoke('lyric-convert-romaji-tokens', text);
};

export const lyrics = {
    cancelRequest: (requestId: string) => ipcRenderer.send('lyric-cancel', requestId),
    convertFurigana,
    convertFuriganaFragment,
    convertRomaji,
    convertRomajiTokens,
    getRemoteLyricsByRemoteId,
    getRemoteLyricsBySong,
    parseLyricsTextTokens,
    searchRemoteLyrics,
};

export type Lyrics = typeof lyrics;
