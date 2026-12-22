// A read-only, bounded view. File bytes are never interpreted as markup.
const PAGE = 256;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
let serial = 0;

// A boundary can split a four-byte UTF-8 character. Include context only
// when the candidate actually decodes as one valid, complete character.
function boundary(bytes, cut, before) {
  if ((bytes[cut] & 0xc0) !== 0x80) return cut;
  for (let i = cut - 1; i >= Math.max(0, cut - 3); i--) {
    const b = bytes[i];
    if ((b & 0xc0) === 0x80) continue;
    const width = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc2 ? 2 : 1;
    if (i + width <= cut || i + width > bytes.length) break;
    try {
      utf8.decode(bytes.subarray(i, i + width));
      return before ? i : i + width;
    } catch { break; }
  }
  return cut;
}

function visible(value, multiline = false) {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ch => {
    if (multiline && ch === '\n') return ch;
    if (ch === '\r') return '\\r';
    if (ch === '\t') return '\\t';
    return '\\u{' + ch.codePointAt(0).toString(16).toUpperCase() + '}';
  });
}

// options.fallback() names the element that takes focus when the panel closes
// after the control that opened it has left the page.
export function mountPeek(root, options = {}) {
  const id = 'peek-' + ++serial;
  root.hidden = true;
  root.classList.add('file-peek');
  // This template is static. Only generated IDs enter it.
  root.innerHTML = [
    '<section aria-labelledby="' + id + '-title">',
    '<div class="pk-row pk-head"><h3 tabindex="-1" id="' + id + '-title">Local file preview</h3>',
    '<button type="button" data-pk="close">Close preview</button></div>',
    '<p class="pk-file" dir="auto"></p>',
    '<p class="pk-hint">Read only. Offsets start at 0. Each page shows up to 256 bytes.</p>',
    '<div class="pk-row" role="group" aria-label="Preview format">',
    '<button type="button" data-pk="text" aria-pressed="true">UTF-8 text</button>',
    '<button type="button" data-pk="hex" aria-pressed="false">Hex bytes</button></div>',
    '<div class="pk-row pk-jump"><label for="' + id + '-offset">Byte offset</label>',
    '<input id="' + id + '-offset" type="text" inputmode="numeric" maxlength="32" autocomplete="off" spellcheck="false" dir="ltr" aria-describedby="' + id + '-error">',
    '<button type="button" data-pk="go">Go</button></div>',
    '<p role="alert" id="' + id + '-error"></p>',
    '<div class="pk-row pk-nav" role="group" aria-label="Move through file">',
    ...['First','Previous','Next','Last'].map(name => '<button type="button" data-pk="' + name.toLowerCase() + '">' + name + '</button>'),
    '</div><p class="pk-range" role="status" aria-atomic="true"></p>',
    '<p class="pk-hint pk-note" id="' + id + '-note"></p>',
    '<pre tabindex="0" role="region" aria-label="File contents" aria-describedby="' + id + '-note" translate="no"></pre>',
    '</section>'
  ].join('');
  const find = selector => root.querySelector(selector);
  const button = key => find('[data-pk="' + key + '"]');
  const field = find('input'), status = find('.pk-range'), error = find('[role=alert]');
  const note = find('.pk-note'), view = find('pre'), fileInfo = find('.pk-file');
  let file = null, reader = null, offset = 0, hex = false, opener = null;

  function resetRead() {
    const old = reader;
    reader = null;
    if (old) old.abort();
    view.replaceChildren();
    view.hidden = true;
    note.textContent = error.textContent = status.textContent = '';
    field.removeAttribute('aria-invalid');
  }
  function clear(returnFocus=false) {
    const back = returnFocus ? opener : null;
    file = opener = null;
    resetRead();
    root.hidden = true;
    field.value = fileInfo.textContent = '';
    if (!returnFocus) return;
    // The close button is hidden now. Focus must land on something that can hold it.
    const target = back?.isConnected && !back.disabled ? back
      : options.fallback?.() || root.closest('[tabindex]') || document.querySelector('main');
    if (!target) return;
    if (!target.matches('a[href],button,input,select,textarea,summary,[tabindex]')) target.setAttribute('tabindex', '-1');
    target.focus({preventScroll:true});
    target.scrollIntoView({block:'center',behavior:'instant'});
  }
  function showText(bytes, base, left, right) {
    const start = boundary(bytes, left, true), end = boundary(bytes, right, false);
    const part = bytes.subarray(start, end);
    let text, issue = '';
    try { text = utf8.decode(part); }
    catch {
      text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(part);
      issue = 'Some bytes are invalid UTF-8 and appear as �. ';
    }
    const context = start !== left || end !== right
      ? 'Whole characters span bytes ' + (base + start) + '–' + (base + end - 1) + '. ' : '';
    note.textContent = issue + context + 'Controls except line feeds are escaped. Hex shows the exact bytes.';
    view.textContent = visible(text, true);
  }
  function showHex(bytes) {
    note.textContent = 'Each row starts with its decimal offset. Each pair is one byte in hexadecimal.';
    const rows = document.createDocumentFragment();
    for (let i = 0; i < bytes.length; i += 8) {
      const row = document.createElement('span'), index = document.createElement('span');
      index.textContent = String(offset + i) + ': ';
      const values = Array.from(bytes.subarray(i, i + 8), n => n.toString(16).toUpperCase().padStart(2, '0'));
      row.append(index, values.join(' ') + '\n');
      rows.append(row);
    }
    view.replaceChildren(rows);
  }
  function read(start) {
    if (!file) return;
    resetRead();
    offset = start;
    const size = file.size, stop = start + Math.min(PAGE, size - start);
    const last = size ? Math.floor((size - 1) / PAGE) * PAGE : 0;
    const nav = { first: 0, previous: Math.max(0, start - PAGE), next: stop, last };
    for (const [key, value] of Object.entries(nav)) {
      const inactive = value === start || value >= size || (key === 'last' && stop === size);
      button(key).setAttribute('aria-disabled', String(inactive));
      button(key).onclick = () => { if (!inactive) read(value); };
    }
    field.value = size ? String(start) : '';
    field.disabled = button('go').disabled = !size;
    button('text').setAttribute('aria-pressed', String(!hex));
    button('hex').setAttribute('aria-pressed', String(hex));
    if (!size) { status.textContent = 'Empty file. There are no bytes to show.'; return; }
    status.textContent = 'Reading preview…';
    const base = hex ? start : Math.max(0, start - 3);
    const limit = hex ? stop : stop + Math.min(3, size - stop);
    return new Promise(resolve => {
      const request = reader = new FileReader();
      function finish(ok) {
        if (request === reader) {
          reader = null;
          if (ok) {
            const bytes = new Uint8Array(request.result);
            view.classList.toggle('pk-hex', hex);
            if (hex) showHex(bytes);
            else showText(bytes, base, start - base, stop - base);
            view.hidden = false;
            view.scrollTop = view.scrollLeft = 0;
            status.textContent = 'Bytes ' + start + '–' + (stop - 1) + ' of ' + size + ' · ' + (hex ? 'Hex' : 'UTF-8');
          } else {
            status.textContent = 'Could not read this range. Try Go again or reopen the file.';
          }
        }
        resolve();
      }
      request.onload = () => finish(request.result.byteLength === limit - base);
      request.onerror = request.onabort = () => finish(false);
      try { request.readAsArrayBuffer(file.slice(base, limit)); }
      catch { finish(false); }
    });
  }
  function go() {
    if (!file?.size) return;
    const raw = field.value.trim(), n = Number(raw);
    if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(n) || n >= file.size) {
      field.setAttribute('aria-invalid', 'true');
      error.textContent = 'Enter a whole byte offset from 0 to ' + (file.size - 1) + '.';
      field.focus();
      return;
    }
    read(n);
  }
  button('go').onclick = go;
  field.onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); go(); }
  };
  field.oninput = () => { error.textContent = ''; field.removeAttribute('aria-invalid'); };
  button('close').onclick = () => clear(true);
  for (const key of ['text', 'hex']) {
    button(key).onclick = () => { hex = key === 'hex'; read(offset); };
  }
  async function open(next,trigger) {
    if (trigger) opener=trigger;
    else if (!root.contains(document.activeElement)) opener = document.activeElement;
    resetRead();
    file = null;
    root.hidden = false;
    fileInfo.textContent = field.value = '';
    find('h3').focus();
    if (!next || typeof next.slice !== 'function' || !Number.isSafeInteger(next.size) || next.size < 0) {
      field.disabled = button('go').disabled = true;
      for (const key of ['first','previous','next','last']) button(key).setAttribute('aria-disabled','true');
      status.textContent = 'Choose a local file with a supported size.';
      return;
    }
    file = next;
    hex = false;
    const name = String(file.name || 'Local file');
    fileInfo.textContent = visible(name.slice(0, 100)) + (name.length > 100 ? '…' : '') + ' · ' + file.size + (file.size === 1 ? ' byte' : ' bytes');
    await read(0);
  }
  return { open, clear };
}
