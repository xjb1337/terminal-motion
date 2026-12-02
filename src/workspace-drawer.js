(() => {
  const WIDTH_STORAGE_KEY = 'motion-workspace-drawer-width';
  const MIN_DRAWER_WIDTH = 240;
  const MAX_DRAWER_WIDTH = 520;
  const DEFAULT_DRAWER_WIDTH = 310;
  const SEARCH_DEBOUNCE_MS = 150;
  const CONTEXT_REFRESH_DEBOUNCE_MS = 300;
  const SEARCH_LIMIT = 80;
  const MOTION_FILE_PATH_MIME = 'application/x-motion-file-path';
  const AI_CLI_TARGETS = new Set(['antigravity', 'claude', 'pi', 'gemini', 'codex', 'opencode']);

  const ICON_FALLBACKS = {
    files: 'folder',
    fileCode: 'code',
    gitDiff: 'branch',
    sparkles: 'star',
  };

  /* ── Lightweight Safe Syntax Tokenizer (DOM-only, safe textContent) ── */
  const JS_KEYWORDS = new Set([
    'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
    'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally',
    'for', 'from', 'function', 'get', 'if', 'implements', 'import', 'in', 'instanceof',
    'interface', 'let', 'new', 'null', 'of', 'package', 'private', 'protected', 'public',
    'readonly', 'return', 'set', 'static', 'super', 'switch', 'this', 'throw', 'true',
    'try', 'type', 'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield', 'as',
    'is', 'keyof', 'infer', 'declare', 'namespace', 'abstract', 'override', 'satisfies',
  ]);
  const TS_TYPES = new Set([
    'any', 'unknown', 'never', 'string', 'number', 'boolean', 'bigint', 'symbol', 'object',
  ]);
  const RS_KEYWORDS = new Set([
    'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum',
    'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod',
    'move', 'mut', 'pub', 'ref', 'return', 'self', 'static', 'struct', 'super', 'trait',
    'true', 'type', 'unsafe', 'use', 'where', 'while', 'yield',
  ]);
  const RS_TYPES = new Set([
    'bool', 'char', 'str', 'u8', 'u16', 'u32', 'u64', 'u128', 'usize',
    'i8', 'i16', 'i32', 'i64', 'i128', 'isize', 'f32', 'f64', 'Self',
  ]);
  const PY_KEYWORDS = new Set([
    'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del',
    'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import',
    'in', 'is', 'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return',
    'True', 'try', 'while', 'with', 'yield', 'match', 'case',
  ]);
  const SH_KEYWORDS = new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until',
    'case', 'esac', 'function', 'return', 'export', 'local', 'readonly', 'declare',
    'set', 'unset', 'shift', 'exit', 'break', 'continue', 'echo', 'printf', 'source',
    'true', 'false', 'null', 'param', 'foreach', 'switch', 'try', 'catch', 'finally',
    'throw', 'begin', 'process', 'end', 'filter',
  ]);
  const C_KEYWORDS = new Set([
    'auto', 'break', 'case', 'catch', 'class', 'const', 'constexpr', 'continue', 'default',
    'defer', 'delete', 'do', 'else', 'enum', 'explicit', 'export', 'extern', 'false',
    'final', 'finally', 'for', 'func', 'go', 'goto', 'if', 'import', 'inline', 'interface',
    'map', 'namespace', 'new', 'nil', 'null', 'nullptr', 'operator', 'override', 'package',
    'private', 'protected', 'public', 'range', 'return', 'select', 'sizeof', 'static',
    'struct', 'switch', 'template', 'this', 'throw', 'true', 'try', 'typedef', 'typename',
    'union', 'using', 'var', 'virtual', 'void', 'volatile', 'while',
  ]);
  const SQL_KEYWORDS = new Set([
    'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'ON',
    'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'ALTER', 'DROP',
    'TABLE', 'INDEX', 'VIEW', 'AS', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'LIKE',
    'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET', 'DISTINCT', 'UNION', 'ALL',
    'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'ASC', 'DESC', 'PRIMARY', 'KEY', 'FOREIGN',
  ]);

  function normalizeLang(rawLang, relPath = '') {
    const raw = String(rawLang || '').trim().toLowerCase();
    const ext = relPath.includes('.') ? relPath.slice(relPath.lastIndexOf('.') + 1).toLowerCase() : '';
    const key = raw || ext;
    if (['js', 'jsx', 'mjs', 'cjs', 'javascript'].includes(key)) return 'js';
    if (['ts', 'tsx', 'mts', 'cts', 'typescript'].includes(key)) return 'ts';
    if (['rs', 'rust'].includes(key)) return 'rs';
    if (['py', 'pyw', 'python'].includes(key)) return 'py';
    if (['html', 'htm', 'xml', 'svg', 'vue', 'svelte'].includes(key)) return 'html';
    if (['css', 'scss', 'sass', 'less'].includes(key)) return 'css';
    if (['json', 'jsonc', 'json5'].includes(key)) return 'json';
    if (['md', 'mdx', 'markdown'].includes(key)) return 'md';
    if (['sh', 'bash', 'zsh', 'fish', 'shell', 'ps1', 'psm1', 'powershell', 'bat', 'cmd'].includes(key)) return 'sh';
    if (['toml', 'ini', 'yaml', 'yml', 'conf', 'cfg', 'env'].includes(key)) return 'config';
    if (['sql'].includes(key)) return 'sql';
    if (['c', 'h', 'cpp', 'cc', 'cxx', 'hpp', 'cs', 'java', 'go', 'kt', 'swift', 'zig'].includes(key)) return 'c';
    return 'text';
  }

  function appendTok(parent, text, cls) {
    if (!text) return;
    if (!cls) {
      parent.append(document.createTextNode(text));
      return;
    }
    const span = document.createElement('span');
    span.className = cls;
    span.textContent = text;
    parent.append(span);
  }

  function scanQuotedString(line, start, quoteChar) {
    let i = start + 1;
    while (i < line.length) {
      const ch = line[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quoteChar) {
        return i + 1;
      }
      i += 1;
    }
    return line.length;
  }

  function tokenizeMarkdownLine(line, parent, state) {
    const trimmed = line.trimStart();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      state.mdFence = !state.mdFence;
      appendTok(parent, line, 'fp-tok-com');
      return;
    }
    if (state.mdFence) {
      appendTok(parent, line, 'fp-tok-str');
      return;
    }
    if (/^#{1,6}\s/.test(trimmed)) {
      appendTok(parent, line, 'fp-tok-kw');
      return;
    }
    if (/^>\s?/.test(trimmed)) {
      appendTok(parent, line, 'fp-tok-com');
      return;
    }
    const re = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g;
    let last = 0;
    let m;
    while ((m = re.exec(line)) !== null) {
      if (m.index > last) appendTok(parent, line.slice(last, m.index), '');
      const tok = m[0];
      if (tok.startsWith('`')) appendTok(parent, tok, 'fp-tok-str');
      else if (tok.startsWith('**')) appendTok(parent, tok, 'fp-tok-kw');
      else appendTok(parent, tok, 'fp-tok-fn');
      last = re.lastIndex;
    }
    if (last < line.length) appendTok(parent, line.slice(last), '');
  }

  function tokenizeHtmlLine(line, parent, state) {
    let i = 0;
    const len = line.length;
    while (i < len) {
      if (state.block === '<!--') {
        const end = line.indexOf('-->', i);
        if (end < 0) {
          appendTok(parent, line.slice(i), 'fp-tok-com');
          return;
        }
        appendTok(parent, line.slice(i, end + 3), 'fp-tok-com');
        state.block = null;
        i = end + 3;
        continue;
      }
      if (line.startsWith('<!--', i)) {
        const end = line.indexOf('-->', i + 4);
        if (end < 0) {
          appendTok(parent, line.slice(i), 'fp-tok-com');
          state.block = '<!--';
          return;
        }
        appendTok(parent, line.slice(i, end + 3), 'fp-tok-com');
        i = end + 3;
        continue;
      }
      if (line[i] === '<') {
        const tagMatch = line.slice(i).match(/^<\/?([A-Za-z][A-Za-z0-9:_-]*|!DOCTYPE)/);
        if (tagMatch) {
          const prefixLen = line[i + 1] === '/' ? 2 : 1;
          appendTok(parent, line.slice(i, i + prefixLen), '');
          appendTok(parent, tagMatch[1], 'fp-tok-kw');
          i += tagMatch[0].length;
          while (i < len && line[i] !== '>') {
            if (/\s/.test(line[i])) {
              let ws = i;
              while (ws < len && /\s/.test(line[ws])) ws += 1;
              appendTok(parent, line.slice(i, ws), '');
              i = ws;
            } else if (line[i] === '"' || line[i] === "'") {
              const end = scanQuotedString(line, i, line[i]);
              appendTok(parent, line.slice(i, end), 'fp-tok-str');
              i = end;
            } else if (/[A-Za-z_:@-]/.test(line[i])) {
              let k = i;
              while (k < len && /[A-Za-z0-9_.:@-]/.test(line[k])) k += 1;
              appendTok(parent, line.slice(i, k), 'fp-tok-fn');
              i = k;
            } else {
              appendTok(parent, line[i], '');
              i += 1;
            }
          }
          if (i < len && line[i] === '>') {
            appendTok(parent, '>', '');
            i += 1;
          }
          continue;
        }
      }
      const nextLt = line.indexOf('<', i + 1);
      const end = nextLt < 0 ? len : nextLt;
      appendTok(parent, line.slice(i, end), '');
      i = end;
    }
  }

  function tokenizeCssLine(line, parent, state) {
    let i = 0;
    const len = line.length;
    while (i < len) {
      if (state.block === '/*') {
        const end = line.indexOf('*/', i);
        if (end < 0) {
          appendTok(parent, line.slice(i), 'fp-tok-com');
          return;
        }
        appendTok(parent, line.slice(i, end + 2), 'fp-tok-com');
        state.block = null;
        i = end + 2;
        continue;
      }
      if (line[i] === '/' && line[i + 1] === '*') {
        const end = line.indexOf('*/', i + 2);
        if (end < 0) {
          appendTok(parent, line.slice(i), 'fp-tok-com');
          state.block = '/*';
          return;
        }
        appendTok(parent, line.slice(i, end + 2), 'fp-tok-com');
        i = end + 2;
        continue;
      }
      if (line[i] === '/' && line[i + 1] === '/') {
        appendTok(parent, line.slice(i), 'fp-tok-com');
        return;
      }
      if (line[i] === '"' || line[i] === "'") {
        const end = scanQuotedString(line, i, line[i]);
        appendTok(parent, line.slice(i, end), 'fp-tok-str');
        i = end;
        continue;
      }
      if (line[i] === '@') {
        const m = line.slice(i).match(/^@[A-Za-z-]+/);
        if (m) {
          appendTok(parent, m[0], 'fp-tok-kw');
          i += m[0].length;
          continue;
        }
      }
      if (line[i] === '#') {
        const hex = line.slice(i).match(/^#[0-9A-Fa-f]{3,8}\b/);
        if (hex) {
          appendTok(parent, hex[0], 'fp-tok-num');
          i += hex[0].length;
          continue;
        }
      }
      const num = line.slice(i).match(/^(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em|vh|vw|vmin|vmax|ch|ex|s|ms|deg|rad|fr|%)?\b/);
      if (num && (i === 0 || !/[A-Za-z0-9_-]/.test(line[i - 1]))) {
        appendTok(parent, num[0], 'fp-tok-num');
        i += num[0].length;
        continue;
      }
      if (/[A-Za-z_-]/.test(line[i])) {
        let j = i;
        while (j < len && /[A-Za-z0-9_-]/.test(line[j])) j += 1;
        const word = line.slice(i, j);
        let k = j;
        while (k < len && line[k] === ' ') k += 1;
        if (line[k] === ':' && line[k + 1] !== ':') {
          appendTok(parent, word, 'fp-tok-fn');
        } else if (line[j] === '(') {
          appendTok(parent, word, 'fp-tok-fn');
        } else if (word.startsWith('--')) {
          appendTok(parent, word, 'fp-tok-type');
        } else {
          appendTok(parent, word, '');
        }
        i = j;
        continue;
      }
      appendTok(parent, line[i], '');
      i += 1;
    }
  }

  function tokenizeJsonLine(line, parent, state) {
    let i = 0;
    const len = line.length;
    while (i < len) {
      if (state.block === '/*') {
        const end = line.indexOf('*/', i);
        if (end < 0) {
          appendTok(parent, line.slice(i), 'fp-tok-com');
          return;
        }
        appendTok(parent, line.slice(i, end + 2), 'fp-tok-com');
        state.block = null;
        i = end + 2;
        continue;
      }
      if (line[i] === '/' && line[i + 1] === '/') {
        appendTok(parent, line.slice(i), 'fp-tok-com');
        return;
      }
      if (line[i] === '/' && line[i + 1] === '*') {
        const end = line.indexOf('*/', i + 2);
        if (end < 0) {
          appendTok(parent, line.slice(i), 'fp-tok-com');
          state.block = '/*';
          return;
        }
        appendTok(parent, line.slice(i, end + 2), 'fp-tok-com');
        i = end + 2;
        continue;
      }
      if (line[i] === '"') {
        const end = scanQuotedString(line, i, '"');
        let k = end;
        while (k < len && (line[k] === ' ' || line[k] === '\t')) k += 1;
        appendTok(parent, line.slice(i, end), line[k] === ':' ? 'fp-tok-fn' : 'fp-tok-str');
        i = end;
        continue;
      }
      const num = line.slice(i).match(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/);
      if (num && (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]))) {
        appendTok(parent, num[0], 'fp-tok-num');
        i += num[0].length;
        continue;
      }
      const kw = line.slice(i).match(/^(?:true|false|null)\b/);
      if (kw && (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]))) {
        appendTok(parent, kw[0], 'fp-tok-kw');
        i += kw[0].length;
        continue;
      }
      appendTok(parent, line[i], '');
      i += 1;
    }
  }

  function tokenizeConfigLine(line, parent) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('#') || trimmed.startsWith(';')) {
      appendTok(parent, line, 'fp-tok-com');
      return;
    }
    if (/^\[[^\]]+\]/.test(trimmed)) {
      appendTok(parent, line, 'fp-tok-type');
      return;
    }
    let i = 0;
    const len = line.length;
    const keyMatch = line.match(/^(\s*)([A-Za-z0-9_.-]+)(\s*[=:])/);
    if (keyMatch) {
      appendTok(parent, keyMatch[1], '');
      appendTok(parent, keyMatch[2], 'fp-tok-fn');
      appendTok(parent, keyMatch[3], '');
      i = keyMatch[0].length;
    }
    while (i < len) {
      if (line[i] === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
        appendTok(parent, line.slice(i), 'fp-tok-com');
        return;
      }
      if (line[i] === '"' || line[i] === "'") {
        const end = scanQuotedString(line, i, line[i]);
        appendTok(parent, line.slice(i, end), 'fp-tok-str');
        i = end;
        continue;
      }
      const num = line.slice(i).match(/^-?\d+(?:\.\d+)?\b/);
      if (num && (i === 0 || !/[A-Za-z0-9_-]/.test(line[i - 1]))) {
        appendTok(parent, num[0], 'fp-tok-num');
        i += num[0].length;
        continue;
      }
      const kw = line.slice(i).match(/^(?:true|false|null|yes|no)\b/i);
      if (kw && (i === 0 || !/[A-Za-z0-9_-]/.test(line[i - 1]))) {
        appendTok(parent, kw[0], 'fp-tok-kw');
        i += kw[0].length;
        continue;
      }
      appendTok(parent, line[i], '');
      i += 1;
    }
  }

  function tokenizeCodeLine(line, lang, parent, state) {
    if (!line) return;
    if (lang === 'text') {
      parent.append(document.createTextNode(line));
      return;
    }
    if (lang === 'md') {
      tokenizeMarkdownLine(line, parent, state);
      return;
    }
    if (lang === 'html') {
      tokenizeHtmlLine(line, parent, state);
      return;
    }
    if (lang === 'css') {
      tokenizeCssLine(line, parent, state);
      return;
    }
    if (lang === 'json') {
      tokenizeJsonLine(line, parent, state);
      return;
    }
    if (lang === 'config') {
      tokenizeConfigLine(line, parent);
      return;
    }

    const keywords = lang === 'rs' ? RS_KEYWORDS
      : lang === 'py' ? PY_KEYWORDS
        : lang === 'sh' ? SH_KEYWORDS
          : lang === 'sql' ? SQL_KEYWORDS
            : lang === 'c' ? C_KEYWORDS
              : JS_KEYWORDS;

    let i = 0;
    const len = line.length;

    while (i < len) {
      if (state.block === '/*') {
        const end = line.indexOf('*/', i);
        if (end < 0) {
          appendTok(parent, line.slice(i), 'fp-tok-com');
          return;
        }
        appendTok(parent, line.slice(i, end + 2), 'fp-tok-com');
        state.block = null;
        i = end + 2;
        continue;
      }
      if (state.block === '"""' || state.block === "'''") {
        const delim = state.block;
        const end = line.indexOf(delim, i);
        if (end < 0) {
          appendTok(parent, line.slice(i), 'fp-tok-str');
          return;
        }
        appendTok(parent, line.slice(i, end + 3), 'fp-tok-str');
        state.block = null;
        i = end + 3;
        continue;
      }

      const ch = line[i];

      // Block comment /* ... */
      if (ch === '/' && line[i + 1] === '*' && lang !== 'py' && lang !== 'sh') {
        const end = line.indexOf('*/', i + 2);
        if (end < 0) {
          appendTok(parent, line.slice(i), 'fp-tok-com');
          state.block = '/*';
          return;
        }
        appendTok(parent, line.slice(i, end + 2), 'fp-tok-com');
        i = end + 2;
        continue;
      }

      // Line comments
      if (ch === '/' && line[i + 1] === '/' && lang !== 'py' && lang !== 'sh' && lang !== 'sql') {
        appendTok(parent, line.slice(i), 'fp-tok-com');
        return;
      }
      if (ch === '-' && line[i + 1] === '-' && lang === 'sql') {
        appendTok(parent, line.slice(i), 'fp-tok-com');
        return;
      }
      if (ch === '#' && (lang === 'py' || lang === 'sh')) {
        appendTok(parent, line.slice(i), 'fp-tok-com');
        return;
      }

      // Rust attributes #[...] / #![...] or C preprocessor #include
      if (ch === '#' && (lang === 'rs' || lang === 'c')) {
        if (lang === 'rs' && (line[i + 1] === '[' || (line[i + 1] === '!' && line[i + 2] === '['))) {
          const end = line.indexOf(']', i);
          const stop = end >= 0 ? end + 1 : len;
          appendTok(parent, line.slice(i, stop), 'fp-tok-kw');
          i = stop;
          continue;
        }
        if (lang === 'c') {
          const m = line.slice(i).match(/^#[A-Za-z_]+/);
          if (m) {
            appendTok(parent, m[0], 'fp-tok-kw');
            i += m[0].length;
            continue;
          }
        }
      }

      // Python triple-quoted strings
      if (lang === 'py' && (line.startsWith('"""', i) || line.startsWith("'''", i))) {
        const delim = line.slice(i, i + 3);
        const end = line.indexOf(delim, i + 3);
        if (end < 0) {
          appendTok(parent, line.slice(i), 'fp-tok-str');
          state.block = delim;
          return;
        }
        appendTok(parent, line.slice(i, end + 3), 'fp-tok-str');
        i = end + 3;
        continue;
      }

      // Python decorator @name
      if (lang === 'py' && ch === '@') {
        const m = line.slice(i).match(/^@[A-Za-z_][A-Za-z0-9_.]*/);
        if (m) {
          appendTok(parent, m[0], 'fp-tok-fn');
          i += m[0].length;
          continue;
        }
      }

      // Shell variables $VAR / ${VAR} / $env:VAR
      if (lang === 'sh' && ch === '$') {
        const m = line.slice(i).match(/^\$(?:\{[^}]+\}|[A-Za-z_][A-Za-z0-9_:]*|[0-9?*@$#-])/);
        if (m) {
          appendTok(parent, m[0], 'fp-tok-type');
          i += m[0].length;
          continue;
        }
      }

      // Rust lifetime vs char literal
      if (lang === 'rs' && ch === "'") {
        const charLit = line.slice(i).match(/^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/);
        if (charLit) {
          appendTok(parent, charLit[0], 'fp-tok-str');
          i += charLit[0].length;
          continue;
        }
        const lifetime = line.slice(i).match(/^'[A-Za-z_][A-Za-z0-9_]*/);
        if (lifetime) {
          appendTok(parent, lifetime[0], 'fp-tok-type');
          i += lifetime[0].length;
          continue;
        }
      }

      // Quoted strings
      if (ch === '"' || ch === "'" || (ch === '`' && (lang === 'js' || lang === 'ts' || lang === 'sh'))) {
        const end = scanQuotedString(line, i, ch);
        appendTok(parent, line.slice(i, end), 'fp-tok-str');
        i = end;
        continue;
      }

      // Numbers
      if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))) {
        const num = line.slice(i).match(/^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)(?:[uif](?:8|16|32|64|128|size)|n)?/);
        if (num) {
          appendTok(parent, num[0], 'fp-tok-num');
          i += num[0].length;
          continue;
        }
      }

      // Identifiers / keywords / functions / types
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i;
        while (j < len && /[A-Za-z0-9_$]/.test(line[j])) j += 1;
        const word = line.slice(i, j);
        const lookup = lang === 'sql' ? word.toUpperCase() : word;
        if (keywords.has(lookup)) {
          appendTok(parent, word, 'fp-tok-kw');
        } else if (lang === 'rs' && line[j] === '!') {
          appendTok(parent, word + '!', 'fp-tok-fn');
          j += 1;
        } else if ((lang === 'rs' && RS_TYPES.has(word)) || (lang === 'ts' && TS_TYPES.has(word))) {
          appendTok(parent, word, 'fp-tok-type');
        } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && word.length > 1) {
          appendTok(parent, word, 'fp-tok-type');
        } else {
          let k = j;
          while (k < len && line[k] === ' ') k += 1;
          if (line[k] === '(') {
            appendTok(parent, word, 'fp-tok-fn');
          } else {
            appendTok(parent, word, '');
          }
        }
        i = j;
        continue;
      }

      appendTok(parent, ch, '');
      i += 1;
    }
  }

  /* ── Helpers ── */
  function clampWidth(w) {
    const num = Number(w);
    if (!Number.isFinite(num)) return DEFAULT_DRAWER_WIDTH;
    return Math.max(MIN_DRAWER_WIDTH, Math.min(MAX_DRAWER_WIDTH, Math.round(num)));
  }

  function makeIcon(name, size = 14, opts = {}) {
    const icons = window.MotionIcons;
    if (icons && typeof icons.createIcon === 'function') {
      const resolved = icons.UI_ICONS?.[name] ? name : (ICON_FALLBACKS[name] || 'terminal');
      return icons.createIcon(resolved, size, opts);
    }
    const fallback = document.createElement('span');
    fallback.className = 'ui-icon';
    fallback.setAttribute('aria-hidden', 'true');
    return fallback;
  }

  function baseName(p) {
    const s = String(p || '').replace(/[\\/]+$/, '');
    const parts = s.split(/[\\/]/);
    return parts[parts.length - 1] || s;
  }

  function parentRelDir(relPath) {
    const norm = String(relPath || '').replace(/\\/g, '/');
    const idx = norm.lastIndexOf('/');
    return idx > 0 ? norm.slice(0, idx) : '';
  }

  function pathToFileUri(filePath) {
    const norm = String(filePath || '').trim().replace(/\\/g, '/');
    if (!norm) return '';
    const encodeSegs = (str) => encodeURI(str).replace(/#/g, '%23').replace(/\?/g, '%3F');
    if (/^[A-Za-z]:\//.test(norm)) {
      return 'file:///' + encodeSegs(norm);
    }
    if (norm.startsWith('/')) {
      return 'file://' + encodeSegs(norm);
    }
    return '';
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
    return `${(n / (1024 * 1024)).toFixed(2).replace(/\.?0+$/, '')} MB`;
  }

  function normalizeGitStatus(raw) {
    const s = String(raw || '').trim().toUpperCase();
    if (!s) return 'M';
    if (s.includes('?')) return '?';
    for (const ch of ['U', 'A', 'D', 'R', 'C', 'M']) {
      if (s.includes(ch)) return ch;
    }
    return 'M';
  }

  function scopeLabel(scope) {
    if (scope === 'staged') return '暂存变更';
    if (scope === 'unstaged') return '未暂存变更';
    if (scope === 'untracked') return '未跟踪文件';
    return '全部变更';
  }

  function classifyDiffLine(line) {
    if (
      line.startsWith('diff --git ')
      || line.startsWith('index ')
      || line.startsWith('--- ')
      || line.startsWith('+++ ')
      || line.startsWith('new file mode')
      || line.startsWith('deleted file mode')
      || line.startsWith('old mode')
      || line.startsWith('new mode')
      || line.startsWith('rename from')
      || line.startsWith('rename to')
      || line.startsWith('copy from')
      || line.startsWith('copy to')
      || line.startsWith('similarity index')
      || line.startsWith('Binary files ')
    ) {
      return 'meta';
    }
    if (line.startsWith('@@')) return 'hunk';
    if (line.startsWith('+')) return 'add';
    if (line.startsWith('-')) return 'del';
    return 'ctx';
  }

  function bindFileRowDrag(row, fullPath) {
    if (!fullPath) return;
    row.draggable = true;
    row.addEventListener('dragstart', (event) => {
      if (!event.dataTransfer) return;
      event.dataTransfer.effectAllowed = 'copy';
      event.dataTransfer.setData(MOTION_FILE_PATH_MIME, fullPath);
      const uri = pathToFileUri(fullPath);
      if (uri) event.dataTransfer.setData('text/uri-list', uri);
      event.dataTransfer.setData('text/plain', fullPath);
    });
  }

  /* ── Controller State ── */
  let api = {};
  let initialized = false;
  let drawerEl = null;
  let resizerEl = null;
  let overlayEl = null;
  let toggleBtnEl = null;

  // Drawer DOM refs
  let tabFilesBtn = null;
  let tabChangesBtn = null;
  let tabChangesBadgeEl = null;
  let rootNameEl = null;
  let rootBranchEl = null;
  let searchWrapEl = null;
  let searchInputEl = null;
  let bodyEl = null;

  let drawerOpen = false;
  let activeTab = 'files'; // 'files' | 'changes'
  let drawerWidth = clampWidth(localStorage.getItem(WIDTH_STORAGE_KEY));

  // Root & Files state
  let currentRoot = '';
  let dirCache = new Map();
  let expandedDirs = new Set();
  let loadingDirs = new Set();
  let treeLoadSeq = 0;

  // Search state
  let searchQuery = '';
  let searchResults = null; // { items, truncated, error } | null
  let searchLoading = false;
  let searchTimer = null;
  let searchSeq = 0;

  // Git changes state
  let changesData = null;
  let changesRoot = '';
  let changesLoading = false;
  let changesSeq = 0;

  // Context refresh debounce
  let contextTimer = null;

  // Preview overlay state
  let previewOpen = false;
  let previewSeq = 0;
  let previewState = null;

  function resolveRootDir() {
    const session = api.getActiveSession?.();
    if (session && !session.disposed && typeof session.cwd === 'string' && session.cwd.trim()) {
      return session.cwd.trim();
    }
    const proj = api.getActiveProject?.();
    return typeof proj === 'string' ? proj.trim() : '';
  }

  function refitActiveTerminal({ focus = false } = {}) {
    const session = api.getActiveSession?.();
    if (!session || session.disposed) return;
    requestAnimationFrame(() => {
      if (session.disposed) return;
      try { session.fit?.fit?.(); } catch { /* ignore */ }
      if (focus && api.getCurrentView?.() === 'terminal') {
        try { session.terminal?.focus?.(); } catch { /* ignore */ }
      }
    });
  }

  function syncToggleButton() {
    if (toggleBtnEl) {
      toggleBtnEl.setAttribute('aria-pressed', String(drawerOpen));
    }
  }

  function applyDrawerWidth(width, { persist = false } = {}) {
    drawerWidth = clampWidth(width);
    if (drawerEl) {
      drawerEl.style.width = `${drawerWidth}px`;
    }
    if (resizerEl) {
      resizerEl.setAttribute('aria-valuemin', String(MIN_DRAWER_WIDTH));
      resizerEl.setAttribute('aria-valuemax', String(MAX_DRAWER_WIDTH));
      resizerEl.setAttribute('aria-valuenow', String(drawerWidth));
    }
    if (persist) {
      try { localStorage.setItem(WIDTH_STORAGE_KEY, String(drawerWidth)); } catch { /* ignore */ }
    }
  }

  function insertItems(items, { closePreviewAfter = false } = {}) {
    const session = api.getActiveSession?.();
    if (!session || session.disposed || session.ended) {
      api.toast?.('请先打开终端或 AI 对话再插入文件', { tone: 'info', duration: 2000 });
      return false;
    }
    if (closePreviewAfter && previewOpen) {
      closePreview({ restoreFocus: false });
    }
    const ok = Boolean(api.insertFiles?.(items));
    if (!ok) {
      api.toast?.('当前终端暂不可输入', { tone: 'warning', duration: 1800 });
      return false;
    }
    refitActiveTerminal({ focus: true });
    return true;
  }

  function updateRootBar() {
    if (!rootNameEl) return;
    if (!currentRoot) {
      rootNameEl.textContent = '未选择工作区';
      rootNameEl.title = '';
    } else {
      rootNameEl.textContent = baseName(currentRoot);
      rootNameEl.title = currentRoot;
    }
    if (rootBranchEl) {
      const branch = changesRoot === currentRoot && changesData?.ok && changesData?.isGitRepo
        ? (changesData.branch || '')
        : '';
      rootBranchEl.replaceChildren();
      if (branch) {
        rootBranchEl.append(makeIcon('branch', 11), document.createTextNode(branch));
        rootBranchEl.title = `当前分支：${branch}（点击切换）`;
        rootBranchEl.setAttribute('aria-label', `切换 Git 分支（当前 ${branch}）`);
        rootBranchEl.hidden = false;
      } else {
        rootBranchEl.title = '';
        rootBranchEl.removeAttribute('aria-label');
        rootBranchEl.hidden = true;
      }
    }
  }

  function updateTabUi() {
    if (tabFilesBtn) {
      tabFilesBtn.dataset.active = String(activeTab === 'files');
      tabFilesBtn.setAttribute('aria-selected', String(activeTab === 'files'));
    }
    if (tabChangesBtn) {
      tabChangesBtn.dataset.active = String(activeTab === 'changes');
      tabChangesBtn.setAttribute('aria-selected', String(activeTab === 'changes'));
    }
    if (searchWrapEl) {
      searchWrapEl.hidden = activeTab !== 'files';
    }
  }

  function updateChangesBadge(count) {
    const n = Number.isFinite(Number(count)) ? Math.max(0, Math.floor(Number(count))) : 0;
    if (tabChangesBadgeEl) {
      tabChangesBadgeEl.hidden = n <= 0;
      tabChangesBadgeEl.textContent = n > 99 ? '99+' : (n > 0 ? String(n) : '');
    }
    api.onBadgeCountChange?.(n);
  }

  function resetTreeStateForRoot(nextRoot) {
    currentRoot = nextRoot;
    dirCache.clear();
    expandedDirs.clear();
    loadingDirs.clear();
    treeLoadSeq += 1;

    searchQuery = '';
    searchResults = null;
    searchLoading = false;
    searchSeq += 1;
    clearTimeout(searchTimer);
    searchTimer = null;
    if (searchInputEl) searchInputEl.value = '';
    updateRootBar();
  }

  /* ── Build Drawer Shell ── */
  function buildDrawerDom() {
    if (!drawerEl) return;
    drawerEl.replaceChildren();

    const header = document.createElement('header');
    header.className = 'wd-header';

    const tabs = document.createElement('div');
    tabs.className = 'wd-tabs';
    tabs.setAttribute('role', 'tablist');

    tabFilesBtn = document.createElement('button');
    tabFilesBtn.type = 'button';
    tabFilesBtn.className = 'wd-tab';
    tabFilesBtn.setAttribute('role', 'tab');
    tabFilesBtn.dataset.tab = 'files';
    tabFilesBtn.dataset.active = 'true';
    tabFilesBtn.textContent = '文件';
    tabFilesBtn.addEventListener('click', () => switchTab('files'));

    tabChangesBtn = document.createElement('button');
    tabChangesBtn.type = 'button';
    tabChangesBtn.className = 'wd-tab';
    tabChangesBtn.setAttribute('role', 'tab');
    tabChangesBtn.dataset.tab = 'changes';
    tabChangesBtn.dataset.active = 'false';
    const changesLabel = document.createElement('span');
    changesLabel.textContent = '变更';
    tabChangesBadgeEl = document.createElement('span');
    tabChangesBadgeEl.className = 'wd-tab-badge';
    tabChangesBadgeEl.hidden = true;
    tabChangesBtn.append(changesLabel, tabChangesBadgeEl);
    tabChangesBtn.addEventListener('click', () => switchTab('changes'));

    tabs.append(tabFilesBtn, tabChangesBtn);

    const actions = document.createElement('div');
    actions.className = 'wd-header-actions';

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'icon-btn mini';
    refreshBtn.setAttribute('aria-label', '刷新工作区');
    refreshBtn.title = '刷新';
    refreshBtn.append(makeIcon('refresh', 13));
    refreshBtn.addEventListener('click', () => refresh({ silent: false }));

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'icon-btn mini';
    closeBtn.setAttribute('aria-label', '关闭工作区面板');
    closeBtn.title = '关闭';
    closeBtn.append(makeIcon('close', 13));
    closeBtn.addEventListener('click', () => close({ restoreFocus: true }));

    actions.append(refreshBtn, closeBtn);
    header.append(tabs, actions);

    const rootBar = document.createElement('div');
    rootBar.className = 'wd-root-bar';
    const rootIcon = document.createElement('span');
    rootIcon.className = 'wd-icon';
    rootIcon.append(makeIcon('folder', 13));
    rootNameEl = document.createElement('span');
    rootNameEl.className = 'wd-root-name';
    rootNameEl.textContent = '未选择工作区';
    rootBranchEl = document.createElement('button');
    rootBranchEl.type = 'button';
    rootBranchEl.className = 'branch-badge branch-badge-btn';
    rootBranchEl.hidden = true;
    rootBranchEl.addEventListener('click', () => {
      if (currentRoot) api.onSwitchBranch?.(currentRoot);
    });
    rootBar.append(rootIcon, rootNameEl, rootBranchEl);

    searchWrapEl = document.createElement('div');
    searchWrapEl.className = 'wd-search-wrap';
    const searchIcon = document.createElement('span');
    searchIcon.className = 'wd-icon';
    searchIcon.append(makeIcon('search', 13));
    searchInputEl = document.createElement('input');
    searchInputEl.type = 'search';
    searchInputEl.className = 'wd-search';
    searchInputEl.placeholder = '快速筛选文件名…';
    searchInputEl.autocomplete = 'off';
    searchInputEl.spellcheck = false;
    searchInputEl.setAttribute('aria-label', '筛选工作区文件');
    searchInputEl.addEventListener('input', handleSearchInput);
    searchInputEl.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && searchInputEl.value) {
        event.preventDefault();
        event.stopPropagation();
        searchInputEl.value = '';
        handleSearchInput();
      }
    });
    searchWrapEl.append(searchIcon, searchInputEl);

    bodyEl = document.createElement('div');
    bodyEl.className = 'wd-body';

    drawerEl.append(header, rootBar, searchWrapEl, bodyEl);
    updateTabUi();
  }

  function bindResizer() {
    if (!resizerEl) return;
    let dragState = null;

    const setResizingClass = (active) => {
      resizerEl.classList.toggle('is-resizing', active);
      document.getElementById('workspace')?.classList.toggle('is-resizing', active);
    };

    const endDrag = (event) => {
      if (!dragState || event.pointerId !== dragState.pointerId) return;
      try { resizerEl.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
      dragState = null;
      setResizingClass(false);
      applyDrawerWidth(drawerWidth, { persist: true });
      refitActiveTerminal();
    };

    resizerEl.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !drawerOpen) return;
      event.preventDefault();
      dragState = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startWidth: drawerWidth,
      };
      setResizingClass(true);
      try { resizerEl.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    });

    resizerEl.addEventListener('pointermove', (event) => {
      if (!dragState || event.pointerId !== dragState.pointerId) return;
      const nextWidth = dragState.startWidth + (dragState.startX - event.clientX);
      applyDrawerWidth(nextWidth);
    });

    resizerEl.addEventListener('pointerup', endDrag);
    resizerEl.addEventListener('pointercancel', endDrag);

    resizerEl.addEventListener('dblclick', () => {
      if (!drawerOpen) return;
      applyDrawerWidth(DEFAULT_DRAWER_WIDTH, { persist: true });
      refitActiveTerminal();
    });

    resizerEl.addEventListener('keydown', (event) => {
      if (!drawerOpen) return;
      const step = event.shiftKey ? 24 : 12;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        applyDrawerWidth(drawerWidth + step, { persist: true });
        refitActiveTerminal();
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        applyDrawerWidth(drawerWidth - step, { persist: true });
        refitActiveTerminal();
      } else if (event.key === 'Home') {
        event.preventDefault();
        applyDrawerWidth(MIN_DRAWER_WIDTH, { persist: true });
        refitActiveTerminal();
      } else if (event.key === 'End') {
        event.preventDefault();
        applyDrawerWidth(MAX_DRAWER_WIDTH, { persist: true });
        refitActiveTerminal();
      }
    });
  }

  /* ── Files Tab: Lazy Tree & Search ── */
  function handleSearchInput() {
    const q = (searchInputEl?.value || '').trim();
    searchQuery = q;
    clearTimeout(searchTimer);
    searchTimer = null;

    if (!q) {
      searchSeq += 1;
      searchResults = null;
      searchLoading = false;
      if (drawerOpen && activeTab === 'files') renderFilesBody();
      return;
    }

    searchLoading = true;
    if (drawerOpen && activeTab === 'files') renderFilesBody();
    const seq = ++searchSeq;
    const targetRoot = currentRoot;
    searchTimer = setTimeout(async () => {
      searchTimer = null;
      if (!targetRoot || typeof window.motion?.searchFiles !== 'function') {
        if (seq !== searchSeq) return;
        searchLoading = false;
        searchResults = { items: [], truncated: false, error: '当前环境不支持文件搜索' };
        if (drawerOpen && activeTab === 'files') renderFilesBody();
        return;
      }
      try {
        const res = await window.motion.searchFiles(targetRoot, q, SEARCH_LIMIT);
        if (seq !== searchSeq || targetRoot !== currentRoot) return;
        searchLoading = false;
        if (res?.ok) {
          searchResults = {
            items: Array.isArray(res.items) ? res.items : [],
            truncated: Boolean(res.truncated),
            error: null,
          };
        } else {
          searchResults = {
            items: [],
            truncated: false,
            error: res?.error || '搜索文件失败',
          };
        }
      } catch {
        if (seq !== searchSeq || targetRoot !== currentRoot) return;
        searchLoading = false;
        searchResults = { items: [], truncated: false, error: '搜索文件失败' };
      }
      if (drawerOpen && activeTab === 'files') renderFilesBody();
    }, SEARCH_DEBOUNCE_MS);
  }

  async function loadDir(relDir, { force = false } = {}) {
    const root = currentRoot;
    if (!root) {
      if (drawerOpen && activeTab === 'files') renderFilesBody();
      return;
    }
    if (!force && dirCache.has(relDir)) {
      if (drawerOpen && activeTab === 'files') renderFilesBody();
      return;
    }
    if (typeof window.motion?.listDir !== 'function') {
      dirCache.set(relDir, { entries: [], truncated: false, error: '当前环境不支持目录浏览' });
      if (drawerOpen && activeTab === 'files') renderFilesBody();
      return;
    }

    const seq = treeLoadSeq;
    loadingDirs.add(relDir);
    if (drawerOpen && activeTab === 'files') renderFilesBody();

    try {
      const res = await window.motion.listDir(root, relDir);
      if (seq !== treeLoadSeq || root !== currentRoot) return;
      loadingDirs.delete(relDir);
      if (res?.ok) {
        dirCache.set(relDir, {
          entries: Array.isArray(res.entries) ? res.entries : [],
          truncated: Boolean(res.truncated),
          error: null,
        });
      } else {
        dirCache.set(relDir, {
          entries: [],
          truncated: false,
          error: res?.error || '无法读取目录',
        });
      }
    } catch {
      if (seq !== treeLoadSeq || root !== currentRoot) return;
      loadingDirs.delete(relDir);
      dirCache.set(relDir, { entries: [], truncated: false, error: '无法读取目录' });
    }

    if (drawerOpen && activeTab === 'files') renderFilesBody();
  }

  function createAddButton(fullPath, titleText = '添加到当前对话') {
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'wd-row-add';
    addBtn.title = titleText;
    addBtn.setAttribute('aria-label', titleText);
    addBtn.append(makeIcon('plus', 12));
    addBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      insertItems([fullPath]);
    });
    return addBtn;
  }

  function createDirRow(entry, depth) {
    const expanded = expandedDirs.has(entry.relPath);
    const row = document.createElement('div');
    row.className = 'wd-row wd-row-dir';
    row.setAttribute('role', 'treeitem');
    row.setAttribute('aria-expanded', String(expanded));
    row.style.paddingLeft = `${8 + depth * 14}px`;

    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'wd-row-main';
    main.title = entry.relPath;

    const chevron = document.createElement('span');
    chevron.className = 'wd-chevron';
    chevron.dataset.expanded = String(expanded);
    chevron.append(makeIcon('chevronRight', 12));

    const icon = document.createElement('span');
    icon.className = 'wd-icon';
    icon.append(makeIcon(expanded ? 'folderOpen' : 'folder', 13));

    const name = document.createElement('span');
    name.className = 'wd-name';
    name.textContent = entry.name;

    main.append(chevron, icon, name);
    main.addEventListener('click', () => {
      if (expandedDirs.has(entry.relPath)) {
        expandedDirs.delete(entry.relPath);
        renderFilesBody();
      } else {
        expandedDirs.add(entry.relPath);
        if (dirCache.has(entry.relPath)) {
          renderFilesBody();
        } else {
          loadDir(entry.relPath);
        }
      }
    });

    row.append(main, createAddButton(entry.fullPath, '添加目录路径到对话'));
    return row;
  }

  function createFileRow(entry, depth, { showRel = false } = {}) {
    const row = document.createElement('div');
    row.className = 'wd-row wd-row-file';
    row.setAttribute('role', 'treeitem');
    if (!showRel) {
      row.style.paddingLeft = `${8 + depth * 14}px`;
    }
    bindFileRowDrag(row, entry.fullPath);

    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'wd-row-main';
    main.title = entry.relPath;

    const icon = document.createElement('span');
    icon.className = 'wd-icon';
    icon.append(makeIcon('fileCode', 13));

    const name = document.createElement('span');
    name.className = 'wd-name';
    name.textContent = entry.name;

    main.append(icon, name);

    if (showRel) {
      const dir = parentRelDir(entry.relPath);
      if (dir) {
        const rel = document.createElement('span');
        rel.className = 'wd-rel';
        rel.textContent = dir;
        main.append(rel);
      }
    }

    main.addEventListener('click', () => {
      openFilePreview(entry.relPath, entry.fullPath);
    });

    row.append(main, createAddButton(entry.fullPath, '添加到当前对话'));
    return row;
  }

  function appendTreeLevel(container, relDir, depth) {
    if (loadingDirs.has(relDir)) {
      const loading = document.createElement('div');
      loading.className = 'wd-loading';
      loading.style.paddingLeft = `${18 + depth * 14}px`;
      loading.textContent = '加载中…';
      container.append(loading);
      return;
    }
    const cached = dirCache.get(relDir);
    if (!cached) return;
    if (cached.error) {
      const err = document.createElement('div');
      err.className = 'wd-empty';
      err.textContent = cached.error;
      container.append(err);
      return;
    }
    if (!cached.entries.length) {
      const empty = document.createElement('div');
      empty.className = 'wd-empty';
      if (depth > 0) empty.style.paddingLeft = `${18 + depth * 14}px`;
      empty.textContent = depth === 0 ? '当前目录为空' : '空目录';
      container.append(empty);
      return;
    }

    for (const entry of cached.entries) {
      if (entry.isDir) {
        container.append(createDirRow(entry, depth));
        if (expandedDirs.has(entry.relPath)) {
          appendTreeLevel(container, entry.relPath, depth + 1);
        }
      } else {
        container.append(createFileRow(entry, depth));
      }
    }

    if (cached.truncated) {
      const note = document.createElement('div');
      note.className = 'wd-empty';
      note.textContent = '条目过多，仅显示前 500 项';
      container.append(note);
    }
  }

  function renderFilesBody() {
    if (!bodyEl) return;
    bodyEl.replaceChildren();

    if (!currentRoot) {
      const empty = document.createElement('div');
      empty.className = 'wd-empty';
      empty.textContent = '暂无活动工作区目录';
      bodyEl.append(empty);
      return;
    }

    // Search results mode
    if (searchQuery) {
      if (searchLoading) {
        const loading = document.createElement('div');
        loading.className = 'wd-loading';
        loading.textContent = '正在搜索文件…';
        bodyEl.append(loading);
        return;
      }
      if (!searchResults || searchResults.error) {
        const empty = document.createElement('div');
        empty.className = 'wd-empty';
        empty.textContent = searchResults?.error || '无匹配结果';
        bodyEl.append(empty);
        return;
      }
      if (!searchResults.items.length) {
        const empty = document.createElement('div');
        empty.className = 'wd-empty';
        empty.textContent = `未找到匹配「${searchQuery}」的文件`;
        bodyEl.append(empty);
        return;
      }
      const tree = document.createElement('div');
      tree.className = 'wd-tree';
      tree.setAttribute('role', 'tree');
      for (const item of searchResults.items) {
        tree.append(createFileRow(item, 0, { showRel: true }));
      }
      if (searchResults.truncated) {
        const note = document.createElement('div');
        note.className = 'wd-empty';
        note.textContent = '结果较多，仅显示前排匹配项';
        tree.append(note);
      }
      bodyEl.append(tree);
      return;
    }

    // Directory tree mode
    if (!dirCache.has('') && !loadingDirs.has('')) {
      loadDir('');
      return;
    }
    const tree = document.createElement('div');
    tree.className = 'wd-tree';
    tree.setAttribute('role', 'tree');
    appendTreeLevel(tree, '', 0);
    bodyEl.append(tree);
  }

  /* ── Changes Tab: Git Status & Read-Only Actions ── */
  function collectUniqueChangeItems(data) {
    if (!data?.ok || !data?.isGitRepo) return [];
    const seen = new Set();
    const out = [];
    for (const list of [data.staged, data.unstaged, data.untracked]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item?.fullPath) continue;
        const key = item.fullPath.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(item);
      }
    }
    return out;
  }

  function triggerAiReviewChanges() {
    const session = api.getActiveSession?.();
    if (!session || session.disposed || session.ended) {
      api.toast?.('请先打开一个 AI 对话会话', { tone: 'info', duration: 2000 });
      return;
    }
    const target = String(session.target || '').toLowerCase();
    if (!AI_CLI_TARGETS.has(target)) {
      api.toast?.('当前会话不是 AI CLI，请先切换到 AI 对话再审阅改动', { tone: 'warning', duration: 2400 });
      return;
    }
    const items = collectUniqueChangeItems(changesData);
    if (!items.length) {
      api.toast?.('当前工作区暂无可审阅的改动', { tone: 'info', duration: 1800 });
      return;
    }
    const maxListed = 20;
    const refs = items.slice(0, maxListed).map((item) => {
      if (typeof window.formatTerminalPath === 'function') {
        return window.formatTerminalPath(item.fullPath, session);
      }
      return item.relPath;
    });
    const moreSuffix = items.length > maxListed ? ` 等共 ${items.length} 个文件` : '';
    const branchText = changesData?.branch ? `（分支 ${changesData.branch}）` : '';
    const prompt = `请审阅当前工作区的 Git 改动${branchText}：${refs.join(' ')}${moreSuffix}。重点检查逻辑漏洞、边界情况、类型/安全隐患及可优化点。`;

    if (previewOpen) closePreview({ restoreFocus: false });
    const sent = api.sendPromptToSession?.(session, prompt);
    if (sent) {
      api.toast?.('已发送审阅请求至 AI 对话', { tone: 'success', duration: 1800 });
    } else {
      api.toast?.('无法发送到当前会话', { tone: 'warning', duration: 1800 });
    }
  }

  async function fetchGitChanges(rootDir, { silent = false } = {}) {
    const seq = ++changesSeq;
    if (!rootDir) {
      changesRoot = '';
      changesData = null;
      changesLoading = false;
      updateChangesBadge(0);
      updateRootBar();
      if (drawerOpen && activeTab === 'changes') renderChangesBody();
      return;
    }
    if (typeof window.motion?.gitChanges !== 'function') {
      changesRoot = rootDir;
      changesData = { ok: false, isGitRepo: false, error: '当前环境不支持 Git 状态查询', staged: [], unstaged: [], untracked: [], totalCount: 0 };
      changesLoading = false;
      updateChangesBadge(0);
      if (drawerOpen && activeTab === 'changes') renderChangesBody();
      return;
    }

    if (!silent && drawerOpen && activeTab === 'changes') {
      changesLoading = true;
      renderChangesBody();
    }

    try {
      const res = await window.motion.gitChanges(rootDir);
      if (seq !== changesSeq) return;
      const latestRoot = resolveRootDir();
      if (latestRoot && latestRoot !== rootDir) return;

      changesRoot = rootDir;
      changesData = res || { ok: false, isGitRepo: false, staged: [], unstaged: [], untracked: [], totalCount: 0 };
      changesLoading = false;
      const count = changesData.ok && changesData.isGitRepo ? Number(changesData.totalCount || 0) : 0;
      updateChangesBadge(count);
      updateRootBar();
    } catch {
      if (seq !== changesSeq) return;
      changesRoot = rootDir;
      changesData = { ok: false, isGitRepo: false, error: '读取 Git 状态失败', staged: [], unstaged: [], untracked: [], totalCount: 0 };
      changesLoading = false;
      updateChangesBadge(0);
      updateRootBar();
    }

    if (drawerOpen && activeTab === 'changes') renderChangesBody();
  }

  function createChangeGroup(title, items, scope) {
    const group = document.createElement('section');
    group.className = 'wd-changes-group';

    const head = document.createElement('div');
    head.className = 'wd-group-head';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = title;
    const countSpan = document.createElement('span');
    countSpan.className = 'mono';
    countSpan.textContent = String(items.length);
    head.append(titleSpan, countSpan);
    group.append(head);

    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'wd-row wd-change-row';
      bindFileRowDrag(row, item.fullPath);

      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'wd-row-main';
      main.title = item.oldPath ? `${item.oldPath} → ${item.relPath}` : item.relPath;

      const status = normalizeGitStatus(item.status);
      const badge = document.createElement('span');
      badge.className = 'wd-git-badge mono';
      badge.dataset.status = status;
      badge.textContent = status;

      const name = document.createElement('span');
      name.className = 'wd-name';
      name.textContent = baseName(item.relPath);

      main.append(badge, name);

      const dir = parentRelDir(item.relPath);
      if (dir) {
        const rel = document.createElement('span');
        rel.className = 'wd-rel';
        rel.textContent = dir;
        main.append(rel);
      }

      const added = typeof item.added === 'number' && Number.isFinite(item.added) ? item.added : null;
      const deleted = typeof item.deleted === 'number' && Number.isFinite(item.deleted) ? item.deleted : null;
      if ((added !== null && added > 0) || (deleted !== null && deleted > 0)) {
        const stat = document.createElement('span');
        stat.className = 'wd-diff-stat mono';
        if (added !== null && added > 0) {
          const addEl = document.createElement('span');
          addEl.className = 'wd-stat-add';
          addEl.textContent = `+${added}`;
          stat.append(addEl);
        }
        if (deleted !== null && deleted > 0) {
          const delEl = document.createElement('span');
          delEl.className = 'wd-stat-del';
          delEl.textContent = `-${deleted}`;
          stat.append(delEl);
        }
        main.append(stat);
      }

      main.addEventListener('click', () => {
        openDiffPreview(item, scope);
      });

      row.append(main, createAddButton(item.fullPath, '添加到当前对话'));
      group.append(row);
    }

    return group;
  }

  function renderChangesBody() {
    if (!bodyEl) return;
    bodyEl.replaceChildren();

    if (!currentRoot) {
      const empty = document.createElement('div');
      empty.className = 'wd-empty';
      empty.textContent = '暂无活动工作区目录';
      bodyEl.append(empty);
      return;
    }

    if (changesLoading && changesRoot !== currentRoot) {
      const loading = document.createElement('div');
      loading.className = 'wd-loading';
      loading.textContent = '正在读取 Git 变更…';
      bodyEl.append(loading);
      return;
    }

    if (!changesData || changesRoot !== currentRoot) {
      fetchGitChanges(currentRoot, { silent: false });
      return;
    }

    if (!changesData.ok) {
      const empty = document.createElement('div');
      empty.className = 'wd-empty';
      empty.textContent = changesData.error || '无法读取 Git 变更';
      bodyEl.append(empty);
      return;
    }

    if (!changesData.isGitRepo) {
      const empty = document.createElement('div');
      empty.className = 'wd-empty';
      empty.textContent = '当前目录不是 Git 仓库';
      bodyEl.append(empty);
      return;
    }

    const staged = Array.isArray(changesData.staged) ? changesData.staged : [];
    const unstaged = Array.isArray(changesData.unstaged) ? changesData.unstaged : [];
    const untracked = Array.isArray(changesData.untracked) ? changesData.untracked : [];

    if (!staged.length && !unstaged.length && !untracked.length) {
      const empty = document.createElement('div');
      empty.className = 'wd-empty';
      empty.textContent = '工作区干净，暂无未提交改动';
      bodyEl.append(empty);
      return;
    }

    const toolbar = document.createElement('div');
    toolbar.className = 'wd-changes-toolbar';

    const addAllBtn = document.createElement('button');
    addAllBtn.type = 'button';
    addAllBtn.className = 'button secondary mini';
    addAllBtn.append(makeIcon('plus', 12));
    const addAllLabel = document.createElement('span');
    addAllLabel.textContent = '全部加入对话';
    addAllBtn.append(addAllLabel);
    addAllBtn.addEventListener('click', () => {
      const uniquePaths = collectUniqueChangeItems(changesData).map((it) => it.fullPath);
      if (uniquePaths.length) insertItems(uniquePaths);
    });

    const reviewBtn = document.createElement('button');
    reviewBtn.type = 'button';
    reviewBtn.className = 'button primary mini';
    reviewBtn.append(makeIcon('sparkles', 12));
    const reviewLabel = document.createElement('span');
    reviewLabel.textContent = '让 AI 审阅改动';
    reviewBtn.append(reviewLabel);
    reviewBtn.addEventListener('click', triggerAiReviewChanges);

    toolbar.append(addAllBtn, reviewBtn);
    bodyEl.append(toolbar);

    if (staged.length) bodyEl.append(createChangeGroup('暂存的更改', staged, 'staged'));
    if (unstaged.length) bodyEl.append(createChangeGroup('未暂存的更改', unstaged, 'unstaged'));
    if (untracked.length) bodyEl.append(createChangeGroup('未跟踪文件', untracked, 'untracked'));
  }

  function switchTab(nextTab) {
    if (nextTab !== 'files' && nextTab !== 'changes') return;
    activeTab = nextTab;
    updateTabUi();
    if (!drawerOpen) return;
    if (activeTab === 'files') {
      renderFilesBody();
    } else {
      fetchGitChanges(currentRoot, { silent: changesRoot === currentRoot && Boolean(changesData) });
      renderChangesBody();
    }
  }

  /* ── Full-Width File & Diff Preview Overlay ── */
  function buildPreviewBar({ title, fullPath, metaText, rightNodes = [] }) {
    const bar = document.createElement('header');
    bar.className = 'fp-bar';

    const left = document.createElement('div');
    left.className = 'fp-bar-left';

    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'fp-back-btn';
    backBtn.append(makeIcon('chevronLeft', 13));
    const backLabel = document.createElement('span');
    backLabel.textContent = '终端';
    backBtn.append(backLabel);
    backBtn.addEventListener('click', () => closePreview({ restoreFocus: true }));

    const titleEl = document.createElement('span');
    titleEl.className = 'fp-title mono';
    titleEl.textContent = title;
    titleEl.title = fullPath || title;

    left.append(backBtn, titleEl);

    if (metaText) {
      const metaEl = document.createElement('span');
      metaEl.className = 'fp-meta';
      metaEl.textContent = metaText;
      left.append(metaEl);
    }

    const right = document.createElement('div');
    right.className = 'fp-bar-right';
    for (const node of rightNodes) {
      if (node) right.append(node);
    }

    bar.append(left, right);
    return bar;
  }

  function showPreviewLoading(title, fullPath) {
    if (!overlayEl) return;
    window.AnswerReaderController?.close?.({ restoreFocus: false });
    previewOpen = true;
    overlayEl.hidden = false;
    overlayEl.replaceChildren();

    const bar = buildPreviewBar({ title, fullPath, metaText: '加载中…' });
    const scroll = document.createElement('div');
    scroll.className = 'fp-scroll';
    const notice = document.createElement('div');
    notice.className = 'fp-notice';
    notice.textContent = '正在加载内容…';
    scroll.append(notice);
    overlayEl.append(bar, scroll);
  }

  async function openFilePreview(relPath, fullPath, { diffItem = null, diffScope = null } = {}) {
    if (!overlayEl || !currentRoot || !relPath) return;
    const seq = ++previewSeq;
    const root = currentRoot;
    showPreviewLoading(relPath, fullPath);

    if (typeof window.motion?.readFilePreview !== 'function') {
      renderPreviewError(relPath, fullPath, '当前环境不支持文件预览');
      return;
    }

    let res;
    try {
      res = await window.motion.readFilePreview(root, relPath);
    } catch {
      if (seq !== previewSeq) return;
      renderPreviewError(relPath, fullPath, '读取文件失败');
      return;
    }
    if (seq !== previewSeq) return;

    const resolvedFullPath = res?.fullPath || fullPath || '';
    const langTag = normalizeLang(res?.language, relPath);

    previewState = {
      mode: 'file',
      rootDir: root,
      relPath,
      fullPath: resolvedFullPath,
      selStart: null,
      selEnd: null,
      prevLo: 0,
      prevHi: 0,
      diffItem,
      diffScope,
    };

    const metaParts = [];
    if (res?.language) metaParts.push(String(res.language).toUpperCase());
    if (typeof res?.totalLines === 'number' && !res.isBinary) metaParts.push(`${res.totalLines} 行`);
    if (typeof res?.size === 'number') metaParts.push(formatBytes(res.size));

    const selectionPill = document.createElement('button');
    selectionPill.type = 'button';
    selectionPill.className = 'fp-selection-pill mono';
    selectionPill.hidden = true;
    selectionPill.title = '点击清除选中行';

    let viewDiffBtn = null;
    if (diffItem && diffScope) {
      viewDiffBtn = document.createElement('button');
      viewDiffBtn.type = 'button';
      viewDiffBtn.className = 'button secondary mini';
      viewDiffBtn.append(makeIcon('gitDiff', 12));
      const lbl = document.createElement('span');
      lbl.textContent = '查看 Diff';
      viewDiffBtn.append(lbl);
      viewDiffBtn.addEventListener('click', () => openDiffPreview(diffItem, diffScope));
    }

    const insertBtn = document.createElement('button');
    insertBtn.type = 'button';
    insertBtn.className = 'button primary mini';
    insertBtn.textContent = '插入文件';
    insertBtn.disabled = !resolvedFullPath;

    const getSelectionRange = () => {
      if (!previewState || previewState.selStart == null) return null;
      const a = previewState.selStart;
      const b = previewState.selEnd != null ? previewState.selEnd : a;
      return { lo: Math.min(a, b), hi: Math.max(a, b) };
    };

    insertBtn.addEventListener('click', () => {
      if (!resolvedFullPath) return;
      const range = getSelectionRange();
      const payload = range
        ? [{ path: resolvedFullPath, lineStart: range.lo, lineEnd: range.hi }]
        : [resolvedFullPath];
      insertItems(payload, { closePreviewAfter: true });
    });

    const bar = buildPreviewBar({
      title: relPath,
      fullPath: resolvedFullPath,
      metaText: metaParts.join(' · '),
      rightNodes: [selectionPill, viewDiffBtn, insertBtn],
    });

    const scroll = document.createElement('div');
    scroll.className = 'fp-scroll';

    if (!res?.ok) {
      const notice = document.createElement('div');
      notice.className = 'fp-notice';
      notice.textContent = res?.error || '无法读取文件';
      scroll.append(notice);
      overlayEl.replaceChildren(bar, scroll);
      return;
    }

    if (res.isBinary) {
      const notice = document.createElement('div');
      notice.className = 'fp-notice';
      notice.textContent = '检测到二进制文件，暂不支持文本预览。你仍可将其路径插入对话。';
      scroll.append(notice);
      overlayEl.replaceChildren(bar, scroll);
      return;
    }

    if (res.truncated) {
      const notice = document.createElement('div');
      notice.className = 'fp-notice';
      notice.textContent = '文件体积或行数超出预览上限，仅展示前段内容。';
      scroll.append(notice);
    }

    const rawContent = String(res.content ?? '').replace(/\r\n?/g, '\n');
    const lines = rawContent.length ? rawContent.split('\n') : [''];

    const table = document.createElement('div');
    table.className = 'fp-code-table mono';
    const rowNodes = new Array(lines.length);
    const lexState = { block: null, mdFence: false };

    const frag = document.createDocumentFragment();
    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineNum = idx + 1;
      const lineEl = document.createElement('div');
      lineEl.className = 'fp-code-line';
      lineEl.dataset.line = String(lineNum);
      lineEl.dataset.selected = 'false';

      const lnBtn = document.createElement('button');
      lnBtn.type = 'button';
      lnBtn.className = 'fp-ln';
      lnBtn.dataset.line = String(lineNum);
      lnBtn.textContent = String(lineNum);
      lnBtn.title = '点击选中该行，Shift+点击选中行范围';

      const codeSpan = document.createElement('span');
      codeSpan.className = 'fp-code';
      tokenizeCodeLine(lines[idx], langTag, codeSpan, lexState);

      lineEl.append(lnBtn, codeSpan);
      rowNodes[idx] = lineEl;
      frag.append(lineEl);
    }
    table.append(frag);

    const syncSelectionUi = () => {
      if (!previewState) return;
      const prevLo = previewState.prevLo;
      const prevHi = previewState.prevHi;
      if (prevLo > 0 && prevHi >= prevLo) {
        for (let ln = prevLo; ln <= prevHi; ln += 1) {
          const node = rowNodes[ln - 1];
          if (node) node.dataset.selected = 'false';
        }
      }
      const range = getSelectionRange();
      if (range) {
        for (let ln = range.lo; ln <= range.hi; ln += 1) {
          const node = rowNodes[ln - 1];
          if (node) node.dataset.selected = 'true';
        }
        previewState.prevLo = range.lo;
        previewState.prevHi = range.hi;
        selectionPill.textContent = range.lo === range.hi ? `L${range.lo}` : `L${range.lo}-L${range.hi}`;
        selectionPill.hidden = false;
        insertBtn.textContent = '插入选中行';
      } else {
        previewState.prevLo = 0;
        previewState.prevHi = 0;
        selectionPill.textContent = '';
        selectionPill.hidden = true;
        insertBtn.textContent = '插入文件';
      }
    };

    selectionPill.addEventListener('click', () => {
      if (!previewState) return;
      previewState.selStart = null;
      previewState.selEnd = null;
      syncSelectionUi();
    });

    table.addEventListener('click', (event) => {
      const lnBtn = event.target.closest?.('.fp-ln');
      if (!lnBtn || !previewState) return;
      const lineNum = Number(lnBtn.dataset.line);
      if (!Number.isInteger(lineNum) || lineNum <= 0) return;

      if (event.shiftKey && previewState.selStart != null) {
        previewState.selEnd = lineNum;
      } else if (
        previewState.selStart === lineNum
        && (previewState.selEnd == null || previewState.selEnd === lineNum)
      ) {
        previewState.selStart = null;
        previewState.selEnd = null;
      } else {
        previewState.selStart = lineNum;
        previewState.selEnd = null;
      }
      syncSelectionUi();
    });

    scroll.append(table);
    overlayEl.replaceChildren(bar, scroll);
  }

  async function openDiffPreview(item, scope) {
    if (!overlayEl || !currentRoot || !item?.relPath) return;
    const seq = ++previewSeq;
    const root = currentRoot;
    showPreviewLoading(item.relPath, item.fullPath);

    if (typeof window.motion?.gitDiff !== 'function') {
      renderPreviewError(item.relPath, item.fullPath, '当前环境不支持 Git Diff 预览');
      return;
    }

    let res;
    try {
      res = await window.motion.gitDiff(root, item.relPath, scope || 'unstaged');
    } catch {
      if (seq !== previewSeq) return;
      renderPreviewError(item.relPath, item.fullPath, '读取 Diff 失败');
      return;
    }
    if (seq !== previewSeq) return;

    const resolvedFullPath = res?.fullPath || item.fullPath || '';
    const status = normalizeGitStatus(item.status);

    previewState = {
      mode: 'diff',
      rootDir: root,
      relPath: item.relPath,
      fullPath: resolvedFullPath,
      scope: scope || 'unstaged',
      item,
    };

    const metaParts = [scopeLabel(scope)];
    if (typeof item.added === 'number' && item.added > 0) metaParts.push(`+${item.added}`);
    if (typeof item.deleted === 'number' && item.deleted > 0) metaParts.push(`-${item.deleted}`);

    let viewFullBtn = null;
    if (status !== 'D') {
      viewFullBtn = document.createElement('button');
      viewFullBtn.type = 'button';
      viewFullBtn.className = 'button secondary mini';
      viewFullBtn.append(makeIcon('fileCode', 12));
      const lbl = document.createElement('span');
      lbl.textContent = '查看完整文件';
      viewFullBtn.append(lbl);
      viewFullBtn.addEventListener('click', () => {
        openFilePreview(item.relPath, resolvedFullPath, { diffItem: item, diffScope: scope });
      });
    }

    const insertBtn = document.createElement('button');
    insertBtn.type = 'button';
    insertBtn.className = 'button primary mini';
    insertBtn.textContent = '插入文件';
    insertBtn.disabled = !resolvedFullPath;
    insertBtn.addEventListener('click', () => {
      if (resolvedFullPath) insertItems([resolvedFullPath], { closePreviewAfter: true });
    });

    const bar = buildPreviewBar({
      title: item.relPath,
      fullPath: resolvedFullPath,
      metaText: metaParts.join(' · '),
      rightNodes: [viewFullBtn, insertBtn],
    });

    const scroll = document.createElement('div');
    scroll.className = 'fp-scroll';

    if (!res?.ok) {
      const notice = document.createElement('div');
      notice.className = 'fp-notice';
      notice.textContent = res?.error || '无法读取 Diff';
      scroll.append(notice);
      overlayEl.replaceChildren(bar, scroll);
      return;
    }

    if (res.isBinary) {
      const notice = document.createElement('div');
      notice.className = 'fp-notice';
      notice.textContent = '二进制文件改动，暂不支持文本 Diff 预览。';
      scroll.append(notice);
      overlayEl.replaceChildren(bar, scroll);
      return;
    }

    const diffText = String(res.diff || '');
    if (!diffText.trim()) {
      const notice = document.createElement('div');
      notice.className = 'fp-notice';
      notice.textContent = '当前范围内暂无文本差异。';
      scroll.append(notice);
      overlayEl.replaceChildren(bar, scroll);
      return;
    }

    if (res.truncated) {
      const notice = document.createElement('div');
      notice.className = 'fp-notice';
      notice.textContent = 'Diff 内容超出上限，仅展示前段内容。';
      scroll.append(notice);
    }

    const diffView = document.createElement('div');
    diffView.className = 'fp-diff-view mono';
    const lines = diffText.replace(/\r\n?/g, '\n').split('\n');
    const frag = document.createDocumentFragment();
    for (const line of lines) {
      const row = document.createElement('div');
      row.className = 'fp-diff-line';
      row.dataset.kind = classifyDiffLine(line);
      row.textContent = line || ' ';
      frag.append(row);
    }
    diffView.append(frag);
    scroll.append(diffView);
    overlayEl.replaceChildren(bar, scroll);
  }

  function renderPreviewError(title, fullPath, message) {
    if (!overlayEl) return;
    const bar = buildPreviewBar({ title, fullPath, metaText: '读取失败' });
    const scroll = document.createElement('div');
    scroll.className = 'fp-scroll';
    const notice = document.createElement('div');
    notice.className = 'fp-notice';
    notice.textContent = message;
    scroll.append(notice);
    overlayEl.replaceChildren(bar, scroll);
  }

  function closePreview({ restoreFocus = true } = {}) {
    previewSeq += 1;
    if (!previewOpen) return;
    previewOpen = false;
    previewState = null;
    if (overlayEl) {
      overlayEl.hidden = true;
      overlayEl.replaceChildren();
    }
    if (restoreFocus) {
      refitActiveTerminal({ focus: true });
    }
  }

  /* ── Public API ── */
  function init(nextApi = {}) {
    api = nextApi || {};
    drawerEl = document.getElementById('workspace-drawer');
    resizerEl = document.getElementById('workspace-drawer-resizer');
    overlayEl = document.getElementById('file-preview-overlay');
    toggleBtnEl = document.getElementById('workspace-drawer-btn');

    if (!initialized) {
      initialized = true;
      buildDrawerDom();
      bindResizer();
    }

    applyDrawerWidth(drawerWidth);
    syncToggleButton();

    const nextRoot = resolveRootDir();
    if (nextRoot !== currentRoot) {
      resetTreeStateForRoot(nextRoot);
    } else {
      updateRootBar();
    }
    onContextChanged();
  }

  function open(tab) {
    if (!drawerEl) return;
    if (tab === 'files' || tab === 'changes') {
      activeTab = tab;
    }
    api.closeUsageDock?.();

    const wasOpen = drawerOpen;
    drawerOpen = true;
    drawerEl.hidden = false;
    if (resizerEl) resizerEl.hidden = false;
    applyDrawerWidth(drawerWidth);
    syncToggleButton();
    updateTabUi();

    const nextRoot = resolveRootDir();
    if (nextRoot !== currentRoot) {
      resetTreeStateForRoot(nextRoot);
    } else {
      updateRootBar();
    }

    if (activeTab === 'files') {
      renderFilesBody();
      if (changesRoot !== currentRoot || !changesData) {
        fetchGitChanges(currentRoot, { silent: true });
      }
    } else {
      fetchGitChanges(currentRoot, { silent: changesRoot === currentRoot && Boolean(changesData) });
      renderChangesBody();
    }

    if (!wasOpen) {
      refitActiveTerminal();
    }
  }

  function close({ restoreFocus = false } = {}) {
    if (!drawerOpen) return;
    drawerOpen = false;
    if (drawerEl) drawerEl.hidden = true;
    if (resizerEl) resizerEl.hidden = true;
    syncToggleButton();
    refitActiveTerminal({ focus: restoreFocus });
  }

  function toggle(tab) {
    if (tab === 'files' || tab === 'changes') {
      if (drawerOpen && activeTab === tab) {
        close();
      } else {
        open(tab);
      }
      return;
    }
    if (drawerOpen) close();
    else open();
  }

  function refresh({ silent = false } = {}) {
    const nextRoot = resolveRootDir();
    const savedSearch = searchQuery;
    resetTreeStateForRoot(nextRoot);
    if (savedSearch && searchInputEl) {
      searchInputEl.value = savedSearch;
      searchQuery = savedSearch;
    }
    fetchGitChanges(currentRoot, { silent });
    if (drawerOpen) {
      if (activeTab === 'files') {
        if (searchQuery) handleSearchInput();
        else loadDir('', { force: true });
      } else {
        renderChangesBody();
      }
    }
  }

  function onContextChanged() {
    clearTimeout(contextTimer);
    contextTimer = setTimeout(() => {
      contextTimer = null;
      const nextRoot = resolveRootDir();
      const rootChanged = nextRoot !== currentRoot;
      if (rootChanged) {
        resetTreeStateForRoot(nextRoot);
      } else {
        updateRootBar();
      }

      // Always refresh gitChanges badge lightly even when drawer is closed
      fetchGitChanges(currentRoot, { silent: !drawerOpen || activeTab !== 'changes' });

      if (drawerOpen && rootChanged && activeTab === 'files') {
        loadDir('', { force: true });
      }
    }, CONTEXT_REFRESH_DEBOUNCE_MS);
  }

  window.WorkspaceDrawer = Object.freeze({
    init,
    toggle,
    open,
    close,
    isOpen: () => drawerOpen,
    isPreviewOpen: () => previewOpen,
    closePreview,
    refresh,
    onContextChanged,
  });
})();
