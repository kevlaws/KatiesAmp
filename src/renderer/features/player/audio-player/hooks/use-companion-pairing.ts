import { useSyncExternalStore } from 'react';

const pairingChanged = 'companion-pairing-changed';
let paired = Boolean(window.api?.offline?.companionFades);
export function announceCompanionPairing() {
    paired = Boolean(window.api?.offline?.pairingStatus().paired);
    window.dispatchEvent(new Event(pairingChanged));
}
function subscribe(notify: () => void) {
    window.addEventListener(pairingChanged, notify);
    return () => window.removeEventListener(pairingChanged, notify);
}
export const useCompanionPairing = () => useSyncExternalStore(subscribe, () => paired);
