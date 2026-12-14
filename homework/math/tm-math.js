/*!
 * TeachMate Mathematics layer         homework/math/tm-math.js        Version 1.0.0
 *
 * ONE shared implementation for TeachMate (teacher) and TeachMate Office (student):
 *   - parse(text)        text -> blocks [{type:'text'|'math', ...}] (mixed text and mathematics)
 *   - renderInto(el, t)  safe rendering: ordinary text is ALWAYS a text node, only KaTeX output is HTML
 *   - enhance(textarea)  adds an "Equation" button, a "Tidy" button and a live preview to any textarea
 *   - openEditor(opts)   visual equation editor (toolbar of structures + LaTeX source + live preview)
 *
 * Storage format: the answer / question stays an ordinary string. Mathematics is kept as LaTeX
 * SOURCE between $...$ (inline) or $$...$$ (own line). Nothing rendered is ever stored, so the backend,
 * drafts and sync keep working unchanged and the original source is never lost.
 * Working that was typed or pasted WITHOUT delimiters (for example "\frac{d}{dx}[(x^2+3)^2] = ...")
 * is recognised automatically at display time, so old and new content render identically in both apps.
 *
 * Offline: KaTeX (vendor/katex.min.js, vendor/katex.min.css, vendor/fonts/*.woff2) is loaded from the
 * same folder as this file, never from a CDN. No network call is needed to render or edit equations.
 * Security: mathematics is rendered with KaTeX trust=false (no links, no HTML, no scripts) and plain text
 * is only ever inserted with createTextNode.
 */
(function (global) {
  'use strict';
  if (global.TMMath && global.TMMath.version) return;

  var VERSION = '1.0.0';
  var LIMITS = { source: 3000, segments: 250, text: 60000 };

  /* ───────────────────────── 1. parsing ───────────────────────── */

  // LaTeX commands we are willing to treat as mathematics when they appear in plain text.
  // Anything else starting with a backslash (a Windows path, say) is left alone.
  var COMMANDS = ('frac dfrac tfrac cfrac sqrt sum prod int iint iiint oint lim limsup liminf sup inf max min ' +
    'sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh coth log ln lg exp det gcd deg dim ker arg ' +
    'cdot times div pm mp leq geq le ge neq ne approx equiv sim simeq cong propto infty partial nabla ' +
    'alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi pi varpi rho varrho sigma varsigma tau upsilon phi varphi chi psi omega ' +
    'Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega ' +
    'left right big Big bigg Bigg text textbf textit mathrm mathbf mathit mathbb mathcal mathfrak operatorname ' +
    'vec hat bar overline underline overrightarrow overleftarrow widehat tilde dot ddot ' +
    'binom choose begin end quad qquad ldots cdots vdots ddots dots to rightarrow leftarrow leftrightarrow Rightarrow Leftarrow Leftrightarrow mapsto implies iff ' +
    'therefore because angle circ degree perp parallel triangle square in notin ni subset subseteq supset supseteq cup cap emptyset varnothing setminus ' +
    'forall exists neg land lor wedge vee oplus otimes ' +
    'lfloor rfloor lceil rceil langle rangle lvert rvert lVert rVert mid vert Vert colon prime backslash ' +
    'bmod pmod mod hline cases matrix pmatrix bmatrix vmatrix Vmatrix smallmatrix array aligned align gathered ' +
    'displaystyle textstyle scriptstyle limits nolimits stackrel overset underset substack xrightarrow xleftarrow ' +
    'not neq nless ngtr ll gg prec succ asymp doteq ' +
    'mathrel mathbin mathop mathord boldsymbol bm ' +
    'hspace hphantom phantom cancel bcancel xcancel sout').split(/\s+/);
  var COMMAND_SET = {}; COMMANDS.forEach(function (c) { if (c) COMMAND_SET[c] = true; });

  var STOP_WORDS = { a: 1, an: 1, and: 1, as: 1, at: 1, be: 1, by: 1, do: 1, if: 1, in: 1, is: 1, it: 1, of: 1, on: 1, or: 1, so: 1, to: 1, we: 1, the: 1, for: 1, are: 1, not: 1, then: 1, that: 1, this: 1, with: 1, find: 1, use: 1, using: 1, where: 1, when: 1, from: 1, into: 1, which: 1, can: 1, has: 1, have: 1, show: 1, hence: 1, thus: 1, since: 1, but: 1, you: 1, your: 1 };

  /**
   * Splits `text` into text and math blocks.
   * Explicit delimiters first ($$..$$, \[..\], $..$, \(..\)); and undelimited plain text is never scanned for equations. `\$` is a literal dollar sign.
   */
  function parse(text) {
    text = text == null ? '' : String(text);
    if (text.length > LIMITS.text) return [{ type: 'text', value: text, start: 0, end: text.length }];
    var blocks = [], i = 0, n = text.length, textStart = 0;
    function pushText(from, to) { if (to > from) blocks.push({ type: 'text', value: text.slice(from, to), start: from, end: to }); }
    while (i < n) {
      var ch = text.charAt(i), open = null, close = null, display = false, notation = false;
      if (ch === '⟦') { open = '⟦'; close = '⟧'; notation = true; }
      else if (ch === '$' && text.charAt(i + 1) === '$') { open = '$$'; close = '$$'; display = true; }
      else if (ch === '$') { open = '$'; close = '$'; }
      else if (ch === '\\' && text.charAt(i + 1) === '[') { open = '\\['; close = '\\]'; display = true; }
      else if (ch === '\\' && text.charAt(i + 1) === '(') { open = '\\('; close = '\\)'; }
      if (!open) { i++; continue; }
      var from = i + open.length, to = findClose(text, from, close);
      if (to < 0) { i += open.length; continue; }
      var inner = text.slice(from, to), valid = inner.trim().length > 0 && inner.length <= LIMITS.source;
      if (valid && open === '$') valid = !/^\s|\s$/.test(inner) && !/\n/.test(inner) && !/\d/.test(text.charAt(to + 1));
      if (!valid) { i += open.length; continue; }
      pushText(textStart, i);
      blocks.push({ type: 'math', source: inner.trim(), notation: notation, display: display, explicit: !notation, start: i, end: to + close.length });
      i = to + close.length; textStart = i;
    }
    pushText(textStart, n);
    return mergeText(blocks);
  }

  function findClose(text, from, close) {
    if (close === '⟧') return text.indexOf(close, from);
    var i = from;
    while (i < text.length) {
      if (text.charAt(i) === '\\') {
        if (close === '$' || close === '$$') { i += 2; continue; }
        if (text.substr(i, close.length) === close) return i;
        i += 2; continue;
      }
      if ((close === '$' || close === '$$') && text.substr(i, close.length) === close) return i;
      i++;
    }
    return -1;
  }

  function mergeText(blocks) {
    var out = [];
    blocks.forEach(function (b) {
      var last = out[out.length - 1];
      if (b.type === 'text' && last && last.type === 'text') { last.value += b.value; last.end = b.end; }
      else out.push(b);
    });
    return out;
  }

  // ── automatic detection of undelimited mathematics ──
  var BULLET = /^(\s*(?:[·•▪◦\-–*]|\d{1,2}[.)]|\([a-z0-9]{1,3}\))\s+)/;

  function tokenizeLine(line) {
    // split on whitespace, but never inside {...} (LaTeX arguments)
    var tokens = [], cur = '', depth = 0, startAt = 0;
    for (var i = 0; i < line.length; i++) {
      var ch = line.charAt(i);
      if (ch === '\\' && i + 1 < line.length) { if (!cur) startAt = i; cur += ch + line.charAt(i + 1); i++; continue; }
      if (ch === '{') depth++;
      else if (ch === '}' && depth > 0) depth--;
      if (/\s/.test(ch) && depth === 0) {
        if (cur) { tokens.push({ text: cur, start: startAt, end: i }); cur = ''; }
      } else { if (!cur) startAt = i; cur += ch; }
    }
    if (cur) tokens.push({ text: cur, start: startAt, end: line.length });
    return tokens;
  }

  function classify(token) {
    // 'strong' = certainly mathematics, 'weak' = may belong to a maths run, 'prose' = ordinary words
    var t = token;
    var hasCommand = false, unknownCommand = false;
    t.replace(/\\([A-Za-z]+)/g, function (m, name) { if (COMMAND_SET[name]) hasCommand = true; else unknownCommand = true; return m; });
    if (unknownCommand && !hasCommand) return 'prose';
    if (hasCommand) return 'strong';
    if (/\^/.test(t) && /[A-Za-z0-9)\]}]\^\s*[A-Za-z0-9({\\-]/.test(t)) return 'strong';
    if (/[A-Za-z0-9)]_\{|[A-Za-z]_[0-9A-Za-z]/.test(t) && !/[A-Za-z]{3,}_[A-Za-z]{2,}/.test(t)) return 'strong';
    // plain word of three or more letters (not a LaTeX command) is prose; so is a known stop word
    var stripped = t.replace(/\\[A-Za-z]+/g, '');
    var runs = stripped.match(/[A-Za-z]{3,}/g);
    if (runs) return 'prose';
    var words = stripped.match(/[A-Za-z]{2}/g);
    if (words && /^[A-Za-z]{2}[.,;:!?]?$/.test(stripped) && STOP_WORDS[stripped.replace(/[^A-Za-z]/g, '').toLowerCase()]) return 'prose';
    return 'weak';
  }

  function detect(value) {
    if (!/\\[A-Za-z]|\^|_/.test(value)) return [{ type: 'text', value: value, start: 0, end: value.length }];
    var pieces = [];
    var pos = 0, lineStart = 0, count = 0;
    var lines = value.split('\n');
    lines.forEach(function (line, idx) {
      var base = lineStart;
      lineStart += line.length + 1;
      var res = detectLine(line, base);
      res.forEach(function (p) { if (p.type === 'math') count++; pieces.push(p); });
      if (idx < lines.length - 1) pieces.push({ type: 'text', value: '\n', start: base + line.length, end: base + line.length + 1 });
    });
    if (count > LIMITS.segments) return [{ type: 'text', value: value, start: 0, end: value.length }];
    return pieces.length ? mergeText(pieces) : [{ type: 'text', value: value, start: 0, end: value.length }];
  }

  function detectLine(line, base) {
    function textPiece(a, b) { return { type: 'text', value: line.slice(a, b), start: base + a, end: base + b }; }
    if (!/\\[A-Za-z]|\^|_/.test(line)) return [textPiece(0, line.length)];
    var prefix = (line.match(BULLET) || [''])[0];
    var tokens = tokenizeLine(line.slice(prefix.length));
    tokens.forEach(function (t) { t.start += prefix.length; t.end += prefix.length; t.kind = classify(t.text); });
    // a prose label ending in a colon is never part of the equation
    var out = [], idx = 0, cursor = 0;
    if (!tokens.length) return [textPiece(0, line.length)];
    while (idx < tokens.length) {
      if (tokens[idx].kind !== 'strong') { idx++; continue; }
      var a = idx, b = idx;
      while (a > 0 && tokens[a - 1].kind === 'weak') a--;
      while (b + 1 < tokens.length && tokens[b + 1].kind !== 'prose') b++;
      // trim weak edge tokens that are only punctuation or a lone connector
      while (a < idx && /^[(\[,;:.]*$/.test(tokens[a].text)) a++;
      var from = tokens[a].start, to = tokens[b].end;
      var tail = line.slice(from, to), trailing = '';
      var mt = tail.match(/[.,;:!?]+$/);
      if (mt && tail.charAt(tail.length - mt[0].length - 1) !== '\\') { trailing = mt[0]; tail = tail.slice(0, tail.length - trailing.length); }
      if (!tail.trim()) { idx = b + 1; continue; }
      if (from > cursor) out.push(textPiece(cursor, from));
      var wholeLine = a === 0 && b === tokens.length - 1;
      var display = wholeLine && (/\\(frac|dfrac|sum|int|lim|left|begin|prod|binom)\b/.test(tail) || tail.length > 46);
      if (tail.length > LIMITS.source) { idx = b + 1; continue; }
      out.push({ type: 'math', source: tail.trim(), display: !!display, start: base + from, end: base + from + tail.length });
      cursor = from + tail.length;
      idx = b + 1;
    }
    if (cursor < line.length) out.push(textPiece(cursor, line.length));
    if (!out.length) return [textPiece(0, line.length)];
    return out;
  }

  /*
   * Compact, deterministic notation grammar. It accepts nested grouping,
   * bracketed fractions, powers/subscripts, common operators, Greek symbols,
   * chemical element tokens and SI unit symbols. It never examines prose.
   */
  function notationToTex(source) {
    source = String(source == null ? '' : source).trim();
    if (!source || source.length > LIMITS.source) throw new Error('Enter notation of up to 3,000 characters.');
    var bs = String.fromCharCode(92);
    var greek = {alpha:'alpha',beta:'beta',gamma:'gamma',delta:'delta',theta:'theta',lambda:'lambda',mu:'mu',pi:'pi',rho:'rho',sigma:'sigma',phi:'phi',omega:'omega',Delta:'Delta',Sigma:'Sigma',Omega:'Omega'};
    var unitList = 'm s kg g A K mol cd Hz rad sr N Pa J W C V F ohm Ω S Wb T H lm lx Bq Gy Sv kat L l min h d eV';
    var units = Object.create(null); unitList.split(/\s+/).forEach(function(x){units[x]=true;});
    var prefixes = ['da','Q','R','Y','Z','E','P','T','G','M','k','h','d','c','m','µ','u','n','p','f','a','z','y','r','q'];
    var elements = Object.create(null);
    ('H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv Ts Og').split(/\s+/).forEach(function(x){elements[x]=true;});
    function isUnit(w){if(units[w])return true;for(var j=0;j<prefixes.length;j++){var p=prefixes[j];if(w.indexOf(p)===0&&units[w.slice(p.length)])return true;}return false;}
    function closeAt(s,start){var pairs={'(':')','[':']','{':'}'},stack=[pairs[s.charAt(start)]];if(!stack[0])throw new Error('Unexpected closing bracket.');for(var k=start+1;k<s.length;k++){var ch=s.charAt(k);if(pairs[ch])stack.push(pairs[ch]);else if(ch===')'||ch===']'||ch==='}'){if(stack.pop()!==ch)throw new Error('The brackets do not match.');if(!stack.length)return k;}}throw new Error('A closing bracket is missing.');}
    function slashAt(s){var stack=[],found=-1;for(var k=0;k<s.length;k++){var ch=s.charAt(k);if(ch==='(')stack.push(')');else if(ch==='[')stack.push(']');else if(ch==='{')stack.push('}');else if(ch===')'||ch===']'||ch==='}')stack.pop();else if(!stack.length&&ch==='/'){if(found>=0)return -1;found=k;}}return found;}
    function additive(s){var stack=[];for(var k=0;k<s.length;k++){var ch=s.charAt(k);if(ch==='(')stack.push(')');else if(ch==='[')stack.push(']');else if(ch==='{')stack.push('}');else if(ch===')'||ch===']'||ch==='}')stack.pop();else if(!stack.length&&(ch==='+'||ch==='='||(ch==='-'&&k>0&&!/[eE]/.test(s.charAt(k-1)))))return true;}return false;}
    function formula(w){var re=/([A-Z][a-z]?)(\d*)/g,m,out='',pos=0;while((m=re.exec(w))){if(m.index!==pos||!elements[m[1]])return null;out+=bs+'mathrm{'+m[1]+'}'+(m[2]?'_{'+m[2]+'}':'');pos=re.lastIndex;}return pos===w.length&&pos?out:null;}
    function atom(s,i){var ch=s.charAt(i);if(ch==='('||ch==='['||ch==='{'){var end=closeAt(s,i);return{tex:render(s.slice(i+1,end)),end:end+1};}var num=s.slice(i).match(/^(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:[eE][+-]?\d+)?/);if(num)return{tex:num[0],end:i+num[0].length};var w=s.slice(i).match(/^[A-Za-zµΩ]+/);if(w){var word=w[0],f=formula(word);return{tex:greek[word]?bs+greek[word]:isUnit(word)?bs+'mathrm{'+word+'}':f||word,end:i+word.length};}throw new Error('Add a value after the power or subscript.');}
    function render(s){
      var out='',i=0,prior=false;
      while(i<s.length){
        var ch=s.charAt(i);
        if(/\s/.test(ch)){out+='\\\\,';i++;prior=false;continue;}
        if(ch==='('||ch==='['||ch==='{'){
          var end=closeAt(s,i),inner=s.slice(i+1,end),slash=slashAt(inner);
          if(prior)out+=bs+'cdot ';
          if(slash>=0&&!additive(inner)){var num=inner.slice(0,slash).trim(),den=inner.slice(slash+1).trim();if(!num||!den)throw new Error('A fraction needs a numerator and denominator.');out+=bs+'frac{'+render(num)+'}{'+render(den)+'}';}
          else{var left=ch==='('?bs+'left(':ch==='['?bs+'left[':bs+'left\\\\{',right=ch==='('?bs+'right)':ch==='['?bs+'right]':bs+'right\\\\}';out+=left+render(inner)+right;}
          i=end+1;var trailing=s.slice(i).match(/^\d+/);if(trailing){out+='_{'+trailing[0]+'}';i+=trailing[0].length;}prior=true;continue;
        }
        if(ch==='^'||ch==='_'){var a=atom(s,i+1);out+=ch+'{'+a.tex+'}';i=a.end;prior=true;continue;}
        if(s.slice(i,i+3)==='<->'){out+=bs+'leftrightarrow ';i+=3;prior=false;continue;}
        if(s.slice(i,i+2)==='->'){out+=bs+'rightarrow ';i+=2;prior=false;continue;}
        if(s.slice(i,i+2)==='<='){out+=bs+'leq ';i+=2;prior=false;continue;}
        if(s.slice(i,i+2)==='>='){out+=bs+'geq ';i+=2;prior=false;continue;}
        if(s.slice(i,i+2)==='!='){out+=bs+'ne ';i+=2;prior=false;continue;}
        var number=s.slice(i).match(/^(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:[eE][+-]?\d+)?/);
        if(number){out+=number[0].replace(',','{,}');i+=number[0].length;prior=true;continue;}
        var wm=s.slice(i).match(/^[A-Za-zµΩ]+/);
        if(wm){var word=wm[0],f=formula(word);if(word==='sqrt'&&/[([{]/.test(s.charAt(i+word.length))){var st=i+word.length,ce=closeAt(s,st);out+=bs+'sqrt{'+render(s.slice(st+1,ce))+'}';i=ce+1;prior=true;continue;}if(prior&&(isUnit(word)||f))out+='\\\\,';out+=greek[word]?bs+greek[word]:isUnit(word)?bs+'mathrm{'+word+'}':f||word;i+=word.length;prior=true;continue;}
        var ops={'+':' + ','-':' - ','*':bs+'times ','×':bs+'times ','·':bs+'cdot ','/':' / ','÷':bs+'div ','=':' = ','<':' < ','>':' > ','≤':bs+'leq ','≥':bs+'geq ','≠':bs+'ne ','≈':bs+'approx ','±':bs+'pm ','∞':bs+'infty ','∑':bs+'sum ','∫':bs+'int ','∂':bs+'partial ','∇':bs+'nabla ','→':bs+'rightarrow ','←':bs+'leftarrow ','↔':bs+'leftrightarrow ','⇌':bs+'rightleftharpoons ','°':'^{'+bs+'circ}','%':bs+'%','π':bs+'pi ','&':bs+'&','|':bs+'mid '};
        if(ops[ch]){out+=ops[ch];i++;prior=false;continue;}
        if(ch===','){out+=',';i++;prior=false;continue;}if(ch===';'){out+='\\\\;';i++;prior=false;continue;}if(ch==='.'){out+='.';i++;prior=false;continue;}if(ch==="'"){out+='^{'+bs+'prime}';i++;prior=true;continue;}
        throw new Error('Unsupported notation symbol: '+ch);
      }
      return out;
    }
    return render(source);
  }

  /** Same content, with every recognised equation wrapped in explicit delimiters. */
  function normalize(text) {
    text = text == null ? '' : String(text);
    return parse(text).map(function (b) {
      if (b.type === 'text') return b.value;
      if (b.notation) return '⟦' + b.source + '⟧';
      if (b.explicit) return text.slice(b.start, b.end);
      return b.display ? '$$' + b.source + '$$' : '$' + b.source + '$';
    }).join('');
  }

  /** Readable plain text (for notifications, previews, accessibility fall-back). */
  function toPlain(text) {
    return parse(text).map(function (b) { return b.type === 'text' ? b.value : b.source; }).join('');
  }

  function hasMath(text) { return parse(text).some(function (b) { return b.type === 'math'; }); }

  /* ───────────────────────── 2. KaTeX loading and rendering ───────────────────────── */

  var doc = global.document;
  var baseUrl = (function () {
    try {
      var s = doc && doc.currentScript && doc.currentScript.src;
      if (s) return s.slice(0, s.lastIndexOf('/') + 1);
    } catch (e) { /* ignore */ }
    return '';
  })();

  var katexState = { status: 'idle', callbacks: [] };
  function loadKatex() {
    if (global.katex && global.katex.renderToString) return Promise.resolve(global.katex);
    if (katexState.promise) return katexState.promise;
    if (!doc) return Promise.reject(new Error('no document'));
    katexState.promise = new Promise(function (resolve, reject) {
      var link = doc.createElement('link');
      link.rel = 'stylesheet'; link.href = baseUrl + 'Vendor/katex.min.css';
      doc.head.appendChild(link);
      var s = doc.createElement('script');
      s.src = baseUrl + 'Vendor/katex.min.js'; s.async = true;
      s.onload = function () { global.katex ? resolve(global.katex) : reject(new Error('KaTeX missing')); };
      s.onerror = function () { katexState.promise = null; reject(new Error('KaTeX could not be loaded')); };
      doc.head.appendChild(s);
    });
    return katexState.promise;
  }

  var RENDER_OPTIONS = { throwOnError: true, strict: 'ignore', trust: false, output: 'html', maxSize: 30, maxExpand: 250, minRuleThickness: 0.04 };

  function renderTo(el, source, display) {
    var html = global.katex.renderToString(source, Object.assign({ displayMode: !!display }, RENDER_OPTIONS));
    el.innerHTML = html;   // KaTeX output only (trust=false: no links, scripts or raw HTML can come out of it)
    el.classList.remove('tmm-pending'); el.classList.remove('tmm-fail');
  }

  function hydrate(root) {
    if (!global.katex) return;
    var nodes = (root || doc).querySelectorAll('.tmm-pending');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      try { renderTo(el, el.getAttribute('data-tex') || '', el.getAttribute('data-display') === '1'); }
      catch (e) { el.classList.remove('tmm-pending'); el.classList.add('tmm-fail'); el.textContent = el.getAttribute('data-source') || el.getAttribute('data-tex') || ''; el.title = 'This notation could not be displayed'; }
    }
  }

  function mathNode(source, display) {
    var el = doc.createElement(display ? 'div' : 'span');
    el.className = 'tmm-math ' + (display ? 'tmm-display' : 'tmm-inline') + ' tmm-pending';
    el.setAttribute('data-tex', source); el.setAttribute('data-source', arguments.length > 2 ? arguments[2] : source); el.setAttribute('data-display', display ? '1' : '0');
    el.setAttribute('role', 'img'); el.setAttribute('aria-label', arguments.length > 2 ? arguments[2] : source);
    el.textContent = arguments.length > 2 ? arguments[2] : source;
    return el;
  }

  /** Replaces the children of `el` with the safe rendering of `text`. */
  function renderInto(el, text, options) {
    if (!el) return el;
    while (el.firstChild) el.removeChild(el.firstChild);
    el.classList.add('tmm');
    var blocks = parse(text);
    var needsMath = false;
    blocks.forEach(function (b) {
      if (b.type === 'text') el.appendChild(doc.createTextNode(b.value));
      else { needsMath = true; try { el.appendChild(mathNode(b.notation ? notationToTex(b.source) : b.source, b.display, b.source)); } catch (error) { var invalid = doc.createElement('span'); invalid.className = 'tmm-fail'; invalid.textContent = '⟦' + b.source + '⟧'; invalid.title = error && error.message ? error.message : 'Invalid notation'; invalid.setAttribute('role', 'img'); invalid.setAttribute('aria-label', invalid.title); el.appendChild(invalid); } }
    });
    if (needsMath) loadKatex().then(function () { hydrate(el); }).catch(function () { /* source stays visible */ });
    return el;
  }

  /* ───────────────────────── 3. editor ───────────────────────── */

  var HOLE = '□';
  var GROUPS = [
    { id: 'basic', label: 'Basic', items: [
      ['\\frac{□}{□}', 'Fraction'], ['□^{□}', 'Power'], ['□_{□}', 'Subscript'], ['\\sqrt{□}', 'Square root'], ['\\sqrt[□]{□}', 'Nth root'],
      ['\\left(□\\right)', 'Brackets'], ['\\left|□\\right|', 'Modulus'], ['\\times', 'Times'], ['\\div', 'Divide'], ['\\pm', 'Plus or minus'],
      ['\\neq', 'Not equal'], ['\\approx', 'Approximately'], ['\\leq', 'Less or equal'], ['\\geq', 'Greater or equal'], ['\\%', 'Percent'], ['^{\\circ}', 'Degrees'], ['\\pi', 'Pi'], ['\\infty', 'Infinity'] ] },
    { id: 'algebra', label: 'Algebra', items: [
      ['\\begin{cases} □ \\\\ □ \\end{cases}', 'Simultaneous'], ['x=\\frac{-b\\pm\\sqrt{b^{2}-4ac}}{2a}', 'Quadratic formula'], ['\\therefore', 'Therefore'], ['\\because', 'Because'],
      ['\\in', 'In'], ['\\notin', 'Not in'], ['\\mathbb{R}', 'Reals'], ['\\mathbb{Z}', 'Integers'], ['\\mathbb{N}', 'Naturals'], ['\\mathbb{Q}', 'Rationals'],
      ['\\subset', 'Subset'], ['\\cup', 'Union'], ['\\cap', 'Intersection'], ['\\emptyset', 'Empty set'], ['\\left\\{□\\right\\}', 'Set'], ['\\log_{□}\\left(□\\right)', 'Log base'] ] },
    { id: 'calculus', label: 'Calculus', items: [
      ['\\frac{d}{dx}\\left[□\\right]', 'd/dx'], ['\\frac{dy}{dx}', 'dy/dx'], ['\\frac{d^{2}y}{dx^{2}}', 'Second derivative'], ["f'(x)", "f prime"],
      ['\\int □\\,dx', 'Integral'], ['\\int_{□}^{□} □\\,dx', 'Definite integral'], ['\\lim_{x\\to □} □', 'Limit'], ['\\sum_{n=□}^{□} □', 'Sum'], ['\\prod_{n=□}^{□} □', 'Product'],
      ['\\frac{\\partial □}{\\partial □}', 'Partial'], ['\\left.□\\right|_{□}^{□}', 'Evaluate between'], ['\\cdot', 'Dot'], ['\\to', 'Arrow'] ] },
    { id: 'trig', label: 'Trig & log', items: [
      ['\\sin\\left(□\\right)', 'sin'], ['\\cos\\left(□\\right)', 'cos'], ['\\tan\\left(□\\right)', 'tan'], ['\\sec\\left(□\\right)', 'sec'], ['\\csc\\left(□\\right)', 'csc'], ['\\cot\\left(□\\right)', 'cot'],
      ['\\sin^{2}\\left(□\\right)', 'sin squared'], ['\\cos^{2}\\left(□\\right)', 'cos squared'], ['\\sin^{-1}\\left(□\\right)', 'sin inverse'], ['\\arctan\\left(□\\right)', 'arctan'],
      ['\\ln\\left(□\\right)', 'ln'], ['\\log\\left(□\\right)', 'log'], ['e^{□}', 'e to the power'], ['\\theta', 'theta'] ] },
    { id: 'greek', label: 'Greek', items: ['\\alpha', '\\beta', '\\gamma', '\\delta', '\\epsilon', '\\theta', '\\lambda', '\\mu', '\\pi', '\\rho', '\\sigma', '\\phi', '\\omega', '\\Delta', '\\Sigma', '\\Omega', '\\Theta', '\\Pi']
        .map(function (t) { return [t, t.slice(1)]; }) },
    { id: 'shapes', label: 'Geometry', items: [
      ['\\angle □', 'Angle'], ['\\triangle □', 'Triangle'], ['\\perp', 'Perpendicular'], ['\\parallel', 'Parallel'], ['\\cong', 'Congruent'], ['\\sim', 'Similar'],
      ['\\overrightarrow{□}', 'Vector arrow'], ['\\vec{□}', 'Vector'], ['\\hat{□}', 'Hat'], ['\\bar{□}', 'Bar'], ['\\overline{□}', 'Line over'], ['\\degree', 'Degree'] ] },
    { id: 'matrix', label: 'Matrices', items: [
      ['\\begin{pmatrix} □ & □ \\\\ □ & □ \\end{pmatrix}', '2 by 2'], ['\\begin{pmatrix} □ & □ & □ \\\\ □ & □ & □ \\\\ □ & □ & □ \\end{pmatrix}', '3 by 3'],
      ['\\begin{vmatrix} □ & □ \\\\ □ & □ \\end{vmatrix}', 'Determinant'], ['\\begin{pmatrix} □ \\\\ □ \\end{pmatrix}', 'Column vector'] ] }
  ];

  var EDITOR_CSS_ID = 'tmm-editor-css';
  function ensureStyles() {
    if (!doc || doc.getElementById(EDITOR_CSS_ID) || !baseUrl) return;
    var l = doc.createElement('link'); l.id = EDITOR_CSS_ID; l.rel = 'stylesheet'; l.href = baseUrl + 'tm-math.css';
    doc.head.appendChild(l);
  }

  function el(tag, attrs, children) {
    var node = doc.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      var v = attrs[k];
      if (k === 'text') node.textContent = v;
      else if (k === 'class') node.className = v;
      else if (k.slice(0, 2) === 'on' && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) node.setAttribute(k, v === true ? '' : v);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(typeof c === 'string' ? doc.createTextNode(c) : c); });
    return node;
  }

  function setNativeValue(textarea, value) {
    var proto = Object.getPrototypeOf(textarea);
    var setter = Object.getOwnPropertyDescriptor(proto, 'value');
    if (setter && setter.set) setter.set.call(textarea, value); else textarea.value = value;
    textarea.dispatchEvent(new global.Event('input', { bubbles: true }));
  }

  var DRAFT_KEY = 'tmmath.editor.draft';
  function draftGet() { try { return global.localStorage.getItem(DRAFT_KEY) || ''; } catch (e) { return ''; } }
  function draftSet(v) { try { if (v) global.localStorage.setItem(DRAFT_KEY, v); else global.localStorage.removeItem(DRAFT_KEY); } catch (e) { /* storage unavailable */ } }

  /**
   * Opens the equation editor.
   * options: { initial: string, display: boolean, title, onInsert(source, display), onClose() }
   */
  function openEditor(options) {
    options = options || {};
    ensureStyles();
    var previouslyFocused = doc.activeElement;
    var state = { display: !!options.display };
    var source = el('textarea', { class: 'tmm-source', rows: '3', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off',
      'aria-label': 'Equation in LaTeX', placeholder: 'Choose a structure above, or type / paste LaTeX such as \\frac{x^2+3}{x+1}' });
    source.value = options.initial || draftGet();
    var preview = el('div', { class: 'tmm-preview-box', 'aria-live': 'polite' });
    var hint = el('p', { class: 'tmm-hint' });
    var insertBtn = el('button', { type: 'button', class: 'tmm-btn tmm-btn-primary', text: options.initial ? 'Update equation' : 'Insert equation' });
    var displayBox = el('input', { type: 'checkbox', id: 'tmm-display-' + Date.now() });
    displayBox.checked = state.display;
    var tabs = el('div', { class: 'tmm-tabs', role: 'tablist' });
    var palette = el('div', { class: 'tmm-palette', role: 'group', 'aria-label': 'Equation structures' });
    var activeGroup = 0;

    function previewNow() {
      var src = source.value.trim();
      draftSet(options.initial ? '' : src);
      var holes = (src.match(/□/g) || []).length;
      insertBtn.disabled = !src || holes > 0;
      hint.textContent = holes ? 'Fill in or delete the ' + holes + ' empty box' + (holes > 1 ? 'es' : '') + ' (□) first.' : '';
      if (!src) { preview.textContent = 'Your equation appears here.'; preview.className = 'tmm-preview-box is-empty'; return; }
      preview.className = 'tmm-preview-box';
      loadKatex().then(function () {
        try {
          preview.innerHTML = global.katex.renderToString(src, Object.assign({}, RENDER_OPTIONS, { displayMode: true }));
        } catch (e) {
          preview.className = 'tmm-preview-box is-error';
          preview.textContent = 'Check the brackets and commands: ' + String(e && e.message ? e.message : e).replace(/^KaTeX parse error:\s*/, '').slice(0, 140);
          insertBtn.disabled = true;
        }
      }).catch(function () { preview.textContent = src; });
    }
    var timer = null;
    source.addEventListener('input', function () { global.clearTimeout(timer); timer = global.setTimeout(previewNow, 120); });

    function insertAtCursor(tex) {
      var s = source.selectionStart, e = source.selectionEnd, v = source.value;
      var chunk = tex;
      // wrap a current selection into the first box
      if (s !== e && chunk.indexOf(HOLE) >= 0) chunk = chunk.replace(HOLE, v.slice(s, e));
      source.value = v.slice(0, s) + chunk + v.slice(e);
      var first = chunk.indexOf(HOLE);
      source.focus();
      if (first >= 0 && !(s !== e)) source.setSelectionRange(s + first, s + first + 1);
      else source.setSelectionRange(s + chunk.length, s + chunk.length);
      previewNow();
    }
    function nextHole() {
      var v = source.value, from = source.selectionEnd, at = v.indexOf(HOLE, from);
      if (at < 0) at = v.indexOf(HOLE);
      if (at >= 0) { source.focus(); source.setSelectionRange(at, at + 1); }
    }
    source.addEventListener('keydown', function (e) {
      if (e.key === 'Tab' && !e.shiftKey && source.value.indexOf(HOLE) >= 0) { e.preventDefault(); nextHole(); }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !insertBtn.disabled) { e.preventDefault(); finish(true); }
    });

    function paintPalette() {
      palette.textContent = '';
      GROUPS[activeGroup].items.forEach(function (item) {
        var tex = item[0], name = item[1];
        var b = el('button', { type: 'button', class: 'tmm-key', title: name, 'aria-label': name, onclick: function () { insertAtCursor(tex); } });
        b.setAttribute('data-tex', tex.replace(/□/g, '\\square'));
        b.textContent = name;
        palette.appendChild(b);
      });
      loadKatex().then(function () {
        Array.prototype.forEach.call(palette.children, function (b) {
          try { b.innerHTML = global.katex.renderToString(b.getAttribute('data-tex'), Object.assign({}, RENDER_OPTIONS, { displayMode: false })); } catch (e) { /* keep the text name */ }
        });
      }).catch(function () { /* names stay */ });
    }
    GROUPS.forEach(function (g, idx) {
      tabs.appendChild(el('button', { type: 'button', role: 'tab', class: 'tmm-tab' + (idx === 0 ? ' is-on' : ''), text: g.label, onclick: function () {
        activeGroup = idx; Array.prototype.forEach.call(tabs.children, function (t, i) { t.classList.toggle('is-on', i === idx); t.setAttribute('aria-selected', i === idx ? 'true' : 'false'); }); paintPalette();
      } }));
    });

    var back = el('div', { class: 'tmm-back' });
    var dialog = el('div', { class: 'tmm-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': options.title || 'Equation editor' });
    function finish(insert) {
      global.clearTimeout(timer);
      var value = source.value.trim();
      if (insert && value && source.value.indexOf(HOLE) < 0) { draftSet(''); if (options.onInsert) options.onInsert(value, displayBox.checked); }
      back.parentNode && back.parentNode.removeChild(back);
      doc.removeEventListener('keydown', onKey, true);
      if (options.onClose) options.onClose();
      try { previouslyFocused && previouslyFocused.focus && previouslyFocused.focus(); } catch (e) { /* ignore */ }
    }
    function onKey(e) {
      if (e.key === 'Escape') { e.stopPropagation(); finish(false); return; }
      if (e.key === 'Tab') { // keep focus inside the dialog
        var f = dialog.querySelectorAll('button:not([disabled]), textarea, input');
        if (!f.length) return;
        var first = f[0], last = f[f.length - 1];
        if (source.value.indexOf(HOLE) >= 0 && doc.activeElement === source && !e.shiftKey) return;
        if (e.shiftKey && doc.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && doc.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    }
    doc.addEventListener('keydown', onKey, true);
    insertBtn.addEventListener('click', function () { finish(true); });
    dialog.appendChild(el('div', { class: 'tmm-head' }, [
      el('strong', { class: 'tmm-title', text: options.title || 'Equation' }),
      el('button', { type: 'button', class: 'tmm-close', 'aria-label': 'Close', text: '×', onclick: function () { finish(false); } })]));
    dialog.appendChild(preview);
    dialog.appendChild(tabs);
    dialog.appendChild(palette);
    dialog.appendChild(el('label', { class: 'tmm-label', text: 'Equation source (LaTeX)' }));
    dialog.appendChild(source);
    dialog.appendChild(hint);
    dialog.appendChild(el('div', { class: 'tmm-actions' }, [
      el('label', { class: 'tmm-check' }, [displayBox, ' Show on its own line']),
      el('button', { type: 'button', class: 'tmm-btn', text: 'Next □', title: 'Jump to the next empty box (Tab)', onclick: nextHole }),
      el('button', { type: 'button', class: 'tmm-btn', text: 'Cancel', onclick: function () { finish(false); } }),
      insertBtn]));
    back.appendChild(dialog);
    back.addEventListener('mousedown', function (e) { if (e.target === back) finish(false); });
    doc.body.appendChild(back);
    paintPalette(); previewNow();
    global.setTimeout(function () { source.focus(); var h = source.value.indexOf(HOLE); if (h >= 0) source.setSelectionRange(h, h + 1); }, 30);
    return { close: function () { finish(false); } };
  }

  /**
   * Adds an equation button, a tidy button and a live preview to a textarea. Works with plain DOM and with
   * React / htm textareas (pass `mount`, an empty element React does not manage, to avoid fighting its tree).
   * Returns a function that removes everything again.
   */
  function enhance(textarea, options) {
    options = options || {};
    if (!textarea || !doc) return function () {};
    if (textarea.__tmmEnhanced) return textarea.__tmmEnhanced;
    ensureStyles();
    var host = options.mount || el('div', { class: 'tmm-bar-host' });
    if (!options.mount) textarea.parentNode.insertBefore(host, textarea.nextSibling);
    host.classList.add('tmm-bar-host');
    var previewBox = el('div', { class: 'tmm-live', hidden: true });
    var label = el('div', { class: 'tmm-live-label', text: 'How it will look' });
    var liveBody = el('div', { class: 'tmm-live-body' });
    previewBox.appendChild(label); previewBox.appendChild(liveBody);
    var tidy = el('button', { type: 'button', class: 'tmm-chip', text: 'Tidy equations', title: 'Wrap detected equations so they are saved as maths', hidden: true });
    var equation = el('button', { type: 'button', class: 'tmm-chip tmm-chip-main', 'aria-haspopup': 'dialog' }, [el('span', { 'aria-hidden': 'true', text: '∑ ' }), 'Equation']);
    host.appendChild(el('div', { class: 'tmm-bar' }, [equation, tidy]));
    host.appendChild(previewBox);

    function refresh() {
      var v = textarea.value || '';
      var blocks = parse(v);
      var any = blocks.some(function (b) { return b.type === 'math'; });
      previewBox.hidden = !any;
      tidy.hidden = !any || normalize(v) === v;
      if (any) renderInto(liveBody, v);
    }
    var timer = null;
    function schedule() { global.clearTimeout(timer); timer = global.setTimeout(refresh, 150); }
    textarea.addEventListener('input', schedule);
    textarea.addEventListener('change', schedule);
    tidy.addEventListener('click', function () { setNativeValue(textarea, normalize(textarea.value)); });
    equation.addEventListener('click', function () {
      var v = textarea.value, s = textarea.selectionStart == null ? v.length : textarea.selectionStart, e = textarea.selectionEnd == null ? s : textarea.selectionEnd;
      var target = null;
      parse(v).forEach(function (b) { if (b.type === 'math' && s >= b.start && s <= b.end && e <= b.end) target = b; });
      openEditor({
        initial: target ? target.source : '', display: target ? !!target.display : false,
        onInsert: function (src, display) {
          var wrapped = display ? '$$' + src + '$$' : '$' + src + '$';
          var from = target ? target.start : s, to = target ? target.end : e;
          var needsSpaceBefore = !target && from > 0 && !/[\s(\[{]$/.test(v.slice(0, from)) && !display;
          var out = v.slice(0, from) + (needsSpaceBefore ? ' ' : '') + (display && from > 0 && v.charAt(from - 1) !== '\n' ? '\n' : '') + wrapped + (display ? '\n' : '') + v.slice(to);
          setNativeValue(textarea, out);
          try { textarea.focus(); } catch (err) { /* ignore */ }
        }
      });
    });
    refresh();
    var cleanup = function () {
      global.clearTimeout(timer);
      textarea.removeEventListener('input', schedule); textarea.removeEventListener('change', schedule);
      if (!options.mount && host.parentNode) host.parentNode.removeChild(host); else host.textContent = '';
      textarea.__tmmEnhanced = null; textarea.__tmmRefresh = null;
    };
    textarea.__tmmEnhanced = cleanup;
    textarea.__tmmRefresh = refresh;   // lets a framework tell us the value was changed from outside
    return cleanup;
  }

  var api = {
    version: VERSION, parse: parse, normalize: normalize, toPlain: toPlain, hasMath: hasMath,
    renderInto: renderInto, hydrate: hydrate, enhance: enhance, openEditor: openEditor,
    ready: function () { return loadKatex(); }, baseUrl: function () { return baseUrl; },
    _groups: GROUPS
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  global.TMMath = api;
  if (doc && global.Event) {
    ensureStyles();
    try { global.dispatchEvent(new global.Event('tmmath-ready')); } catch (e) { /* ignore */ }
  }
})(typeof window !== 'undefined' ? window : globalThis);
