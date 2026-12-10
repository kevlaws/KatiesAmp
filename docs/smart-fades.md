# Smart Fades

Smart Fades uses the measured ending and opening of each pair of tracks, including shuffled queues. The Web player keeps the selected crossfade duration as the maximum overlap.

## Set up Companion

1. In Companion on the Jellyfin server, open **Settings → Automatic scans and matching**, enable **Analyse Smart Fades** and select **Save and restart service**.
2. Run an incremental scan. Under **Settings**, choose **Sync Jellyfin tracks**. Automatic scans and matching can keep new and replaced files up to date.
3. In **Settings → Connect other PCs**, select the private server address and choose **Enable / check setup**. Name the player and create a pairing code. Each code works once within ten minutes.
4. In KatiesAmp, open **Settings → Playback → Companion**. Paste the code, select **Review code**, compare the SHA-256 identity with Companion and choose **Pair and sync**. Allow the initial sync to finish while connected. An existing paired player can continue using its saved connection.
5. With playback paused, choose **Web → Crossfade → Smart Fades** in the player controls. Check **Signal Path** to confirm the selected mode.

## Protect an opening

In Companion's **Music** tab, select the recording and choose **Protect Intro**. The player keeps the outgoing track at its natural level through any silent lead-in before making room for the first note. Choose **Use automatic intro** to clear the override.

The player caches analysis for offline restarts and matches downloads by file hash. If the incoming analysis is missing, the player uses only a measured quiet ending. Without a usable ending it plays through to the end of the track.
