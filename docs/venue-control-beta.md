# Venue Control beta

Venue Monitor 0.9.0 adds a Control tab for paired KatiesAmp beta players. This feature is being tested on the beta channel only.

Use the existing `venue-monitor.json` pairing file in the player's application data directory. A previous playlist-control pairing remains valid. Pairing is bound to the KatiesAmp device and media-server account. Keep the file private. No additional incoming port is required on a venue PC.

In Venue Monitor, an administrator selects one venue and its player. The Control tab and its APIs are administrator-only for this release. Other staff do not see the feature. Playlist switching keeps its existing permission.

- Search song titles and apply up to five temporary requests. The current track finishes, requests play in the chosen order, and the normal programme resumes. Reordering and removal require applying the edited queue.
- Play and pause through the existing player controls. Skip fades to the next track using the player's configured fade duration and curve, including when normal playback is selected. Skip requires active playback and a next track. The player advertises fading Skip support so older beta players cannot receive an abrupt Skip from the updated Monitor page. Pause cancels a fade; other remote commands wait for it to finish.
- Fade out and pause, or fade back in, over three seconds while retaining the chosen player volume.
- Set player volume from 0 to 100.

The Web and MPV engines advertise control support. Other engine types do not. Repeat one and Pause at track end must be disabled to add requests. Queue changes during a fade-to-next operation are rejected. Changed tracks, stale queue edits, expired commands and revoked access cannot silently apply later.

The player confirms each command to Monitor. A disconnected or incompatible player stays unavailable for these controls. Existing playlist switching remains compatible with Monitor 0.8.0.

Regression coverage lives in `tests/electron/playback/venue-control.spec.mjs`. It uses an isolated profile and mock servers, exercises normal playback and crossfade, and verifies request order, reordering/removal, return to the programme, pause/play/skip, fades and volume. It does not connect to a real venue.
