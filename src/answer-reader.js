(() => {
  const MATH_NS = 'http://www.w3.org/1998/Math/MathML';

  const LATEX_SYMBOLS = {
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε',
    zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
    lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ',
    rho: 'ρ', varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ',
    phi: 'ϕ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
    Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
    Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
    infty: '∞', partial: '∂', nabla: '∇', pm: '±', mp: '∓',
    times: '×', div: '÷', cdot: '·', ast: '∗', star: '⋆', circ: '∘', bullet: '•',
    leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠',
    approx: '≈', equiv: '≡', sim: '∼', simeq: '≃', cong: '≅', propto: '∝',
    ll: '≪', gg: '≫', to: '→', rightarrow: '→', leftarrow: '←',
    leftrightarrow: '↔', Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔',
    mapsto: '↦', implies: '⟹', iff: '⟺', uparrow: '↑', downarrow: '↓',
    in: '∈', notin: '∉', ni: '∋', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇',
    cup: '∪', cap: '∩', setminus: '∖', emptyset: '∅', varnothing: '∅',
    forall: '∀', exists: '∃', nexists: '∄', neg: '¬', lnot: '¬', land: '∧', lor: '∨',
    oplus: '⊕', otimes: '⊗', perp: '⊥', parallel: '∥', angle: '∠',
    ldots: '…', cdots: '⋯', vdots: '⋮', ddots: '⋱', dots: '…',
    prime: '′', hbar: 'ℏ', ell: 'ℓ', Re: 'ℜ', Im: 'ℑ', aleph: 'ℵ',
    langle: '⟨', rangle: '⟩', lceil: '⌈', rceil: '⌉', lfloor: '⌊', rfloor: '⌋',
    quad: ' ', qquad: '  ', ',': ' ', ';': ' ', ':': ' ', '!': '',
    ' ': ' ', '{': '{', '}': '}', '%': '%', '_': '_', '&': '&', '#': '#', '$': '$',
  };

  const BIG_OPERATORS = {
    sum: '∑', prod: '∏', coprod: '∐', int: '∫', iint: '∬', iiint: '∭', oint: '∮',
    bigcup: '⋃', bigcap: '⋂', bigoplus: '⨁', bigotimes: '⨂', lim: 'lim',
    sup: 'sup', inf: 'inf', max: 'max', min: 'min', argmax: 'arg max', argmin: 'arg min',
  };

  const FUNC_NAMES = new Set([
    'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan',
    'sinh', 'cosh', 'tanh', 'log', 'ln', 'exp', 'det', 'dim', 'ker', 'deg', 'gcd', 'mod', 'Pr',
  ]);

  const BLACKBOARD = {
    R: 'ℝ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', C: 'ℂ', P: 'ℙ', E: '𝔼', F: '𝔽', H: 'ℍ',
  };

  const ACCENTS = {
    hat: '^', bar: '¯', overline: '¯', vec: '→', dot: '˙', ddot: '¨', tilde: '˜',
  };

  function mEl(tag, text, attrs) {
    const el = document.createElementNS(MATH_NS, tag);
    if (text !== undefined && text !== null) el.textContent = text;
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    }
    return el;
  }

  function tokenizeLatex(src) {
    const tokens = [];
    let i = 0;
    while (i < src.length) {
      const ch = src[i];
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (ch === '\\') {
        if (src[i + 1] === '\\') {
          tokens.push({ type: 'newline' });
          i += 2;
          continue;
        }
        if (i + 1 < src.length && !/[a-zA-Z]/.test(src[i + 1])) {
          tokens.push({ type: 'cmd', value: src[i + 1] });
          i += 2;
          continue;
        }
        let j = i + 1;
        while (j < src.length && /[a-zA-Z]/.test(src[j])) j++;
        tokens.push({ type: 'cmd', value: src.slice(i + 1, j) });
        i = j;
        continue;
      }
      if ('{}^_&'.includes(ch)) {
        tokens.push({ type: ch });
        i++;
        continue;
      }
      if (/[0-9]/.test(ch)) {
        let j = i;
        while (j < src.length && /[0-9.]/.test(src[j])) j++;
        tokens.push({ type: 'num', value: src.slice(i, j) });
        i = j;
        continue;
      }
      if (/[a-zA-Z]/.test(ch)) {
        tokens.push({ type: 'ident', value: ch });
        i++;
        continue;
      }
      tokens.push({ type: 'op', value: ch });
      i++;
    }
    return tokens;
  }

  function parseLatexToMathML(latex, display = false) {
    const tokens = tokenizeLatex(latex);
    let pos = 0;

    const peek = () => tokens[pos];
    const next = () => tokens[pos++];

    function readRawGroupText() {
      const t = peek();
      if (!t) return '';
      if (t.type !== '{') {
        next();
        return t.value || '';
      }
      next();
      let depth = 1;
      let out = '';
      while (pos < tokens.length && depth > 0) {
        const cur = next();
        if (cur.type === '{') depth++;
        else if (cur.type === '}') depth--;
        else if (cur.type === 'cmd') out += LATEX_SYMBOLS[cur.value] ?? cur.value;
        else out += cur.value || (cur.type === 'newline' ? ' ' : cur.type);
      }
      return out.trim();
    }

    function parseGroup() {
      if (peek()?.type === '{') {
        next();
        const row = parseSequence((t) => t.type === '}');
        if (peek()?.type === '}') next();
        return row;
      }
      return parseAtom();
    }

    function parseMatrix(env) {
      const rows = [];
      let currentRow = [];
      let currentCell = mEl('mrow');

      const flushCell = () => {
        const td = mEl('mtd');
        td.append(currentCell);
        currentRow.push(td);
        currentCell = mEl('mrow');
      };
      const flushRow = () => {
        flushCell();
        const tr = mEl('mtr');
        for (const td of currentRow) tr.append(td);
        rows.push(tr);
        currentRow = [];
      };

      while (pos < tokens.length) {
        const t = peek();
        if (t.type === 'cmd' && t.value === 'end') {
          next();
          readRawGroupText();
          break;
        }
        if (t.type === '&') {
          next();
          flushCell();
          continue;
        }
        if (t.type === 'newline') {
          next();
          flushRow();
          continue;
        }
        const node = parseTerm();
        if (node) currentCell.append(node);
      }
      if (currentCell.childNodes.length || currentRow.length) {
        flushRow();
      }
      const table = mEl('mtable');
      for (const tr of rows) table.append(tr);

      const fences = {
        pmatrix: ['(', ')'],
        bmatrix: ['[', ']'],
        Bmatrix: ['{', '}'],
        vmatrix: ['|', '|'],
        Vmatrix: ['‖', '‖'],
        cases: ['{', ''],
      };
      const pair = fences[env];
      if (!pair) return table;
      const row = mEl('mrow');
      if (pair[0]) row.append(mEl('mo', pair[0], { stretchy: 'true' }));
      row.append(table);
      if (pair[1]) row.append(mEl('mo', pair[1], { stretchy: 'true' }));
      return row;
    }

    function parseAtom() {
      const t = next();
      if (!t) return mEl('mrow');
      if (t.type === '{') {
        const inner = parseSequence((tok) => tok.type === '}');
        if (peek()?.type === '}') next();
        return inner;
      }
      if (t.type === 'num') return mEl('mn', t.value);
      if (t.type === 'ident') return mEl('mi', t.value);
      if (t.type === 'op') return mEl('mo', t.value);
      if (t.type === 'cmd') {
        const cmd = t.value;
        if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
          const num = parseGroup();
          const den = parseGroup();
          const frac = mEl('mfrac');
          frac.append(num, den);
          return frac;
        }
        if (cmd === 'sqrt') {
          let idxNode = null;
          if (peek()?.type === 'op' && peek().value === '[') {
            next();
            idxNode = parseSequence((tok) => tok.type === 'op' && tok.value === ']');
            if (peek()?.type === 'op' && peek().value === ']') next();
          }
          const body = parseGroup();
          if (idxNode) {
            const root = mEl('mroot');
            root.append(body, idxNode);
            return root;
          }
          const sqrt = mEl('msqrt');
          sqrt.append(body);
          return sqrt;
        }
        if (cmd === 'text' || cmd === 'textrm' || cmd === 'mbox') {
          return mEl('mtext', readRawGroupText());
        }
        if (cmd === 'mathrm' || cmd === 'operatorname') {
          return mEl('mi', readRawGroupText(), { mathvariant: 'normal' });
        }
        if (cmd === 'mathbf' || cmd === 'boldsymbol' || cmd === 'bm') {
          const inner = parseGroup();
          inner.setAttribute?.('mathvariant', 'bold');
          return inner;
        }
        if (cmd === 'mathbb') {
          const txt = readRawGroupText();
          const mapped = txt.split('').map((c) => BLACKBOARD[c] || c).join('');
          return mEl('mi', mapped, { mathvariant: 'normal' });
        }
        if (ACCENTS[cmd]) {
          const base = parseGroup();
          const over = mEl('mover', null, { accent: 'true' });
          over.append(base, mEl('mo', ACCENTS[cmd]));
          return over;
        }
        if (cmd === 'left' || cmd === 'right') {
          const delim = next();
          if (!delim || (delim.type === 'op' && delim.value === '.')) return mEl('mrow');
          const sym = delim.type === 'cmd' ? (LATEX_SYMBOLS[delim.value] ?? delim.value) : (delim.value || delim.type);
          return mEl('mo', sym, { stretchy: 'true' });
        }
        if (cmd === 'begin') {
          const env = readRawGroupText();
          return parseMatrix(env);
        }
        if (cmd === 'limits' || cmd === 'nolimits' || cmd === 'displaystyle' || cmd === 'textstyle') {
          return mEl('mrow');
        }
        if (BIG_OPERATORS[cmd]) {
          const op = mEl('mo', BIG_OPERATORS[cmd], { largeop: 'true', movablelimits: 'true' });
          op.dataset.bigOp = '1';
          return op;
        }
        if (FUNC_NAMES.has(cmd)) {
          return mEl('mi', cmd, { mathvariant: 'normal' });
        }
        if (Object.hasOwn(LATEX_SYMBOLS, cmd)) {
          const sym = LATEX_SYMBOLS[cmd];
          if (!sym) return mEl('mrow');
          const isGreek = /[α-ωΑ-Ωℏℓℜℑℵ]/.test(sym);
          return mEl(isGreek ? 'mi' : 'mo', sym);
        }
        return mEl('mi', cmd, { mathvariant: 'normal' });
      }
      return mEl('mrow');
    }

    function parseTerm() {
      let base = parseAtom();
      let sub = null;
      let sup = null;
      while (peek() && (peek().type === '_' || peek().type === '^')) {
        const op = next().type;
        const script = parseGroup();
        if (op === '_') sub = script;
        else sup = script;
      }
      const useUnderOver = display && base.dataset?.bigOp === '1';
      if (sub && sup) {
        const node = mEl(useUnderOver ? 'munderover' : 'msubsup');
        node.append(base, sub, sup);
        return node;
      }
      if (sub) {
        const node = mEl(useUnderOver ? 'munder' : 'msub');
        node.append(base, sub);
        return node;
      }
      if (sup) {
        const node = mEl(useUnderOver ? 'mover' : 'msup');
        node.append(base, sup);
        return node;
      }
      return base;
    }

    function parseSequence(stopFn) {
      const row = mEl('mrow');
      while (pos < tokens.length) {
        const t = peek();
        if (stopFn && stopFn(t)) break;
        if (t.type === '}' || t.type === '&' || t.type === 'newline') break;
        const node = parseTerm();
        if (node) row.append(node);
      }
      return row.childNodes.length === 1 ? row.firstChild : row;
    }

    const math = mEl('math', null, {
      xmlns: MATH_NS,
      display: display ? 'block' : 'inline',
    });
    try {
      math.append(parseSequence(null));
    } catch {
      math.replaceChildren(mEl('mtext', latex));
    }
    return math;
  }

  /* Lightweight Syntax Highlighter (Safe DOM tokens) */
  const CODE_KEYWORDS = new Set([
    'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
    'default', 'def', 'del', 'do', 'elif', 'else', 'enum', 'export', 'extends', 'extern',
    'false', 'finally', 'fn', 'for', 'from', 'func', 'function', 'go', 'goto', 'if', 'impl',
    'import', 'in', 'interface', 'is', 'lambda', 'let', 'loop', 'match', 'mod', 'move', 'mut',
    'new', 'nil', 'none', 'None', 'not', 'null', 'or', 'and', 'package', 'pass', 'private',
    'protected', 'pub', 'public', 'raise', 'ref', 'return', 'self', 'Self', 'static', 'struct',
    'super', 'switch', 'this', 'throw', 'trait', 'true', 'True', 'False', 'try', 'type',
    'typeof', 'unsafe', 'use', 'var', 'void', 'where', 'while', 'with', 'yield',
    'SELECT', 'FROM', 'WHERE', 'JOIN', 'INSERT', 'INTO', 'UPDATE', 'DELETE', 'CREATE', 'TABLE', 'ORDER', 'BY', 'GROUP',
  ]);

  function highlightCodeToFragment(code, lang) {
    const frag = document.createDocumentFragment();
    const normalizedLang = String(lang || '').toLowerCase();

    if (normalizedLang === 'diff' || normalizedLang === 'patch') {
      const lines = code.split('\n');
      lines.forEach((line, idx) => {
        const span = document.createElement('span');
        if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) {
          span.className = 'tok-meta';
        } else if (line.startsWith('+')) {
          span.className = 'tok-add';
        } else if (line.startsWith('-')) {
          span.className = 'tok-del';
        }
        span.textContent = idx < lines.length - 1 ? line + '\n' : line;
        frag.append(span);
      });
      return frag;
    }

    const tokenRe = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
    let lastIndex = 0;
    let match;
    while ((match = tokenRe.exec(code)) !== null) {
      if (match.index > lastIndex) {
        frag.append(document.createTextNode(code.slice(lastIndex, match.index)));
      }
      const tok = match[0];
      let cls = '';
      if (tok.startsWith('//') || tok.startsWith('/*') || (tok.startsWith('#') && !['css', 'html'].includes(normalizedLang))) {
        cls = 'tok-comment';
      } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
        cls = 'tok-string';
      } else if (/^\d/.test(tok)) {
        cls = 'tok-number';
      } else if (CODE_KEYWORDS.has(tok)) {
        cls = 'tok-keyword';
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(tok)) {
        cls = 'tok-type';
      }

      if (cls) {
        const span = document.createElement('span');
        span.className = cls;
        span.textContent = tok;
        frag.append(span);
      } else {
        frag.append(document.createTextNode(tok));
      }
      lastIndex = tokenRe.lastIndex;
    }
    if (lastIndex < code.length) {
      frag.append(document.createTextNode(code.slice(lastIndex)));
    }
    return frag;
  }

  /* Inline Markdown + Math Parser */
  function appendInlineNodes(parent, text, onOpenLink) {
    const inlineRe = /(`[^`\n]+`|\$\$[\s\S]+?\$\$|\\\([\s\S]+?\\\)|\$(?!\s)(?:\\.|[^$\n\\])+?(?<!\s)\$|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|~~([^~\n]+)~~|\*([^*\n]+)\*|_([^_\n]+)_|(https?:\/\/[^\s<>)\]]+))/g;
    let last = 0;
    let m;
    while ((m = inlineRe.exec(text)) !== null) {
      if (m.index > last) {
        parent.append(document.createTextNode(text.slice(last, m.index)));
      }
      const full = m[0];
      if (full.startsWith('`') && full.endsWith('`')) {
        const code = document.createElement('code');
        code.className = 'reader-inline-code';
        code.textContent = full.slice(1, -1);
        parent.append(code);
      } else if (full.startsWith('$$') && full.endsWith('$$')) {
        const wrap = document.createElement('span');
        wrap.className = 'reader-math-block';
        wrap.append(parseLatexToMathML(full.slice(2, -2).trim(), true));
        parent.append(wrap);
      } else if (full.startsWith('\\(') && full.endsWith('\\)')) {
        const wrap = document.createElement('span');
        wrap.className = 'reader-math-inline';
        wrap.append(parseLatexToMathML(full.slice(2, -2).trim(), false));
        parent.append(wrap);
      } else if (full.startsWith('$') && full.endsWith('$')) {
        const inner = full.slice(1, -1).trim();
        // Avoid mis-parsing currency like "$5 and $10" when pure digits with spaces.
        if (/^\d[\d,.]*$/.test(inner)) {
          parent.append(document.createTextNode(full));
        } else {
          const wrap = document.createElement('span');
          wrap.className = 'reader-math-inline';
          wrap.append(parseLatexToMathML(inner, false));
          parent.append(wrap);
        }
      } else if (m[2] && m[3]) {
        const a = document.createElement('a');
        a.href = m[3];
        a.className = 'reader-link';
        a.textContent = m[2];
        a.title = m[3];
        a.addEventListener('click', (event) => {
          event.preventDefault();
          onOpenLink?.(m[3]);
        });
        parent.append(a);
      } else if (m[4] || m[5]) {
        const strong = document.createElement('strong');
        appendInlineNodes(strong, m[4] || m[5], onOpenLink);
        parent.append(strong);
      } else if (m[6]) {
        const del = document.createElement('del');
        appendInlineNodes(del, m[6], onOpenLink);
        parent.append(del);
      } else if (m[7] || m[8]) {
        const em = document.createElement('em');
        appendInlineNodes(em, m[7] || m[8], onOpenLink);
        parent.append(em);
      } else if (m[9]) {
        const a = document.createElement('a');
        a.href = m[9];
        a.className = 'reader-link';
        a.textContent = m[9];
        a.addEventListener('click', (event) => {
          event.preventDefault();
          onOpenLink?.(m[9]);
        });
        parent.append(a);
      }
      last = inlineRe.lastIndex;
    }
    if (last < text.length) {
      parent.append(document.createTextNode(text.slice(last)));
    }
  }

  function isTableSeparator(line) {
    return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
  }

  function splitTableCells(line) {
    const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
    return trimmed.split('|').map((c) => c.trim());
  }

  function renderMarkdownToElement(source, container, { onOpenLink } = {}) {
    container.replaceChildren();
    const text = String(source || '').replace(/\r\n?/g, '\n');
    const lines = text.split('\n');
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      if (!line.trim()) {
        i++;
        continue;
      }

      // Fenced code block. The info string may carry metadata (```ts title="a.ts" ```), so only
      // its first token is taken as the language; as in CommonMark a backtick fence's info
      // string must not itself contain a backtick.
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})[ \t]*([A-Za-z0-9_+#.-]*)/);
      const infoRest = fenceMatch ? line.slice(fenceMatch[0].length) : '';
      if (fenceMatch && (fenceMatch[1][0] === '~' || !infoRest.includes('`'))) {
        const fenceChar = fenceMatch[1][0];
        const fenceLen = fenceMatch[1].length;
        const lang = fenceMatch[2] || '';
        const bodyLines = [];
        i++;
        while (i < lines.length) {
          const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
          if (closeRe.test(lines[i])) {
            i++;
            break;
          }
          bodyLines.push(lines[i]);
          i++;
        }
        const codeText = bodyLines.join('\n');
        const block = document.createElement('div');
        block.className = 'reader-code-block';

        const header = document.createElement('div');
        header.className = 'reader-code-head';
        const langEl = document.createElement('span');
        langEl.className = 'reader-code-lang mono';
        langEl.textContent = lang || 'text';
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'reader-code-copy';
        copyBtn.textContent = '复制';
        copyBtn.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(codeText);
            copyBtn.textContent = '已复制';
          } catch {
            copyBtn.textContent = '失败';
          }
          setTimeout(() => { copyBtn.textContent = '复制'; }, 1400);
        });
        header.append(langEl, copyBtn);

        const pre = document.createElement('pre');
        const codeEl = document.createElement('code');
        codeEl.className = 'mono';
        codeEl.append(highlightCodeToFragment(codeText, lang));
        pre.append(codeEl);
        block.append(header, pre);
        container.append(block);
        continue;
      }

      // Display Math block $$ ... $$ or \[ ... \]
      if (/^\s*\$\$/.test(line) || /^\s*\\\[/.test(line)) {
        const isBracket = /^\s*\\\[/.test(line);
        const startToken = isBracket ? '\\[' : '$$';
        const endToken = isBracket ? '\\]' : '$$';
        const trimmed = line.trim();
        let mathBody = '';
        if (trimmed.length > startToken.length + endToken.length && trimmed.endsWith(endToken)) {
          mathBody = trimmed.slice(startToken.length, -endToken.length).trim();
          i++;
        } else {
          const parts = [trimmed.slice(startToken.length)];
          i++;
          while (i < lines.length) {
            const cur = lines[i];
            const endIdx = cur.indexOf(endToken);
            if (endIdx >= 0) {
              parts.push(cur.slice(0, endIdx));
              i++;
              break;
            }
            parts.push(cur);
            i++;
          }
          mathBody = parts.join('\n').trim();
        }
        const mathWrap = document.createElement('div');
        mathWrap.className = 'reader-math-block';
        mathWrap.append(parseLatexToMathML(mathBody, true));
        container.append(mathWrap);
        continue;
      }

      // Horizontal rule
      if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
        container.append(document.createElement('hr'));
        i++;
        continue;
      }

      // Heading
      const headingMatch = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (headingMatch) {
        const level = Math.min(6, headingMatch[1].length);
        const h = document.createElement(`h${level}`);
        appendInlineNodes(h, headingMatch[2], onOpenLink);
        container.append(h);
        i++;
        continue;
      }

      // Blockquote
      if (/^\s*>\s?/.test(line)) {
        const quoteLines = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
          i++;
        }
        const bq = document.createElement('blockquote');
        renderMarkdownToElement(quoteLines.join('\n'), bq, { onOpenLink });
        container.append(bq);
        continue;
      }

      // GFM Table
      if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        const headers = splitTableCells(line);
        const alignCells = splitTableCells(lines[i + 1]);
        const aligns = alignCells.map((cell) => {
          const left = cell.startsWith(':');
          const right = cell.endsWith(':');
          if (left && right) return 'center';
          if (right) return 'right';
          return 'left';
        });
        i += 2;
        const tableWrap = document.createElement('div');
        tableWrap.className = 'reader-table-wrap';
        const table = document.createElement('table');
        const thead = document.createElement('thead');
        const headTr = document.createElement('tr');
        headers.forEach((cell, idx) => {
          const th = document.createElement('th');
          if (aligns[idx]) th.style.textAlign = aligns[idx];
          appendInlineNodes(th, cell, onOpenLink);
          headTr.append(th);
        });
        thead.append(headTr);
        table.append(thead);

        const tbody = document.createElement('tbody');
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          const rowCells = splitTableCells(lines[i]);
          const tr = document.createElement('tr');
          for (let c = 0; c < Math.max(headers.length, rowCells.length); c++) {
            const td = document.createElement('td');
            if (aligns[c]) td.style.textAlign = aligns[c];
            appendInlineNodes(td, rowCells[c] || '', onOpenLink);
            tr.append(td);
          }
          tbody.append(tr);
          i++;
        }
        table.append(tbody);
        tableWrap.append(table);
        container.append(tableWrap);
        continue;
      }

      // Unordered / Ordered list
      const ulMatch = line.match(/^\s*[-*+]\s+(.+)$/);
      const olMatch = line.match(/^\s*(\d+)\.\s+(.+)$/);
      if (ulMatch || olMatch) {
        const isOrdered = Boolean(olMatch);
        const list = document.createElement(isOrdered ? 'ol' : 'ul');
        if (isOrdered && Number(olMatch[1]) > 1) list.start = Number(olMatch[1]);
        while (i < lines.length) {
          const mItem = isOrdered
            ? lines[i].match(/^\s*\d+\.\s+(.+)$/)
            : lines[i].match(/^\s*[-*+]\s+(.+)$/);
          if (!mItem) break;
          const li = document.createElement('li');
          let content = mItem[1];
          const taskMatch = !isOrdered && content.match(/^\[([ xX])\]\s+(.+)$/);
          if (taskMatch) {
            li.className = 'reader-task-item';
            const check = document.createElement('span');
            check.className = 'reader-task-check';
            check.dataset.checked = String(taskMatch[1].toLowerCase() === 'x');
            check.textContent = taskMatch[1].toLowerCase() === 'x' ? '✓' : '';
            li.append(check);
            content = taskMatch[2];
          }
          appendInlineNodes(li, content, onOpenLink);
          list.append(li);
          i++;
        }
        container.append(list);
        continue;
      }

      // Paragraph
      const paraLines = [];
      while (i < lines.length) {
        const cur = lines[i];
        const endsParagraph =
          !cur.trim()
          || /^\s*(#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+|(`{3,}|~{3,})|\$\$|\\\[|(?:[-*_]\s*){3,}$)/.test(cur)
          || (cur.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]));
        // The first line is always consumed: a line that merely looks like a block marker but
        // is not claimed by any rule above (e.g. a bare `#`) must not stall the outer loop.
        if (endsParagraph && paraLines.length > 0) {
          break;
        }
        paraLines.push(cur);
        i++;
        if (endsParagraph) {
          break;
        }
      }
      const p = document.createElement('p');
      paraLines.forEach((pl, idx) => {
        if (idx > 0) p.append(document.createElement('br'));
        appendInlineNodes(p, pl, onOpenLink);
      });
      container.append(p);
    }
  }

  function extractRecentTerminalOutput(terminal, maxLogicalLines = 180) {
    if (!terminal?.buffer?.active) return '';
    const buf = terminal.buffer.active;
    const logical = [];
    let current = '';
    for (let r = 0; r < buf.length; r++) {
      const line = buf.getLine(r);
      if (!line) continue;
      const str = line.translateToString(true);
      if (line.isWrapped && logical.length) {
        logical[logical.length - 1] += str;
      } else {
        logical.push(str);
      }
    }
    while (logical.length && !logical[logical.length - 1].trim()) {
      logical.pop();
    }
    if (!logical.length) return '';
    const tail = logical.slice(-maxLogicalLines);
    return tail.join('\n').trim();
  }

  window.AnswerReaderEngine = Object.freeze({
    renderMarkdownToElement,
    parseLatexToMathML,
    extractRecentTerminalOutput,
  });
})();
