// Test-only helpers for cases.json, shared by harness.js (in the browser) and the node tests.

const STDOUT_MODES = new Set(['text', 'first-line', 'bgzf-text', 'none']);
const STDERR_MODES = new Set(['ignore', 'text']);
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function inputName(item) {
  return typeof item === 'string' ? item : item.name || item.file;
}

export function dependencies(spec) {
  return (spec.inputs || []).filter(item => typeof item === 'object').map(item => item.from);
}

// Problems with a cases document, as sentences. fixtures: names available; engines: engines.json.
export function validateCases(doc, {fixtures, engines}) {
  const problems = [];
  if (doc?.format !== 1 || !Array.isArray(doc.cases)) return ['cases.json must have format 1 and a cases array'];
  const seen = new Set();
  for (const spec of doc.cases) {
    const where = `case ${spec?.id}`;
    if (typeof spec.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(spec.id)) problems.push(`${where}: bad id`);
    if (seen.has(spec.id)) problems.push(`${where}: duplicate id`);
    const engine = engines.engines.find(e => e.tool === spec.tool && e.version === spec.version);
    if (!engine) problems.push(`${where}: ${spec.tool} ${spec.version} is not in engines.json`);
    else if (!Object.hasOwn(engine.programs, spec.program)) problems.push(`${where}: ${spec.program} is not a program of ${spec.tool}`);
    if (!Array.isArray(spec.args) || !spec.args.every(a => typeof a === 'string' && !a.includes('\0'))) problems.push(`${where}: args must be strings`);
    const names = new Set();
    for (const item of spec.inputs || []) {
      const name = inputName(item);
      if (typeof name !== 'string' || !NAME.test(name)) problems.push(`${where}: bad input name ${name}`);
      if (names.has(name)) problems.push(`${where}: input ${name} given twice`);
      names.add(name);
      if (typeof item === 'string') {
        if (!fixtures.includes(item)) problems.push(`${where}: no fixture called ${item}`);
      } else if (!seen.has(item.from)) {
        problems.push(`${where}: ${item.from} must be an earlier case`);
      } else if (!item.stdout && typeof item.file !== 'string') {
        problems.push(`${where}: input from ${item.from} needs file or stdout`);
      } else if (item.stdout && !item.name) {
        problems.push(`${where}: stdout of ${item.from} needs a name`);
      }
    }
    for (const arg of spec.args || []) {
      const match = /^\/in\/(.+)$/.exec(arg);
      if (match && !names.has(match[1])) problems.push(`${where}: ${arg} is not one of its inputs`);
    }
    const compare = spec.compare || {};
    if (compare.stdout !== undefined && !STDOUT_MODES.has(compare.stdout)) problems.push(`${where}: unknown stdout comparison ${compare.stdout}`);
    if (compare.stderr !== undefined && !STDERR_MODES.has(compare.stderr)) problems.push(`${where}: unknown stderr comparison ${compare.stderr}`);
    if (spec.simd !== undefined && typeof spec.simd !== 'boolean') problems.push(`${where}: simd must be true or false`);
    seen.add(spec.id);
  }
  return problems;
}

// The ids to run, in file order: the wanted cases plus every case they depend on.
export function dependencyOrder(cases, wanted) {
  const byId = new Map(cases.map(spec => [spec.id, spec]));
  const need = new Set();
  const visit = id => {
    if (need.has(id)) return;
    const spec = byId.get(id);
    if (!spec) throw new Error(`Unknown case ${id}`);
    need.add(id);
    dependencies(spec).forEach(visit);
  };
  wanted.forEach(visit);
  return cases.filter(spec => need.has(spec.id)).map(spec => spec.id);
}

// Turn one inputs entry into {name, data} using fixture(name) and output(caseId, fileName|null).
export async function resolveInput(item, {fixture, output}) {
  if (typeof item === 'string') return {name: item, data: await fixture(item)};
  const data = output(item.from, item.stdout ? null : item.file);
  if (!data) throw new Error(`No ${item.stdout ? 'stdout' : item.file} from ${item.from}`);
  return {name: inputName(item), data};
}
