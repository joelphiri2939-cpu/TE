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

const LIMITS = { file: 15 * 1024 * 1024, total: 30 * 1024 * 1024, packageJson: 512 * 1024, count: 80, ttl: 300, signDownloads: 20 };
const TYPES = {
  'diagram-image': /^image\/(png|jpeg|webp)$/,
  'question-media': /^image\/(png|jpeg|webp)$/,
  'diagram-package': /^application\/json$/,
  attachment: /^(image\/(png|jpeg|webp|gif)|application\/pdf|application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document|application\/msword)$/
};
const ID = /^[A-Za-z0-9_-]{6,100}$/;
const SHA = /^[a-f0-9]{64}$/;
const LIVE = ['published', 'closed', 'archived'];
const STALE_PENDING_MS = 24 * 60 * 60 * 1000;

class HttpError extends Error {
  constructor(status, code, message, failures) { super(message); this.status = status; this.code = code; this.failures = failures; }
}
const bad = (message) => new HttpError(400, 'invalid', message);

function createApp({ admin, storage, allowedOrigin = '*', now = () => Date.now() }) {
  const app = express();
  app.use(express.json({ limit: '200kb' }));
  app.use(cors({ origin: allowedOrigin === '*' ? '*' : allowedOrigin.split(',').map((o) => o.trim()) }));
  const db = () => admin.firestore();

  // ── per-user rate limit (resets on redeploy; a safety net, not metering) ──
  const log = new Map();
  const limited = (uid) => {
    const t = now();
    const recent = (log.get(uid) || []).filter((x) => t - x < 60000);
    recent.push(t); log.set(uid, recent);
    return recent.length > 60;
  };

  // ── who is calling ────────────────────────────────────────────────────────
  async function requireUser(req, res, next) {
    try {
      const header = req.headers.authorization || '';
      if (!header.startsWith('Bearer ')) throw new HttpError(401, 'auth', 'Missing Authorization: Bearer <idToken> header.');
      let decoded;
      try { decoded = await admin.auth().verifyIdToken(header.slice(7)); }
      catch (e) { throw new HttpError(401, 'auth', 'Invalid or expired sign-in. Please sign in again.'); }
      if (decoded.firebase && decoded.firebase.sign_in_provider === 'anonymous') throw new HttpError(403, 'forbidden', 'Sign in with a school account.');
      if (limited(decoded.uid)) throw new HttpError(429, 'rate_limited', 'Too many requests. Wait a minute and try again.');
      const profileSnap = await db().doc(`users/${decoded.uid}`).get();
      if (!profileSnap.exists) throw new HttpError(403, 'forbidden', 'No school profile for this account.');
      const p = profileSnap.data();
      req.user = { uid: decoded.uid, role: String(p.role || ''), schoolId: String(p.schoolId || ''), accountStatus: String(p.accountStatus || '') };
      if (!req.user.schoolId) throw new HttpError(403, 'forbidden', 'This account is not linked to a school.');
      next();
    } catch (e) { next(e); }
  }

  // Same meaning as the Firestore rules: Teacher (active), headteacher, admin (active).
  const isTeacher = (u) => u.role.toLowerCase() === 'teacher' && u.accountStatus === 'active';
  const isLeader = (u) => u.role.toLowerCase() === 'headteacher' || (u.role.toLowerCase() === 'admin' && u.accountStatus === 'active');
  const requirePublisher = (u) => { if (!isTeacher(u)) throw new HttpError(403, 'forbidden', 'Only active teachers can publish assignments.'); };

  // The single place that decides who may download an assignment's files.
  // Today: members of the same school. When learner accounts exist, add their check HERE.
  function canReadAssignment(u, a) {
    if (u.schoolId !== a.schoolId) return false;
    if (a.teacherId === u.uid && isTeacher(u)) return true;
    if (isLeader(u)) return true;
    return (isTeacher(u)) && LIVE.includes(a.status);
  }

  const assignmentDoc = (schoolId, id) => db().doc(`schools/${schoolId}/assignments/${id}`);
  const uploadDoc = (schoolId, publishId) => db().doc(`schools/${schoolId}/assignmentUploads/${publishId}`);
  const keyFor = (schoolId, aid, publishId, rid) => `schools/${schoolId}/assignments/${aid}/${publishId}/${rid}`;
  const ids = (...values) => values.forEach((v) => { if (typeof v !== 'string' || !ID.test(v)) throw bad('A request id is missing or malformed.'); });

  async function uploadsFor(schoolId, assignmentId) {
    const snap = await db().collection(`schools/${schoolId}/assignmentUploads`).where('assignmentId', '==', assignmentId).get();
    return snap.docs.map((d) => ({ ref: d.ref, id: d.id, ...d.data() }));
  }
  async function dropUpload(rec) {
    await storage.remove(Object.values(rec.resources || {}).map((r) => r.key));
    await rec.ref.delete();
  }

  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

  app.get('/', (req, res) => res.json({ status: 'ok', service: 'teachmate-homework-backend' }));
  app.get('/health', (req, res) => res.json({ status: 'ok' }));

  // ── 1. issue upload URLs ───────────────────────────────────────────────────
  app.post('/homework/uploads/sign', requireUser, wrap(async (req, res) => {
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
      manifest[r.id] = { kind: r.kind, name: String(r.name || '').slice(0, 180), contentType: r.contentType, size: r.size, sha256: r.sha256, key: keyFor(u.schoolId, assignmentId, publishId, r.id) };
    }
    if (total > LIMITS.total + LIMITS.count * LIMITS.packageJson) throw bad('The files are too large in total.');

    // The assignment id must not belong to anyone else.
    const existing = await assignmentDoc(u.schoolId, assignmentId).get();
    if (existing.exists && existing.data().teacherId !== u.uid) throw new HttpError(403, 'forbidden', 'This assignment belongs to another teacher.');
    const history = await uploadsFor(u.schoolId, assignmentId);
    if (history.some((h) => h.teacherId !== u.uid)) throw new HttpError(403, 'forbidden', 'This assignment belongs to another teacher.');
    if ((await uploadDoc(u.schoolId, publishId).get()).exists) throw new HttpError(409, 'conflict', 'This publication was already started.');

    // tidy this teacher's abandoned, never-committed uploads
    const liveId = existing.exists ? existing.data().publishId : null;
    for (const h of history) if (h.status === 'pending' && h.id !== liveId && now() - h.createdAtMs > STALE_PENDING_MS) await dropUpload(h);

    await uploadDoc(u.schoolId, publishId).set({ publishId, assignmentId, schoolId: u.schoolId, teacherId: u.uid, status: 'pending', createdAtMs: now(), resources: manifest });
    const uploads = [];
    for (const [id, m] of Object.entries(manifest)) {
      const signed = await storage.presignPut({ key: m.key, contentType: m.contentType, size: m.size, ttl: LIMITS.ttl });
      uploads.push({ id, url: signed.url, method: 'PUT', headers: signed.headers });
    }
    res.json({ publishId, expiresIn: LIMITS.ttl, uploads });
  }));

  // ── 2. confirm every uploaded object is present, the right size and the right bytes ──
  app.post('/homework/uploads/verify', requireUser, wrap(async (req, res) => {
    const u = req.user; requirePublisher(u);
    const { assignmentId, publishId } = req.body || {};
    ids(assignmentId, publishId);
    const ref = uploadDoc(u.schoolId, publishId);
    const snap = await ref.get();
    if (!snap.exists || snap.data().assignmentId !== assignmentId) throw new HttpError(404, 'not_found', 'No such upload.');
    const rec = snap.data();
    if (rec.teacherId !== u.uid) throw new HttpError(403, 'forbidden', 'This upload belongs to another teacher.');
    if (rec.status === 'discarded') throw new HttpError(409, 'conflict', 'This upload was discarded.');
    const failures = [];
    for (const [id, m] of Object.entries(rec.resources)) {
      const head = await storage.head(m.key);
      if (!head) { failures.push({ id, reason: 'missing' }); continue; }
      if (head.size !== m.size) { failures.push({ id, reason: 'size' }); continue; }
      if (head.contentType && head.contentType !== m.contentType) { failures.push({ id, reason: 'type' }); continue; }
      if ((await storage.sha256(m.key)) !== m.sha256) failures.push({ id, reason: 'checksum' });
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

  // ── errors ─────────────────────────────────────────────────────────────────
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, code: err.code, failures: err.failures });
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
    presignGet({ key, contentType, ttl }) {
      return getSignedUrl(client, new GetObjectCommand({ Bucket, Key: key, ResponseContentType: contentType }), { expiresIn: ttl });
    },
    async head(key) {
      try { const r = await client.send(new HeadObjectCommand({ Bucket, Key: key })); return { size: r.ContentLength, contentType: r.ContentType }; }
      catch (e) { if (e.name === 'NotFound' || (e.$metadata && e.$metadata.httpStatusCode === 404)) return null; throw e; }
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
  const app = createApp({ admin, storage: createR2Storage(process.env), allowedOrigin: process.env.ALLOWED_ORIGIN || '*' });
  app.listen(process.env.PORT || 3000, () => console.log('[Homework Backend] listening'));
}
