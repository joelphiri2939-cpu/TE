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
  app.use(express.json({ limit: '1mb' }));
  app.use(cors({ origin: allowedOrigin === '*' ? '*' : allowedOrigin.split(',').map((o) => o.trim()) }));
  const db = () => admin.firestore();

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
      req.user = { uid: decoded.uid, role: String(p.role || ''), schoolId: String(p.schoolId || ''), accountStatus: String(p.accountStatus || ''), studentId: String(p.studentId || ''), officialStudentId: String(p.officialStudentId || ''), classId: String(p.classId || '') };
      if (!req.user.schoolId) throw new HttpError(403, 'forbidden', 'This account is not linked to a school.');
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
  const studentRef = (schoolId, studentId) => db().doc(`schools/${schoolId}/students/${studentId}`);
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
    const matches = await db().collection(`schools/${schoolId}/students`).where('studentId', '==', id).limit(2).get();
    if (matches.size !== 1) return null;
    const doc = matches.docs[0];
    return { ref: doc.ref, docId: doc.id, data: doc.data(), officialId: String(doc.data().studentId || doc.id).trim() };
  }
  const studentIsActive = (student) => !['inactive', 'withdrawn', 'archived', 'suspended'].includes(String(student.status || '').trim().toLowerCase());

  const studentSubcollection = (u, name) => `schools/${u.schoolId}/students/${u.studentId}/${name}`;

  async function verifyStudentRecord(u) {
    if (!isStudent(u)) throw new HttpError(403, 'forbidden', 'This operation is only available to an active student account.');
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



  // ── Public school and canonical Student ID verification ──────────────────
  app.post('/homework/schools/verify', wrap(async (req, res) => {
    const code = String((req.body || {}).schoolCode || '').trim().toUpperCase();
    const key = 'public-verify-ip:' + String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown');
    if (limitedLogin(key)) throw new HttpError(429, 'rate_limited', 'Too many verification attempts. Wait a minute and try again.');
    if (!/^[A-Z0-9-]{3,24}$/.test(code)) throw bad('Enter a valid school code.');
    const school = await schoolByCode(code);
    if (!school) throw new HttpError(404, 'not_found', 'We could not verify an active school with that code.');
    res.set('Cache-Control', 'no-store');
    res.json({ verified: true, school: { id: school.id, name: String(school.data().name || 'School').slice(0, 120) } });
  }));

  app.post('/homework/students/verify', wrap(async (req, res) => {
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
  app.post('/homework/student-auth/register', wrap(async (req, res) => {
    const { schoolCode, studentId: suppliedId, password } = req.body || {};
    const code = String(schoolCode || '').trim().toUpperCase();
    const loginId = String(suppliedId || '').trim();
    const clientIp = String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown');
    if (limitedLogin('register-ip:' + clientIp)) throw new HttpError(429, 'rate_limited', 'Too many account-creation attempts. Wait a minute and try again.');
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
      if (error.code === 'auth/uid-already-exists' || error.code === 'auth/email-already-exists') throw new HttpError(409, 'conflict', 'This student account already exists. Sign in instead.');
      throw error;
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
    const collectionRef = db().collection(`schools/${u.schoolId}/assignments`);
    let query = collectionRef.where('className', '==', String(student.classId || student.class || u.classId)).orderBy('dueAt', 'desc');
    if (req.query.cursor) {
      const cursorSnap = await collectionRef.doc(String(req.query.cursor)).get();
      if (cursorSnap.exists) query = query.startAfter(cursorSnap);
    }
    const snap = await query.limit(pageSize + 1).get();
    const docs = snap.docs.filter((d) => ['published', 'closed'].includes(String(d.data().status || '')));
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
    const { baseRevision, assignmentRevision, answers } = req.body || {};
    if (!answers || typeof answers !== 'object' || Array.isArray(answers) || JSON.stringify(answers).length > 900 * 1024) throw bad('The answer draft is invalid or too large.');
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
      return { assignmentId: x.assignmentId, submissionId: x.submissionId, status: x.status, receivedAt, late: !!x.late, feedbackReleased: !!x.feedbackReleased, score: x.feedbackReleased ? x.score : null, feedback: x.feedbackReleased ? x.feedback : null };
    }) });
  }));

  app.get('/homework/submissions/:assignmentId/:submissionId', requireUser, wrap(async (req, res) => {
    const u = req.user; await verifyStudentRecord(u); ids(req.params.assignmentId, req.params.submissionId);
    const snap = await db().doc(studentSubcollection(u, 'homeworkSubmissions') + '/' + req.params.assignmentId).get();
    if (!snap.exists || snap.data().assignmentId !== req.params.assignmentId || snap.data().submissionId !== req.params.submissionId) return res.json({ submission: null });
    const x = snap.data(); const receivedAt = x.receivedAt && x.receivedAt.toDate ? x.receivedAt.toDate().toISOString() : null;
    res.json({ submission: { assignmentId: x.assignmentId, submissionId: x.submissionId, status: x.status, receivedAt, late: !!x.late, feedbackReleased: !!x.feedbackReleased, score: x.feedbackReleased ? x.score : null, feedback: x.feedbackReleased ? x.feedback : null } });
  }));

  app.post('/homework/submissions', requireUser, wrap(async (req, res) => {
    const u = req.user; const student = await verifyStudentRecord(u);
    const { assignmentId, submissionId, assignmentRevision, answers } = req.body || {};
    ids(assignmentId, submissionId);
    if (!answers || typeof answers !== 'object' || Array.isArray(answers) || JSON.stringify(answers).length > 900 * 1024) throw bad('The answers are invalid or too large.');
    const aRef = assignmentDoc(u.schoolId, assignmentId);
    // One accepted submission per student per assignment. The assignment ID is
    // the document key; submissionId makes retries idempotent and prevents a
    // second client-generated ID from creating a second accepted attempt.
    const sRef = db().doc(studentSubcollection(u, 'homeworkSubmissions') + '/' + assignmentId);
    const draftRef = db().doc(studentSubcollection(u, 'homeworkDrafts') + '/' + assignmentId);
    const indexId = crypto.createHash('sha256').update(assignmentId + ':' + u.studentId).digest('hex');
    const indexRef = db().doc(`schools/${u.schoolId}/homeworkSubmissionIndex/${indexId}`);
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
      return { assignmentId, submissionId, status: 'submitted', receivedAt: new Date(now()).toISOString(), late };
    });
    res.status(201).json(receipt);
  }));

  // ── Teacher submission inbox and secure answer retrieval ───────────────────
  // Submission answers remain in each student's private record. This school-level
  // index contains only listing metadata so teachers can page through a large class
  // without scanning every student document or downloading every answer.
  async function teacherAssignmentFor(u, assignmentId) {
    const snap = await assignmentDoc(u.schoolId, assignmentId).get();
    if (!snap.exists) throw new HttpError(404, 'not_found', 'That assignment could not be found.');
    const assignment = { ...snap.data(), id: snap.id };
    const owns = isTeacher(u) && assignment.teacherId === u.uid;
    if (!owns && !isLeader(u)) throw new HttpError(403, 'forbidden', 'You cannot view submissions for this assignment.');
    return assignment;
  }

  app.get('/homework/teacher/assignments/:assignmentId/submissions', requireUser, wrap(async (req, res) => {
    const u = req.user;
    ids(req.params.assignmentId);
    const assignment = await teacherAssignmentFor(u, req.params.assignmentId);
    const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 25));
    const index = db().collection(`schools/${u.schoolId}/homeworkSubmissionIndex`);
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
        marked: !!x.marked, score: Number.isFinite(Number(x.score)) ? Number(x.score) : null
      };
    });
    // Transitional compatibility: older accepted submissions predate the index.
    // Backfill the index lazily when a teacher opens an assignment inbox.
    if (!submissions.length && !req.query.cursor) {
      const legacy = await db().collectionGroup('homeworkSubmissions')
        .where('assignmentId', '==', assignment.id).limit(250).get();
      const matching = legacy.docs.filter((d) =>
        d.id === assignment.id && d.ref.path.startsWith(`schools/${u.schoolId}/students/`) &&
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
    }
    res.set('Cache-Control', 'no-store');
    res.json({ assignment: { id: assignment.id, title: assignment.title, totalMarks: assignment.totalMarks, questionCount: assignment.questionCount }, submissions, next: snap.docs.length > limit && docs.length ? docs[docs.length - 1].id : null });
  }));

  app.get('/homework/teacher/assignments/:assignmentId/submissions/:studentId', requireUser, wrap(async (req, res) => {
    const u = req.user;
    ids(req.params.assignmentId, req.params.studentId);
    const assignment = await teacherAssignmentFor(u, req.params.assignmentId);
    const ref = db().doc(`schools/${u.schoolId}/students/${req.params.studentId}/homeworkSubmissions/${req.params.assignmentId}`);
    const snap = await ref.get();
    if (!snap.exists || snap.data().assignmentId !== req.params.assignmentId || snap.data().studentId !== req.params.studentId) {
      throw new HttpError(404, 'not_found', 'That student has not submitted this assignment.');
    }
    const keyRef = db().doc(`schools/${u.schoolId}/teachers/${assignment.teacherId}/assignmentKeys/${assignment.id}`);
    const keySnap = await keyRef.get();
    const x = snap.data();
    const receivedAt = x.receivedAt && x.receivedAt.toDate ? x.receivedAt.toDate().toISOString() : null;
    res.set('Cache-Control', 'no-store');
    res.json({ submission: {
      assignmentId: x.assignmentId, submissionId: x.submissionId, studentId: x.studentId,
      assignmentRevision: x.assignmentRevision, answers: x.answers || {},
      marksByQuestion: x.marksByQuestion || {}, score: Number.isFinite(Number(x.score)) ? Number(x.score) : null,
      feedback: x.feedback || '', feedbackReleased: !!x.feedbackReleased,
      marked: !!x.marked, markingStatus: x.markingStatus || 'unmarked',
      status: x.status || 'submitted', late: !!x.late, receivedAt,
      markingGuide: keySnap.exists && Array.isArray(keySnap.data().questions) ? keySnap.data().questions : [],
      totalMarks: Number(assignment.totalMarks) || 0
    }});
  }));

  app.post('/homework/teacher/assignments/:assignmentId/submissions/:studentId/mark', requireUser, wrap(async (req, res) => {
    const u = req.user;
    ids(req.params.assignmentId, req.params.studentId);
    const assignment = await teacherAssignmentFor(u, req.params.assignmentId);
    const body = req.body || {};
    const marks = body.marksByQuestion;
    const feedback = typeof body.feedback === 'string' ? body.feedback : '';
    const releaseFeedback = body.releaseFeedback === true;
    if (!marks || typeof marks !== 'object' || Array.isArray(marks) || Object.keys(marks).length > 100) throw bad('The marks are invalid.');
    if (feedback.length > 5000) throw bad('Feedback must be 5,000 characters or fewer.');
    const keyRef = db().doc(`schools/${u.schoolId}/teachers/${assignment.teacherId}/assignmentKeys/${assignment.id}`);
    const keySnap = await keyRef.get();
    if (!keySnap.exists || !Array.isArray(keySnap.data().questions)) throw new HttpError(409, 'conflict', 'The teacher marking guide is unavailable for this assignment.');
    const guide = keySnap.data().questions;
    const cleanMarks = {};
    let score = 0;
    for (const [rawIndex, rawMark] of Object.entries(marks)) {
      if (!/^(0|[1-9][0-9]*)$/.test(rawIndex)) throw bad('A question number is invalid.');
      const index = Number(rawIndex);
      const question = guide[index];
      if (rawMark === '' || rawMark === null || rawMark === undefined) throw bad('Enter a mark or leave that question unmarked.');
      const mark = Number(rawMark);
      const maximum = Number(question && question.marks);
      if (!question || !Number.isFinite(mark) || !Number.isFinite(maximum) || mark < 0 || mark > maximum) {
        throw bad('A mark is outside the allowed range for question ' + (index + 1) + '.');
      }
      cleanMarks[String(index)] = Math.round(mark * 100) / 100;
      score += cleanMarks[String(index)];
    }
    const complete = guide.every((q, i) => Object.prototype.hasOwnProperty.call(cleanMarks, String(i)));
    if (releaseFeedback && !complete) throw new HttpError(409, 'conflict', 'Complete marking every question before releasing feedback to the student.');
    const submissionRef = db().doc(`schools/${u.schoolId}/students/${req.params.studentId}/homeworkSubmissions/${assignment.id}`);
    const indexId = crypto.createHash('sha256').update(assignment.id + ':' + req.params.studentId).digest('hex');
    const indexRef = db().doc(`schools/${u.schoolId}/homeworkSubmissionIndex/${indexId}`);
    await db().runTransaction(async (tx) => {
      const submissionSnap = await tx.get(submissionRef);
      const indexSnap = await tx.get(indexRef);
      if (!submissionSnap.exists || submissionSnap.data().assignmentId !== assignment.id) throw new HttpError(404, 'not_found', 'That student has not submitted this assignment.');
      const patch = {
        marksByQuestion: cleanMarks, score: Math.round(score * 100) / 100,
        feedback, marked: true, markingStatus: complete ? 'complete' : 'in_progress',
        markedBy: u.uid, markedAt: admin.firestore.FieldValue.serverTimestamp(),
        feedbackReleased: releaseFeedback,
        feedbackReleasedAt: releaseFeedback ? admin.firestore.FieldValue.serverTimestamp() : null
      };
      tx.update(submissionRef, patch);
      if (indexSnap.exists) tx.update(indexRef, {
        marked: true, score: patch.score, markingStatus: patch.markingStatus,
        feedbackReleased: releaseFeedback, markedAt: patch.markedAt
      });
    });
    res.json({ saved: true, score: Math.round(score * 100) / 100, totalMarks: Number(assignment.totalMarks) || 0, markingStatus: complete ? 'complete' : 'in_progress', feedbackReleased: releaseFeedback });
  }));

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
