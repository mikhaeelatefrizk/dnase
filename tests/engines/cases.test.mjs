// cases.json and the helpers in cases.mjs that harness.js uses to run it.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dependencyOrder, resolveInput, validateCases} from './cases.mjs';

const HERE = fileURLToPath(new URL('./', import.meta.url));
const doc = JSON.parse(readFileSync(HERE + 'cases.json', 'utf8'));
const engines = JSON.parse(readFileSync(fileURLToPath(new URL('../../hosted/engines/engines.json', import.meta.url)), 'utf8'));
const fixtures = readdirSync(HERE + 'fixtures');

test('cases.json is valid: known engines and fixtures, earlier dependencies, /in paths that are inputs', () => {
  assert.deepEqual(validateCases(doc, {fixtures, engines}), []);
});

test('validation catches the mistakes it is for', () => {
  const base = {id: 'a', tool: 'samtools', version: '1.25', program: 'samtools', args: ['view', '/in/x.sam'], inputs: ['aln.sam']};
  const check = (...cases) => validateCases({format: 1, cases}, {fixtures, engines});
  assert.match(check(base).join(), /\/in\/x\.sam is not one of its inputs/);
  assert.match(check({...base, args: [], tool: 'kalign', version: '3.3.1'}).join(), /kalign 3\.3\.1 is not in engines\.json/);
  assert.match(check({...base, args: [], program: 'bcftools'}).join(), /bcftools is not a program of samtools/);
  assert.match(check({...base, args: [], inputs: ['nope.sam']}).join(), /no fixture called nope\.sam/);
  assert.match(check({...base, args: [], inputs: [{from: 'b', file: 'x'}]}, {...base, id: 'b', args: [], inputs: []}).join(), /b must be an earlier case/);
  assert.match(check({...base, args: []}, {...base, args: []}).join(), /duplicate id/);
  assert.match(check({...base, args: [], inputs: ['aln.sam', 'aln.sam']}).join(), /input aln\.sam given twice/);
  assert.match(check({...base, args: [], compare: {stdout: 'fuzzy'}}).join(), /unknown stdout comparison/);
  assert.match(check({...base, args: [], inputs: [{from: 'z', stdout: true}]}).join(), /z must be an earlier case/);
});

test('every engine program is exercised, and every tool has a subset case for Firefox and WebKit', () => {
  const programs = new Set(doc.cases.map(c => `${c.tool}/${c.program}`));
  for (const engine of engines.engines) {
    for (const program of Object.keys(engine.programs)) {
      if (Object.values(engine.simd || {}).includes(program)) continue; // chosen automatically
      assert.ok(programs.has(`${engine.tool}/${program}`), `${engine.tool}/${program} has no case`);
    }
    assert.ok(doc.cases.some(c => c.tool === engine.tool && c.subset), `${engine.tool} has no subset case`);
  }
  assert.ok(doc.cases.some(c => c.program === 'minimap2' && c.simd === false), 'the non-SIMD minimap2 build has a case');
});

test('a subset brings the cases it depends on, in file order', () => {
  const order = dependencyOrder(doc.cases, ['samtools-view-region']);
  assert.deepEqual(order, ['samtools-view-bam', 'samtools-sort', 'samtools-index', 'samtools-view-region']);
  assert.throws(() => dependencyOrder(doc.cases, ['no-such-case']), /Unknown case/);
  const subset = dependencyOrder(doc.cases, doc.cases.filter(c => c.subset).map(c => c.id));
  assert.ok(subset.length >= doc.cases.filter(c => c.subset).length);
});

test('inputs resolve to fixtures or to earlier outputs, renamed when asked', async () => {
  const fixture = async name => `fixture:${name}`;
  const output = (from, file) => (from === 'sort' ? (file === null ? 'stdout-bytes' : `file:${file}`) : null);
  assert.deepEqual(await resolveInput('ref.fa', {fixture, output}), {name: 'ref.fa', data: 'fixture:ref.fa'});
  assert.deepEqual(await resolveInput({from: 'sort', file: 'a.bam'}, {fixture, output}), {name: 'a.bam', data: 'file:a.bam'});
  assert.deepEqual(await resolveInput({from: 'sort', stdout: true, name: 's.bed'}, {fixture, output}), {name: 's.bed', data: 'stdout-bytes'});
  await assert.rejects(resolveInput({from: 'other', file: 'a.bam'}, {fixture, output}), /No a\.bam from other/);
});
