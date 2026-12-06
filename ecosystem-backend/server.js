'use strict';

const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');

if (!admin.apps.length) {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is required');
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
}

const db = admin.firestore();
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));

const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(v => v.trim()).filter(Boolean);
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error('Origin not allowed'));
  },
  methods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Authorization', 'Content-Type']
}));

const now = () => admin.firestore.FieldValue.serverTimestamp();
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && !Number.isNaN(Date.parse(value + 'T00:00:00Z'));

function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const match = header.match(/^Bearer (.+)$/i);
    if (!match) return res.status(401).json({ error: 'Authentication required' });
    req.auth = await admin.auth().verifyIdToken(match[1], true);
    next();
  } catch (_) {
    return res.status(401).json({ error: 'Invalid or expired session' });
  }
}

async function loadSchoolActor(uid, schoolId) {
  const snap = await db.doc('users/' + uid).get();
  if (!snap.exists) throw Object.assign(new Error('Account profile not found'), { status: 403 });
  const user = snap.data() || {};
  if (user.schoolId !== schoolId || user.accountStatus !== 'active') {
    throw Object.assign(new Error('Active school membership required'), { status: 403 });
  }
  return user;
}

function requireSchoolId(req, res, next) {
  const schoolId = req.params.schoolId || req.body.schoolId;
  if (typeof schoolId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(schoolId)) {
    return res.status(400).json({ error: 'Valid schoolId is required' });
  }
  req.schoolId = schoolId;
  next();
}

async function requireSchoolManager(req, res, next) {
  try {
    const user = await loadSchoolActor(req.auth.uid, req.schoolId);
    const role = String(user.role || '').toLowerCase();
    if (!['headteacher', 'admin'].includes(role)) {
      return res.status(403).json({ error: 'School manager permission required' });
    }
    req.actor = user;
    next();
  } catch (error) {
    next(error);
  }
}

async function requireTeacherOrManager(req, res, next) {
  try {
    const user = await loadSchoolActor(req.auth.uid, req.schoolId);
    const role = String(user.role || '').toLowerCase();
    if (!['teacher', 'headteacher', 'admin'].includes(role)) {
      return res.status(403).json({ error: 'School staff permission required' });
    }
    req.actor = user;
    next();
  } catch (error) {
    next(error);
  }
}

async function assertTeacherInSchool(schoolId, teacherId) {
  const ref = db.doc('schools/' + schoolId + '/teachers/' + teacherId);
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('Teacher not found in this school'), { status: 404 });
  const teacher = snap.data() || {};
  if (teacher.accountStatus === 'revoked' || teacher.status === 'inactive') {
    throw Object.assign(new Error('Teacher is not active'), { status: 409 });
  }
  return ref;
}

async function writeAudit(schoolId, event) {
  await db.collection('schools/' + schoolId + '/auditLog').add({
    ...event,
    timestamp: now(),
    source: 'trusted-backend'
  });
}

app.get('/health', (_req, res) => res.json({ ok: true, service: 'teachmate-ecosystem-backend' }));

// One authoritative attendance record per staff member per calendar day.
// Corrections are intentionally not exposed here; they will use an audited manager action.
app.post('/schools/:schoolId/staff-attendance', authenticate, requireSchoolId, requireTeacherOrManager,
  asyncRoute(async (req, res) => {
    const { teacherId, date, status, checkIn, checkOut, remarks } = req.body || {};
    const targetTeacherId = req.actor.role === 'teacher' ? req.auth.uid : teacherId;
    if (!targetTeacherId || !validDate(date)) return res.status(400).json({ error: 'teacherId and YYYY-MM-DD date are required' });
    if (req.actor.role === 'teacher' && teacherId && teacherId !== req.auth.uid) {
      return res.status(403).json({ error: 'Teachers may only submit their own attendance' });
    }
    if (!['present', 'absent', 'late', 'excused', 'on_leave'].includes(status)) {
      return res.status(400).json({ error: 'Invalid attendance status' });
    }
    if (remarks != null && (typeof remarks !== 'string' || remarks.length > 1000)) {
      return res.status(400).json({ error: 'Remarks must be 1000 characters or fewer' });
    }
    await assertTeacherInSchool(req.schoolId, targetTeacherId);
    const recordId = targetTeacherId + '_' + date;
    const ref = db.doc('schools/' + req.schoolId + '/staffAttendance/' + recordId);
    const record = {
      teacherId: targetTeacherId, date, status,
      checkIn: typeof checkIn === 'string' ? checkIn.slice(0, 20) : null,
      checkOut: typeof checkOut === 'string' ? checkOut.slice(0, 20) : null,
      remarks: typeof remarks === 'string' ? remarks.trim() : '',
      recordedBy: req.auth.uid, createdAt: now(), updatedAt: now()
    };
    const result = await db.runTransaction(async tx => {
      const existing = await tx.get(ref);
      if (existing.exists) return false;
      tx.create(ref, record);
      return true;
    });
    if (!result) return res.status(409).json({ error: 'Attendance already exists for this teacher and date' });
    await writeAudit(req.schoolId, {
      action: 'staff_attendance_recorded', targetUid: targetTeacherId,
      performedBy: req.auth.uid, date, status
    });
    return res.status(201).json({ id: recordId, created: true });
  })
);

// Staff may submit a leave request for themselves; managers may submit on behalf of staff.
app.post('/schools/:schoolId/leave-requests', authenticate, requireSchoolId, requireTeacherOrManager,
  asyncRoute(async (req, res) => {
    const { teacherId, category, startDate, endDate, reason } = req.body || {};
    const targetTeacherId = req.actor.role === 'teacher' ? req.auth.uid : teacherId;
    if (!targetTeacherId || !validDate(startDate) || !validDate(endDate) || endDate < startDate) {
      return res.status(400).json({ error: 'Valid teacherId, startDate and endDate are required' });
    }
    if (!['annual', 'sick', 'maternity', 'paternity', 'compassionate', 'unpaid', 'other'].includes(category)) {
      return res.status(400).json({ error: 'Invalid leave category' });
    }
    if (typeof reason !== 'string' || reason.trim().length < 3 || reason.length > 2000) {
      return res.status(400).json({ error: 'Reason must be between 3 and 2000 characters' });
    }
    await assertTeacherInSchool(req.schoolId, targetTeacherId);
    const ref = db.collection('schools/' + req.schoolId + '/leaveRequests').doc();
    await ref.create({
      teacherId: targetTeacherId, category, startDate, endDate,
      reason: reason.trim(), status: 'pending',
      submittedBy: req.auth.uid, submittedAt: now(),
      reviewedBy: null, reviewedAt: null, reviewComment: ''
    });
    await writeAudit(req.schoolId, {
      action: 'leave_request_submitted', targetUid: targetTeacherId,
      recordId: ref.id, performedBy: req.auth.uid
    });
    return res.status(201).json({ id: ref.id, status: 'pending' });
  })
);

// Only a school manager can approve/reject. Status transitions are one-way from pending.
app.patch('/schools/:schoolId/leave-requests/:requestId', authenticate, requireSchoolId, requireSchoolManager,
  asyncRoute(async (req, res) => {
    const { status, reviewComment = '' } = req.body || {};
    if (!['approved', 'rejected'].includes(status)) return res.status(400).json({ error: 'Status must be approved or rejected' });
    if (typeof reviewComment !== 'string' || reviewComment.length > 1000) {
      return res.status(400).json({ error: 'Review comment must be 1000 characters or fewer' });
    }
    const ref = db.doc('schools/' + req.schoolId + '/leaveRequests/' + req.params.requestId);
    const changed = await db.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw Object.assign(new Error('Leave request not found'), { status: 404 });
      if (snap.data().status !== 'pending') throw Object.assign(new Error('Only pending requests can be reviewed'), { status: 409 });
      tx.update(ref, {
        status, reviewedBy: req.auth.uid, reviewedAt: now(),
        reviewComment: reviewComment.trim()
      });
      return snap.data().teacherId;
    });
    await writeAudit(req.schoolId, {
      action: 'leave_request_' + status, targetUid: changed,
      recordId: ref.id, performedBy: req.auth.uid
    });
    return res.json({ id: ref.id, status });
  })
);

app.use((err, _req, res, _next) => {
  const status = Number(err.status) || 500;
  if (status >= 500) console.error('[ecosystem-backend]', err);
  res.status(status).json({ error: status >= 500 ? 'Internal server error' : err.message });
});

const port = Number(process.env.PORT || 3001);
app.listen(port, () => console.log('TeachMate ecosystem backend listening on ' + port));
