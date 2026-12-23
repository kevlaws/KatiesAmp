import http from 'node:http';

const TICKS_PER_SECOND = 10_000_000;
const ONE_PIXEL_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
);

const makeWave = (durationSeconds = 12, amplitude = 4_000, frequency = 220) => {
    const sampleRate = 8_000;
    const sampleCount = sampleRate * durationSeconds;
    const dataSize = sampleCount * 2;
    const buffer = Buffer.alloc(44 + dataSize);

    buffer.write('RIFF', 0);
    buffer.writeUInt32LE(36 + dataSize, 4);
    buffer.write('WAVEfmt ', 8);
    buffer.writeUInt32LE(16, 16);
    buffer.writeUInt16LE(1, 20);
    buffer.writeUInt16LE(1, 22);
    buffer.writeUInt32LE(sampleRate, 24);
    buffer.writeUInt32LE(sampleRate * 2, 28);
    buffer.writeUInt16LE(2, 32);
    buffer.writeUInt16LE(16, 34);
    buffer.write('data', 36);
    buffer.writeUInt32LE(dataSize, 40);

    for (let index = 0; index < sampleCount; index += 1) {
        const sample = Math.sin((index / sampleRate) * Math.PI * 2 * frequency) * amplitude;
        buffer.writeInt16LE(sample, 44 + index * 2);
    }

    return buffer;
};

const makeMp3 = (durationSeconds = 12) => {
    const sampleRate = 44_100;
    const samplesPerFrame = 1_152;
    const frameLength = 417;
    const frameCount = Math.ceil((durationSeconds * sampleRate) / samplesPerFrame);
    const frameHeader = Buffer.from([0xff, 0xfb, 0x90, 0x64]);
    const buffer = Buffer.alloc(frameCount * frameLength);

    for (let index = 0; index < frameCount; index += 1) {
        frameHeader.copy(buffer, index * frameLength);
    }

    return buffer;
};

const createSong = (index, albumId = 'album-1') => ({
    Album: 'Automation Album',
    AlbumArtist: 'Automation Artist',
    AlbumArtists: [{ Id: 'artist-1', Name: 'Automation Artist' }],
    AlbumId: albumId,
    ArtistItems: [{ Id: 'artist-1', Name: 'Automation Artist' }],
    ChildCount: 0,
    Container: 'wav',
    DateCreated: '2026-01-01T00:00:00.000Z',
    GenreItems: [{ Id: 'genre-1', Name: 'Test Music' }],
    Id: `song-${index}`,
    ImageBlurHashes: {},
    ImageTags: {},
    IndexNumber: index,
    MediaSources: [
        {
            Bitrate: 128_000,
            Container: 'wav',
            Id: `source-${index}`,
            MediaStreams: [
                {
                    BitRate: 128_000,
                    Channels: 1,
                    Codec: 'pcm_s16le',
                    Index: 0,
                    SampleRate: 8_000,
                    Type: 'Audio',
                },
            ],
            Name: `Automation Track ${index}`,
            Path: `C:\\MockMusic\\Automation Track ${index}.wav`,
            Size: 192_044,
        },
    ],
    MediaType: 'Audio',
    Name: `Automation Track ${index}`,
    NormalizationGain: index === 1 ? 18 : index === 2 ? -8 : 0,
    ParentIndexNumber: 1,
    ProductionYear: 2026,
    RunTimeTicks: 12 * TICKS_PER_SECOND,
    Type: 'Audio',
    UserData: { IsFavorite: false, PlayCount: 0, Played: false },
});

const createLibrary = (songCount = 6) => {
    const songs = Array.from({ length: songCount }, (_, index) => createSong(index + 1));
    const artist = {
        Id: 'artist-1',
        ImageBlurHashes: {},
        ImageTags: {},
        Name: 'Automation Artist',
        Type: 'MusicArtist',
        UserData: { IsFavorite: false },
    };
    const album = {
        AlbumArtist: 'Automation Artist',
        AlbumArtists: [{ Id: 'artist-1', Name: 'Automation Artist' }],
        ArtistItems: [{ Id: 'artist-1', Name: 'Automation Artist' }],
        ChildCount: songs.length,
        DateCreated: '2026-01-01T00:00:00.000Z',
        GenreItems: [{ Id: 'genre-1', Name: 'Test Music' }],
        Id: 'album-1',
        ImageBlurHashes: {},
        ImageTags: {},
        Name: 'Automation Album',
        ProductionYear: 2026,
        RunTimeTicks: songs.length * 12 * TICKS_PER_SECOND,
        Studios: [],
        Type: 'MusicAlbum',
        UserData: { IsFavorite: false, PlayCount: 0, Played: false },
    };
    const playlist = {
        ChildCount: songs.length,
        DateCreated: '2026-01-01T00:00:00.000Z',
        GenreItems: [],
        Id: 'playlist-1',
        ImageBlurHashes: {},
        ImageTags: {},
        IsFolder: false,
        MediaType: 'Playlist',
        Name: 'Automation Playlist',
        Overview: 'Predictable music used only by KatiesAmp automation.',
        RunTimeTicks: songs.length * 12 * TICKS_PER_SECOND,
        Type: 'Playlist',
        UserData: { IsFavorite: false, PlayCount: 0, Played: false },
    };

    return { album, artist, playlist, songs };
};

const getQuery = (url, name) => {
    for (const [key, value] of url.searchParams.entries()) {
        if (key.toLowerCase() === name.toLowerCase()) return value;
    }

    return undefined;
};

const sendJson = (response, status, value) => {
    const body = JSON.stringify(value);
    response.writeHead(status, {
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
        'Access-Control-Allow-Origin': '*',
        'Content-Length': Buffer.byteLength(body),
        'Content-Type': 'application/json',
    });
    response.end(body);
};

const readJson = async (request) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (chunks.length === 0) return {};

    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
};

const writeAudio = async (response, audio, delayMs) => {
    if (!delayMs) {
        response.end(audio);
        return;
    }

    const chunkSize = Math.max(1, Math.ceil(audio.length / 12));
    for (let offset = 0; offset < audio.length; offset += chunkSize) {
        if (response.destroyed) return;
        response.write(audio.subarray(offset, Math.min(offset + chunkSize, audio.length)));
        await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    response.end();
};

const sendAudio = async (request, response, audio, delayMs = 0, contentType = 'audio/wav') => {
    const range = request.headers.range;
    if (!range) {
        response.writeHead(200, {
            'Accept-Ranges': 'bytes',
            'Access-Control-Allow-Origin': '*',
            'Content-Length': audio.length,
            'Content-Type': contentType,
        });
        await writeAudio(response, audio, delayMs);
        return;
    }

    const [startText, endText] = range.replace('bytes=', '').split('-');
    const start = Number(startText || 0);
    const end = Math.min(Number(endText || audio.length - 1), audio.length - 1);
    const chunk = audio.subarray(start, end + 1);
    response.writeHead(206, {
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
        'Content-Length': chunk.length,
        'Content-Range': `bytes ${start}-${end}/${audio.length}`,
        'Content-Type': contentType,
    });
    await writeAudio(response, chunk, delayMs);
};

const interruptAudioResponse = (response, audio, contentType) => {
    response.writeHead(200, {
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
        'Content-Length': audio.length,
        'Content-Type': contentType,
    });
    response.flushHeaders();
    response.write(audio.subarray(0, Math.max(1, Math.floor(audio.length / 3))));
    setImmediate(() => response.destroy());
};

export const startMockJellyfin = async ({ songCount = 6 } = {}) => {
    const state = {
        audioDelayMs: 0,
        available: true,
        cacheDownloads: false,
        corruptDownloadIds: new Set(),
        deniedItemIds: new Set(),
        failedDownloadIds: new Set(),
        interruptedDownloadIds: new Set(),
        isAdmin: true,
        library: createLibrary(songCount),
        musicFolders: [
            {
                id: 'music-folder-1',
                name: "Katie O'Brien's Music",
            },
        ],
        requests: [],
        resourceLibrary: null,
        unexpectedRequests: [],
        unsupportedDownloadIds: new Set(),
        username: 'Admin',
    };
    state.playlistSongIds = state.library.songs.map((song) => song.Id);
    const audioFixtures = [
        makeWave(12, 1_000, 220),
        makeWave(12, 20_000, 250),
        makeWave(12, 4_000, 280),
    ];
    const audioBySongId = new Map(
        state.library.songs.map((song, index) => [song.Id, audioFixtures[Math.min(index, 2)]]),
    );
    const audioContentTypeBySongId = new Map(
        state.library.songs.map((song) => [song.Id, 'audio/wav']),
    );

    const server = http.createServer(async (request, response) => {
        const url = new URL(request.url || '/', 'http://127.0.0.1');
        const pathname = url.pathname
            .toLowerCase()
            .replace('/users/' + (state.fadeUserId || 'test-user'), '/users/test-user');
        state.requests.push({
            method: request.method,
            pathname: url.pathname,
            query: Object.fromEntries(url.searchParams),
        });

        if (request.method === 'OPTIONS') {
            response.writeHead(204, {
                'Access-Control-Allow-Headers': '*',
                'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
                'Access-Control-Allow-Origin': '*',
            });
            response.end();
            return;
        }

        if (!state.available) {
            sendJson(response, 503, { error: 'Mock server unavailable' });
            return;
        }

        if (request.method === 'GET' && pathname === '/katiesamp/smartfades') {
            state.fadeHeaders = {
                authenticated: request.headers.authorization?.includes('automation-access-token'),
                etag: request.headers['if-none-match'],
            };
            if (state.fadeUnavailable) return sendJson(response, 503, {});
            if (!state.fadeResponse) return sendJson(response, 404, {});
            return sendJson(response, 200, state.fadeResponse);
        }
        if (request.method === 'POST' && pathname === '/users/authenticatebyname') {
            const body = await readJson(request);
            if (body.Username !== state.username || body.Pw !== 'password') {
                sendJson(response, 401, { error: 'Invalid username or password' });
                return;
            }

            sendJson(response, 200, {
                AccessToken: 'automation-access-token',
                ServerId: 'mock-server',
                SessionInfo: { Id: 'mock-session' },
                User: {
                    Id: state.fadeUserId || 'test-user',
                    Name: state.username,
                    Policy: { IsAdministrator: state.isAdmin },
                },
            });
            return;
        }

        if (request.method === 'GET' && pathname === '/system/info/public') {
            sendJson(response, 200, {
                Id: 'mock-server',
                OperatingSystem: 'Automation',
                ProductName: 'Jellyfin Server',
                ServerName: 'KATIESMEDIASERVER',
                StartupWizardCompleted: true,
                Version: '10.10.7',
            });
            return;
        }

        if (request.method === 'GET' && pathname === '/system/info') {
            sendJson(response, 200, {
                Id: 'mock-server',
                ServerName: 'KATIESMEDIASERVER',
                Version: '10.10.7',
            });
            return;
        }

        if (request.method === 'GET' && pathname === '/users/test-user') {
            sendJson(response, 200, {
                Id: state.fadeUserId || 'test-user',
                Name: state.username,
                Policy: { IsAdministrator: state.isAdmin },
            });
            return;
        }

        if (request.method === 'GET' && pathname === '/users/test-user/items') {
            const artistIds = getQuery(url, 'ArtistIds')?.split(',');
            const itemTypes = getQuery(url, 'IncludeItemTypes');
            const searchTerm = getQuery(url, 'SearchTerm')?.toLowerCase();
            let items;

            if (itemTypes === 'Book') {
                const resourceLibrary = state.resourceLibrary;
                items =
                    resourceLibrary && resourceLibrary.id === getQuery(url, 'ParentId')
                        ? resourceLibrary.documents
                              .filter((item) => !state.deniedItemIds.has(item.Id))
                              .map(({ Id, Name, Path }) => ({ Id, Name, Path }))
                        : [];
            } else if (itemTypes?.includes('MusicAlbum')) items = [state.library.album];
            else if (itemTypes?.includes('Audio')) items = state.library.songs;
            else if (itemTypes?.includes('Playlist')) items = [state.library.playlist];
            else {
                items = state.musicFolders.map((folder) => ({
                    CollectionType: 'music',
                    Id: folder.id,
                    IsFolder: true,
                    Name: folder.name,
                    Type: 'CollectionFolder',
                }));
                if (state.resourceLibrary) {
                    items.push({
                        CollectionType: 'books',
                        Id: state.resourceLibrary.id,
                        IsFolder: true,
                        Name: state.resourceLibrary.name,
                        Type: 'CollectionFolder',
                    });
                }
            }

            if (searchTerm) {
                items = items.filter((item) => {
                    const searchableText = [
                        item.Name,
                        item.Album,
                        item.AlbumArtist,
                        ...(item.ArtistItems || []).map((artist) => artist.Name),
                    ]
                        .filter(Boolean)
                        .join(' ')
                        .toLowerCase();

                    return searchableText.includes(searchTerm);
                });
            }
            if (artistIds?.length) {
                items = items.filter((item) =>
                    item.ArtistItems?.some((artist) => artistIds.includes(artist.Id)),
                );
            }

            sendJson(response, 200, {
                Items: items,
                StartIndex: 0,
                TotalRecordCount: items.length,
            });
            return;
        }

        if (request.method === 'GET' && pathname.startsWith('/users/test-user/items/')) {
            const id = url.pathname.split('/').at(-1);
            if (state.deniedItemIds.has(id)) {
                sendJson(response, 401, { error: 'Item is no longer accessible' });
                return;
            }
            const item =
                state.library.songs.find((song) => song.Id === id) ||
                (state.library.album.Id === id ? state.library.album : undefined) ||
                (state.library.artist.Id === id ? state.library.artist : undefined) ||
                (state.library.playlist.Id === id ? state.library.playlist : undefined);
            sendJson(response, item ? 200 : 404, item || { error: 'Item not found' });
            return;
        }

        if (request.method === 'GET' && pathname === '/playlists/playlist-1/items') {
            const songs = state.library.songs.filter((song) =>
                state.playlistSongIds.includes(song.Id),
            );
            sendJson(response, 200, {
                Items: songs,
                StartIndex: 0,
                TotalRecordCount: songs.length,
            });
            return;
        }

        if (
            request.method === 'GET' &&
            (pathname === '/artists/albumartists' || pathname === '/artists')
        ) {
            const searchTerm = getQuery(url, 'SearchTerm')?.toLowerCase();
            let artists = [state.library.artist];
            if (searchTerm) {
                artists = artists.filter((artist) =>
                    artist.Name.toLowerCase().includes(searchTerm),
                );
            }
            sendJson(response, 200, {
                Items: artists,
                StartIndex: 0,
                TotalRecordCount: artists.length,
            });
            return;
        }

        if (request.method === 'GET' && pathname === '/musicgenres') {
            const genres = [{ Id: 'genre-1', Name: 'Test Music' }];
            sendJson(response, 200, {
                Items: genres,
                StartIndex: 0,
                TotalRecordCount: genres.length,
            });
            return;
        }

        if (request.method === 'GET' && pathname === '/items/filters') {
            sendJson(response, 200, {
                Genres: ['Test Music'],
                OfficialRatings: [],
                Tags: [],
                Years: [2026],
            });
            return;
        }

        if (request.method === 'GET' && pathname === '/studios') {
            sendJson(response, 200, { Items: [], StartIndex: 0, TotalRecordCount: 0 });
            return;
        }

        if (request.method === 'GET' && pathname.includes('/images/')) {
            response.writeHead(200, {
                'Access-Control-Allow-Origin': '*',
                'Content-Length': ONE_PIXEL_PNG.length,
                'Content-Type': 'image/png',
            });
            response.end(ONE_PIXEL_PNG);
            return;
        }

        if (
            request.method === 'GET' &&
            pathname.startsWith('/audio/') &&
            pathname.endsWith('/lyrics')
        ) {
            sendJson(response, 200, { Lyrics: [] });
            return;
        }

        const resourceDownload =
            request.method === 'GET' && pathname.match(/^\/items\/([^/]+)\/download$/);
        const resourceItem =
            resourceDownload &&
            state.resourceLibrary?.documents.find((item) => item.Id === resourceDownload[1]);
        if (resourceItem?.bytes) {
            if (
                !request.headers.authorization?.includes('Token="automation-access-token"') ||
                state.deniedItemIds.has(resourceItem.Id)
            ) {
                sendJson(response, 403, { error: 'Resource download not permitted' });
                return;
            }
            response.writeHead(200, {
                'Access-Control-Allow-Origin': '*',
                'Content-Length': resourceItem.bytes.length,
                'Content-Type': 'application/pdf',
            });
            response.end(resourceItem.bytes);
            return;
        }

        if (
            request.method === 'GET' &&
            (pathname.includes('/audio/') || pathname.includes('/items/')) &&
            (pathname.includes('/stream') ||
                pathname.includes('/universal') ||
                pathname.endsWith('/download'))
        ) {
            const songId = [...audioBySongId.keys()].find((id) =>
                pathname.includes(id.toLowerCase()),
            );
            const songAvailable = state.library.songs.some((song) => song.Id === songId);
            if (!songId || !songAvailable) {
                sendJson(response, 404, { error: 'Audio item not found' });
                return;
            }
            if (songId && state.failedDownloadIds.has(songId)) {
                sendJson(response, 503, { error: `Forced download failure for ${songId}` });
                return;
            }
            const audio = audioBySongId.get(songId) || audioBySongId.values().next().value;
            const contentType = audioContentTypeBySongId.get(songId) || 'audio/wav';
            if (pathname.endsWith('/download') && state.interruptedDownloadIds.has(songId)) {
                state.interruptedDownloadIds.delete(songId);
                interruptAudioResponse(response, audio, contentType);
                return;
            }
            let responseAudio = audio;
            if (pathname.endsWith('/download') && state.corruptDownloadIds.has(songId)) {
                responseAudio = Buffer.alloc(audio.length, 0xa5);
            } else if (pathname.endsWith('/download') && state.unsupportedDownloadIds.has(songId)) {
                responseAudio = Buffer.alloc(audio.length);
                Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0, 0, 0]).copy(responseAudio);
            }
            if (state.cacheDownloads && pathname.endsWith('/download')) {
                response.setHeader('Cache-Control', 'private, max-age=86400');
            }
            await sendAudio(request, response, responseAudio, state.audioDelayMs, contentType);
            return;
        }

        if (request.method === 'POST' && pathname.startsWith('/sessions/playing')) {
            sendJson(response, 204, {});
            return;
        }

        if (request.method === 'GET' && pathname === '/scheduledtasks') {
            sendJson(response, 200, []);
            return;
        }

        if (request.method === 'POST' && pathname.startsWith('/scheduledtasks/running/')) {
            sendJson(response, 204, {});
            return;
        }

        const unexpectedRequest = {
            method: request.method,
            pathname: url.pathname,
            search: url.search,
        };
        state.unexpectedRequests.push(unexpectedRequest);
        sendJson(response, 501, {
            error: `Unexpected mock Jellyfin request: ${request.method} ${url.pathname}${url.search}`,
        });
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });

    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Mock Jellyfin did not bind');

    return {
        close: () =>
            new Promise((resolve, reject) =>
                server.close((error) => (error ? reject(error) : resolve())),
            ),
        removeSong: (id) => {
            const index = state.library.songs.findIndex((song) => song.Id === id);
            if (index === -1) throw new Error(`Unknown mock song ${id}`);
            state.library.songs.splice(index, 1);
            state.playlistSongIds = state.playlistSongIds.filter((songId) => songId !== id);
            state.library.album.ChildCount = state.library.songs.length;
            state.library.album.RunTimeTicks = state.library.songs.length * 12 * TICKS_PER_SECOND;
            state.library.playlist.ChildCount = state.playlistSongIds.length;
            state.library.playlist.RunTimeTicks =
                state.playlistSongIds.length * 12 * TICKS_PER_SECOND;
        },
        setAudioDelay: (delayMs) => {
            state.audioDelayMs = delayMs;
        },
        setAvailable: (available) => {
            state.available = available;
        },
        setCorruptDownloadIds: (ids) => {
            state.corruptDownloadIds = new Set(ids);
        },
        setDeniedItemIds: (ids) => {
            state.deniedItemIds = new Set(ids);
        },
        setFailedDownloadIds: (ids) => {
            state.failedDownloadIds = new Set(ids);
        },
        setInterruptedDownloadIds: (ids) => {
            state.interruptedDownloadIds = new Set(ids);
        },
        setMp3AudioIds: (ids, trackGain) => {
            for (const id of ids) {
                const song = state.library.songs.find((item) => item.Id === id);
                if (!song) throw new Error(`Unknown mock song ${id}`);

                let audio = makeMp3(12);
                if (trackGain !== undefined) {
                    const text = Buffer.from(`\0REPLAYGAIN_TRACK_GAIN\0${trackGain} dB`);
                    const header = Buffer.from('ID3\x03\0\0\0\0\0\0TXXX\0\0\0\0\0\0', 'latin1');
                    header[9] = text.length + 10; // Short ID3v2.3 tag (single syncsafe byte).
                    header.writeUInt32BE(text.length, 14);
                    audio = Buffer.concat([header, text, audio]);
                }
                audioBySongId.set(id, audio);
                audioContentTypeBySongId.set(id, 'audio/mpeg');
                song.Container = 'mp3';
                song.MediaSources[0].Bitrate = 128_000;
                song.MediaSources[0].Container = 'mp3';
                song.MediaSources[0].MediaStreams[0].BitRate = 128_000;
                song.MediaSources[0].MediaStreams[0].Channels = 2;
                song.MediaSources[0].MediaStreams[0].Codec = 'mp3';
                song.MediaSources[0].MediaStreams[0].SampleRate = 44_100;
                song.MediaSources[0].Path = `C:\\MockMusic\\${song.Name}.mp3`;
                song.MediaSources[0].Size = audio.length;
            }
        },
        setMusicFolders: (folders) => {
            state.musicFolders = folders;
        },
        setPlaylistSongIds: (ids) => {
            state.playlistSongIds = [...ids];
            state.library.playlist.ChildCount = ids.length;
        },
        setSongDuration: (id, durationSeconds, frequency) => {
            const song = state.library.songs.find((item) => item.Id === id);
            if (!song) throw new Error(`Unknown mock song ${id}`);

            const audio = makeWave(durationSeconds, 4000, frequency);
            audioBySongId.set(id, audio);
            song.RunTimeTicks = durationSeconds * TICKS_PER_SECOND;
            song.MediaSources[0].Size = audio.length;
        },
        setUnsupportedDownloadIds: (ids) => {
            state.unsupportedDownloadIds = new Set(ids);
        },
        state,
        updateSong: (id, changes) => {
            const song = state.library.songs.find((item) => item.Id === id);
            if (!song) throw new Error(`Unknown mock song ${id}`);
            Object.assign(song, changes);
        },
        url: `http://127.0.0.1:${address.port}`,
    };
};
