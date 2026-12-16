import { indexFasta, readRange } from './core/fasta.js';
import { adaptiveSource } from './browser-io.js';

let source;
let indexed;
self.onmessage = async ({ data }) => {
  const { type, request } = data;
  try {
    if (type === 'open') {
      source = adaptiveSource(data.source);
      let last = -1;
      indexed = await indexFasta(source, fraction => {
        const percent = Math.floor(fraction * 100);
        if (last !== percent) self.postMessage({ type: 'progress', percent, chunkBytes: source.chunkBytes });
        last = percent;
      });
      const records = indexed.records.map(({ id, description, length, counts, canonical, gcPercent, ambiguous }) =>
        ({ id, description, length, counts, canonical, gcPercent, ambiguous }));
      self.postMessage({ type: 'ready', request, result: { sha256: indexed.sha256, records } });
    } else if (type === 'range' && indexed) {
      const record = indexed.records[data.recordIndex];
      if (!record) throw Error('Unknown record.');
      const result = await readRange(source, record, data.start, data.end);
      self.postMessage({ type: 'range', request, result });
    } else throw Error('Invalid worker command.');
  } catch (error) {
    self.postMessage({ type: 'error', request, message: error instanceof Error ? error.message : 'File read failed.' });
  }
};
