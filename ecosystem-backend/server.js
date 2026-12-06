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
const validDate = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};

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
  if (String(user.role || '').toLowerCase() === 'teacher') {
    const membership = await db.doc('schools/' + schoolId + '/teachers/' + uid).get();
    const m = membership.data() || {};
    if (!membership.exists || m.accountStatus === 'revoked' || m.status === 'inactive') {
      throw Object.assign(new Error('Teacher school membership is inactive'), { status: 403 });
    }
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

require('./operations')({ app, admin, db, authenticate, loadSchoolActor, writeAudit, asyncRoute });

app.get('/health', (_req, res) => res.json({ ok: true, service: 'teachmate-ecosystem-backend' }));

// One authoritative attendance record per staff member per calendar day.
// Corrections are intentionally not exposed here; they will use an audited manager action.
app.post('/schools/:schoolId/staff-attendance', authenticate, requireSchoolId, requireTeacherOrManager,
  asyncRoute(async (req, res) => {
    const { teacherId, date, status, checkIn, checkOut, remarks } = req.body || {};
    const targetTeacherId = String(req.actor.role || '').toLowerCase() === 'teacher' ? req.auth.uid : teacherId;
    if (!targetTeacherId || !validDate(date)) return res.status(400).json({ error: 'teacherId and YYYY-MM-DD date are required' });
    if (String(req.actor.role || '').toLowerCase() === 'teacher' && teacherId && teacherId !== req.auth.uid) {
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
    const targetTeacherId = String(req.actor.role || '').toLowerCase() === 'teacher' ? req.auth.uid : teacherId;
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


// ── Shared manager operations: teacher lifecycle, finance, academic year ──
async function requireActiveTeacher(schoolId, teacherId) {
  const ref = db.doc('schools/' + schoolId + '/teachers/' + teacherId);
  const snap = await ref.get();
  if (!snap.exists || snap.data().accountStatus === 'revoked' || snap.data().status === 'inactive') {
    throw Object.assign(new Error('Active teacher membership required'), { status: 404 });
  }
  return { ref, data: snap.data() };
}



app.patch('/schools/:schoolId/expenses/:expenseId', authenticate, requireSchoolId, requireSchoolManager,
  asyncRoute(async (req,res)=>{
    const {status,approvalNote=''}=req.body||{};
    if(!['approved','rejected','paid'].includes(status) || typeof approvalNote!=='string' || approvalNote.length>1000)
      return res.status(400).json({error:'Invalid status or approval note'});
    const ref=db.doc('schools/'+req.schoolId+'/expenses/'+req.params.expenseId);
    await db.runTransaction(async tx=>{
      const snap=await tx.get(ref);
      if(!snap.exists) throw Object.assign(new Error('Expense not found'),{status:404});
      const prior=snap.data().status;
      if(status==='paid' && prior!=='approved') throw Object.assign(new Error('Only approved expenses can be paid'),{status:409});
      if(status!=='paid' && prior!=='pending') throw Object.assign(new Error('Only pending expenses can be reviewed'),{status:409});
      tx.update(ref,{status,approvalNote:approvalNote.trim(),approvedBy:req.auth.uid,approvedAt:now(),updatedAt:now()});
    });
    await writeAudit(req.schoolId,{action:'expense_'+status,recordId:ref.id,performedBy:req.auth.uid});
    return res.json({id:ref.id,status});
  })
);



// Academic year promotion is a reviewed, idempotent batch. It preserves history fields.

app.post('/schools/:schoolId/promotion-batches/:batchId/apply', authenticate, requireSchoolId, requireSchoolManager,
  asyncRoute(async(req,res)=>{
    const batchRef=db.doc('schools/'+req.schoolId+'/promotionBatches/'+req.params.batchId);
    const batchSnap=await batchRef.get();
    if(!batchSnap.exists) return res.status(404).json({error:'Promotion batch not found'});
    const data=batchSnap.data();
    if(data.status!=='draft'||!Array.isArray(data.promotions)||!data.promotions.length||data.promotions.length>450)
      return res.status(409).json({error:'Only a valid draft promotion batch can be applied'});
    const students=data.promotions.map(p=>({p,ref:db.doc('schools/'+req.schoolId+'/students/'+p.studentId)}));
    await db.runTransaction(async tx=>{
      const [freshBatch,...studentSnaps]=await Promise.all([tx.get(batchRef),...students.map(x=>tx.get(x.ref))]);
      if(!freshBatch.exists||freshBatch.data().status!=='draft') throw Object.assign(new Error('Promotion batch was already processed'),{status:409});
      studentSnaps.forEach((snap,i)=>{
        if(!snap.exists||snap.data().classId!==students[i].p.fromClassId)
          throw Object.assign(new Error('Student class changed; regenerate the batch before applying'),{status:409});
      });
      tx.update(batchRef,{status:'applied',appliedBy:req.auth.uid,appliedAt:now()});
      students.forEach(x=>tx.update(x.ref,{classId:x.p.toClassId,previousClassId:x.p.fromClassId,previousAcademicYear:data.fromYear,academicYear:data.toYear,updatedAt:now()}));
    });
    const hist=db.batch();
    students.forEach(x=>hist.create(db.collection('schools/'+req.schoolId+'/promotionHistory').doc(),{batchId:data.batchId,studentId:x.p.studentId,fromClassId:x.p.fromClassId,toClassId:x.p.toClassId,fromYear:data.fromYear,toYear:data.toYear,performedBy:req.auth.uid,createdAt:now()}));
    await hist.commit();
    await writeAudit(req.schoolId,{action:'promotion_batch_applied',batchId:data.batchId,performedBy:req.auth.uid,studentCount:students.length});
    return res.json({batchId:data.batchId,status:'applied',studentCount:students.length});
  })
);

// Homework authoring and marking use server-owned state transitions.
// Student identity/session verification is deliberately separate and must be
// completed before enabling public student submission routes.

app.post('/schools/:schoolId/assignments/:assignmentId/publish', authenticate, requireSchoolId, requireTeacherOrManager,
  asyncRoute(async(req,res)=>{
    const ref=db.doc('schools/'+req.schoolId+'/assignments/'+req.params.assignmentId);
    await db.runTransaction(async tx=>{
      const snap=await tx.get(ref);
      if(!snap.exists) throw Object.assign(new Error('Assignment not found'),{status:404});
      const data=snap.data();
      if(data.status!=='draft') throw Object.assign(new Error('Only draft assignments can be published'),{status:409});
      if(String(req.actor.role || '').toLowerCase()==='teacher'&&data.teacherId!==req.auth.uid) throw Object.assign(new Error('Only the author may publish this assignment'),{status:403});
      tx.update(ref,{status:'published',publishedAt:now(),publishedBy:req.auth.uid,updatedAt:now()});
    });
    await writeAudit(req.schoolId,{action:'assignment_published',recordId:ref.id,performedBy:req.auth.uid});
    return res.json({status:'published'});
  })
);

app.post('/schools/:schoolId/assignments/:assignmentId/submissions/:studentId/mark', authenticate, requireSchoolId, requireTeacherOrManager,
  asyncRoute(async(req,res)=>{
    const {marks,feedback,questionMarks}=req.body||{};
    if(!Number.isSafeInteger(marks)||marks<0||typeof feedback!=='string'||feedback.length>5000||!Array.isArray(questionMarks))
      return res.status(400).json({error:'Invalid marking payload'});
    const assignmentRef=db.doc('schools/'+req.schoolId+'/assignments/'+req.params.assignmentId);
    const submissionRef=assignmentRef.collection('submissions').doc(req.params.studentId);
    await db.runTransaction(async tx=>{
      const [a,s]=await Promise.all([tx.get(assignmentRef),tx.get(submissionRef)]);
      if(!a.exists||!s.exists) throw Object.assign(new Error('Assignment or submission not found'),{status:404});
      const ad=a.data();
      if(String(req.actor.role || '').toLowerCase()==='teacher'&&ad.teacherId!==req.auth.uid) throw Object.assign(new Error('You may only mark your own assignments'),{status:403});
      if(marks>ad.maxMarks) throw Object.assign(new Error('Marks exceed maximum'),{status:400});
      const total=questionMarks.reduce((n,q)=>n+(Number.isSafeInteger(q.marks)&&q.marks>=0?q.marks:NaN),0);
      if(!Number.isFinite(total)||total!==marks) throw Object.assign(new Error('Question marks must equal total marks'),{status:400});
      tx.update(submissionRef,{marking:{marks,maxMarks:ad.maxMarks,feedback:feedback.trim(),questionMarks,markedBy:req.auth.uid,markedAt:now()},status:'returned',updatedAt:now()});
    });
    await writeAudit(req.schoolId,{action:'homework_marked',recordId:req.params.assignmentId,targetUid:req.params.studentId,performedBy:req.auth.uid,marks});
    return res.json({status:'returned',marks});
  })
);

app.use((err, _req, res, _next) => {
  const status = Number(err.status) || 500;
  if (status >= 500) console.error('[ecosystem-backend]', err);
  res.status(status).json({ error: status >= 500 ? 'Internal server error' : err.message });
});

const port = Number(process.env.PORT || 3001);
app.listen(port, () => console.log('TeachMate ecosystem backend listening on ' + port));
