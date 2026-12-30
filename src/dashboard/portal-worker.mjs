// Keep network I/O, snapshot work and credential lookups off the dashboard event loop.
import { parentPort, workerData } from 'node:worker_threads';
import { portalCommand } from '../supervisor/portal/operator.mjs';

await portalCommand(workerData.dir, ['connect'], update => parentPort.postMessage(update), workerData);
