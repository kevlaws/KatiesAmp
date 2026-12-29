/// <reference types="electron-vite/node" />

import axios, { AxiosResponse } from 'axios';

import {
    InternetProviderLyricResponse,
    InternetProviderLyricSearchResponse,
    LyricSearchQuery,
    LyricSource,
} from '.';
import createLyricsWorker from './genius-worker?nodeWorker';
import { orderSearchResults } from './shared';

import log from '/@/main/logger';

const SEARCH_URL = 'https://genius.com/api/search/song';

// Adapted from https://github.com/NyaomiDEV/Sunamu/blob/master/src/main/lyricproviders/genius.ts

export interface GeniusResponse {
    meta: Meta;
    response: Response;
}

export interface Hit {
    highlights: any[];
    index: string;
    result: Result;
    type: string;
}

export interface Meta {
    status: number;
}

export interface PrimaryArtist {
    _type: string;
    api_path: string;
    header_image_url: string;
    id: number;
    image_url: string;
    index_character: string;
    is_meme_verified: boolean;
    is_verified: boolean;
    name: string;
    slug: string;
    url: string;
}

export interface ReleaseDateComponents {
    day: number;
    month: number;
    year: number;
}

export interface Response {
    next_page: number;
    sections: Section[];
}

export interface Result {
    _type: string;
    annotation_count: number;
    api_path: string;
    artist_names: string;
    featured_artists: any[];
    full_title: string;
    header_image_thumbnail_url: string;
    header_image_url: string;
    id: number;
    instrumental: boolean;
    language: string;
    lyrics_owner_id: number;
    lyrics_state: string;
    lyrics_updated_at: number;
    path: string;
    primary_artist: PrimaryArtist;
    pyongs_count: null;
    relationships_index_url: string;
    release_date_components: ReleaseDateComponents;
    release_date_for_display: string;
    release_date_with_abbreviated_month_for_display: string;
    song_art_image_thumbnail_url: string;
    song_art_image_url: string;
    stats: Stats;
    title: string;
    title_with_featured: string;
    updated_by_human_at: number;
    url: string;
}

export interface Section {
    hits: Hit[];
    type: string;
}

export interface Stats {
    hot: boolean;
    unreviewed_annotations: number;
}

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;

export async function getLyricsBySongId(url: string, signal?: AbortSignal): Promise<null | string> {
    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const request = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
        const { data } = await axios.get<string>(url, {
            maxContentLength: MAX_PAGE_BYTES,
            responseType: 'text',
            signal: request,
        });
        if (request.aborted || typeof data !== 'string' || !data.trim()) return null;

        // Load the parser only on demand and keep large pages off the main thread.
        const worker = createLyricsWorker({ workerData: data });
        const stop = () => {
            void worker.terminate();
        };
        request.addEventListener('abort', stop, { once: true });
        try {
            return await new Promise<null | string>((resolve, reject) => {
                worker.once('message', (lyrics) => resolve(request.aborted ? null : lyrics));
                worker.once('error', reject);
                worker.once('exit', () => resolve(null));
            });
        } finally {
            request.removeEventListener('abort', stop);
        }
    } catch {
        if (!request.aborted) log.warn('Genius lyrics unavailable');
        return null;
    }
}

export async function getSearchResults(
    params: LyricSearchQuery,
    signal?: AbortSignal,
): Promise<InternetProviderLyricSearchResponse[] | null> {
    let result: AxiosResponse<GeniusResponse>;

    const searchQuery = [params.artist, params.name].join(' ');

    if (!searchQuery) {
        return null;
    }

    try {
        result = await axios.get(SEARCH_URL, {
            maxContentLength: MAX_PAGE_BYTES,
            params: {
                per_page: '5',
                q: searchQuery,
            },
            signal,
            timeout: REQUEST_TIMEOUT_MS,
        });
    } catch {
        if (!signal?.aborted) log.warn('Genius search unavailable');
        return null;
    }

    const hits = result.data?.response?.sections?.[0]?.hits;
    if (!Array.isArray(hits) || signal?.aborted) return null;

    const rawSongsResult = hits
        .map((hit) => hit?.result)
        .filter(
            (song) =>
                typeof song?.artist_names === 'string' &&
                typeof song.full_title === 'string' &&
                typeof song.url === 'string',
        );

    const songResults: InternetProviderLyricSearchResponse[] = rawSongsResult.map((song) => {
        return {
            artist: song.artist_names,
            id: song.url,
            isSync: null,
            name: song.full_title,
            source: LyricSource.GENIUS,
        };
    });

    return orderSearchResults({ params, results: songResults });
}

export async function query(
    params: LyricSearchQuery,
): Promise<InternetProviderLyricResponse | null> {
    const response = await getSongId(params);
    if (!response) {
        return null;
    }

    const lyrics = await getLyricsBySongId(response.id);
    if (!lyrics) {
        return null;
    }

    return {
        artist: response.artist,
        id: response.id,
        lyrics,
        name: response.name,
        source: LyricSource.GENIUS,
    };
}

async function getSongId(
    params: LyricSearchQuery,
): Promise<null | Omit<InternetProviderLyricResponse, 'lyrics'>> {
    let result: AxiosResponse<GeniusResponse>;
    try {
        result = await axios.get(SEARCH_URL, {
            params: {
                per_page: '1',
                q: `${params.artist} ${params.name}`,
            },
        });
    } catch (e) {
        log.error('Genius search request got an error!', (e as Error)?.message);
        return null;
    }

    const hit = result.data.response?.sections?.[0]?.hits?.[0]?.result;

    if (!hit) {
        return null;
    }

    return {
        artist: hit.artist_names,
        id: hit.url,
        name: hit.title,
        source: LyricSource.GENIUS,
    };
}
