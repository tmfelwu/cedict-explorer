/* app.js — UI for the CC-CEDICT explorer. All dictionary work happens in a Web Worker. */
(function () {
  'use strict';
  const core = DictCore();
  const $ = (sel, el) => (el || document).querySelector(sel);
  const view = $('#view'), crumbs = $('#crumbs'), qInput = $('#q'), dlg = $('#dataDlg'), fileInput = $('#fileInput');

  // ───────────── Worker RPC ─────────────
  const workerSrc = DictCore.toString() + '\nDictCore().startWorker(self);';
  const worker = new Worker(URL.createObjectURL(new Blob([workerSrc], { type: 'text/javascript' })));
  let seq = 0;
  const pending = new Map();
  let onProgress = null;
  worker.onmessage = (ev) => {
    const d = ev.data;
    if (d.progress) { if (onProgress) onProgress(d.progress); return; }
    const p = pending.get(d.id);
    if (!p) return;
    pending.delete(d.id);
    d.error ? p.reject(new Error(d.error)) : p.resolve(d.result);
  };
  worker.onerror = (e) => { for (const p of pending.values()) p.reject(new Error('The worker crashed: ' + (e.message || 'unknown error'))); pending.clear(); };
  const call = (op, args) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, op, args });
  });

  // ───────────── State ─────────────
  const store = {
    get: (k, d) => { try { const v = localStorage.getItem('cedx.' + k); return v == null ? d : JSON.parse(v); } catch (_) { return d; } },
    set: (k, v) => { try { localStorage.setItem('cedx.' + k, JSON.stringify(v)); } catch (_) {} },
  };
  const state = {
    sc: store.get('sc', 's'),
    summary: null,
    known: null,                 // Set of syllable bases for search parsing
    indexCache: {},              // sc → index rows
    lastSyl: store.get('lastSyl', null),
    lastChar: null,
    linked: new Set(),           // other traditional forms whose words the current character page includes
    flipped: null,               // {from, to, sc}: last form change made by the script toggle, so toggling back returns
    order: store.get('order', 'pinyin'),
    hsk: store.get('hskStd', 'w'),        // 'w' = HSK 3.0 (2026 syllabus), 'n' = HSK 3.0 (2021), 'o' = HSK 2.0
    scroll: {},                  // hash → scrollY
    remember: store.get('remember', true),
    loading: false,
  };

  const lvOf = (lv) => (lv && lv[state.hsk] != null ? lv[state.hsk] : null);
  const lvText = (v) => (v == null ? '' : state.hsk !== 'o' && v === 7 ? '7–9' : String(v));
  const hskName = () => ({ w: 'HSK 2026', n: 'HSK 2021', o: 'HSK 2.0' }[state.hsk]);
  const hasLevels = () => !!(state.summary && state.summary.hsk);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => n.toLocaleString('en');
  const mb = (n) => (n / 1048576).toFixed(1) + ' MB';

  // ───────────── Persistence of the uploaded file (IndexedDB, optional) ─────────────
  const idb = {
    open() {
      return new Promise((res, rej) => {
        if (!window.indexedDB) return rej(new Error('IndexedDB unavailable'));
        const r = indexedDB.open('cedict-explorer', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('files');
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    },
    async op(mode, fn) {
      const db = await this.open();
      return new Promise((res, rej) => {
        const tx = db.transaction('files', mode);
        const req = fn(tx.objectStore('files'));
        tx.oncomplete = () => { res(req && req.result); db.close(); };
        tx.onerror = () => { rej(tx.error); db.close(); };
      });
    },
    save(file) { return this.op('readwrite', (s) => s.put({ name: file.name, blob: file, saved: Date.now() }, 'current')); },
    load() { return this.op('readonly', (s) => s.get('current')); },
    clear() { return this.op('readwrite', (s) => s.delete('current')); },
  };

  // ───────────── Loading ─────────────
  const PHASES = { read: ['Reading file', 0, 30], parse: ['Parsing entries', 30, 75], index: ['Building indexes', 75, 100] };

  // The hosted copy ships CC-CEDICT next to the page (data/); opened from disk, fetch() is unavailable.
  const BUNDLED_URL = 'data/cedict_1_0_ts_utf-8_mdbg.txt.gz';
  const canFetchBundled = /^https?:$/.test(location.protocol);

  async function loadBundled() {
    if (state.loading) return;
    renderLanding({ busy: true, fileName: 'CC-CEDICT (included copy)' });
    const bar = $('#pbar'), label = $('#plabel'), detail = $('#pdetail');
    try {
      const res = await fetch(BUNDLED_URL);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const total = +res.headers.get('content-length') || 0;
      const reader = res.body.getReader();
      const chunks = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value); got += value.length;
        if (label) label.textContent = 'Downloading dictionary…';
        if (detail) detail.textContent = mb(got) + (total ? ' / ' + mb(total) : '');
        if (bar && total) bar.style.width = Math.min(30, 30 * got / total).toFixed(1) + '%';
      }
      await loadFile(new File(chunks, 'cedict_1_0_ts_utf-8_mdbg.txt.gz'), { bundled: true });
    } catch (err) {
      renderLanding({});
    }
  }

  async function loadFile(file, { fromSaved = false, bundled = false } = {}) {
    if (state.loading) return;
    state.loading = true;
    renderLanding({ busy: true, fileName: file.name, fromSaved });
    const bar = $('#pbar'), label = $('#plabel'), detail = $('#pdetail');
    onProgress = ({ phase, done, total }) => {
      const [name, a, b] = PHASES[phase] || ['Working', 0, 100];
      const frac = total ? done / total : 0;
      if (bar) bar.style.width = (a + (b - a) * frac).toFixed(1) + '%';
      if (label) label.textContent = name + '…';
      if (detail) detail.textContent = phase === 'read' ? mb(done) + ' / ' + mb(total) : phase === 'parse' ? fmt(done) + ' / ' + fmt(total) + ' lines' : fmt(done) + ' / ' + fmt(total) + ' entries';
    };
    try {
      const summary = await call('load', { file, hsk: window.HSK_TSV || null });
      state.summary = summary;
      state.known = new Set(summary.knownBases);
      state.indexCache = {};
      qInput.disabled = false;
      if (!fromSaved && !bundled && state.remember && file.size < 60 * 1048576) {
        idb.save(file).catch(() => toast('Could not remember the file in this browser; you will need to choose it again next time.'));
      }
      let msg = 'Loaded ' + fmt(summary.entries) + ' entries in ' + (summary.ms / 1000).toFixed(1) + ' s';
      if (summary.badCount) msg += ' · ' + fmt(summary.badCount) + ' line(s) skipped (see Data)';
      toast(msg);
      state.loading = false;
      onProgress = null;
      route();
    } catch (err) {
      state.loading = false;
      onProgress = null;
      if (fromSaved) idb.clear().catch(() => {});
      renderLanding({ error: err.message, fileName: file.name });
    }
  }

  // ───────────── Routing ─────────────
  // #/            syllable index
  // #/s/cha[/2]   syllable page, optional tone to scroll to
  // #/c/茶[?from=cha2]  character page
  // #/q/<query>   search results
  function parseHash() {
    const h = decodeURIComponent(location.hash.replace(/^#\/?/, ''));
    const [path, qs] = h.split('?');
    const parts = path.split('/');
    const params = new URLSearchParams(qs || '');
    return { kind: parts[0] || '', a: parts[1] || '', b: parts[2] || '', params };
  }
  const go = (hash) => { if (location.hash !== hash) location.hash = hash; else route(); };
  const hashFor = {
    index: () => '#/',
    syl: (base, tone) => '#/s/' + encodeURIComponent(base) + (tone ? '/' + tone : ''),
    char: (c, from) => '#/c/' + encodeURIComponent(c) + (from ? '?from=' + encodeURIComponent(from) : ''),
    q: (q) => '#/q/' + encodeURIComponent(q),
  };

  let scrollSaveTimer = null;
  window.addEventListener('scroll', () => {
    clearTimeout(scrollSaveTimer);
    const h = location.hash || '#/';
    scrollSaveTimer = setTimeout(() => { state.scroll[h] = window.scrollY; }, 80);
  }, { passive: true });
  window.addEventListener('hashchange', (e) => {
    // Record the final position of the page we are leaving.
    const old = new URL(e.oldURL).hash || '#/';
    clearTimeout(scrollSaveTimer);
    state.scroll[old] = state.lastY != null ? state.lastY : window.scrollY;
    route();
  });
  window.addEventListener('scroll', () => { state.lastY = window.scrollY; }, { passive: true });

  let routeToken = 0;
  async function route() {
    if (!state.summary) { if (!state.loading) renderLanding({}); return; }
    const token = ++routeToken;
    const r = parseHash();
    const saved = state.scroll[location.hash || '#/'];
    try {
      if (r.kind === 's') await renderSyllable(r.a, +r.b || null, token);
      else if (r.kind === 'c') await renderChar(r.a, r.params.get('from'), token);
      else if (r.kind === 'q') await renderSearch(r.a, token);
      else await renderIndex(token);
    } catch (err) {
      if (token !== routeToken) return;
      view.innerHTML = '<div class="error">' + esc(err.message) + '</div>';
    }
    if (token !== routeToken) return;
    if (saved != null) window.scrollTo(0, saved);
    else if (r.kind === 's' && +r.b) scrollToTone(+r.b);
    else window.scrollTo(0, 0);
    // On the index, make sure the syllable you were last reading is on screen.
    if (!r.kind) {
      const el = view.querySelector('.syl.current');
      if (el) { const b = el.getBoundingClientRect(); if (b.top < 70 || b.bottom > window.innerHeight) el.scrollIntoView({ block: 'center' }); }
    }
  }

  function setCrumbs(items) {
    crumbs.innerHTML = items.map((it, i) => (i ? '<span class="sep">›</span>' : '') +
      (it.href && i < items.length - 1 ? '<a href="' + esc(it.href) + '"' + (it.cjk ? ' class="cjk"' : '') + '>' + esc(it.label) + '</a>'
        : '<span class="here' + (it.cjk ? ' cjk' : '') + '">' + esc(it.label) + '</span>' + (it.tag ? ' <span class="sctag">' + esc(it.tag) + '</span>' : ''))).join('');
  }

  // ───────────── Landing / upload ─────────────
  function renderLanding({ busy, error, fileName, fromSaved }) {
    setCrumbs([]);
    qInput.disabled = true;
    view.innerHTML = `
      <section class="landing">
        <h1>Browse CC-CEDICT like a print dictionary</h1>
        <p>Syllable → tone → character → word family. Choose your copy of
          <a href="https://www.mdbg.net/chinese/dictionary?page=cc-cedict" target="_blank" rel="noopener">CC-CEDICT</a>
          (<code>cedict_1_0_ts_utf-8_mdbg.txt</code>, or the <code>.zip</code>/<code>.txt.gz</code> download as is),
          or a CSV with Traditional, Simplified, Pinyin and English columns. It is read and indexed in this browser only.</p>
        <div class="drop" id="drop">
          ${busy ? `
            <div class="big">${fromSaved ? 'Opening saved file' : 'Loading'} <strong>${esc(fileName || '')}</strong></div>
            <div class="progress"><div class="bar"><div id="pbar"></div></div>
              <div class="label"><span id="plabel">Starting…</span><span id="pdetail"></span></div></div>`
          : `
            <div class="big">Drop a CC-CEDICT file here</div>
            <div class="muted small">.txt · .u8 · .txt.gz · .zip · .csv / .tsv</div>
            <div class="actions">
              <button class="btn primary" type="button" id="chooseBtn">Choose file…</button>
              ${canFetchBundled ? '<button class="btn" type="button" id="bundledBtn">Use the included CC-CEDICT</button>' : ''}
              <button class="btn" type="button" id="sampleBtn">Try the built-in sample</button>
            </div>`}
        </div>
        ${busy ? '' : `<label class="check"><input type="checkbox" id="rememberChk" ${state.remember ? 'checked' : ''}> Remember the file in this browser (stored locally, never uploaded)</label>`}
        ${error ? `<div class="error" role="alert"><strong>Could not load ${esc(fileName || 'the file')}.</strong>\n${esc(error)}</div>` : ''}
        <p class="small muted" style="margin-top:28px">Data © MDBG and CC-CEDICT contributors, <a href="https://creativecommons.org/licenses/by-sa/4.0/" target="_blank" rel="noopener">CC BY-SA 4.0</a>.
          The sample contains ${fmt((window.CEDICT_SAMPLE || '').split('\n').filter((l) => l && l[0] !== '#').length)} entries taken from the published file.</p>
      </section>`;
    if (busy) return;
    $('#chooseBtn').onclick = () => fileInput.click();
    if ($('#bundledBtn')) $('#bundledBtn').onclick = () => loadBundled();
    $('#sampleBtn').onclick = () => loadFile(new File([window.CEDICT_SAMPLE], 'cedict-sample.txt', { type: 'text/plain' }));
    $('#rememberChk').onchange = (e) => { state.remember = e.target.checked; store.set('remember', state.remember); if (!state.remember) idb.clear().catch(() => {}); };
    const drop = $('#drop');
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => {
      e.preventDefault(); drop.classList.remove('over');
      const f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) loadFile(f);
    });
  }
  fileInput.addEventListener('change', () => { const f = fileInput.files[0]; fileInput.value = ''; if (f) { dlg.open && dlg.close(); loadFile(f); } });
  // Also accept a drop anywhere once loaded.
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    if (e.defaultPrevented) return;
    e.preventDefault();
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) loadFile(f);
  });

  // ───────────── Syllable index ─────────────
  async function renderIndex(token) {
    setCrumbs([{ label: 'Syllable index' }]);
    let rows = state.indexCache[state.sc];
    if (!rows) { view.innerHTML = '<div class="busy">Preparing index…</div>'; rows = await call('index', { sc: state.sc }); state.indexCache[state.sc] = rows; }
    if (token !== routeToken) return;
    const groups = new Map();
    for (const r of rows) {
      const L = r.base[0].toUpperCase();
      if (!groups.has(L)) groups.set(L, []);
      groups.get(L).push(r);
    }
    const total = rows.reduce((a, r) => a + r.count, 0);
    view.innerHTML = `
      <h1>Syllable index</h1>
      <div class="muted small">${fmt(rows.length)} syllables, derived from single-character entries · ${fmt(total)} character readings (${state.sc === 't' ? 'traditional' : 'simplified'} forms)</div>
      <div class="letters">${Array.from(groups.keys()).map((L) => `<button type="button" data-L="${L}">${L}</button>`).join('')}</div>
      ${Array.from(groups.entries()).map(([L, list]) => `
        <section class="letter-block" id="L-${L}">
          <div class="L">${L}</div>
          <div class="syls">${list.map((r) => `<a class="syl${r.base === state.lastSyl ? ' current' : ''}" href="${hashFor.syl(r.base)}" title="${r.tones.map((n, i) => core.markSyllable(r.base, i + 1, false) + ' ' + n).join(' · ')}">${esc(r.base)}<sup>${r.count}</sup></a>`).join('')}</div>
        </section>`).join('')}`;
    view.querySelectorAll('.letters button').forEach((b) => { b.onclick = () => $('#L-' + b.dataset.L).scrollIntoView({ behavior: 'smooth' }); });
  }

  // ───────────── Syllable page ─────────────
  async function renderSyllable(base, tone, token) {
    const data = await call('syllable', { base, sc: state.sc });
    if (token !== routeToken) return;
    if (!data) { view.innerHTML = `<div class="error">No single-character entries are read “${esc(base)}”.</div>`; setCrumbs([{ label: 'Index', href: '#/' }, { label: base }]); return; }
    state.lastSyl = base; store.set('lastSyl', base);
    setCrumbs([{ label: 'Index', href: '#/' }, { label: base }]);
    view.innerHTML = `
      <div class="sylhead">
        <h1>${esc(base)}</h1>
        <div class="pager">
          ${data.prev ? `<a href="${hashFor.syl(data.prev)}" title="Previous syllable">‹ ${esc(data.prev)}</a>` : ''}
          ${data.next ? `<a href="${hashFor.syl(data.next)}" title="Next syllable">${esc(data.next)} ›</a>` : ''}
        </div>
      </div>
      ${hasLevels() ? `<div class="muted small">A small number marks the lowest ${hskName()} level of a word that uses the character with this reading. ${hskSwitch()}</div>` : ''}
      <div class="tonejump">${data.groups.map((g) => `<button type="button" data-tone="${g.tone}" ${g.chars.length ? '' : 'disabled'}>${esc(g.tone === 5 ? base + ' (neutral)' : g.label)}</button>`).join('')}</div>
      ${data.groups.map((g) => `
        <section class="tone" id="tone-${g.tone}">
          <h2>${esc(g.tone === 5 ? base : g.label)} <span class="n">${g.tone === 5 ? 'neutral tone · ' : 'tone ' + g.tone + ' · '}${g.chars.length ? g.chars.length + ' character' + (g.chars.length > 1 ? 's' : '') : 'none in this file'}</span></h2>
          ${g.chars.length ? `<div class="chars">${g.chars.map((c) => `
            <a class="ch${c.c === state.lastChar ? ' current' : ''}${lvOf(c.lv) != null ? ' inhsk' : ''}" href="${hashFor.char(c.c, base + g.tone)}" title="${esc(c.gloss)}${lvOf(c.lv) != null ? ' · in ' + hskName() + ' level ' + lvText(lvOf(c.lv)) + ' words with this reading' : ''}">
              ${lvOf(c.lv) != null ? `<span class="lv">${lvText(lvOf(c.lv))}</span>` : ''}<span class="g" lang="${langAttr()}">${esc(c.c)}</span>
              <span class="o">${esc(c.other.join(' '))}</span>
              <span class="d">${esc(c.gloss)}</span>
            </a>`).join('')}</div>` : ''}
        </section>`).join('')}`;
    wireHskSwitch(view);
    view.querySelectorAll('.tonejump button').forEach((b) => { b.onclick = () => { history.replaceState(null, '', hashFor.syl(base, b.dataset.tone)); scrollToTone(+b.dataset.tone); }; });
  }
  function scrollToTone(t) {
    const el = $('#tone-' + t);
    if (!el) return;
    el.scrollIntoView({ block: 'start' });
    el.classList.remove('target'); void el.offsetWidth; el.classList.add('target');
  }
  const langAttr = () => (state.sc === 't' ? 'zh-Hant' : 'zh-Hans');

  // ───────────── Definitions ─────────────
  // Keep CC-CEDICT text verbatim; only make cross-references like 個|个[ge4] clickable.
  const XREF = /([\p{Script=Han}〇々]+(?:\|[\p{Script=Han}〇々]+)?)(\[[A-Za-z:0-9 ,·]+\])?/gu;
  function renderDef(d) {
    let out = '', last = 0;
    for (const m of d.matchAll(XREF)) {
      out += esc(d.slice(last, m.index));
      const forms = m[1].split('|');
      const target = forms.length === 2 ? (state.sc === 't' ? forms[0] : forms[1]) : forms[0];
      out += `<a class="xref" href="${Array.from(target).length === 1 ? hashFor.char(target) : hashFor.q(target)}"><span class="cjk">${esc(m[1])}</span>${esc(m[2] || '')}</a>`;
      last = m.index + m[0].length;
    }
    return out + esc(d.slice(last));
  }

  // ───────────── Character page ─────────────
  async function renderChar(c, from, token) {
    const data = await call('char', { c, sc: state.sc });
    if (token !== routeToken) return;
    if (!data) {
      setCrumbs([{ label: 'Index', href: '#/' }, { label: c, cjk: true }]);
      view.innerHTML = `<div class="error">“${esc(c)}” does not occur in this dictionary file.</div>`;
      return;
    }
    state.lastChar = c;
    state.linked = new Set(data.linked);
    // Breadcrumb: Index › syllable › tone › char. Use the reading we came from, else the first reading.
    let ctx = null;
    const m = from && /^([a-zü]+)([1-5])$/.exec(from);
    if (m) ctx = { base: m[1], tone: +m[2] };
    else { const r0 = data.readings.find((r) => r.base); if (r0) ctx = { base: r0.base, tone: r0.tone }; }
    const items = [{ label: 'Index', href: '#/' }];
    if (ctx) {
      items.push({ label: ctx.base, href: hashFor.syl(ctx.base) });
      items.push({ label: ctx.tone === 5 ? ctx.base + ' (neutral)' : core.markSyllable(ctx.base, ctx.tone, false), href: hashFor.syl(ctx.base, ctx.tone) });
      state.lastSyl = ctx.base; store.set('lastSyl', ctx.base);
    }
    items.push({ label: c, cjk: true });

    // Forms of this character in each script, from its single-character entries.
    const S = new Set(), T = new Set();
    for (const r of data.readings) for (const e of r.entries) { S.add(e.s); T.add(e.t); }
    if (!S.size) (data.script === 't' ? T : S).add(c);
    for (const x of data.siblings) T.add(x);
    const inS = S.has(c), inT = T.has(c);
    // A simplified character that is only a variant in traditional text (着 for 著).
    const tradVariant = (x) => {
      const es = [];
      for (const r of data.readings) for (const e of r.entries) if (e.t === x) es.push(e);
      return S.has(x) && es.length > 0 && es.every((e) => e.defs.every((d) => /^(old |archaic |ancient )?variant of /i.test(d)));
    };
    const scLabel = (x) => (tradVariant(x) ? 'Simplified · traditional variant' : S.has(x) && T.has(x) ? 'Simplified & Traditional' : T.has(x) ? 'Traditional' : 'Simplified');
    // Forms that only appear in "variant of …" entries go last.
    const variantOnly = (x) => {
      const es = [];
      for (const r of data.readings) for (const e of r.entries) if ((data.script === 't' ? e.s : e.t) === x) es.push(e);
      return es.length && es.every((e) => e.defs.every((d) => /^(old |archaic |ancient )?variant of /i.test(d)));
    };
    const others = Array.from(data.script === 't' ? new Set([...data.linked, ...data.siblings, ...S]) : T).filter((o) => o !== c)
      .sort((a, b) => variantOnly(a) - variantOnly(b));
    const crumbTag = tradVariant(c) ? '简 · 繁 variant' : inS && inT ? '简 = 繁' : inT && !inS ? '繁 Traditional' : '简 Simplified';
    items[items.length - 1].tag = crumbTag;
    setCrumbs(items);
    const glyphBox = (x, primary) => `
      <${primary ? 'div' : 'a'} class="glyph${primary ? ' primary' : ''}${!primary && (others.length > 1 || variantOnly(x)) ? ' minor' : ''}"${primary ? '' : ` href="${hashFor.char(x)}" data-switch="${T.has(x) && !S.has(x) ? 't' : 's'}" title="Open ${esc(x)}"`}>
        <span class="g" lang="${T.has(x) && !S.has(x) ? 'zh-Hant' : 'zh-Hans'}">${esc(x)}</span>
        <span class="lbl">${scLabel(x)}${!primary && variantOnly(x) ? ' · variant' : ''}</span>
      </${primary ? 'div' : 'a'}>`;

    view.innerHTML = `
      ${data.fellBack ? `<div class="note">“${esc(c)}” appears only as a ${data.script === 't' ? 'traditional' : 'simplified'} form in this file, so it is shown in that script.</div>` : ''}
      <div class="charpage">
      <div class="cp-head"><div class="charhead">
        <div class="glyphs">${glyphBox(c, true)}${others.map((o) => glyphBox(o, false)).join('')}</div>
        <div class="charmeta">
          <div class="muted small">${data.readings.length ? data.readings.length + ' reading' + (data.readings.length > 1 ? 's' : '') : 'No single-character entry'} · ${fmt(data.head.length)} words begin with it · ${fmt(data.within.length)} contain it elsewhere</div>
          ${keyLevelLine(c, data)}
          ${data.linked.length ? `<div class="muted small">Traditional form${data.linked.length > 1 ? 's' : ''} of simplified <span class="cjk">${esc(c)}</span>: <span class="cjk">${esc(data.linked.join(' '))}</span>. Words written that way are included here.</div>` : data.siblings.length ? `<div class="muted small">Simplified <span class="cjk">${esc(c)}</span> can also stand for traditional <span class="cjk">${esc(data.siblings.join(' '))}</span>; select a form to see its words.</div>` : others.length ? `<div class="muted small">${others.length > 1 ? 'Several ' + (data.script === 't' ? 'simplified' : 'traditional') + ' forms correspond to this character; select one to open it.' : 'Select the ' + (data.script === 't' ? 'simplified' : 'traditional') + ' form to open it.'}</div>` : ''}
        </div>
      </div></div>
      ${keyWordsAside(c, data)}
      <div class="cp-main">
      ${data.readings.map((r) => `
        <section class="reading">
          <h2>${r.base ? `<a href="${hashFor.syl(r.base, r.tone)}" title="Go to ${esc(r.pm)} in the syllable index">${esc(r.pm)}</a>` : esc(r.pm)}</h2>
          ${r.entries.map((e) => {
            const tag = [];
            if (r.entries.length > 1 || e.t !== e.s) tag.push(`<span class="cjk" lang="zh-Hant">${esc(e.t)}</span> / <span class="cjk" lang="zh-Hans">${esc(e.s)}</span>`);
            if (e.pm !== r.pm) tag.push(esc(e.pm));
            return `<div class="entry">${tag.length ? `<div class="tag">${tag.join(' · ')}</div>` : ''}<ol class="defs">${e.defs.map((d) => `<li>${renderDef(d)}</li>`).join('')}</ol></div>`;
          }).join('')}
        </section>`).join('')}
      <section class="breakdown" id="breakdown"><h2>Character breakdown</h2><div class="muted small">Loading…</div></section>
      ${wordSection('head', 'Words beginning with', c, data, true)}
      ${wordSection('within', 'Words containing', c, data, false, 'elsewhere')}
      </div></div>`;
    wireHskSwitch(view);

    view.querySelectorAll('[data-switch]').forEach((a) => a.addEventListener('click', () => setScript(a.dataset.switch, false)));
    for (const which of ['head', 'within']) wireWordSection(which, c, data[which]);
    fillBreakdown([c].concat(others.slice(0, 1)), scLabel, token);
  }

  // ───────────── Character breakdown (Make Me a Hanzi) ─────────────
  let decomp = null, decompLoading = null;
  function ensureDecomp() {
    if (decomp) return Promise.resolve(decomp);
    if (!decompLoading) decompLoading = new Promise((resolve, reject) => {
      const done = () => {
        const map = new Map(), byPhonetic = new Map();
        for (const line of window.DECOMP_TSV.split('\n')) {
          const [ch, ids, radical, type, phonetic, semantic, hint, py] = line.split('\t');
          map.set(ch, { ids, radical, type, phonetic, semantic, hint, py });
          if (phonetic) { if (!byPhonetic.has(phonetic)) byPhonetic.set(phonetic, []); byPhonetic.get(phonetic).push(ch); }
        }
        decomp = { map, byPhonetic };
        resolve(decomp);
      };
      if (window.DECOMP_TSV) return done();
      const sc = document.createElement('script');
      sc.src = 'js/decomp-data.js';
      sc.onload = done;
      sc.onerror = () => { decompLoading = null; reject(new Error('Could not load js/decomp-data.js')); };
      document.head.appendChild(sc);
    });
    return decompLoading;
  }

  const IDS_OPS = { '⿰': ['left–right', 2], '⿱': ['top–bottom', 2], '⿲': ['left–middle–right', 3], '⿳': ['top–middle–bottom', 3],
    '⿴': ['enclosed', 2], '⿵': ['open at the bottom', 2], '⿶': ['open at the top', 2], '⿷': ['open at the right', 2],
    '⿸': ['wrapped from the upper left', 2], '⿹': ['wrapped from the upper right', 2], '⿺': ['wrapped from the lower left', 2], '⿻': ['overlaid', 2] };

  function parseIds(ids) {
    const chars = Array.from(ids || '');
    let i = 0;
    const node = () => {
      const ch = chars[i++];
      if (ch == null) return { leaf: '？' };
      const op = IDS_OPS[ch];
      if (!op) return { leaf: ch };
      const kids = [];
      for (let k = 0; k < op[1]; k++) kids.push(node());
      return { op: ch, name: op[0], kids };
    };
    return node();
  }

  const hasParts = (d, ch) => d && d.ids && d.ids !== ch && collectLeaves(parseIds(d.ids), []).some((x) => x !== '？' && x !== ch);
  function collectLeaves(n, out) { if (n.leaf) out.push(n.leaf); else n.kids.forEach((k) => collectLeaves(k, out)); return out; }

  async function fillBreakdown(forms, scLabel, token) {
    const host = $('#breakdown');
    let D;
    try { D = await ensureDecomp(); } catch (e) { if (host) host.querySelector('.muted').textContent = e.message; return; }
    if (token !== routeToken || !host) return;
    const withData = forms.filter((f) => { const d = D.map.get(f); return d && (hasParts(d, f) || d.hint); });
    if (!withData.length) { host.querySelector('.muted').textContent = 'No breakdown is available for this character.'; return; }
    // Everything we will label: components (three levels deep) and sound-series members.
    const need = new Set();
    const walk = (ch, depth) => {
      const d = D.map.get(ch);
      if (!hasParts(d, ch) || depth > 3) return;
      for (const leaf of collectLeaves(parseIds(d.ids), [])) { need.add(leaf); walk(leaf, depth + 1); }
    };
    for (const f of withData) {
      walk(f, 1);
      const d = D.map.get(f);
      if (d.phonetic) { need.add(d.phonetic); for (const x of (D.byPhonetic.get(d.phonetic) || []).slice(0, 40)) need.add(x); }
    }
    const G = await call('gloss', { chars: Array.from(need) });
    if (token !== routeToken) return;

    const pinyinOf = (ch) => (G[ch] ? G[ch].pm.slice(0, 3).join(' / ') : (D.map.get(ch) && D.map.get(ch).py ? D.map.get(ch).py.split(',').slice(0, 3).join(' / ') : ''));
    const leafRow = (ch, roles, depth, seen) => {
      if (ch === '？' || ch === '?') return `<div class="comp unknown"><span class="cg">？</span><span class="muted small">part not identified</span></div>`;
      const g = G[ch];
      const d = D.map.get(ch);
      const sub = d && (hasParts(d, ch) || d.hint) && depth < 3 && !seen.has(ch);
      const glyph = g ? `<a class="cg" href="${hashFor.char(ch)}" title="Open ${esc(ch)}">${esc(ch)}</a>` : `<span class="cg">${esc(ch)}</span>`;
      return `<div class="comp">
        <div class="crow">${glyph}<span class="cpy">${esc(pinyinOf(ch))}</span>${roles.map((r) => `<span class="role ${r.cls}">${esc(r.label)}</span>`).join('')}<span class="cgl">${g ? renderDef(g.gloss) : ''}</span></div>
        ${sub ? `<details class="sub"><summary>breakdown of <span class="cjk">${esc(ch)}</span></summary><div class="bdsum small">${summary(ch)}</div>${hasParts(d, ch) ? treeHtml(ch, depth + 1, new Set(seen).add(ch)) : ''}</details>` : ''}
      </div>`;
    };
    const treeHtml = (ch, depth, seen) => {
      const d = D.map.get(ch);
      const rolesFor = (leaf) => {
        const r = [];
        if (depth === 1 && d.semantic === leaf) r.push({ cls: 'meaning', label: 'meaning' + (d.hint ? ': ' + d.hint : '') });
        if (depth === 1 && d.phonetic === leaf) r.push({ cls: 'sound', label: 'sound' });
        if (d.radical === leaf) r.push({ cls: 'radical', label: 'radical' });
        return r;
      };
      const render = (n) => n.leaf ? leafRow(n.leaf, rolesFor(n.leaf), depth, seen)
        : `<div class="idsgrp"><div class="idsop">${n.name}</div><div class="idskids">${n.kids.map(render).join('')}</div></div>`;
      return render(parseIds(d.ids));
    };
    const summary = (ch) => {
      const d = D.map.get(ch);
      const part = (x) => `<span class="cjk">${esc(x)}</span>${pinyinOf(x) ? ' ' + esc(pinyinOf(x)) : ''}`;
      if (d.type === 'pictophonetic') {
        const bits = [];
        if (d.semantic) bits.push('meaning from ' + part(d.semantic) + (d.hint ? ' (' + esc(d.hint) + ')' : ''));
        if (d.phonetic) bits.push('sound from ' + part(d.phonetic));
        return 'Phono-semantic: ' + (bits.join('; ') || 'components not specified') + '.';
      }
      if (d.type === 'ideographic') return 'Ideographic (meaning from the combined parts)' + (d.hint ? ': ' + esc(d.hint) : '') + '.';
      if (d.type === 'pictographic') return 'Pictographic' + (d.hint ? ': ' + esc(d.hint) : '') + '.';
      return d.hint ? esc(d.hint) + '.' : '';
    };
    const series = (ch) => {
      const d = D.map.get(ch);
      if (!d.phonetic) return '';
      const list = (D.byPhonetic.get(d.phonetic) || []).filter((x) => x !== ch).slice(0, 40);
      if (!list.length) return '';
      return `<div class="series"><div class="muted small">Other characters with the sound part <span class="cjk">${esc(d.phonetic)}</span> ${esc(pinyinOf(d.phonetic))}:</div>
        <div class="serieslist">${list.map((x) => `<a class="sx" href="${hashFor.char(x)}" title="${esc(G[x] ? G[x].gloss : '')}"><span class="cjk">${esc(x)}</span><span class="small">${esc(pinyinOf(x))}</span></a>`).join('')}</div></div>`;
    };
    host.innerHTML = `<h2>Character breakdown</h2>
      <div class="bdcols">${withData.map((f) => {
        const d = D.map.get(f);
        return `<div class="bdcol">
          ${withData.length > 1 ? `<div class="bdhead"><span class="cjk">${esc(f)}</span> <span class="sctag">${scLabel(f)}</span></div>` : ''}
          <div class="bdsum">${summary(f)}${d.radical ? ` Radical <span class="cjk">${esc(d.radical)}</span>${pinyinOf(d.radical) ? ' ' + esc(pinyinOf(d.radical)) : ''}.` : ''}</div>
          ${hasParts(d, f) ? `<div class="tree">${treeHtml(f, 1, new Set([f]))}</div>` : ''}
          ${series(f)}
        </div>`;
      }).join('')}</div>
      <div class="muted small bdsrc">Breakdown data: <a href="https://github.com/skishore/makemeahanzi" target="_blank" rel="noopener">Make Me a Hanzi</a> (LGPL-3.0). Pinyin and glosses of the parts: CC-CEDICT.</div>`;
    host.querySelectorAll('a.cg, a.sx').forEach((a) => a.addEventListener('click', () => { state.lastChar = null; }));
  }

  // ───────────── Key words (HSK) ─────────────
  function hskSwitch() {
    const opts = [['w', '2026', 'HSK 3.0, 2026 syllabus (current): levels 1–6 and 7–9'], ['n', '2021', 'HSK 3.0, 2021 syllabus: levels 1–6 and 7–9'], ['o', '2.0', 'HSK 2.0 (classic): levels 1–6']];
    return `<span class="hsksw" role="group" aria-label="HSK syllabus"><span class="hsklbl">HSK</span>${opts.map(([k, label, title]) => `<button type="button" data-hsk="${k}" aria-pressed="${state.hsk === k}" title="${title}">${label}</button>`).join('')}</span>`;
  }
  function wireHskSwitch(root) {
    root.querySelectorAll('[data-hsk]').forEach((b) => b.onclick = () => {
      if (state.hsk === b.dataset.hsk) return;
      state.hsk = b.dataset.hsk; store.set('hskStd', state.hsk);
      const y = window.scrollY; route().then(() => window.scrollTo(0, y));
    });
  }
  /** HSK words containing the character, one per displayed headword, best level/rank kept. */
  function keyWords(c, data) {
    const best = new Map();
    const consider = (w, self) => {
      const v = lvOf(w.lv);
      if (v == null) return;
      const hw = state.sc === 't' ? w.t : w.s;
      const cur = best.get(hw);
      if (!cur || v < cur.v || (v === cur.v && (w.fr ?? 1e9) < (cur.w.fr ?? 1e9))) best.set(hw, { hw, v, w, self });
    };
    for (const w of data.head.concat(data.within, data.extra || [])) consider(w, false);
    for (const r of data.readings) for (const e of r.entries) consider(e, true);
    return Array.from(best.values()).sort((a, b) => a.v - b.v || (a.w.fr ?? 1e9) - (b.w.fr ?? 1e9) || (a.w.p < b.w.p ? -1 : 1));
  }
  function keyLevelLine(c, data) {
    if (!hasLevels()) return '';
    const kw = keyWords(c, data);
    if (!kw.length) return `<div class="muted small">Not used in any ${hskName()} word.</div>`;
    return `<div class="small"><span class="lvtag">HSK ${lvText(kw[0].v)}</span> <span class="muted">first appears at ${hskName()} level ${lvText(kw[0].v)}${kw[0].self ? ' (as a word by itself)' : ' in <span class="cjk">' + esc(kw[0].hw) + '</span>'} · ${kw.length} ${hskName()} word${kw.length > 1 ? 's' : ''}</span></div>`;
  }
  function keyWordsAside(c, data) {
    if (!hasLevels()) return '';
    const kw = keyWords(c, data);
    const groups = new Map();
    for (const k of kw) { if (!groups.has(k.v)) groups.set(k.v, []); groups.get(k.v).push(k); }
    const linkChars = (hw) => Array.from(hw).map((ch) => (ch === c || state.linked.has(ch) ? `<span class="me">${esc(ch)}</span>` : core.CJK_RE.test(ch) ? `<a href="${hashFor.char(ch)}" title="Open ${esc(ch)}">${esc(ch)}</a>` : esc(ch))).join('');
    return `<aside class="keywords" aria-label="Key words">
      <div class="kwhead"><h2>Key words</h2>${hskSwitch()}</div>
      <div class="muted small kwintro">${kw.length ? `${kw.length} ${hskName()} word${kw.length > 1 ? 's' : ''} with <span class="cjk">${esc(c)}</span>, by level, most common first. Tap a character to open it.` : `No ${hskName()} words contain <span class="cjk">${esc(c)}</span>.`}</div>
      ${Array.from(groups.entries()).map(([v, list]) => `
        <div class="kwgroup"><div class="kwlv">${hskName()} · level ${lvText(v)}</div>
          ${list.map((k) => `<div class="kw">
            <span class="kwhw cjk" lang="${langAttr()}">${linkChars(k.hw)}</span>
            <a class="kwpy" href="${Array.from(k.hw).length === 1 ? hashFor.char(k.hw) : hashFor.q(k.hw)}" title="Open the full entry">${esc(k.w.pm || core.markPinyin(k.w.p))}</a>
            <div class="kwgl" title="${esc((k.w.defs && k.w.defs[0]) || '')}">${esc((k.w.defs && k.w.defs[0]) || '')}</div>
          </div>`).join('')}
        </div>`).join('')}
    </aside>`;
  }

  function wordSection(which, title, c, data, open, suffix) {
    const list = data[which];
    return `
      <details class="words" id="sec-${which}" ${open && list.length ? 'open' : ''}>
        <summary><h2>${title} <span class="cjk">${esc(c)}</span>${suffix ? ' ' + suffix : ''}</h2><span class="muted small">${fmt(countGroups(list))} headword${countGroups(list) === 1 ? '' : 's'}${list.length !== countGroups(list) ? ', ' + fmt(list.length) + ' entries' : ''}</span></summary>
        <div class="tools" id="tools-${which}"></div>
        <div class="wordlist" id="list-${which}"></div>
      </details>`;
  }
  function countGroups(list) {
    const s = new Set();
    for (const w of list) s.add(state.sc === 't' ? w.t : w.s);
    return s.size;
  }

  const PAGE = 120;
  function wireWordSection(which, c, list) {
    const tools = $('#tools-' + which), host = $('#list-' + which);
    if (!host) return;
    const det = $('#sec-' + which);
    let filter = null, hskOnly = false;
    let shown = PAGE;
    // Reading-of-this-character chips (only if the words use more than one reading).
    const counts = new Map();
    for (const w of list) counts.set(w.r, (counts.get(w.r) || 0) + 1);
    const readings = Array.from(counts.keys()).filter((r) => r);
    readings.sort((a, b) => core.compareSyllables(a.replace(/\d$/, ''), b.replace(/\d$/, '')) || a.slice(-1) - b.slice(-1));
    const draw = () => {
      let items = filter == null ? list : list.filter((w) => (filter === '?' ? !w.r : w.r === filter));
      if (hskOnly) items = items.filter((w) => lvOf(w.lv) != null);
      if (state.order === 'freq' && (state.summary.hasFreq || hasLevels())) {
        items = items.slice().sort((a, b) => (a.fr ?? Infinity) - (b.fr ?? Infinity) || (b.f ?? -Infinity) - (a.f ?? -Infinity));
      }
      const groups = groupWords(items);
      host.innerHTML = groups.length ? groups.slice(0, shown).map((g) => wordRow(g, c)).join('') : '<div class="empty">None in this file.</div>';
      if (groups.length > shown) {
        const more = document.createElement('div');
        more.className = 'more';
        more.innerHTML = `<button class="btn" type="button">Show ${fmt(Math.min(PAGE * 2, groups.length - shown))} more <span class="muted">(${fmt(shown)} of ${fmt(groups.length)})</span></button>`;
        more.firstChild.onclick = () => { shown += PAGE * 2; draw(); };
        host.appendChild(more);
      }
    };
    let html = '';
    if (readings.length > 1 || (readings.length && counts.has(null))) {
      html += `<span class="muted small">Reading of <span class="cjk">${esc(c)}</span>:</span>`;
      html += `<button type="button" class="chip" data-r="" aria-pressed="true">All<span class="n">${fmt(list.length)}</span></button>`;
      html += readings.map((r) => `<button type="button" class="chip" data-r="${esc(r)}" aria-pressed="false">${esc(core.markPinyin(r))}<span class="n">${fmt(counts.get(r))}</span></button>`).join('');
      if (counts.has(null)) html += `<button type="button" class="chip" data-r="?" aria-pressed="false" title="Pinyin could not be aligned one-to-one with the characters">unaligned<span class="n">${fmt(counts.get(null))}</span></button>`;
    }
    const nHsk = list.filter((w) => lvOf(w.lv) != null).length;
    if (hasLevels() && nHsk) html += `<button type="button" class="chip" data-hskonly aria-pressed="false" title="Only words in the ${hskName()} lists">${hskName()} words only<span class="n">${fmt(nHsk)}</span></button>`;
    if (state.summary.hasFreq || hasLevels()) {
      const how = state.summary.hasFreq ? 'the “' + esc(state.summary.freqColumn) + '” column of your CSV' : 'HSK words by frequency rank (SUBTLEX-CH, via the HSK list), then the rest by pinyin';
      html += `<span class="muted small" style="margin-left:auto">Order:</span>
        <button type="button" class="chip" data-order="pinyin" aria-pressed="${state.order !== 'freq'}">Pinyin</button>
        <button type="button" class="chip" data-order="freq" aria-pressed="${state.order === 'freq'}" title="Uses ${how}">Common first</button>`;
    }
    tools.innerHTML = html;
    if (!html) tools.style.display = 'none';
    tools.querySelectorAll('[data-r]').forEach((b) => b.onclick = () => {
      filter = b.dataset.r || null; shown = PAGE;
      tools.querySelectorAll('[data-r]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      draw();
    });
    tools.querySelectorAll('[data-hskonly]').forEach((b) => b.onclick = () => {
      hskOnly = !hskOnly; shown = PAGE; b.setAttribute('aria-pressed', String(hskOnly)); draw();
    });
    tools.querySelectorAll('[data-order]').forEach((b) => b.onclick = () => {
      state.order = b.dataset.order; store.set('order', state.order);
      tools.querySelectorAll('[data-order]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      draw();
    });
    // Render lazily: only when the section is (or becomes) open.
    let drawn = false;
    const ensure = () => { if (det.open && !drawn) { drawn = true; draw(); } };
    det.addEventListener('toggle', ensure);
    ensure();
  }

  /** Group entries sharing a displayed headword so duplicate headwords with
   *  different readings (or different other-script forms) sit together. */
  function groupWords(items) {
    const map = new Map();
    for (const w of items) {
      const hw = state.sc === 't' ? w.t : w.s;
      let g = map.get(hw);
      if (!g) { g = { hw, items: [] }; map.set(hw, g); }
      g.items.push(w);
    }
    return Array.from(map.values());
  }

  function wordRow(g, c) {
    const hwHtml = c ? Array.from(g.hw).map((ch) => (ch === c || state.linked.has(ch) ? `<mark>${esc(ch)}</mark>` : esc(ch))).join('') : esc(g.hw);
    const link = Array.from(g.hw).length === 1 ? hashFor.char(g.hw) : hashFor.q(g.hw);
    return `<div class="w">
      <a class="hw" href="${link}" lang="${langAttr()}">${hwHtml}</a>
      <div class="senses">${g.items.map((w) => {
        const alt = state.sc === 't' ? w.s : w.t;
        return `<div class="sense">
          <span class="py" title="${esc(w.p)}">${esc(w.pm)}</span>${lvOf(w.lv) != null ? `<span class="lvtag" title="${hskName()} level ${lvText(lvOf(w.lv))}">HSK ${lvText(lvOf(w.lv))}</span>` : ''}${alt !== g.hw ? `<span class="alt" lang="${state.sc === 't' ? 'zh-Hans' : 'zh-Hant'}" title="${state.sc === 't' ? 'Simplified' : 'Traditional'}">${esc(alt)}</span>` : ''}${g.items.length > 1 && c && w.r ? `<span class="rd" title="Reading of ${esc(c)} in this word">${esc(c)} ${esc(core.markPinyin(w.r))}</span>` : ''}
          <div class="ds">${w.defs.map(renderDef).join('<span class="s">/</span>')}</div>
        </div>`;
      }).join('')}</div>
    </div>`;
  }

  // ───────────── Search ─────────────
  $('#searchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = qInput.value.trim();
    if (q) go(hashFor.q(q));
  });
  async function renderSearch(q, token) {
    if (qInput.value.trim() !== q) qInput.value = q;
    const res = await call('search', { q, sc: state.sc });
    if (token !== routeToken) return;
    // Direct hits replace the search entry in history, so Back skips it.
    if (res.kind === 'char') { history.replaceState(null, '', hashFor.char(res.c)); return route(); }
    if (res.kind === 'syllable') { history.replaceState(null, '', hashFor.syl(res.base, res.tone)); return route(); }
    setCrumbs([{ label: 'Index', href: '#/' }, { label: 'Search: ' + q }]);
    if (res.kind === 'none' || res.kind === 'empty') {
      view.innerHTML = `<h1>No results for “${esc(q)}”</h1>
        <p class="muted">Search accepts characters (茶, 茶叶) or pinyin with tone numbers or marks: <code>cha2</code>, <code>chá</code>, <code>lv4</code>, <code>zhong1guo2</code>, <code>zhōngguó</code>, or toneless <code>zhongguo</code>.</p>`;
      return;
    }
    if (res.kind === 'pinyin') {
      view.innerHTML = `<h1>${esc(res.parsed)}</h1><div class="muted small">${fmt(res.results.length)}${res.results.length >= 500 ? '+' : ''} entries with this pinyin</div>
        <div class="wordlist" style="margin-left:0">${groupWords(res.results).map((g) => wordRow(g, null)).join('')}</div>`;
      return;
    }
    // words
    const sect = (title, list, total, open) => `
      <details class="words" ${open ? 'open' : ''}><summary><h2>${title}</h2><span class="muted small">${fmt(total)}${total > list.length ? ' (first ' + fmt(list.length) + ' shown)' : ''}</span></summary>
      <div class="wordlist">${list.length ? groupWords(list).map((g) => wordRow(g, null)).join('') : '<div class="empty">None.</div>'}</div></details>`;
    view.innerHTML = `<h1 class="cjk">${esc(res.q)}</h1>
      ${res.exact.length ? `<div class="wordlist" style="margin-left:0">${groupWords(res.exact).map((g) => wordRow(g, null)).join('')}</div>` : '<p class="muted">No entry for this exact headword.</p>'}
      <div class="muted small" style="margin-top:8px">Characters: ${Array.from(res.q).map((ch) => `<a class="cjk" style="font-size:20px;margin-right:6px" href="${hashFor.char(ch)}">${esc(ch)}</a>`).join('')}</div>
      ${sect('Words beginning with <span class="cjk">' + esc(res.q) + '</span>', res.begins, res.beginsTotal, true)}
      ${sect('Words containing <span class="cjk">' + esc(res.q) + '</span>', res.contains, res.containsTotal, false)}`;
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement !== qInput && !e.metaKey && !e.ctrlKey && !qInput.disabled && !dlg.open) { e.preventDefault(); qInput.focus(); qInput.select(); }
    else if (e.key === 'Escape' && document.activeElement === qInput) qInput.blur();
  });

  // ───────────── Script toggle ─────────────
  function setScript(sc, rerender = true) {
    state.sc = sc; store.set('sc', sc);
    document.body.dataset.sc = sc;
    document.querySelectorAll('.seg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.sc === sc)));
    if (rerender && state.summary) {
      // A character page is keyed by its form; switch to the corresponding form.
      const r = parseHash();
      if (r.kind === 'c') {
        const f = state.flipped;
        (f && f.to === r.a && f.sc === sc ? Promise.resolve(f.from) : call('counterpart', { c: r.a, to: sc })).then((form) => {
          if (form !== r.a) {
            state.flipped = { from: r.a, to: form, sc: sc === 't' ? 's' : 't' };
            history.replaceState(null, '', hashFor.char(form, r.params.get('from')));
          }
          route();
        });
      } else route();
    }
  }
  document.querySelectorAll('.seg button').forEach((b) => { b.onclick = () => setScript(b.dataset.sc); });

  // ───────────── Data / about dialog ─────────────
  function openDataDialog() {
    const s = state.summary;
    const meta = (s && s.meta) || {};
    dlg.innerHTML = `
      <h2 id="dataDlgTitle">Dictionary data</h2>
      ${s ? `<dl>
        <dt>File</dt><dd>${esc(s.fileName)} (${mb(s.fileSize)})</dd>
        <dt>Format</dt><dd>${s.format === 'csv' ? 'CSV' : 'CC-CEDICT text'}</dd>
        <dt>Entries</dt><dd>${fmt(s.entries)}${meta.entries ? (+meta.entries === s.entries ? ' (matches the header)' : ' — header says ' + fmt(+meta.entries)) : ''}</dd>
        ${meta.date ? `<dt>Release</dt><dd>${esc(meta.date)}</dd>` : ''}
        ${meta.publisher ? `<dt>Publisher</dt><dd>${esc(meta.publisher)}</dd>` : ''}
        ${meta.license ? `<dt>Licence</dt><dd><a href="${esc(meta.license)}" target="_blank" rel="noopener">${esc(meta.license)}</a></dd>` : ''}
        <dt>Syllables</dt><dd>${fmt(s.syllables)} (from ${fmt(s.singleReadings)} single-character readings)</dd>
        <dt>Ordering</dt><dd>${s.hasFreq ? 'Pinyin, or “common first” using the CSV column “' + esc(s.freqColumn) + '”' : 'Pinyin (CC-CEDICT has no frequency field). Characters within a tone: Unicode order, which follows radical and stroke count.'}</dd>
        <dt>Skipped lines</dt><dd>${s.badCount ? fmt(s.badCount) + s.badSamples.map((b) => `<div class="small muted">line ${b.line}: ${esc(b.text)}</div>`).join('') : 'none'}</dd>
        <dt>Load time</dt><dd>${(s.ms / 1000).toFixed(2)} s</dd>
      </dl>` : '<p class="muted">No file loaded.</p>'}
      <p class="small">CC-CEDICT is a community-maintained Chinese–English dictionary published by
        <a href="https://www.mdbg.net/chinese/dictionary?page=cc-cedict" target="_blank" rel="noopener">MDBG</a>, licensed under
        <a href="https://creativecommons.org/licenses/by-sa/4.0/" target="_blank" rel="noopener">CC BY-SA 4.0</a>. It builds on CEDICT © 1997, 1998 Paul Andrew Denisowski.
        Definitions are shown as published. If you share material derived from it, credit CC-CEDICT and use the same licence.</p>
      <p class="small">Character breakdowns (structure, radical, meaning and sound parts) come from
        <a href="https://github.com/skishore/makemeahanzi" target="_blank" rel="noopener">Make Me a Hanzi</a> by Shaunak Kishore,
        <code>dictionary.txt</code>, licensed under the GNU LGPL v3 or later (copy in <code>licenses/</code>); it covers about 9,500 common characters.</p>
      <p class="small">HSK word levels (HSK 3.0 2026 syllabus, HSK 3.0 2021, and HSK 2.0) and frequency ranks come from
        <a href="https://github.com/drkameleon/complete-hsk-vocabulary" target="_blank" rel="noopener">complete-hsk-vocabulary</a> by Yanis Zafirópulos (MIT licence);
        its frequency ranks are derived from the SUBTLEX-CH film-subtitle corpus. ${state.summary && state.summary.hsk ? fmt(state.summary.hsk.matched) + ' HSK words matched to CC-CEDICT entries; ' + fmt(state.summary.hsk.extra) + ' not in CC-CEDICT are shown from the HSK list itself.' : ''}</p>
      <div class="row">
        <button class="btn" type="button" id="dlgForget">Forget saved file</button>
        ${canFetchBundled ? '<button class="btn" type="button" id="dlgBundled">Use included CC-CEDICT</button>' : ''}
        <button class="btn" type="button" id="dlgLoad">Load your own file…</button>
        <button class="btn primary" type="button" id="dlgClose">Close</button>
      </div>`;
    $('#dlgClose').onclick = () => dlg.close();
    $('#dlgLoad').onclick = () => fileInput.click();
    if ($('#dlgBundled')) $('#dlgBundled').onclick = () => { dlg.close(); idb.clear().catch(() => {}); loadBundled(); };
    $('#dlgForget').onclick = () => idb.clear().then(() => toast('Saved file removed from this browser.')).catch(() => toast('Nothing saved.'));
    dlg.showModal();
  }
  $('#dataBtn').onclick = openDataDialog;
  $('#aboutLink').onclick = openDataDialog;

  let toastTimer = null;
  function toast(msg) {
    let t = $('.toast');
    if (!t) { t = document.createElement('div'); t.className = 'toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
    t.textContent = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.remove(), 4000);
  }

  // ───────────── Start ─────────────
  setScript(state.sc, false);
  const startDefault = () => (canFetchBundled ? loadBundled() : route());
  idb.load().then((rec) => {
    if (rec && rec.blob && state.remember) loadFile(new File([rec.blob], rec.name), { fromSaved: true });
    else startDefault();
  }).catch(() => startDefault());
})();
