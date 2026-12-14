# Smart Fades

Smart Fades uses the measured ending and opening of each pair of tracks, including shuffled queues. The Web player keeps the selected crossfade duration as the maximum overlap.

## Use the Jellyfin connection

From KatiesAmp v1.21.0, the KatiesAmp Smart Fades plugin lets each player sync timings and Protect Intro settings through its existing Jellyfin login. The administrator connects the plugin to Companion once on the server. Each venue receives data for the tracks its account can access.

1. Sign in and open **Settings → Playback → Companion**. **Smart Fades via Jellyfin** shows the number of analysed recordings and the last successful sync. **Sync now** checks again.
2. Smart Fades is opt-in. When the venue is quiet and playback is paused, open the settings on the play bar. Set **Audio player** to **Web**, **Playback style** to **Crossfade** and **Crossfade style** to **Smart Fades**. The duration sets the maximum overlap.
3. Check **Signal Path** for the audio source and the mixer’s fade data source. The analysis count covers the account’s library. KatiesAmp checks each downloaded file against its own analysis before using the timings.

The player checks on sign-in, every 15 minutes while connected, when connectivity returns and five seconds after the last completed download. Unchanged libraries return no data. An update sends the current list of permitted tracks and measurements for new or changed recordings. A server restart may require a full sync.

**Using cached data** means the last verified timings are still available for this account, including after a restart. A changed download must match the new file fingerprint before its timings can be used. Permission changes are applied on a successful refresh. If Jellyfin rejects the login, check the account before syncing again. The sync never edits or downloads audio.

## Direct pairing for servers without the plugin

1. In Companion on the Jellyfin server, open **Settings → Automatic scans and matching**, enable **Analyse Smart Fades** and select **Save and restart service**.
2. Run an incremental scan. Under **Settings**, choose **Sync Jellyfin tracks**. Automatic scans and matching can keep new and replaced files up to date.
3. In **Settings → Connect other PCs**, select the private server address and choose **Enable / check setup**. Name the player and create a pairing code. Each code works once within ten minutes.
4. In KatiesAmp, open **Settings → Playback → Companion**. Paste the code, select **Review code**, compare the SHA-256 identity with Companion and choose **Pair and sync**. Allow the initial sync to finish while connected. An existing paired player can continue using its saved connection.
5. With playback paused, choose **Web → Crossfade → Smart Fades** in the player controls. Check **Signal Path** to confirm the selected mode.

## Protect an opening

In Companion's **Music** tab, select the recording and choose **Protect Intro**. The player keeps the outgoing track at its natural level through any silent lead-in before making room for the first note. Choose **Use automatic intro** to clear the override.

The player caches analysis for offline restarts and matches downloads by file hash. If the incoming analysis is missing, the player uses only a measured quiet ending. Without a usable ending it plays through to the end of the track.
