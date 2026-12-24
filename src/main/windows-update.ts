import { app } from 'electron';
import { NsisUpdater } from 'electron-updater';
import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';

type Release = { sha256: string; version: string };

// The standard interactive installer retries access errors with elevation and
// quits even if Windows refused to start it. Scheduled updates must do neither.
class PerUserUpdater extends NsisUpdater {
    async startVerifiedInstaller(verified: string) {
        if (this.installerPath !== verified) throw new Error('install');
        const started = await this.spawnLog(verified, ['--updated', '/S', '--force-run']);
        if (!started) throw new Error('install');
        app.quit();
    }
}

// Restricted to the per-user installation directory. Never request elevation
// on a schedule, even when the user has local administrator rights.
export function perUserInstall(executable: string, local: string | undefined) {
    if (!local) return false;
    const relative = path.relative(path.resolve(local, 'Programs'), executable);
    return (
        !path.isAbsolute(relative) &&
        !relative.startsWith('..') &&
        relative.split(path.sep).length === 2
    );
}

export async function prepareWindowsUpdate(plan: Release, signal: AbortSignal) {
    const updater = new PerUserUpdater();
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.autoRunAppAfterInstall = false;
    updater.channel = 'latest';
    updater.allowPrerelease = false;
    updater.allowDowngrade = false;
    updater.disableWebInstaller = true;
    let error = false;
    updater.on('error', () => {
        error = true;
    });
    // The installed app owns the feed. The server cannot supply a URL or arguments.
    const found = await updater.checkForUpdates().catch(() => {
        throw new Error('connection');
    });
    if (!found?.isUpdateAvailable || found.updateInfo.version !== plan.version)
        throw new Error('superseded');
    const files = found.updateInfo.files;
    if (files.length !== 1 || files[0].isAdminRightsRequired) throw new Error('permissions');
    if (files[0].url !== 'KatiesAmp-' + plan.version + '-win-x64.exe')
        throw new Error('verification');
    const token = found.cancellationToken;
    const cancel = () => token?.cancel();
    signal.throwIfAborted();
    signal.addEventListener('abort', cancel, { once: true });
    let installer: string;
    try {
        const paths = await updater.downloadUpdate(token);
        if (paths.length !== 1) throw new Error('verification');
        installer = paths[0];
    } finally {
        signal.removeEventListener('abort', cancel);
    }
    const stamp = await stat(installer);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(installer, { signal })) hash.update(chunk);
    if (hash.digest('hex') !== plan.sha256) throw new Error('verification');
    return () => {
        signal.throwIfAborted();
        const file = statSync(installer);
        if (
            error ||
            file.size !== stamp.size ||
            file.ctimeMs !== stamp.ctimeMs ||
            file.ino !== stamp.ino
        )
            throw new Error('install');
        return updater.startVerifiedInstaller(installer);
    };
}
