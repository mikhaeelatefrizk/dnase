// Check portable files independently of the open reader. No file ever leaves this worker.
import { unpackWorkspace, verifyReportIntegrity, verifyLargeReport, parseExportPart } from './core/workspace.js';
import { SHA256 } from './core/vendor/sha256.js';

async function checkFile(blob) {
  if (/\.json$/i.test(blob.name)) {
    if (blob.size > 32 * 1024 * 1024) {
      return verifyLargeReport(blob, percent => self.postMessage({ type:'progress', percent }));
    }
    const bytes = await blob.arrayBuffer();
    if (bytes.byteLength !== blob.size) throw Error('The report could not be read in full.');
    const report = parseExportPart(new TextDecoder('utf-8', {fatal:true}).decode(bytes));
    // A notes file is recognised by its content, so a renamed one is still named correctly.
    if (report?.kind === 'dnase-notes') return { kind:'notes' };
    const state = verifyReportIntegrity(report);
    return { kind:'report', state, revision:report.revision, sha256:report.sha256,
      createdUTC:report.createdUTC, build:report.build, count:report.annotations?.length };
  }
  if (!/\.dnase$/i.test(blob.name)) throw Error('Choose a .dnase workspace or a .json report.');
  const copy = await unpackWorkspace(blob);
  const hash = new SHA256();
  const size = copy.sourceBlob.size;
  let last = -1;
  for (let offset=0;offset<size;) {
    const end = Math.min(size,offset+1024*1024);
    const part = await copy.sourceBlob.slice(offset,end).arrayBuffer();
    if (part.byteLength !== end-offset) throw Error('The backup could not be read in full.');
    hash.update(new Uint8Array(part));
    offset = end;
    const percent = Math.floor(offset*100/size);
    if (percent !== last || offset % (16*1024*1024) === 0) {
      self.postMessage({type:'progress',percent});
      last = percent;
    }
  }
  const actual = Array.from(hash.digest(),byte=>byte.toString(16).padStart(2,'0')).join('');
  if (actual !== copy.sha256) throw Error('The original file inside this backup does not match its checksum.');
  return { kind:'workspace', state:copy.metadataIntegrity, revision:copy.revision,
    sha256:actual, createdUTC:copy.createdUTC, build:copy.build, count:copy.annotations.length };
}
self.onmessage = async ({data:{file,request}}) => {
  try {
    const result = await checkFile(file);
    self.postMessage({type:'ready',request,result});
  } catch (err) {
    // Parser errors can echo file contents. Keep those out of UI messages.
    const message = err instanceof SyntaxError ? 'The report is not valid JSON.' :
      'The file is unreadable, damaged or in an unsupported format. Keep your original copy.';
    self.postMessage({type:'error',request,message});
  }
};
