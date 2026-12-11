/*
 * dict-core.js — CC-CEDICT parsing, pinyin handling and indexes.
 *
 * Everything lives inside DictCore() so the same source can be:
 *   - loaded with a <script> tag (helpers used on the main thread),
 *   - turned into a Web Worker from a Blob (works from file:// too),
 *   - required from Node for testing.
 * Keep this function self-contained: no references to outer scope.
 */
function DictCore() {
  'use strict';

  // ───────────────────────── Pinyin ─────────────────────────

  const TONE_MARKS = { 1: '\u0304', 2: '\u0301', 3: '\u030C', 4: '\u0300' };
  const MARK_TO_TONE = { '\u0304': 1, '\u0301': 2, '\u030C': 3, '\u0300': 4 };
  const SYL_RE = /^([A-Za-zÜü:]+?)([1-5])$/;

  /** Parse one CC-CEDICT pinyin token ("Lu:e4", "r5", ",", "A").
   *  Returns {base, tone, cap, raw}; tone is null for non-syllables. */
  function parseToken(raw) {
    const m = SYL_RE.exec(raw);
    if (!m) return { base: null, tone: null, cap: false, raw };
    let letters = m[1];
    const cap = letters[0] !== letters[0].toLowerCase();
    let base = letters.toLowerCase().replace(/u:/g, 'ü').replace(/v/g, 'ü');
    if (!/^[a-zü]+$/.test(base) || base === 'xx') return { base: null, tone: null, cap, raw };
    return { base, tone: +m[2], cap, raw };
  }

  /** Numbered syllable → tone-marked syllable ("lu:e4" → "lüè"). */
  function markSyllable(base, tone, cap) {
    let s = base;
    if (tone >= 1 && tone <= 4) {
      const mark = TONE_MARKS[tone];
      let idx = -1;
      if ((idx = s.indexOf('a')) < 0 && (idx = s.indexOf('e')) < 0) {
        idx = s.indexOf('ou');
        if (idx < 0) {
          for (let i = s.length - 1; i >= 0; i--) if ('aeiouü'.includes(s[i])) { idx = i; break; }
        }
      }
      if (idx < 0 && /^(m|n|ng|hm|hng)$/.test(s)) idx = s[0] === 'h' ? 1 : 0; // syllabic nasals
      if (idx >= 0) s = (s.slice(0, idx + 1) + mark + s.slice(idx + 1)).normalize('NFC');
    }
    if (cap) s = s[0].toUpperCase() + s.slice(1);
    return s;
  }

  /** Whole CC-CEDICT pinyin string → readable marked pinyin.
   *  Syllables are joined (Běijīng) with an apostrophe before a/e/o;
   *  non-syllable tokens (letters, punctuation) are kept apart. */
  function markPinyin(numbered) {
    const toks = numbered.trim().split(/\s+/).filter(Boolean).map(parseToken);
    let out = '';
    let prevSyl = false;
    for (const t of toks) {
      if (t.base) {
        let s = markSyllable(t.base, t.tone, t.cap);
        if (prevSyl && /^[aeoāáǎàēéěèōóǒò]/i.test(s)) s = "'" + s;
        else if (out && !prevSyl) s = ' ' + s;
        out += s;
        prevSyl = true;
      } else {
        const r = t.raw === 'xx5' ? '?' : t.raw.replace(/\d$/, '');
        if (/^[,，·・.。!?！？:：;；]$/.test(r)) out += r;
        else out += (out ? ' ' : '') + r;
        prevSyl = false;
      }
    }
    return out;
  }

  /** Comparison key for a syllable base: primary letters with ü→u,
   *  so the order is lu, lü, luan, lüe, lun, luo (as in Xiandai Hanyu Cidian). */
  function sylPrimary(base) { return base.replace(/ü/g, 'u'); }
  function compareSyllables(a, b) {
    const pa = sylPrimary(a), pb = sylPrimary(b);
    if (pa !== pb) return pa < pb ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0; // u before ü
  }

  /** Sort key for a whole entry's pinyin: syllable-by-syllable, letters then tone. */
  function pinyinSortKey(toks) {
    let primary = '', secondary = '', caps = '';
    for (const t of toks) {
      if (t.base) {
        primary += sylPrimary(t.base) + t.tone + ' ';
        secondary += t.base.includes('ü') ? '1' : '0';
        caps += t.cap ? '1' : '0';
      } else {
        primary += '~' + t.raw.toLowerCase() + ' ';
      }
    }
    return primary + '\u0001' + secondary + '\u0001' + caps;
  }

  /** Normalise user-typed pinyin into syllables: accepts "cha2", "chá", "lv4",
   *  "lu:4", "lü", "zhong1guo2", "zhōngguó", "zhong guo".
   *  `known` is a Set of valid bases used to segment unspaced input.
   *  Returns [{base, tone|null}] or null if it cannot be parsed. */
  function parseQueryPinyin(input, known) {
    let s = input.trim().normalize('NFD').toLowerCase();
    if (!s) return null;
    s = s.replace(/u:/g, 'ü').replace(/u\u0308/g, 'ü').replace(/v/g, 'ü');
    // Split into chunks at spaces/apostrophes/digits; remember which letter
    // (index within the chunk) each tone mark sits on.
    const parts = [];
    let chunk = '', chunkMarks = {};
    const pushChunk = (tone) => {
      if (chunk) parts.push({ text: chunk, tone: tone || null, marks: chunkMarks });
      chunk = ''; chunkMarks = {};
    };
    for (const ch of s) {
      if (MARK_TO_TONE[ch]) { if (chunk) chunkMarks[chunk.length - 1] = MARK_TO_TONE[ch]; continue; }
      if (/[1-5]/.test(ch)) { pushChunk(+ch); continue; }
      if (/[\s'’\-]/.test(ch)) { pushChunk(null); continue; }
      if (!/[a-zü]/.test(ch)) return null;
      chunk += ch;
    }
    pushChunk(null);
    const out = [];
    for (const p of parts) {
      const segs = segment(p.text, known);
      if (!segs) return null;
      // assign tones: marks fall inside a segment; an explicit trailing digit
      // applies to the last segment of the chunk.
      let pos = 0;
      segs.forEach((base, i) => {
        let tone = null;
        for (let k = pos; k < pos + base.length; k++) if (p.marks[k]) tone = p.marks[k];
        if (i === segs.length - 1 && p.tone) tone = p.tone;
        pos += base.length;
        out.push({ base, tone });
      });
    }
    return out.length ? out : null;
  }

  /** Split toneless letters into known syllables (longest match, backtracking). */
  function segment(text, known) {
    if (!known || known.has(text)) return [text];
    const memo = new Map();
    const go = (i) => {
      if (i === text.length) return [];
      if (memo.has(i)) return memo.get(i);
      let res = null;
      for (let j = Math.min(text.length, i + 6); j > i; j--) {
        const piece = text.slice(i, j);
        if (known.has(piece)) {
          const rest = go(j);
          if (rest) { res = [piece].concat(rest); break; }
        }
      }
      memo.set(i, res);
      return res;
    };
    return go(0);
  }

  // ───────────────────────── Parsing ─────────────────────────

  const LINE_RE = /^(\S+) (\S+) \[([^\]]*)\] \/(.*)\/\s*$/;

  function makeEntry(id, trad, simp, pinyin, defs, freq) {
    const toks = pinyin.trim().split(/\s+/).filter(Boolean).map(parseToken);
    const tc = Array.from(trad), sc = Array.from(simp);
    return {
      id, t: trad, s: simp, p: pinyin.trim(), defs,
      tc, sc, toks,
      aligned: toks.length === tc.length && toks.length === sc.length,
      key: pinyinSortKey(toks),
      f: freq == null ? null : freq,
    };
  }

  /** Parse CC-CEDICT .txt/.u8 text. onProgress(lineIndex, totalLines). */
  function parseCedictText(text, onProgress) {
    const lines = text.split(/\r?\n/);
    const meta = {};
    const entries = [];
    const bad = [];
    let comments = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (i % 5000 === 0 && onProgress) onProgress(i, lines.length);
      if (!line.trim()) continue;
      if (line[0] === '#') {
        comments++;
        const m = /^#!\s*([\w-]+)\s*=\s*(.*)$/.exec(line);
        if (m) meta[m[1]] = m[2].trim();
        continue;
      }
      const m = LINE_RE.exec(line.replace(/^\uFEFF/, ''));
      if (!m) { bad.push({ line: i + 1, text: line.slice(0, 120) }); continue; }
      const defs = m[4].split('/').filter((d) => d.length);
      entries.push(makeEntry(entries.length, m[1], m[2], m[3], defs, null));
    }
    return { format: 'cedict', meta, entries, bad, comments };
  }

  /** Minimal RFC-4180 CSV/TSV parser (quoted fields, doubled quotes, newlines). */
  function parseDelimited(text, delim) {
    const rows = [];
    let row = [], field = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
        else field += c;
      } else if (c === '"' && field === '') q = true;
      else if (c === delim) { row.push(field); field = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(field); rows.push(row); row = []; field = '';
      } else field += c;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  /** Convert marked, space-separated pinyin ("zhōng guó") to numbered. */
  function markedToNumbered(str) {
    return str.trim().split(/\s+/).map((w) => {
      const nfd = w.normalize('NFD');
      let tone = 5, letters = '';
      for (const ch of nfd) {
        if (MARK_TO_TONE[ch]) tone = MARK_TO_TONE[ch];
        else if (ch === '\u0308') letters += ':';
        else letters += ch;
      }
      return /^[A-Za-z:]+$/.test(letters) ? letters + tone : w;
    }).join(' ');
  }

  const HEADER_ALIASES = {
    trad: /^(traditional|trad|繁體|繁体|t)$/i,
    simp: /^(simplified|simp|简体|簡體|s)$/i,
    pinyinNum: /^(pinyin ?numbered|pinyin_?num(bered)?|numbered ?pinyin|pinyin ?\(numbered\))$/i,
    pinyin: /^(pinyin|reading|拼音)$/i,
    defs: /^(english|definitions?|meanings?|gloss|english definitions?|translation)$/i,
    freqHigh: /^(freq|frequency|count|occurrences|word ?frequency)$/i,
    freqRank: /^(rank|frequency ?rank|freq ?rank)$/i,
  };

  function parseCsvText(text, onProgress) {
    text = text.replace(/^\uFEFF/, '');
    const firstLine = text.slice(0, text.indexOf('\n') >>> 0);
    const delim = (firstLine.match(/\t/g) || []).length > (firstLine.match(/,/g) || []).length ? '\t' : ',';
    const rows = parseDelimited(text, delim);
    if (!rows.length) throw new Error('The CSV file is empty.');
    const header = rows[0].map((h) => h.trim());
    const col = {};
    header.forEach((h, i) => {
      for (const k in HEADER_ALIASES) if (col[k] == null && HEADER_ALIASES[k].test(h)) col[k] = i;
    });
    const missing = [];
    if (col.trad == null) missing.push('Traditional');
    if (col.simp == null) missing.push('Simplified');
    if (col.pinyinNum == null && col.pinyin == null) missing.push('Pinyin');
    if (col.defs == null) missing.push('English/Definitions');
    if (missing.length) {
      throw new Error('CSV header is missing column(s): ' + missing.join(', ') +
        '. Found: ' + header.join(', ') + '. Expected headers like Traditional, Simplified, Pinyin, English.');
    }
    const freqCol = col.freqHigh != null ? col.freqHigh : col.freqRank;
    const freqKind = col.freqHigh != null ? 'high' : col.freqRank != null ? 'rank' : null;
    const entries = [], bad = [];
    for (let r = 1; r < rows.length; r++) {
      if (r % 5000 === 0 && onProgress) onProgress(r, rows.length);
      const row = rows[r];
      if (row.length === 1 && row[0].trim() === '') continue;
      const trad = (row[col.trad] || '').trim(), simp = (row[col.simp] || '').trim();
      let py = col.pinyinNum != null ? (row[col.pinyinNum] || '').trim() : '';
      if (!py && col.pinyin != null) {
        py = (row[col.pinyin] || '').trim();
        if (!/[1-5](\s|$)/.test(py)) py = markedToNumbered(py);
      }
      let defsRaw = (row[col.defs] || '').trim();
      if (!trad || !simp || !py || !defsRaw) { bad.push({ line: r + 1, text: row.join(delim).slice(0, 120) }); continue; }
      defsRaw = defsRaw.replace(/^\/|\/$/g, '');
      const defs = defsRaw.split('/').filter((d) => d.length);
      let f = null;
      if (freqCol != null) {
        const n = parseFloat(row[freqCol]);
        if (isFinite(n)) f = freqKind === 'rank' ? -n : n; // higher = more common
      }
      entries.push(makeEntry(entries.length, trad, simp, py, defs, f));
    }
    return { format: 'csv', meta: {}, entries, bad, comments: 0,
             freqColumn: freqCol != null ? header[freqCol] : null };
  }

  // ───────────────────────── Archives ─────────────────────────

  /** Unpack a .gz or the first CC-CEDICT member of a .zip using DecompressionStream. */
  async function unpackBytes(bytes, name) {
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
      if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot open .gz files. Please decompress the file first.');
      return { bytes: await inflate(bytes, 'gzip'), name: name.replace(/\.gz$/i, '') };
    }
    if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
      if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot open .zip files. Please unzip the file first.');
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      let eocd = -1;
      for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
        if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
      }
      if (eocd < 0) throw new Error('This .zip file looks damaged (no central directory).');
      const count = dv.getUint16(eocd + 10, true);
      let p = dv.getUint32(eocd + 16, true);
      const members = [];
      for (let k = 0; k < count; k++) {
        if (dv.getUint32(p, true) !== 0x02014b50) break;
        const method = dv.getUint16(p + 10, true);
        const csize = dv.getUint32(p + 20, true);
        const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
        const off = dv.getUint32(p + 42, true);
        const fname = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nlen));
        members.push({ method, csize, off, fname });
        p += 46 + nlen + xlen + clen;
      }
      const pick = members.find((m) => /cedict.*\.(u8|txt)$/i.test(m.fname)) ||
                   members.find((m) => /\.(u8|txt|csv|tsv)$/i.test(m.fname));
      if (!pick) throw new Error('No CC-CEDICT text file found inside the .zip (contains: ' + members.map((m) => m.fname).join(', ') + ').');
      const lnlen = dv.getUint16(pick.off + 26, true), lxlen = dv.getUint16(pick.off + 28, true);
      const start = pick.off + 30 + lnlen + lxlen;
      const data = bytes.subarray(start, start + pick.csize);
      if (pick.method === 0) return { bytes: data, name: pick.fname };
      if (pick.method !== 8) throw new Error('Unsupported .zip compression method ' + pick.method + '. Please unzip the file first.');
      return { bytes: await inflate(data, 'deflate-raw'), name: pick.fname };
    }
    return { bytes, name };
  }

  async function inflate(bytes, format) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  // ───────────────────────── Store & indexes ─────────────────────────

  const CJK_RE = /[\u2E80-\u2FDF\u3005\u3007\u3021-\u3029\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]|[\uD840-\uD87F][\uDC00-\uDFFF]/;

  function cmpEntries(a, b) {
    if (a.key !== b.key) return a.key < b.key ? -1 : 1;
    if (a.tc.length !== b.tc.length) return a.tc.length - b.tc.length;
    return a.t < b.t ? -1 : a.t > b.t ? 1 : a.id - b.id;
  }

  function cpCompare(a, b) { return a.codePointAt(0) - b.codePointAt(0) || (a < b ? -1 : a > b ? 1 : 0); }

  class Store {
    constructor(parsed) {
      this.parsed = parsed;
      this.entries = parsed.entries;
      this.hasFreq = this.entries.some((e) => e.f != null);
    }

    build(onProgress) {
      const E = this.entries;
      // Sort once by pinyin; every list derived below inherits that order.
      this.sorted = E.slice().sort(cmpEntries);
      this.rank = new Int32Array(E.length);
      this.sorted.forEach((e, i) => { this.rank[e.id] = i; });

      this.syllables = new Map();          // base → {1..5: Set(entryId)}
      this.single = { t: new Map(), s: new Map() };   // char → [ids] (single-character entries)
      this.head = { t: new Map(), s: new Map() };     // char → [ids] words beginning with char
      this.within = { t: new Map(), s: new Map() };   // char → [ids] words containing char later
      this.byHead = { t: new Map(), s: new Map() };   // headword → [ids]
      this.knownBases = new Set();

      const push = (m, k, v) => { const a = m.get(k); if (a) a.push(v); else m.set(k, [v]); };

      for (let i = 0; i < this.sorted.length; i++) {
        if (i % 10000 === 0 && onProgress) onProgress(i, this.sorted.length);
        const e = this.sorted[i];
        for (const tk of e.toks) if (tk.base) this.knownBases.add(tk.base);
        for (const sc of ['t', 's']) {
          const chars = sc === 't' ? e.tc : e.sc;
          push(this.byHead[sc], sc === 't' ? e.t : e.s, e.id);
          if (chars.length === 1) {
            push(this.single[sc], chars[0], e.id);
          } else if (chars.length > 1) {
            push(this.head[sc], chars[0], e.id);
            const seen = new Set([chars[0]]);
            for (let k = 1; k < chars.length; k++) {
              const c = chars[k];
              if (seen.has(c) || !CJK_RE.test(c)) continue;
              seen.add(c);
              push(this.within[sc], c, e.id);
            }
          }
        }
        // Syllable index: single characters with exactly one valid syllable.
        if (e.tc.length === 1 && e.sc.length === 1 && e.toks.length === 1 && e.toks[0].base && CJK_RE.test(e.s + e.t)) {
          const { base, tone } = e.toks[0];
          let g = this.syllables.get(base);
          if (!g) { g = { 1: [], 2: [], 3: [], 4: [], 5: [] }; this.syllables.set(base, g); }
          g[tone].push(e.id);
        }
      }
      if (onProgress) onProgress(this.sorted.length, this.sorted.length);
      this.sylList = Array.from(this.syllables.keys()).sort(compareSyllables);
    }

    /** Attach HSK levels {o: HSK 2.0, n: HSK 3.0 (2021), w: HSK 3.0 (2026)} and frequency ranks to matching entries. */
    applyLevels(tsv) {
      const norm = (p) => p.toLowerCase().replace(/ü/g, 'u:').replace(/v/g, 'u:').replace(/\s+/g, '');
      const strip = (p) => p.replace(/\d/g, '');
      const KEYS = ['o', 'n', 'w']; // HSK 2.0, HSK 3.0 (2021), HSK 3.0 (2026 syllabus)
      const minLv = (a, b) => {
        if (!a) return Object.assign({}, b);
        const out = {};
        for (const k of KEYS) out[k] = a[k] == null ? b[k] : b[k] == null ? a[k] : Math.min(a[k], b[k]);
        return out;
      };
      this.hsk = true;
      this.hskExtra = [];
      this.readingLv = new Map();
      let matched = 0, toneless = 0;
      for (const line of tsv.split('\n')) {
        if (!line) continue;
        const [simp, trads, nums, o, n, w, fr, mean] = line.split('\t');
        const lv = { o: o ? +o : null, n: n ? +n : null, w: w ? +w : null };
        const rank = fr ? +fr : null;
        const want = nums.split('|').map(norm);
        const cands = (this.byHead.s.get(simp) || []).map((id) => this.entries[id]);
        let hits = cands.filter((e) => want.includes(norm(e.p)));
        if (!hits.length) { hits = cands.filter((e) => want.map(strip).includes(strip(norm(e.p)))); if (hits.length) toneless++; }
        // The list gives every reading of a polyphonic character; ignore surname-only and
        // variant-only readings when a proper reading is also present (查: chá, not Zhā / zhā "variant of 楂").
        const minor = (e) => e.toks.some((t) => t.cap) || e.defs.every((d) => /^(surname |(old |archaic |ancient |unofficial )?variant of |see )/i.test(d));
        if (hits.length > 1 && hits.some((e) => !minor(e))) hits = hits.filter((e) => !minor(e));
        if (hits.length) {
          matched++;
          for (const e of hits) { e.lv = minLv(e.lv, lv); if (rank != null) e.fr = e.fr == null ? rank : Math.min(e.fr, rank); }
        } else {
          const p0 = nums.split('|')[0];
          this.hskExtra.push({ id: -1 - this.hskExtra.length, s: simp, t: trads.split('|')[0], p: p0, pm: markPinyin(p0), defs: mean ? [mean] : [], lv, fr: rank, r: null, extra: true });
        }
      }
      // Level of each character *reading*, from the aligned words that use it.
      for (const e of this.entries) {
        if (!e.lv || !e.aligned) continue;
        e.toks.forEach((tk, i) => {
          if (!tk.base) return;
          for (const ch of new Set([e.sc[i], e.tc[i]])) {
            const k = ch + '|' + tk.base + tk.tone;
            this.readingLv.set(k, minLv(this.readingLv.get(k), e.lv));
          }
        });
      }
      return { matched, toneless, extra: this.hskExtra.length };
    }

    entryOut(e, sc, ch, linked) {
      const chars = sc === 't' ? e.tc : e.sc;
      let r = null;
      if (ch && e.aligned) {
        const i = chars.findIndex((x, k) => x === ch || (linked && linked.has(x) && e.sc[k] === ch));
        const tk = i >= 0 ? e.toks[i] : null;
        if (tk && tk.base) r = tk.base + tk.tone;
      }
      return { id: e.id, t: e.t, s: e.s, p: e.p, pm: markPinyin(e.p), defs: e.defs, r, f: e.f, lv: e.lv || null, fr: e.fr == null ? null : e.fr };
    }

    summary() {
      const p = this.parsed;
      let singles = 0;
      for (const g of this.syllables.values()) for (const t in g) singles += g[t].length;
      return {
        format: p.format, meta: p.meta, entries: this.entries.length,
        badCount: p.bad.length, badSamples: p.bad.slice(0, 5),
        syllables: this.sylList.length, singleReadings: singles,
        hasFreq: this.hasFreq, freqColumn: p.freqColumn || null, hsk: this.hskInfo || null,
        knownBases: Array.from(this.knownBases),
      };
    }

    /** Syllable index: [{base, count, tones:[n1..n5]}] with counts of distinct display characters. */
    index(sc) {
      return this.sylList.map((base) => {
        const g = this.syllables.get(base);
        const tones = [1, 2, 3, 4, 5].map((t) => this.distinctChars(g[t], sc).length);
        const all = new Set();
        for (let t = 1; t <= 5; t++) for (const id of g[t]) all.add(sc === 't' ? this.entries[id].t : this.entries[id].s);
        return { base, count: all.size, tones };
      });
    }

    distinctChars(ids, sc) {
      const seen = new Map();
      for (const id of ids) {
        const e = this.entries[id];
        const c = sc === 't' ? e.t : e.s;
        if (!seen.has(c)) seen.set(c, e);
      }
      return Array.from(seen.entries()).sort((a, b) => cpCompare(a[0], b[0]));
    }

    syllable(base, sc) {
      const g = this.syllables.get(base);
      if (!g) return null;
      const i = this.sylList.indexOf(base);
      const groups = [1, 2, 3, 4, 5].map((tone) => ({
        tone,
        label: markSyllable(base, tone, false),
        chars: this.distinctChars(g[tone], sc).map(([c]) => {
          // gloss: first definition of the first entry for this char+reading
          const ids = g[tone].filter((id) => (sc === 't' ? this.entries[id].t : this.entries[id].s) === c);
          ids.sort((a, b) => this.rank[a] - this.rank[b]);
          const e = this.entries[ids[0]];
          const other = new Set(ids.map((id) => (sc === 't' ? this.entries[id].s : this.entries[id].t)));
          other.delete(c);
          return { c, gloss: e.defs[0] || '', other: Array.from(other), lv: this.readingLv ? this.readingLv.get(c + '|' + base + tone) || null : null };
        }),
      }));
      return { base, groups, prev: this.sylList[i - 1] || null, next: this.sylList[i + 1] || null };
    }

    /** Traditional forms whose words belong on the page of `c` in traditional mode. CC-CEDICT lists some
     *  simplified characters as traditional headwords too, either as a mere variant (着 "variant of 著|着")
     *  or as an unrelated rare character (价 beside 價), and files the everyday words under the other form. */
    linkedTraditional(c) {
      const noWords = !this.head.t.has(c) && !this.within.t.has(c);
      const own = (this.single.t.get(c) || []).map((id) => this.entries[id]);
      const out = new Set();
      for (const id of this.single.s.get(c) || []) {
        const t = this.entries[id].t;
        if (t === c) continue;
        if (noWords || own.some((e) => e.defs.some((d) => /variant of /i.test(d) && d.includes(t + '|' + c)))) out.add(t);
      }
      return out;
    }

    /** The form to open when the reader switches a page for `c` to script `to`. */
    counterpart(c, to) {
      const from = to === 't' ? 's' : 't';
      const es = (this.single[from].get(c) || []).map((id) => this.entries[id]);
      const formsOf = (list) => Array.from(new Set(list.map((e) => (to === 't' ? e.t : e.s))));
      const isVariant = (e) => e.defs.every((d) => /^((old|archaic|ancient|unofficial|japanese) )?variant of /i.test(d));
      const proper = es.filter((e) => !isVariant(e));
      const forms = formsOf(proper.length ? proper : es);
      if (!forms.length) return c;
      if (forms.length === 1) return forms[0];
      // Several forms: take the one used in the most HSK words, then in the most words, that correspond to c.
      const score = new Map(forms.map((x) => {
        let hsk = 0, all = 0;
        for (const id of (this.single[to].get(x) || []).concat(this.head[to].get(x) || [], this.within[to].get(x) || [])) {
          const e = this.entries[id];
          if (!e.tc.some((t, i) => (to === 't' ? t === x && e.sc[i] === c : e.sc[i] === x && t === c))) continue;
          all++;
          if (e.lv) hsk++;
        }
        return [x, hsk * 1e6 + all];
      }));
      return forms.sort((a, b) => score.get(b) - score.get(a))[0];
    }

    /** Character page. Falls back to the other script if the char is not found in `sc`. */
    char(c, sc) {
      let used = sc;
      const has = (s) => this.single[s].has(c) || this.head[s].has(c) || this.within[s].has(c);
      if (!has(sc)) { const o = sc === 't' ? 's' : 't'; if (has(o)) used = o; else return null; }
      const linked = used === 't' ? this.linkedTraditional(c) : new Set();
      const idsOf = (name, ok) => {
        const own = this[name][used].get(c) || [];
        if (!linked.size) return own;
        const ids = new Set(own);
        for (const id of this[name].s.get(c) || []) if (ok(this.entries[id])) ids.add(id);
        return Array.from(ids).sort((a, b) => this.rank[a] - this.rank[b]);
      };
      const usesLinked = (e) => e.tc.some((x, i) => linked.has(x) && e.sc[i] === c);
      const singles = idsOf('single', usesLinked).map((id) => this.entries[id]);
      const readings = [];
      const byReading = new Map();
      for (const e of singles) {
        const k = e.toks.map((t) => (t.base ? t.base + t.tone : t.raw)).join(' ').toLowerCase();
        let r = byReading.get(k);
        if (!r) {
          const tk = e.toks.length === 1 && e.toks[0].base ? e.toks[0] : null;
          r = { key: k, pm: markPinyin(e.p.toLowerCase()), base: tk ? tk.base : null, tone: tk ? tk.tone : null, entries: [] };
          byReading.set(k, r); readings.push(r);
        }
        r.entries.push(this.entryOut(e, used));
      }
      const headIds = idsOf('head', usesLinked), inHead = new Set(headIds);
      const out = (id) => this.entryOut(this.entries[id], used, c, linked);
      const head = headIds.map(out);
      const within = idsOf('within', usesLinked).filter((id) => !inHead.has(id)).map(out);
      const extra = (this.hskExtra || []).filter((x) => (used === 't' ? x.t : x.s).includes(c) ||
        (x.s.includes(c) && Array.from(linked).some((l) => x.t.includes(l))));
      // Every other traditional form of the same simplified character (万: 萬), to link to.
      const siblings = used !== 't' ? [] : Array.from(new Set((this.single.s.get(c) || []).map((id) => this.entries[id].t))).filter((t) => t !== c);
      return { c, script: used, linked: Array.from(linked), siblings, fellBack: used !== sc, readings, head, within, extra, hasFreq: this.hasFreq };
    }

    /** Readings and a short gloss for each character (either script), for labelling components. */
    gloss(chars) {
      const out = {};
      for (const c of chars) {
        const ids = new Set([...(this.single.s.get(c) || []), ...(this.single.t.get(c) || [])]);
        if (!ids.size) continue;
        const es = Array.from(ids).sort((a, b) => this.rank[a] - this.rank[b]).map((id) => this.entries[id]);
        const pms = [];
        for (const e of es) { const pm = markPinyin(e.p.toLowerCase()); if (!pms.includes(pm)) pms.push(pm); }
        const first = es.find((e) => e.toks[0] && !e.toks[0].cap) || es[0];
        out[c] = { pm: pms, gloss: first.defs[0] || '' };
      }
      return out;
    }

    /** Search: characters/words or pinyin. */
    search(q, sc) {
      q = q.trim();
      if (!q) return { kind: 'empty' };
      if (CJK_RE.test(q)) {
        const chars = Array.from(q).filter((c) => !/\s/.test(c));
        if (chars.length === 1) {
          const c = chars[0];
          if (this.char(c, sc)) return { kind: 'char', c };
          return { kind: 'none', q };
        }
        const word = chars.join('');
        const seen = new Set();
        const exact = [], begins = [], contains = [];
        for (const s of [sc, sc === 't' ? 's' : 't']) for (const id of this.byHead[s].get(word) || []) if (!seen.has(id)) { seen.add(id); exact.push(id); }
        for (const e of this.sorted) {
          if (seen.has(e.id)) continue;
          const hw = sc === 't' ? e.t : e.s, ow = sc === 't' ? e.s : e.t;
          if (hw.startsWith(word) || ow.startsWith(word)) { begins.push(e.id); seen.add(e.id); }
          else if (hw.includes(word) || ow.includes(word)) { contains.push(e.id); seen.add(e.id); }
        }
        const out = (ids, n) => ids.slice(0, n).map((id) => this.entryOut(this.entries[id], sc));
        return { kind: 'words', q: word, exact: out(exact, 50), begins: out(begins, 300), contains: out(contains, 300),
                 beginsTotal: begins.length, containsTotal: contains.length };
      }
      const syl = parseQueryPinyin(q, this.knownBases);
      if (!syl) return { kind: 'none', q };
      if (syl.length === 1 && this.syllables.has(syl[0].base)) {
        return { kind: 'syllable', base: syl[0].base, tone: syl[0].tone };
      }
      const matches = [];
      for (const e of this.sorted) {
        const toks = e.toks.filter((t) => t.base);
        if (toks.length !== syl.length) continue;
        let ok = true;
        for (let i = 0; i < syl.length && ok; i++) {
          if (toks[i].base !== syl[i].base) ok = false;
          else if (syl[i].tone && toks[i].tone !== syl[i].tone) ok = false;
        }
        if (ok) matches.push(e);
        if (matches.length >= 500) break;
      }
      if (!matches.length) return { kind: 'none', q, parsed: syl };
      return { kind: 'pinyin', q, parsed: syl.map((s) => (s.tone ? markSyllable(s.base, s.tone, false) : s.base)).join(' '),
               results: matches.map((e) => this.entryOut(e, sc)) };
    }
  }

  // ───────────────────────── Loading pipeline ─────────────────────────

  async function readFileWithProgress(file, onProgress) {
    const total = file.size;
    if (!file.stream) {
      const buf = new Uint8Array(await file.arrayBuffer());
      onProgress(total, total);
      return buf;
    }
    const reader = file.stream().getReader();
    const chunks = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.length;
      onProgress(loaded, total);
    }
    const out = new Uint8Array(loaded);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  }

  /** Full pipeline: bytes → text → parsed → Store. progress(phase, done, total). */
  async function loadBytes(bytes, name, progress) {
    const un = await unpackBytes(bytes, name || '');
    bytes = un.bytes; name = un.name;
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch (_) { throw new Error('The file is not valid UTF-8 text. CC-CEDICT is distributed as UTF-8 (cedict_1_0_ts_utf-8_mdbg).'); }
    const sniff = text.replace(/^\uFEFF/, '').split(/\r?\n/).find((l) => l.trim() && l[0] !== '#') || '';
    const looksCsv = /\.(csv|tsv)$/i.test(name) || (!LINE_RE.test(sniff) && /(simplified|traditional)/i.test(sniff) && /[,\t]/.test(sniff));
    const parsed = looksCsv
      ? parseCsvText(text, (i, n) => progress('parse', i, n))
      : parseCedictText(text, (i, n) => progress('parse', i, n));
    if (!parsed.entries.length) {
      const hint = sniff ? ' The first data line was: “' + sniff.slice(0, 100) + '”.' : '';
      throw new Error(looksCsv
        ? 'No usable rows were found in the CSV.' + hint
        : 'No CC-CEDICT entries were found. Each line should look like “茶 茶 [cha2] /tea/…/”.' + hint);
    }
    const store = new Store(parsed);
    store.build((i, n) => progress('index', i, n));
    return store;
  }

  /** Worker message loop. */
  function startWorker(scope) {
    let store = null;
    scope.onmessage = async (ev) => {
      const { id, op, args } = ev.data;
      const reply = (result, error) => scope.postMessage({ id, result, error });
      try {
        if (op === 'load') {
          const t0 = Date.now();
          let lastPost = 0;
          const progress = (phase, done, total) => {
            const now = Date.now();
            if (now - lastPost > 60 || done === total) { lastPost = now; scope.postMessage({ progress: { phase, done, total } }); }
          };
          const file = args.file;
          const bytes = await readFileWithProgress(file, (d, t) => progress('read', d, t));
          store = null;
          store = await loadBytes(bytes, file.name, progress);
          if (args.hsk) store.hskInfo = store.applyLevels(args.hsk);
          const s = store.summary();
          s.ms = Date.now() - t0;
          s.fileName = file.name;
          s.fileSize = file.size;
          reply(s);
        } else {
          if (!store) throw new Error('No dictionary loaded.');
          if (op === 'index') reply(store.index(args.sc));
          else if (op === 'syllable') reply(store.syllable(args.base, args.sc));
          else if (op === 'char') reply(store.char(args.c, args.sc));
          else if (op === 'counterpart') reply(store.counterpart(args.c, args.to));
          else if (op === 'search') reply(store.search(args.q, args.sc));
          else if (op === 'gloss') reply(store.gloss(args.chars));
          else throw new Error('Unknown op ' + op);
        }
      } catch (err) {
        reply(null, (err && err.message) || String(err));
      }
    };
  }

  return {
    parseToken, markSyllable, markPinyin, compareSyllables, parseQueryPinyin, segment,
    parseCedictText, parseCsvText, markedToNumbered, unpackBytes, loadBytes, Store,
    startWorker, CJK_RE,
  };
}

if (typeof module !== 'undefined' && module.exports) module.exports = DictCore;
