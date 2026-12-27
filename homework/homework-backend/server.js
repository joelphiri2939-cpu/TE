// ═══════════════════════════════════════════════════════════════════════════
//  TeachMate Homework — Backend (Render)
//
//  Holds the Cloudflare R2 secrets. The browser (homework/diagram_server.js)
//  sends its Firebase ID token; this server checks who the user is, checks the
//  Firestore records itself, and only then issues short-lived signed URLs so
//  the browser can move files directly to and from R2. File bytes never pass
//  through Firebase and the R2 keys never reach the browser.
//
//  Firestore (read with the Admin SDK):
//    users/{uid}                                       role, schoolId, accountStatus
//    schools/{s}/assignments/{id}                      published record (written by the browser)
//    schools/{s}/assignmentUploads/{publishId}         upload manifest (written ONLY here; rules deny clients)
//
//  Object keys are chosen here, never by the client:
//    schools/{schoolId}/assignments/{assignmentId}/{publishId}/{resourceId}
//
//  Environment (Render dashboard): see env.example
// ═══════════════════════════════════════════════════════════════════════════
'use strict';

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const mountIndependent = require('./independent');
const mountAcademic = require('./academic');
const createHardening = require('./hardening');
const createMaintenance = require('./maintenance');
const { scopeRoot, isWorkspaceId } = mountIndependent;

const LIMITS = { file: 15 * 1024 * 1024, total: 30 * 1024 * 1024, packageJson: 512 * 1024, count: 80, ttl: 300, signDownloads: 20 };
const TYPES = {
  'diagram-image': /^image\/(png|jpeg|webp)$/,
  'question-media': /^image\/(png|jpeg|webp)$/,
  'diagram-package': /^application\/json$/,
  attachment: /^(image\/(png|jpeg|webp|gif)|application\/pdf|application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document|application\/msword)$/
};

const EXTENSIONS = {
  'image/png': ['.png'], 'image/jpeg': ['.jpg', '.jpeg'], 'image/webp': ['.webp'], 'image/gif': ['.gif'],
  'application/pdf': ['.pdf'], 'application/json': ['.json'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
  'application/msword': ['.doc']
};
function safeUploadName(value) {
  const name = String(value || '').trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 180);
  if (!name || name === '.' || name === '..') throw bad('A valid file name is required.');
  return name;
}
function extensionMatches(name, contentType) {
  const ext = name.toLowerCase().match(/\.[a-z0-9]{1,10}$/);
  return !!(ext && (EXTENSIONS[contentType] || []).includes(ext[0]));
}
function fileSignatureMatches(contentType, prefix) {
  const b = Buffer.from(prefix || []);
  const ascii = b.toString('latin1');
  if (contentType === 'application/pdf') return ascii.slice(0, 1024).includes('%PDF-');
  if (contentType === 'image/png') return b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (contentType === 'image/jpeg') return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (contentType === 'image/webp') return ascii.slice(0, 4) === 'RIFF' && ascii.slice(8, 12) === 'WEBP';
  if (contentType === 'image/gif') return ascii.slice(0, 6) === 'GIF87a' || ascii.slice(0, 6) === 'GIF89a';
  if (contentType === 'application/json') {
    const text = b.toString('utf8').replace(/^\uFEFF/, '').trim();
    return text.charAt(0) === '{' || text.charAt(0) === '[';
  }
  if (contentType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    return b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
  }
  if (contentType === 'application/msword') {
    return b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1]));
  }
  return false;
}

const ID = /^[A-Za-z0-9_-]{6,100}$/;
const SHA = /^[a-f0-9]{64}$/;
const LIVE = ['published', 'closed', 'archived'];
const STALE_PENDING_MS = 24 * 60 * 60 * 1000;
const MAINT_PHOTO_STALE_MS = createMaintenance.PHOTO_STALE_MS;

class HttpError extends Error {
  constructor(status, code, message, failures) { super(message); this.status = status; this.code = code; this.failures = failures; }
}
const bad = (message) => new HttpError(400, 'invalid', message);

// ── Marking, results and notification helpers (pure functions) ───────────────
const sha = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const notificationId = (key) => 'n_' + sha(key).slice(0, 40);
const round2 = (n) => Math.round(n * 100) / 100;
const MARK_TEXT = /^[0-9]+(\.[0-9]{1,2})?$/;
const QUESTION_INDEX = /^(0|[1-9][0-9]{0,2})$/;
const LIMITS_MARKING = { feedback: 5000, questionFeedback: 2000, reason: 500, answerKeys: 200, answerText: 30000, audit: 60 };

// Handwritten work: a student photographs their working. Photos are private files in R2; the answer only holds their ids.
const PHOTO_ID = /^[A-Za-z0-9_-]{8,64}$/;
// perQuestion matches perAssignment so one past paper answer can hold every page; the student app keeps other questions at 4.
const PHOTO = { maxBytes: 3 * 1024 * 1024, perQuestion: 16, perAssignment: 16, types: /^image\/(jpeg|png|webp)$/, ttl: 600 };

// An answer is a string, a number, a list, or {text, photos}. Nothing else is accepted, and nothing is ever executed or
// rendered from it on the server: mathematics is LaTeX source text and is displayed by the apps with KaTeX (trust=false).
function cleanAnswers(answers) {
  const out = {};
  for (const [k, v] of Object.entries(answers)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const keys = Object.keys(v);
      if (keys.some((x) => x !== 'text' && x !== 'photos' && x !== 'choices')) throw bad('One of your answers has an unexpected format.');
      const clean = {};
      if (v.text !== undefined) { if (typeof v.text !== 'string' || v.text.length > LIMITS_MARKING.answerText) throw bad('One of your answers is too long.'); clean.text = v.text; }
      if (v.photos !== undefined) {
        if (!Array.isArray(v.photos) || v.photos.length > PHOTO.perQuestion || v.photos.some((x) => typeof x !== 'string' || !PHOTO_ID.test(x))) throw bad('A photo reference is invalid.');
        clean.photos = Array.from(new Set(v.photos));
      }
      if (v.choices !== undefined) {
        // Tap-the-letter answers for past-paper multiple-choice items: { "<item number>": "A".."E" }.
        const c = v.choices;
        if (!c || typeof c !== 'object' || Array.isArray(c) || Object.keys(c).length > 200 || Object.entries(c).some(([a, b]) => !/^[0-9]{1,3}$/.test(a) || !/^[A-E]$/.test(String(b)))) throw bad('A multiple-choice answer is invalid.');
        clean.choices = Object.fromEntries(Object.entries(c).map(([a, b]) => [String(Number(a)), String(b)]));
      }
      out[k] = clean;
    } else out[k] = v;
  }
  return out;
}
const photoIdsIn = (answers) => Array.from(new Set(Object.values(answers).flatMap((v) => (v && typeof v === 'object' && !Array.isArray(v) && Array.isArray(v.photos) ? v.photos : []))));

function optionText(options, value) {
  const option = Array.isArray(options) ? options[Number(value)] : null;
  if (option && typeof option === 'object') return String(option.text || option.label || value);
  return option == null ? String(value) : String(option);
}

// Turns any supported answer into readable text. Used for the released result so
// the student sees words ("Heart, Lungs"), not option numbers.
function readableAnswer(question, answer) {
  if (answer === undefined || answer === null || answer === '') return '';
  const q = question || {};
  const type = String(q.type || '');
  let text;
  if (answer && typeof answer === 'object' && !Array.isArray(answer)) {
    const n = Array.isArray(answer.photos) ? answer.photos.length : 0;
    text = String(answer.text || '') + (n ? (answer.text ? '\n' : '') + '[' + n + ' photo' + (n > 1 ? 's' : '') + ' of handwritten work attached]' : '');
    if (answer.choices && typeof answer.choices === 'object') {
      const parts = Array.isArray(q.parts) ? q.parts : [];
      const picked = Object.entries(answer.choices).sort((a, b) => Number(a[0]) - Number(b[0])).map(([i, letter]) => (parts[Number(i)] && parts[Number(i)].label ? parts[Number(i)].label : Number(i) + 1) + ': ' + letter).join(', ');
      if (picked) text = (text ? text + '\n' : '') + picked;
    }
  } else if (type === 'multiple_choice') text = optionText(q.options, answer);
  else if (type === 'multiple_select' && Array.isArray(answer)) text = answer.map((v) => optionText(q.options, v)).join(', ');
  else if (type === 'ordering' && Array.isArray(answer)) text = answer.map((v) => optionText(q.items, v)).join(' → ');
  else if (type === 'matching' && Array.isArray(answer)) {
    text = answer.map((v, i) => {
      const left = Array.isArray(q.left) ? q.left[i] : null;
      const leftText = left && typeof left === 'object' ? String(left.text || left.label || '') : String(left || '');
      return leftText + ' → ' + optionText(q.right || q.options, v);
    }).join(' · ');
  } else text = typeof answer === 'string' ? answer : JSON.stringify(answer);
  return String(text).slice(0, 4000);
}

// ── Past papers: question -> part -> sub-part, with an optional "answer N of these questions" rule ──────────────────
// Parts are a flat list labelled like "4(a)" or "11(b)(i)". Their question is the leading number ("4", "11", "C2").
const PAPER_LABEL = /^\s*([A-Za-z]{0,2}\s?[0-9]+)\s*(.*)$/;
const paperGroupKey = (label, index) => { const m = PAPER_LABEL.exec(String(label || '')); return m ? m[1].replace(/\s+/g, '').toUpperCase() : '#' + index; };
function paperRule(q) {
  const r = q && q.rule;
  if (!r || typeof r !== 'object' || !Array.isArray(r.optional) || !r.optional.length) return null;
  const optional = r.optional.slice(0, 100).map((x) => String(x).replace(/\s+/g, '').toUpperCase());
  return { optional, pick: Math.max(0, Math.min(optional.length, Math.floor(Number(r.pick)) || 0)) };
}
// Adds up one paper question. `awarded` holds the marks given so far, by part index. With a rule, only the compulsory
// questions plus the best N of the optional ones the student answered count. `max` is what can be earned in total.
function paperTally(q, awarded) {
  const parts = Array.isArray(q && q.parts) ? q.parts : [];
  const rule = paperRule(q);
  const map = new Map();
  parts.forEach((p, i) => {
    const key = paperGroupKey(p && p.label, i);
    if (!map.has(key)) map.set(key, { key, size: 0, max: 0, got: 0, marked: 0 });
    const g = map.get(key);
    g.size++; g.max += Number(p && p.marks) || 0;
    if (awarded && Object.prototype.hasOwnProperty.call(awarded, String(i))) { g.got += Number(awarded[String(i)]) || 0; g.marked++; }
  });
  const all = Array.from(map.values());
  const sum = (list, f) => list.reduce((t, g) => t + f(g), 0);
  if (!rule) return { score: round2(sum(all, (g) => g.got)), max: round2(sum(all, (g) => g.max)), complete: all.every((g) => g.marked === g.size) };
  const optional = all.filter((g) => rule.optional.includes(g.key)), compulsory = all.filter((g) => !rule.optional.includes(g.key));
  const pick = Math.min(rule.pick, optional.length);
  const answered = optional.filter((g) => g.marked === g.size);
  const counted = answered.slice().sort((a, b) => b.got - a.got).slice(0, pick);
  const best = optional.map((g) => g.max).sort((a, b) => b - a).slice(0, pick);
  return {
    score: round2(sum(compulsory, (g) => g.got) + sum(counted, (g) => g.got)),
    max: round2(sum(compulsory, (g) => g.max) + best.reduce((t, x) => t + x, 0)),
    complete: compulsory.every((g) => g.marked === g.size) && optional.every((g) => g.marked === 0 || g.marked === g.size) && answered.length >= pick
  };
}
// The marking guide as stored, with each ruled paper question's maximum worked out here, not trusted from the browser.
function effectiveGuide(list) {
  return (Array.isArray(list) ? list : []).map((q) => (q && Array.isArray(q.parts) && q.parts.length && paperRule(q) ? Object.assign({}, q, { marks: paperTally(q, {}).max }) : q));
}

// Strict mark parsing: a blank is never zero; negatives, exponents, NaN and Infinity are rejected.
function parseMarks(marks, guide) {
  if (!marks || typeof marks !== 'object' || Array.isArray(marks) || Object.keys(marks).length > 100) throw bad('The marks are invalid.');
  const clean = {};
  for (const [rawIndex, rawMark] of Object.entries(marks)) {
    if (!QUESTION_INDEX.test(rawIndex)) throw bad('A question number is invalid.');
    const index = Number(rawIndex);
    const question = guide[index];
    const label = 'question ' + (index + 1);
    if (!question) throw bad('Question ' + (index + 1) + ' does not exist in this assignment.');
    if (rawMark === '' || rawMark === null || rawMark === undefined) throw bad('Enter a mark for ' + label + ' or leave it unmarked.');
    if (typeof rawMark !== 'number' && typeof rawMark !== 'string') throw bad('The mark for ' + label + ' must be a number.');
    const text = String(rawMark).trim();
    if (text.startsWith('-')) throw bad('The mark for ' + label + ' cannot be negative.');
    if (!MARK_TEXT.test(text)) throw bad('The mark for ' + label + ' must be a number such as 3 or 3.5.');
    const mark = Number(text);
    const maximum = Number(question.marks);
    if (!Number.isFinite(maximum)) throw bad('Question ' + (index + 1) + ' has no maximum mark.');
    if (mark > maximum) throw bad('The mark for ' + label + ' cannot be more than ' + maximum + '.');
    clean[String(index)] = round2(mark);
  }
  return clean;
}

function parsePartMarks(value, guide) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 100) throw bad('The sub-question marks are invalid.');
  const clean = {};
  for (const [rawQuestion, rawParts] of Object.entries(value)) {
    if (!QUESTION_INDEX.test(rawQuestion) || !guide[Number(rawQuestion)]) throw bad('A sub-question refers to a question that does not exist.');
    const parts = Array.isArray(guide[Number(rawQuestion)].parts) ? guide[Number(rawQuestion)].parts : [];
    if (!parts.length || !rawParts || typeof rawParts !== 'object' || Array.isArray(rawParts) || Object.keys(rawParts).length > 100) throw bad('Sub-question marks were supplied for a question without sub-questions.');
    const row = {};
    for (const [rawPart, rawMark] of Object.entries(rawParts)) {
      if (!QUESTION_INDEX.test(rawPart) || !parts[Number(rawPart)]) throw bad('A sub-question number is invalid.');
      if (rawMark === '' || rawMark === null || rawMark === undefined || (typeof rawMark !== 'number' && typeof rawMark !== 'string')) throw bad('Enter a mark for each sub-question or leave it unmarked.');
      const text = String(rawMark).trim();
      if (text.startsWith('-') || !MARK_TEXT.test(text)) throw bad('A sub-question mark must be a non-negative number such as 1 or 1.5.');
      const mark = Number(text), maximum = Number(parts[Number(rawPart)].marks);
      if (!Number.isFinite(maximum) || mark > maximum) throw bad('A sub-question mark cannot exceed its allocated maximum of ' + maximum + '.');
      row[String(Number(rawPart))] = round2(mark);
    }
    const partTotal = Object.values(row).reduce((sum, mark) => sum + mark, 0);
    const ruled = paperRule(guide[Number(rawQuestion)]);
    const questionMaximum = ruled ? parts.reduce((t, p) => t + (Number(p.marks) || 0), 0) : Number(guide[Number(rawQuestion)].marks);
    if (!Number.isFinite(questionMaximum) || partTotal > questionMaximum) throw bad('The awarded marks for question ' + (Number(rawQuestion) + 1) + ' cannot exceed ' + questionMaximum + '.');
    clean[String(Number(rawQuestion))] = row;
  }
  return clean;
}

function parseQuestionFeedback(value, guide) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 100) throw bad('The question feedback is invalid.');
  const clean = {};
  for (const [rawIndex, rawText] of Object.entries(value)) {
    if (!QUESTION_INDEX.test(rawIndex) || !guide[Number(rawIndex)]) throw bad('Feedback was supplied for a question that does not exist.');
    if (typeof rawText !== 'string') throw bad('Question feedback must be text.');
    const text = rawText.trim();
    if (text.length > LIMITS_MARKING.questionFeedback) throw bad('Feedback for question ' + (Number(rawIndex) + 1) + ' must be ' + LIMITS_MARKING.questionFeedback + ' characters or fewer.');
    if (text) clean[String(rawIndex)] = text;
  }
  return clean;
}

// ── Teacher-named marking boxes ──────────────────────────────────────────────
// The teacher may add any number of boxes to a question, name them, say what each is out of and mark them.
// On a question without sub-questions the boxes ARE the question's marks; on one with sub-questions they are added on top.
const BOX_LIMITS = { perQuestion: 60, total: 300, name: 80, max: 1000, comment: 500 };
function parseMarkBoxes(value, guide) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 100) throw bad('The marking boxes are invalid.');
  const clean = {};
  let total = 0;
  for (const [rawIndex, list] of Object.entries(value)) {
    if (!QUESTION_INDEX.test(rawIndex) || !guide[Number(rawIndex)]) throw bad('A marking box refers to a question that does not exist.');
    const where = 'question ' + (Number(rawIndex) + 1);
    if (!Array.isArray(list) || list.length > BOX_LIMITS.perQuestion) throw bad('There can be at most ' + BOX_LIMITS.perQuestion + ' marking boxes on ' + where + '.');
    const rows = list.map((box) => {
      if (!box || typeof box !== 'object') throw bad('A marking box on ' + where + ' is invalid.');
      const name = typeof box.name === 'string' ? box.name.trim() : '';
      if (!name || name.length > BOX_LIMITS.name) throw bad('Give every marking box on ' + where + ' a name of up to ' + BOX_LIMITS.name + ' characters.');
      const maxText = String(box.max === null || box.max === undefined ? '' : box.max).trim();
      const max = Number(maxText);
      if (!MARK_TEXT.test(maxText) || !(max > 0) || max > BOX_LIMITS.max) throw bad('Say how many marks "' + name + '" is out of (more than 0).');
      const text = String(box.awarded === null || box.awarded === undefined ? '' : box.awarded).trim();
      let awarded = null;
      if (text !== '') {
        if (text.startsWith('-') || !MARK_TEXT.test(text)) throw bad('The mark for "' + name + '" must be a number such as 1 or 1.5.');
        awarded = round2(Number(text));
        if (awarded > max) throw bad('The mark for "' + name + '" cannot be more than ' + max + '.');
      }
      const comment = typeof box.comment === 'string' ? box.comment.trim() : '';
      if (comment.length > BOX_LIMITS.comment) throw bad('The comment on "' + name + '" must be ' + BOX_LIMITS.comment + ' characters or fewer.');
      return { name, max: round2(max), awarded, comment };
    });
    total += rows.length;
    if (total > BOX_LIMITS.total) throw bad('There are too many marking boxes on this submission.');
    if (rows.length) clean[String(Number(rawIndex))] = rows;
  }
  return clean;
}
// What one question is out of once the teacher's boxes are taken into account.
function questionMax(g, boxes) {
  const own = Number(g && g.marks) || 0;
  if (!boxes || !boxes.length) return own;
  const extra = boxes.reduce((t, b) => t + (Number(b.max) || 0), 0);
  return round2(Array.isArray(g.parts) && g.parts.length ? own + extra : extra);
}
const paperTotal = (guide, boxes) => round2(guide.reduce((s, g, i) => s + questionMax(g, boxes && boxes[String(i)]), 0));

const sortedObject = (obj) => Object.keys(obj || {}).sort((a, b) => Number(a) - Number(b)).reduce((acc, k) => { acc[k] = obj[k]; return acc; }, {});
const contentHash = (marks, partMarks, questionFeedback, overall, shareModelAnswers, boxes) =>
  sha(JSON.stringify(Object.assign({ m: sortedObject(marks), p: sortedObject(partMarks), q: sortedObject(questionFeedback), o: overall, s: !!shareModelAnswers },
    boxes && Object.keys(boxes).length ? { b: sortedObject(boxes) } : {})));

const toIso = (value) => (value && value.toDate ? value.toDate().toISOString() : null);
const isoOrNull = (value) => (typeof value === 'string' ? value : toIso(value));

// What a student may see of a released result. An allow-list, never a spread of the stored document.
function studentResult(r) {
  return {
    assignmentId: r.assignmentId, version: r.version, status: 'released',
    assignmentTitle: r.assignmentTitle || '', subject: r.subject || '', teacherName: r.teacherName || '',
    submittedAt: toIso(r.submittedAt), markedAt: toIso(r.markedAt), releasedAt: toIso(r.releasedAt), late: !!r.late,
    totalAwarded: r.totalAwarded, totalPossible: r.totalPossible, percentage: r.percentage,
    overallFeedback: r.overallFeedback || '',
    correction: r.correction ? { reason: r.correction.reason, correctedAt: toIso(r.releasedAt) } : null,
    questions: (r.questions || []).map((q) => ({
      index: q.index, type: q.type, prompt: q.prompt, maxMarks: q.maxMarks, awarded: q.awarded,
      answerText: q.answerText, feedback: q.feedback || '', modelAnswer: q.modelAnswer || null,
      photos: Array.isArray(q.photos) ? q.photos : [],
      boxes: (q.boxes || []).map((b) => ({ name: b.name || '', maxMarks: b.maxMarks, awarded: b.awarded, comment: b.comment || '' })),
      parts: (q.parts || []).map((p) => ({ label: p.label || '', maxMarks: p.maxMarks, awarded: p.awarded }))
    }))
  };
}

// What a student may see of their submission record: only the released summary, never the working copy.
function studentSubmissionView(x, receivedAt) {
  const r = x.releasedSummary || (x.feedbackReleased ? { version: 0, score: x.score, total: null, percentage: null, feedback: x.feedback } : null);
  return {
    assignmentId: x.assignmentId, submissionId: x.submissionId, status: r ? 'marked' : 'submitted', receivedAt, late: !!x.late,
    feedbackReleased: !!r, resultStatus: r ? 'released' : 'submitted', releasedVersion: r ? (Number(r.version) || 0) : 0,
    score: r && r.score !== undefined ? r.score : null, totalPossible: r && r.total ? r.total : null,
    percentage: r && r.percentage !== undefined ? r.percentage : null, feedback: r ? (r.feedback || '') : null
  };
}

function createApp({ admin, storage, allowedOrigin = '*', now = () => Date.now(), background = false }) {
  const app = express();
  // A browser sends only scheme://host, so forgive a pasted slash, path or quotes in ALLOWED_ORIGIN.
  const originOf = (value) => {
    const text = value.trim().replace(/^["']+|["']+$/g, '');
    try { const origin = new URL(text).origin; return origin === 'null' ? text : origin; } catch (e) { return text; }
  };
  app.use(cors({ origin: allowedOrigin.trim() === '*' ? '*' : allowedOrigin.split(',').map(originOf) }));
  app.use(express.json({ limit: '1mb' }));
  const db = () => admin.firestore();
  const H = createHardening({ admin, db, HttpError, now, crypto });
  app.use(H.metricsMiddleware);
  const identityCache = H.ttlCache(5000, 20000);
  let draining = false;

  app.set('trust proxy', 1); // Render sits behind a proxy; req.ip must be the caller, not the proxy
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' });
    next();
  });
  if (allowedOrigin === '*') console.warn('[Homework Backend] ALLOWED_ORIGIN is not set: any website can call this API. Set it on Render.');

  // ── per-route limits (in memory: resets on redeploy and is per instance — a
  //    safety net against loops, double taps and scripts, not metering). Keyed by
  //    the verified user, or by IP for unauthenticated routes.
  const buckets = new Map();
  function hit(name, key, max, windowMs = 60000) {
    const t = now();
    const id = name + ':' + key;
    const recent = (buckets.get(id) || []).filter((x) => t - x < windowMs);
    recent.push(t); buckets.set(id, recent);
    if (buckets.size > 20000) for (const [k, v] of buckets) if (!v.some((x) => t - x < windowMs)) buckets.delete(k);
    return recent.length > max;
  }
  const rateLimit = (name, max) => (req, res, next) => {
    if (hit(name, req.user ? req.user.uid : req.account ? req.account.uid : req.ip, max)) {
      res.set('Retry-After', '30');
      return next(new HttpError(429, 'rate_limited', 'Too many requests. Wait a moment and try again.'));
    }
    next();
  };

  // Generous per-connection ceiling for every route (a school sits behind one IP), purely a flood guard.
  app.use((req, res, next) => {
    if (req.path === '/' || req.path === '/health' || req.path === '/ready') return next();
    if (hit('ipflood', req.ip, Number(process.env.IP_FLOOD_PER_MIN) || 1500)) {
      res.set('Retry-After', '30');
      return next(new HttpError(429, 'rate_limited', 'Too many requests from this connection. Wait a moment and try again.'));
    }
    next();
  });

  // ── audit trail (written by this server only; Firestore rules deny clients) ─
  const auditCollection = (schoolId) => db().collection(`${scopeRoot(schoolId)}/homeworkAudit`);
  function auditEntry(tx, u, type, fields) {
    const ref = auditCollection(u.schoolId).doc();
    tx.set(ref, Object.assign({
      type, schoolId: u.schoolId, actorUid: u.uid, actorRole: u.role, at: admin.firestore.FieldValue.serverTimestamp()
    }, fields));
    return ref;
  }
  // Authorization failures are recorded without answers or tokens, and throttled so
  // they cannot be used to fill the database.
  function auditDenied(u, route, assignmentId) {
    if (hit('auditdenied', u.uid + ':' + route, 3)) return;
    auditCollection(u.schoolId).add({
      type: 'authorization_failed', schoolId: u.schoolId, actorUid: u.uid, actorRole: u.role, route, assignmentId: assignmentId || null,
      at: admin.firestore.FieldValue.serverTimestamp()
    }).catch(() => {});
    console.warn('[Homework Backend] authorization failed', route, u.uid);
  }

  // ── in-app notifications: users/{uid}/notifications/{deterministic id} ─────
  // Created inside the same transaction as the business change, so a notification
  // exists if and only if the submission or release really committed, and a retry
  // can never create a second one (same key, same document).
  const notificationRef = (uid, id) => db().doc(`users/${uid}/notifications/${id}`);
  function notificationDoc(fields) {
    return Object.assign({
      status: 'delivered', isRead: false, readAt: null, createdAt: admin.firestore.FieldValue.serverTimestamp()
    }, fields);
  }
  const notificationView = (d) => {
    const x = d.data();
    return {
      id: d.id, type: x.type, title: x.title, message: x.message, isRead: !!x.isRead, createdAt: toIso(x.createdAt),
      readAt: toIso(x.readAt), assignmentId: x.assignmentId || null, studentId: x.studentId || null, link: x.link || null
    };
  };

  // ── per-user rate limit (resets on redeploy; a safety net, not metering) ──
  const log = new Map();
  const loginLog = new Map();
  const limited = (uid) => {
    const t = now();
    const recent = (log.get(uid) || []).filter((x) => t - x < 60000);
    recent.push(t); log.set(uid, recent);
    return recent.length > 120;
  };
  const limitedLogin = (key) => {
    const t = now();
    const recent = (loginLog.get(key) || []).filter((x) => t - x < 60000);
    recent.push(t); loginLog.set(key, recent);
    if (loginLog.size > 10000) {
      for (const [k, values] of loginLog) if (!values.some((x) => t - x < 60000)) loginLog.delete(k);
    }
    return recent.length > 12;
  };

  // ── who is calling ────────────────────────────────────────────────────────
  // Verifies the Firebase ID token only. Shared by requireUser (school or independent workspace)
  // and requireAccount (account-level routes such as activating an independent workspace).
  async function verifyBearer(req) {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) throw new HttpError(401, 'auth', 'Missing Authorization: Bearer <idToken> header.');
    let decoded;
    try { decoded = await admin.auth().verifyIdToken(header.slice(7)); }
    catch (e) { throw new HttpError(401, 'auth', 'Invalid or expired sign-in. Please sign in again.'); }
    if (decoded.firebase && decoded.firebase.sign_in_provider === 'anonymous') throw new HttpError(403, 'forbidden', 'Sign in with a TeachMate account.');
    if (limited(decoded.uid)) throw new HttpError(429, 'rate_limited', 'Too many requests. Wait a minute and try again.');
    return decoded;
  }

  async function requireAccount(req, res, next) {
    try {
      const decoded = await verifyBearer(req);
      req.account = { uid: decoded.uid, email: String(decoded.email || ''), name: String(decoded.name || '') };
      next();
    } catch (e) { next(e); }
  }

  let independent = null; // set below, once the helpers it needs exist

  async function requireUser(req, res, next) {
    try {
      const decoded = await verifyBearer(req);
      // An independent teacher's workspace (or a student's membership in one) is selected with X-TM-Workspace.
      // Without that header the original school behaviour below runs exactly as before.
      const workspace = String(req.headers['x-tm-workspace'] || '').trim();
      if (workspace) {
        const cls = String(req.headers['x-tm-class'] || '').trim();
        const ck = 'w:' + decoded.uid + ':' + workspace + ':' + cls;
        let ident = identityCache.get(ck);
        if (!ident) { ident = await independent.resolveWorkspace(decoded, workspace, cls); identityCache.set(ck, ident, 15000); }
        req.user = Object.assign({}, ident);
        return next();
      }
      let p = identityCache.get('p:' + decoded.uid);
      if (p === undefined) {
        const profileSnap = await db().doc(`users/${decoded.uid}`).get();
        if (!profileSnap.exists) {
          // Say what this account really is, instead of a vague "no school".
          const kind = await independent.accountKind(decoded.uid);
          if (kind === 'teacher') throw new HttpError(403, 'independent_account', 'This is an independent teacher account. Open your Independent Workspace instead of a school.');
          if (kind === 'student') throw new HttpError(403, 'independent_account', 'This is an independent student account. Open your teacher\'s homework from your dashboard.');
          throw new HttpError(403, 'forbidden', 'No school profile for this account.');
        }
        p = profileSnap.data();
        identityCache.set('p:' + decoded.uid, p, 20000);
      }
      req.user = { uid: decoded.uid, role: String(p.role || ''), schoolId: String(p.schoolId || ''), accountStatus: String(p.accountStatus || ''), studentId: String(p.studentId || ''), officialStudentId: String(p.officialStudentId || ''), classId: String(p.classId || ''), name: String(p.name || p.fullName || p.displayName || '').slice(0, 100) };
      if (!req.user.schoolId) throw new HttpError(403, 'forbidden', 'This account is not linked to a school.');
      // users/{uid}.schoolId can be edited by the account holder, so it must never be allowed to point at an independent workspace.
      if (isWorkspaceId(req.user.schoolId)) throw new HttpError(403, 'forbidden', 'This account is not linked to a school.');
      next();
    } catch (e) { next(e); }
  }

  // Role checks are based on the trusted users/{uid} profile, never request body fields.
  const isTeacher = (u) => u.role.toLowerCase() === 'teacher' && u.accountStatus === 'active';
  const isLeader = (u) => (u.role.toLowerCase() === 'headteacher' || u.role.toLowerCase() === 'admin') && u.accountStatus === 'active';
  const isStudent = (u) => u.role.toLowerCase() === 'student' && u.accountStatus === 'active' && !!u.studentId && !!u.classId;
  const requirePublisher = (u) => { if (!isTeacher(u)) throw new HttpError(403, 'forbidden', 'Only active teachers can publish assignments.'); };
  const requireLeader = (u) => { if (!isLeader(u)) throw new HttpError(403, 'forbidden', 'Only an authorized school leader can manage student login credentials.'); };
  const classKey = (value) => String(value || '').trim().toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ');
  const studentRef = (schoolId, studentId) => db().doc(`${scopeRoot(schoolId)}/students/${studentId}`);
  const studentCredentialsRef = (schoolId, studentId) => db().doc(`schools/${schoolId}/studentHomeworkCredentials/${studentId}`);
  const activeSchool = (data) => {
    const status = String(data.status || '').trim().toLowerCase();
    if (!['active', 'trial', 'approved'].includes(status)) return false;
    const expiry = data.expiryDate;
    if (expiry) {
      const expiryMs = expiry.toDate ? expiry.toDate().getTime() : Date.parse(expiry);
      if (Number.isFinite(expiryMs) && expiryMs < now()) return false;
    }
    return true;
  };
  async function schoolByCode(code) {
    const snap = await db().collection('schools').where('schoolCode', '==', code).limit(2).get();
    if (snap.size !== 1) return null;
    const school = snap.docs[0];
    if (!activeSchool(school.data())) return null;
    return school;
  }
  async function findStudentByOfficialId(schoolId, suppliedId) {
    const id = String(suppliedId || '').trim();
    if (!/^[A-Za-z0-9._-]{2,64}$/.test(id)) return null;
    const direct = await studentRef(schoolId, id).get();
    if (direct.exists) {
      const data = direct.data();
      const official = String(data.studentId || direct.id).trim();
      if (official === id) return { ref: direct.ref, docId: direct.id, data, officialId: official };
    }
    const matches = await db().collection(`${scopeRoot(schoolId)}/students`).where('studentId', '==', id).limit(2).get();
    if (matches.size !== 1) return null;
    const doc = matches.docs[0];
    return { ref: doc.ref, docId: doc.id, data: doc.data(), officialId: String(doc.data().studentId || doc.id).trim() };
  }
  const studentIsActive = (student) => !['inactive', 'withdrawn', 'archived', 'suspended'].includes(String(student.status || '').trim().toLowerCase());

  const studentSubcollection = (u, name) => `${scopeRoot(u.schoolId)}/students/${u.studentId}/${name}`;

  async function verifyStudentRecord(u) {
    if (!isStudent(u)) throw new HttpError(403, 'forbidden', 'This operation is only available to an active student account.');
    // Independent workspace: requireUser has just checked the active membership and class from the stored records.
    if (isWorkspaceId(u.schoolId)) return { studentId: u.studentId, name: u.name, classId: u.classId, className: u.className || u.classId, status: 'active' };
    const snap = await studentRef(u.schoolId, u.studentId).get();
    if (!snap.exists) throw new HttpError(403, 'forbidden', 'The student record is no longer active.');
    const student = snap.data();
    const canonicalStudentId = String(student.studentId || snap.id).trim();
    if (u.officialStudentId && canonicalStudentId !== u.officialStudentId) throw new HttpError(403, 'forbidden', 'The Student ID on this account no longer matches the school record. Ask the school to review your account.');
    const classId = String(student.classId || student.class || '');
    if (!classId || classKey(classId) !== classKey(u.classId)) throw new HttpError(403, 'forbidden', 'The student class assignment has changed. Ask your school to update your account.');
    if (['inactive', 'withdrawn', 'archived', 'suspended'].includes(String(student.status || '').toLowerCase())) throw new HttpError(403, 'forbidden', 'This student account is not active.');
    return student;
  }

  // The single authorization decision used by assignment and resource reads.
  function canReadAssignment(u, a) {
    if (u.schoolId !== a.schoolId) return false;
    if (a.teacherId === u.uid && isTeacher(u)) return true;
    if (isLeader(u)) return true;
    if (isTeacher(u)) return LIVE.includes(a.status);
    if (isStudent(u)) return ['published', 'closed'].includes(a.status) && classKey(a.className) === classKey(u.classId);
    return false;
  }

  const assignmentDoc = (schoolId, id) => db().doc(`${scopeRoot(schoolId)}/assignments/${id}`);
  const uploadDoc = (schoolId, publishId) => db().doc(`${scopeRoot(schoolId)}/assignmentUploads/${publishId}`);
  const keyFor = (schoolId, aid, publishId, rid) => `${scopeRoot(schoolId)}/assignments/${aid}/${publishId}/${rid}`;
  const ids = (...values) => values.forEach((v) => { if (typeof v !== 'string' || !ID.test(v)) throw bad('A request id is missing or malformed.'); });

  async function uploadsFor(schoolId, assignmentId) {
    const snap = await db().collection(`${scopeRoot(schoolId)}/assignmentUploads`).where('assignmentId', '==', assignmentId).get();
    return snap.docs.map((d) => ({ ref: d.ref, id: d.id, ...d.data() }));
  }
  // Every started publication is also listed in a small top-level registry so the scheduled sweep can find
  // abandoned ones for all teachers, not only for the teacher who happens to upload next.
  const sweepId = (scopeId, publishId) => H.sha(scopeRoot(scopeId) + ':' + publishId).slice(0, 40);
  async function dropUpload(rec) {
    await storage.remove(Object.values(rec.resources || {}).map((r) => r.key));
    await rec.ref.delete();
    if (rec.schoolId && rec.id) await db().doc('uploadSweep/' + sweepId(rec.schoolId, rec.id)).delete().catch(() => {});
  }

  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  independent = mountIndependent({
    app, admin, db, HttpError, bad, wrap, rateLimit, hit, now, crypto, requireAccount, H,
    invalidateIdentity: (uid) => identityCache.deleteWhere((k) => k === 'p:' + uid || k.startsWith('w:' + uid + ':')),
    invalidateWorkspace: (teacherUid) => identityCache.deleteWhere((k) => k.includes(':ind:' + teacherUid + ':'))
  });

  app.get('/', (req, res) => res.json({ status: 'ok', service: 'teachmate-homework-backend' }));
  app.get('/health', (req, res) => res.json({ status: 'ok' }));



  // ── Public school and canonical Student ID verification ──────────────────
  app.post('/homework/schools/verify', rateLimit('public', 60), wrap(async (req, res) => {
    const code = String((req.body || {}).schoolCode || '').trim().toUpperCase();
    const key = 'public-verify-ip:' + String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown');
    if (limitedLogin(key)) throw new HttpError(429, 'rate_limited', 'Too many verification attempts. Wait a minute and try again.');
    if (!/^[A-Z0-9-]{3,24}$/.test(code)) throw bad('Enter a valid school code.');
    const school = await schoolByCode(code);
    if (!school) throw new HttpError(404, 'not_found', 'We could not verify an active school with that code.');
    res.set('Cache-Control', 'no-store');
    res.json({ verified: true, school: { id: school.id, name: String(school.data().name || 'School').slice(0, 120) } });
  }));

  app.post('/homework/students/verify', rateLimit('public', 60), wrap(async (req, res) => {
    const code = String((req.body || {}).schoolCode || '').trim().toUpperCase();
    const suppliedId = String((req.body || {}).studentId || '').trim();
    const key = 'public-verify-ip:' + String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown');
    if (limitedLogin(key)) throw new HttpError(429, 'rate_limited', 'Too many verification attempts. Wait a minute and try again.');
    if (!/^[A-Z0-9-]{3,24}$/.test(code) || !/^[A-Za-z0-9._-]{2,64}$/.test(suppliedId)) throw bad('Enter the school code and Student ID issued by the school.');
    const school = await schoolByCode(code);
    if (!school) throw new HttpError(404, 'not_found', 'We could not verify those school and student details.');
    const student = await findStudentByOfficialId(school.id, suppliedId);
    if (!student || !studentIsActive(student.data) || !String(student.data.classId || student.data.class || '').trim()) {
      throw new HttpError(404, 'not_found', 'We could not verify those school and student details.');
    }
    res.set('Cache-Control', 'no-store');
    res.json({ verified: true, student: { studentId: student.officialId, name: String(student.data.name || student.data.fullName || 'Student').slice(0, 100), className: String(student.data.className || student.data.classId || student.data.class || '').slice(0, 100), activated: (await studentCredentialsRef(school.id, student.docId).get()).exists } });
  }));

  // ── Student self-registration after school and Student ID verification ──
  // Functional onboarding path for development. Student ID alone is not a
  // sufficient identity proof for production; add a second factor before launch.
  app.post('/homework/student-auth/register', rateLimit('public', 60), wrap(async (req, res) => {
    const { schoolCode, studentId: suppliedId, password } = req.body || {};
    const code = String(schoolCode || '').trim().toUpperCase();
    const loginId = String(suppliedId || '').trim();
    const clientIp = String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown');
    if (limitedLogin('register-ip:' + clientIp)) throw new HttpError(429, 'rate_limited', 'Too many account-creation attempts. Wait a minute and try again.');
    if (await H.dhit('schoolRegIp', clientIp, 200, 600000) || await H.dhitGlobal('regGlobal', Number(process.env.REGISTRATIONS_PER_10_MIN) || 3000, 600000)) throw H.limitedError('Too many accounts are being created right now. Wait a few minutes and try again.', 120);
    if (!/^[A-Z0-9-]{3,24}$/.test(code) || !/^[A-Za-z0-9._-]{2,64}$/.test(loginId) || typeof password !== 'string' || password.length < 8 || password.length > 100) {
      throw new HttpError(400, 'invalid', 'Check your school code, Student ID and password. Passwords must be 8–100 characters.');
    }
    const schoolDoc = await schoolByCode(code);
    if (!schoolDoc) throw new HttpError(404, 'not_found', 'We could not verify those school details.');
    const student = await findStudentByOfficialId(schoolDoc.id, loginId);
    if (!student || !studentIsActive(student.data)) throw new HttpError(404, 'not_found', 'We could not match that Student ID to this school.');
    const classId = String(student.data.classId || student.data.class || '').trim();
    if (!classId) throw new HttpError(409, 'conflict', 'Your school must assign you to a class before account creation.');
    const existing = await studentCredentialsRef(schoolDoc.id, student.docId).get();
    if (existing.exists) throw new HttpError(409, 'conflict', 'This student account already exists. Sign in instead.');
    const duplicates = await db().collection(`schools/${schoolDoc.id}/studentHomeworkCredentials`).where('loginId', '==', loginId).limit(2).get();
    if (duplicates.size) throw new HttpError(409, 'conflict', 'This Student ID is already linked to an account.');
    const uid = 'stu_' + crypto.createHash('sha256').update(schoolDoc.id + ':' + student.docId).digest('hex').slice(0, 48);
    const email = uid + '@students.teachmate.invalid';
    try {
      await admin.auth().createUser({ uid, email, password, displayName: String(student.data.name || student.data.fullName || 'Student').slice(0, 100), disabled: false, emailVerified: true });
    } catch (error) {
      if (error.code === 'auth/uid-already-exists' || error.code === 'auth/email-already-exists') {
        // No credential record exists (checked above), so an earlier attempt died after creating the sign-in but before
        // finishing. Whoever registers this Student ID first owns it, so finish the job with the password just supplied
        // instead of leaving the student locked out of a half-made account.
        try { await admin.auth().updateUser(uid, { password, disabled: false }); }
        catch (repairError) { throw new HttpError(409, 'conflict', 'This student account already exists. Sign in instead.'); }
      } else throw error;
    }
    await studentCredentialsRef(schoolDoc.id, student.docId).set({
      studentId: student.docId, officialStudentId: student.officialId, loginId,
      schoolId: schoolDoc.id, uid, email,
      activatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    const identity = {
      role: 'student', schoolId: schoolDoc.id, studentId: student.docId,
      officialStudentId: loginId, classId,
      name: String(student.data.name || student.data.fullName || 'Student').slice(0, 100),
      className: String(student.data.className || classId).slice(0, 100),
      schoolName: String(schoolDoc.data().name || '').slice(0, 120)
    };
    await db().doc('users/' + uid).set({ ...identity, uid, accountStatus: 'active', createdBy: 'homework-student-registration', updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    const customToken = await admin.auth().createCustomToken(uid, identity);
    res.set('Cache-Control', 'no-store');
    res.status(201).json({ registered: true, customToken, identity });
  }));

  // ── Student credential issuance ───────────────────────────────────────────
  // Firebase Authentication stores/verifies student passwords. Firestore only
  // stores the mapping from the school Student ID to the Firebase Auth UID.
  app.post('/homework/students/credentials', requireUser, wrap(async (req, res) => {
    const u = req.user; requireLeader(u);
    const { studentId, password } = req.body || {};
    if (typeof studentId !== 'string' || !/^[A-Za-z0-9_-]{2,64}$/.test(studentId)) throw bad('A valid student record ID is required.');
    if (typeof password !== 'string' || password.length < 8 || password.length > 100) throw bad('Student passwords must be between 8 and 100 characters.');
    const snap = await studentRef(u.schoolId, studentId).get();
    if (!snap.exists) throw new HttpError(404, 'not_found', 'That student does not exist in this school.');
    const student = snap.data();
    const candidateLoginId = String(student.studentId || studentId).trim();
    const loginId = /^[A-Za-z0-9._-]{2,64}$/.test(candidateLoginId) ? candidateLoginId : studentId;
    if (!/^[A-Za-z0-9._-]{2,64}$/.test(loginId)) throw bad('The student record has an invalid Student ID. Correct it before enabling homework login.');
    const duplicate = await db().collection(`schools/${u.schoolId}/studentHomeworkCredentials`).where('loginId', '==', loginId).limit(2).get();
    if (duplicate.docs.some((d) => d.id !== studentId)) throw new HttpError(409, 'conflict', 'Another student in this school already uses that Student ID.');
    const classId = String(student.classId || student.class || '');
    if (!classId) throw bad('This student must be assigned to a class before login can be enabled.');
    if (['inactive', 'withdrawn', 'archived', 'suspended'].includes(String(student.status || '').toLowerCase())) throw new HttpError(409, 'conflict', 'Login cannot be enabled for an inactive student.');

    const uid = 'stu_' + crypto.createHash('sha256').update(u.schoolId + ':' + studentId).digest('hex').slice(0, 48);
    const email = uid + '@students.teachmate.invalid';
    try {
      await admin.auth().getUser(uid);
      await admin.auth().updateUser(uid, { email, password, displayName: String(student.name || student.fullName || 'Student').slice(0, 100), disabled: false, emailVerified: true });
    } catch (error) {
      if (error.code !== 'auth/user-not-found') throw error;
      await admin.auth().createUser({ uid, email, password, displayName: String(student.name || student.fullName || 'Student').slice(0, 100), disabled: false, emailVerified: true });
    }
    await studentCredentialsRef(u.schoolId, studentId).set({
      studentId, loginId, schoolId: u.schoolId, uid, email,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(), updatedBy: u.uid
    });
    res.json({ configured: true, studentLoginId: loginId });
  }));

  // Verify the supplied password with Firebase Authentication, then exchange
  // the verified account for a short-lived custom token carrying student claims.
  app.post('/homework/student-auth/login', wrap(async (req, res) => {
    const { schoolCode, studentLoginId, password } = req.body || {};
    const code = String(schoolCode || '').trim().toUpperCase();
    const loginId = String(studentLoginId || '').trim();
    const clientIp = String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown');
    const loginKey = 'login-account:' + clientIp + ':' + code + ':' + loginId;
    if (limitedLogin('login-ip:' + clientIp) || limitedLogin(loginKey)) throw new HttpError(429, 'rate_limited', 'Too many sign-in attempts. Wait a minute and try again.');
    if (await H.dhit('schoolLoginIp', clientIp, 200, 60000) || await H.dhit('schoolLoginAcct', code + ':' + loginId, 15, 600000)) throw H.limitedError('Too many sign-in attempts. Wait a few minutes and try again.', 120);
    if (!/^[A-Z0-9-]{3,24}$/.test(code) || !/^[A-Za-z0-9._-]{2,64}$/.test(loginId) || typeof password !== 'string' || password.length < 1 || password.length > 100) {
      throw new HttpError(401, 'auth', 'The school code, student ID or password is not correct.');
    }
    const apiKey = process.env.FIREBASE_WEB_API_KEY;
    if (!apiKey) throw new HttpError(503, 'not_configured', 'Student sign-in is not configured on the homework service yet.');
    const schoolDoc = await schoolByCode(code);
    if (!schoolDoc) throw new HttpError(401, 'auth', 'The school code, student ID or password is not correct.');
    const schoolId = schoolDoc.id;
    const credentialMatches = await db().collection(`schools/${schoolId}/studentHomeworkCredentials`).where('loginId', '==', loginId).limit(1).get();
    if (credentialMatches.empty) throw new HttpError(401, 'auth', 'The school code, student ID or password is not correct.');
    const credential = credentialMatches.docs[0].data();
    const studentId = String(credential.studentId || credentialMatches.docs[0].id);
    const uid = String(credential.uid || '');
    const email = String(credential.email || '');
    if (!uid || !email || uid !== 'stu_' + crypto.createHash('sha256').update(schoolId + ':' + studentId).digest('hex').slice(0, 48)) {
      throw new HttpError(401, 'auth', 'The school code, student ID or password is not correct.');
    }
    const studentSnap = await studentRef(schoolId, studentId).get();
    if (!studentSnap.exists) throw new HttpError(401, 'auth', 'The school code, student ID or password is not correct.');
    const student = studentSnap.data();
    if (!studentIsActive(student) || String(student.studentId || studentId).trim() !== loginId) throw new HttpError(401, 'auth', 'The school code, student ID or password is not correct.');

    let verification;
    try {
      const response = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + encodeURIComponent(apiKey), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, returnSecureToken: true })
      });
      verification = await response.json();
      if (!response.ok || verification.localId !== uid) throw new HttpError(401, 'auth', 'The school code, student ID or password is not correct.');
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, 'server', 'Student sign-in could not reach Firebase Authentication. Try again.');
    }

    const classId = String(student.classId || student.class || '');
    if (!classId) throw new HttpError(403, 'forbidden', 'This student has not been assigned to a class.');
    const identity = {
      role: 'student', schoolId, studentId, officialStudentId: loginId, classId,
      name: String(student.name || student.fullName || 'Student').slice(0, 100),
      className: String(student.className || classId).slice(0, 100),
      schoolName: String(schoolDoc.data().name || '').slice(0, 120)
    };
    await db().doc(`users/${uid}`).set({
      ...identity, uid, accountStatus: 'active', createdBy: 'homework-student-auth',
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    const customToken = await admin.auth().createCustomToken(uid, identity);
    res.json({ customToken, identity });
  }));

  // ── Student assignment reads ───────────────────────────────────────────────
  app.get('/homework/assignments', requireUser, wrap(async (req, res) => {
    const u = req.user; const student = await verifyStudentRecord(u);
    const pageSize = Math.max(1, Math.min(20, Number(req.query.limit) || 20));
    const collectionRef = db().collection(`${scopeRoot(u.schoolId)}/assignments`);
    let query = collectionRef.where('className', '==', String(student.classId || student.class || u.classId)).orderBy('dueAt', 'desc');
    if (req.query.cursor) {
      const cursorSnap = await collectionRef.doc(String(req.query.cursor)).get();
      if (cursorSnap.exists) query = query.startAfter(cursorSnap);
    }
    const snap = await query.limit(pageSize + 1).get();
    const since = Date.parse(student.yearStartedAt || '') || 0;
    const docs = snap.docs.filter((d) => ['published', 'closed'].includes(String(d.data().status || '')) && !(since && Date.parse(d.data().dueAt || '') < since));
    const hasMore = snap.docs.length > pageSize;
    const page = docs.slice(0, pageSize);
    res.json({
      items: page.map((d) => ({ ...d.data(), id: d.id })),
      next: hasMore && snap.docs.length ? snap.docs[Math.min(pageSize, snap.docs.length) - 1].id : null
    });
  }));

  app.get('/homework/assignments/:assignmentId', requireUser, wrap(async (req, res) => {
    const u = req.user; await verifyStudentRecord(u);
    ids(req.params.assignmentId);
    const snap = await assignmentDoc(u.schoolId, req.params.assignmentId).get();
    if (!snap.exists) throw new HttpError(404, 'not_found', 'That homework could not be found.');
    const assignment = { ...snap.data(), id: snap.id };
    if (!canReadAssignment(u, assignment)) throw new HttpError(403, 'forbidden', 'You cannot open this homework.');
    res.json({ assignment });
  }));

  // ── Student drafts ─────────────────────────────────────────────────────────
  app.get('/homework/drafts/:assignmentId', requireUser, wrap(async (req, res) => {
    const u = req.user; await verifyStudentRecord(u); ids(req.params.assignmentId);
    const a = await assignmentDoc(u.schoolId, req.params.assignmentId).get();
    if (!a.exists || !canReadAssignment(u, a.data())) throw new HttpError(404, 'not_found', 'That homework could not be found.');
    const snap = await db().doc(studentSubcollection(u, 'homeworkDrafts') + '/' + req.params.assignmentId).get();
    res.json({ draft: snap.exists ? { ...snap.data(), id: snap.id } : null });
  }));

  app.put('/homework/drafts/:assignmentId', requireUser, wrap(async (req, res) => {
    const u = req.user; await verifyStudentRecord(u); ids(req.params.assignmentId);
    const { baseRevision, assignmentRevision } = req.body || {};
    let answers = (req.body || {}).answers;
    if (!answers || typeof answers !== 'object' || Array.isArray(answers) || JSON.stringify(answers).length > 900 * 1024) throw bad('The answer draft is invalid or too large.');
    answers = cleanAnswers(answers);
    await assertOwnPhotos(u, req.params.assignmentId, photoIdsIn(answers), false);
    const aRef = assignmentDoc(u.schoolId, req.params.assignmentId);
    const dRef = db().doc(studentSubcollection(u, 'homeworkDrafts') + '/' + req.params.assignmentId);
    const submissionRef = db().doc(studentSubcollection(u, 'homeworkSubmissions') + '/' + req.params.assignmentId);
    const outcome = await db().runTransaction(async (tx) => {
      const aSnap = await tx.get(aRef); const dSnap = await tx.get(dRef); const submissionSnap = await tx.get(submissionRef);
      if (!aSnap.exists || !canReadAssignment(u, aSnap.data())) throw new HttpError(404, 'not_found', 'That homework could not be found.');
      if (submissionSnap.exists) throw new HttpError(409, 'closed', 'This homework has already been handed in.');
      const assignment = aSnap.data();
      if (assignment.status !== 'published') throw new HttpError(409, 'closed', 'This homework is no longer accepting saved changes.');
      const due = Date.parse(assignment.dueAt || '');
      if (Number.isFinite(due) && now() > due && !assignment.allowLate) throw new HttpError(409, 'expired', 'The deadline has passed and late work is not allowed.');
      if (Number(assignmentRevision) !== Number(assignment.revision || 0)) throw new HttpError(409, 'conflict', 'This homework changed. Reload it before saving.');
      const currentRevision = dSnap.exists ? Number(dSnap.data().revision || 0) : 0;
      if (Number(baseRevision || 0) !== currentRevision) throw new HttpError(409, 'conflict', 'Your answers changed on another device.');
      const revision = currentRevision + 1;
      tx.set(dRef, {
        assignmentId: req.params.assignmentId, studentId: u.studentId, uid: u.uid,
        assignmentRevision: Number(assignmentRevision) || 0, answers,
        revision, updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });
      return revision;
    });
    res.json({ revision: outcome });
  }));

  // ── Student submission records ─────────────────────────────────────────────
  app.get('/homework/submissions', requireUser, wrap(async (req, res) => {
    const u = req.user; await verifyStudentRecord(u);
    const snap = await db().collection(studentSubcollection(u, 'homeworkSubmissions')).orderBy('receivedAt', 'desc').limit(100).get();
    res.json({ submissions: snap.docs.map((d) => {
      const x = d.data(); const receivedAt = x.receivedAt && x.receivedAt.toDate ? x.receivedAt.toDate().toISOString() : null;
      return studentSubmissionView(x, receivedAt);
    }) });
  }));

  app.get('/homework/submissions/:assignmentId/:submissionId', requireUser, wrap(async (req, res) => {
    const u = req.user; await verifyStudentRecord(u); ids(req.params.assignmentId, req.params.submissionId);
    const snap = await db().doc(studentSubcollection(u, 'homeworkSubmissions') + '/' + req.params.assignmentId).get();
    if (!snap.exists || snap.data().assignmentId !== req.params.assignmentId || snap.data().submissionId !== req.params.submissionId) return res.json({ submission: null });
    const x = snap.data(); const receivedAt = x.receivedAt && x.receivedAt.toDate ? x.receivedAt.toDate().toISOString() : null;
    res.json({ submission: studentSubmissionView(x, receivedAt) });
  }));

  app.post('/homework/submissions', requireUser, rateLimit('submit', 12), wrap(async (req, res) => {
    const u = req.user; const student = await verifyStudentRecord(u);
    const { assignmentId, submissionId, assignmentRevision } = req.body || {};
    let answers = (req.body || {}).answers;
    ids(assignmentId, submissionId);
    if (!answers || typeof answers !== 'object' || Array.isArray(answers) || JSON.stringify(answers).length > 900 * 1024) throw bad('The answers are invalid or too large.');
    if (Object.keys(answers).length > LIMITS_MARKING.answerKeys || Object.keys(answers).some((k) => !QUESTION_INDEX.test(k))) throw bad('The answers are invalid or too large.');
    if (Object.values(answers).some((v) => typeof v === 'string' && v.length > LIMITS_MARKING.answerText)) throw bad('One of your answers is too long.');
    answers = cleanAnswers(answers);
    if (photoIdsIn(answers).length) console.log('[photo]', JSON.stringify({ op: 'hand-in', stage: 'submission', uid: u.uid, schoolId: u.schoolId, assignmentId, photos: photoIdsIn(answers).length }));
    await assertOwnPhotos(u, assignmentId, photoIdsIn(answers), true);   // only photos that were fully uploaded and checked can be handed in
    const aRef = assignmentDoc(u.schoolId, assignmentId);
    // One accepted submission per student per assignment. The assignment ID is
    // the document key; submissionId makes retries idempotent and prevents a
    // second client-generated ID from creating a second accepted attempt.
    const sRef = db().doc(studentSubcollection(u, 'homeworkSubmissions') + '/' + assignmentId);
    const draftRef = db().doc(studentSubcollection(u, 'homeworkDrafts') + '/' + assignmentId);
    const indexId = crypto.createHash('sha256').update(assignmentId + ':' + u.studentId).digest('hex');
    const indexRef = db().doc(`${scopeRoot(u.schoolId)}/homeworkSubmissionIndex/${indexId}`);
    const receipt = await db().runTransaction(async (tx) => {
      const aSnap = await tx.get(aRef); const sSnap = await tx.get(sRef); const indexSnap = await tx.get(indexRef);
      if (sSnap.exists) {
        const existing = sSnap.data();
        if (existing.assignmentId !== assignmentId || existing.studentId !== u.studentId || existing.submissionId !== submissionId) {
          throw new HttpError(409, 'conflict', 'This homework has already been handed in.');
        }
        const receivedAt = existing.receivedAt && existing.receivedAt.toDate ? existing.receivedAt.toDate().toISOString() : null;
        if (!indexSnap.exists) tx.create(indexRef, {
          schoolId: u.schoolId, assignmentId, submissionId, studentId: u.studentId, uid: u.uid,
          officialStudentId: u.officialStudentId || String(student.studentId || u.studentId),
          studentName: String(student.name || student.fullName || 'Student').slice(0, 100),
          className: String(student.className || student.classId || student.class || u.classId).slice(0, 100),
          status: existing.status || 'submitted', late: !!existing.late,
          receivedAt: existing.receivedAt || admin.firestore.FieldValue.serverTimestamp(),
          receivedAtMs: Number(existing.receivedAtMs) || now()
        });
        return { assignmentId, submissionId, status: existing.status || 'submitted', receivedAt, late: !!existing.late };
      }
      if (!aSnap.exists || !canReadAssignment(u, aSnap.data())) throw new HttpError(404, 'not_found', 'That homework could not be found.');
      const assignment = aSnap.data();
      if (assignment.status !== 'published') throw new HttpError(409, 'closed', 'This homework is closed and cannot accept submissions.');
      if (Number(assignmentRevision) !== Number(assignment.revision || 0)) throw new HttpError(409, 'conflict', 'This homework changed after you opened it. Reload before handing it in.');
      const due = Date.parse(assignment.dueAt || '');
      const late = Number.isFinite(due) && now() > due;
      if (late && !assignment.allowLate) throw new HttpError(409, 'expired', 'The deadline has passed and late submissions are not allowed.');
      const receivedAt = admin.firestore.FieldValue.serverTimestamp();
      tx.create(sRef, {
        assignmentId, submissionId, studentId: u.studentId, uid: u.uid, schoolId: u.schoolId,
        assignmentRevision: Number(assignmentRevision) || 0, answers,
        status: 'submitted', late, receivedAt, receivedAtMs: now()
      });
      tx.create(indexRef, {
        schoolId: u.schoolId, assignmentId, submissionId, studentId: u.studentId, uid: u.uid,
        officialStudentId: u.officialStudentId || String(student.studentId || u.studentId),
        studentName: String(student.name || student.fullName || 'Student').slice(0, 100),
        className: String(student.className || student.classId || student.class || u.classId).slice(0, 100),
        status: 'submitted', late, receivedAt, receivedAtMs: now()
      });
      tx.delete(draftRef);
      // The teacher's notification is written in this same transaction: it exists only if the
      // submission committed, and its id is derived from (assignment, student), so a retry,
      // double tap or lost response can never create a second one.
      if (assignment.teacherId) {
        const key = `submission:${assignmentId}:${u.studentId}`;
        const nid = notificationId(key);
        const studentName = String(student.name || student.fullName || 'Student').slice(0, 100);
        const className = String(student.className || student.classId || student.class || u.classId).slice(0, 100);
        tx.set(notificationRef(assignment.teacherId, nid), notificationDoc({
          notificationId: nid, recipientUid: assignment.teacherId, recipientRole: 'teacher', schoolId: u.schoolId,
          type: 'homework_submission_received', title: 'New homework submission',
          message: studentName + ' \u00b7 ' + className + ' \u00b7 ' + String(assignment.title || 'Homework'),
          assignmentId, submissionId, studentId: u.studentId, teacherId: assignment.teacherId, submittedAtMs: now(), late,
          deduplicationKey: key, link: { type: 'submission', assignmentId, studentId: u.studentId }
        }));
      }
      auditEntry(tx, u, 'submission_created', { assignmentId, studentId: u.studentId, submissionId, details: { late } });
      return { assignmentId, submissionId, status: 'submitted', receivedAt: new Date(now()).toISOString(), late };
    });
    res.status(201).json(receipt);
  }));

  // ── Teacher submission inbox and secure answer retrieval ───────────────────
  // Submission answers remain in each student's private record. This school-level
  // index contains only listing metadata so teachers can page through a large class
  // without scanning every student document or downloading every answer.
  const backfilling = new Set();
  async function teacherAssignmentFor(u, assignmentId, route) {
    const snap = await assignmentDoc(u.schoolId, assignmentId).get();
    if (!snap.exists) throw new HttpError(404, 'not_found', 'That assignment could not be found.');
    const assignment = { ...snap.data(), id: snap.id };
    const owns = isTeacher(u) && assignment.teacherId === u.uid;
    if (!owns && !isLeader(u)) { auditDenied(u, route || 'teacher_assignment', assignmentId); throw new HttpError(403, 'forbidden', 'You cannot view submissions for this assignment.'); }
    return assignment;
  }

  app.get('/homework/teacher/assignments/:assignmentId/submissions', requireUser, rateLimit('teacherList', 60), wrap(async (req, res) => {
    const u = req.user;
    ids(req.params.assignmentId);
    const assignment = await teacherAssignmentFor(u, req.params.assignmentId);
    const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 25));
    const index = db().collection(`${scopeRoot(u.schoolId)}/homeworkSubmissionIndex`);
    let query = index.where('assignmentId', '==', assignment.id).orderBy('receivedAt', 'desc');
    if (req.query.cursor) {
      const cursorId = String(req.query.cursor);
      if (!/^[a-f0-9]{64}$/.test(cursorId)) throw bad('The submission page cursor is invalid.');
      const cursor = await index.doc(cursorId).get();
      if (!cursor.exists || cursor.data().assignmentId !== assignment.id) throw bad('The submission page cursor is invalid.');
      query = query.startAfter(cursor);
    }
    const snap = await query.limit(limit + 1).get();
    const docs = snap.docs.slice(0, limit);
    let submissions = docs.map((d) => {
      const x = d.data();
      const receivedAt = x.receivedAt && x.receivedAt.toDate ? x.receivedAt.toDate().toISOString() : null;
      return {
        indexId: d.id, assignmentId: x.assignmentId, submissionId: x.submissionId,
        studentId: x.studentId, officialStudentId: x.officialStudentId || '',
        studentName: x.studentName || 'Student', className: x.className || '',
        status: x.status || 'submitted', late: !!x.late, receivedAt,
        marked: !!x.marked, score: Number.isFinite(Number(x.score)) ? Number(x.score) : null,
        totalPossible: Number(x.totalPossible) || null, markVersion: Number(x.markVersion) || 0, releasedVersion: Number(x.releasedVersion) || 0,
        resultStatus: x.resultStatus || (x.feedbackReleased ? 'released' : x.marked ? 'in_progress' : 'not_marked'), feedbackReleased: !!x.feedbackReleased
      };
    });
    // Transitional compatibility: older accepted submissions predate the index.
    // Backfill the index lazily when a teacher opens an assignment inbox.
    const backfillMarker = db().doc(`${scopeRoot(u.schoolId)}/homeworkBackfill/${assignment.id}`);
    const backfillKey = u.schoolId + ':' + assignment.id;
    let doBackfill = !submissions.length && !req.query.cursor && !isWorkspaceId(u.schoolId) && !backfilling.has(backfillKey);
    if (doBackfill && (await backfillMarker.get()).exists) doBackfill = false; // an empty inbox is not scanned on every open
    if (doBackfill) {
      backfilling.add(backfillKey);
      setTimeout(() => backfilling.delete(backfillKey), 60000).unref();
      const legacy = await db().collectionGroup('homeworkSubmissions')
        .where('assignmentId', '==', assignment.id).limit(250).get();
      const matching = legacy.docs.filter((d) =>
        d.id === assignment.id && d.ref.path.startsWith(`${scopeRoot(u.schoolId)}/students/`) &&
        d.ref.parent.parent && d.ref.parent.parent.id === d.data().studentId
      );
      const legacyRows = await Promise.all(matching.map(async (d) => {
        const x = d.data();
        const studentSnap = await d.ref.parent.parent.get();
        const student = studentSnap.exists ? studentSnap.data() : {};
        const indexId = crypto.createHash('sha256').update(assignment.id + ':' + x.studentId).digest('hex');
        const row = {
          schoolId: u.schoolId, assignmentId: assignment.id, submissionId: x.submissionId,
          studentId: x.studentId, uid: x.uid || '',
          officialStudentId: String(student.studentId || x.studentId),
          studentName: String(student.name || student.fullName || 'Student').slice(0, 100),
          className: String(student.className || student.classId || student.class || '').slice(0, 100),
          status: x.status || 'submitted', late: !!x.late,
          receivedAt: x.receivedAt || admin.firestore.FieldValue.serverTimestamp(),
          receivedAtMs: Number(x.receivedAtMs) || now()
        };
        await index.doc(indexId).create(row).catch((error) => {
          if (error.code !== 6 && error.code !== 'already-exists') throw error;
        });
        const receivedAt = x.receivedAt && x.receivedAt.toDate ? x.receivedAt.toDate().toISOString() : null;
        return {
          indexId, assignmentId: assignment.id, submissionId: x.submissionId,
          studentId: x.studentId, officialStudentId: row.officialStudentId,
          studentName: row.studentName, className: row.className,
          status: row.status, late: row.late, receivedAt, marked: !!x.marked,
          score: Number.isFinite(Number(x.score)) ? Number(x.score) : null
        };
      }));
      submissions = legacyRows.sort((a, b) => String(b.receivedAt || '').localeCompare(String(a.receivedAt || ''))).slice(0, limit);
      await backfillMarker.set({ doneAtMs: now() }).catch(() => {});
      backfilling.delete(backfillKey);
    }
    res.set('Cache-Control', 'no-store');
    res.json({ assignment: { id: assignment.id, title: assignment.title, totalMarks: assignment.totalMarks, questionCount: assignment.questionCount, revision: Number(assignment.revision) || 0 }, submissions, next: snap.docs.length > limit && docs.length ? docs[docs.length - 1].id : null });
  }));

  app.get('/homework/teacher/assignments/:assignmentId/submissions/:studentId', requireUser, rateLimit('teacherOpen', 120), wrap(async (req, res) => {
    const u = req.user;
    ids(req.params.assignmentId, req.params.studentId);
    const assignment = await teacherAssignmentFor(u, req.params.assignmentId, 'open_submission');
    const studentId = req.params.studentId;
    const ref = db().doc(`${scopeRoot(u.schoolId)}/students/${studentId}/homeworkSubmissions/${assignment.id}`);
    const snap = await ref.get();
    if (!snap.exists || snap.data().assignmentId !== req.params.assignmentId || snap.data().studentId !== studentId) {
      throw new HttpError(404, 'not_found', 'That student has not submitted this assignment.');
    }
    // A device that already holds this exact version is told so, without reading the guide, index and history again.
    const stamp = [snap.data().submissionId, Number(snap.data().markVersion) || 0, Number(snap.data().releasedVersion) || 0, Number(assignment.revision) || 0].join(':');
    if (req.query.have === stamp) { res.set('Cache-Control', 'no-store'); return res.json({ unchanged: true }); }
    const keySnap = await db().doc(`${scopeRoot(u.schoolId)}/teachers/${assignment.teacherId}/assignmentKeys/${assignment.id}`).get();
    const indexSnap = await db().doc(`${scopeRoot(u.schoolId)}/homeworkSubmissionIndex/${sha(assignment.id + ':' + studentId)}`).get();
    const versionsSnap = await db().collection(`${scopeRoot(u.schoolId)}/students/${studentId}/homeworkResults/${assignment.id}/versions`).orderBy('version', 'desc').limit(20).get();
    const x = snap.data();
    const student = indexSnap.exists ? indexSnap.data() : {};
    const guide = keySnap.exists && Array.isArray(keySnap.data().questions) ? effectiveGuide(keySnap.data().questions) : [];
    const totalPossible = paperTotal(guide, x.markBoxes);
    const score = Number.isFinite(Number(x.score)) && x.score !== null && x.score !== undefined ? Number(x.score) : null;
    const releasedVersion = Number(x.releasedVersion) || 0;
    const released = !!(x.releasedSummary || x.feedbackReleased);
    const resultStatus = x.resultStatus || (released ? 'released' : x.marked ? (x.markingStatus === 'complete' ? 'ready_to_release' : 'in_progress') : 'not_marked');
    res.set('Cache-Control', 'no-store');
    res.json({ stamp, submission: {
      assignmentId: x.assignmentId, submissionId: x.submissionId, studentId: x.studentId,
      officialStudentId: student.officialStudentId || '', studentName: student.studentName || 'Student', className: student.className || '',
      assignmentRevision: x.assignmentRevision, answers: x.answers || {},
      marksByQuestion: x.marksByQuestion || {}, marksByPart: x.marksByPart || {}, markBoxes: x.markBoxes || {}, questionFeedback: x.questionFeedback || {}, shareModelAnswers: !!x.shareModelAnswers,
      score, totalMarks: totalPossible, percentage: score !== null && totalPossible > 0 ? round2(score / totalPossible * 100) : null,
      feedback: x.feedback || '', feedbackReleased: released,
      marked: !!x.marked, markingStatus: x.markingStatus || 'unmarked',
      resultStatus, markVersion: Number(x.markVersion) || 0, releasedVersion,
      hasUnreleasedChanges: released && x.releasedHash !== x.contentHash,
      releasedAt: x.releasedSummary ? toIso(x.releasedSummary.releasedAt) : null,
      status: x.status || 'submitted', late: !!x.late, receivedAt: toIso(x.receivedAt),
      markingGuide: guide,
      assignment: { title: assignment.title || '', subject: assignment.subject || '', className: assignment.className || '', dueAt: assignment.dueAt || null },
      questions: Array.isArray(assignment.questions) ? assignment.questions : [],
      history: versionsSnap.docs.map((d) => {
        const v = d.data();
        return { version: v.version, releasedAt: toIso(v.releasedAt), score: v.totalAwarded, totalPossible: v.totalPossible, reason: v.correction ? v.correction.reason : '' };
      })
    }});
  }));

  // Save marks (private) or save-and-release (publishes an immutable version).
  //  - Saving never changes what the student can see.
  //  - A release writes a new immutable version, the student's latest result, an
  //    audit entry and the student's notification in ONE transaction.
  //  - Releases are idempotent (same releaseRequestId, or unchanged content, is a no-op).
  //  - Changing a released result needs a reason, bumps the version and notifies again.
  //  - expectedVersion stops two sessions silently overwriting each other.
  app.post('/homework/teacher/assignments/:assignmentId/submissions/:studentId/mark', requireUser, rateLimit('mark', 60), wrap(async (req, res) => {
    const u = req.user;
    ids(req.params.assignmentId, req.params.studentId);
    const assignment = await teacherAssignmentFor(u, req.params.assignmentId, 'mark_submission');
    const studentId = req.params.studentId;
    const body = req.body || {};
    if (body.feedback !== undefined && typeof body.feedback !== 'string') throw bad('Feedback must be text.');
    const overall = (body.feedback || '').trim();
    if (overall.length > LIMITS_MARKING.feedback) throw bad('Feedback must be 5,000 characters or fewer.');
    const releaseFeedback = body.releaseFeedback === true;
    const shareModelAnswers = body.shareModelAnswers === true;
    const reason = typeof body.correctionReason === 'string' ? body.correctionReason.trim() : '';
    if (reason.length > LIMITS_MARKING.reason) throw bad('The correction reason must be 500 characters or fewer.');
    let releaseRequestId = '';
    if (body.releaseRequestId !== undefined && body.releaseRequestId !== null) {
      if (typeof body.releaseRequestId !== 'string' || !ID.test(body.releaseRequestId)) throw bad('The release request id is malformed.');
      releaseRequestId = body.releaseRequestId;
    }
    let expectedVersion = null;
    if (body.expectedVersion !== undefined && body.expectedVersion !== null) {
      if (!Number.isInteger(body.expectedVersion) || body.expectedVersion < 0) throw bad('The version number is invalid.');
      expectedVersion = body.expectedVersion;
    }
    const keySnap = await db().doc(`${scopeRoot(u.schoolId)}/teachers/${assignment.teacherId}/assignmentKeys/${assignment.id}`).get();
    if (!keySnap.exists || !Array.isArray(keySnap.data().questions)) throw new HttpError(409, 'conflict', 'The teacher marking guide is unavailable for this assignment.');
    const guide = effectiveGuide(keySnap.data().questions);
    // An app that does not know about marking boxes sends none; it must not wipe boxes saved by a newer one (checked below).
    const boxesSent = body.markBoxes !== undefined && body.markBoxes !== null;
    const cleanBoxes = parseMarkBoxes(body.markBoxes, guide);
    const totalPossible = paperTotal(guide, cleanBoxes);
    if (!(totalPossible > 0)) throw new HttpError(409, 'no_marks', 'This assignment has no marks to award. Add a marking box and say what it is out of.');
    const cleanPartMarks = parsePartMarks(body.marksByPart, guide);
    const cleanMarks = parseMarks(body.marksByQuestion, guide);
    for (const [qIndex, parts] of Object.entries(cleanPartMarks)) cleanMarks[qIndex] = paperRule(guide[Number(qIndex)]) ? paperTally(guide[Number(qIndex)], parts).score : round2(Object.values(parts).reduce((sum, mark) => sum + mark, 0));
    for (const [qIndex, boxes] of Object.entries(cleanBoxes)) {
      const g = guide[Number(qIndex)], hasParts = Array.isArray(g.parts) && g.parts.length;
      const awarded = boxes.filter((b) => b.awarded !== null);
      const boxSum = awarded.reduce((sum, b) => sum + b.awarded, 0);
      if (!hasParts) delete cleanMarks[qIndex]; // the boxes replace the single mark
      if (awarded.length) cleanMarks[qIndex] = round2((hasParts ? cleanMarks[qIndex] || 0 : 0) + boxSum);
    }
    const cleanFeedback = parseQuestionFeedback(body.questionFeedback, guide);
    const complete = guide.every((q, i) => {
      const parts = Array.isArray(q.parts) ? q.parts : [];
      const boxes = cleanBoxes[String(i)];
      if (boxes) {
        if (boxes.some((b) => b.awarded === null)) return false;
        if (!parts.length) return true;
      }
      if (parts.length && paperRule(q)) return paperTally(q, cleanPartMarks[String(i)] || {}).complete;
      return parts.length ? parts.every((part, pi) => Object.prototype.hasOwnProperty.call(cleanPartMarks[String(i)] || {}, String(pi))) : Object.prototype.hasOwnProperty.call(cleanMarks, String(i));
    });
    if (releaseFeedback && !complete) throw new HttpError(409, 'incomplete', 'Mark every question and each of its sub-questions before releasing feedback to the student.');
    const markedCount = guide.reduce((count, q, i) => {
      const parts = Array.isArray(q.parts) ? q.parts : [];
      const boxes = cleanBoxes[String(i)];
      if (boxes) count += boxes.filter((b) => b.awarded !== null).length;
      if (boxes && !parts.length) return count;
      return count + (parts.length ? Object.keys(cleanPartMarks[String(i)] || {}).length : (Object.prototype.hasOwnProperty.call(cleanMarks, String(i)) ? 1 : 0));
    }, 0);
    const score = round2(Object.values(cleanMarks).reduce((sum, mark) => sum + mark, 0));
    const percentage = round2(score / totalPossible * 100);
    const hash = contentHash(cleanMarks, cleanPartMarks, cleanFeedback, overall, shareModelAnswers, cleanBoxes);

    const submissionRef = db().doc(`${scopeRoot(u.schoolId)}/students/${studentId}/homeworkSubmissions/${assignment.id}`);
    const indexRef = db().doc(`${scopeRoot(u.schoolId)}/homeworkSubmissionIndex/${sha(assignment.id + ':' + studentId)}`);
    const resultPath = `${scopeRoot(u.schoolId)}/students/${studentId}/homeworkResults/${assignment.id}`;
    const serverTime = admin.firestore.FieldValue.serverTimestamp();

    const outcome = await db().runTransaction(async (tx) => {
      const subSnap = await tx.get(submissionRef);
      const indexSnap = await tx.get(indexRef);
      const resultSnap = await tx.get(db().doc(resultPath));
      if (!subSnap.exists || subSnap.data().assignmentId !== assignment.id) throw new HttpError(404, 'not_found', 'That student has not submitted this assignment.');
      const cur = subSnap.data();
      if (!boxesSent && cur.markBoxes && Object.keys(cur.markBoxes).length) throw new HttpError(409, 'app_outdated', 'This work was marked with named marking boxes. Close and reopen TeachMate to update it, then try again.');
      const curVersion = Number(cur.markVersion) || 0;
      const releasedVersion = Number(cur.releasedVersion) || 0;
      const legacyReleased = !!cur.feedbackReleased && !cur.releasedSummary && !releasedVersion;
      const changed = cur.contentHash !== hash;
      const current = (extra) => Object.assign({
        score: Number.isFinite(Number(cur.score)) ? Number(cur.score) : score, markVersion: curVersion, releasedVersion,
        resultStatus: cur.resultStatus || 'in_progress', feedbackReleased: !!(cur.releasedSummary || cur.feedbackReleased),
        hasUnreleasedChanges: (releasedVersion > 0 || legacyReleased) && cur.releasedHash !== cur.contentHash
      }, extra);

      // A retried release (lost response, double tap) is recognised before the version
      // check, so it succeeds quietly instead of reporting a conflict with itself.
      if (releaseFeedback && releasedVersion > 0 && ((releaseRequestId && cur.lastReleaseRequestId === releaseRequestId) || cur.releasedHash === hash)) {
        return current({ replay: true, resultStatus: 'released', hasUnreleasedChanges: false });
      }
      if (curVersion > 0 && expectedVersion !== curVersion) {
        throw new HttpError(409, 'version_conflict', 'Someone else saved marks for this student while you were working. Reload the submission and check before saving again.', { currentVersion: curVersion });
      }
      if (!releaseFeedback && !changed && curVersion > 0) return current({ unchanged: true });

      const newVersion = changed || curVersion === 0 ? curVersion + 1 : curVersion;
      const changes = [];
      const prevMarks = cur.marksByQuestion || {};
      for (const k of new Set(Object.keys(prevMarks).concat(Object.keys(cleanMarks)))) {
        if (prevMarks[k] !== cleanMarks[k]) changes.push({ question: Number(k) + 1, from: k in prevMarks ? prevMarks[k] : null, to: k in cleanMarks ? cleanMarks[k] : null });
      }
      changes.sort((a, b) => a.question - b.question);
      const details = { changes: changes.slice(0, LIMITS_MARKING.audit), feedbackChanged: JSON.stringify(cur.questionFeedback || {}) !== JSON.stringify(cleanFeedback) || (cur.feedback || '') !== overall,
        boxesChanged: JSON.stringify(sortedObject(cur.markBoxes || {})) !== JSON.stringify(sortedObject(cleanBoxes)) };

      const patch = {
        marksByQuestion: cleanMarks, marksByPart: cleanPartMarks, markBoxes: cleanBoxes, questionFeedback: cleanFeedback, shareModelAnswers, feedback: overall,
        score, percentage, totalPossible, marked: markedCount > 0, markingStatus: complete ? 'complete' : 'in_progress',
        markVersion: newVersion, contentHash: hash, markedBy: u.uid, markedAt: serverTime
      };
      if (legacyReleased) {
        // Results released before versioning existed: keep what the student was shown, so later edits cannot leak.
        patch.releasedSummary = {
          version: 0, score: Number.isFinite(Number(cur.score)) ? Number(cur.score) : null, total: totalPossible,
          percentage: Number.isFinite(Number(cur.score)) ? round2(Number(cur.score) / totalPossible * 100) : null,
          feedback: cur.feedback || '', releasedAt: cur.feedbackReleasedAt || null
        };
      }
      const indexPatch = { marked: markedCount > 0, score, percentage, totalPossible, markingStatus: patch.markingStatus, markVersion: newVersion, markedAt: serverTime };

      if (!releaseFeedback) {
        const state = releasedVersion > 0 || legacyReleased ? 'released' : complete ? 'ready_to_release' : markedCount > 0 ? 'in_progress' : 'not_marked';
        patch.resultStatus = state; indexPatch.resultStatus = state;
        tx.update(submissionRef, patch);
        if (indexSnap.exists) tx.update(indexRef, indexPatch);
        auditEntry(tx, u, 'marking_saved', { assignmentId: assignment.id, studentId, markVersion: newVersion, details });
        return { score, markVersion: newVersion, releasedVersion, resultStatus: state, feedbackReleased: !!(cur.releasedSummary || cur.feedbackReleased), hasUnreleasedChanges: (releasedVersion > 0 || legacyReleased) };
      }

      const isCorrection = releasedVersion > 0 || legacyReleased;
      if (isCorrection && resultSnap.exists) {
        // Audit what changed relative to what the student was last shown, not the working copy.
        const shown = {};
        (resultSnap.data().questions || []).forEach((q) => { shown[String(q.index)] = q.awarded; });
        const delta = [];
        for (const k of new Set(Object.keys(shown).concat(Object.keys(cleanMarks)))) if (shown[k] !== cleanMarks[k]) delta.push({ question: Number(k) + 1, from: k in shown ? shown[k] : null, to: k in cleanMarks ? cleanMarks[k] : null });
        details.changes = delta.sort((a, b) => a.question - b.question).slice(0, LIMITS_MARKING.audit);
      }
      if (isCorrection && reason.length < 5) throw new HttpError(400, 'reason_required', 'Explain why you are correcting a result that students have already seen.');
      const relVersion = releasedVersion + 1;
      const snapshot = {
        schoolId: u.schoolId, assignmentId: assignment.id, studentId, submissionId: cur.submissionId, version: relVersion, status: 'released',
        assignmentTitle: String(assignment.title || ''), subject: String(assignment.subject || ''), assignmentRevision: Number(cur.assignmentRevision) || 0,
        teacherId: assignment.teacherId, teacherName: u.name || '', markedBy: u.uid, markedAt: serverTime, releasedAt: serverTime,
        submittedAt: cur.receivedAt || null, late: !!cur.late,
        totalAwarded: score, totalPossible, percentage, overallFeedback: overall, contentHash: hash,
        previousVersion: releasedVersion || null, correction: isCorrection ? { reason, by: u.uid } : null,
        questions: guide.map((g, i) => {
          const q = (Array.isArray(assignment.questions) ? assignment.questions[i] : null) || {};
          const item = {
            index: i, type: String(q.type || ''), prompt: String(q.prompt || q.text || q.question || q.title || '').slice(0, 4000),
            maxMarks: questionMax(g, cleanBoxes[String(i)]), awarded: cleanMarks[String(i)], answerText: readableAnswer(q, cur.answers && cur.answers[String(i)]),
            photos: photoIdsIn({ a: cur.answers && cur.answers[String(i)] }),
            boxes: (cleanBoxes[String(i)] || []).map((b) => ({ name: b.name, maxMarks: b.max, awarded: b.awarded, comment: b.comment })),
            feedback: cleanFeedback[String(i)] || '',
            parts: (Array.isArray(g.parts) ? g.parts : []).map((part, pi) => ({
              label: String(part.label || ('Part ' + String.fromCharCode(97 + pi))).slice(0, 200),
              maxMarks: Number(part.marks) || 0,
              awarded: cleanPartMarks[String(i)] && Object.prototype.hasOwnProperty.call(cleanPartMarks[String(i)], String(pi)) ? cleanPartMarks[String(i)][String(pi)] : null
            }))
          };
          if (shareModelAnswers && g.expectedAnswer) item.modelAnswer = String(g.expectedAnswer).slice(0, 4000);
          return item;
        })
      };
      tx.set(db().doc(resultPath), snapshot);
      tx.create(db().doc(`${resultPath}/versions/${relVersion}`), snapshot);
      patch.releasedVersion = relVersion; patch.releasedHash = hash; patch.lastReleaseRequestId = releaseRequestId || null;
      patch.feedbackReleased = true; patch.feedbackReleasedAt = serverTime; patch.resultStatus = 'released';
      patch.releasedSummary = { version: relVersion, score, total: totalPossible, percentage, feedback: overall, releasedAt: serverTime };
      tx.update(submissionRef, patch);
      if (indexSnap.exists) tx.update(indexRef, Object.assign(indexPatch, { resultStatus: 'released', feedbackReleased: true, releasedVersion: relVersion }));
      auditEntry(tx, u, isCorrection ? 'result_corrected' : 'result_released', { assignmentId: assignment.id, studentId, markVersion: newVersion, releasedVersion: relVersion, details: Object.assign({ reason: isCorrection ? reason : null }, details) });
      if (cur.uid) {
        const key = `result:${assignment.id}:${studentId}:v${relVersion}`;
        const nid = notificationId(key);
        tx.set(notificationRef(cur.uid, nid), notificationDoc({
          notificationId: nid, recipientUid: cur.uid, recipientRole: 'student', schoolId: u.schoolId,
          type: isCorrection ? 'homework_result_corrected' : 'homework_marked',
          title: isCorrection ? 'Your marked homework was corrected' : 'Your homework has been marked!',
          message: String(assignment.title || 'Homework') + ' · Your score: ' + score + '/' + totalPossible + (isCorrection ? '. Your teacher corrected your result.' : '. Your teacher has released your marks and feedback.'),
          assignmentId: assignment.id, submissionId: cur.submissionId, studentId, teacherId: assignment.teacherId,
          deduplicationKey: key, link: { type: 'result', assignmentId: assignment.id }
        }));
      }
      return { score, markVersion: newVersion, releasedVersion: relVersion, resultStatus: 'released', feedbackReleased: true, hasUnreleasedChanges: false };
    });

    res.json({
      saved: true, score: outcome.score, totalMarks: totalPossible, percentage: totalPossible > 0 ? round2(outcome.score / totalPossible * 100) : null,
      markingStatus: complete ? 'complete' : 'in_progress', feedbackReleased: outcome.feedbackReleased, resultStatus: outcome.resultStatus,
      markVersion: outcome.markVersion, releasedVersion: outcome.releasedVersion, hasUnreleasedChanges: !!outcome.hasUnreleasedChanges,
      idempotent: !!outcome.replay, unchanged: !!outcome.unchanged
    });
  }));

  // ── Student: released results only ─────────────────────────────────────────
  // The student is identified by the verified token and trusted profile, never by
  // an id in the request. Unreleased marks are not stored in this document.
  app.get('/homework/results/:assignmentId', requireUser, rateLimit('results', 60), wrap(async (req, res) => {
    const u = req.user; await verifyStudentRecord(u); ids(req.params.assignmentId);
    const snap = await db().doc(studentSubcollection(u, 'homeworkResults') + '/' + req.params.assignmentId).get();
    res.set('Cache-Control', 'no-store');
    if (snap.exists && snap.data().studentId === u.studentId && snap.data().schoolId === u.schoolId) return res.json({ result: studentResult(snap.data()) });
    // Results released before versioning have only a summary on the submission.
    const sub = await db().doc(studentSubcollection(u, 'homeworkSubmissions') + '/' + req.params.assignmentId).get();
    if (sub.exists && sub.data().feedbackReleased) {
      const x = sub.data(); const r = x.releasedSummary || { score: x.score, total: null, percentage: null, feedback: x.feedback };
      return res.json({ result: { assignmentId: req.params.assignmentId, version: 0, status: 'released', legacy: true, totalAwarded: r.score === undefined ? null : r.score, totalPossible: r.total || null, percentage: r.percentage || null, overallFeedback: r.feedback || '', submittedAt: toIso(x.receivedAt), questions: [], late: !!x.late } });
    }
    throw new HttpError(404, 'not_found', 'Your marked homework is not available yet.');
  }));

  // ── Notifications (teacher, school leader and student) ─────────────────────
  const notifier = (u) => { if (!(isStudent(u) || isTeacher(u) || isLeader(u))) throw new HttpError(403, 'forbidden', 'Notifications are not available for this account.'); };
  app.get('/homework/notifications/unread-count', requireUser, rateLimit('notifyPoll', 60), wrap(async (req, res) => {
    notifier(req.user);
    const agg = await db().collection(`users/${req.user.uid}/notifications`).where('isRead', '==', false).count().get();
    res.set('Cache-Control', 'no-store');
    res.json({ unreadCount: agg.data().count });
  }));
  app.get('/homework/notifications', requireUser, rateLimit('notify', 40), wrap(async (req, res) => {
    const u = req.user; notifier(u);
    const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 30));
    const coll = db().collection(`users/${u.uid}/notifications`);
    let query = coll.orderBy('createdAt', 'desc');
    if (req.query.cursor) {
      const cursorId = String(req.query.cursor);
      if (!ID.test(cursorId)) throw bad('The notification page cursor is invalid.');
      const cursor = await coll.doc(cursorId).get();
      if (!cursor.exists) throw bad('The notification page cursor is invalid.');
      query = query.startAfter(cursor);
    }
    const snap = await query.limit(limit + 1).get();
    const docs = snap.docs.slice(0, limit);
    const agg = await coll.where('isRead', '==', false).count().get();
    res.set('Cache-Control', 'no-store');
    res.json({ notifications: docs.map(notificationView), unreadCount: agg.data().count, next: snap.docs.length > limit && docs.length ? docs[docs.length - 1].id : null });
  }));
  app.post('/homework/notifications/read-all', requireUser, rateLimit('notifyRead', 20), wrap(async (req, res) => {
    const u = req.user; notifier(u);
    const snap = await db().collection(`users/${u.uid}/notifications`).where('isRead', '==', false).limit(400).get();
    const batch = db().batch();
    snap.docs.forEach((d) => batch.update(d.ref, { isRead: true, readAt: admin.firestore.FieldValue.serverTimestamp(), status: 'read' }));
    await batch.commit();
    res.json({ updated: snap.docs.length, more: snap.docs.length === 400 });
  }));
  app.post('/homework/notifications/:notificationId/read', requireUser, rateLimit('notifyRead', 120), wrap(async (req, res) => {
    const u = req.user; notifier(u); ids(req.params.notificationId);
    const ref = notificationRef(u.uid, req.params.notificationId); // the path is the caller's own: no other user's notification is reachable
    const snap = await ref.get();
    if (!snap.exists) throw new HttpError(404, 'not_found', 'That notification could not be found.');
    if (!snap.data().isRead) await ref.update({ isRead: true, readAt: admin.firestore.FieldValue.serverTimestamp(), status: 'read' });
    res.json({ ok: true });
  }));

  const sameManifest = (a, b) => {
    const ka = Object.keys(a || {}); const kb = Object.keys(b || {});
    return ka.length === kb.length && ka.every((id) => b[id] && ['kind', 'name', 'contentType', 'size', 'sha256', 'key'].every((f) => a[id][f] === b[id][f]));
  };
  const OUTSTANDING_UPLOADS_MAX = 40;
  const PUBLISHES_PER_DAY = { school: 150, independent: 60 };
  const INDEPENDENT_ASSIGNMENTS_MAX = 500;

  app.post('/homework/uploads/sign', requireUser, H.dlimit('uploadSign', 40), wrap(async (req, res) => {
    const u = req.user; requirePublisher(u);
    const { assignmentId, publishId, resources } = req.body || {};
    ids(assignmentId, publishId);
    if (!Array.isArray(resources) || !resources.length || resources.length > LIMITS.count) throw bad('Between 1 and ' + LIMITS.count + ' files are expected.');
    const seen = new Set(); let total = 0;
    const manifest = {};
    for (const r of resources) {
      ids(r && r.id);
      if (seen.has(r.id)) throw bad('Duplicate file id.'); seen.add(r.id);
      if (!TYPES[r.kind]) throw bad('Unknown file kind.');
      if (typeof r.contentType !== 'string' || !TYPES[r.kind].test(r.contentType)) throw bad('That file type is not allowed.');
      if (!Number.isInteger(r.size) || r.size < 1 || r.size > (r.kind === 'diagram-package' ? LIMITS.packageJson : LIMITS.file)) throw bad('A file is empty or too large.');
      if (typeof r.sha256 !== 'string' || !SHA.test(r.sha256)) throw bad('A file checksum is missing.');
      total += r.size;
      const contentType = String(r.contentType).toLowerCase();
      let name = safeUploadName(r.name);
      // The app names diagram pictures "diagram-1" with no extension, and a resized photo can keep its old one.
      // For pictures, take the extension from the type; verify still checks the file's real bytes.
      if ((r.kind === 'diagram-image' || r.kind === 'question-media') && !extensionMatches(name, contentType)) {
        name = name.replace(/\.(png|jpe?g|webp|gif|heic|heif)$/i, '').slice(0, 170) + EXTENSIONS[contentType][0];
      }
      if (!extensionMatches(name, contentType)) throw bad('The file extension does not match its declared file type.');
      manifest[r.id] = { kind: r.kind, name, contentType, size: r.size, sha256: r.sha256, key: keyFor(u.schoolId, assignmentId, publishId, r.id) };
    }
    if (total > LIMITS.total + LIMITS.count * LIMITS.packageJson) throw bad('The files are too large in total.');

    // The assignment id must not belong to anyone else.
    const existing = await assignmentDoc(u.schoolId, assignmentId).get();
    if (existing.exists && existing.data().teacherId !== u.uid) throw new HttpError(403, 'forbidden', 'This assignment belongs to another teacher.');
    const history = await uploadsFor(u.schoolId, assignmentId);
    if (history.some((h) => h.teacherId !== u.uid)) throw new HttpError(403, 'forbidden', 'This assignment belongs to another teacher.');
    const started = await uploadDoc(u.schoolId, publishId).get();
    if (started.exists) {
      // A retry of the very same publication (lost response, double tap, flaky network): hand back fresh upload links
      // instead of an error, so a publish is never stuck half way.
      const ex = started.data();
      if (ex.teacherId === u.uid && ex.assignmentId === assignmentId && ex.status !== 'discarded' && sameManifest(ex.resources, manifest)) {
        const again = [];
        for (const [id, m] of Object.entries(ex.resources)) {
          const signed = await storage.presignPut({ key: m.key, contentType: m.contentType, size: m.size, ttl: LIMITS.ttl });
          again.push({ id, url: signed.url, method: 'PUT', headers: signed.headers });
        }
        return res.json({ publishId, expiresIn: LIMITS.ttl, uploads: again, resumed: true });
      }
      throw new HttpError(409, 'conflict', 'This publication was already started.');
    }

    // Quotas (a retry above is never counted against them).
    const independentScope = isWorkspaceId(u.schoolId);
    if (await H.dhit('publishDay', u.uid, independentScope ? PUBLISHES_PER_DAY.independent : PUBLISHES_PER_DAY.school, 86400000)) {
      throw new HttpError(429, 'quota', 'You have reached today\'s publishing limit. Try again tomorrow.');
    }
    const outstanding = await db().collection('uploadSweep').where('teacherId', '==', u.uid).count().get();
    if (outstanding.data().count >= OUTSTANDING_UPLOADS_MAX) throw new HttpError(429, 'quota', 'You have too many unfinished publications. Wait a few minutes for them to be cleaned up, then try again.');
    if (independentScope && !existing.exists) {
      const mine = await db().collection(`${scopeRoot(u.schoolId)}/assignments`).count().get();
      if (mine.data().count >= INDEPENDENT_ASSIGNMENTS_MAX) throw new HttpError(409, 'quota', 'You have reached the limit of ' + INDEPENDENT_ASSIGNMENTS_MAX + ' assignments. Delete or archive old ones first.');
    }

    // tidy this teacher's abandoned, never-committed uploads
    const liveId = existing.exists ? existing.data().publishId : null;
    for (const h of history) if (h.status === 'pending' && h.id !== liveId && now() - h.createdAtMs > STALE_PENDING_MS) await dropUpload(h);

    await uploadDoc(u.schoolId, publishId).set({ publishId, assignmentId, schoolId: u.schoolId, teacherId: u.uid, status: 'pending', createdAtMs: now(), resources: manifest });
    await db().doc('uploadSweep/' + sweepId(u.schoolId, publishId)).set({
      uploadPath: `${scopeRoot(u.schoolId)}/assignmentUploads/${publishId}`, assignmentPath: `${scopeRoot(u.schoolId)}/assignments/${assignmentId}`,
      uploadsCollection: `${scopeRoot(u.schoolId)}/assignmentUploads`, publishId, assignmentId, teacherId: u.uid, dueAtMs: now() + STALE_PENDING_MS
    });
    const uploads = [];
    for (const [id, m] of Object.entries(manifest)) {
      const signed = await storage.presignPut({ key: m.key, contentType: m.contentType, size: m.size, ttl: LIMITS.ttl });
      uploads.push({ id, url: signed.url, method: 'PUT', headers: signed.headers });
    }
    res.json({ publishId, expiresIn: LIMITS.ttl, uploads });
  }));

  // ── 2. confirm every uploaded object is present, the right size and the right bytes ──
  app.post('/homework/uploads/verify', requireUser, H.dlimit('uploadVerify', 60), H.gate('uploadVerify', { max: 8, queue: 120 }), wrap(async (req, res) => {
    const u = req.user; requirePublisher(u);
    const { assignmentId, publishId } = req.body || {};
    ids(assignmentId, publishId);
    const ref = uploadDoc(u.schoolId, publishId);
    const snap = await ref.get();
    if (!snap.exists || snap.data().assignmentId !== assignmentId) throw new HttpError(404, 'not_found', 'No such upload.');
    const rec = snap.data();
    if (rec.teacherId !== u.uid) throw new HttpError(403, 'forbidden', 'This upload belongs to another teacher.');
    if (rec.status === 'discarded') throw new HttpError(409, 'conflict', 'This upload was discarded.');
    if (rec.status === 'verified') return res.json({ verified: Object.keys(rec.resources) }); // a retry never re-hashes every file
    const failures = [];
    for (const [id, m] of Object.entries(rec.resources)) {
      const head = await storage.head(m.key);
      if (!head) { failures.push({ id, reason: 'missing' }); continue; }
      if (head.size !== m.size) { failures.push({ id, reason: 'size' }); continue; }
      if (head.contentType && head.contentType !== m.contentType) { failures.push({ id, reason: 'type' }); continue; }
      if ((await storage.sha256(m.key)) !== m.sha256) { failures.push({ id, reason: 'checksum' }); continue; }
      if (typeof storage.prefix !== 'function' || !fileSignatureMatches(m.contentType, await storage.prefix(m.key, 1024))) failures.push({ id, reason: 'signature' });
    }
    if (failures.length) {
      await storage.remove(failures.map((f) => rec.resources[f.id].key)); // never leave a bad object behind
      throw new HttpError(422, failures.some((f) => f.reason === 'missing') ? 'missing' : 'corrupt', 'Some files did not upload correctly. Please try again.', failures);
    }
    await ref.update({ status: 'verified', verifiedAtMs: now() });
    res.json({ verified: Object.keys(rec.resources) });
  }));

  // ── 3. a publish that failed before commit: remove its files ───────────────
  app.post('/homework/uploads/discard', requireUser, wrap(async (req, res) => {
    const u = req.user; requirePublisher(u);
    const { assignmentId, publishId } = req.body || {};
    ids(assignmentId, publishId);
    const snap = await uploadDoc(u.schoolId, publishId).get();
    if (!snap.exists || snap.data().assignmentId !== assignmentId) throw new HttpError(404, 'not_found', 'No such upload.');
    if (snap.data().teacherId !== u.uid) throw new HttpError(403, 'forbidden', 'This upload belongs to another teacher.');
    const live = await assignmentDoc(u.schoolId, assignmentId).get();
    if (live.exists && live.data().publishId === publishId) throw new HttpError(409, 'conflict', 'This version is already published.');
    await dropUpload({ ref: snap.ref, ...snap.data() });
    res.json({ discarded: true });
  }));

  // ── 4. after a successful commit: remove older versions' files ─────────────
  app.post('/homework/uploads/release', requireUser, wrap(async (req, res) => {
    const u = req.user; requirePublisher(u);
    const { assignmentId, keepPublishId } = req.body || {};
    ids(assignmentId, keepPublishId);
    const live = await assignmentDoc(u.schoolId, assignmentId).get();
    if (!live.exists || live.data().teacherId !== u.uid || live.data().publishId !== keepPublishId) throw new HttpError(409, 'conflict', 'That version is not the published one.');
    const keep = await uploadDoc(u.schoolId, keepPublishId).get();
    if (!keep.exists || keep.data().status !== 'verified') throw new HttpError(409, 'conflict', 'The published version is not verified.');
    const old = (await uploadsFor(u.schoolId, assignmentId)).filter((r) => r.id !== keepPublishId && r.teacherId === u.uid);
    for (const r of old) await dropUpload(r);
    await db().doc('uploadSweep/' + sweepId(u.schoolId, keepPublishId)).delete().catch(() => {});
    res.json({ released: old.length });
  }));

  // ── 5. after an assignment was deleted: remove all its files ───────────────
  app.post('/homework/uploads/purge', requireUser, wrap(async (req, res) => {
    const u = req.user;
    if (!isTeacher(u) && !isLeader(u)) throw new HttpError(403, 'forbidden', 'Not allowed.');
    const { assignmentId } = req.body || {};
    ids(assignmentId);
    if ((await assignmentDoc(u.schoolId, assignmentId).get()).exists) throw new HttpError(409, 'conflict', 'The assignment still exists.');
    const mine = (await uploadsFor(u.schoolId, assignmentId)).filter((r) => r.teacherId === u.uid || isLeader(u));
    for (const r of mine) await dropUpload(r);
    res.json({ purged: mine.length });
  }));

  // ── 6. issue download URLs for files of a published assignment ─────────────
  app.post('/homework/resources/sign', requireUser, wrap(async (req, res) => {
    const u = req.user;
    if (isStudent(u)) await verifyStudentRecord(u);
    const { assignmentId, resourceIds } = req.body || {};
    ids(assignmentId);
    if (!Array.isArray(resourceIds) || !resourceIds.length || resourceIds.length > LIMITS.signDownloads) throw bad('Ask for between 1 and ' + LIMITS.signDownloads + ' files.');
    resourceIds.forEach((r) => ids(r));
    const snap = await assignmentDoc(u.schoolId, assignmentId).get();
    if (!snap.exists) throw new HttpError(404, 'not_found', 'That assignment could not be found.');
    const a = snap.data();
    if (!canReadAssignment(u, a)) throw new HttpError(403, 'forbidden', 'You cannot open this assignment.');
    const rec = await uploadDoc(a.schoolId, a.publishId).get();
    if (!rec.exists || rec.data().status !== 'verified' || rec.data().assignmentId !== assignmentId) throw new HttpError(409, 'conflict', 'This assignment\'s files are not ready.');
    const urls = {};
    for (const rid of resourceIds) {
      const m = rec.data().resources[rid];
      if (!m || !a.resources || !a.resources[rid]) throw new HttpError(404, 'not_found', 'That file is not part of this assignment.');
      urls[rid] = { url: await storage.presignGet({ key: m.key, contentType: m.contentType, ttl: LIMITS.ttl }), expiresIn: LIMITS.ttl };
    }
    res.json({ urls });
  }));

  // ── handwritten answers: private photos ─────────────────────────────────────
  const photoManifestRef = (schoolId, studentId, assignmentId) => db().doc(`${scopeRoot(schoolId)}/students/${studentId}/homeworkPhotos/${assignmentId}`);
  const photoKeyFor = (schoolId, assignmentId, studentId, id) => `${scopeRoot(schoolId)}/answer-photos/${assignmentId}/${studentId}/${id}`;
  const photoList = (value, max) => {
    if (!Array.isArray(value) || !value.length || value.length > max || value.some((x) => typeof x !== 'string' || !PHOTO_ID.test(x))) throw bad('Between 1 and ' + max + ' valid photo ids are expected.');
    return Array.from(new Set(value));
  };

  // One line per photo request: enough to see which stage failed. Never tokens, image bytes or passwords.
  const photoLog = (op) => (req, res, next) => {
    const started = Date.now();
    const trace = req.photoTrace = { requestId: crypto.randomBytes(6).toString('hex'), op, stage: 'authentication' };
    res.set('X-Request-Id', trace.requestId);
    res.on('finish', () => {
      const body = req.body && !Buffer.isBuffer(req.body) ? req.body : {};
      console.log('[photo]', JSON.stringify(Object.assign(trace, {
        uid: req.user && req.user.uid, schoolId: req.user && req.user.schoolId,
        assignmentId: String(body.assignmentId || req.query.assignmentId || '').slice(0, 100),
        photoId: String(body.photoId || req.query.photoId || (Array.isArray(body.photoIds) ? body.photoIds.join(',') : Array.isArray(body.photos) ? body.photos.map((p) => p && p.id).join(',') : '')).slice(0, 300),
        size: Number(req.headers['content-length']) || 0, contentType: String(req.headers['content-type'] || '').slice(0, 60),
        status: res.statusCode, ms: Date.now() - started
      })));
    });
    next();
  };
  const stage = (req, name) => { if (req.photoTrace) req.photoTrace.stage = name; };
  // R2 failures are reported as storage failures, not as a vague server error.
  const r2 = async (req, work) => {
    try { return await work(); }
    catch (e) {
      console.error('[photo] R2 error', req.photoTrace && req.photoTrace.requestId, e && e.name, e && e.message);
      throw new HttpError(502, 'storage', 'The photo store could not be reached. Your photo is safe on your device; try again.');
    }
  };

  // every photo referenced by an answer must belong to this student and this assignment
  async function assertOwnPhotos(u, assignmentId, photoIds, mustBeVerified) {
    if (!photoIds.length) return;
    const snap = await photoManifestRef(u.schoolId, u.studentId, assignmentId).get();
    const known = snap.exists ? (snap.data().photos || {}) : {};
    for (const id of photoIds) {
      const rec = known[id];
      if (!rec) throw bad('A photo in your answer was not uploaded to this homework.');
      if (mustBeVerified && rec.status !== 'verified') throw new HttpError(409, 'photos_pending', 'A photo is still uploading. Wait for it to finish, then hand in.');
    }
  }

  app.post('/homework/answer-photos/sign', photoLog('register'), requireUser, rateLimit('photoSign', 40), wrap(async (req, res) => {
    stage(req, 'student');
    const u = req.user; await verifyStudentRecord(u);
    if (await H.dhit('photoDay', u.uid, 400, 86400000)) throw new HttpError(429, 'quota', 'You have added a lot of photos today. Try again tomorrow.');
    const { assignmentId, photos } = req.body || {};
    ids(assignmentId);
    if (!Array.isArray(photos) || !photos.length || photos.length > PHOTO.perQuestion) throw bad('Send between 1 and ' + PHOTO.perQuestion + ' photos.');
    const seen = new Set();
    for (const p of photos) {
      if (!p || typeof p.id !== 'string' || !PHOTO_ID.test(p.id) || seen.has(p.id)) throw bad('A photo id is missing or repeated.'); seen.add(p.id);
      if (typeof p.contentType !== 'string' || !PHOTO.types.test(p.contentType)) throw bad('Photos must be JPEG, PNG or WebP images.');
      if (!Number.isInteger(p.size) || p.size < 1 || p.size > PHOTO.maxBytes) throw bad('A photo is empty or larger than ' + Math.round(PHOTO.maxBytes / 1048576) + ' MB.');
      if (typeof p.sha256 !== 'string' || !SHA.test(p.sha256)) throw bad('A photo checksum is missing.');
    }
    stage(req, 'assignment');
    const aSnap = await assignmentDoc(u.schoolId, assignmentId).get();
    if (!aSnap.exists || !canReadAssignment(u, aSnap.data())) throw new HttpError(404, 'not_found', 'That homework could not be found.');
    const a = aSnap.data();
    if (a.status !== 'published') throw new HttpError(409, 'closed', 'This homework is no longer accepting work.');
    const due = Date.parse(a.dueAt || '');
    if (Number.isFinite(due) && now() > due && !a.allowLate) throw new HttpError(409, 'expired', 'The deadline has passed and late work is not allowed.');
    if ((await db().doc(studentSubcollection(u, 'homeworkSubmissions') + '/' + assignmentId).get()).exists) throw new HttpError(409, 'closed', 'This homework has already been handed in.');
    stage(req, 'registration');
    const mRef = photoManifestRef(u.schoolId, u.studentId, assignmentId);
    const manifest = {};
    await db().runTransaction(async (tx) => {
      const snap = await tx.get(mRef);
      const known = snap.exists ? (snap.data().photos || {}) : {};
      const additional = photos.filter((p) => !known[p.id]).length;
      if (Object.keys(known).length + additional > PHOTO.perAssignment) throw new HttpError(409, 'limit', 'You can attach up to ' + PHOTO.perAssignment + ' photos to one homework.');
      for (const p of photos) {
        if (known[p.id]) {
          const existing = known[p.id];
          if (existing.contentType !== p.contentType || existing.size !== p.size || existing.sha256 !== p.sha256) {
            throw new HttpError(409, 'conflict', 'That photo id is already registered with different image data.');
          }
          manifest[p.id] = existing;
          continue;
        }
        known[p.id] = { key: photoKeyFor(u.schoolId, assignmentId, u.studentId, p.id), contentType: p.contentType, size: p.size, sha256: p.sha256, status: 'pending', createdAtMs: now() };
        manifest[p.id] = known[p.id];
      }
      tx.set(mRef, { assignmentId, studentId: u.studentId, uid: u.uid, photos: known, updatedAtMs: now() });
    });
    // Listed for the scheduled sweep: if this homework is never handed in, its photos are removed after two weeks.
    await db().doc('photoSweep/' + H.sha(mRef.path).slice(0, 40)).set({
      manifestPath: mRef.path, submissionPath: studentSubcollection(u, 'homeworkSubmissions') + '/' + assignmentId, dueAtMs: now() + MAINT_PHOTO_STALE_MS
    });
    // Image bytes are sent to this authenticated backend, never directly from the browser to R2.
    res.json({ registered: Object.keys(manifest) });
  }));

  app.post('/homework/answer-photos/upload', photoLog('upload'), requireUser, rateLimit('photoUpload', 40),
    H.gate('photoUpload', { max: 20, queue: 250, waitMs: 20000 }),   // at most 20 photo bodies in memory at once (about 60 MB); the rest wait their turn
    (req, res, next) => { stage(req, 'receive'); next(); },
    express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: PHOTO.maxBytes }),
    wrap(async (req, res) => {
      const u = req.user;
      stage(req, 'student');
      await verifyStudentRecord(u);
      const assignmentId = String(req.query.assignmentId || '');
      const photoId = String(req.query.photoId || '');
      const suppliedHash = String(req.query.sha256 || '').toLowerCase();
      ids(assignmentId);
      if (!PHOTO_ID.test(photoId) || !SHA.test(suppliedHash)) throw bad('The photo upload reference is invalid.');
      const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      stage(req, 'image');
      if (!PHOTO.types.test(contentType)) throw bad('Photos must be JPEG, PNG or WebP images.');
      if (!Buffer.isBuffer(req.body) || !req.body.length || req.body.length > PHOTO.maxBytes) throw bad('The photo is empty or larger than 3 MB.');
      if ( !fileSignatureMatches(contentType, req.body.subarray(0, 1024))) {
        throw bad('The file is not a valid JPEG, PNG or WebP image.');
      }
      stage(req, 'checksum');
      const digest = crypto.createHash('sha256').update(req.body).digest('hex');
      if (digest !== suppliedHash) throw new HttpError(400, 'checksum', 'The photo arrived damaged (checksum mismatch). Try again.');
      stage(req, 'assignment');
      const aSnap = await assignmentDoc(u.schoolId, assignmentId).get();
      if (!aSnap.exists || !canReadAssignment(u, aSnap.data())) throw new HttpError(404, 'not_found', 'That homework could not be found.');
      const a = aSnap.data();
      if (a.status !== 'published') throw new HttpError(409, 'closed', 'This homework is no longer accepting work.');
      const due = Date.parse(a.dueAt || '');
      if (Number.isFinite(due) && now() > due && !a.allowLate) throw new HttpError(409, 'expired', 'The deadline has passed and late work is not allowed.');
      if ((await db().doc(studentSubcollection(u, 'homeworkSubmissions') + '/' + assignmentId).get()).exists) {
        throw new HttpError(409, 'closed', 'This homework has already been handed in.');
      }
      stage(req, 'registration');
      const mRef = photoManifestRef(u.schoolId, u.studentId, assignmentId);
      const snap = await mRef.get();
      const manifestData = snap.exists ? snap.data() : null;
      if (!manifestData || manifestData.uid !== u.uid || manifestData.studentId !== u.studentId ||
          manifestData.assignmentId !== assignmentId) {
        throw new HttpError(404, 'not_found', 'This photo is not registered for your homework.');
      }
      const photo = (manifestData.photos || {})[photoId];
      if (!photo || photo.contentType !== contentType || photo.size !== req.body.length || photo.sha256 !== suppliedHash) {
        throw new HttpError(404, 'not_found', 'This photo is not registered for your homework.');
      }
      stage(req, 'r2-store');
      if (photo.status === 'verified') {
        const head = await r2(req, () => storage.head(photo.key));
        if (head && head.size === req.body.length && head.contentType === contentType &&
            await r2(req, () => storage.sha256(photo.key)) === suppliedHash) {
          return res.json({ uploaded: photoId, verified: true });
        }
      }
      await r2(req, () => storage.put({ key: photo.key, body: req.body, contentType, sha256: suppliedHash }));
      res.json({ uploaded: photoId });
    }));

app.post('/homework/answer-photos/verify', photoLog('verify'), requireUser, rateLimit('photoVerify', 60), H.gate('photoVerify', { max: 16, queue: 250 }), wrap(async (req, res) => {
    stage(req, 'student');
    const u = req.user; await verifyStudentRecord(u);
    const { assignmentId } = req.body || {};
    ids(assignmentId);
    const wanted = photoList((req.body || {}).photoIds, PHOTO.perQuestion);
    const mRef = photoManifestRef(u.schoolId, u.studentId, assignmentId);
    const snap = await mRef.get();
    const known = snap.exists ? (snap.data().photos || {}) : {};
    const failures = [];
    stage(req, 'r2-verify');
    for (const id of wanted) {
      const m = known[id];
      if (!m) throw new HttpError(404, 'not_found', 'No such photo.');
      if (m.status === 'verified') continue;
      const head = await r2(req, () => storage.head(m.key));
      if (!head) { failures.push({ id, reason: 'missing' }); continue; }
      if (head.size !== m.size) { failures.push({ id, reason: 'size' }); continue; }
      if (head.contentType && head.contentType !== m.contentType) { failures.push({ id, reason: 'type' }); continue; }
      if ((await r2(req, () => storage.sha256(m.key))) !== m.sha256) failures.push({ id, reason: 'checksum' });
    }

      if (failures.length) {
      await r2(req, () => storage.remove(failures.map((f) => known[f.id].key)));
      await db().runTransaction(async (tx) => {
        const cur = await tx.get(mRef); const photos = cur.exists ? { ...(cur.data().photos || {}) } : {};
        failures.forEach((f) => { delete photos[f.id]; });
        tx.set(mRef, { ...cur.data(), photos, updatedAtMs: now() });
      });
      throw new HttpError(422, failures.some((f) => f.reason === 'missing') ? 'missing' : 'corrupt', 'A photo did not upload correctly. Please add it again.', failures);
    }
    await db().runTransaction(async (tx) => {
      const cur = await tx.get(mRef); const photos = { ...(cur.data().photos || {}) };
      wanted.forEach((id) => { if (photos[id]) photos[id] = { ...photos[id], status: 'verified' }; });
      tx.set(mRef, { ...cur.data(), photos, updatedAtMs: now() });
    });
    res.json({ verified: wanted });
  }));

  // a student may take back a photo they added, as long as the homework has not been handed in (frees their quota)
  app.post('/homework/answer-photos/remove', photoLog('remove'), requireUser, rateLimit('photoRemove', 60), wrap(async (req, res) => {
    stage(req, 'remove');
    const u = req.user; await verifyStudentRecord(u);
    const { assignmentId, photoId } = req.body || {};
    ids(assignmentId);
    if (typeof photoId !== 'string' || !PHOTO_ID.test(photoId)) throw bad('The photo id is invalid.');
    if ((await db().doc(studentSubcollection(u, 'homeworkSubmissions') + '/' + assignmentId).get()).exists) throw new HttpError(409, 'closed', 'This homework has already been handed in.');
    const mRef = photoManifestRef(u.schoolId, u.studentId, assignmentId);
    let key = null;
    await db().runTransaction(async (tx) => {
      const snap = await tx.get(mRef);
      if (!snap.exists) return;
      const photos = { ...(snap.data().photos || {}) };
      if (!photos[photoId]) return;
      key = photos[photoId].key; delete photos[photoId];
      tx.set(mRef, { ...snap.data(), photos, updatedAtMs: now() });
    });
    if (key) await r2(req, () => storage.remove([key]));
    res.json({ removed: !!key });
  }));

  // a student may look at their own photos
  app.post('/homework/answer-photos/urls', requireUser, rateLimit('photoView', 60), wrap(async (req, res) => {
    const u = req.user; await verifyStudentRecord(u);
    const { assignmentId } = req.body || {};
    ids(assignmentId);
    const wanted = photoList((req.body || {}).photoIds, PHOTO.perAssignment);
    const snap = await photoManifestRef(u.schoolId, u.studentId, assignmentId).get();
    const known = snap.exists ? (snap.data().photos || {}) : {};
    const urls = {};
    for (const id of wanted) {
      const m = known[id];
      if (!m || m.status !== 'verified') throw new HttpError(404, 'not_found', 'That photo could not be found.');
      urls[id] = { url: await storage.presignGet({ key: m.key, contentType: m.contentType, ttl: PHOTO.ttl }), expiresIn: PHOTO.ttl };
    }
    res.json({ urls });
  }));

  // the teacher of the assignment (or a school leader) may open the photos a student handed in, and only those
  app.post('/homework/teacher/assignments/:assignmentId/submissions/:studentId/photos', requireUser, rateLimit('photoViewTeacher', 120), wrap(async (req, res) => {
    const u = req.user;
    ids(req.params.assignmentId, req.params.studentId);
    await teacherAssignmentFor(u, req.params.assignmentId, 'student_photos');
    const wanted = photoList((req.body || {}).photoIds, PHOTO.perAssignment);
    const sub = await db().doc(`${scopeRoot(u.schoolId)}/students/${req.params.studentId}/homeworkSubmissions/${req.params.assignmentId}`).get();
    if (!sub.exists) throw new HttpError(404, 'not_found', 'That submission could not be found.');
    const handedIn = new Set(photoIdsIn(sub.data().answers || {}));
    const snap = await photoManifestRef(u.schoolId, req.params.studentId, req.params.assignmentId).get();
    const known = snap.exists ? (snap.data().photos || {}) : {};
    const urls = {};
    for (const id of wanted) {
      const m = known[id];
      if (!handedIn.has(id) || !m || m.status !== 'verified') throw new HttpError(404, 'not_found', 'That photo is not part of this submission.');
      urls[id] = { url: await storage.presignGet({ key: m.key, contentType: m.contentType, ttl: PHOTO.ttl }), expiresIn: PHOTO.ttl };
    }
    res.json({ urls });
  }));

  // ── operations: readiness, metrics, scheduled clean-up ─────────────────────
  const maintenance = createMaintenance({
    admin, db, storage, now, crypto, stats: H.stats,
    dropUploadByRecord: (rec) => dropUpload(rec)
  });
  const internalOnly = (req, res, next) => {
    const token = process.env.INTERNAL_TOKEN;
    const given = String(req.headers['x-internal-token'] || '');
    if (!token || token.length < 16 || given.length !== token.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token))) return res.status(404).json({ error: 'Not found', code: 'not_found' });
    next();
  };
  // ── academic year transition and grade promotion (see academic.js) ─────────
  mountAcademic(app, {
    db, admin, HttpError, requireAccount, rateLimit, wrap, now,
    invalidateIdentity: (uid) => identityCache.deleteWhere((k) => k === 'p:' + uid)
  });

  app.get('/ready', (req, res) => res.status(draining ? 503 : 200).json({ status: draining ? 'draining' : 'ready' }));
  app.get('/internal/metrics', internalOnly, (req, res) => { res.set('Cache-Control', 'no-store'); res.json(H.snapshot({ identityCacheSize: identityCache.size })); });
  app.post('/internal/sweep', internalOnly, wrap(async (req, res) => { res.json(await maintenance.run()); }));
  app.locals.sweep = maintenance.run;
  app.locals.metrics = H.snapshot;
  app.locals.drain = () => { draining = true; maintenance.stop(); };
  if (background) maintenance.start();

  // ── errors ─────────────────────────────────────────────────────────────────
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err instanceof HttpError) { if (err.retryAfter) res.set('Retry-After', String(err.retryAfter)); return res.status(err.status).json({ error: err.message, code: err.code, failures: err.failures }); }
    // Firestore asked us to slow down or was briefly unavailable: tell the app to retry, not that the server is broken.
    if (err && [4, 8, 10, 14].includes(err.code)) { res.set('Retry-After', '5'); return res.status(503).json({ error: 'The service is busy for a moment. Please try again.', code: 'server' }); }
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large.', code: 'invalid' });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON.', code: 'invalid' });
    console.error('[Homework Backend]', err);
    res.status(500).json({ error: 'Something went wrong on the server.', code: 'server' });
  });
  return app;
}

// ── real Cloudflare R2 storage (S3-compatible) ─────────────────────────────
function createR2Storage(env) {
  const { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectsCommand } = require('@aws-sdk/client-s3');
  const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
  const Bucket = env.R2_BUCKET;
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
    requestChecksumCalculation: 'WHEN_REQUIRED', // R2 does not accept the SDK's newer default checksums
    responseChecksumValidation: 'WHEN_REQUIRED'
  });
  return {
    async presignPut({ key, contentType, ttl }) {
      const url = await getSignedUrl(client, new PutObjectCommand({ Bucket, Key: key, ContentType: contentType }), { expiresIn: ttl });
      return { url, headers: { 'Content-Type': contentType } };
    },
    async put({ key, body, contentType, sha256 }) {
      await client.send(new PutObjectCommand({
        Bucket, Key: key, Body: body, ContentType: contentType,
        ContentLength: body.length, CacheControl: 'private, no-store',
        Metadata: { sha256 }
      }));
    },
    presignGet({ key, contentType, ttl }) {
      return getSignedUrl(client, new GetObjectCommand({ Bucket, Key: key, ResponseContentType: contentType }), { expiresIn: ttl });
    },
    async head(key) {
      try { const r = await client.send(new HeadObjectCommand({ Bucket, Key: key })); return { size: r.ContentLength, contentType: r.ContentType }; }
      catch (e) { if (e.name === 'NotFound' || (e.$metadata && e.$metadata.httpStatusCode === 404)) return null; throw e; }
    },
    async prefix(key, length = 1024) {
      const r = await client.send(new GetObjectCommand({ Bucket, Key: key, Range: 'bytes=0-' + (Math.max(1, Math.min(1024, length)) - 1) }));
      const chunks = [];
      for await (const chunk of r.Body) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).subarray(0, 1024);
    },
    async sha256(key) {
      const crypto = require('crypto');
      const r = await client.send(new GetObjectCommand({ Bucket, Key: key }));
      const hash = crypto.createHash('sha256');
      for await (const chunk of r.Body) hash.update(chunk);
      return hash.digest('hex');
    },
    async remove(keys) {
      for (let i = 0; i < keys.length; i += 1000) {
        await client.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true } }));
      }
    }
  };
}

module.exports = { createApp, createR2Storage, LIMITS };

if (require.main === module) {
  const admin = require('firebase-admin');
  try {
    admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  } catch (err) {
    console.error('[Homework Backend] FIREBASE_SERVICE_ACCOUNT missing or invalid JSON:', err.message);
    process.exit(1);
  }
  for (const name of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET']) {
    if (!process.env[name]) { console.error(`[Homework Backend] Missing ${name}.`); process.exit(1); }
  }
  const app = createApp({ admin, storage: createR2Storage(process.env), allowedOrigin: process.env.ALLOWED_ORIGIN || '*', background: true });
  if (!process.env.INTERNAL_TOKEN) console.warn('[Homework Backend] INTERNAL_TOKEN is not set: /internal/metrics and /internal/sweep are switched off.');
  const server = app.listen(process.env.PORT || 3000, () => console.log('[Homework Backend] listening'));
  // A slow or stalled client cannot hold a connection (and its memory) forever.
  server.requestTimeout = 120 * 1000;
  server.headersTimeout = 30 * 1000;
  server.keepAliveTimeout = 65 * 1000; // longer than Render's proxy, so it never reuses a connection we closed
  // A deploy sends SIGTERM: stop taking new work, let running requests finish, then exit.
  let closing = false;
  const shutdown = () => {
    if (closing) return; closing = true;
    console.log('[Homework Backend] shutting down');
    app.locals.drain();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 25 * 1000).unref();
  };
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
  process.on('unhandledRejection', (e) => console.error('[Homework Backend] unhandled rejection', e));
}                                                                                                           
 
