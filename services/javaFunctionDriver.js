// Function-based Java questions — LeetCode style.
//
// A question whose Execution Setup is "Function" (question.executionType ===
// 'function') gives the student only `class Solution` with the method to fill
// in (the question form's generated starter). There is no main(): the judge
// adds a hidden one. For every test case it
//   • reads the arguments from stdin, ONE VALUE PER LINE, in LeetCode literal
//     syntax: [2,7,11,15] / 9 / "abc" / [[1,2],[3,4]] / true / 'a',
//   • calls new Solution().<method>(args…) (Solution.<method>(…) when static),
//   • prints the returned value between two marker lines, so anything the
//     student prints is kept apart and only the returned value is compared.
//
// The parameter and return types come from the student's own class Solution
// (the starter's signature), so a test case needs no type information.
// Types: int long short byte double float boolean char String, their boxed
// forms, arrays of any depth (int[], int[][], char[][], String[] …), and
// List / ArrayList / LinkedList / Collection of those (List<Integer>,
// List<List<String>> …). A void method prints its first argument after the
// call (in-place problems such as "rotate the array").
//
// The student's line numbers stay as written: the small launcher class goes on
// the same line as the first class, the imports LeetCode gives for free go at
// the start of line 1, and the driver itself goes at the end of the file.

const crypto = require('crypto');

// ─── Source scanning ──────────────────────────────────────────────────────
// Same-length copy of the source with comments and string / char / text-block
// literals blanked (newlines kept), so brace counting and the regexes below
// never trip over `{` or "class" inside a comment or a string.
function maskJava(src) {
  const a = src.split('');
  const n = src.length;
  const blank = (from, to) => {
    for (let k = from; k < to && k < n; k++) if (a[k] !== '\n' && a[k] !== '\r') a[k] = ' ';
  };
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      let j = src.indexOf('\n', i);
      if (j < 0) j = n;
      blank(i, j); i = j;
    } else if (c === '/' && src[i + 1] === '*') {
      let j = src.indexOf('*/', i + 2);
      j = j < 0 ? n : j + 2;
      blank(i, j); i = j;
    } else if (c === '"' && src.startsWith('"""', i)) {
      let j = i + 3;
      while (j < n && !(src.startsWith('"""', j) && src[j - 1] !== '\\')) j++;
      j = Math.min(n, j + 3);
      blank(i, j); i = j;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== '\n') { if (src[j] === '\\') j++; j++; }
      j = Math.min(n, j + 1);
      blank(i, j); i = j;
    } else {
      i++;
    }
  }
  return a.join('');
}

// Brace depth BEFORE each character of the masked source.
function depthsOf(m) {
  const d = new Int32Array(m.length + 1);
  let x = 0;
  for (let k = 0; k < m.length; k++) {
    d[k] = x;
    if (m[k] === '{') x++;
    else if (m[k] === '}') x--;
  }
  d[m.length] = x;
  return d;
}

// Top-level type declarations: { kind, name, index, declStart, open, close }.
// declStart is where its modifiers / annotations begin.
function topLevelTypes(m, dep) {
  const out = [];
  const rx = /\b(class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/g;
  let x;
  while ((x = rx.exec(m)) !== null) {
    if (dep[x.index] !== 0) continue;
    const open = m.indexOf('{', x.index);
    if (open < 0) break;
    let close = -1;
    for (let k = open + 1; k < m.length; k++) {
      if (m[k] === '}' && dep[k] === 1) { close = k; break; }
    }
    let declStart = x.index;
    for (let k = x.index - 1; k >= 0; k--) {
      const ch = m[k];
      if ((ch === ';' && dep[k] === 0) || (ch === '}' && dep[k] === 1)) break;
      if (!/\s/.test(ch)) declStart = k;
    }
    out.push({ kind: x[1], name: x[2], index: x.index, declStart, open, close });
    if (close < 0) break;
    rx.lastIndex = close + 1; // nested types are not top-level
  }
  return out;
}

const NOT_A_TYPE = new Set([
  'public', 'protected', 'private', 'static', 'final', 'synchronized', 'abstract',
  'native', 'strictfp', 'default', 'transient', 'volatile',
  'new', 'return', 'throw', 'else', 'case', 'yield',
]);

// Methods declared directly in a top-level class body.
function methodsOf(m, dep, t) {
  if (t.close < 0) return [];
  const body = m.slice(t.open + 1, t.close);
  const base = t.open + 1;
  const rx = /([A-Za-z_$][\w$.]*(?:\s*<[^;{}()]*>)?(?:\s*\[\s*\])*)\s+([A-Za-z_$][\w$]*)\s*\(([^()]*)\)\s*(?:\[\s*\]\s*)*(?:throws\s+[\w$.,\s<>]+?)?\s*\{/g;
  const out = [];
  let x;
  while ((x = rx.exec(body)) !== null) {
    const at = base + x.index;
    if (dep[at] !== 1) continue;
    const typeText = x[1].trim();
    if (NOT_A_TYPE.has(typeText) || x[2] === t.name) continue; // constructor / statement
    let st = at;
    for (let k = at - 1; k > t.open; k--) {
      const ch = m[k];
      if (ch === ';' || ch === '{' || ch === '}') break;
      st = k;
    }
    const mods = m.slice(st, at);
    out.push({
      name: x[2],
      ret: typeText,
      paramsStr: x[3],
      isStatic: /\bstatic\b/.test(mods),
      isPublic: /\bpublic\b/.test(mods),
      isGeneric: /<[^>]*>\s*$/.test(mods.replace(/@[\w$.]+/g, '')),
    });
  }
  return out;
}

// ─── Types ────────────────────────────────────────────────────────────────
const PRIM = new Set(['int', 'long', 'short', 'byte', 'double', 'float', 'boolean', 'char']);
const BOX = {
  Integer: 'int', Long: 'long', Short: 'short', Byte: 'byte',
  Double: 'double', Float: 'float', Boolean: 'boolean', Character: 'char',
};
const LISTS = new Set(['List', 'ArrayList', 'LinkedList', 'Collection']);

const bad = (raw) => ({ k: 'bad', raw: String(raw || '').trim() });

function parseType(raw) {
  const s = String(raw || '').replace(/\bjava\.(?:util|lang)\./g, '').replace(/\s+/g, '');
  if (!s) return bad(raw);
  if (s.endsWith('[]')) {
    const of = parseType(s.slice(0, -2));
    // Arrays of generic lists can't be created in Java.
    if (of.k === 'bad' || of.k === 'void' || of.k === 'list') return bad(raw);
    return { k: 'arr', of };
  }
  if (s === 'void') return { k: 'void' };
  if (PRIM.has(s)) return { k: 'prim', t: s };
  if (BOX[s]) return { k: 'box', t: s, p: BOX[s] };
  if (s === 'String' || s === 'CharSequence') return { k: 'str' };
  const g = s.match(/^(\w+)<(.+)>$/);
  if (g && LISTS.has(g[1])) {
    const of = parseType(g[2]);
    if (of.k === 'box' || of.k === 'str' || of.k === 'list' || of.k === 'arr') return { k: 'list', decl: g[1], of };
  }
  return bad(raw);
}

// Java source text of a type.
function jt(d) {
  switch (d.k) {
    case 'prim': return d.t;
    case 'box': return d.t;
    case 'str': return 'String';
    case 'arr': return `${jt(d.of)}[]`;
    case 'list': return `java.util.${d.decl}<${jt(d.of)}>`;
    default: return 'Object';
  }
}

function newArray(d, size) {
  let base = d, dims = 0;
  while (base.k === 'arr') { base = base.of; dims++; }
  return `new ${jt(base)}[${size}]${'[]'.repeat(dims - 1)}`;
}

// Split "int[] nums, Map<A, B> m" on top-level commas.
function splitParams(p) {
  const out = [];
  let depth = 0, cur = '';
  for (const ch of String(p || '')) {
    if (ch === '<') depth++;
    else if (ch === '>') depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

function parseParam(s) {
  let t = s.replace(/@[\w$.]+(\s*\([^)]*\))?/g, ' ').replace(/\bfinal\b/g, ' ').trim();
  let varargs = false;
  if (t.includes('...')) { varargs = true; t = t.replace('...', ' '); }
  const mm = t.match(/^(.*?)\s*\b([A-Za-z_$][\w$]*)\s*((?:\[\s*\]\s*)*)$/);
  if (!mm || !mm[1].trim()) return null;
  const type = `${mm[1].trim()}${(mm[3] || '').replace(/\s+/g, '')}${varargs ? '[]' : ''}`;
  return { name: mm[2], typeText: type, d: parseType(type) };
}

// ─── Java code generation ─────────────────────────────────────────────────
// Converters from the parsed literal (String token / List / null) to each
// parameter type. Arrays and lists get one helper method per distinct type.
function makeConverters() {
  const helpers = [];
  const seen = new Map();
  const PRIMC = {
    int: 'i', long: 'l', short: '(short) i', byte: '(byte) i',
    double: 'd', float: '(float) d', boolean: 'z', char: 'c',
  };
  const BOXC = {
    Integer: 'I', Long: 'L', Short: 'S', Byte: 'B',
    Double: 'D', Float: 'F', Boolean: 'Z', Character: 'C',
  };
  function conv(d, x) {
    if (d.k === 'prim') return `${PRIMC[d.t]}(${x})`;
    if (d.k === 'box') return `${BOXC[d.t]}(${x})`;
    if (d.k === 'str') return `s(${x})`;
    const key = jt(d);
    let name = seen.get(key);
    if (!name) {
      name = `h${seen.size}`;
      seen.set(key, name);
      let body;
      if (d.k === 'arr') {
        body = `java.util.List<Object> in = list(x); ${key} r = ${newArray(d, 'in.size()')}; `
          + `for (int k = 0; k < r.length; k++) r[k] = ${conv(d.of, 'in.get(k)')}; return r;`;
      } else {
        const impl = d.decl === 'LinkedList' ? 'LinkedList' : 'ArrayList';
        body = `java.util.List<Object> in = list(x); ${key} r = new java.util.${impl}<>(); `
          + `for (Object o : in) r.add(${conv(d.of, 'o')}); return r;`;
      }
      helpers.push(`  static ${key} ${name}(Object x) { if (x == null) return null; ${body} }`);
    }
    return `${name}(${x})`;
  }
  // A whole stdin line as one argument. Strings and chars take the line as
  // written ("abc" or abc); everything else is parsed as a literal.
  function topArg(d, line) {
    if (d.k === 'str') return `TS(${line})`;
    if (d.k === 'prim' && d.t === 'char') return `c(TS(${line}))`;
    if (d.k === 'box' && d.t === 'Character') return `C(TS(${line}))`;
    return conv(d, `P(${line})`);
  }
  return { conv, topArg, helpers };
}

const defaultValue = (d) => (d.k === 'prim'
  ? (d.t === 'boolean' ? 'false' : d.t === 'char' ? '(char) 0' : '0')
  : 'null');

// The fixed part of the driver: literal parser, converters, output format.
// (String.raw: the backslashes below are Java's own.)
const RUNTIME = String.raw`
  static void fail(String m) { System.out.flush(); System.err.println(m); System.err.flush(); System.exit(2); }

  static final class Lit {
    final String s; int i;
    Lit(String s) { this.s = s; }
    void ws() { while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++; }
    boolean end() { ws(); return i >= s.length(); }
    Object value() {
      ws();
      if (i >= s.length()) throw new IllegalArgumentException("a value is missing");
      char c = s.charAt(i);
      if (c == '[') {
        i++;
        java.util.ArrayList<Object> l = new java.util.ArrayList<>();
        ws();
        if (i < s.length() && s.charAt(i) == ']') { i++; return l; }
        while (true) {
          l.add(value());
          ws();
          if (i >= s.length()) throw new IllegalArgumentException("a closing ] is missing");
          char d = s.charAt(i++);
          if (d == ']') return l;
          if (d != ',') throw new IllegalArgumentException("expected , or ] at column " + i);
        }
      }
      if (c == '"' || c == '\'') {
        i++;
        StringBuilder b = new StringBuilder();
        while (i < s.length() && s.charAt(i) != c) {
          char d = s.charAt(i++);
          if (d != '\\' || i >= s.length()) { b.append(d); continue; }
          char e = s.charAt(i++);
          switch (e) {
            case 'n': b.append('\n'); break;
            case 't': b.append('\t'); break;
            case 'r': b.append('\r'); break;
            case 'b': b.append('\b'); break;
            case 'f': b.append('\f'); break;
            case '0': b.append((char) 0); break;
            case 'u':
              if (i + 4 <= s.length()) { b.append((char) Integer.parseInt(s.substring(i, i + 4), 16)); i += 4; }
              else b.append(e);
              break;
            default: b.append(e);
          }
        }
        if (i >= s.length()) throw new IllegalArgumentException("a closing " + c + " is missing");
        i++;
        return b.toString();
      }
      int st = i;
      while (i < s.length() && ",[]".indexOf(s.charAt(i)) < 0 && !Character.isWhitespace(s.charAt(i))) i++;
      if (i == st) throw new IllegalArgumentException("unexpected '" + c + "' at column " + (st + 1));
      String t = s.substring(st, i);
      return t.equals("null") ? null : t;
    }
  }

  static Object P(String line) {
    Lit p = new Lit(line);
    Object v = p.value();
    if (!p.end()) throw new IllegalArgumentException("unexpected text after the value");
    return v;
  }

  static String TS(String line) {
    String t = line.trim();
    if (t.equals("null")) return null;
    if (t.length() >= 2 && (t.charAt(0) == '"' || t.charAt(0) == '\'') && t.charAt(t.length() - 1) == t.charAt(0)) {
      try {
        Lit p = new Lit(t);
        Object v = p.value();
        if (p.end() && v instanceof String) return (String) v;
      } catch (RuntimeException e) { }
    }
    return t;
  }

  static String num(Object x, String what) {
    if (x == null) throw new IllegalArgumentException("null is not " + what);
    if (!(x instanceof String)) throw new IllegalArgumentException("expected " + what + ", got a list");
    String t = ((String) x).trim();
    return t.startsWith("+") ? t.substring(1) : t;
  }
  static int i(Object x) {
    String t = num(x, "an integer");
    try { return Integer.parseInt(t); } catch (NumberFormatException e) { }
    try { double v = Double.parseDouble(t); if (v == Math.rint(v) && Math.abs(v) <= Integer.MAX_VALUE) return (int) v; } catch (NumberFormatException e) { }
    throw new IllegalArgumentException("\"" + t + "\" is not an int");
  }
  static long l(Object x) {
    String t = num(x, "an integer");
    try { return Long.parseLong(t); } catch (NumberFormatException e) { }
    try { double v = Double.parseDouble(t); if (v == Math.rint(v) && Math.abs(v) < 9.2e18) return (long) v; } catch (NumberFormatException e) { }
    throw new IllegalArgumentException("\"" + t + "\" is not a long");
  }
  static double d(Object x) {
    String t = num(x, "a number");
    try { return Double.parseDouble(t); } catch (NumberFormatException e) { throw new IllegalArgumentException("\"" + t + "\" is not a number"); }
  }
  static boolean z(Object x) {
    String t = num(x, "true or false").toLowerCase();
    if (t.equals("true") || t.equals("1")) return true;
    if (t.equals("false") || t.equals("0")) return false;
    throw new IllegalArgumentException("\"" + t + "\" is not true or false");
  }
  static char c(Object x) {
    if (!(x instanceof String) || ((String) x).length() != 1) throw new IllegalArgumentException("expected one character, got " + x);
    return ((String) x).charAt(0);
  }
  static String s(Object x) {
    if (x == null || x instanceof String) return (String) x;
    throw new IllegalArgumentException("expected a string, got a list");
  }
  @SuppressWarnings("unchecked")
  static java.util.List<Object> list(Object x) {
    if (x instanceof java.util.List) return (java.util.List<Object>) x;
    throw new IllegalArgumentException("expected a list like [1,2,3], got " + x);
  }
  static Integer I(Object x) { return x == null ? null : i(x); }
  static Long L(Object x) { return x == null ? null : l(x); }
  static Short S(Object x) { return x == null ? null : (short) i(x); }
  static Byte B(Object x) { return x == null ? null : (byte) i(x); }
  static Double D(Object x) { return x == null ? null : d(x); }
  static Float F(Object x) { return x == null ? null : (float) d(x); }
  static Boolean Z(Object x) { return x == null ? null : z(x); }
  static Character C(Object x) { return x == null ? null : c(x); }

  static void q(StringBuilder b, String v) {
    b.append('"');
    for (int k = 0; k < v.length(); k++) {
      char ch = v.charAt(k);
      switch (ch) {
        case '"': b.append("\\\""); break;
        case '\\': b.append("\\\\"); break;
        case '\n': b.append("\\n"); break;
        case '\r': b.append("\\r"); break;
        case '\t': b.append("\\t"); break;
        default:
          if (ch < 0x20) b.append(String.format("\\u%04x", (int) ch));
          else b.append(ch);
      }
    }
    b.append('"');
  }

  static void f(Object o, StringBuilder b, boolean top) {
    if (o == null) { b.append("null"); return; }
    if (o instanceof String) { if (top) b.append((String) o); else q(b, (String) o); return; }
    if (o instanceof Character) { if (top) b.append(((Character) o).charValue()); else q(b, o.toString()); return; }
    if (o instanceof Float) { b.append(Float.toString((Float) o)); return; }
    if (o instanceof java.math.BigDecimal) { b.append(((java.math.BigDecimal) o).toPlainString()); return; }
    if (o instanceof Number || o instanceof Boolean) { b.append(o.toString()); return; }
    if (o.getClass().isArray()) {
      int n = java.lang.reflect.Array.getLength(o);
      b.append('[');
      for (int k = 0; k < n; k++) { if (k > 0) b.append(','); f(java.lang.reflect.Array.get(o, k), b, false); }
      b.append(']');
      return;
    }
    if (o instanceof java.util.Map) {
      b.append('{');
      boolean first = true;
      for (java.util.Map.Entry<?, ?> e : ((java.util.Map<?, ?>) o).entrySet()) {
        if (!first) b.append(',');
        first = false;
        q(b, String.valueOf(e.getKey()));
        b.append(':');
        f(e.getValue(), b, false);
      }
      b.append('}');
      return;
    }
    if (o instanceof Iterable) {
      b.append('[');
      boolean first = true;
      for (Object e : (Iterable<?>) o) { if (!first) b.append(','); first = false; f(e, b, false); }
      b.append(']');
      return;
    }
    b.append(String.valueOf(o));
  }

  static String why(Throwable t) {
    String m = t.toString();
    for (StackTraceElement e : t.getStackTrace()) {
      String k = e.getClassName();
      if (k.startsWith("__LmsJudge") || k.equals("Main")) break;
      if (e.getLineNumber() > 0 && !k.startsWith("java.") && !k.startsWith("javax.") && !k.startsWith("jdk.") && !k.startsWith("sun."))
        return m + " (line " + e.getLineNumber() + ")";
    }
    return m;
  }

  static final class Cap extends java.io.OutputStream {
    final java.io.ByteArrayOutputStream b = new java.io.ByteArrayOutputStream();
    boolean cut;
    @Override public void write(int x) { if (b.size() < 65536) b.write(x); else cut = true; }
    @Override public void write(byte[] a, int o, int n) {
      int room = 65536 - b.size();
      if (n > room) { cut = true; n = Math.max(room, 0); }
      if (n > 0) b.write(a, o, n);
    }
  }
`;

const IMPORTS = 'import java.util.*;import java.util.function.*;import java.util.stream.*;import java.math.*; ';
const LAUNCHER = 'public class Main { public static void main(String[] args) throws Exception { __LmsJudge.run(); } } ';

/**
 * Build the program the judge runs for a Function-based Java question.
 *
 * @param {string} code  the student's entry file
 * @param {{ functionName?: string }} [opts]
 * @returns {{ ok: true, code: string, marker: string, method: string, className: string, params: Array<{name:string,type:string}>, returnType: string }
 *          | { skip: string }      student wrote a full program (has main): run it as written
 *          | { error: string }}    a message for the student (shown as a compile error)
 */
function build(code, opts = {}) {
  const src = String(code || '');
  const fnName = String((opts && opts.functionName) || '').trim();
  const m = maskJava(src);
  if (/\bstatic\s+(?:final\s+)?void\s+main\s*\(/.test(m)) {
    return { skip: 'main() found: running the program as written' };
  }
  const dep = depthsOf(m);
  const types = topLevelTypes(m, dep);
  const classes = types.filter((t) => t.kind === 'class');

  const pick = (t) => {
    const ms = methodsOf(m, dep, t).filter((mm) => mm.name !== 'main');
    if (fnName) return ms.find((mm) => mm.name === fnName) || null;
    return ms.find((mm) => mm.isPublic) || ms[0] || null;
  };
  let cls = classes.find((t) => t.name === 'Solution') || null;
  let method = cls ? pick(cls) : null;
  if (!method) {
    for (const t of classes) {
      if (t === cls) continue;
      const mm = pick(t);
      if (mm) { cls = t; method = mm; break; }
    }
  }
  const want = fnName ? `${fnName}(…)` : 'the method';
  if (!method) {
    return {
      error: cls
        ? `Method ${want} was not found in class ${cls.name}. Keep the method name and parameters from the starter code.`
        : `class Solution with ${want} was not found. Keep the starter code's class and method and write your answer inside the method.`,
    };
  }
  if (cls.name === 'Main') {
    return { error: 'Keep the class name Solution from the starter code (a class named Main is not allowed here).' };
  }
  if (method.isGeneric) {
    return { error: `Method ${method.name} is generic (<T>); use the starter code's exact parameter and return types.` };
  }
  // Any return type prints (arrays / lists / maps as [..] / {..}, other
  // objects through toString()); only the parameters must be buildable.
  const ret = parseType(method.ret);
  const params = [];
  for (const p of splitParams(method.paramsStr)) {
    const pp = parseParam(p);
    if (!pp) return { error: `Could not read the parameter "${p}" of ${method.name}.` };
    if (pp.d.k === 'bad' || pp.d.k === 'void') {
      return { error: `The parameter type "${pp.typeText}" (${pp.name}) of ${method.name} is not supported for function tests.` };
    }
    params.push(pp);
  }

  // ── Assemble ──
  // 1. No student class may be public: the launcher is the file's public class.
  //    `public` becomes six spaces, so every index and column stays put.
  let out = src;
  for (const t of types) {
    const mods = m.slice(t.declStart, t.index);
    const rx = /\bpublic\b/g;
    let x;
    while ((x = rx.exec(mods)) !== null) {
      const at = t.declStart + x.index;
      out = out.slice(0, at) + '      ' + out.slice(at + 6);
    }
  }
  // 2. Launcher on the line of the first class (JDK source-file mode runs the
  //    first class in the file, so it has to come first).
  const first = types[0];
  out = out.slice(0, first.declStart) + LAUNCHER + out.slice(first.declStart);
  // 3. The imports LeetCode gives for free, at the start of line 1.
  if (!/^\s*package\s/m.test(m)) out = IMPORTS + out;

  // 4. The driver.
  const marker = `@@LMS-RESULT-${crypto.randomBytes(8).toString('hex')}@@`;
  const { topArg, helpers } = makeConverters();
  const n = params.length;
  const decls = params.map((p, k) => `    ${jt(p.d)} a${k} = ${defaultValue(p.d)};`).join('\n');
  const reads = params.map((p, k) =>
    `      at = "${p.name} (line ${k + 1})"; a${k} = ${topArg(p.d, `lines.get(${k})`)};`).join('\n');
  const target = method.isStatic ? cls.name : `new ${cls.name}()`;
  const args = params.map((_, k) => `a${k}`).join(', ');
  const call = ret.k === 'void'
    ? `${target}.${method.name}(${args}); res = ${n ? 'a0' : '""'};`
    : `res = ${target}.${method.name}(${args});`;

  const driver = `

// ── hidden test driver (added by the judge) ──
final class __LmsJudge {
  static final String MARK = "${marker}";
${RUNTIME}
${helpers.join('\n')}

  static void run() throws Exception {
    java.io.BufferedReader br = new java.io.BufferedReader(new java.io.InputStreamReader(System.in, java.nio.charset.StandardCharsets.UTF_8));
    java.util.ArrayList<String> lines = new java.util.ArrayList<>();
    for (String x; (x = br.readLine()) != null; ) lines.add(x);
    while (!lines.isEmpty() && lines.get(lines.size() - 1).trim().isEmpty()) lines.remove(lines.size() - 1);
    if (lines.size() > ${n}) lines.removeIf(x -> x.trim().isEmpty());
    if (lines.size() != ${n}) fail("The test input has " + lines.size() + " line(s), but ${method.name} takes ${n} parameter${n === 1 ? '' : 's'}: give one value per line, in order.");
${decls}
    String at = "";
    try {
${reads}
    } catch (RuntimeException e) {
      fail("The test input for " + at + " could not be read: " + e.getMessage());
    }
    java.io.PrintStream out = System.out;
    Cap cap = new Cap();
    System.setOut(new java.io.PrintStream(cap, true, "UTF-8"));
    Object res = null;
    Throwable err = null;
    try {
      ${call}
    } catch (Throwable t) {
      err = t;
    } finally {
      System.out.flush();
      System.setOut(out);
    }
    String printed = cap.b.toString("UTF-8") + (cap.cut ? "\\n...(output cut at 64 KB)" : "");
    if (err != null) {
      out.print(printed);
      out.flush();
      err.printStackTrace();
      System.err.println(why(err));
      System.err.flush();
      System.exit(1);
    }
    StringBuilder b = new StringBuilder();
    f(res, b, true);
    out.print(MARK + "\\n" + b + "\\n" + MARK + "\\n" + printed);
    out.flush();
  }
}
`;
  return {
    ok: true,
    code: out + driver,
    marker,
    method: method.name,
    className: cls.name,
    params: params.map((p) => ({ name: p.name, type: p.typeText })),
    returnType: ret.k === 'void' ? 'void' : ret.k === 'bad' ? ret.raw : jt(ret),
  };
}

/**
 * Split the program's stdout into the returned value and what the student's
 * own code printed. result === null when no value was printed (the method
 * threw, or the program ended before it returned).
 */
function splitOutput(stdout, marker) {
  const s = String(stdout || '');
  const i = s.indexOf(marker);
  if (i < 0) return { result: null, printed: s };
  const j = s.indexOf(marker, i + marker.length);
  const strip = (t) => t.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
  const result = strip(j < 0 ? s.slice(i + marker.length) : s.slice(i + marker.length, j));
  const printed = s.slice(0, i) + (j < 0 ? '' : s.slice(j + marker.length).replace(/^\r?\n/, ''));
  return { result, printed };
}

module.exports = {
  build, splitOutput,
  // exported for tests
  maskJava, topLevelTypes, methodsOf, parseType, parseParam, splitParams, depthsOf,
};
