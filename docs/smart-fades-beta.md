# Smart Fades beta

Pair the beta Electron player with a Companion running on the test PC. In Companion, enable Smart Fades, scan the test library and match it to Jellyfin. Set these environment variables in the process that launches the player.

| Variable | Value |
| --- | --- |
| `KATIESAMP_FADE_COMPANION` | Companion's loopback endpoint, for example `http://127.0.0.1:47831` |
| `KATIESAMP_FADE_SERVER_UUID` | The Jellyfin server ID used by Companion's item references |
| `KATIESAMP_FADE_MEDIA_URL` | The Jellyfin URL configured in the player |
| `KATIESAMP_FADE_READER` | A Companion reader token |

With playback paused, choose **Web → Crossfade → Smart Fades** in the player controls. The duration slider caps the overlap. The player follows the measured ending and opening of the two tracks in queue order, including shuffle. Companion's **Protect Intro** gives the incoming opening priority. Select **Use automatic intro** in Companion to clear it.

Keep the paired player online initially to cache the analysis. On a later offline restart, the player identifies an existing download by its file hash. A new or replaced file can use its analysis once Companion has scanned and matched it and the player has synced. An unknown incoming track uses only a measured quiet ending. With no usable ending the player plays through to the end of the track.
