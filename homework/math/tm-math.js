/*!
 * TeachMate Mathematics layer         homework/math/tm-math.js        Version 2.0.0
 *
 * Shared, subject-independent notation for TeachMate TE and TeachMate Office.
 * Learners and teachers explicitly open the same notation composer. Notation is
 * stored in a readable ⟦...⟧ block and compiled internally for KaTeX rendering.
 * Ordinary prose is never guessed to be mathematics. Existing explicit
 * $...$, $$...$$, \(...\), and \[...\] content remains readable.
 *
 * The original question/answer strings remain backward compatible. Rendered
 * HTML is never stored. Plain text is always inserted as text nodes; only
 * KaTeX's output is inserted as HTML, with trust=false.
 *
 * Offline: KaTeX and its fonts load from the local Vendor directory, never a CDN.
 */
(function (global) {
  'use strict';
  if (global.TMMath && global.TMMath.version) return;

  var VERSION = '2.1.0';
  var LIMITS = { source: 3000, text: 60000 };

  /* ───────────────────────── 1. parsing ───────────────────────── */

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

  function notationToTex(source) {
    source = String(source == null ? '' : source).trim();
    if (!source || source.length > LIMITS.source) throw new Error('Enter notation of up to 3,000 characters.');
    if ((source.match(/[([{]/g) || []).length > 40) throw new Error('This expression has too many nested brackets.');
    if (/^[*/=<>]|[=<>*/]$/.test(source) || /[+-]$/.test(source) && !/^[A-Z][a-z]?\d*[+-]$/.test(source) && !/^[A-Z][A-Za-z0-9_]*\^\{?\d*[+-]\}?$/.test(source)) throw new Error('This expression ends with an incomplete operator.');
    var bs = String.fromCharCode(92);
    var greek = {alpha:'alpha',beta:'beta',gamma:'gamma',delta:'delta',epsilon:'epsilon',zeta:'zeta',eta:'eta',theta:'theta',iota:'iota',kappa:'kappa',lambda:'lambda',mu:'mu',nu:'nu',xi:'xi',omicron:'omicron',pi:'pi',rho:'rho',sigma:'sigma',tau:'tau',upsilon:'upsilon',phi:'phi',chi:'chi',psi:'psi',omega:'omega',Gamma:'Gamma',Delta:'Delta',Theta:'Theta',Lambda:'Lambda',Xi:'Xi',Pi:'Pi',Sigma:'Sigma',Upsilon:'Upsilon',Phi:'Phi',Psi:'Psi',Omega:'Omega'};
    var greekGlyphs = {'α':'alpha','β':'beta','γ':'gamma','δ':'delta','ε':'epsilon','ζ':'zeta','η':'eta','θ':'theta','ι':'iota','κ':'kappa','λ':'lambda','μ':'mu','ν':'nu','ξ':'xi','ο':'omicron','π':'pi','ρ':'rho','σ':'sigma','τ':'tau','υ':'upsilon','φ':'phi','χ':'chi','ψ':'psi','ω':'omega','Γ':'Gamma','Δ':'Delta','Θ':'Theta','Λ':'Lambda','Ξ':'Xi','Π':'Pi','Σ':'Sigma','Υ':'Upsilon','Φ':'Phi','Ψ':'Psi','Ω':'Omega'};
    var unitList = 'm s kg g A K mol cd Hz rad sr N Pa J W C V F ohm Ω S Wb T H lm lx Bq Gy Sv kat L l min h d eV';
    var units = Object.create(null); unitList.split(/\s+/).forEach(function(x){units[x]=true;});
    var prefixes = ['da','Q','R','Y','Z','E','P','T','G','M','k','h','d','c','m','µ','μ','u','n','p','f','a','z','y','r','q'];
    var elements = Object.create(null);
    ('H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv Ts Og').split(/\s+/).forEach(function(x){elements[x]=true;});
    function isUnit(w){if(units[w])return true;for(var j=0;j<prefixes.length;j++){var p=prefixes[j];if(w.indexOf(p)===0&&units[w.slice(p.length)])return true;}return false;}
    function closeAt(s,start){var pairs={'(':')','[':']','{':'}'},stack=[pairs[s.charAt(start)]];if(!stack[0])throw new Error('Unexpected closing bracket.');for(var k=start+1;k<s.length;k++){var ch=s.charAt(k);if(pairs[ch])stack.push(pairs[ch]);else if(ch===')'||ch===']'||ch==='}'){if(stack.pop()!==ch)throw new Error('The brackets do not match.');if(!stack.length)return k;}}throw new Error('A closing bracket is missing.');}
    function slashAt(s){var stack=[],found=-1;for(var k=0;k<s.length;k++){var ch=s.charAt(k);if(ch==='(')stack.push(')');else if(ch==='[')stack.push(']');else if(ch==='{')stack.push('}');else if(ch===')'||ch===']'||ch==='}')stack.pop();else if(!stack.length&&ch==='/'){if(found>=0)return -1;found=k;}}return found;}
    function additive(s){var stack=[];for(var k=0;k<s.length;k++){var ch=s.charAt(k);if(ch==='(')stack.push(')');else if(ch==='[')stack.push(']');else if(ch==='{')stack.push('}');else if(ch===')'||ch===']'||ch==='}')stack.pop();else if(!stack.length&&(ch==='+'||ch==='='||(ch==='-'&&k>0&&!/[eE]/.test(s.charAt(k-1)))))return true;}return false;}
    function numberTex(value){var match=value.match(/^([0-9]+(?:[.,][0-9]*)?|[.,][0-9]+)[eE]([+-]?[0-9]+)$/);if(match)return match[1].replace(',','{,}')+bs+'times 10^{'+match[2]+'}';return value.replace(',','{,}');}
    function formula(w){var re=/([A-Z][a-z]?)(\d*)/g,m,out='',pos=0;while((m=re.exec(w))){if(m.index!==pos||!elements[m[1]])return null;out+=bs+'mathrm{'+m[1]+'}'+(m[2]?'_{'+m[2]+'}':'');pos=re.lastIndex;}return pos===w.length&&pos?out:null;}
    function atom(s,i,depth){var ch=s.charAt(i);if(ch==='('||ch==='['||ch==='{'){var end=closeAt(s,i),inner=s.slice(i+1,end).trim();return{tex:/^[0-9]+[+-]$/.test(inner)?inner:render(inner,depth+1),end:end+1};}var num=s.slice(i).match(/^(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:[eE][+-]?\d+)?/);if(num)return{tex:numberTex(num[0]),end:i+num[0].length};var w=s.slice(i).match(/^[A-Za-zµμΩ]+\d*/);if(w){var word=w[0],f=formula(word);return{tex:greek[word]?bs+greek[word]:isUnit(word)?bs+'mathrm{'+word+'}':f||word,end:i+word.length};}throw new Error('Add a value after the power or subscript.');}
    function splitTop(s,separator){var parts=[],stack=[],start=0;for(var z=0;z<s.length;z++){var ch=s.charAt(z);if(ch==='(')stack.push(')');else if(ch==='[')stack.push(']');else if(ch==='{')stack.push('}');else if(ch===')'||ch===']'||ch==='}')stack.pop();else if(!stack.length&&ch===separator){parts.push(s.slice(start,z));start=z+1;}}parts.push(s.slice(start));return parts;}
    function render(s,depth){
      depth = depth || 0; if (depth > 40) throw new Error('This expression is nested too deeply.');
      var out='',i=0,prior=false,previousChemical=false;
      while(i<s.length){
        var ch=s.charAt(i);
        if(/\s/.test(ch)){out+='\\,';i++;prior=false;previousChemical=false;continue;}
        if(ch==='('||ch==='['||ch==='{'){
          var end=closeAt(s,i),inner=s.slice(i+1,end),slash=slashAt(inner);
          if(!inner.trim())throw new Error('Empty brackets are not a complete expression.');
          if(prior&&!previousChemical)out+=bs+'cdot ';
          if(slash>=0&&!additive(inner)){var num=inner.slice(0,slash).trim(),den=inner.slice(slash+1).trim();if(!num||!den)throw new Error('A fraction needs a numerator and denominator.');out+=bs+'frac{'+render(num,depth+1)+'}{'+render(den,depth+1)+'}';}
          else{var left=ch==='('?bs+'left(':ch==='['?bs+'left[':bs+'left\\{',right=ch==='('?bs+'right)':ch==='['?bs+'right]':bs+'right\\}';out+=left+render(inner,depth+1)+right;}
          i=end+1;var trailing=s.slice(i).match(/^\d+/);if(trailing){out+='_{'+trailing[0]+'}';i+=trailing[0].length;}prior=true;continue;
        }
        if(ch==='^'||ch==='_'){var a=atom(s,i+1,depth);if(ch==='^'&&/^[0-9]+$/.test(a.tex)&&s.charAt(a.end)==='-'&&a.end===s.length-1){a.tex+='-';a.end++;}out+=ch+'{'+a.tex+'}';i=a.end;prior=true;continue;}
        if(s.slice(i,i+3)==='<->'){out+=bs+'leftrightarrow ';i+=3;prior=false;continue;}
        if(s.slice(i,i+2)==='->'){out+=bs+'rightarrow ';i+=2;prior=false;continue;}
        if(s.slice(i,i+2)==='<='){out+=bs+'leq ';i+=2;prior=false;continue;}
        if(s.slice(i,i+2)==='>='){out+=bs+'geq ';i+=2;prior=false;continue;}
        if(s.slice(i,i+2)==='!='){out+=bs+'ne ';i+=2;prior=false;previousChemical=false;continue;}
        var number=s.slice(i).match(/^(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:[eE][+-]?\d+)?/);
        if(number){out+=numberTex(number[0]);i+=number[0].length;prior=true;previousChemical=false;continue;}
        var wm=s.slice(i).match(/^[A-Za-zµμΩ]+\d*/);
        if(wm){
          var word=wm[0],f=formula(word);
          if(word==='matrix'&&/[([{]/.test(s.charAt(i+word.length))){
            var matrixStart=i+word.length,matrixEnd=closeAt(s,matrixStart);
            var matrixRows=splitTop(s.slice(matrixStart+1,matrixEnd),';');
            var matrixCells=matrixRows.map(function(row){row=row.trim();if(/^[([{]/.test(row)){var rowEnd=closeAt(row,0);if(rowEnd===row.length-1)row=row.slice(1,-1);}return splitTop(row,',');});
            var matrixWidth=matrixCells[0].length;
            if(!matrixWidth||matrixCells.some(function(row){return row.length!==matrixWidth||row.some(function(cell){return !cell.trim();});}))throw new Error('A matrix needs the same number of values in every row.');
            out+=bs+'begin{bmatrix}'+matrixCells.map(function(row){return row.map(function(cell){return render(cell.trim(),depth+1);}).join(' & ');}).join(bs+bs+' ')+bs+'end{bmatrix}';
            i=matrixEnd+1;prior=true;previousChemical=false;continue;
          }
          if(word==='sqrt'&&/[([{]/.test(s.charAt(i+word.length))){
            var rootStart=i+word.length,rootEnd=closeAt(s,rootStart);
            out+=bs+'sqrt{'+render(s.slice(rootStart+1,rootEnd),depth+1)+'}';
            i=rootEnd+1;prior=true;previousChemical=false;continue;
          }
          if(prior&&isUnit(word))out+='\\,';
          out+=greek[word]?bs+greek[word]:isUnit(word)?bs+'mathrm{'+word+'}':f||word;
          i+=word.length;prior=true;previousChemical=!!f;continue;
        }
        if(previousChemical&&(ch==='+'||ch==='-')&&(i===s.length-1||/[)\]},;]/.test(s.charAt(i+1)))){out+='^{'+ch+'}';i++;prior=true;continue;}
        var ops={'+':' + ','-':' - ','*':bs+'times ','×':bs+'times ','·':bs+'cdot ','/':' / ','÷':bs+'div ','=':' = ','<':' < ','>':' > ','≤':bs+'leq ','≥':bs+'geq ','≠':bs+'ne ','≈':bs+'approx ','±':bs+'pm ','∞':bs+'infty ','∑':bs+'sum ','∫':bs+'int ','∂':bs+'partial ','∇':bs+'nabla ','→':bs+'rightarrow ','←':bs+'leftarrow ','↔':bs+'leftrightarrow ','⇌':bs+'rightleftharpoons ','°':'^{'+bs+'circ}','%':bs+'%','π':bs+'pi ','&':bs+'&','|':bs+'mid '};
        if(greekGlyphs[ch]){out+=bs+greekGlyphs[ch]+' ';i++;prior=true;previousChemical=false;continue;}
        if(ch==='−'){out+=' - ';i++;prior=false;previousChemical=false;continue;}
        if(ops[ch]){out+=ops[ch];i++;prior=false;previousChemical=false;continue;}
        if(ch===','){out+=',';i++;prior=false;previousChemical=false;continue;}if(ch===';'){out+='\\;';i++;prior=false;previousChemical=false;continue;}if(ch==='.'){out+='.';i++;prior=false;previousChemical=false;continue;}if(ch==="'"){out+='^{'+bs+'prime}';i++;prior=true;continue;}
        throw new Error('Unsupported notation symbol: '+ch);
      }
      return out;
    }
    return render(source, 0);
  }

  /* ───────────────────────── 1b. versioned structured content ───────── */
  // The readable string remains the compatibility representation. This document
  // is the durable typed representation used by new assignments, answers and feedback.
  var CONTENT_SCHEMA = 'teachmate.rich-content';
  var CONTENT_VERSION = 1;
  function syntaxTree(source) {
    var tokens = [], i = 0, count = 0;
    while (i < source.length) {
      var rest = source.slice(i), m;
      if (/^\s/.test(rest)) { i++; continue; }
      if ((m = rest.match(/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/))) {
        tokens.push({ type: 'number', value: m[0] }); i += m[0].length;
      } else if ((m = rest.match(/^[A-Za-zµμΩ]+(?:\d+)?/))) {
        tokens.push({ type: 'identifier', value: m[0] }); i += m[0].length;
      } else if ((m = rest.match(/^[α-ωΑ-Ω]/u))) {
        tokens.push({ type: 'symbol', value: m[0], category: 'greek' }); i += m[0].length;
      } else if ((m = rest.match(/^(?:<->|->|<=|>=|!=|⇌|→|←|↔|≤|≥|≠|≈|±|×|·|÷|−|∞|∑|∫|∂|∇)/))) {
        tokens.push({ type: 'operator', value: m[0] }); i += m[0].length;
      } else if ('()[]{}'.indexOf(rest.charAt(0)) >= 0) {
        var c = rest.charAt(0);
        tokens.push({ type: c === '(' || c === '[' || c === '{' ? 'open' : 'close', value: c }); i++;
      } else if ('+-*/^_=<>%,;.&|°\''.indexOf(rest.charAt(0)) >= 0) {
        var op = rest.charAt(0);
        tokens.push({ type: op === ',' || op === ';' ? 'separator' : 'operator', value: op }); i++;
      } else {
        throw new Error('Unsupported notation symbol: ' + rest.charAt(0));
      }
      if (++count > 1200) throw new Error('This expression is too complex to store.');
    }
    var pairs = { '(': ')', '[': ']', '{': '}' }, pos = 0, nodes = 0;
    var elements = new Set(('H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv Ts Og').split(' '));
    var units = new Set(('m s kg g A K mol cd Hz rad sr N Pa J W C V F ohm Ω S Wb T H lm lx Bq Gy Sv kat L l min h d eV').split(' '));
    var greek = new Set(('alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega').split(' '));
    var prefixes = ['da','Q','R','Y','Z','E','P','T','G','M','k','h','d','c','m','µ','μ','u','n','p','f','a','z','y','r','q'];
    function isChemicalFormula(value) { var re = /([A-Z][a-z]?)(\d*)/g, match, at = 0; while ((match = re.exec(value))) { if (match.index !== at || !elements.has(match[1])) return false; at = re.lastIndex; } return at === value.length && at > 0; }
    function isUnitSymbol(value) { if (units.has(value)) return true; return prefixes.some(function (prefix) { return value.indexOf(prefix) === 0 && units.has(value.slice(prefix.length)); }); }
    function sequence(expected, depth) {
      depth = depth || 0; if (depth > 40) throw new Error('This expression is nested too deeply.');
      var children = [];
      while (pos < tokens.length) {
        var token = tokens[pos++];
        if (token.type === 'close') {
          if (!expected || token.value !== expected) throw new Error('The brackets do not match.');
          return children;
        }
        if (token.type === 'open') {
          var inner = sequence(pairs[token.value], depth + 1);
          var slash = -1;
          for (var k = 0; k < inner.length; k++) if (inner[k].type === 'operator' && inner[k].value === '/') {
            if (slash >= 0) { slash = -2; break; }
            slash = k;
          }
          if (slash > 0 && slash < inner.length - 1 && !inner.some(function (n) { return n.type === 'operator' && /^(?:\+|-|=|<|>|<=|>=)$/.test(n.value); })) {
            children.push({ type: 'fraction', numerator: inner.slice(0, slash), denominator: inner.slice(slash + 1), bracket: token.value });
          } else children.push({ type: 'group', bracket: token.value, children: inner });
        } else if (token.type === 'symbol') { children.push(token);
        } else if (token.type === 'identifier') {
          var base = token.value.replace(/\d+$/, '');
          var category = greek.has(token.value) ? 'greek' : isChemicalFormula(token.value) ? 'chemical-formula' : elements.has(base) ? 'chemical-element' : isUnitSymbol(token.value) ? 'si-unit' : 'identifier';
          children.push({ type: 'symbol', value: token.value, category: category });
        } else children.push(token);
        if (++nodes > 1600) throw new Error('This expression is too complex to store.');
      }
      if (expected) throw new Error('A closing bracket is missing.');
      return children;
    }
    var children = sequence(null, 0);
    // Promote function calls and powers/subscripts into typed AST nodes.
    var promoted = [];
    for (var j = 0; j < children.length; j++) {
      var current = children[j], next = children[j + 1];
      if (current.type === 'symbol' && (current.value === 'sqrt' || current.value === 'matrix') && next && next.type === 'group') {
        promoted.push({ type: 'function', name: current.value, argument: next.children, bracket: next.bracket }); j++;
      } else if (current.type === 'operator' && (current.value === '^' || current.value === '_') && promoted.length && next) {
        j++;
        var previous = promoted.pop();
        promoted.push({ type: current.value === '^' ? 'superscript' : 'subscript', base: previous, script: next });
      } else promoted.push(current);
    }
    return { type: 'expression', version: 1, children: promoted };
  }
  function toStructured(text) {
    text = text == null ? '' : String(text);
    if (text.length > LIMITS.text) throw new Error('This content is too long to structure.');
    var blocks = parse(text).map(function (b) {
      if (b.type === 'text') return { type: 'text', text: b.value };
      if (b.notation) { notationToTex(b.source); return { type: 'notation', syntax: 'teachmate-notation-v1', source: b.source, display: !!b.display, ast: syntaxTree(b.source) }; }
      return { type: 'notation', syntax: 'latex-legacy-v1', source: b.source, display: !!b.display };
    });
    return { schema: CONTENT_SCHEMA, version: CONTENT_VERSION, blocks: blocks };
  }
  function validateStructured(document) {
    if (!document || document.schema !== CONTENT_SCHEMA || document.version !== CONTENT_VERSION || !Array.isArray(document.blocks) || document.blocks.length > 2000) return false;
    var total = 0;
    function validNode(node, depth) {
      if (!node || typeof node !== 'object' || depth > 40) return false;
      if (node.type === 'expression') return node.version === 1 && Array.isArray(node.children) && node.children.length <= 1600 && node.children.every(function (n) { return validNode(n, depth + 1); });
      if (node.type === 'number' || node.type === 'operator' || node.type === 'separator') return typeof node.value === 'string' && node.value.length <= 40;
      if (node.type === 'symbol') return typeof node.value === 'string' && node.value.length <= 40 && ['greek', 'chemical-element', 'chemical-formula', 'si-unit', 'identifier'].indexOf(node.category) >= 0;
      if (node.type === 'superscript' || node.type === 'subscript') return validNode(node.base, depth + 1) && validNode(node.script, depth + 1);
      if (node.type === 'group') return ['(', '[', '{'].indexOf(node.bracket) >= 0 && Array.isArray(node.children) && node.children.every(function (n) { return validNode(n, depth + 1); });
      if (node.type === 'fraction') return ['(', '[', '{'].indexOf(node.bracket) >= 0 && Array.isArray(node.numerator) && Array.isArray(node.denominator) && node.numerator.every(function (n) { return validNode(n, depth + 1); }) && node.denominator.every(function (n) { return validNode(n, depth + 1); });
      if (node.type === 'function') return ['sqrt', 'matrix'].indexOf(node.name) >= 0 && Array.isArray(node.argument) && node.argument.every(function (n) { return validNode(n, depth + 1); });
      return false;
    }
    for (var i = 0; i < document.blocks.length; i++) {
      var b = document.blocks[i];
      if (!b || typeof b !== 'object') return false;
      if (b.type === 'text') { if (typeof b.text !== 'string') return false; total += b.text.length; }
      else if (b.type === 'notation' && typeof b.source === 'string' && b.source.length > 0 && b.source.length <= LIMITS.source) {
        total += b.source.length;
        if (b.syntax === 'teachmate-notation-v1' && !validNode(b.ast, 0)) return false;
        if (b.syntax !== 'teachmate-notation-v1' && b.syntax !== 'latex-legacy-v1') return false;
      } else return false;
      if (total > LIMITS.text) return false;
    }
    return true;
  }
  function fromStructured(document) {
    if (!validateStructured(document)) throw new Error('This structured content is invalid or uses an unsupported version.');
    return document.blocks.map(function (b) {
      if (b.type === 'text') return b.text;
      return b.syntax === 'teachmate-notation-v1' ? '⟦' + b.source + '⟧' : (b.display ? '\\[' + b.source + '\\]' : '\\(' + b.source + '\\)');
    }).join('');
  }
  function renderStructured(el, document) {
    if (!el) return el;
    return renderInto(el, fromStructured(document));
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
    var mount = options.mount || doc.body;
    var previous = doc.activeElement, closed = false, timer = null;
    var panel = el('div', { class: 'tmm-editor-panel', role: 'group', 'aria-label': 'Notation input' });
    var source = el('textarea', { class: 'tmm-source', rows: '2', spellcheck: 'false', 'aria-label': 'Notation', placeholder: 'Example: y=[1/3]+2[4/5], H_2O, or 9.8 m/s^2' });
    source.value = options.initial || draftGet();
    var preview = el('div', { class: 'tmm-preview-box is-empty', 'aria-live': 'polite', text: 'Your notation preview appears here.' });
    var hint = el('p', { class: 'tmm-hint', 'aria-live': 'polite' });
    var insert = el('button', { type: 'button', class: 'tmm-btn tmm-btn-primary', text: options.initial ? 'Update notation' : 'Insert notation', disabled: true });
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
      if (panel.parentNode) panel.parentNode.removeChild(panel);
      doc.removeEventListener('keydown', onKey, true);
      if (options.onClose) options.onClose();
      if (!accept) { try { if (previous && previous.focus) previous.focus(); } catch (e) { /* ignore */ } }
    }
    function onKey(event) { if (event.key === 'Escape' && panel.contains(doc.activeElement)) { event.stopPropagation(); finish(false); } }
    doc.addEventListener('keydown', onKey, true);
    insert.addEventListener('click', function () { finish(true); });
    var cancel = el('button', { type: 'button', class: 'tmm-btn', text: 'Cancel', onclick: function () { finish(false); } });
    panel.appendChild(el('label', { class: 'tmm-label', text: 'Type your notation' }));
    panel.appendChild(source); panel.appendChild(preview); panel.appendChild(hint);
    panel.appendChild(el('div', { class: 'tmm-actions' }, [cancel, insert]));
    mount.appendChild(panel);
    previewNow();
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
    var add = el('button', { type: 'button', class: 'tmm-chip tmm-chip-main', 'aria-expanded': 'false', text: '＋ Add notation' });
    host.appendChild(el('div', { class: 'tmm-bar' }, [add])); host.appendChild(previewBox);
    function refresh() { var blocks = parse(textarea.value || ''), has = blocks.some(function (x) { return x.type === 'math'; }); previewBox.hidden = !has; if (has) renderInto(previewBody, textarea.value || ''); }
    var timer = null;
    function schedule() { global.clearTimeout(timer); timer = global.setTimeout(refresh, 100); }
    textarea.addEventListener('input', schedule); textarea.addEventListener('change', schedule);
    add.addEventListener('click', function () {
      var value = textarea.value || '', start = textarea.selectionStart == null ? value.length : textarea.selectionStart, end = textarea.selectionEnd == null ? start : textarea.selectionEnd, target = null;
      parse(value).forEach(function (block) { if (block.type === 'math' && block.notation && start >= block.start && start <= block.end && end <= block.end) target = block; });
      if (textarea.__tmmEditor && textarea.__tmmEditor.close) { textarea.__tmmEditor.close(); return; }
      var wasReadOnly = textarea.readOnly;
      textarea.readOnly = true;
      textarea.__tmmEditor = openEditor({ mount: host, initial: target ? target.source : '', onClose: function () { textarea.readOnly = wasReadOnly; textarea.__tmmEditor = null; add.setAttribute('aria-expanded', 'false'); }, onInsert: function (notation) {
        var wrapped = '⟦' + notation + '⟧', from = target ? target.start : start, to = target ? target.end : end;
        var output = value.slice(0, from) + wrapped + value.slice(to);
        setNativeValue(textarea, output);
        try { textarea.focus(); textarea.setSelectionRange(from + wrapped.length, from + wrapped.length); } catch (e) { /* ignore */ }
      }});
      add.setAttribute('aria-expanded', 'true');
    });
    refresh();
    var cleanup = function () { if (textarea.__tmmEditor && textarea.__tmmEditor.close) textarea.__tmmEditor.close(); global.clearTimeout(timer); textarea.removeEventListener('input', schedule); textarea.removeEventListener('change', schedule); if (!options.mount && host.parentNode) host.parentNode.removeChild(host); else host.textContent = ''; textarea.__tmmEnhanced = null; textarea.__tmmRefresh = null; };
    textarea.__tmmEnhanced = cleanup; textarea.__tmmRefresh = refresh; return cleanup;
  }

  var api = {
    version: VERSION, parse: parse, normalize: normalize, toPlain: toPlain, hasMath: hasMath, notationToTex: notationToTex,
    contentSchema: CONTENT_SCHEMA, contentVersion: CONTENT_VERSION, toStructured: toStructured, fromStructured: fromStructured, validateStructured: validateStructured, renderStructured: renderStructured,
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
