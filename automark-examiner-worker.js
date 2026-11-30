import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';

// TeachMate AutoMark - AI EXAMINER (experimental, isolated from live AutoMark).
// Qwen does the marking by reasoning about each marking point. There is NO similarity score and NO Yes/No probability.
// JavaScript only (1) builds the prompt, (2) validates the returned JSON, (3) enforces the marks limits and adds up the total.
// Every result is an AI suggestion that must go to the teacher. Nothing here is an approved mark.

const MODEL_ID = 'onnx-community/Qwen2.5-0.5B-Instruct';
env.allowRemoteModels = true;
env.allowLocalModels = false;
env.useBrowserCache = true;
env.useWasmCache = true;
env.cacheKey = 'teachmate-automark-qwen25-05b-v1'; // same key as the earlier labs, so cached model files are reused

const WASM = { device: 'wasm', dtype: 'q4', approximateModelSize: '786 MB' };
const GPU = { device: 'webgpu', dtype: 'q4f16', approximateModelSize: '483 MB' };

let generator = null, runtime = null;
const post = (type, extra) => self.postMessage({ type, ...(extra || {}) });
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

async function loadModel(force) {
  if (generator) return;
  runtime = await chooseRuntime(force);
  post('status', { message: 'Loading ' + MODEL_ID + ' (' + runtime.device.toUpperCase() + ', about ' + runtime.approximateModelSize + '). Files already cached are reused.' });
  const g = await pipeline('text-generation', MODEL_ID, { device: runtime.device, dtype: runtime.dtype, progress_callback: (p) =>
    post('progress', { progress: { status: p.status || '', file: p.file || p.name || '', progress: Number.isFinite(p.progress) ? p.progress : null } }) });
  if (runtime.device === 'webgpu') {
    try { await g([{ role: 'user', content: 'Hi' }], { max_new_tokens: 1, do_sample: false }); }
    catch (e) { try { await g.dispose?.(); } catch (_) {} throw consent('A GPU test run failed on this device (' + String(e && e.message || e).slice(0, 100) + ').'); }
  }
  generator = g;
}

async function runModel(input, opts) {
  try { return await generator(input, opts); }
  catch (e) {
    if (runtime && runtime.device === 'webgpu' && /webgpu|ortrun/i.test(String(e && e.message))) {
      try { await generator.dispose?.(); } catch (_) {}
      generator = null;
      throw consent('GPU marking failed on this device (' + String(e.message).slice(0, 100) + ').');
    }
    throw e;
  }
}
function textOf(output) {
  const g = Array.isArray(output) ? output[0]?.generated_text : output?.generated_text;
  if (typeof g === 'string') return g;
  if (Array.isArray(g)) { const a = [...g].reverse().find(i => i && i.role === 'assistant'); return typeof a?.content === 'string' ? a.content : ''; }
  return g && typeof g.content === 'string' ? g.content : '';
}

// ---------- Examiner prompt ----------
const SYSTEM = [
  'You are an experienced, fair examiner marking one pupil\'s written answer. The answer has been transcribed from handwriting.',
  'Follow the teacher\'s marking guide exactly. Judge each marking point separately by the MEANING of the pupil\'s answer, not the exact wording. Correct answers in different words earn the mark.',
  'Award a mark only when the pupil\'s answer correctly states that point. If the pupil says something factually wrong, contradicts the point, or is irrelevant, award 0 for that point. Never award more than the marks shown for a point.',
  'For every point: write your reasoning first, then quote the exact words from the pupil\'s answer that support the mark (empty if none), then give the marks.',
  'Never invent words the pupil did not write. If the answer is too unclear to judge, award 0 and say so.',
  'Reply with JSON only, in exactly this form: {"points":[{"point":1,"reasoning":"...","evidence":"...","marks":0}],"overall_reasoning":"..."}'
].join('\n');

const EX_USER = 'Subject: General\nQuestion: State two uses of water at home.\nMarking guide:\n1. (1 mark) Drinking\n2. (1 mark) Washing or cleaning\nTotal: 2 marks\nPupil\'s answer: "We use water for drinking and for playing."\nMark this answer.';
const EX_ASSISTANT = JSON.stringify({ points: [
  { point: 1, reasoning: 'The pupil says water is used for drinking, which matches this point.', evidence: 'drinking', marks: 1 },
  { point: 2, reasoning: 'Playing is not washing or cleaning, so this point is not earned.', evidence: '', marks: 0 }],
  overall_reasoning: 'One of the two required uses is correct.' });
const PREFILL = '{"points":[{"point":1,"reasoning":"';

function buildMessages(p, points) {
  const guide = points.map((x, i) => (i + 1) + '. (' + x.marks + ' mark' + (x.marks === 1 ? '' : 's') + ') ' + x.text).join('\n');
  const user = 'Subject: ' + (p.subject || 'General') + (p.grade ? '\nGrade: ' + p.grade : '') + '\nQuestion: ' + p.question +
    '\nMarking guide:\n' + guide + '\nTotal: ' + p.maxMarks + ' marks' + (p.notes ? '\nTeacher notes: ' + p.notes : '') +
    '\nPupil\'s answer: "' + p.studentAnswer + '"\nMark this answer.';
  return [{ role: 'system', content: SYSTEM }, { role: 'user', content: EX_USER }, { role: 'assistant', content: EX_ASSISTANT }, { role: 'user', content: user }];
}

// ---------- Validation (pure JavaScript; no marking decisions are made here) ----------
function extractJSON(raw) {
  const start = raw.indexOf('{');
  if (start < 0) return null;
  const t = raw.slice(start);
  const ends = [];
  for (let i = t.length - 1; i >= 0 && ends.length < 60; i--) if (t[i] === '}') ends.push(i);
  for (const pos of ends) for (const tail of ['', ']}', '}']) {
    try { const o = JSON.parse(t.slice(0, pos + 1) + tail); if (o && Array.isArray(o.points)) return o; } catch (_) {}
  }
  return null;
}
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();

function validate(parsed, points, answer, max) {
  const flags = new Set(), rows = [];
  const arr = parsed.points;
  const nAnswer = norm(answer);
  points.forEach((pt, i) => {
    const n = i + 1;
    const m = arr.find(x => x && Number(x.point) === n) || arr[i];
    if (!m) { flags.add('missing_point_' + n); rows.push({ point: n, text: pt.text, max_marks: pt.marks, marks: 0, reasoning: 'The model gave no decision for this point.', evidence: [], evidence_found_in_answer: false }); return; }
    let marks = Number(m.marks);
    if (!Number.isFinite(marks)) { marks = 0; flags.add('invalid_marks_point_' + n); }
    marks = Math.round(marks);
    if (marks < 0 || marks > pt.marks) { flags.add('marks_clamped_point_' + n); marks = Math.min(Math.max(marks, 0), pt.marks); }
    const reasoning = String(m.reasoning || '').trim();
    if (marks > 0 && reasoning.length < 8) { flags.add('mark_withheld_no_reasoning_point_' + n); marks = 0; }
    const ev = (Array.isArray(m.evidence) ? m.evidence : [m.evidence]).map(s => String(s || '').trim()).filter(Boolean);
    const found = ev.length > 0 && ev.every(e => nAnswer.includes(norm(e)));
    if (ev.length && !found) flags.add('quoted_evidence_not_in_answer_point_' + n);
    if (marks > 0 && !ev.length) flags.add('mark_without_quoted_evidence_point_' + n);
    rows.push({ point: n, text: pt.text, max_marks: pt.marks, marks, reasoning, evidence: ev, evidence_found_in_answer: found });
  });
  if (points.reduce((s, x) => s + x.marks, 0) !== max) flags.add('guide_total_differs_from_max_marks');
  const score = Math.min(rows.reduce((s, r) => s + r.marks, 0), max);
  const overall = String(parsed.overall_reasoning || '').trim() || rows.map(r => r.reasoning).filter(Boolean).join(' ');
  if (!String(parsed.overall_reasoning || '').trim()) flags.add('overall_reasoning_composed_from_points');
  return {
    status: 'ai_suggestion_pending_teacher_review', score, max_score: max, needs_teacher_review: true, reasoning: overall,
    question_results: [{ question: 1, score, max_score: max, reasoning: overall, evidence: rows.flatMap(r => r.evidence), points: rows }],
    flags: [...flags]
  };
}

async function mark(p) {
  const max = Number(p.maxMarks);
  if (!Number.isFinite(max) || max <= 0 || max > 100) throw new Error('Maximum marks must be between 1 and 100.');
  const points = (p.points || []).filter(x => x && String(x.text || '').trim() && Number(x.marks) > 0).map(x => ({ marks: Number(x.marks), text: String(x.text).trim() }));
  if (!String(p.question || '').trim() || !points.length) throw new Error('Enter the question and at least one marking point.');
  const answer = String(p.studentAnswer || '').trim();
  if (!answer) return { ok: true, result: { status: 'ai_suggestion_pending_teacher_review', score: 0, max_score: max, needs_teacher_review: true, reasoning: 'No answer was written or recognised.', question_results: [], flags: ['blank_answer'] }, raw: '' };
  if (!generator) throw new Error('Load the model first.');
  const prompt = generator.tokenizer.apply_chat_template(buildMessages({ ...p, studentAnswer: answer, maxMarks: max }, points), { tokenize: false, add_generation_prompt: true }) + PREFILL;
  const output = await runModel(prompt, { max_new_tokens: Math.min(560, 100 * points.length + 90), do_sample: false, return_full_text: false });
  const raw = PREFILL + textOf(output);
  const parsed = extractJSON(raw);
  if (!parsed) return { ok: false, reason: 'The model did not return valid JSON marking data.', raw };
  return { ok: true, result: validate(parsed, points, answer, max), raw };
}

self.onmessage = async ({ data: m }) => {
  try {
    if (m.type === 'load') { await loadModel(m.forceDevice); post('loaded', { runtime }); }
    else if (m.type === 'mark') { const r = await mark(m.payload || {}); post(r.ok ? 'result' : 'result_failed', { id: m.id, ...r }); }
  } catch (e) {
    if (e && e.fallback) post('fallback', { id: m.id, reason: e.message, size: WASM.approximateModelSize });
    else post('error', { id: m.id, message: e && e.message ? e.message : String(e) });
  }
};
