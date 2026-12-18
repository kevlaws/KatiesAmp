import { BrowserWindow, ipcMain, Rectangle, screen, session } from 'electron';
import { randomUUID } from 'node:crypto';

import { getMainWindow } from '/@/main/index';
import { MAX_RESOURCE_PDF_BYTES } from '/@/shared/types/resource-document';

const PDF_HEADER = Buffer.from('%PDF-');
const documents = new Map<string, Uint8Array>();

// A memory-only session without the player's preload, credentials or an external PDF reader.
function resourceSession() {
    const isolated = session.fromPartition('resource-pdfs');
    if (!isolated.protocol.isProtocolHandled('https')) {
        isolated.protocol.handle('https', ({ url }) => {
            // Viewer options in the URL fragment aren't part of the document key.
            const pdf = documents.get(url.split('#', 1)[0]);
            if (!pdf) return new Response(null, { status: 404 });
            return new Response(new Uint8Array(pdf), {
                headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/pdf' },
            });
        });
        isolated.on('will-download', (event) => event.preventDefault());
        isolated.setPermissionRequestHandler((_, __, callback) => callback(false));
    }
    return isolated;
}

const contains = (outer: Rectangle, inner: Rectangle) =>
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height;

function playerDisplay(player: BrowserWindow) {
    if (player.isDestroyed() || player.isMinimized() || !player.isVisible()) return;
    // Ignore edges outside the desktop on small screens. Never guess between two displays.
    const content = player.getContentBounds();
    const matches = screen
        .getAllDisplays()
        .filter(
            ({ bounds }) =>
                content.x < bounds.x + bounds.width &&
                content.y < bounds.y + bounds.height &&
                content.x + content.width > bounds.x &&
                content.y + content.height > bounds.y,
        );
    return matches.length === 1 ? matches[0] : undefined;
}

ipcMain.handle('open-resource-pdf', async (event, bytes: unknown, name: unknown) => {
    const player = getMainWindow();
    if (
        !player ||
        event.sender !== player.webContents ||
        event.senderFrame !== event.sender.mainFrame
    ) {
        throw new Error('Unexpected document sender');
    }
    if (
        !(bytes instanceof Uint8Array) ||
        bytes.byteLength > MAX_RESOURCE_PDF_BYTES ||
        !Buffer.from(bytes.subarray(0, PDF_HEADER.length)).equals(PDF_HEADER)
    ) {
        throw new Error('Invalid resource PDF data');
    }

    const display = playerDisplay(player);
    if (!display) return false;
    const area = display.workArea;
    const width = Math.min(960, Math.round(area.width * 0.6));
    const height = Math.round(area.height * 0.82);
    const title =
        (typeof name === 'string' &&
            name
                .slice(0, 100)
                .replace(/[^\p{L}\p{N} _.-]/gu, '')
                .trim()) ||
        'Resource';
    const url = `https://resource.invalid/${randomUUID()}/${encodeURIComponent(title)}.pdf`;

    // No parent or always-on-top flag. Staff can bring the player forward while reading.
    const guide = new BrowserWindow({
        fullscreenable: false,
        height,
        maximizable: false,
        show: false,
        title,
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            plugins: true,
            sandbox: true,
            session: resourceSession(),
        },
        width,
        x: area.x + area.width - width - 16,
        y: area.y + 16,
    });
    guide.setMenu(null);
    guide.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    guide.webContents.on('will-navigate', (e) => e.preventDefault());
    guide.webContents.on('before-input-event', (_, input) => {
        if (input.type === 'keyDown' && input.key === 'Escape') guide.close();
    });

    const close = () => {
        if (!guide.isDestroyed()) guide.destroy();
    };
    const safe = () =>
        !guide.isDestroyed() &&
        playerDisplay(player)?.id === display.id &&
        contains(display.bounds, guide.getBounds());
    const checkPosition = () => {
        if (!guide.isDestroyed() && !guide.isMinimized() && !safe()) close();
    };
    const keepOnScreen = (e: Electron.Event, proposed: Rectangle) => {
        if (!contains(display.bounds, proposed)) e.preventDefault();
    };
    guide.on('will-move', keepOnScreen);
    guide.on('will-resize', keepOnScreen);
    guide.on('move', checkPosition);
    guide.on('resize', checkPosition);
    guide.on('restore', checkPosition);
    player.on('move', checkPosition);
    player.on('resize', checkPosition);
    player.on('closed', close);
    screen.on('display-added', close);
    screen.on('display-removed', close);
    screen.on('display-metrics-changed', close);
    guide.once('closed', () => {
        documents.delete(url);
        player.removeListener('move', checkPosition);
        player.removeListener('resize', checkPosition);
        player.removeListener('closed', close);
        screen.removeListener('display-added', close);
        screen.removeListener('display-removed', close);
        screen.removeListener('display-metrics-changed', close);
    });

    try {
        documents.set(url, bytes);
        await guide.loadURL(`${url}#navpanes=0`);
        // Windows can adjust requested bounds, and the player can move while the PDF loads.
        if (!safe()) {
            close();
            return false;
        }
        guide.show();
        return true;
    } catch (error) {
        if (guide.isDestroyed()) return false;
        close();
        throw error;
    }
});
