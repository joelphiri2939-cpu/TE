'use strict';
/*
 * Scheduled global clean-up.
 *
 * Uploads, answer photos and half-finished sign-ups are registered in small top-level "sweep" collections
 * when they start. This job looks only at those collections (single-field queries, no extra indexes), so it
 * can find abandoned work for ALL teachers and students, not just the one who happens to upload next.
 *
 * Only one server instance runs a sweep at a time (a lease document in Firestore), and a run that dies half
 * way is simply picked up by the next one. Every step is idempotent.
 *
 * Triggers:  a timer inside the server (every 10 minutes while it is awake), and POST /internal/sweep with the
 * INTERNAL_TOKEN header, so an outside cron (Render Cron Job, cron-job.org) can run it and also wake a sleeping
 * free-plan instance.
 */

const PHOTO_STALE_MS = 14 * 24 * 60 * 60 * 1000;   // an answer-photo set nobody handed in
const REG_STALE_MS = 10 * 60 * 1000;               // a sign-up that never finished
const LEASE_MS = 4 * 60 * 1000;

function createMaintenance({ admin, db, storage, now, crypto, stats, uploadDocPath, dropUploadByRecord }) {
  const owner = crypto.randomBytes(6).toString('hex');
  const batchSize = 100;

  async function acquireLease() {
    const ref = db().doc('system/sweeper');
    return db().runTransaction(async (tx) => {
      const s = await tx.get(ref);
      const until = s.exists ? Number(s.data().leaseUntilMs) || 0 : 0;
      if (until > now()) return false;
      tx.set(ref, { owner, leaseUntilMs: now() + LEASE_MS, startedAtMs: now() });
      return true;
    });
  }
  const releaseLease = () => db().doc('system/sweeper').set({ owner, leaseUntilMs: 0, finishedAtMs: now() }).catch(() => {});

  // 1 ── uploads that were started but never committed
  async function sweepUploads() {
    const snap = await db().collection('uploadSweep').where('dueAtMs', '<', now()).limit(batchSize).get();
    let dropped = 0; let kept = 0;
    for (const d of snap.docs) {
      const reg = d.data();
      try {
        const up = await db().doc(reg.uploadPath).get();
        if (!up.exists) { await d.ref.delete(); continue; }
        const live = await db().doc(reg.assignmentPath).get();
        if (live.exists && live.data().publishId === reg.publishId) {
          // committed: the registry entry is done; older versions of the same assignment are released too
          const olds = await db().collection(reg.uploadsCollection).where('assignmentId', '==', reg.assignmentId).get();
          for (const o of olds.docs) {
            if (o.id !== reg.publishId && o.data().teacherId === reg.teacherId) { await dropUploadByRecord({ ref: o.ref, id: o.id, ...o.data() }); dropped += 1; }
          }
          await d.ref.delete(); kept += 1;
        } else {
          await dropUploadByRecord({ ref: up.ref, id: up.id, ...up.data() }); dropped += 1;
        }
      } catch (e) { console.warn('[sweep] upload', d.id, e && e.message); }
    }
    return { uploadsDropped: dropped, uploadsCommitted: kept };
  }

  // 2 ── answer photos for homework that was never handed in
  async function sweepPhotos() {
    const snap = await db().collection('photoSweep').where('dueAtMs', '<', now()).limit(batchSize).get();
    let cleared = 0;
    for (const d of snap.docs) {
      const reg = d.data();
      try {
        const handedIn = await db().doc(reg.submissionPath).get();
        if (!handedIn.exists) {
          const m = await db().doc(reg.manifestPath).get();
          if (m.exists) {
            const keys = Object.values(m.data().photos || {}).map((p) => p.key).filter(Boolean);
            if (keys.length) await storage.remove(keys);
            await m.ref.delete();
            cleared += 1;
          }
        }
        await d.ref.delete();
      } catch (e) { console.warn('[sweep] photos', d.id, e && e.message); }
    }
    return { photoSetsCleared: cleared };
  }

  // 3 ── student sign-ups that stopped half way (Auth user without a finished profile)
  async function sweepRegistrations() {
    const snap = await db().collection('independentStudents').where('status', '==', 'creating').limit(batchSize).get();
    let removed = 0;
    for (const d of snap.docs) {
      const x = d.data();
      if (now() - (Number(x.createdAtMs) || 0) < REG_STALE_MS) continue;
      try {
        try { await admin.auth().deleteUser(d.id); } catch (e) { if (!e || e.code !== 'auth/user-not-found') throw e; }
        await d.ref.delete(); removed += 1;
      } catch (e) { console.warn('[sweep] registration', d.id, e && e.message); }
    }
    return { incompleteSignupsRemoved: removed };
  }

  // 4 ── rate-limit counters that are past their window
  async function sweepRateLimits() {
    let total = 0;
    for (let i = 0; i < 5; i += 1) {
      const snap = await db().collection('rateLimits').where('expiresAtMs', '<', now()).limit(300).get();
      if (snap.empty) break;
      const batch = db().batch();
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      total += snap.size;
      if (snap.size < 300) break;
    }
    return { rateLimitDocsRemoved: total };
  }

  async function run() {
    if (!(await acquireLease())) return { skipped: 'another instance is sweeping' };
    const result = {};
    try {
      for (const step of [sweepUploads, sweepPhotos, sweepRegistrations, sweepRateLimits]) {
        try { Object.assign(result, await step()); } catch (e) { result[step.name + 'Error'] = String(e && e.message || e).slice(0, 200); console.error('[sweep]', step.name, e); }
      }
      stats.sweep.runs += 1; stats.sweep.lastRunMs = now(); stats.sweep.lastResult = result; stats.sweep.lastError = null;
      return result;
    } finally { await releaseLease(); }
  }

  let timer = null;
  function start(everyMs = 10 * 60 * 1000) {
    if (timer) return;
    const tick = () => run().catch((e) => { stats.sweep.lastError = String(e && e.message || e); console.error('[sweep]', e); });
    timer = setInterval(tick, everyMs); if (timer.unref) timer.unref();
    const first = setTimeout(tick, 60 * 1000); if (first.unref) first.unref();
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }

  return { run, start, stop, constants: { PHOTO_STALE_MS, REG_STALE_MS } };
}

module.exports = createMaintenance;
module.exports.PHOTO_STALE_MS = PHOTO_STALE_MS;
