import { ipcRenderer } from 'electron';

const exit = () => {
    ipcRenderer.send('window-close');
};

const maximize = () => {
    ipcRenderer.send('window-maximize');
};

const minimize = () => {
    ipcRenderer.send('window-minimize');
};

const unmaximize = () => {
    ipcRenderer.send('window-unmaximize');
};

const quit = () => {
    ipcRenderer.send('window-quit');
};

const confirmQuit = (password: string): Promise<boolean> =>
    ipcRenderer.invoke('window-confirm-quit', password);

const onQuitRequest = (callback: (open: boolean) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, open: boolean) => callback(open);
    ipcRenderer.on('renderer-quit-request', listener);
    return () => {
        ipcRenderer.removeListener('renderer-quit-request', listener);
    };
};

const devtools = () => {
    ipcRenderer.send('window-dev-tools');
};

const clearCache = (): Promise<void> => {
    return ipcRenderer.invoke('window-clear-cache');
};

export const browser = {
    clearCache,
    confirmQuit,
    devtools,
    exit,
    maximize,
    minimize,
    onQuitRequest,
    quit,
    unmaximize,
};

export type Browser = typeof browser;
