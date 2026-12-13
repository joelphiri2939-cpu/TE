'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server');
const fake = require('./fakeFirestore');

function setup() {
  const f = fake.create(); let clock = Date.parse('2026-12-10T12:00:00Z');
  const S = 'school1', A = 'assign001', ST = 'student0001', ST2 = 'student0002';
  const profile = (o) => Object.assign({ schoolId: S, accountStatus: 'active' }, o);
  f.seed('users/teacher1', profile({ role: 'Teacher', name: 'Mr Banda' }));
  f.seed('users/teacher2', profile({ role: 'Teacher', name: 'Ms Zulu' }));
  f.seed('users/head1', profile({ role: 'headteacher', name: 'Head' }));
  f.seed('users/other1', profile({ role: 'Teacher', schoolId: 'school2' }));
  for (const [uid, rec, off, name] of [['stu1', ST, 'ST001', 'Chisomo Chanda'], ['stu2', ST2, 'ST002', 'Mwila Phiri']]) {
    f.seed('users/' + uid, profile({ role: 'student', studentId: rec, officialStudentId: off, classId: 'Form 4B' }));
    f.seed(`schools/${S}/students/${rec}`, { studentId: off, name, classId: 'Form 4B', status: 'active' });
  }
  f.seed(`schools/${S}/assignments/${A}`, { schoolId: S, teacherId: 'teacher1', status: 'published', revision: 1, className: 'Form 4B', title: 'Human Circulatory System', subject: 'Biology', totalMarks: 10, dueAt: '2027-01-01T00:00:00Z', allowLate: false,
    questions: [{ type: 'short_answer', prompt: 'Explain the heart.' }, { type: 'multiple_choice', prompt: 'Which pumps blood?', options: ['Lung', 'Heart', 'Liver'] }] });
  f.seed(`schools/${S}/teachers/teacher1/assignmentKeys/${A}`, { questions: [{ marks: 5, expectedAnswer: 'It pumps blood', rubric: 'SECRET-RUBRIC' }, { marks: 5, expectedAnswer: 'Heart' }] });
  const app = createApp({ admin: f.admin, storage: {}, allowedOrigin: 'http://test', now: () => clock });
  const server = app.listen(0); const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (uid, method, path, body) => { const r = await fetch(base + path, { method, headers: { Authorization: 'Bearer tok:' + uid, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const submit = (uid, sid = 'submit0001') => call(uid, 'POST', '/homework/submissions', { assignmentId: A, submissionId: sid, assignmentRevision: 1, answers: { 0: 'The heart pumps blood', 1: 1 } });
  const mark = (uid, body, student = ST) => call(uid, 'POST', `/homework/teacher/assignments/${A}/submissions/${student}/mark`, body);
  const detail = (uid, student = ST) => call(uid, 'GET', `/homework/teacher/assignments/${A}/submissions/${student}`);
  return { f, S, A, ST, ST2, call, submit, mark, detail, close: () => { server.closeAllConnections(); server.close(); }, tick: (ms) => { clock += ms; } };
}
const full = { marksByQuestion: { 0: 4, 1: 5 }, feedback: 'Good work', questionFeedback: { 0: 'Mention circulation.' } };

test('submission creates exactly one teacher notification, even with retries and double taps', async () => {
  const t = setup();
  const [a, b] = await Promise.all([t.submit('stu1'), t.submit('stu1')]);
  assert.ok([201].includes(a.status) && [201].includes(b.status));
  const retry = await t.submit('stu1'); assert.equal(retry.status, 201);
  const other = await t.submit('stu1', 'different01'); assert.equal(other.status, 409);
  const list = t.f.list('users/teacher1/notifications/'); assert.equal(list.length, 1);
  const n = t.f.get(list[0]); assert.equal(n.type, 'homework_submission_received'); assert.equal(n.isRead, false); assert.match(n.message, /Chisomo Chanda/);
  assert.equal(t.f.list(`schools/${t.S}/homeworkAudit/`).length >= 1, true);
  const c = await t.call('teacher1', 'GET', '/homework/notifications'); assert.equal(c.body.unreadCount, 1); assert.equal(c.body.notifications.length, 1);
  t.close();
});

test('mark validation is enforced by the backend', async () => {
  const t = setup(); await t.submit('stu1');
  const bads = [{ 0: -1 }, { 0: 6 }, { 0: 'abc' }, { 0: '' }, { 0: null }, { 0: '1e3' }, { 0: Infinity }, { 7: 1 }, { x: 1 }];
  for (const m of bads) { const r = await t.mark('teacher1', { marksByQuestion: m }); assert.equal(r.status, 400, JSON.stringify(m) + ' -> ' + r.status + ' ' + JSON.stringify(r.body)); }
  const over = await t.mark('teacher1', { marksByQuestion: { 0: 6 } }); assert.match(over.body.error, /more than 5/);
  assert.equal((await t.mark('teacher2', full)).status, 403);
  assert.equal((await t.mark('stu1', full)).status, 403);
  assert.equal((await t.mark('other1', full)).status, 404);
  assert.ok(t.f.list(`schools/${t.S}/homeworkAudit/`).some((k) => t.f.get(k).type === 'authorization_failed'));
  t.close();
});

test('saving is private, versioned, and restores; a stale session cannot overwrite', async () => {
  const t = setup(); await t.submit('stu1');
  const s1 = await t.mark('teacher1', { marksByQuestion: { 0: 4 }, feedback: 'wip' });
  assert.equal(s1.status, 200); assert.equal(s1.body.resultStatus, 'in_progress'); assert.equal(s1.body.markVersion, 1); assert.equal(s1.body.feedbackReleased, false);
  const stale = await t.mark('teacher1', { marksByQuestion: { 0: 5 }, expectedVersion: 0 }); assert.equal(stale.status, 409); assert.equal(stale.body.code, 'version_conflict');
  const noVersion = await t.mark('teacher1', { marksByQuestion: { 0: 5 } }); assert.equal(noVersion.status, 409);
  const d = await t.detail('teacher1'); assert.equal(d.body.submission.marksByQuestion['0'], 4); assert.equal(d.body.submission.markVersion, 1);
  const unchanged = await t.mark('teacher1', { marksByQuestion: { 0: 4 }, feedback: 'wip', expectedVersion: 1 }); assert.equal(unchanged.body.unchanged, true); assert.equal(unchanged.body.markVersion, 1);
  const stuList = await t.call('stu1', 'GET', '/homework/submissions'); assert.equal(stuList.body.submissions[0].score, null); assert.equal(stuList.body.submissions[0].feedbackReleased, false);
  assert.equal((await t.call('stu1', 'GET', `/homework/results/${t.A}`)).status, 404);
  assert.equal(t.f.list('users/stu1/notifications/').length, 0);
  t.close();
});

test('release: rejects incomplete, is atomic and idempotent, notifies once, hides teacher-only data', async () => {
  const t = setup(); await t.submit('stu1');
  const inc = await t.mark('teacher1', { marksByQuestion: { 0: 4 }, releaseFeedback: true }); assert.equal(inc.status, 409); assert.equal(inc.body.code, 'incomplete');
  assert.equal((await t.call('stu1', 'GET', `/homework/results/${t.A}`)).status, 404);
  const rid = 'release-req-001';
  const rel = await t.mark('teacher1', Object.assign({ releaseFeedback: true, releaseRequestId: rid }, full)); assert.equal(rel.status, 200, JSON.stringify(rel.body));
  assert.equal(rel.body.resultStatus, 'released'); assert.equal(rel.body.releasedVersion, 1); assert.equal(rel.body.score, 9); assert.equal(rel.body.percentage, 90);
  const replay = await t.mark('teacher1', Object.assign({ releaseFeedback: true, releaseRequestId: rid, expectedVersion: 0 }, full)); assert.equal(replay.status, 200); assert.equal(replay.body.idempotent, true);
  const sameNoId = await t.mark('teacher1', Object.assign({ releaseFeedback: true, expectedVersion: rel.body.markVersion }, full)); assert.equal(sameNoId.body.idempotent, true);
  const notes = t.f.list('users/stu1/notifications/'); assert.equal(notes.length, 1); assert.equal(t.f.get(notes[0]).type, 'homework_marked'); assert.match(t.f.get(notes[0]).message, /9\/10/);
  assert.equal(t.f.list(`schools/${t.S}/students/${t.ST}/homeworkResults/${t.A}/versions/`).length, 1);
  const r = await t.call('stu1', 'GET', `/homework/results/${t.A}`); assert.equal(r.status, 200);
  const res = r.body.result; assert.equal(res.totalAwarded, 9); assert.equal(res.totalPossible, 10); assert.equal(res.questions[1].answerText, 'Heart'); assert.equal(res.questions[0].feedback, 'Mention circulation.'); assert.equal(res.teacherName, 'Mr Banda');
  const raw = JSON.stringify(r.body); assert.ok(!raw.includes('SECRET-RUBRIC')); assert.ok(!raw.includes('It pumps blood')); assert.ok(!raw.includes('markedBy')); assert.ok(!raw.includes('teacher1'));
  const list = await t.call('stu1', 'GET', '/homework/submissions'); assert.equal(list.body.submissions[0].status, 'marked'); assert.equal(list.body.submissions[0].score, 9);
  t.close();
});

test('students cannot reach another student\'s results; other roles blocked from student routes', async () => {
  const t = setup(); await t.submit('stu1');
  await t.mark('teacher1', Object.assign({ releaseFeedback: true }, full));
  assert.equal((await t.call('stu2', 'GET', `/homework/results/${t.A}`)).status, 404);
  assert.equal((await t.call('teacher1', 'GET', `/homework/results/${t.A}`)).status, 403);
  assert.equal((await t.call('stu2', 'GET', `/homework/teacher/assignments/${t.A}/submissions/${t.ST}`)).status, 403);
  t.close();
});

test('editing after release keeps what the student saw; correction needs a reason, versions, audits and notifies again', async () => {
  const t = setup(); await t.submit('stu1');
  const rel = await t.mark('teacher1', Object.assign({ releaseFeedback: true }, full));
  const edit = await t.mark('teacher1', { marksByQuestion: { 0: 5, 1: 5 }, feedback: 'Better', expectedVersion: rel.body.markVersion });
  assert.equal(edit.status, 200); assert.equal(edit.body.feedbackReleased, true); assert.equal(edit.body.hasUnreleasedChanges, true);
  const still = await t.call('stu1', 'GET', `/homework/results/${t.A}`); assert.equal(still.body.result.totalAwarded, 9);
  const listed = await t.call('stu1', 'GET', '/homework/submissions'); assert.equal(listed.body.submissions[0].score, 9);
  const noReason = await t.mark('teacher1', { marksByQuestion: { 0: 5, 1: 5 }, feedback: 'Better', releaseFeedback: true, expectedVersion: edit.body.markVersion });
  assert.equal(noReason.status, 400); assert.equal(noReason.body.code, 'reason_required');
  const fix = await t.mark('teacher1', { marksByQuestion: { 0: 5, 1: 5 }, feedback: 'Better', releaseFeedback: true, expectedVersion: edit.body.markVersion, correctionReason: 'Q1 was marked too low' });
  assert.equal(fix.status, 200, JSON.stringify(fix.body)); assert.equal(fix.body.releasedVersion, 2);
  const now = await t.call('stu1', 'GET', `/homework/results/${t.A}`); assert.equal(now.body.result.totalAwarded, 10); assert.equal(now.body.result.version, 2); assert.equal(now.body.result.correction.reason, 'Q1 was marked too low');
  const versions = t.f.list(`schools/${t.S}/students/${t.ST}/homeworkResults/${t.A}/versions/`); assert.equal(versions.length, 2);
  assert.equal(t.f.get(versions.find((k) => k.endsWith('/1'))).totalAwarded, 9);
  const types = t.f.list('users/stu1/notifications/').map((k) => t.f.get(k).type).sort(); assert.deepEqual(types, ['homework_marked', 'homework_result_corrected']);
  const audit = t.f.list(`schools/${t.S}/homeworkAudit/`).map((k) => t.f.get(k)); assert.ok(audit.some((a) => a.type === 'result_corrected' && a.details.reason === 'Q1 was marked too low' && a.details.changes.length === 1));
  const d = await t.detail('teacher1'); assert.equal(d.body.submission.history.length, 2);
  t.close();
});

test('notifications: unread count, mark read, read-all, isolation between users', async () => {
  const t = setup(); await t.submit('stu1'); await t.submit('stu2', 'submit0002');
  const c = await t.call('teacher1', 'GET', '/homework/notifications/unread-count'); assert.equal(c.body.unreadCount, 2);
  const list = await t.call('teacher1', 'GET', '/homework/notifications'); const id = list.body.notifications[0].id;
  assert.equal((await t.call('teacher2', 'POST', `/homework/notifications/${id}/read`)).status, 404);
  assert.equal((await t.call('teacher1', 'POST', `/homework/notifications/${id}/read`)).status, 200);
  assert.equal((await t.call('teacher1', 'GET', '/homework/notifications/unread-count')).body.unreadCount, 1);
  assert.equal((await t.call('teacher1', 'POST', '/homework/notifications/read-all')).body.updated, 1);
  assert.equal((await t.call('teacher1', 'GET', '/homework/notifications/unread-count')).body.unreadCount, 0);
  t.close();
});

test('rate limiting stops runaway marking loops', async () => {
  const t = setup(); await t.submit('stu1'); let last;
  for (let i = 0; i < 61; i++) last = await t.mark('teacher1', { marksByQuestion: { 0: 9 } });
  assert.equal(last.status, 429); t.close();
});
