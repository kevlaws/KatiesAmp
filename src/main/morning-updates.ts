import { createHash } from 'node:crypto';

export type SoftwareReport = {
    id?: string;
    reason?: string;
    status: Phase;
    timing: 2;
    version: string;
};
type Block = 'channel' | 'disabled' | 'permissions';
type Busy = 'downloads' | 'playback';
type Environment = {
    attempted: (id: string) => boolean;
    block: () => Block | undefined;
    busy: () => Busy | undefined;
    markAttempt: (id: string) => void;
    now: () => Date;
    prepare: (plan: Plan, signal: AbortSignal) => Promise<Install>;
    version: string;
};
type Install = () => Promise<void> | void;
type Phase =
    | 'busy'
    | 'disabled'
    | 'downloading'
    | 'failed'
    | 'idle'
    | 'installing'
    | 'ready'
    | 'scheduled'
    | 'unsupported';
type Plan = {
    at?: number;
    date: string;
    expiresAt?: number;
    id: string;
    mode?: 'now' | 'scheduled';
    sha256: string;
    version: string;
};

const stable = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
export type MorningUpdates = ReturnType<typeof createMorningUpdates>;

// No timers can initiate an installation. The matching server approval must come
// back on a fresh heartbeat, after the PC has announced its imminent restart.
export function createMorningUpdates(env: Environment) {
    let current:
        | undefined
        | { cancel: AbortController; install?: Install; key: string; plan: Plan };
    let phase: Phase = 'idle';
    let reason: string | undefined;
    let attempted = false;
    const set = (status: Phase, why?: string) => {
        phase = status;
        reason = why;
    };
    const clear = () => {
        current?.cancel.abort();
        current = undefined;
        set('idle');
    };
    const report = (): SoftwareReport => {
        const blocked = env.block();
        const status = blocked ? (blocked === 'disabled' ? 'disabled' : 'unsupported') : phase;
        return {
            id: current?.plan.id,
            reason: blocked ?? reason,
            status,
            timing: 2,
            version: env.version,
        };
    };
    function receive(
        device: string,
        raw: unknown,
        sent: SoftwareReport,
        playbackBusy: boolean,
        commandBusy = false,
    ) {
        if (attempted) return;
        if (!valid(raw, env.version) || env.block()) {
            clear();
            return;
        }
        const key = JSON.stringify([
            device,
            raw.id,
            raw.version,
            raw.date,
            raw.sha256,
            raw.mode,
            raw.at,
            raw.expiresAt,
        ]);
        if (current?.key !== key) {
            clear();
            current = { cancel: new AbortController(), key, plan: raw };
            set('scheduled');
        }
        const task = current;
        if (phase === 'failed') return;
        if (env.attempted(raw.id)) {
            set('failed', 'unconfirmed');
            return;
        }
        const timestamp = env.now().getTime();
        if (raw.mode && timestamp >= raw.expiresAt!) {
            task.cancel.abort();
            set('failed', 'window');
            return;
        }
        const window = raw.mode
            ? timestamp < raw.at! - 1800000
                ? 'closed'
                : timestamp < raw.at!
                  ? 'prepare'
                  : 'install'
            : updateWindow(env.now(), device, raw.date);
        if (window === 'closed') {
            if (phase === 'downloading') clear();
            else set('scheduled');
            return;
        }
        if (phase === 'downloading') return;
        if (!task.install) {
            set('downloading');
            void env
                .prepare(raw, task.cancel.signal)
                .then((install) => {
                    if (current !== task) return;
                    task.install = install;
                    set('ready');
                })
                .catch((e: unknown) => {
                    if (current === task)
                        set(
                            'failed',
                            e instanceof Error &&
                                ['connection', 'permissions', 'superseded', 'timeout'].includes(
                                    e.message,
                                )
                                ? e.message
                                : 'verification',
                        );
                });
            return;
        }
        if (window === 'prepare') {
            set('ready');
            return;
        }
        const busy = env.busy();
        const blocked =
            commandBusy || busy === 'downloads'
                ? 'downloads'
                : raw.mode !== 'now' && (playbackBusy || busy === 'playback')
                  ? 'playback'
                  : undefined;
        if (blocked) {
            set('busy', blocked);
            return;
        }
        if (phase !== 'installing' || sent.status !== 'installing' || sent.id !== raw.id) {
            set('installing');
            return;
        }
        const failed = () => {
            attempted = false;
            if (current === task) set('failed', 'install');
        };
        try {
            env.markAttempt(raw.id);
            attempted = true;
            void Promise.resolve(task.install()).catch(failed);
        } catch {
            failed();
        }
    }
    return { clear, receive, report };
}

export function updateWindow(now: Date, device: string, date: string) {
    const minute = now.getHours() * 60 + now.getMinutes();
    const today = [
        now.getFullYear(),
        String(now.getMonth() + 1).padStart(2, '0'),
        String(now.getDate()).padStart(2, '0'),
    ].join('-');
    const offset = createHash('sha256').update(device).digest().readUInt16BE() % 15;
    if (today < date || minute < 450 || minute >= 495) return 'closed';
    if (minute < 480 + offset) return 'prepare';
    return 'install';
}
function valid(raw: unknown, installed: string): raw is Plan {
    const p = raw as Plan;
    return (
        !!p &&
        typeof p.id === 'string' &&
        /^[a-f0-9-]{36}$/.test(p.id) &&
        typeof p.sha256 === 'string' &&
        /^[a-f0-9]{64}$/.test(p.sha256) &&
        typeof p.version === 'string' &&
        stable.test(p.version) &&
        stable.test(installed) &&
        p.version.localeCompare(installed, 'en', { numeric: true }) > 0 &&
        typeof p.date === 'string' &&
        (p.mode === undefined
            ? p.at === undefined && p.expiresAt === undefined
            : ['now', 'scheduled'].includes(p.mode) &&
              Number.isSafeInteger(p.at) &&
              Number.isSafeInteger(p.expiresAt) &&
              p.expiresAt! - p.at! === 900000) &&
        /^\d{4}-\d{2}-\d{2}$/.test(p.date) &&
        Number.isFinite(Date.parse(p.date)) &&
        new Date(p.date).toISOString().startsWith(p.date)
    );
}
