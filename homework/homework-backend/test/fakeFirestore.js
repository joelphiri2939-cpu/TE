'use strict';
// Minimal in-memory stand-in for the parts of firebase-admin Firestore that server.js uses.
class Timestamp { constructor(ms) { this.ms = ms; } toDate() { return new Date(this.ms); } toMillis() { return this.ms; } }
const SERVER_TS = { __serverTimestamp: true };
const clone = (v) => (v instanceof Timestamp ? v : Array.isArray(v) ? v.map(clone) : v && typeof v === 'object' && !v.__serverTimestamp ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) : v);
function create() {
  const store = new Map(); let clock = 1_700_000_000_000; let autoId = 0;
  const resolve = (v) => (v && v.__serverTimestamp ? new Timestamp(clock++) : Array.isArray(v) ? v.map(resolve) : v instanceof Timestamp ? v : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolve(x)])) : v);
  const snap = (path) => { const has = store.has(path); const id = path.split('/').pop(); return { exists: has, id, ref: docRef(path), data: () => (has ? clone(store.get(path)) : undefined) }; };
  const writeOps = {
    set: (p, d) => store.set(p, resolve(clone(d))),
    create: (p, d) => { if (store.has(p)) { const e = new Error('ALREADY_EXISTS'); e.code = 6; throw e; } store.set(p, resolve(clone(d))); },
    update: (p, d) => { if (!store.has(p)) { const e = new Error('NOT_FOUND'); e.code = 5; throw e; } store.set(p, Object.assign({}, store.get(p), resolve(clone(d)))); },
    delete: (p) => store.delete(p)
  };
  function docRef(path) { return { path, id: path.split('/').pop(), get: async () => snap(path), set: async (d) => writeOps.set(path, d), create: async (d) => writeOps.create(path, d), update: async (d) => writeOps.update(path, d), delete: async () => writeOps.delete(path), collection: (n) => collRef(path + '/' + n) }; }
  function collRef(path, filters = [], order = null, lim = null, after = null) {
    const run = () => {
      let rows = [...store.keys()].filter((k) => k.startsWith(path + '/') && !k.slice(path.length + 1).includes('/')).map((k) => snap(k));
      for (const [f, op, v] of filters) rows = rows.filter((s) => op === '==' && s.data()[f] === v);
      if (order) rows.sort((a, b) => { const x = a.data()[order[0]], y = b.data()[order[0]]; const xv = x && x.toMillis ? x.toMillis() : x, yv = y && y.toMillis ? y.toMillis() : y; return (xv < yv ? -1 : xv > yv ? 1 : 0) * (order[1] === 'desc' ? -1 : 1); });
      if (after) { const i = rows.findIndex((s) => s.id === after.id); rows = rows.slice(i + 1); }
      return lim ? rows.slice(0, lim) : rows;
    };
    return {
      doc: (id) => docRef(path + '/' + (id || 'auto' + (++autoId))), add: async (d) => { const r = docRef(path + '/auto' + (++autoId)); writeOps.set(r.path, d); return r; },
      where: (f, op, v) => collRef(path, filters.concat([[f, op, v]]), order, lim, after), orderBy: (f, d = 'asc') => collRef(path, filters, [f, d], lim, after),
      limit: (n) => collRef(path, filters, order, n, after), startAfter: (s) => collRef(path, filters, order, lim, s),
      get: async () => { const docs = run(); return { docs, empty: !docs.length, size: docs.length }; },
      count: () => ({ get: async () => ({ data: () => ({ count: run().length }) }) })
    };
  }
  const db = {
    doc: docRef, collection: (p) => collRef(p),
    batch: () => { const ops = []; return { update: (r, d) => ops.push(() => writeOps.update(r.path, d)), set: (r, d) => ops.push(() => writeOps.set(r.path, d)), commit: async () => ops.forEach((f) => f()) }; },
    runTransaction: async (fn) => {
      const ops = [];
      const tx = { get: async (r) => snap(r.path), set: (r, d) => ops.push(() => writeOps.set(r.path, d)), create: (r, d) => ops.push(() => writeOps.create(r.path, d)), update: (r, d) => ops.push(() => writeOps.update(r.path, d)), delete: (r) => ops.push(() => writeOps.delete(r.path)) };
      const result = await fn(tx);
      const backup = new Map(store);
      try { ops.forEach((f) => f()); } catch (e) { store.clear(); backup.forEach((v, k) => store.set(k, v)); throw e; }
      return result;
    }
  };
  const firestore = () => db; firestore.FieldValue = { serverTimestamp: () => SERVER_TS };
  const admin = { firestore, auth: () => ({ verifyIdToken: async (t) => { if (!t.startsWith('tok:')) throw new Error('bad'); return { uid: t.slice(4), firebase: { sign_in_provider: 'custom' } }; } }) };
  return { admin, store, seed: (path, d) => store.set(path, resolve(clone(d))), get: (p) => (store.has(p) ? clone(store.get(p)) : undefined), list: (prefix) => [...store.keys()].filter((k) => k.startsWith(prefix)) };
}
module.exports = { create };