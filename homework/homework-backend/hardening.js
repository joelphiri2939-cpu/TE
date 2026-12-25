'use strict';
/*
 * TeachMate homework backend — protection layer.
 *
 *  • dhit / dlimit   Rate limits shared by every server instance and kept across restarts (Firestore).
 *                    If Firestore itself is unavailable the limiter fails OPEN (the per-instance
 *                    limiter in server.js still applies) so an outage never locks every teacher out.
 *  • gate            Concurrency gate for heavy work (hashing files, receiving photo bytes). When the
 *                    queue is full the caller gets a clear 503 + Retry-After instead of the whole
 *                    server running out of memory.
 *  • ttlCache        Tiny bounded cache used for identity lookups, so a classroom polling every few
 *                    seconds does not turn into one Firestore read per request.
 *  • metrics         Counters and latency buckets, readable at /internal/metrics with INTERNAL_TOKEN.
 */

function createHardening({ admin, db, HttpError, now, crypto }) {
  const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');

  // ── metrics ────────────────────────────────────────────────────────────────
  const BUCKETS = [50, 100, 250, 500, 1000, 2500, 5000];
  const stats = {
    startedAtMs: now(), requests: 0, inflight: 0, status: { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 }, rateLimited: 0, busy: 0,
    latency: BUCKETS.concat(['inf']).reduce((o, b) => { o[b] = 0; return o; }, {}), slow: 0,
    limiterErrors: 0, limiterBlockedLocal: 0, gateRejected: {}, gateTimeouts: {}, cacheHits: 0, cacheMisses: 0,
    sweep: { runs: 0, lastRunMs: 0, lastResult: null, lastError: null }, routes: {}
  };
  const slowMs = Number(process.env.SLOW_REQUEST_MS) || 3000;
  function metricsMiddleware(req, res, next) {
    const started = Date.now();
    stats.requests += 1; stats.inflight += 1;
    let done = false;
    const finish = () => {
      if (done) return; done = true;
      stats.inflight -= 1;
      const ms = Date.now() - started;
      const cls = Math.floor(res.statusCode / 100) + 'xx';
      stats.status[cls] = (stats.status[cls] || 0) + 1;
      if (res.statusCode === 429) stats.rateLimited += 1;
      if (res.statusCode === 503) stats.busy += 1; // asked to retry: the protection working, not a fault
      const bucket = BUCKETS.find((b) => ms <= b);
      stats.latency[bucket === undefined ? 'inf' : bucket] += 1;
      const label = (req.route && req.route.path) ? req.method + ' ' + req.route.path : req.method + ' (unmatched)';
      const r = stats.routes[label] || (stats.routes[label] = { n: 0, e5: 0, e4: 0, ms: 0, max: 0 });
      if (Object.keys(stats.routes).length < 300) { r.n += 1; r.ms += ms; r.max = Math.max(r.max, ms); if (res.statusCode >= 500) r.e5 += 1; else if (res.statusCode >= 400) r.e4 += 1; }
      if (ms >= slowMs || res.statusCode >= 500) {
        if (ms >= slowMs) stats.slow += 1;
        console.warn('[req]', JSON.stringify({ id: res.get('X-Request-Id') || null, m: req.method, route: label, status: res.statusCode, ms, uid: (req.user && req.user.uid) || (req.account && req.account.uid) || null }));
      }
    };
    res.on('finish', finish); res.on('close', finish);
    next();
  }
  function snapshot(extra) {
    const mem = process.memoryUsage();
    return Object.assign({
      ok: true, uptimeSec: Math.round((now() - stats.startedAtMs) / 1000), requests: stats.requests, inflight: stats.inflight,
      status: stats.status, rateLimited: stats.rateLimited, busy: stats.busy, latencyMs: stats.latency, slowRequests: stats.slow,
      limiter: { errors: stats.limiterErrors, blockedLocally: stats.limiterBlockedLocal },
      gates: gateStates(), gateRejected: stats.gateRejected, gateTimeouts: stats.gateTimeouts,
      cache: { hits: stats.cacheHits, misses: stats.cacheMisses },
      memoryMb: { rss: Math.round(mem.rss / 1048576), heapUsed: Math.round(mem.heapUsed / 1048576) },
      sweep: stats.sweep,
      topRoutes: Object.entries(stats.routes).sort((a, b) => b[1].n - a[1].n).slice(0, 25).map(([k, v]) => ({ route: k, n: v.n, avgMs: Math.round(v.ms / Math.max(1, v.n)), maxMs: v.max, e4: v.e4, e5: v.e5 }))
    }, extra || {});
  }

  // ── distributed rate limiter ───────────────────────────────────────────────
  const blocked = new Map(); // docId -> window end (ms). Stops hammering Firestore once a key is already over its limit.
  async function dhit(name, key, max, windowMs = 60000) {
    const t = now();
    const win = Math.floor(t / windowMs);
    const id = sha(name + ':' + key).slice(0, 40) + '_' + win;
    const until = blocked.get(id);
    if (until && until > t) { stats.limiterBlockedLocal += 1; return true; }
    if (blocked.size > 20000) for (const [k, v] of blocked) if (v <= t) blocked.delete(k);
    const ref = db().doc('rateLimits/' + id);
    const endMs = (win + 1) * windowMs;
    try {
      const count = await db().runTransaction(async (tx) => {
        const s = await tx.get(ref);
        const c = (s.exists ? Number(s.data().count) || 0 : 0) + 1;
        const doc = { name, count: c, expiresAtMs: endMs + windowMs };
        if (admin.firestore.Timestamp && admin.firestore.Timestamp.fromMillis) doc.expiresAt = admin.firestore.Timestamp.fromMillis(endMs + windowMs);
        tx.set(ref, doc);
        return c;
      });
      if (count > max) { blocked.set(id, endMs); return true; }
      return false;
    } catch (e) {
      stats.limiterErrors += 1;
      return false; // fail open
    }
  }
  // A limit for "everybody together" would make one Firestore document the target of every request, and a single
  // document can only be written a few times a second. So the counter is split into shards and a request picks one at
  // random; each shard allows its share (with a little slack for the randomness). Good enough for a circuit breaker.
  const SHARDS = 16;
  const dhitGlobal = (name, max, windowMs) => {
    if (max < SHARDS * 8) return dhit(name, 'shard0', max, windowMs); // a small limit is counted exactly, in one place
    const shard = Math.floor(Math.random() * SHARDS);
    return dhit(name, 'shard' + shard, Math.ceil((max / SHARDS) * 1.3), windowMs);
  };
  const limitedError = (message, seconds) => {
    const e = new HttpError(429, 'rate_limited', message || 'Too many requests. Wait a moment and try again.');
    e.retryAfter = seconds || 30; return e;
  };
  // Express middleware. Key = verified user, else account, else IP.
  const dlimit = (name, max, windowMs = 60000, message) => (req, res, next) => {
    const key = req.user ? req.user.uid : req.account ? req.account.uid : req.ip;
    dhit(name, key, max, windowMs).then((over) => {
      if (over) { res.set('Retry-After', String(Math.max(1, Math.round(windowMs / 1000 / 2)))); return next(limitedError(message)); }
      next();
    }, next);
  };

  // ── concurrency gate ───────────────────────────────────────────────────────
  const gates = new Map();
  function gateStates() { const o = {}; for (const [k, g] of gates) o[k] = { active: g.active, waiting: g.waiting.length, max: g.max }; return o; }
  function gate(name, { max, queue, waitMs = 10000 }) {
    const g = { active: 0, waiting: [], max, queue: queue === undefined ? max * 4 : queue };
    gates.set(name, g);
    return (req, res, next) => {
      let held = false;
      const release = () => {
        if (!held) return; held = false; g.active -= 1;
        const w = g.waiting.shift();
        if (w) { clearTimeout(w.timer); w.go(); }
      };
      const go = () => { held = true; g.active += 1; res.on('close', release); res.on('finish', release); next(); };
      if (g.active < g.max) return go();
      const busy = (counter) => {
        stats[counter][name] = (stats[counter][name] || 0) + 1;
        res.set('Retry-After', '5');
        next(new HttpError(503, 'server', 'The server is busy right now. Please try again in a few seconds.')); // 'server' is the code the apps already retry automatically
      };
      if (g.waiting.length >= g.queue) return busy('gateRejected');
      const entry = { go };
      entry.timer = setTimeout(() => { const i = g.waiting.indexOf(entry); if (i >= 0) { g.waiting.splice(i, 1); busy('gateTimeouts'); } }, waitMs);
      if (entry.timer.unref) entry.timer.unref();
      g.waiting.push(entry);
      req.on('close', () => { const i = g.waiting.indexOf(entry); if (i >= 0) { g.waiting.splice(i, 1); clearTimeout(entry.timer); } });
    };
  }

  // ── bounded TTL cache ──────────────────────────────────────────────────────
  function ttlCache(maxEntries, ttlMs) {
    const m = new Map();
    return {
      get(k) {
        const e = m.get(k);
        if (!e) { stats.cacheMisses += 1; return undefined; }
        if (e.exp <= now()) { m.delete(k); stats.cacheMisses += 1; return undefined; }
        stats.cacheHits += 1; return e.v;
      },
      set(k, v, ttl) {
        if (m.size >= maxEntries) { const first = m.keys().next().value; m.delete(first); }
        m.set(k, { v, exp: now() + (ttl || ttlMs) });
      },
      delete(k) { m.delete(k); },
      deleteWhere(fn) { for (const k of m.keys()) if (fn(k)) m.delete(k); },
      get size() { return m.size; }
    };
  }

  // Cloudflare Turnstile (optional). If TURNSTILE_SECRET is not set the check is skipped.
  async function verifyTurnstile(token, ip) {
    const secret = process.env.TURNSTILE_SECRET;
    if (!secret) return true;
    if (typeof token !== 'string' || !token || token.length > 2048) return false;
    try {
      const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ secret, response: token, remoteip: ip || '' }).toString()
      });
      const j = await r.json();
      return !!j.success;
    } catch (e) { return false; }
  }

  return { dhit, dhitGlobal, dlimit, gate, ttlCache, metricsMiddleware, snapshot, stats, verifyTurnstile, limitedError, sha };
}

module.exports = createHardening;
