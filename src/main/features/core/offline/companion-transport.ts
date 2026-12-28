import { X509Certificate } from 'node:crypto';
import https from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import { z } from 'zod';

const pairingSchema = z.object({
    certificate: z.string().max(16000),
    ticket: z.string().regex(/^[a-f0-9]{64}$/),
    type: z.literal('katiesamp-companion'),
    url: z.string().max(2048),
    version: z.literal(2),
});
// Trust only this connection's paired certificate. Native TLS still checks its hostname and expiry.
export async function companionRequest(
    url: string,
    token: string,
    certificate: string,
    method: 'GET' | 'POST' = 'GET',
): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const request = https.request(
            url,
            {
                agent: false,
                ca: certificate,
                checkServerIdentity: (host, peer) =>
                    checkServerIdentity(host, peer) ??
                    (peer.fingerprint256 === new X509Certificate(certificate).fingerprint256
                        ? undefined
                        : new Error('Companion identity changed.')),
                headers: { Authorization: 'Bearer ' + token },
                method,
                minVersion: 'TLSv1.2',
                signal: AbortSignal.timeout(30000),
            },
            (response) => {
                const status = response.statusCode || 0;
                if (status !== 200) {
                    response.resume();
                    reject(httpError(status));
                    return;
                }
                let size = 0;
                const chunks: Buffer[] = [];
                response.on('data', (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > 8 * 1024 * 1024)
                        response.destroy(new Error('Companion response exceeds the size limit.'));
                    else chunks.push(chunk);
                });
                response.on('error', reject);
                response.on('end', () => {
                    try {
                        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                    } catch {
                        reject(new Error('Companion returned invalid data.'));
                    }
                });
            },
        );
        request.end();
        request.on('error', () =>
            reject(
                new Error(
                    'Companion encrypted connection failed. Check the address or pair again if the server identity changed.',
                ),
            ),
        );
    });
}

export function parseCompanionPairing(code: unknown) {
    if (typeof code !== 'string' || code.length > 30000 || !code.trim().startsWith('KAC2.'))
        throw new Error('Companion pairing code is invalid. Copy a new code from the server.');
    try {
        const value = pairingSchema.parse(
            JSON.parse(Buffer.from(code.trim().slice(5), 'base64').toString('utf8')),
        );
        const url = new URL(value.url);
        const parts = url.hostname.split('.').map(Number);
        const local =
            isIP(url.hostname) === 4 &&
            (parts[0] === 10 ||
                parts[0] === 127 ||
                (parts[0] === 192 && parts[1] === 168) ||
                (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31));
        if (
            !local ||
            url.protocol !== 'https:' ||
            url.port !== '47832' ||
            url.pathname !== '/' ||
            url.username ||
            url.password ||
            url.search ||
            url.hash ||
            value.certificate.includes('PRIVATE KEY')
        )
            throw new Error();
        const certificate = new X509Certificate(value.certificate);
        if (
            Date.parse(certificate.validTo) <= Date.now() ||
            Date.parse(certificate.validFrom) > Date.now() ||
            !certificate.checkIP(url.hostname)
        )
            throw new Error();
        return {
            ...value,
            certificate: certificate.toString(),
            fingerprint: certificate.fingerprint256.replaceAll(':', ''),
            url: url.origin,
        };
    } catch {
        throw new Error(
            'Companion pairing code is invalid or expired. Create a new one on the server.',
        );
    }
}
function httpError(status: number) {
    return Object.assign(
        new Error(
            status === 401
                ? 'Companion rejected the token. Create a new pairing code in Companion.'
                : 'Companion request failed (HTTP ' + status + ').',
        ),
        { status },
    );
}
