// The CI workflow and THIRD_PARTY.md must stay in step with engines.json.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const root = new URL('../../', import.meta.url);
const read = path => readFileSync(fileURLToPath(new URL(path, root)), 'utf8');
const engines = JSON.parse(read('hosted/engines/engines.json'));
const workflow = read('.github/workflows/engines.yml');

test('engines.yml pins every action by full commit, reads only, and installs the same versions natively', () => {
  const uses = [...workflow.matchAll(/uses:\s*(\S+)/g)].map(m => m[1]);
  assert.ok(uses.length >= 5);
  for (const action of uses) assert.match(action, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, action);
  assert.match(workflow, /^permissions:\n {2}contents: read\n(?! )/m);
  assert.doesNotMatch(workflow, /write/);
  assert.match(workflow, /^on:\n {2}workflow_dispatch:\n {2}pull_request:\n {2}push:\n {4}branches: \[release-13, engines-ci\]$/m);
  const native = {samtools: 'samtools', bcftools: 'bcftools', htslib: 'htslib', bedtools: 'bedtools', minimap2: 'minimap2', seqkit: 'seqkit', gffread: 'gffread'};
  for (const engine of engines.engines) {
    assert.match(workflow, new RegExp(`^\\s+${native[engine.tool]}=${engine.version.replace(/\./g, '\\.')}$`, 'm'), engine.tool);
  }
  assert.doesNotMatch(workflow, /kalign/, 'kalign is not shipped, so it is not built either');
  for (const step of ['fetch-engines.mjs --verify', 'run-native.sh', 'run-web.py', 'compare.py', 'csp-check.py', 'upload-artifact']) {
    assert.ok(workflow.includes(step), step);
  }
});

test('THIRD_PARTY.md names every engine with its version, licence and source tag, and the kalign exclusion', () => {
  const text = read('THIRD_PARTY.md');
  const section = text.slice(text.indexOf('## Analysis engines (release 13)'));
  assert.ok(section.length > 100);
  for (const engine of engines.engines) {
    const row = section.split('\n').find(line => line.startsWith(`| ${engine.tool}`));
    assert.ok(row, engine.tool);
    assert.ok(row.includes(`| ${engine.version} |`), `${engine.tool} version`);
    assert.ok(row.includes(engine.licence), `${engine.tool} licence`);
    assert.ok(row.includes(`tag \`${engine.upstream.tag}\` (\`${engine.upstream.commit.slice(0, 8)}\`)`), `${engine.tool} tag`);
    assert.ok(row.includes(`biowasm.com/cdn/v3/${engine.tool}/${engine.version}/`), `${engine.tool} CDN`);
  }
  assert.match(section, /Not included: kalign 3\.3\.1/);
  assert.ok(section.includes(engines.biowasm.commit));
});
