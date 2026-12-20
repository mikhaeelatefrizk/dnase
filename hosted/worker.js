import { fastaSession } from './core/fasta.js';
import { adaptiveSource } from './browser-io.js';

// One open file per worker. Every command and reply is described at fastaSession().
const handle = fastaSession(message => self.postMessage(message), adaptiveSource);
self.onmessage = ({ data }) => handle(data);
