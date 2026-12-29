// packetfilter.js — display filters for the packet list, written the way Wireshark does.
// SPDX-License-Identifier: GPL-2.0-only
//
//   level > -40 && channel == 6        type == beacon or name contains "guest"
//   !(who == 1A:3C:06:54:7A:C8)        temperature >= 20        says matches "^hops"
//
// Without an operator it is a plain search in everything the packet says.

const ALIAS = { from: 'who', address: 'who', sender: 'who', src: 'who', says: 'info', count: 'seen', frequency: 'freq', length: 'seconds', bytes: 'raw' };
const UNITS = { ghz: 1e9, mhz: 1e6, khz: 1e3, hz: 1, s: 1, ms: 1e-3 };
const PLAIN = { freq: 1e6, width: 1e3, seconds: 1e-3 };     // what a number without a unit means there: MHz, kHz, ms
const TOKEN = /\s*(?:"((?:[^"\\]|\\.)*)"|(&&|\|\||==|!=|>=|<=|[><~!()])|([^\s"()&|=!<>~]+))/y;
const OPS = new Set(['==', '!=', '>', '<', '>=', '<=', '~', 'contains', 'matches', 'eq', 'ne', 'gt', 'lt', 'ge', 'le']);
const SAME = { eq: '==', ne: '!=', gt: '>', lt: '<', ge: '>=', le: '<=', '~': 'matches' };

/** What a packet has under a name: one of its own fields, or one of its facts (spaces as _). */
export function fieldOf(p, name) {
  const n = name.toLowerCase(), own = ALIAS[n] || n;
  if (own !== 'facts' && Object.hasOwn(p, own) && typeof p[own] !== 'object') return p[own];
  for (const [k, v] of Object.entries(p.facts || {})) if (k.toLowerCase().replaceAll(' ', '_') === n) return v;
}
const textOf = p => p._text ??= [p.who, p.name, p.type, p.info, p.raw, ...Object.entries(p.facts || {}).map(([k, v]) => `${k} ${v}`)].filter(Boolean).join('\n').toLowerCase();

function compare(name, op, raw) {
  const want = raw.toLowerCase(), m = /^([-+]?\d*\.?\d+(?:e[-+]?\d+)?)\s*([a-z%°]*)/i.exec(raw), key = ALIAS[name.toLowerCase()] || name.toLowerCase();
  const number = m && m[0].length === raw.length ? parseFloat(m[1]) * (key in PLAIN ? UNITS[m[2].toLowerCase()] || PLAIN[key] : 1) : NaN;
  if (op === 'contains') return p => { const v = fieldOf(p, name); return v != null && String(v).toLowerCase().includes(want); };
  if (op === 'matches') { let re; try { re = new RegExp(raw, 'i'); } catch { throw new Error(`"${raw}" is not a pattern`); } return p => { const v = fieldOf(p, name); return v != null && re.test(String(v)); }; }
  if (!['==', '!='].includes(op) && Number.isNaN(number)) throw new Error(`${name} ${op} needs a number`);
  return p => {
    const v = fieldOf(p, name); if (v == null) return false;
    const have = typeof v === 'number' ? v : /^[-+]?\d*\.?\d+(?![\w:.])/.test(v) ? parseFloat(v) : NaN;
    if (!Number.isNaN(number) && !Number.isNaN(have)) {
      // equal as far as it is shown: 433.92 is 433.92 MHz, whatever the last Hz says
      const near = Math.abs(have - number) <= (key === 'freq' ? 500 : Math.abs(number) * 1e-9);
      return op === '==' ? near : op === '!=' ? !near : op === '>' ? have > number : op === '<' ? have < number : op === '>=' ? have >= number : have <= number;
    }
    if (op === '==' || op === '!=') return (String(v).toLowerCase() === want) === (op === '==');
    return false;
  };
}

/** → { test(packet), error }. An error keeps nothing out, so that half a filter doesn't empty the list. */
export function compileFilter(text) {
  text = text.trim();
  if (!text) return { test: () => true, error: '' };
  const tokens = []; TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) { const at = TOKEN.lastIndex, m = TOKEN.exec(text); if (!m) { TOKEN.lastIndex = text.length; if (text.slice(at).trim()) tokens.push({ bad: text.slice(at).trim() }); break; } tokens.push(m[1] != null ? { value: m[1].replace(/\\(.)/g, '$1') } : m[2] ? { sign: m[2] } : { word: m[3] }); }
  // "Rock and Roll" or an address is a search, not an expression
  const is = (t, ...any) => !!t && any.some(x => t.sign === x || t.word?.toLowerCase() === x);
  if (!tokens.some((t, i) => t.sign === '&&' || t.sign === '||' || (i > 0 && (OPS.has(t.sign) || OPS.has(t.word?.toLowerCase())) && tokens[i + 1])) && !(is(tokens[0], '!', 'not') && tokens[1])) {
    if (tokens.some(t => OPS.has(t.sign))) return { test: () => true, error: 'Something is missing: try level > -40' };
    const want = (tokens.length === 1 && tokens[0].value != null ? tokens[0].value : text).toLowerCase(); return { test: p => textOf(p).includes(want), error: '' };
  }
  let i = 0;
  const either = () => { let a = both(); while (is(tokens[i], '||', 'or')) { i++; const b = both(), was = a; a = p => was(p) || b(p); } return a; };
  const both = () => { let a = one(); while (is(tokens[i], '&&', 'and')) { i++; const b = one(), was = a; a = p => was(p) && b(p); } return a; };
  const one = () => {
    const t = tokens[i++]; if (!t) throw new Error('Something is missing at the end');
    if (is(t, '!', 'not')) { const a = one(); return p => !a(p); }
    if (t.sign === '(') { const a = either(); if (tokens[i++]?.sign !== ')') throw new Error('A ) is missing'); return a; }
    if (t.sign || t.bad) throw new Error(`"${t.sign || t.bad}" is in the wrong place`);
    const op = tokens[i]?.sign && OPS.has(tokens[i].sign) ? tokens[i].sign : OPS.has(tokens[i]?.word?.toLowerCase()) ? tokens[i].word.toLowerCase() : '';
    if (!op) { const name = t.word, want = (t.value ?? t.word).toLowerCase(); return p => (name && fieldOf(p, name) != null) || textOf(p).includes(want); }
    i++; const v = tokens[i++], value = v?.value ?? v?.word; if (value == null) throw new Error(`What should ${t.word ?? t.value} be compared with?`);
    // a value may go on after a space, when it is a unit: 433.92 MHz
    const unit = tokens[i]?.word?.toLowerCase() in UNITS && /^[-+\d.]+$/.test(value) ? tokens[i++].word : '';
    return compare(t.word ?? t.value, SAME[op] || op, value + unit);
  };
  try { const test = either(); if (i < tokens.length) throw new Error(`Put && or || before "${tokens[i].value ?? tokens[i].word ?? tokens[i].sign ?? tokens[i].bad}"`); return { test, error: '' }; }
  catch (e) { return { test: () => true, error: e.message }; }
}

/** The filter for one value, and that filter added to another. */
export const quoted = v => /^[\w.:+-]+$/.test(v) && !OPS.has(v.toLowerCase()) ? v : `"${String(v).replace(/[\\"]/g, '\\$&')}"`;
export const only = (name, value, not = false) => `${name.replaceAll(' ', '_')} ${not ? '!=' : '=='} ${quoted(String(value))}`;
export const also = (filter, more) => !filter.trim() || compileFilter(filter).error ? more : `${/\|\||\bor\b/i.test(filter) ? `(${filter.trim()})` : filter.trim()} && ${more}`;
