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
    function atom(s,i){var ch=s.charAt(i);if(ch==='('||ch==='['||ch==='{'){var end=closeAt(s,i),inner=s.slice(i+1,end).trim();return{tex:/^[0-9]+[+-]$/.test(inner)?inner:render(inner),end:end+1};}var num=s.slice(i).match(/^(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:[eE][+-]?\d+)?/);if(num)return{tex:num[0],end:i+num[0].length};var w=s.slice(i).match(/^[A-Za-zµμΩ]+\d*/);if(w){var word=w[0],f=formula(word);return{tex:greek[word]?bs+greek[word]:isUnit(word)?bs+'mathrm{'+word+'}':f||word,end:i+word.length};}throw new Error('Add a value after the power or subscript.');}
    function splitTop(s,separator){var parts=[],stack=[],start=0;for(var z=0;z<s.length;z++){var ch=s.charAt(z);if(ch==='(')stack.push(')');else if(ch==='[')stack.push(']');else if(ch==='{')stack.push('}');else if(ch===')'||ch===']'||ch==='}')stack.pop();else if(!stack.length&&ch===separator){parts.push(s.slice(start,z));start=z+1;}}parts.push(s.slice(start));return parts;}
    function render(s){
      var out='',i=0,prior=false,previousChemical=false;
      while(i<s.length){
        var ch=s.charAt(i);
        if(/\s/.test(ch)){out+='\\,';i++;prior=false;previousChemical=false;continue;}
        if(ch==='('||ch==='['||ch==='{'){
          var end=closeAt(s,i),inner=s.slice(i+1,end),slash=slashAt(inner);
          if(prior&&!previousChemical)out+=bs+'cdot ';
          if(slash>=0&&!additive(inner)){var num=inner.slice(0,slash).trim(),den=inner.slice(slash+1).trim();if(!num||!den)throw new Error('A fraction needs a numerator and denominator.');out+=bs+'frac{'+render(num)+'}{'+render(den)+'}';}
          else{var left=ch==='('?bs+'left(':ch==='['?bs+'left[':bs+'left\\{',right=ch==='('?bs+'right)':ch==='['?bs+'right]':bs+'right\\}';out+=left+render(inner)+right;}
          i=end+1;var trailing=s.slice(i).match(/^\d+/);if(trailing){out+='_{'+trailing[0]+'}';i+=trailing[0].length;}prior=true;continue;
        }
        if(ch==='^'||ch==='_'){var a=atom(s,i+1);out+=ch+'{'+a.tex+'}';i=a.end;prior=true;continue;}
        if(s.slice(i,i+3)==='<->'){out+=bs+'leftrightarrow ';i+=3;prior=false;continue;}
        if(s.slice(i,i+2)==='->'){out+=bs+'rightarrow ';i+=2;prior=false;continue;}
        if(s.slice(i,i+2)==='<='){out+=bs+'leq ';i+=2;prior=false;continue;}
        if(s.slice(i,i+2)==='>='){out+=bs+'geq ';i+=2;prior=false;continue;}
        if(s.slice(i,i+2)==='!='){out+=bs+'ne ';i+=2;prior=false;previousChemical=false;continue;}
        var number=s.slice(i).match(/^(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:[eE][+-]?\d+)?/);
        if(number){out+=number[0].replace(',','{,}');i+=number[0].length;prior=true;previousChemical=false;continue;}
        var wm=s.slice(i).match(/^[A-Za-zµμΩ]+\d*/);
        if(wm){
          var word=wm[0],f=formula(word);
          if(word==='matrix'&&/[([{]/.test(s.charAt(i+word.length))){
            var matrixStart=i+word.length,matrixEnd=closeAt(s,matrixStart);
            var matrixRows=splitTop(s.slice(matrixStart+1,matrixEnd),';');
            var matrixCells=matrixRows.map(function(row){row=row.trim();if(/^[([{]/.test(row)){var rowEnd=closeAt(row,0);if(rowEnd===row.length-1)row=row.slice(1,-1);}return splitTop(row,',');});
            var matrixWidth=matrixCells[0].length;
            if(!matrixWidth||matrixCells.some(function(row){return row.length!==matrixWidth||row.some(function(cell){return !cell.trim();});}))throw new Error('A matrix needs the same number of values in every row.');
            out+=bs+'begin{bmatrix}'+matrixCells.map(function(row){return row.map(function(cell){return render(cell.trim());}).join(' & ');}).join(bs+bs+' ')+bs+'end{bmatrix}';
            i=matrixEnd+1;prior=true;previousChemical=false;continue;
          }
          if(word==='sqrt'&&/[([{]/.test(s.charAt(i+word.length))){
            var rootStart=i+word.length,rootEnd=closeAt(s,rootStart);
            out+=bs+'sqrt{'+render(s.slice(rootStart+1,rootEnd))+'}';
            i=rootEnd+1;prior=true;previousChemical=false;continue;
          }
          if(prior&&isUnit(word))out+='\\,';
          out+=greek[word]?bs+greek[word]:isUnit(word)?bs+'mathrm{'+word+'}':f||word;
          i+=word.length;prior=true;previousChemical=!!f;continue;
        }
        var ops={'+':' + ','-':' - ','*':bs+'times ','×':bs+'times ','·':bs+'cdot ','/':' / ','÷':bs+'div ','=':' = ','<':' < ','>':' > ','≤':bs+'leq ','≥':bs+'geq ','≠':bs+'ne ','≈':bs+'approx ','±':bs+'pm ','∞':bs+'infty ','∑':bs+'sum ','∫':bs+'int ','∂':bs+'partial ','∇':bs+'nabla ','→':bs+'rightarrow ','←':bs+'leftarrow ','↔':bs+'leftrightarrow ','⇌':bs+'rightleftharpoons ','°':'^{'+bs+'circ}','%':bs+'%','π':bs+'pi ','&':bs+'&','|':bs+'mid '};
        if(ops[ch]){out+=ops[ch];i++;prior=false;previousChemical=false;continue;}
        if(ch===','){out+=',';i++;prior=false;previousChemical=false;continue;}if(ch===';'){out+='\\;';i++;prior=false;previousChemical=false;continue;}if(ch==='.'){out+='.';i++;prior=false;previousChemical=false;continue;}if(ch==="'"){out+='^{'+bs+'prime}';i++;prior=true;continue;}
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

  var EDITOR_CSS_ID = 'tmm-editor-css';
  function ensureStyles() {
    if (!doc || doc.getElementById(EDITOR_CSS_ID) || !baseUrl) return;
    var link = doc.createElement('link'); link.id = EDITOR_CSS_ID; link.rel = 'stylesheet'; link.href = baseUrl + 'tm-math.css'; doc.head.appendChild(link);
  }
  function el(tag, attrs, children) {
    var node = doc.createElement(tag);
    Object.keys(attrs || {}).forEach(function (key) { var value = attrs[key]; if (key === 'text') node.textContent = value; else if (key === 'class') node.className = value; else if (key.slice(0,2) === 'on' && typeof value === 'function') node.addEventListener(key.slice(2), value); else if (value !== false && value != null) node.setAttribute(key, value === true ? '' : value); });
    (children || []).forEach(function (child) { if (child) node.appendChild(typeof child === 'string' ? doc.createTextNode(child) : child); });
    return node;
  }
  var DRAFT_KEY = 'tmmath.notation.draft';
  function draftGet() { try { return global.localStorage.getItem(DRAFT_KEY) || ''; } catch (e) { return ''; } }
  function draftSet(value) { try { if (value) global.localStorage.setItem(DRAFT_KEY, value); else global.localStorage.removeItem(DRAFT_KEY); } catch (e) { /* local storage may be disabled */ } }

  function openEditor(options) {
    options = options || {}; ensureStyles();
    var previous = doc.activeElement;
    var source = el('textarea', { class: 'tmm-source', rows: '2', spellcheck: 'false', 'aria-label': 'Notation', placeholder: 'Example: y=[1/3]+2[4/5], H_2O, or 9.8 m/s^2' });
    source.value = options.initial || draftGet();
    var preview = el('div', { class: 'tmm-preview-box is-empty', 'aria-live': 'polite', text: 'Your notation preview appears here.' });
    var hint = el('p', { class: 'tmm-hint', 'aria-live': 'polite' });
    var insert = el('button', { type: 'button', class: 'tmm-btn tmm-btn-primary', text: options.initial ? 'Update notation' : 'Insert notation', disabled: true });
    var timer = null, closed = false, back;
    function previewNow() {
      var value = source.value.trim(); draftSet(value); insert.disabled = !value;
      if (!value) { preview.className = 'tmm-preview-box is-empty'; preview.textContent = 'Your notation preview appears here.'; hint.textContent = ''; return; }
      try {
        var tex = notationToTex(value);
        if (!global.katex || !global.katex.renderToString) { preview.className = 'tmm-preview-box is-empty'; preview.textContent = value; loadKatex().then(previewNow).catch(function () { hint.textContent = 'The notation renderer could not be loaded. Check your connection and try again.'; insert.disabled = true; }); return; }
        preview.className = 'tmm-preview-box';
        preview.innerHTML = global.katex.renderToString(tex, Object.assign({}, RENDER_OPTIONS, { displayMode: true }));
        hint.textContent = '';
      } catch (error) { preview.className = 'tmm-preview-box is-error'; preview.textContent = value; hint.textContent = error.message || 'Check the notation and its brackets.'; insert.disabled = true; }
    }
    source.addEventListener('input', function () { global.clearTimeout(timer); timer = global.setTimeout(previewNow, 80); });
    function finish(accept) {
      if (closed) return; closed = true; global.clearTimeout(timer);
      var value = source.value.trim();
      if (accept && value && !insert.disabled && typeof options.onInsert === 'function') { draftSet(''); options.onInsert(value); }
      if (back && back.parentNode) back.parentNode.removeChild(back);
      doc.removeEventListener('keydown', onKey, true);
      if (options.onClose) options.onClose();
      try { if (previous && previous.focus) previous.focus(); } catch (e) { /* ignore */ }
    }
    function onKey(event) { if (event.key === 'Escape') { event.stopPropagation(); finish(false); } }
    doc.addEventListener('keydown', onKey, true);
    insert.addEventListener('click', function () { finish(true); });
    back = el('div', { class: 'tmm-back' });
    var dialog = el('div', { class: 'tmm-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Add notation' });
    dialog.appendChild(el('div', { class: 'tmm-head' }, [el('strong', { class: 'tmm-title', text: 'Add notation' }), el('button', { type: 'button', class: 'tmm-close', 'aria-label': 'Close', text: '×', onclick: function () { finish(false); } })]));
    dialog.appendChild(el('label', { class: 'tmm-label', text: 'Type your notation' }));
    dialog.appendChild(source); dialog.appendChild(preview); dialog.appendChild(hint);
    dialog.appendChild(el('div', { class: 'tmm-actions' }, [el('button', { type: 'button', class: 'tmm-btn', text: 'Cancel', onclick: function () { finish(false); } }), insert]));
    back.appendChild(dialog);
    back.addEventListener('mousedown', function (event) { if (event.target === back) finish(false); });
    doc.body.appendChild(back); previewNow();
    loadKatex().then(previewNow).catch(function () { /* previewNow reports renderer failures */ });
    global.setTimeout(function () { source.focus(); source.setSelectionRange(source.value.length, source.value.length); }, 20);
    return { close: function () { finish(false); } };
  }
  function setNativeValue(textarea, value) {
    var proto = Object.getPrototypeOf(textarea), descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) descriptor.set.call(textarea, value); else textarea.value = value;
    textarea.dispatchEvent(new global.Event('input', { bubbles: true }));
  }
  function enhance(textarea, options) {
    options = options || {};
    if (!textarea || !doc) return function () {};
    if (textarea.__tmmEnhanced) return textarea.__tmmEnhanced;
    ensureStyles();
    var host = options.mount || el('div', { class: 'tmm-bar-host' });
    if (!options.mount) textarea.parentNode.insertBefore(host, textarea.nextSibling);
    host.classList.add('tmm-bar-host');
    var previewBox = el('div', { class: 'tmm-live', hidden: true });
    previewBox.appendChild(el('div', { class: 'tmm-live-label', text: 'Notation preview' }));
    var previewBody = el('div', { class: 'tmm-live-body' }); previewBox.appendChild(previewBody);
    var add = el('button', { type: 'button', class: 'tmm-chip tmm-chip-main', 'aria-haspopup': 'dialog', text: '＋ Add notation' });
    host.appendChild(el('div', { class: 'tmm-bar' }, [add])); host.appendChild(previewBox);
    function refresh() { var blocks = parse(textarea.value || ''), has = blocks.some(function (x) { return x.type === 'math'; }); previewBox.hidden = !has; if (has) renderInto(previewBody, textarea.value || ''); }
    var timer = null;
    function schedule() { global.clearTimeout(timer); timer = global.setTimeout(refresh, 100); }
    textarea.addEventListener('input', schedule); textarea.addEventListener('change', schedule);
    add.addEventListener('click', function () {
      var value = textarea.value || '', start = textarea.selectionStart == null ? value.length : textarea.selectionStart, end = textarea.selectionEnd == null ? start : textarea.selectionEnd, target = null;
      parse(value).forEach(function (block) { if (block.type === 'math' && block.notation && start >= block.start && start <= block.end && end <= block.end) target = block; });
      openEditor({ initial: target ? target.source : '', onInsert: function (notation) {
        var wrapped = '⟦' + notation + '⟧', from = target ? target.start : start, to = target ? target.end : end;
        var output = value.slice(0, from) + wrapped + value.slice(to);
        setNativeValue(textarea, output);
        try { textarea.focus(); textarea.setSelectionRange(from + wrapped.length, from + wrapped.length); } catch (e) { /* ignore */ }
      }});
    });
    refresh();
    var cleanup = function () { global.clearTimeout(timer); textarea.removeEventListener('input', schedule); textarea.removeEventListener('change', schedule); if (!options.mount && host.parentNode) host.parentNode.removeChild(host); else host.textContent = ''; textarea.__tmmEnhanced = null; textarea.__tmmRefresh = null; };
    textarea.__tmmEnhanced = cleanup; textarea.__tmmRefresh = refresh; return cleanup;
  }

  var api = {
    version: VERSION, parse: parse, normalize: normalize, toPlain: toPlain, hasMath: hasMath, notationToTex: notationToTex,
    renderInto: renderInto, hydrate: hydrate, enhance: enhance, openEditor: openEditor,
    ready: function () { return loadKatex(); }, baseUrl: function () { return baseUrl; },
    notationSyntax: 'TeachMate notation v1'
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  global.TMMath = api;
  if (doc && global.Event) {
    ensureStyles();
    try { global.dispatchEvent(new global.Event('tmmath-ready')); } catch (e) { /* ignore */ }
  }
})(typeof window !== 'undefined' ? window : globalThis);
