/*
 * TeachMate - Academic Year Transition and grade promotion.
 *
 * Every change is made here with the Admin SDK. Nothing is promoted unless an authorised leader approves a
 * prepared plan, and the work runs in small batches that can be stopped and resumed at any time.
 *
 * Data. Everything new lives under the top-level collection `academicTransition`, which no app ever reads or
 * writes directly (Firestore denies it by default), so approvals and history cannot be forged from a browser.
 *   academicTransition/{school}/meta/settings                     calendar and grade progression rules
 *   academicTransition/{school}/operations/{op}                   one promotion run
 *   academicTransition/{school}/operations/{op}/records/{student} one proposal per student
 *   academicTransition/{school}/students/{student}/enrolments/{year}   permanent year-by-year history
 *   academicTransition/{school}/audit/{id}                        append-only history of who did what
 *   academicTransition/{school}/grants/{uid}                      admins the head teacher has authorised
 *
 * The student record stays the one identity: schools/{school}/students/{id}.
 */
'use strict';
const crypto = require('crypto');

const PREPARE_PAGE = 200;
const PROCESS_BATCH = 50;
const LEASE_MS = 90 * 1000;
const MOVING = ['promote', 'repeat', 'complete'];
const BUCKETS = ['promote', 'repeat', 'complete', 'review', 'transferred', 'withdrawn', 'excluded', 'already'];
const YEAR = /^20[0-9]{2}$/;
const DATE = /^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/;
const DOC_ID = /^[A-Za-z0-9_.-]{1,128}$/;

const gradeFromClassId = (classId) => {
  const m = /^(grade[0-9]{1,2}|form[0-9]|ece-level-1|ece-2)(_|$)/.exec(String(classId || '').toLowerCase());
  return m ? m[1] : '';
};
const cleanGrade = (g) => (/^[a-z0-9-]{1,30}$/.test(String(g || '')) ? String(g) : '');
const gradeOfClass = (id, data) => cleanGrade(data && data.gradeId) || gradeFromClassId(id);

module.exports = function mountAcademic(app, deps) {
  const { db, admin, HttpError, requireAccount, rateLimit, wrap, now, invalidateIdentity } = deps;
  const fail = (status, message, code) => new HttpError(status, code || (status === 409 ? 'conflict' : status === 403 ? 'forbidden' : status === 404 ? 'not_found' : 'invalid'), message);
  const stamp = () => admin.firestore.FieldValue.serverTimestamp();
  const iso = () => new Date(now()).toISOString();

  const root = (s) => `academicTransition/${s}`;
  const settingsRef = (s) => db().doc(`${root(s)}/meta/settings`);
  const opRef = (s, id) => db().doc(`${root(s)}/operations/${id}`);
  const recordsRef = (s, id) => db().collection(`${root(s)}/operations/${id}/records`);
  const recordRef = (s, id, sid) => db().doc(`${root(s)}/operations/${id}/records/${sid}`);
  const enrolmentRef = (s, sid, year) => db().doc(`${root(s)}/students/${sid}/enrolments/${year}`);
  const studentsRef = (s) => db().collection(`schools/${s}/students`);
  const studentRef = (s, sid) => db().doc(`schools/${s}/students/${sid}`);
  const classRef = (s, id) => db().doc(`schools/${s}/classes/${id}`);
  const auditDoc = (s) => db().collection(`${root(s)}/audit`).doc();

  const auditData = (who, action, fields) => Object.assign({
    schoolId: who.schoolId, actorUid: who.uid, actorName: who.name, actorRole: who.role, action, at: iso(), atServer: stamp()
  }, fields || {});
  const audit = (who, action, fields) => auditDoc(who.schoolId).set(auditData(who, action, fields));
  const count = async (query) => (await query.count().get()).data().count;

  // ── who may do this ─────────────────────────────────────────────────────────
  // users/{uid} can be edited by its owner, so it is only used to find the school. Authority comes from
  // roles/headteacher (create-only) or from a grant that only this server can write.
  async function identify(uid) {
    const profile = await db().doc(`users/${uid}`).get();
    if (!profile.exists) throw fail(403, 'This account is not linked to a school.');
    const p = profile.data();
    const schoolId = String(p.schoolId || '');
    if (!DOC_ID.test(schoolId) || schoolId === 'pending' || schoolId.startsWith('ind')) throw fail(403, 'This account is not linked to a school.');
    const who = { uid, schoolId, name: String(p.name || p.email || 'School leader').slice(0, 100), role: '' };
    const head = await db().doc(`schools/${schoolId}/roles/headteacher`).get();
    if (head.exists && head.data().uid === uid) who.role = 'headteacher';
    else if (String(p.role || '').toLowerCase() === 'admin' && p.accountStatus === 'active') {
      if ((await db().doc(`${root(schoolId)}/grants/${uid}`).get()).exists) who.role = 'admin';
      else throw fail(403, 'Ask your head teacher to allow you to manage the academic year (Academic Year > Permissions).', 'not_granted');
    } else throw fail(403, 'Only the head teacher or an authorised administrator can manage the academic year.');
    return who;
  }
  const route = (method, path, limit, handler) => app[method]('/academic' + path, requireAccount, rateLimit('academic-' + limit[0], limit[1]), wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await handler(await identify(req.account.uid), req));
  }));
  const READ = ['read', 120]; const WRITE = ['write', 60]; const RUN = ['run', 90];
  const headOnly = (who) => { if (who.role !== 'headteacher') throw fail(403, 'Only the head teacher can change permissions.'); };

  async function settingsOf(schoolId) {
    const s = await settingsRef(schoolId).get();
    return s.exists ? s.data() : null;
  }
  async function classMap(schoolId) {
    const snap = await db().collection(`schools/${schoolId}/classes`).get();
    return new Map(snap.docs.map((d) => [d.id, d.data()]));
  }
  async function currentOperation(schoolId, settings) {
    if (!settings || !settings.operationId) return null;
    const s = await opRef(schoolId, settings.operationId).get();
    return s.exists ? s.data() : null;
  }
  async function loadOperation(who, id) {
    if (!DOC_ID.test(String(id))) throw fail(400, 'That promotion plan is not valid.');
    const s = await opRef(who.schoolId, id).get();
    if (!s.exists) throw fail(404, 'That promotion plan was not found.');
    return s.data();
  }

  // ── overview, counts and reminders ──────────────────────────────────────────
  async function countsFor(schoolId, opId) {
    const col = recordsRef(schoolId, opId);
    const out = { total: await count(col) };
    await Promise.all(BUCKETS.map(async (b) => { out[b] = await count(col.where('bucket', '==', b)); }));
    await Promise.all(['pending', 'done', 'failed'].map(async (p) => { out[p] = await count(col.where('processing', '==', p)); }));
    return out;
  }

  function reminders(settings, op, counts, unassigned) {
    const list = [];
    if (!settings) return ['Set up your academic year to get started.'];
    const today = iso().slice(0, 10);
    const daysTo = (d) => (d ? Math.round((Date.parse(d) - Date.parse(today)) / 86400000) : null);
    const end = daysTo(settings.endDate); const next = daysTo(settings.nextStartDate);
    if (end !== null && end >= 0 && end <= 45) list.push(`The academic year ${settings.currentYear} ends in ${end} day(s).`);
    if (end !== null && end < 0) list.push(`The academic year ${settings.currentYear} has ended. Nothing moves until you approve it.`);
    if (!op && settings.preparationDate && today >= settings.preparationDate) list.push('Grade promotion preparation is now available.');
    if (op && op.status === 'ready') {
      list.push('The promotion plan is ready for review and has not been approved.');
      if (settings.reviewDeadline && today > settings.reviewDeadline) list.push('The review deadline has passed.');
    }
    if (counts && counts.review) list.push(`${counts.review} student(s) still need a decision.`);
    if (counts && counts.failed) list.push(`${counts.failed} transfer(s) failed and need attention.`);
    if (counts && op && op.status !== 'ready' && counts.pending) list.push(`${counts.pending} approved transfer(s) are still waiting. Open Promotion and press Continue.`);
    if (next !== null && next >= 0 && next <= 30) list.push(`The new academic year begins in ${next} day(s).`);
    if (unassigned) list.push(`${unassigned} student(s) are not yet assigned to a stream.`);
    return list;
  }

  route('get', '/status', READ, async (who) => {
    const settings = await settingsOf(who.schoolId);
    const operation = await currentOperation(who.schoolId, settings);
    const counts = operation ? await countsFor(who.schoolId, operation.id) : null;
    const unassigned = await count(studentsRef(who.schoolId).where('streamStatus', '==', 'unassigned'));
    const classes = [...(await classMap(who.schoolId))].map(([id, c]) => ({ id, name: c.name || c.displayName || id, gradeId: gradeOfClass(id, c), stream: c.stream || '' }));
    const outdated = !!operation && operation.status === 'ready' && (!!operation.stale || operation.rulesVersion !== settings.rulesVersion);
    return { outdated, role: who.role, settings, operation, counts, unassigned, classes, reminders: reminders(settings, operation, counts, unassigned) };
  });

  // ── settings ────────────────────────────────────────────────────────────────
  route('put', '/settings', WRITE, async (who, req) => {
    const b = req.body || {};
    const before = await settingsOf(who.schoolId);
    const s = {};
    s.currentYear = String(b.currentYear || ''); s.nextYear = String(b.nextYear || '');
    if (!YEAR.test(s.currentYear) || !YEAR.test(s.nextYear) || Number(s.nextYear) <= Number(s.currentYear)) throw fail(400, 'Enter the current year and a later next year, for example 2026 and 2027.');
    for (const f of ['startDate', 'endDate', 'preparationDate', 'reviewDeadline', 'nextStartDate']) {
      s[f] = String(b[f] || '');
      if (s[f] && !DATE.test(s[f])) throw fail(400, 'One of the dates is not valid.');
    }
    if (s.startDate && s.endDate && s.endDate <= s.startDate) throw fail(400, 'The year must end after it starts.');
    const rules = {};
    for (const [from, to] of Object.entries(b.rules || {}).slice(0, 40)) {
      if (!to) continue;
      if (!/^[a-z0-9-]{1,30}$/.test(from) || !/^[a-z0-9-]{1,30}$/.test(to)) throw fail(400, 'A progression rule is not valid.');
      if (from === to) throw fail(400, 'A grade cannot progress to itself. Mark repeaters individually during review.');
      rules[from] = to;
    }
    s.rules = rules;
    s.rulesVersion = crypto.createHash('sha256').update(JSON.stringify([s.currentYear, s.nextYear, Object.entries(rules).sort()])).digest('hex').slice(0, 16);
    const op = await currentOperation(who.schoolId, before);
    if (op && ['approved', 'processing', 'partially_completed', 'requires_attention'].includes(op.status) && before.rulesVersion !== s.rulesVersion) throw fail(409, 'A promotion is in progress. Finish or cancel it before changing years or rules.');
    s.operationId = before && before.currentYear === s.currentYear && before.nextYear === s.nextYear ? before.operationId || '' : '';
    s.history = (before && before.history) || [];
    s.updatedAt = iso(); s.updatedBy = who.uid;
    await settingsRef(who.schoolId).set(s);
    await audit(who, !before || before.rulesVersion !== s.rulesVersion ? 'settings_and_rules_changed' : 'settings_changed', {
      previousValues: before ? { currentYear: before.currentYear, nextYear: before.nextYear, rules: before.rules } : null,
      newValues: { currentYear: s.currentYear, nextYear: s.nextYear, rules }
    });
    return { settings: s };
  });

  // ── preparing the plan ──────────────────────────────────────────────────────
  route('post', '/operations', WRITE, async (who) => {
    const settings = await settingsOf(who.schoolId);
    if (!settings) throw fail(409, 'Set up the academic year first.');
    if (!Object.keys(settings.rules).length) throw fail(409, 'Add your grade progression rules first.');
    const id = await db().runTransaction(async (tx) => {
      const s = (await tx.get(settingsRef(who.schoolId))).data();
      const old = s.operationId ? (await tx.get(opRef(who.schoolId, s.operationId))).data() : null;
      if (old && ['approved', 'processing', 'partially_completed', 'requires_attention'].includes(old.status)) throw fail(409, 'A promotion is already in progress.');
      if (old && old.status === 'completed') throw fail(409, 'This promotion is already complete. Start the new academic year next.');
      if (old && ['preparing', 'ready'].includes(old.status) && old.rulesVersion === s.rulesVersion && !old.stale) return old.id;
      const opId = `${s.currentYear}-${s.nextYear}-${crypto.randomBytes(5).toString('hex')}`;
      tx.set(opRef(who.schoolId, opId), {
        id: opId, schoolId: who.schoolId, fromYear: s.currentYear, toYear: s.nextYear, rules: s.rules, rulesVersion: s.rulesVersion,
        status: 'preparing', cursor: '', scanned: 0, version: 1, stale: false, createdAt: iso(), createdBy: who.uid
      });
      tx.update(settingsRef(who.schoolId), { operationId: opId });
      tx.set(auditDoc(who.schoolId), auditData(who, 'plan_started', { operationId: opId }));
      return opId;
    });
    return { operation: await loadOperation(who, id) };
  });

  const fingerprint = (st) => [st.classId || st.class || '', String(st.status || 'active'), st.academicYear || ''].join('|');
  const searchTerms = (name, officialId) => {
    const set = new Set();
    for (const word of `${name} ${officialId}`.toLowerCase().split(/\s+/).filter(Boolean)) for (let i = 1; i <= Math.min(word.length, 20); i++) set.add(word.slice(0, i));
    return [...set].slice(0, 200);
  };

  function propose(sid, st, classes, op) {
    const classId = String(st.classId || st.class || '');
    const cls = classes.get(classId);
    const status = String(st.status || 'active').toLowerCase();
    const gradeId = (cls && gradeOfClass(classId, cls)) || cleanGrade(st.gradeId) || gradeFromClassId(classId);
    const name = String(st.name || st.fullName || `${st.firstName || ''} ${st.lastName || ''}`.trim() || 'Unnamed student').slice(0, 120);
    const officialId = String(st.studentId || sid).slice(0, 80);
    const warnings = [];
    let category = 'review'; let toGradeId = '';
    if (st.academicYear && String(st.academicYear) >= op.toYear) category = 'already';
    else if (status === 'completed' || status === 'graduated') category = 'already';
    else if (status === 'transferred') { category = 'transferred'; warnings.push('Marked as transferred. Confirm where this student belongs.'); }
    else if (status === 'withdrawn') category = 'withdrawn';
    else if (status !== 'active') warnings.push(`Status is "${status}". Decide whether this student continues.`);
    else if (st.streamStatus === 'unassigned' && !classId && gradeId) warnings.push('Not assigned to a stream. Confirm the grade.');
    else if (!classId) warnings.push('No class is recorded for this student.');
    else if (!cls) warnings.push('The class on this record no longer exists.');
    else if (!gradeId) warnings.push('The grade of this class is unknown.');
    else if (!op.rules[gradeId]) warnings.push('There is no progression rule for this grade.');
    else if (op.rules[gradeId] === 'complete') category = 'complete';
    else { category = 'promote'; toGradeId = op.rules[gradeId]; }
    return {
      studentId: sid, officialId, name, terms: searchTerms(name, officialId),
      fromClassId: classId, fromClassName: String((cls && (cls.name || cls.displayName)) || st.className || classId), fromGradeId: gradeId,
      fromStatus: status, fingerprint: fingerprint(st), category, bucket: category, toGradeId,
      processing: MOVING.includes(category) ? 'pending' : 'none', warnings, error: '', decidedBy: ''
    };
  }

  route('post', '/operations/:id/prepare', RUN, async (who, req) => {
    const op = await loadOperation(who, req.params.id);
    if (op.status !== 'preparing') return { done: true, operation: op };
    const classes = await classMap(who.schoolId);
    let query = studentsRef(who.schoolId).orderBy('__name__');
    if (op.cursor) query = query.startAfter(await studentRef(who.schoolId, op.cursor).get());
    const page = await query.limit(PREPARE_PAGE).get();
    const done = page.docs.length < PREPARE_PAGE;
    const patch = { cursor: page.docs.length ? page.docs[page.docs.length - 1].id : op.cursor, scanned: (op.scanned || 0) + page.docs.length, status: done ? 'ready' : 'preparing', lastActivityAt: iso() };
    await db().runTransaction(async (tx) => {
      const live = (await tx.get(opRef(who.schoolId, op.id))).data();
      if (live.status !== 'preparing' || live.cursor !== op.cursor) return; // another call already did this page
      page.docs.forEach((d) => tx.set(recordRef(who.schoolId, op.id, d.id), propose(d.id, d.data(), classes, op)));
      tx.update(opRef(who.schoolId, op.id), patch);
      if (done) tx.set(auditDoc(who.schoolId), auditData(who, 'plan_generated', { operationId: op.id, newValues: { students: patch.scanned } }));
    });
    return { done, operation: await loadOperation(who, op.id) };
  });

  // ── review ──────────────────────────────────────────────────────────────────
  const view = (d) => { const r = Object.assign({}, d.data()); delete r.terms; delete r.fingerprint; return r; };
  route('get', '/operations/:id/records', READ, async (who, req) => {
    const op = await loadOperation(who, req.params.id);
    const q = String(req.query.q || '').trim().toLowerCase().split(/\s+/)[0].slice(0, 20);
    let query = recordsRef(who.schoolId, op.id);
    if (q) query = query.where('terms', 'array-contains', q);
    if (BUCKETS.includes(req.query.bucket)) query = query.where('bucket', '==', req.query.bucket);
    if (['pending', 'done', 'failed'].includes(req.query.processing)) query = query.where('processing', '==', req.query.processing);
    if (req.query.grade) query = query.where('fromGradeId', '==', String(req.query.grade));
    query = query.orderBy('__name__');
    if (req.query.cursor && DOC_ID.test(req.query.cursor)) query = query.startAfter(await recordRef(who.schoolId, op.id, req.query.cursor).get());
    const snap = await query.limit(101).get();
    const page = snap.docs.slice(0, 100);
    return { records: page.map(view), next: snap.docs.length > 100 ? page[99].id : null };
  });

  // A decision is always a person's explicit choice. Before approval any record can change; afterwards only a
  // failed one, which re-reads the student as they are now.
  route('post', '/operations/:id/decisions', WRITE, async (who, req) => {
    const b = req.body || {};
    const ids = Array.isArray(b.studentIds) ? [...new Set(b.studentIds.map(String))] : [];
    if (!ids.length || ids.length > 100 || ids.some((x) => !DOC_ID.test(x))) throw fail(400, 'Select between 1 and 100 students.');
    const decision = String(b.decision || '');
    if (!['promote', 'repeat', 'complete', 'exclude', 'withdrawn', 'transferred'].includes(decision)) throw fail(400, 'Choose a valid decision.');
    const op = await loadOperation(who, req.params.id);
    const classes = await classMap(who.schoolId);
    const grades = new Set([...classes].map(([id, c]) => gradeOfClass(id, c)).concat(Object.keys(op.rules), Object.values(op.rules)));
    const special = String(b.toGradeId || '');
    if (special && (special === 'complete' || !grades.has(special))) throw fail(400, 'That destination grade is not one your school offers.');
    const results = [];
    for (const sid of ids) {
      try {
        await db().runTransaction(async (tx) => {
          const liveOp = (await tx.get(opRef(who.schoolId, op.id))).data();
          const rSnap = await tx.get(recordRef(who.schoolId, op.id, sid));
          const sSnap = await tx.get(studentRef(who.schoolId, sid));
          if (!rSnap.exists || !sSnap.exists) throw fail(404, 'Student not found in this plan.');
          const r = rSnap.data();
          const after = liveOp.status !== 'ready';
          if (after && !(r.processing === 'failed' && ['approved', 'processing', 'partially_completed', 'requires_attention'].includes(liveOp.status))) throw fail(409, 'This plan can no longer be changed for this student.');
          if (r.category === 'already') throw fail(409, 'This student has already been moved to the new year.');
          let gradeId = r.fromGradeId; let classId = r.fromClassId; let status = r.fromStatus; let print = r.fingerprint;
          if (after) {
            const st = sSnap.data();
            classId = String(st.classId || st.class || ''); status = String(st.status || 'active').toLowerCase();
            gradeId = gradeOfClass(classId, classes.get(classId)) || cleanGrade(st.gradeId) || r.fromGradeId;
            print = fingerprint(st);
          }
          const patch = { fromGradeId: gradeId, fromClassId: classId, fromStatus: status, fingerprint: print, decidedBy: who.uid, decidedAt: iso(), error: '', warnings: [] };
          if (decision === 'exclude') Object.assign(patch, { bucket: 'excluded', processing: 'none' });
          else if (decision === 'withdrawn' || decision === 'transferred') Object.assign(patch, { category: decision, bucket: decision, toGradeId: '', processing: 'none' });
          else {
            if (!gradeId) throw fail(409, `${r.name}: give this student a class first, so their current grade is known.`);
            let to = '';
            if (decision === 'repeat') to = gradeId;
            if (decision === 'promote') {
              to = special || liveOp.rules[gradeId] || '';
              if (!to || to === 'complete') throw fail(409, `${r.name}: there is no next grade for this student. Choose a destination grade or mark them as completing.`);
            }
            Object.assign(patch, { category: decision, bucket: decision, toGradeId: to, processing: 'pending' });
          }
          tx.update(recordRef(who.schoolId, op.id, sid), patch);
          tx.update(opRef(who.schoolId, op.id), { version: (liveOp.version || 1) + 1 });
          tx.set(auditDoc(who.schoolId), auditData(who, after ? 'failed_record_retried' : 'decision_changed', {
            operationId: op.id, studentId: sid, studentName: r.name,
            previousValues: { decision: r.bucket, toGradeId: r.toGradeId }, newValues: { decision, toGradeId: patch.toGradeId || '' }
          }));
        });
        results.push({ studentId: sid, ok: true });
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        results.push({ studentId: sid, ok: false, error: e.message });
      }
    }
    return { results };
  });

  // ── approval ────────────────────────────────────────────────────────────────
  route('post', '/operations/:id/approve', WRITE, async (who, req) => {
    const b = req.body || {};
    const op = await loadOperation(who, req.params.id);
    if (['approved', 'processing', 'partially_completed', 'completed', 'requires_attention'].includes(op.status)) return { operation: op, alreadyApproved: true };
    if (op.status !== 'ready') throw fail(409, 'This plan is not ready for approval.');
    const settings = await settingsOf(who.schoolId);
    if (settings.operationId !== op.id || settings.rulesVersion !== op.rulesVersion || settings.currentYear !== op.fromYear) throw fail(409, 'Your years or progression rules changed after this plan was made. Prepare a new plan.');
    if (await count(studentsRef(who.schoolId)) !== op.scanned) {
      await opRef(who.schoolId, op.id).update({ stale: true });
      throw fail(409, 'Students were added or removed after this plan was made. Prepare a new plan so nobody is missed.');
    }
    const c = await countsFor(who.schoolId, op.id);
    if (Number(b.version) !== op.version) throw fail(409, 'A decision changed since you loaded this plan. Check it and approve again.');
    const seen = b.expect || {};
    if (['promote', 'repeat', 'complete', 'review', 'excluded'].some((k) => Number(seen[k]) !== c[k])) throw fail(409, 'The plan changed while you were looking at it. Check the new totals and approve again.');
    if (c.review && b.leaveUnresolved !== true) throw fail(409, `${c.review} student(s) still need a decision. Resolve them, or confirm that they will be left where they are.`);
    if (!c.pending) throw fail(409, 'There are no students to move.');
    const classes = await classMap(who.schoolId);
    const offered = new Set([...classes].map(([id, x]) => gradeOfClass(id, x)).concat(Object.keys(op.rules), Object.values(op.rules)));
    for (const [from, to] of Object.entries(op.rules)) if (to !== 'complete' && !offered.has(to)) throw fail(409, `The rule for ${from} points to a grade that does not exist.`);
    await db().runTransaction(async (tx) => {
      const live = (await tx.get(opRef(who.schoolId, op.id))).data();
      if (live.status !== 'ready') return; // someone else approved it first
      if (live.version !== op.version) throw fail(409, 'A decision changed while you were approving. Review the plan again.');
      tx.update(opRef(who.schoolId, op.id), { status: 'approved', approvedAt: iso(), approvedBy: who.uid, approvedByName: who.name, approvedTotals: c });
      tx.set(auditDoc(who.schoolId), auditData(who, 'promotion_approved', { operationId: op.id, newValues: c }));
    });
    return { operation: await loadOperation(who, op.id) };
  });

  // ── execution ───────────────────────────────────────────────────────────────
  async function transfer(who, op, sid) {
    await db().runTransaction(async (tx) => {
      const rSnap = await tx.get(recordRef(who.schoolId, op.id, sid));
      const r = rSnap.data();
      if (!r || r.processing !== 'pending') return;
      const liveOp = (await tx.get(opRef(who.schoolId, op.id))).data();
      if (liveOp.status === 'cancelled') return;
      const sSnap = await tx.get(studentRef(who.schoolId, sid));
      const newRef = enrolmentRef(who.schoolId, sid, op.toYear);
      const oldRef = enrolmentRef(who.schoolId, sid, op.fromYear);
      const newSnap = await tx.get(newRef);
      const oldSnap = await tx.get(oldRef);
      const feeSnap = await tx.get(db().doc(`schools/${who.schoolId}/fees/${sid}`));
      if (!sSnap.exists) throw fail(409, 'This student record no longer exists.');
      const st = sSnap.data();
      if (newSnap.exists) {
        if (newSnap.data().sourceOperationId !== op.id) throw fail(409, `This student already has a ${op.toYear} enrolment from elsewhere. Review the student record.`);
        tx.update(recordRef(who.schoolId, op.id, sid), { processing: 'done', error: '' });
        return;
      }
      if (fingerprint(st) !== r.fingerprint) throw fail(409, "The student's enrolment changed after the plan was made. Review this student and choose again.");
      const completing = r.category === 'complete';
      const old = {
        studentId: sid, schoolId: who.schoolId, academicYear: op.fromYear, gradeId: r.fromGradeId,
        classId: r.fromClassId, className: r.fromClassName, enrolmentStatus: completing ? 'completed' : r.category === 'repeat' ? 'repeated' : 'promoted',
        closedByOperationId: op.id, closedAt: iso(), feesSnapshot: feeSnap.exists ? JSON.parse(JSON.stringify(feeSnap.data())) : null
      };
      // The final placement of the closing year (streams may have changed since it opened).
      if (oldSnap.exists) tx.update(oldRef, { gradeId: old.gradeId, classId: old.classId, className: old.className, enrolmentStatus: old.enrolmentStatus, closedByOperationId: op.id, closedAt: old.closedAt, feesSnapshot: old.feesSnapshot });
      else tx.create(oldRef, old);
      tx.create(newRef, {
        studentId: sid, schoolId: who.schoolId, academicYear: op.toYear, gradeId: completing ? '' : r.toGradeId, classId: '', className: '',
        streamStatus: completing ? 'none' : 'unassigned', enrolmentStatus: completing ? 'completed' : 'active',
        sourceOperationId: op.id, createdAt: iso(), createdBy: who.uid, streamHistory: []
      });
      const change = { academicYear: op.toYear, classId: '', className: '', previousClassId: r.fromClassId, yearStartedAt: iso(), updatedAt: iso() };
      if (completing) Object.assign(change, { status: 'completed', streamStatus: 'none', gradeId: r.fromGradeId, completedAt: iso() });
      else Object.assign(change, { gradeId: r.toGradeId, streamStatus: 'unassigned' });
      tx.update(studentRef(who.schoolId, sid), change);
      tx.update(recordRef(who.schoolId, op.id, sid), { processing: 'done', error: '', processedAt: iso() });
      tx.set(auditDoc(who.schoolId), auditData(who, completing ? 'student_completed' : r.category === 'repeat' ? 'student_repeated' : 'student_promoted', {
        operationId: op.id, studentId: sid, studentName: r.name,
        previousValues: { year: op.fromYear, gradeId: r.fromGradeId, classId: r.fromClassId }, newValues: { year: op.toYear, gradeId: change.gradeId }
      }));
    });
  }

  async function settle(who, opId) {
    const c = await countsFor(who.schoolId, opId);
    await db().runTransaction(async (tx) => {
      const live = (await tx.get(opRef(who.schoolId, opId))).data();
      if (live.status === 'cancelled') return;
      const status = c.pending ? 'processing' : c.failed ? (c.done ? 'partially_completed' : 'requires_attention') : 'completed';
      const patch = { status, lastActivityAt: iso(), leaseBy: '', leaseUntil: 0 };
      if (status === 'completed' && !live.completedAt) {
        patch.completedAt = iso();
        tx.set(auditDoc(who.schoolId), auditData(who, 'promotion_completed', { operationId: opId, newValues: { transferred: c.done } }));
      }
      tx.update(opRef(who.schoolId, opId), patch);
    });
    return c;
  }

  route('post', '/operations/:id/process', RUN, async (who, req) => {
    const op = await loadOperation(who, req.params.id);
    if (!['approved', 'processing', 'partially_completed', 'requires_attention', 'completed'].includes(op.status)) throw fail(409, 'Approve the plan before moving students.');
    if (op.status === 'completed') return { operation: op, counts: await countsFor(who.schoolId, op.id), done: true };
    const lease = crypto.randomBytes(8).toString('hex');
    await db().runTransaction(async (tx) => {
      const live = (await tx.get(opRef(who.schoolId, op.id))).data();
      if (['cancelled', 'completed'].includes(live.status)) throw fail(409, `This promotion is ${live.status}.`);
      if (live.leaseUntil > now()) throw fail(409, 'This promotion is being processed by another screen. Wait a minute, then press Continue.', 'busy');
      tx.update(opRef(who.schoolId, op.id), { leaseBy: lease, leaseUntil: now() + LEASE_MS, status: 'processing', lastActivityAt: iso() });
      if (live.status === 'approved') tx.set(auditDoc(who.schoolId), auditData(who, 'execution_started', { operationId: op.id }));
    });
    const batch = await recordsRef(who.schoolId, op.id).where('processing', '==', 'pending').limit(PROCESS_BATCH).get();
    for (const d of batch.docs) {
      try { await transfer(who, op, d.id); }
      catch (e) {
        // A failed student is recorded and the rest carry on.
        const message = e instanceof HttpError ? e.message : 'The database could not save this transfer. Retry it.';
        await db().runTransaction(async (tx) => {
          const r = (await tx.get(d.ref)).data();
          if (!r || r.processing !== 'pending') return;
          tx.update(d.ref, { processing: 'failed', error: message });
          tx.set(auditDoc(who.schoolId), auditData(who, 'transfer_failed', { operationId: op.id, studentId: d.id, studentName: r.name, newValues: { reason: message } }));
        });
      }
    }
    const counts = await settle(who, op.id);
    return { operation: await loadOperation(who, op.id), counts, done: !counts.pending };
  });

  route('post', '/operations/:id/retry', WRITE, async (who, req) => {
    const op = await loadOperation(who, req.params.id);
    if (!['processing', 'partially_completed', 'requires_attention'].includes(op.status)) throw fail(409, 'There is nothing to retry.');
    const failed = await recordsRef(who.schoolId, op.id).where('processing', '==', 'failed').limit(200).get();
    if (failed.docs.length) {
      const batch = db().batch();
      failed.docs.forEach((d) => batch.update(d.ref, { processing: 'pending', error: '' }));
      await batch.commit();
      await db().runTransaction(async (tx) => {
        const live = (await tx.get(opRef(who.schoolId, op.id))).data();
        if (live.status !== 'cancelled') tx.update(opRef(who.schoolId, op.id), { status: 'processing' });
      });
      await audit(who, 'failed_transfers_queued_again', { operationId: op.id, newValues: { students: failed.docs.map((d) => d.id) } });
    }
    return { queued: failed.docs.length };
  });

  route('post', '/operations/:id/cancel', WRITE, async (who, req) => {
    const op = await loadOperation(who, req.params.id);
    await db().runTransaction(async (tx) => {
      const live = (await tx.get(opRef(who.schoolId, op.id))).data();
      if (['completed', 'cancelled'].includes(live.status)) throw fail(409, 'This promotion can no longer be cancelled.');
      tx.update(opRef(who.schoolId, op.id), { status: 'cancelled', cancelledAt: iso(), cancelledBy: who.uid });
      tx.set(auditDoc(who.schoolId), auditData(who, 'promotion_cancelled', { operationId: op.id }));
    });
    return { operation: await loadOperation(who, op.id) };
  });

  // ── unassigned students and stream assignment ───────────────────────────────
  route('get', '/students', READ, async (who, req) => {
    const state = req.query.state === 'assigned' ? 'assigned' : 'unassigned';
    let query = studentsRef(who.schoolId).where('streamStatus', '==', state);
    if (req.query.grade) query = query.where('gradeId', '==', String(req.query.grade));
    query = query.orderBy('__name__');
    if (req.query.cursor && DOC_ID.test(req.query.cursor)) query = query.startAfter(await studentRef(who.schoolId, req.query.cursor).get());
    const snap = await query.limit(201).get();
    const page = snap.docs.slice(0, 200);
    return {
      students: page.map((d) => { const s = d.data(); return { id: d.id, officialId: s.studentId || d.id, name: s.name || '', academicYear: s.academicYear || '', gradeId: s.gradeId || '', previousClassId: s.previousClassId || '', classId: s.classId || '' }; }),
      next: snap.docs.length > 200 ? page[199].id : null,
      assigned: await count(studentsRef(who.schoolId).where('streamStatus', '==', 'assigned')),
      unassigned: await count(studentsRef(who.schoolId).where('streamStatus', '==', 'unassigned'))
    };
  });

  route('post', '/assign', WRITE, async (who, req) => {
    const b = req.body || {};
    const ids = Array.isArray(b.studentIds) ? [...new Set(b.studentIds.map(String))] : [];
    const classId = String(b.classId || '');
    if (!ids.length || ids.length > 100 || ids.some((x) => !DOC_ID.test(x))) throw fail(400, 'Select between 1 and 100 students.');
    if (!classId || classId.includes('/')) throw fail(400, 'Choose a stream.');
    const cSnap = await classRef(who.schoolId, classId).get();
    if (!cSnap.exists) throw fail(404, 'That class does not exist.');
    const gradeId = gradeOfClass(classId, cSnap.data());
    const className = String(cSnap.data().name || cSnap.data().displayName || classId);
    const results = [];
    for (const sid of ids) {
      try {
        await db().runTransaction(async (tx) => {
          const sSnap = await tx.get(studentRef(who.schoolId, sid));
          if (!sSnap.exists) throw fail(404, 'Student not found.');
          const st = sSnap.data();
          const label = st.name || sid;
          if (!['unassigned', 'assigned'].includes(st.streamStatus) || !st.academicYear) throw fail(409, `${label} was not moved by a promotion. Use the normal Transfer screen.`);
          if (String(st.status || 'active') !== 'active') throw fail(409, `${label} is not an active student.`);
          if (st.gradeId !== gradeId) throw fail(409, `${label} cannot join a class in another grade.`);
          const ref = enrolmentRef(who.schoolId, sid, st.academicYear);
          const enrolment = await tx.get(ref);
          const feeRef = db().doc(`schools/${who.schoolId}/fees/${sid}`);
          const fee = await tx.get(feeRef);
          if (!enrolment.exists) throw fail(409, `${label} has no ${st.academicYear} enrolment record.`);
          if (st.classId === classId && st.streamStatus === 'assigned') return;
          tx.update(studentRef(who.schoolId, sid), { classId, className, streamStatus: 'assigned', updatedAt: iso() });
          if (fee.exists) tx.update(feeRef, { classId }); // the new class's fee screen finds the existing payments
          tx.update(ref, { classId, className, streamStatus: 'assigned', streamHistory: (enrolment.data().streamHistory || []).concat({ from: st.classId || '', to: classId, by: who.uid, at: iso() }).slice(-50) });
          tx.set(auditDoc(who.schoolId), auditData(who, 'stream_assigned', { studentId: sid, studentName: label, previousValues: { classId: st.classId || '' }, newValues: { classId, year: st.academicYear } }));
        });
        results.push({ studentId: sid, ok: true });
        await syncStudentLogin(who.schoolId, sid, classId, className);
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        results.push({ studentId: sid, ok: false, error: e.message });
      }
    }
    return { results };
  });

  // Keeps a student's app account pointing at their new class, so they are not locked out until they sign in again.
  async function syncStudentLogin(schoolId, sid, classId, className) {
    const cred = await db().doc(`schools/${schoolId}/studentHomeworkCredentials/${sid}`).get();
    const uid = cred.exists && cred.data().uid;
    if (!uid) return;
    const user = db().doc(`users/${uid}`);
    if ((await user.get()).exists) await user.update({ classId, className });
    if (invalidateIdentity) invalidateIdentity(uid);
  }

  // ── activation, history, audit, permissions ─────────────────────────────────
  route('post', '/activate', WRITE, async (who, req) => {
    const settings = await settingsOf(who.schoolId);
    const op = await currentOperation(who.schoolId, settings);
    if (!op || !['completed', 'partially_completed', 'requires_attention'].includes(op.status)) throw fail(409, 'Finish the promotion before starting the new year.');
    const c = await countsFor(who.schoolId, op.id);
    if (c.pending) throw fail(409, `${c.pending} approved transfer(s) are still waiting.`);
    if ((c.failed || c.review) && (req.body || {}).acceptOutstanding !== true) throw fail(409, `${c.failed} failed and ${c.review} undecided student(s) remain. Resolve them or confirm that you want to continue.`);
    await db().runTransaction(async (tx) => {
      const s = (await tx.get(settingsRef(who.schoolId))).data();
      if (s.currentYear !== op.fromYear) return;
      tx.set(settingsRef(who.schoolId), Object.assign({}, s, {
        currentYear: op.toYear, nextYear: String(Number(op.toYear) + 1), startDate: s.nextStartDate || '', endDate: '', preparationDate: '', reviewDeadline: '', nextStartDate: '', operationId: '',
        rulesVersion: '', history: (s.history || []).concat({ year: op.fromYear, operationId: op.id, activatedNext: iso(), by: who.uid }).slice(-30)
      }));
      tx.set(auditDoc(who.schoolId), auditData(who, 'academic_year_activated', { operationId: op.id, newValues: { year: op.toYear, failed: c.failed, undecided: c.review } }));
    });
    return { settings: await settingsOf(who.schoolId) };
  });

  route('get', '/students/:sid/history', READ, async (who, req) => {
    if (!DOC_ID.test(req.params.sid)) throw fail(400, 'Invalid student.');
    const snap = await db().collection(`${root(who.schoolId)}/students/${req.params.sid}/enrolments`).get();
    return { enrolments: snap.docs.map((d) => d.data()).sort((a, b) => String(b.academicYear).localeCompare(String(a.academicYear))) };
  });

  route('get', '/audit', READ, async (who, req) => {
    let query = db().collection(`${root(who.schoolId)}/audit`).orderBy('at', 'desc');
    if (req.query.cursor && DOC_ID.test(req.query.cursor)) query = query.startAfter(await db().doc(`${root(who.schoolId)}/audit/${req.query.cursor}`).get());
    const snap = await query.limit(101).get();
    const page = snap.docs.slice(0, 100);
    return { entries: page.map((d) => { const e = Object.assign({}, d.data()); delete e.atServer; return e; }), next: snap.docs.length > 100 ? page[99].id : null };
  });

  route('get', '/permissions', READ, async (who) => {
    headOnly(who);
    const users = await db().collection('users').where('schoolId', '==', who.schoolId).where('role', '==', 'admin').get();
    const grants = await db().collection(`${root(who.schoolId)}/grants`).get();
    const granted = new Set(grants.docs.map((d) => d.id));
    const list = users.docs.filter((d) => d.data().accountStatus === 'active').map((d) => ({ uid: d.id, name: d.data().name || '', email: d.data().email || '', allowed: granted.has(d.id) }));
    // Everyone holding a permission is shown, even if their profile no longer lists them here, so it can be removed.
    for (const uid of granted) {
      if (list.some((a) => a.uid === uid)) continue;
      const u = await db().doc(`users/${uid}`).get();
      list.push({ uid, name: (u.exists && u.data().name) || '', email: (u.exists && u.data().email) || uid, allowed: true });
    }
    return { admins: list };
  });

  route('post', '/permissions', WRITE, async (who, req) => {
    headOnly(who);
    const uid = String((req.body || {}).uid || '');
    if (!DOC_ID.test(uid)) throw fail(400, 'Invalid account.');
    const ref = db().doc(`${root(who.schoolId)}/grants/${uid}`);
    if ((req.body || {}).allowed === true) {
      const u = await db().doc(`users/${uid}`).get();
      if (!u.exists || u.data().schoolId !== who.schoolId || u.data().role !== 'admin') throw fail(404, 'That administrator is not in your school.');
      await ref.set({ uid, grantedBy: who.uid, grantedAt: iso() });
    } else await ref.delete();
    await audit(who, (req.body || {}).allowed === true ? 'permission_granted' : 'permission_removed', { newValues: { uid } });
    return { ok: true };
  });
};
module.exports.gradeFromClassId = gradeFromClassId;
