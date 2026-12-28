import { useSyncExternalStore } from 'react';

import { useJellyfinFades } from './use-jellyfin-fades';

const pairingChanged = 'companion-pairing-changed';
let paired = Boolean(window.api?.offline?.companionFades);
export function announceCompanionPairing() {
    paired = Boolean(window.api?.offline?.pairingStatus().paired);
    window.dispatchEvent(new Event(pairingChanged));
}
export function useCompanionPairing() {
    const direct = useSyncExternalStore(subscribe, () => paired);
    const library = useJellyfinFades();
    return library ? library.count > 0 : direct;
}
function subscribe(notify: () => void) {
    window.addEventListener(pairingChanged, notify);
    return () => window.removeEventListener(pairingChanged, notify);
}
