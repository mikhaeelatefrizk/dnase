import {readFile,access,readdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {resolve,dirname,join} from 'node:path';
import assert from 'node:assert/strict';
const root=fileURLToPath(new URL('../docs/',import.meta.url)); const read=path=>readFile(join(root,path),'utf8');
const html=await read('index.html'), app=await read('app.js');
const ids=[...html.matchAll(/\bid="([^"]+)"/g)].map(x=>x[1]);assert.equal(new Set(ids).size,ids.length,'duplicate HTML ID');
for(const m of app.matchAll(/(?:\$|display)\('([\w-]+)'/g))assert.ok(ids.includes(m[1]),`Missing UI control ${m[1]}`);
for(const page of ['index.html','guide.html']){const markup=await read(page);for(const m of markup.matchAll(/(?:href|src)="(\.\/[^"#]*)(?:#[^"]*)?"/g))await access(resolve(root,m[1])); assert.ok(!/<script[^>]+src="https?:/.test(markup),'External JS disallowed');}
for(const rel of await readdir(root,{recursive:true})){if(!rel.endsWith('.js'))continue;const src=await read(rel);for(const m of src.matchAll(/(?:from\s*|import\s*)['"](\.\.?\/[^'"]+)['"]/g))await access(resolve(root,dirname(rel),m[1]));}
for(const r of JSON.parse(await read('manus-routes.json')).routes)await access(join(root,r.path==='/'?'index.html':r.path.slice(1)));
console.log('Static checks passed: DOM IDs, local navigation, JavaScript dependencies and route files.');
