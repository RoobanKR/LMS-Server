// Output comparator for the code judge.
//
// Handles the messy edge cases that a naive === would false-fail on:
//   • Piston-returned trailing newline vs authored expectedOutput without one
//   • CRLF/LF mismatch when authored on Windows
//   • Boolean case (Python "True" vs authored "true")
//   • Numeric-tolerance (float problems don't round-trip exactly across langs)
//   • Whitespace inside JSON-array outputs ([0, 1] vs [0,1])
//
// Every question stores `expectedType` (default "exact") on the test case; a
// question authored today keeps working because "exact" mirrors the previous
// client-side normalise() logic 1-for-1.

// Collapse trailing whitespace per line, normalise line endings, trim edges —
// matches the client normalise() in code-editor.tsx / multi-file-code-editor.tsx.
const normLines = (s) =>
  String(s ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .join('\n')
    .trim();

// Python prints booleans as "True"/"False"; JS prints "true"/"false"; the bank
// stores expectedOutput as "true"/"false". Normalise both sides so a Python
// student solving Palindrome doesn't fail on the boolean literal alone.
const normBool = (s) => {
  const t = String(s ?? '').trim();
  if (/^true$/i.test(t)) return 'true';
  if (/^false$/i.test(t)) return 'false';
  return t;
};

const looksJson = (s) => {
  const t = String(s ?? '').trim();
  return (t.startsWith('[') && t.endsWith(']')) || (t.startsWith('{') && t.endsWith('}'));
};

const tryParse = (s) => {
  try {
    return { ok: true, value: JSON.parse(s) };
  } catch (_) {
    return { ok: false };
  }
};

// Deep-equal for JSON values with array-order preserved (LeetCode-style).
// Set-mode (order-insensitive) is a future addition.
const deepEqual = (a, b) => {
  if (a === b) return true;
  if (a === null || b === null) return a === b;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (!deepEqual(a[k], b[k])) return false;
  return true;
};

/**
 * Compare a Piston stdout string against a test case's expectedOutput.
 * Returns true if the student's output should count as passing this case.
 *
 * @param {string} actual   raw stdout from Piston
 * @param {string} expected authored expectedOutput
 * @param {object} [opts]
 * @param {"exact"|"float"|"json"} [opts.type="exact"]
 * @param {number} [opts.epsilon=1e-6] used when type === "float"
 */
function compare(actual, expected, opts = {}) {
  const type = opts.type || 'exact';
  const epsilon = opts.epsilon ?? 1e-6;
  const a = normLines(actual);
  const e = normLines(expected);

  if (type === 'float') {
    const na = parseFloat(a), ne = parseFloat(e);
    if (Number.isFinite(na) && Number.isFinite(ne)) return Math.abs(na - ne) <= epsilon;
    // fall through to text compare
  }

  if (type === 'json' || (type === 'exact' && looksJson(a) && looksJson(e))) {
    const pa = tryParse(a), pe = tryParse(e);
    if (pa.ok && pe.ok) return deepEqual(pa.value, pe.value);
  }

  // Boolean-aware exact compare. Applied AFTER JSON check so a JSON string
  // "true" inside an array isn't mangled.
  return normBool(a) === normBool(e);
}

// ─── Function-based questions: the returned value vs the expected return ──
// Both sides are read as LeetCode literals: [1,2] / [[1,2],[3,4]] / "abc" /
// 'a' / 5 / 2.5 / true / null. Spaces outside quotes don't matter, element
// order does. Integers compare exactly, decimals within 1e-5 (LeetCode's
// tolerance), and a quoted string equals the same text unquoted ("BANC" =
// BANC, ["a","b"] = [a,b]), so the trainer can write either.
function parseLiteral(text) {
  const s = String(text);
  let i = 0;
  const ws = () => { while (i < s.length && /\s/.test(s[i])) i++; };
  const value = () => {
    ws();
    if (i >= s.length) throw new Error('missing value');
    const c = s[i];
    if (c === '[') {
      i++;
      const arr = [];
      ws();
      if (s[i] === ']') { i++; return arr; }
      for (;;) {
        arr.push(value());
        ws();
        const d = s[i++];
        if (d === ']') return arr;
        if (d !== ',') throw new Error('expected , or ]');
      }
    }
    if (c === '"' || c === "'") {
      i++;
      let out = '';
      while (i < s.length && s[i] !== c) {
        const d = s[i++];
        if (d !== '\\' || i >= s.length) { out += d; continue; }
        const e = s[i++];
        if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i, i + 4))) { out += String.fromCharCode(parseInt(s.slice(i, i + 4), 16)); i += 4; continue; }
        out += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', 0: '\0' })[e] ?? e;
      }
      if (i >= s.length) throw new Error('unterminated string');
      i++;
      return { text: out };
    }
    const st = i;
    while (i < s.length && !/[\s,[\]]/.test(s[i])) i++;
    if (i === st) throw new Error('unexpected character');
    return { text: s.slice(st, i), bare: true };
  };
  const v = value();
  ws();
  if (i < s.length) throw new Error('unexpected text after the value');
  return v;
}

const NUM_RX = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const INT_RX = /^[+-]?\d+$/;

function scalarEqual(a, b) {
  if (a.bare && b.bare && NUM_RX.test(a.text) && NUM_RX.test(b.text)) {
    if (INT_RX.test(a.text) && INT_RX.test(b.text)) {
      return BigInt(a.text.replace(/^\+/, '')) === BigInt(b.text.replace(/^\+/, ''));
    }
    const x = Number(a.text), y = Number(b.text);
    return Math.abs(x - y) <= Math.max(1e-5, 1e-9 * Math.abs(y));
  }
  if (a.bare && b.bare && /^(true|false)$/i.test(a.text) && /^(true|false)$/i.test(b.text)) {
    return a.text.toLowerCase() === b.text.toLowerCase();
  }
  return a.text === b.text;
}

function literalEqual(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let k = 0; k < a.length; k++) if (!literalEqual(a[k], b[k])) return false;
    return true;
  }
  return scalarEqual(a, b);
}

/**
 * Compare a function's returned value (as the judge's driver printed it)
 * with the test case's expected return.
 */
function compareReturn(actual, expected) {
  const a = normLines(actual);
  const e = normLines(expected);
  if (a === e) return true;
  let pa = null, pe = null;
  try { pa = parseLiteral(a); pe = parseLiteral(e); } catch (_) { pa = pe = null; }
  if (pa !== null && pe !== null) return literalEqual(pa, pe);
  // Plain text that isn't one literal (a returned sentence, several lines):
  // compare as text, with one pair of surrounding quotes allowed.
  const unquote = (t) => {
    try {
      const v = parseLiteral(t);
      if (v && !Array.isArray(v) && !v.bare) return v.text;
    } catch (_) { /* not a single literal */ }
    return t;
  };
  return normLines(unquote(a)) === normLines(unquote(e));
}

module.exports = { compare, compareReturn, parseLiteral, normLines, normBool, deepEqual };
