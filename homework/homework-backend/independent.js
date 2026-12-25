'use strict';
/*
 * TeachMate — Independent Teacher Workspace (server side).
 *
 * A teacher who is not part of a school gets their own space in Firestore:
 *
 *   independentTeachers/{teacherUid}                       profile, joining code, settings
 *   independentTeachers/{teacherUid}/classes/{classId}     classes
 *   independentTeachers/{teacherUid}/students/{studentUid} memberships (per class status)
 *   independentTeachers/{teacherUid}/assignments/...       homework (same layout as a school)
 *   independentTeacherCodes/{CODE}                         code -> teacher lookup
 *   independentStudents/{studentUid}                       student profile
 *   independentStudents/{studentUid}/memberships/{teacherUid}  mirror so a student can list their teachers
 *
 * Everything here is written by this server only. The browser never writes membership, code or class
 * documents, so a student cannot make themselves a member by editing Firestore, and a teacher uid
 * supplied by a client is never trusted: it is checked against the signed-in account and the
 * membership records stored here.
 *
 * Homework itself is NOT duplicated. server.js maps the workspace id "ind:<teacherUid>" to the
 * independentTeachers/<teacherUid> root and the existing homework routes run unchanged.
 */

const PREFIX = 'ind:';
const UID_RE = /^[A-Za-z0-9_-]{6,128}$/;
const CLASS_ID_RE = /^[a-z0-9][a-z0-9-]{2,60}$/;
const CODE_RE = /^[A-Z0-9]{2,12}(-[A-Z0-9]{2,12}){1,3}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const MAX_CLASSES = 40;
const STUDENTS_PAGE = 100;
const MAX_STUDENTS_PER_TEACHER = 1000;
const MAX_TEACHERS_PER_STUDENT = 10;
const REGISTRATION_STALE_MS = 2 * 60 * 1000;

const isWorkspaceId = (id) => typeof id === 'string' && id.startsWith(PREFIX);
// The Firestore root for a homework scope: a school keeps its original path; an independent workspace has its own.
const scopeRoot = (id) => (isWorkspaceId(id) ? `independentTeachers/${id.slice(PREFIX.length)}` : `schools/${id}`);

module.exports = function mountIndependent(k) {
  const { app, admin, db, HttpError, bad, wrap, rateLimit, hit, now, crypto, requireAccount, H, invalidateIdentity, invalidateWorkspace } = k;
  const ts = () => admin.firestore.FieldValue.serverTimestamp();

  const teacherRef = (uid) => db().doc(`independentTeachers/${uid}`);
  const codeRef = (code) => db().doc(`independentTeacherCodes/${code}`);
  const classRef = (t, c) => db().doc(`independentTeachers/${t}/classes/${c}`);
  const memberRef = (t, s) => db().doc(`independentTeachers/${t}/students/${s}`);
  const studentRef = (s) => db().doc(`independentStudents/${s}`);
  const mirrorRef = (s, t) => db().doc(`independentStudents/${s}/memberships/${t}`);

  const text = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  const list = (v, count, max) => (Array.isArray(v) ? v : []).map((x) => text(x, max)).filter(Boolean).slice(0, count);
  const clientIp = (req) => String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown');
  const iso = (v) => (v && v.toDate ? v.toDate().toISOString() : null);
  const normalizeCode = (v) => String(v == null ? '' : v).toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 40);

  // ── joining codes ─────────────────────────────────────────────────────────
  const lettersOf = (s, n, pad) => (String(s || '').toUpperCase().replace(/[^A-Z]/g, '') + pad).slice(0, n);
  function candidateCode(name, subject, attempt) {
    const first = String(name || '').trim().split(/\s+/)[0];
    const digits = attempt < 4 ? 2 : attempt < 8 ? 3 : 4;
    const n = crypto.randomInt(0, 10 ** digits);
    return `${lettersOf(first, 4, 'TCHR')}-${lettersOf(subject, 4, 'CLAS')}${String(n).padStart(digits, '0')}`;
  }

  // Reserve a fresh code for a teacher. Uniqueness is enforced by the transaction, not by a query.
  async function issueCode(uid, name, subject, mutateTeacher, onlyIfMissing) {
    for (let attempt = 0; attempt < 14; attempt += 1) {
      const code = candidateCode(name, subject, attempt);
      const out = await db().runTransaction(async (tx) => {
        const t = await tx.get(teacherRef(uid));
        const before = t.exists ? t.data() : null;
        if (before && onlyIfMissing) return { code: before.joiningCode, teacher: before, existed: true };
        const c = await tx.get(codeRef(code));
        if (c.exists) return { taken: true };
        const oldCode = before && before.joiningCode;
        let oldDoc = null;
        if (oldCode && oldCode !== code) oldDoc = await tx.get(codeRef(oldCode));
        tx.set(codeRef(code), { teacherUid: uid, status: 'active', createdAtMs: now(), createdAt: ts() });
        if (oldDoc && oldDoc.exists) tx.set(codeRef(oldCode), Object.assign({}, oldDoc.data(), { status: 'retired', retiredAtMs: now() }));
        const next = mutateTeacher(before, code);
        tx.set(teacherRef(uid), next);
        return { code, teacher: next, existed: !!before };
      });
      if (!out.taken) return out;
    }
    throw new HttpError(503, 'server', 'Could not create a joining code just now. Try again.');
  }

  // ── what the browser may see ──────────────────────────────────────────────
  const teacherView = (t) => ({
    uid: t.uid, workspaceId: PREFIX + t.uid, displayName: t.displayName, email: t.email || '', phone: t.phone || '',
    subjects: t.subjects || [], description: t.description || '', joiningCode: t.joiningCode,
    joiningEnabled: t.joiningEnabled !== false, joinPolicy: t.joinPolicy === 'auto' ? 'auto' : 'approval',
    status: t.status, ownershipType: 'independent', createdAt: iso(t.createdAt)
  });
  const classView = (id, c) => ({
    id, classId: id, name: c.name, subject: c.subject || '', gradeLevel: c.gradeLevel || '', description: c.description || '',
    status: c.status || 'active', createdAt: iso(c.createdAt), updatedAt: iso(c.updatedAt)
  });

  async function requireTeacher(req) {
    const snap = await teacherRef(req.account.uid).get();
    if (!snap.exists || snap.data().status !== 'active') throw new HttpError(403, 'forbidden', 'Activate your independent teacher workspace first.');
    return snap.data();
  }
  async function requireStudent(req) {
    const snap = await studentRef(req.account.uid).get();
    if (!snap.exists) throw new HttpError(403, 'forbidden', 'This account is not a TeachMate student account.');
    if (snap.data().status === 'creating') throw new HttpError(403, 'forbidden', 'Your account is still being set up. Sign in again.');
    return snap.data();
  }

  // What kind of independent account (if any) is this? Used for clear errors elsewhere in the server.
  async function accountKind(uid) {
    const [t, s] = await Promise.all([teacherRef(uid).get(), studentRef(uid).get()]);
    if (t.exists && t.data().status === 'active') return 'teacher';
    if (s.exists && s.data().status !== 'creating') return 'student';
    return null;
  }

  // ── Who is this account? One answer, built only from stored records, used by every app to decide where to go. ──
  //   independent_teacher  has an independent workspace and no school
  //   school_teacher       belongs to a school only
  //   dual_teacher         both (can switch workspaces)
  //   school_leader        headteacher or admin of a school
  //   school_student / independent_student
  //   new                  signed in, but nothing has been set up yet
  const LEADER = ['headteacher', 'admin'];
  async function describeAccount(uid) {
    const [u, t, s, it] = await Promise.all([db().doc(`users/${uid}`).get(), teacherRef(uid).get(), studentRef(uid).get(), db().doc(`independentIntents/${uid}`).get()]);
    const profile = u.exists ? u.data() : null;
    const role = profile ? String(profile.role || '').toLowerCase() : '';
    const schoolId = profile ? String(profile.schoolId || '') : '';
    const schoolLinked = !!schoolId && !isWorkspaceId(schoolId);
    const schoolStatus = schoolLinked ? String(profile.accountStatus || '').toLowerCase() || 'unknown' : 'none';
    const indTeacher = t.exists && t.data().status === 'active';
    const indStudent = s.exists && s.data().status !== 'creating';
    let accountType = 'new';
    if (indStudent) accountType = 'independent_student';
    else if (schoolLinked && role === 'student') accountType = 'school_student';
    else if (schoolLinked && LEADER.includes(role)) accountType = 'school_leader';
    else if (schoolLinked && indTeacher) accountType = 'dual_teacher';
    else if (schoolLinked) accountType = 'school_teacher';
    else if (indTeacher) accountType = 'independent_teacher';
    // "I teach on my own" was ticked at registration or chosen later, but the workspace has not been created yet.
    const intent = it.exists && it.data().intent === 'independent' ? 'independent' : null;
    const canTeachIndependently = !indStudent && role !== 'student' && !LEADER.includes(role);
    return {
      uid, accountType, intent,
      school: { linked: schoolLinked, role: schoolLinked ? role : '', status: schoolStatus },
      independent: { activated: indTeacher, workspaceId: indTeacher ? PREFIX + uid : null, joiningCode: indTeacher ? t.data().joiningCode : null },
      defaultWorkspace: (accountType === 'independent_teacher' || (accountType === 'new' && intent)) ? 'independent' : (accountType === 'dual_teacher' || accountType === 'school_teacher') ? 'school' : null,
      canActivateIndependent: canTeachIndependently && !indTeacher,
      canSwitchWorkspace: accountType === 'dual_teacher'
    };
  }
  app.get('/identity/me', requireAccount, rateLimit('identityMe', 60), wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await describeAccount(req.account.uid));
  }));

  // Remember that this account signed up as an independent teacher, even before the workspace form is finished,
  // so a new phone or a cleared browser does not send them to school onboarding.
  app.post('/identity/intent', requireAccount, rateLimit('identityIntent', 20), wrap(async (req, res) => {
    const uid = req.account.uid;
    const want = String((req.body || {}).intent || '');
    if (want !== 'independent' && want !== 'clear') throw bad('Unknown choice.');
    const me = await describeAccount(uid);
    if (want === 'independent' && !me.canActivateIndependent && !me.independent.activated) {
      throw new HttpError(403, 'forbidden', 'This account cannot open an independent teacher workspace.');
    }
    if (me.accountType === 'new' || want === 'clear') {
      if (want === 'clear') await db().doc(`independentIntents/${uid}`).delete();
      else await db().doc(`independentIntents/${uid}`).set({ intent: 'independent', atMs: now() });
    }
    res.json(await describeAccount(uid));
  }));

  // ───────────────────────────── Teacher: activation ────────────────────────
  app.post('/independent/teacher/activate', requireAccount, rateLimit('indActivate', 10), wrap(async (req, res) => {
    const uid = req.account.uid;
    if (uid.startsWith('stu_') || uid.startsWith('ist_')) throw new HttpError(403, 'forbidden', 'A student account cannot become a teacher account.');
    if ((await studentRef(uid).get()).exists) throw new HttpError(403, 'forbidden', 'This is a student account. Use a teacher account.');
    // School students, headteachers and admins have their own apps; a school TEACHER may also run a private workspace.
    const school = await db().doc(`users/${uid}`).get();
    if (school.exists && ['student', 'headteacher', 'admin'].includes(String(school.data().role || '').toLowerCase())) {
      throw new HttpError(403, 'forbidden', 'This account belongs to a school as a student, headteacher or admin and cannot open an independent teacher workspace.');
    }
    const ipKey = clientIp(req);
    if (await H.dhit('indActivateIp', ipKey, 150, 600000) || await H.dhitGlobal('activateGlobal', Number(process.env.ACTIVATIONS_PER_10_MIN) || 3000, 600000)) {
      throw H.limitedError('Too many workspaces are being created right now. Wait a few minutes and try again.', 120);
    }
    const b = req.body || {};
    const displayName = text(b.displayName || req.account.name, 80);
    if (displayName.length < 2) throw bad('Enter your full name.');
    const phone = text(b.phone, 20);
    if (phone && !/^[0-9+() -]{6,20}$/.test(phone)) throw bad('Enter a valid phone number or leave it empty.');
    const subjects = list(b.subjects, 6, 40);
    if (!subjects.length) throw bad('Enter at least one subject you teach.');
    const description = text(b.description, 300);
    const out = await issueCode(uid, displayName, subjects[0], (before, code) => {
      if (before) return before; // activation is idempotent: an existing workspace is never overwritten
      return {
        uid, displayName, email: text(req.account.email, 190), phone, subjects, description, joiningCode: code,
        joiningEnabled: true, joinPolicy: 'approval', status: 'active', ownershipType: 'independent',
        createdAtMs: now(), createdAt: ts(), updatedAt: ts()
      };
    }, true);
    res.status(out.existed ? 200 : 201).json({ activated: true, created: !out.existed, teacher: teacherView(out.teacher) });
  }));

  app.get('/independent/teacher/me', requireAccount, rateLimit('indMe', 60), wrap(async (req, res) => {
    const snap = await teacherRef(req.account.uid).get();
    if (!snap.exists) return res.json({ activated: false });
    const t = snap.data();
    // Counts come from count queries (cheap), not by downloading every student record.
    const members = db().collection(`independentTeachers/${t.uid}/students`);
    const [cl, activeCount, pendingCount] = await Promise.all([
      db().collection(`independentTeachers/${t.uid}/classes`).limit(100).get(),
      members.where('membershipStatus', '==', 'active').count().get(),
      members.where('hasPending', '==', true).count().get()
    ]);
    const active = activeCount.data().count; const pending = pendingCount.data().count;
    res.set('Cache-Control', 'no-store');
    res.json({
      activated: true, teacher: teacherView(t),
      classes: cl.docs.map((d) => classView(d.id, d.data())).sort((a, b) => a.name.localeCompare(b.name)),
      counts: { students: active, pending }
    });
  }));

  app.put('/independent/teacher/profile', requireAccount, rateLimit('indProfile', 20), wrap(async (req, res) => {
    const t = await requireTeacher(req);
    const b = req.body || {};
    const displayName = text(b.displayName, 80);
    if (displayName.length < 2) throw bad('Enter your full name.');
    const phone = text(b.phone, 20);
    if (phone && !/^[0-9+() -]{6,20}$/.test(phone)) throw bad('Enter a valid phone number or leave it empty.');
    const subjects = list(b.subjects, 6, 40);
    if (!subjects.length) throw bad('Enter at least one subject you teach.');
    const changes = { displayName, phone, subjects, description: text(b.description, 300), updatedAt: ts() };
    await teacherRef(t.uid).update(changes); // only these fields, so a code change made at the same moment is never undone
    res.json({ teacher: teacherView(Object.assign({}, t, changes)) });
  }));

  // ───────────────────────────── Teacher: joining code ──────────────────────
  app.post('/independent/teacher/code', requireAccount, rateLimit('indCode', 15), wrap(async (req, res) => {
    const t = await requireTeacher(req);
    const action = String((req.body || {}).action || '');
    if (action === 'rotate') {
      const out = await issueCode(t.uid, t.displayName, (t.subjects || [])[0], (before, code) => Object.assign({}, before, { joiningCode: code, updatedAt: ts() }));
      return res.json({ teacher: teacherView(out.teacher) });
    }
    if (action === 'enable' || action === 'disable') {
      const changes = { joiningEnabled: action === 'enable', updatedAt: ts() };
      await teacherRef(t.uid).update(changes);
      return res.json({ teacher: teacherView(Object.assign({}, t, changes)) });
    }
    if (action === 'policy') {
      const policy = String((req.body || {}).joinPolicy || '');
      if (!['approval', 'auto'].includes(policy)) throw bad('Choose approval or automatic joining.');
      const changes = { joinPolicy: policy, updatedAt: ts() };
      await teacherRef(t.uid).update(changes);
      return res.json({ teacher: teacherView(Object.assign({}, t, changes)) });
    }
    throw bad('Unknown joining code action.');
  }));

  // ───────────────────────────── Teacher: classes ───────────────────────────
  const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36) || 'class';
  const classFields = (b) => {
    const name = text(b.name, 60);
    if (name.length < 2) throw bad('Enter a class name.');
    return { name, subject: text(b.subject, 60), gradeLevel: text(b.gradeLevel, 30), description: text(b.description, 300) };
  };

  app.get('/independent/teacher/classes', requireAccount, rateLimit('indClasses', 60), wrap(async (req, res) => {
    const t = await requireTeacher(req);
    const snap = await db().collection(`independentTeachers/${t.uid}/classes`).limit(100).get();
    res.json({ classes: snap.docs.map((d) => classView(d.id, d.data())).sort((a, b) => a.name.localeCompare(b.name)) });
  }));

  app.post('/independent/teacher/classes', requireAccount, rateLimit('indClassWrite', 30), wrap(async (req, res) => {
    const t = await requireTeacher(req);
    const fields = classFields(req.body || {});
    const id = `${slug(fields.name)}-${crypto.randomBytes(3).toString('hex')}`;
    const doc = Object.assign({ classId: id, teacherUid: t.uid, status: 'active', createdAt: ts(), updatedAt: ts() }, fields);
    // Read-check-write in one transaction: two taps (or two devices) at once cannot create two classes with the same name.
    await db().runTransaction(async (tx) => {
      const existing = await tx.get(db().collection(`independentTeachers/${t.uid}/classes`).limit(100));
      if (existing.docs.length >= MAX_CLASSES) throw new HttpError(409, 'conflict', `You can have up to ${MAX_CLASSES} classes. Archive one you no longer use.`);
      if (existing.docs.some((d) => String(d.data().name).toLowerCase() === fields.name.toLowerCase())) throw new HttpError(409, 'conflict', 'You already have a class with that name.');
      tx.create(classRef(t.uid, id), doc);
    });
    res.status(201).json({ class: classView(id, doc) });
  }));

  app.put('/independent/teacher/classes/:classId', requireAccount, rateLimit('indClassWrite', 30), wrap(async (req, res) => {
    const t = await requireTeacher(req);
    if (!CLASS_ID_RE.test(req.params.classId)) throw bad('Invalid class.');
    const snap = await classRef(t.uid, req.params.classId).get();
    if (!snap.exists) throw new HttpError(404, 'not_found', 'That class could not be found.');
    // The class name is what homework is matched on, so it is fixed once created. Everything else can change.
    const fields = classFields(Object.assign({}, req.body || {}, { name: snap.data().name }));
    const changes = Object.assign({}, fields, { updatedAt: ts() });
    await classRef(t.uid, req.params.classId).update(changes);
    res.json({ class: classView(req.params.classId, Object.assign({}, snap.data(), changes)) });
  }));

  app.post('/independent/teacher/classes/:classId/:action(archive|restore)', requireAccount, rateLimit('indClassWrite', 30), wrap(async (req, res) => {
    const t = await requireTeacher(req);
    if (!CLASS_ID_RE.test(req.params.classId)) throw bad('Invalid class.');
    const snap = await classRef(t.uid, req.params.classId).get();
    if (!snap.exists) throw new HttpError(404, 'not_found', 'That class could not be found.');
    const changes = { status: req.params.action === 'archive' ? 'archived' : 'active', updatedAt: ts() };
    await classRef(t.uid, req.params.classId).update(changes);
    if (invalidateWorkspace) invalidateWorkspace(t.uid); // members of an archived class lose access immediately on this server
    res.json({ class: classView(req.params.classId, Object.assign({}, snap.data(), changes)) });
  }));

  // ───────────────────────────── Membership core ────────────────────────────
  const derive = (classes) => {
    const ids = (s) => Object.keys(classes).filter((c) => classes[c].status === s);
    const classIds = ids('active'); const pendingClassIds = ids('pending');
    const membershipStatus = classIds.length ? 'active' : pendingClassIds.length ? 'pending'
      : Object.values(classes).some((c) => c.status === 'rejected') ? 'rejected' : 'revoked';
    return { classIds, pendingClassIds, membershipStatus, hasPending: pendingClassIds.length > 0 };
  };

  // One place changes a student's status in a class: member document, student mirror and (optionally) a
  // notification are written in a single transaction.
  async function changeMembership({ teacherUid, studentUid, classId, to, allowedFrom, actor, studentName, studentEmail, notify }) {
    return db().runTransaction(async (tx) => {
      const [t, c, m, mirror] = await Promise.all([
        tx.get(teacherRef(teacherUid)), tx.get(classRef(teacherUid, classId)), tx.get(memberRef(teacherUid, studentUid)), tx.get(mirrorRef(studentUid, teacherUid))
      ]);
      if (!t.exists || t.data().status !== 'active') throw new HttpError(404, 'not_found', 'That teacher is not available.');
      if (!c.exists) throw new HttpError(404, 'not_found', 'That class could not be found.');
      const cls = c.data();
      if (to !== 'revoked' && to !== 'rejected' && cls.status !== 'active') throw new HttpError(409, 'conflict', 'That class is not accepting students.');
      const member = m.exists ? m.data() : { uid: studentUid, studentId: studentUid, displayName: studentName || 'Student', email: studentEmail || '', classes: {}, joinedAtMs: now(), joinedAt: ts() };
      const current = member.classes && member.classes[classId] ? member.classes[classId].status : null;
      if (current === to) return { status: to, unchanged: true };
      if (allowedFrom && !allowedFrom.includes(current)) throw new HttpError(409, 'conflict', 'That request has already been handled or no longer applies.');
      const classes = Object.assign({}, member.classes);
      classes[classId] = { status: to, className: cls.name, atMs: now(), by: actor };
      const next = Object.assign({}, member, { classes, updatedAt: ts() }, derive(classes));
      tx.set(memberRef(teacherUid, studentUid), next);
      const mirrorClasses = Object.assign({}, mirror.exists ? mirror.data().classes : {});
      mirrorClasses[classId] = { status: to, name: cls.name };
      tx.set(mirrorRef(studentUid, teacherUid), {
        teacherUid, workspaceId: PREFIX + teacherUid, teacherName: t.data().displayName, subjects: t.data().subjects || [],
        classes: mirrorClasses, updatedAt: ts()
      });
      if (notify) {
        const nid = 'n_' + crypto.createHash('sha256').update(`${notify.key}:${studentUid}:${classId}:${to}:${now()}`).digest('hex').slice(0, 40);
        tx.set(db().doc(`users/${notify.recipient}/notifications/${nid}`), {
          type: notify.type, title: notify.title, message: notify.message, status: 'delivered', isRead: false, readAt: null,
          studentId: notify.recipient === teacherUid ? studentUid : null, link: null, createdAt: ts()
        });
      }
      return { status: to };
    }).then((out) => { if (invalidateIdentity) invalidateIdentity(studentUid); return out; });
  }

  // ───────────────────────────── Teacher: students ──────────────────────────
  const studentRow = (d) => {
    const x = d.data();
    return {
      uid: d.id, name: x.displayName || 'Student', email: x.email || '', membershipStatus: x.membershipStatus || 'revoked', joinedAt: iso(x.joinedAt),
      classes: Object.keys(x.classes || {}).map((id) => ({ classId: id, className: x.classes[id].className || '', status: x.classes[id].status }))
    };
  };
  // Paged: ?filter=pending|active|all &after=<studentUid> &limit=<=100. Order is by student id so pages never overlap.
  app.get('/independent/teacher/students', requireAccount, rateLimit('indStudents', 60), wrap(async (req, res) => {
    const t = await requireTeacher(req);
    const filter = ['pending', 'active', 'all'].includes(String(req.query.filter)) ? String(req.query.filter) : 'all';
    const limit = Math.max(1, Math.min(STUDENTS_PAGE, Number(req.query.limit) || STUDENTS_PAGE));
    const col = db().collection(`independentTeachers/${t.uid}/students`);
    let q = col;
    if (filter === 'pending') q = col.where('hasPending', '==', true);
    else if (filter === 'active') q = col.where('membershipStatus', '==', 'active');
    q = q.orderBy('__name__');
    const after = String(req.query.after || '');
    if (after) {
      if (!UID_RE.test(after)) throw bad('The page cursor is invalid.');
      const cur = await memberRef(t.uid, after).get();
      if (cur.exists) q = q.startAfter(cur);
    }
    const snap = await q.limit(limit + 1).get();
    const page = snap.docs.slice(0, limit);
    const rows = page.map(studentRow);
    // Students who requested before the "hasPending" marker existed are still found on the first page.
    if (filter === 'pending' && !after) {
      const legacy = await col.where('membershipStatus', '==', 'pending').limit(limit).get();
      const seen = new Set(rows.map((r) => r.uid));
      legacy.docs.forEach((d) => { if (d.data().hasPending === undefined && !seen.has(d.id)) rows.push(studentRow(d)); }); // only records that predate the marker
    }
    res.set('Cache-Control', 'no-store');
    res.json({ students: rows, next: snap.docs.length > limit && page.length ? page[page.length - 1].id : null });
  }));

  const decide = { approve: ['active', ['pending']], reject: ['rejected', ['pending']], remove: ['revoked', ['active', 'pending']] };
  app.post('/independent/teacher/students/:studentUid/:classId/:action(approve|reject|remove)', requireAccount, rateLimit('indDecide', 60), wrap(async (req, res) => {
    const t = await requireTeacher(req);
    const { studentUid, classId, action } = req.params;
    if (!UID_RE.test(studentUid) || !CLASS_ID_RE.test(classId)) throw bad('Invalid student or class.');
    const [to, allowedFrom] = decide[action];
    const out = await changeMembership({
      teacherUid: t.uid, studentUid, classId, to, allowedFrom, actor: 'teacher',
      notify: { recipient: studentUid, type: 'independent_membership', key: 'decision', title: action === 'approve' ? 'You have joined a class' : action === 'reject' ? 'Join request declined' : 'Removed from a class',
        message: action === 'approve' ? `${t.displayName} approved your request.` : action === 'reject' ? `${t.displayName} did not approve your request.` : `${t.displayName} removed you from a class.` }
    });
    res.json({ ok: true, status: out.status });
  }));

  // ───────────────────────────── Student: account ───────────────────────────
  const firebaseKey = () => process.env.FIREBASE_WEB_API_KEY;

  const deleteAuthUser = async (uid) => { try { await admin.auth().deleteUser(uid); } catch (e) { if (!e || e.code !== 'auth/user-not-found') throw e; } };
  const studentUidFor = (email) => 'ist_' + crypto.createHash('sha256').update(email).digest('hex').slice(0, 48);
  const REGISTRATIONS_PER_10_MIN = () => Number(process.env.REGISTRATIONS_PER_10_MIN) || 3000;

  // Creating a student is several steps (reserve, Firebase sign-in, profile, token). Each one is safe to repeat and each
  // failure undoes the steps before it, so a crash or a bad network can never leave an account that cannot be used:
  //   1. reserve independentStudents/{uid} as "creating"   (uid is derived from the email, so a repeat finds the same one)
  //   2. create the Firebase sign-in with that uid
  //   3. mark the profile "active"
  //   4. hand back a sign-in token
  // A "creating" record older than two minutes is taken over by the next attempt and swept up by the scheduled clean-up.
  app.post('/independent/student-auth/register', wrap(async (req, res) => {
    const ip = clientIp(req);
    const tooMany = () => new HttpError(429, 'rate_limited', 'Too many accounts were created from this connection. Wait a few minutes and try again.');
    if (hit('indRegisterIp', ip, 200, 10 * 60000)) throw tooMany();
    const { name, email, password, captchaToken } = req.body || {};
    const cleanName = text(name, 80); const cleanEmail = text(email, 200).toLowerCase();
    if (cleanName.length < 2 || !EMAIL_RE.test(cleanEmail) || typeof password !== 'string' || password.length < 8 || password.length > 100) {
      throw bad('Enter your name, a valid email and a password of 8–100 characters.');
    }
    if (await H.dhit('indRegIp', ip, 200, 600000)) throw tooMany();
    if (await H.dhitGlobal('regGlobal', REGISTRATIONS_PER_10_MIN(), 600000)) throw H.limitedError('Too many accounts are being created right now. Wait a few minutes and try again.', 120);
    if (await H.dhit('indRegEmail', cleanEmail, 6, 3600000)) throw tooMany();
    if (!(await H.verifyTurnstile(captchaToken, ip))) throw new HttpError(400, 'captcha', 'Please complete the human check and try again.');

    const uid = studentUidFor(cleanEmail);
    const ref = studentRef(uid);
    const reserve = () => ref.create({ uid, displayName: cleanName, email: cleanEmail, status: 'creating', createdAtMs: now(), createdAt: ts(), updatedAt: ts() });
    try { await reserve(); }
    catch (e) {
      if (!e || (e.code !== 6 && e.code !== 'already-exists')) throw e;
      const existing = (await ref.get()).data() || {};
      if (existing.status === 'creating' && now() - (Number(existing.createdAtMs) || 0) > REGISTRATION_STALE_MS) {
        await deleteAuthUser(uid); await ref.delete(); // a previous attempt died: clear it and start again
        await reserve();
      } else if (existing.status === 'creating') throw new HttpError(409, 'conflict', 'This account is being created. Wait a moment, then sign in.');
      else throw new HttpError(409, 'conflict', 'An account with this email already exists. Sign in instead.');
    }
    const undo = async () => { try { await deleteAuthUser(uid); } catch (e) { /* the sweep removes it */ } await ref.delete().catch(() => {}); };
    try { await admin.auth().createUser({ uid, email: cleanEmail, password, displayName: cleanName, emailVerified: false, disabled: false }); }
    catch (e) {
      await ref.delete().catch(() => {}); // nothing was created in Firebase Authentication, so only the reservation is removed
      if (e && (e.code === 'auth/email-already-exists' || e.code === 'auth/uid-already-exists')) throw new HttpError(409, 'conflict', 'An account with this email already exists. Sign in instead.');
      if (e && (e.code === 'auth/invalid-email' || e.code === 'auth/invalid-password')) throw bad('Check your email and password.');
      throw e;
    }
    try { await ref.set({ uid, displayName: cleanName, email: cleanEmail, status: 'active', createdAtMs: now(), createdAt: ts(), updatedAt: ts() }); }
    catch (e) { await undo(); throw e; }
    const identity = { role: 'student', independent: true, name: cleanName, email: cleanEmail };
    res.set('Cache-Control', 'no-store');
    let customToken = null;
    try { customToken = await admin.auth().createCustomToken(uid, identity); } catch (e) { console.warn('[independent] token after sign-up failed', e && e.message); }
    // The account is complete either way. Without a token the app simply asks the student to sign in.
    res.status(201).json({ registered: true, customToken, signInRequired: !customToken, identity: Object.assign({ uid }, identity) });
  }));

  app.post('/independent/student-auth/login', wrap(async (req, res) => {
    const ip = clientIp(req);
    const { email, password } = req.body || {};
    const cleanEmail = text(email, 200).toLowerCase();
    const slow = () => new HttpError(429, 'rate_limited', 'Too many sign-in attempts. Wait a minute and try again.');
    if (hit('indLoginIp', ip, 60)) throw slow();
    if (hit('indLoginAccount', ip + ':' + cleanEmail, 8)) throw slow();
    const fail = () => new HttpError(401, 'auth', 'The email or password is not correct.');
    if (!EMAIL_RE.test(cleanEmail) || typeof password !== 'string' || !password || password.length > 100) throw fail();
    // Shared across instances, so guessing a password is slow no matter how many servers answer.
    if (await H.dhit('indLoginIpD', ip, 200, 60000) || await H.dhit('indLoginEmailD', cleanEmail, 15, 600000)) throw H.limitedError('Too many sign-in attempts. Wait a few minutes and try again.', 120);
    const apiKey = firebaseKey();
    if (!apiKey) throw new HttpError(503, 'not_configured', 'Sign-in is not configured on the homework service yet.');
    let verified;
    try {
      const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + encodeURIComponent(apiKey), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: cleanEmail, password, returnSecureToken: true })
      });
      verified = await r.json();
      if (!r.ok || !verified.localId) throw fail();
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(503, 'server', 'Sign-in could not reach Firebase Authentication. Try again.');
    }
    const uid = verified.localId;
    let profile = await studentRef(uid).get();
    if (!profile.exists || (profile.data() || {}).status === 'creating') {
      // The password is correct but the profile is missing or unfinished (a sign-up that stopped half way).
      // Finish it, unless this sign-in already belongs to a teacher or a school user.
      const kind = await accountKind(uid);
      const school = await db().doc(`users/${uid}`).get();
      if (kind === 'teacher' || school.exists) throw new HttpError(403, 'forbidden', 'This email belongs to a teacher account. Students use a separate account.');
      const display = text(verified.displayName || cleanEmail.split('@')[0], 80) || 'Student';
      await studentRef(uid).set({ uid, displayName: display, email: cleanEmail, status: 'active', createdAtMs: now(), createdAt: ts(), updatedAt: ts() });
      profile = await studentRef(uid).get();
    }
    const p = profile.data();
    const identity = { role: 'student', independent: true, name: p.displayName, email: p.email };
    const customToken = await admin.auth().createCustomToken(uid, identity);
    res.set('Cache-Control', 'no-store');
    res.json({ customToken, identity: Object.assign({ uid }, identity) });
  }));

  // Password reset by email. The answer is always the same, so this cannot be used to find out who has an account.
  app.post('/independent/student-auth/reset', wrap(async (req, res) => {
    const ip = clientIp(req);
    const cleanEmail = text((req.body || {}).email, 200).toLowerCase();
    if (hit('indResetIp', ip, 10, 600000) || await H.dhit('indResetIpD', ip, 20, 3600000) || await H.dhit('indResetEmail', cleanEmail || 'none', 3, 3600000)) {
      throw H.limitedError('Too many reset requests. Try again later.', 600);
    }
    const apiKey = firebaseKey();
    if (EMAIL_RE.test(cleanEmail) && apiKey) {
      try {
        await fetch('https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=' + encodeURIComponent(apiKey), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestType: 'PASSWORD_RESET', email: cleanEmail })
        });
      } catch (e) { /* the answer below does not depend on it */ }
    }
    res.json({ sent: true, message: 'If that email has an account, a reset link is on its way.' });
  }));

  // ───────────────────────────── Student: joining ───────────────────────────
  async function resolveCode(code) {
    if (!CODE_RE.test(code)) return null;
    const c = await codeRef(code).get();
    if (!c.exists || c.data().status !== 'active') return null;
    const t = await teacherRef(c.data().teacherUid).get();
    if (!t.exists) return null;
    const teacher = t.data();
    if (teacher.status !== 'active' || teacher.joiningEnabled === false || teacher.joiningCode !== code) return null;
    return teacher;
  }
  const NOT_VALID = 'That joining code is not valid, or the teacher is not accepting students right now.';
  const guessGuard = async (uid, ip) => {
    // Codes are short enough to be typed, so guessing is slowed per account and per connection, across all instances.
    if (hit('indCodeTry', uid, 12) || hit('indCodeTryIp', ip, 60) || hit('indCodeHour', uid, 40, 3600000)
      || await H.dhit('indCodeTryD', uid, 40, 3600000) || await H.dhit('indCodeTryIpD', ip, 1000, 3600000)) {
      throw new HttpError(429, 'rate_limited', 'Too many code attempts. Wait a few minutes and try again.');
    }
  };

  // Shows who the code belongs to. No uid, email or phone is returned.
  app.post('/independent/join/lookup', requireAccount, wrap(async (req, res) => {
    await requireStudent(req);
    await guessGuard(req.account.uid, clientIp(req));
    const code = normalizeCode((req.body || {}).code);
    const teacher = await resolveCode(code);
    if (!teacher) throw new HttpError(404, 'not_found', NOT_VALID);
    const classes = await db().collection(`independentTeachers/${teacher.uid}/classes`).limit(100).get();
    res.set('Cache-Control', 'no-store');
    res.json({
      teacher: { displayName: teacher.displayName, subjects: teacher.subjects || [], description: teacher.description || '', headline: `Independent ${(teacher.subjects || [])[0] || 'Teacher'} teacher` },
      joinPolicy: teacher.joinPolicy === 'auto' ? 'auto' : 'approval',
      classes: classes.docs.filter((d) => d.data().status === 'active').map((d) => ({ id: d.id, name: d.data().name, subject: d.data().subject || '', gradeLevel: d.data().gradeLevel || '' }))
        .sort((a, b) => a.name.localeCompare(b.name))
    });
  }));

  app.post('/independent/join/request', requireAccount, wrap(async (req, res) => {
    const student = await requireStudent(req);
    await guessGuard(req.account.uid, clientIp(req));
    const code = normalizeCode((req.body || {}).code);
    const classId = String((req.body || {}).classId || '');
    if (!CLASS_ID_RE.test(classId)) throw bad('Choose a class.');
    const teacher = await resolveCode(code);
    if (!teacher) throw new HttpError(404, 'not_found', NOT_VALID);
    // Limits that keep one account (or one teacher) from growing without bound. Someone already a member is never blocked.
    const already = await memberRef(teacher.uid, req.account.uid).get();
    if (!already.exists) {
      const [theirTeachers, theirStudents] = await Promise.all([
        db().collection(`independentStudents/${req.account.uid}/memberships`).count().get(),
        db().collection(`independentTeachers/${teacher.uid}/students`).count().get()
      ]);
      if (theirTeachers.data().count >= MAX_TEACHERS_PER_STUDENT) throw new HttpError(409, 'conflict', `You can follow up to ${MAX_TEACHERS_PER_STUDENT} teachers. Leave one first.`);
      if (theirStudents.data().count >= MAX_STUDENTS_PER_TEACHER) throw new HttpError(409, 'conflict', 'This teacher is not taking more students right now.');
    }
    const auto = teacher.joinPolicy === 'auto';
    const out = await changeMembership({
      teacherUid: teacher.uid, studentUid: req.account.uid, classId, to: auto ? 'active' : 'pending',
      allowedFrom: [null, 'rejected', 'revoked', 'pending'], actor: 'student', studentName: student.displayName, studentEmail: student.email,
      notify: { recipient: teacher.uid, type: 'independent_join_request', key: 'request', title: auto ? 'A student joined your class' : 'New join request',
        message: `${student.displayName} ${auto ? 'joined' : 'asked to join'} one of your classes.` }
    });
    res.status(201).json({ status: out.status, joinPolicy: auto ? 'auto' : 'approval' });
  }));

  app.get('/independent/student/memberships', requireAccount, rateLimit('indMemberships', 60), wrap(async (req, res) => {
    await requireStudent(req);
    const snap = await db().collection(`independentStudents/${req.account.uid}/memberships`).limit(50).get();
    res.set('Cache-Control', 'no-store');
    res.json({
      memberships: snap.docs.map((d) => {
        const x = d.data();
        return {
          workspaceId: x.workspaceId, teacherName: x.teacherName, subjects: x.subjects || [],
          classes: Object.keys(x.classes || {}).map((id) => ({ id, name: x.classes[id].name, status: x.classes[id].status }))
        };
      })
    });
  }));

  app.post('/independent/student/leave', requireAccount, rateLimit('indLeave', 20), wrap(async (req, res) => {
    await requireStudent(req);
    const { workspaceId, classId } = req.body || {};
    const m = /^ind:([A-Za-z0-9_-]{6,128})$/.exec(String(workspaceId || ''));
    if (!m || !CLASS_ID_RE.test(String(classId || ''))) throw bad('Invalid class.');
    const out = await changeMembership({ teacherUid: m[1], studentUid: req.account.uid, classId, to: 'revoked', allowedFrom: ['active', 'pending'], actor: 'student' });
    res.json({ ok: true, status: out.status });
  }));

  // ───────────────────────────── Workspace identity for the homework routes ─
  // Called by requireUser when a request carries X-TM-Workspace. The result is built only from stored
  // records; nothing in the request body or the header is trusted beyond selecting which record to check.
  async function resolveWorkspace(decoded, workspaceHeader, classHeader) {
    const m = /^ind:([A-Za-z0-9_-]{6,128})$/.exec(workspaceHeader);
    if (!m) throw new HttpError(400, 'invalid', 'The workspace is not valid.');
    const teacherUid = m[1];
    const tSnap = await teacherRef(teacherUid).get();
    if (!tSnap.exists || tSnap.data().status !== 'active') throw new HttpError(403, 'forbidden', 'This teacher workspace is not available.');
    const t = tSnap.data();
    const base = { uid: decoded.uid, schoolId: PREFIX + teacherUid, accountStatus: 'active', officialStudentId: '', independent: true };
    if (decoded.uid === teacherUid) {
      return Object.assign(base, { role: 'teacher', studentId: '', classId: '', className: '', name: String(t.displayName || '').slice(0, 100) });
    }
    const mSnap = await memberRef(teacherUid, decoded.uid).get();
    const member = mSnap.exists ? mSnap.data() : null;
    const activeIds = member && Array.isArray(member.classIds) ? member.classIds : [];
    if (!activeIds.length) throw new HttpError(403, 'forbidden', 'You are not an active member of this teacher\'s classes.');
    const classId = classHeader || activeIds[0];
    if (!activeIds.includes(classId)) throw new HttpError(403, 'forbidden', 'You are not an active member of that class.');
    const cSnap = await classRef(teacherUid, classId).get();
    if (!cSnap.exists || cSnap.data().status !== 'active') throw new HttpError(403, 'forbidden', 'That class is not active.');
    const cname = String(cSnap.data().name || '').slice(0, 100);
    // Homework in a workspace is matched on the class name (the picker shows names), which is fixed once created.
    return Object.assign(base, { role: 'student', studentId: decoded.uid, classId: cname, className: cname, name: String(member.displayName || 'Student').slice(0, 100) });
  }

  return { resolveWorkspace, accountKind, describeAccount };
};

module.exports.PREFIX = PREFIX;
module.exports.scopeRoot = scopeRoot;
module.exports.isWorkspaceId = isWorkspaceId;
