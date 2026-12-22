// Where the web tests find the site and their inputs. Everything is resolved from this file's own
// location, so the tests run from any checkout and any working directory, on Windows and on Linux.
//
// The site under test is hosted/ in this repository. DNASE_DIST points every test at another copy
// instead, given as a file: URL (file:///C:/builds/site/) or as a folder path (C:\builds\site,
// /tmp/site, or a path relative to the working directory).
//
// data/ holds the test inputs: reference values from Biopython (reference.py -> reference.json),
// the GC window reference (reference-windows.py -> reference-windows.json), the sample files they
// describe, and small synthetic format fixtures. data/.gitattributes keeps Git from changing them.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The folder of the site to test, as an absolute path without a trailing separator.
export function siteFolder(setting = process.env.DNASE_DIST) {
  if (!setting) return path.resolve(fileURLToPath(new URL('../../hosted/', import.meta.url)));
  return path.resolve(/^file:/i.test(setting) ? fileURLToPath(setting) : setting);
}

// The same folder as a file: URL that ends in "/", so new URL(name, distURL) stays inside it.
export function folderURL(folder) {
  return pathToFileURL(folder.endsWith(path.sep) ? folder : folder + path.sep);
}

export const repoDir = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
export const distDir = siteFolder();
export const distURL = folderURL(distDir);
export const dataURL = new URL('./data/', import.meta.url);

// Site files as the host serves them. scripts/make-release.mjs publishes every text file with LF line
// endings and every other file unchanged. A checkout can differ: the root .gitattributes says
// "* text=auto", so Git on Windows writes hosted/ with CRLF, and on Linux with LF. Tests that read or
// serve site files go through these, so they check the published text on every system.
// PUBLISHED_TEXT lists the same file types as TEXT in make-release.mjs.
export const PUBLISHED_TEXT = /\.(html|css|js|mjs|json|md|txt|xml|svg|fasta)$/i;
export const withLf = bytes => Buffer.from(Buffer.from(bytes).toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
export const publishedBytes = (bytes, name) => PUBLISHED_TEXT.test(name) ? withLf(bytes) : Buffer.from(bytes);
export const siteBytes = name => publishedBytes(fs.readFileSync(path.join(distDir, name)), name);
export const siteText = name => siteBytes(name).toString('utf8');
