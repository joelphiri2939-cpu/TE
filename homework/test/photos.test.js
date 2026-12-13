'use strict';
// Handwritten answers (photos), mathematics in answers, and past paper questions.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createApp } = require('../server');
const fake = require('./fakeFirestore');

function setup() {
  const f = fake.create(); const clock = Date.parse('2026-12-10T12:00:00Z');
  const S = 'school1', A = 'assign001', ST = 'student0001', ST2 = 'student0002';
  const profile = (o) => Object.assign({ schoolId: S, accountStatus: 'active' }, o);
  f.seed('users/teacher1', profile({ role: 'Teacher', name: 'Mr Banda' }));
  f.seed('users/teacher2', profile({ role: 'Teacher', name: 'Ms Zulu' }));
  for (const [uid, rec, off, name] of [['stu1', ST, 'ST001', 'Chisomo Chanda'], ['stu2', ST2, 'ST002', 'Mwila Phiri']]) {
    f.seed('users/' + uid, profile({ role: 'student', studentId: rec, officialStudentId: off, classId: 'Form 4B' }));
    f.seed(`schools/${S}/students/${rec}`, { studentId: off, name, classId: 'Form 4B', status: 'active' });
  }
  f.seed(`schools/${S}/assignments/${A}`, { schoolId: S, teacherId: 'teacher1', status: 'published', revision: 1, className: 'Form 4B', title: 'Mathematics 2024 Paper 1', dueAt: '2026-12-20T12:00:00Z',
    paper: { attachmentId: 'file0001', title: 'Mathematics 2024' },
    questions: [{ type: 'paper_question', prompt: 'Question 1(a)', paperRef: '1(a)' }, { type: 'paper_question', prompt: 'Question 3(a)', paperRef: '3(a)' }] });
  f.seed(`schools/${S}/teachers/teacher1/assignmentKeys/${A}`, { questions: [{ marks: 4, expectedAnswer: '$4x(x^2+3)$', rubric: '' }, { marks: 6, expectedAnswer: '', rubric: '' }] });
  const objects = new Map();
  const storage = {
    presignPut: async ({ key }) => ({ url: 'https://r2.test/put/' + key, headers: {} }),
    presignGet: async ({ key }) => 'https://r2.test/get/' + key,
    head: async (key) => { const o = objects.get(key); return o ? { size: o.size, contentType: o.contentType } : null; },
    sha256: async (key) => objects.get(key).sha256,
    remove: async (keys) => keys.forEach((k) => objects.delete(k))
  };
  const app = createApp({ admin: f.admin, storage, allowedOrigin: 'http://test', now: () => clock });
  const server = app.listen(0); const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (uid, method, path, body) => { const r = await fetch(base + path, { method, headers: { Authorization: 'Bearer tok:' + uid, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); let b = null; try { b = await r.json(); } catch (e) { /* none */ } return { status: r.status, body: b }; };
  // upload helper: sign, "upload" the bytes to the fake bucket, verify
  async function addPhoto(uid, id, bytes = Buffer.from('jpegbytes-' + id), contentType = 'image/jpeg') {
    const sha = crypto.createHash('sha256').update(bytes).digest('hex');
    const signed = await call(uid, 'POST', '/homework/answer-photos/sign', { assignmentId: A, photos: [{ id, size: bytes.length, contentType, sha256: sha }] });
    if (signed.status !== 200) return { signed };
    const key = signed.body.uploads[0].url.replace('https://r2.test/put/', '');
    objects.set(key, { size: bytes.length, contentType, sha256: sha });
    const verified = await call(uid, 'POST', '/homework/answer-photos/verify', { assignmentId: A, photoIds: [id] });
    return { signed, verified, key };
  }
  return { f, S, A, ST, ST2, call, addPhoto, objects, close: () => { server.closeAllConnections(); server.close(); } };
}

test('mathematics is stored exactly as typed and never altered or executed by the server', async () => {
  const t = setup();
  const working = "Step 1: \\frac{d}{dx}[(x^2+3)^2] = 4x(x^2+3)\n$$r'(x)=\\frac{2(x^2+3)}{(x+1)^3}$$\n<script>alert(1)</script> $\\href{javascript:alert(1)}{x}$";
  const sub = await t.call('stu1', 'POST', '/homework/submissions', { assignmentId: t.A, submissionId: 'submit0001', assignmentRevision: 1, answers: { 0: { text: working }, 1: 'plain $x^2$' } });
  assert.equal(sub.status, 201, JSON.stringify(sub.body));
  const d = await t.call('teacher1', 'GET', `/homework/teacher/assignments/${t.A}/submissions/${t.ST}`);
  assert.equal(d.status, 200);
  assert.equal(d.body.submission.answers['0'].text, working, 'source must survive untouched');
  assert.equal(d.body.submission.answers['1'], 'plain $x^2$');
  t.close();
});

test('answers with unexpected shapes are rejected', async () => {
  const t = setup();
  const post = (answers) => t.call('stu1', 'POST', '/homework/submissions', { assignmentId: t.A, submissionId: 'submit0001', assignmentRevision: 1, answers });
  for (const bad of [{ 0: { text: 'x', html: '<b>' } }, { 0: { text: 5 } }, { 0: { photos: 'abc' } }, { 0: { photos: ['../etc/passwd'] } }, { 0: { photos: ['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd', 'eeeeeeee'] } }]) {
    const r = await post(bad); assert.equal(r.status, 400, JSON.stringify(bad) + ' -> ' + r.status);
  }
  t.close();
});

test('photo upload: validated, private, verified, and only handed-in photos are visible to the teacher', async () => {
  const t = setup();
  // bad uploads are refused before any file is allowed
  const sign = (photos, uid = 'stu1') => t.call(uid, 'POST', '/homework/answer-photos/sign', { assignmentId: t.A, photos });
  const sha = 'a'.repeat(64);
  assert.equal((await sign([{ id: 'photo0001', size: 10, contentType: 'application/pdf', sha256: sha }])).status, 400);
  assert.equal((await sign([{ id: 'photo0001', size: 4 * 1024 * 1024, contentType: 'image/jpeg', sha256: sha }])).status, 400);
  assert.equal((await sign([{ id: 'photo0001', size: 10, contentType: 'image/jpeg', sha256: 'zz' }])).status, 400);
  assert.equal((await sign([{ id: '../x', size: 10, contentType: 'image/jpeg', sha256: sha }])).status, 400);
  assert.equal((await t.call('teacher1', 'POST', '/homework/answer-photos/sign', { assignmentId: t.A, photos: [{ id: 'photo0001', size: 10, contentType: 'image/jpeg', sha256: sha }] })).status, 403);

  const p1 = await t.addPhoto('stu1', 'photo0001'); assert.equal(p1.verified.status, 200);
  assert.ok(p1.key.includes(`/answer-photos/${t.A}/${t.ST}/`), 'stored under the student and assignment');
  // a photo that was not really uploaded cannot be verified, and is forgotten
  const sig = await sign([{ id: 'photo0002', size: 5, contentType: 'image/png', sha256: sha }]); assert.equal(sig.status, 200);
  const ver = await t.call('stu1', 'POST', '/homework/answer-photos/verify', { assignmentId: t.A, photoIds: ['photo0002'] }); assert.equal(ver.status, 422);
  // checksum mismatch is caught and the object removed
  const bytes = Buffer.from('real'); const sig3 = await sign([{ id: 'photo0003', size: bytes.length, contentType: 'image/jpeg', sha256: sha }]);
  t.objects.set(sig3.body.uploads[0].url.replace('https://r2.test/put/', ''), { size: bytes.length, contentType: 'image/jpeg', sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
  assert.equal((await t.call('stu1', 'POST', '/homework/answer-photos/verify', { assignmentId: t.A, photoIds: ['photo0003'] })).status, 422);

  // student 2 cannot use student 1's photo, nor read it
  const steal = await t.call('stu2', 'POST', '/homework/submissions', { assignmentId: t.A, submissionId: 'submit0002', assignmentRevision: 1, answers: { 0: { text: 'x', photos: ['photo0001'] } } });
  assert.equal(steal.status, 400);
  assert.equal((await t.call('stu2', 'POST', '/homework/answer-photos/urls', { assignmentId: t.A, photoIds: ['photo0001'] })).status, 404);
  assert.equal((await t.call('stu1', 'POST', '/homework/answer-photos/urls', { assignmentId: t.A, photoIds: ['photo0001'] })).status, 200);

  // a pending photo blocks hand-in; a verified one is accepted
  await sign([{ id: 'photo0004', size: 5, contentType: 'image/jpeg', sha256: sha }]);
  const pending = await t.call('stu1', 'POST', '/homework/submissions', { assignmentId: t.A, submissionId: 'submit0001', assignmentRevision: 1, answers: { 0: { photos: ['photo0004'] } } });
  assert.equal(pending.status, 409); assert.equal(pending.body.code, 'photos_pending');
  // draft may reference a photo that is still uploading (it is only a draft)
  const draft = await t.call('stu1', 'PUT', `/homework/drafts/${t.A}`, { baseRevision: 0, assignmentRevision: 1, answers: { 0: { text: 'working', photos: ['photo0001'] } } }); assert.equal(draft.status, 200);
  const ok = await t.call('stu1', 'POST', '/homework/submissions', { assignmentId: t.A, submissionId: 'submit0001', assignmentRevision: 1, answers: { 0: { text: 'Step 1 $x^2$', photos: ['photo0001'] }, 1: 'done' } });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));

  // teacher access: own assignment yes, other teacher no, un-handed-in photo no
  const url = (uid, ids) => t.call(uid, 'POST', `/homework/teacher/assignments/${t.A}/submissions/${t.ST}/photos`, { photoIds: ids });
  const mine = await url('teacher1', ['photo0001']); assert.equal(mine.status, 200); assert.match(mine.body.urls.photo0001.url, /^https:\/\/r2\.test\/get\//);
  assert.equal((await url('teacher2', ['photo0001'])).status, 403);
  assert.equal((await url('stu1', ['photo0001'])).status, 403);
  assert.equal((await url('teacher1', ['photo0004'])).status, 404);
  // nothing more can be uploaded once handed in
  assert.equal((await sign([{ id: 'photo0009', size: 5, contentType: 'image/jpeg', sha256: sha }])).status, 409);

  // marking sees a readable answer; the student's released result mentions the photo but never the file location
  const mark = await t.call('teacher1', 'POST', `/homework/teacher/assignments/${t.A}/submissions/${t.ST}/mark`, { marksByQuestion: { 0: 3, 1: 6 }, releaseFeedback: true, releaseRequestId: 'rel_0001abcd', expectedVersion: 0 });
  assert.equal(mark.status, 200, JSON.stringify(mark.body));
  const res = await t.call('stu1', 'GET', `/homework/results/${t.A}`);
  assert.equal(res.status, 200);
  assert.match(res.body.result.questions[0].answerText, /Step 1 \$x\^2\$\n\[1 photo of handwritten work attached\]/);
  assert.doesNotMatch(JSON.stringify(res.body), /answer-photos|r2\.test/);
  t.close();
});

test('removing a photo frees the quota and deletes the file; not possible after hand-in', async () => {
  const t = setup();
  const p = await t.addPhoto('stu1', 'photo0001'); assert.ok(t.objects.has(p.key));
  assert.equal((await t.call('stu2', 'POST', '/homework/answer-photos/remove', { assignmentId: t.A, photoId: 'photo0001' })).body.removed, false, 'another student cannot remove it');
  assert.ok(t.objects.has(p.key));
  const r = await t.call('stu1', 'POST', '/homework/answer-photos/remove', { assignmentId: t.A, photoId: 'photo0001' });
  assert.equal(r.body.removed, true); assert.equal(t.objects.has(p.key), false);
  await t.addPhoto('stu1', 'photo0002');
  await t.call('stu1', 'POST', '/homework/submissions', { assignmentId: t.A, submissionId: 'submit0001', assignmentRevision: 1, answers: { 0: { photos: ['photo0002'] } } });
  assert.equal((await t.call('stu1', 'POST', '/homework/answer-photos/remove', { assignmentId: t.A, photoId: 'photo0002' })).status, 409);
  t.close();
});

test('per-assignment photo limit', async () => {
  const t = setup();
  for (let i = 1; i <= 16; i++) assert.equal((await t.addPhoto('stu1', 'photo' + String(i).padStart(4, '0'))).verified.status, 200);
  const over = await t.addPhoto('stu1', 'photo9999'); assert.equal(over.signed.status, 409);
  t.close();
});
