import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';

// TeachMate AutoMark - hybrid marker (experimental, isolated from live AutoMark).
// Stage A: small sentence-embedding model (tiny, runs on any phone) finds the evidence clause for each marking point.
// Stage B (optional): the Qwen LLM is asked only "Yes or No?" and we read the probability from its logits.
// Agreement of A and B = confident suggestion. Disagreement, negation or a missing LLM = teacher review.
// Scores are always added up in code. Nothing here is an approved mark.

const EMB_ID = 'Xenova/all-MiniLM-L6-v2';
const LLM_ID = 'onnx-community/Qwen2.5-0.5B-Instruct';
env.allowRemoteModels = true;
env.allowLocalModels = false;
env.useBrowserCache = true;
env.useWasmCache = true;
env.cacheKey = 'teachmate-automark-qwen25-05b-v1'; // same key as the first lab, so its cached files are reused

const WASM = { device: 'wasm', dtype: 'q4', approximateModelSize: '786 MB' };
const GPU = { device: 'webgpu', dtype: 'q4f16', approximateModelSize: '483 MB' };
// STARTING GUESSES ONLY. They must be calibrated on teacher-marked real answers before anyone relies on them.
const DEFAULTS = { embHigh: 0.55, embLow: 0.30, embLightSure: 0.75, pHigh: 0.75, pLow: 0.25 };

let embedder = null, llm = null, runtime = null, tokenIds = null;
const post = (type, extra) => self.postMessage({ type, ...(extra || {}) });
const progressCb = (p) => post('progress', { progress: {
  status: p.status || '', file: p.file || p.name || '',
  progress: Number.isFinite(p.progress) ? p.progress : null } });
function consent(reason) { const e = new Error(reason); e.fallback = true; return e; }

// The CPU file differs from the GPU file, so it is never picked silently: the page must ask first.
async function chooseRuntime(force) {
  if (force === 'wasm') return { ...WASM };
  try {
    if (typeof navigator === 'undefined' || !navigator.gpu) throw consent('WebGPU is not available on this device.');
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw consent('No usable GPU adapter was found.');
    if (!adapter.features.has('shader-f16')) throw consent('This GPU does not support the 16-bit shaders the smaller model file needs.');
    return { ...GPU };
  } catch (e) { if (e && e.fallback) throw e; throw consent('The WebGPU check failed.'); }
}

async function loadLight() {
  if (embedder) return;
  post('status', { message: 'Loading the small meaning-matching model (about 25 MB, cached after the first download).' });
  embedder = await pipeline('feature-extraction', EMB_ID, { device: 'wasm', dtype: 'q8', progress_callback: progressCb });
}

async function loadLLM(force) {
  if (llm) return;
  runtime = await chooseRuntime(force);
  post('status', { message: 'Loading the optional LLM judge (' + runtime.device.toUpperCase() + ', about ' + runtime.approximateModelSize + '). Cached files are reused.' });
  llm = await pipeline('text-generation', LLM_ID, { device: runtime.device, dtype: runtime.dtype, progress_callback: progressCb });
  if (runtime.device === 'webgpu') {
    try { await yesNoProb('Test', 'Test point', 'Test answer'); }
    catch (e) { try { await llm.dispose?.(); } catch (_) {} llm = null; throw consent('A GPU test run failed on this device (' + String(e && e.message || e).slice(0, 100) + ').'); }
  }
}

async function recoverLLM() {
  try { await llm.dispose?.(); } catch (_) {}
  llm = null; tokenIds = null;
  await loadLLM(runtime && runtime.device === 'wasm' ? 'wasm' : undefined);
}
function textOf(output) {
  const g = Array.isArray(output) ? output[0]?.generated_text : output?.generated_text;
  if (typeof g === 'string') return g;
  if (Array.isArray(g)) { const a = [...g].reverse().find(i => i && i.role === 'assistant'); return typeof a?.content === 'string' ? a.content : ''; }
  return g && typeof g.content === 'string' ? g.content : '';
}
function getIds() {
  if (tokenIds) return tokenIds;
  const f = ws => [...new Set(ws.map(w => llm.tokenizer.encode(w)[0]).filter(Number.isInteger))];
  tokenIds = { yes: f(['Yes', 'yes', 'YES']), no: f(['No', 'no', 'NO']) };
  return tokenIds;
}
const half = x => { const s = x >> 15 ? -1 : 1, e = (x >> 10) & 31, f = x & 1023; return e === 0 ? s * 5.960464477539063e-8 * f : e === 31 ? (f ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + f / 1024); };

// Probability that the model's first word is Yes rather than No (no text parsing, so it cannot "ramble").
async function yesNoProb(question, point, answer) {
  const msgs = [
    { role: 'system', content: 'You are a strict examination marker. Decide whether the pupil answer states the marking point. Equivalent wording counts. Wrong or contradictory statements do not. Reply Yes or No.' },
    { role: 'user', content: 'Question: ' + question + '\nMarking point: ' + point + '\nPupil answer: ' + answer + '\nDoes the pupil answer state the marking point?' }];
  try {
    const inputs = llm.tokenizer.apply_chat_template(msgs, { add_generation_prompt: true, return_dict: true });
    const out = await llm.model(inputs);
    const dims = out.logits.dims, S = dims[1], V = dims[2], d = out.logits.data, off = (S - 1) * V;
    const val = i => d instanceof Uint16Array ? half(d[off + i]) : Number(d[off + i]);
    const { yes, no } = getIds();
    const mx = Math.max(...[...yes, ...no].map(val));
    const sum = a => a.reduce((s, i) => s + Math.exp(val(i) - mx), 0);
    const y = sum(yes), n = sum(no);
    return { pYes: y / (y + n), method: 'logits' };
  } catch (e) {
    if (/webgpu|ortrun/i.test(String(e && e.message))) throw e;
    const t = textOf(await llm(msgs, { max_new_tokens: 3, do_sample: false, return_full_text: false })).trim();
    if (/^\W*yes/i.test(t)) return { pYes: 1, method: 'text:' + t };
    if (/^\W*no/i.test(t)) return { pYes: 0, method: 'text:' + t };
    throw new Error('The LLM gave no usable Yes/No (raw reply: "' + t.slice(0, 40) + '"). Logit error: ' + String(e && e.message).slice(0, 80));
  }
}

async function embed(texts) { const t = await embedder(texts, { pooling: 'mean', normalize: true }); return t.tolist(); }
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
const r2 = x => x == null ? null : Math.round(x * 100) / 100;
function clauses(answer) {
  const sentences = answer.split(/[.;!?\n]+/).map(s => s.trim()).filter(Boolean);
  const parts = answer.split(/[.;!?\n]+|,|\band\b|\bbut\b|\bbecause\b|\bso\b/i).map(s => s.trim()).filter(Boolean);
  return [...new Set([answer, ...sentences, ...parts])].filter(s => s.length >= 3);
}
const NEG = /\b(not|no|never|cannot|can't|don't|doesn't|isn't|without)\b/i;

async function mark(p) {
  const max = Number(p.maxMarks);
  if (!Number.isFinite(max) || max < 0 || max > 100) throw new Error('Maximum marks must be between 0 and 100.');
  const points = (p.markingPoints || []).filter(x => x && String(x.text || '').trim() && Number(x.marks) > 0);
  if (!String(p.question || '').trim() || !points.length) throw new Error('Enter the question and at least one marking point.');
  const answer = String(p.studentAnswer || '').trim();
  if (!answer) return { score: 0, max_score: max, points: [], needs_teacher_review: false, flags: ['blank_answer'] };
  if (!embedder) throw new Error('Load the light marker first.');
  const th = { ...DEFAULTS, ...(p.thresholds || {}) };
  const cl = clauses(answer);
  const vecs = await embed([...cl, ...points.map(x => x.text)]);
  const cv = vecs.slice(0, cl.length), pv = vecs.slice(cl.length);
  const flags = [];
  const rows = [];
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    let best = -1, bi = 0;
    cv.forEach((v, j) => { const s = dot(v, pv[i]); if (s > best) { best = s; bi = j; } });
    let pYes = null, method = null, llmError = null;
    for (let attempt = 0; attempt < 2 && llm && pYes == null; attempt++) {
      try { const r = await yesNoProb(p.question, pt.text, answer); pYes = r.pYes; method = r.method; llmError = null; }
      catch (e) {
        llmError = String(e && e.message || e).slice(0, 160);
        if (/webgpu|ortrun/i.test(llmError)) {
          try { await llm.dispose?.(); } catch (_) {} llm = null; tokenIds = null;
          post('fallback', { reason: 'GPU marking failed on this device (' + llmError.slice(0, 80) + ').', size: WASM.approximateModelSize });
          break;
        }
        if (attempt === 0) { // one recovery try: rebuild the session from the browser cache (no new download)
          try { await recoverLLM(); } catch (_) { llm = null; tokenIds = null; }
        } else { try { await llm.dispose?.(); } catch (_) {} llm = null; tokenIds = null; }
        if (!llm) post('llm_lost', { reason: llmError });
      }
    }
    if (llmError && pYes == null) flags.push('llm_unavailable');
    let award, sure, why = [];
    if (pYes == null) {
      award = best >= th.embHigh; sure = best >= th.embLightSure || best < th.embLow;
      why.push('meaning-match only (no LLM second opinion)');
    } else {
      const eY = best >= th.embHigh, eN = best < th.embLow, lY = pYes >= th.pHigh, lN = pYes <= th.pLow;
      if (eY && lY) { award = true; sure = true; }
      else if (eN && lN) { award = false; sure = true; }
      else { award = pYes >= 0.5; sure = false; why.push('the two checks do not clearly agree'); }
    }
    if (NEG.test(cl[bi])) { sure = false; why.push('evidence contains a negation word'); }
    rows.push({ point: pt.text, marks: Number(pt.marks), awarded: award ? Number(pt.marks) : 0, confident: sure, review_reasons: sure ? [] : why,
      evidence_clause: cl[bi], meaning_similarity: r2(best), llm_p_yes: r2(pYes), llm_method: method, llm_error: llmError });
  }
  const score = Math.min(rows.reduce((s, r) => s + r.awarded, 0), max);
  if (points.reduce((s, x) => s + Number(x.marks), 0) !== max) flags.push('points_total_differs_from_max');
  flags.push('thresholds_uncalibrated');
  return { score, max_score: max, needs_teacher_review: rows.some(r => !r.confident), flags: [...new Set(flags)], points: rows,
    mode: llm ? 'meaning-match + LLM yes/no' : 'meaning-match only' };
}

self.onmessage = async ({ data: m }) => {
  try {
    if (m.type === 'load_light') { await loadLight(); post('light_loaded'); }
    else if (m.type === 'load_llm') { await loadLLM(m.forceDevice); post('llm_loaded', { runtime }); }
    else if (m.type === 'mark') { post('result', { text: JSON.stringify(await mark(m.payload || {}), null, 2) }); }
  } catch (e) {
    if (e && e.fallback) post('fallback', { reason: e.message, size: WASM.approximateModelSize });
    else post('error', { message: e && e.message ? e.message : String(e) });
  }
};
