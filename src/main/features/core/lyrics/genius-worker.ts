import { parentPort, workerData } from 'node:worker_threads';

import { extractGeniusLyrics } from './genius-lyrics';

parentPort?.postMessage(extractGeniusLyrics(workerData));
