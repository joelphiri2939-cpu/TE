/**
 * TeachMate Homework — Data and publication layer
 * File: homework/data.js
 *
 * Coordinates published assignments: Firestore for records, Cloudflare R2 (via
 * homework/diagram_server.js and the Render service) for diagram images,
 * diagram packages and files. It renders nothing, edits no diagrams and keeps
 * no drafts: local drafts stay in authoring.js (IndexedDB).
 *
 * Firestore layout (all under the school the signed-in user belongs to):
 *   schools/{schoolId}/assignments/{assignmentId}                 learner-safe record
 *   schools/{schoolId}/teachers/{teacherId}/assignmentKeys/{id}   answers and marking (teacher only)
 * Object storage holds every file and diagram package; Firestore only holds
 * references (resource id, kind, name, type, size, SHA-256).
 *
 * Uses the Firebase instance supplied by TeachMate. Never initialises Firebase.
 */
(function (global) {
  'use strict';

  const MODULE = 'TeachMateHomeworkData';
  const VERSION = '1.0.0';
  const SCHEMA = 1;
  const LIVE = ['published', 'closed', 'archived'];
  const TRANSITIONS = { published: ['closed', 'archived'], closed: ['published', 'archived'], archived: ['closed'] };
  const EDITABLE = ['title', 'topic', 'learningObjectives', 'instructions', 'assessmentInstructions', 'dueAt', 'estimatedMinutes', 'allowLate', 'lateNote'];
  const MAX_DOC_BYTES = 900 * 1024;
  const MAX_FILE = 15 * 1024 * 1024;
  const MAX_TOTAL = 30 * 1024 * 1024;
  const CACHE_NAME = 'tmhw-resources-v1'; // must not start with "teachmate-" (the service worker prunes those)
  const JOURNAL = 'tmhw-publish-journal:';
  const STALE_MS = 2 * 60 * 1000;

  const Server = global.TeachMateDiagramServer;
  const Authoring = function () { return global.TeachMateHomeworkAuthoring; };
  const Diagram = function () { return global.TeachMateDiagramEditor; };

  const state = { status: 'uninitialized', db: null, api: null, auth: null, getContext: null, server: null, onError: null };
  const locks = new Set();

  function makeError(code, message, cause, details) {
    const error = Server ? Server.makeError(code, message, cause) : Object.assign(new Error(message), { name: 'TeachMateHomeworkError', code: code });
    if (details) error.details = details;
    return error;
  }
  function mapFirestore(error) {
    if (error && error.name === 'TeachMateHomeworkError') return error;
    const code = error && error.code;
    if (code === 'permission-denied') return makeError('forbidden', 'You do not have permission to do that.', error);
    if (code === 'unavailable' || code === 'deadline-exceeded') return makeError('network', 'Could not reach TeachMate. Check your connection.', error);
    if (code === 'unauthenticated') return makeError('auth', 'Please sign in again.', error);
    if (code === 'not-found') return makeError('not_found', 'That assignment could not be found.', error);
    if (code === 'aborted' || code === 'already-exists') return makeError('conflict', 'The assignment changed while saving. Reload and try again.', error);
    if (code === 'failed-precondition') return makeError('firestore', 'The database needs a setup change for this search.', error);
    return makeError('firestore', 'The database could not complete the request.', error);
  }
  function report(error, operation) {
    if (state.onError) { try { state.onError(error, operation); } catch (ignore) { /* the host handler failed */ } }
    return error;
  }
  const guard = function (operation, work) {
    return Promise.resolve().then(work).catch(function (error) { throw report(mapFirestore(error), operation); });
  };

  function makeId() {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') return global.crypto.randomUUID();
    return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }
  const nowIso = function () { return new Date().toISOString(); };
  const isTeacherRole = function (role) { return /^teacher$/i.test(String(role || '')); };

  /* ── setup ───────────────────────────────────────────────────────── */

  function initialize(config) {
    config = config || {};
    const services = config.services || {};
    const api = services.firestoreApi;
    const needed = ['doc', 'collection', 'getDoc', 'getDocs', 'query', 'where', 'runTransaction', 'onSnapshot'];
    if (!services.firestore || !api || needed.some(function (name) { return typeof api[name] !== 'function'; })) {
      state.status = 'unavailable';
      throw makeError('invalid', 'The homework data layer needs the existing Firestore services from TeachMate.');
    }
    if (typeof config.getContext !== 'function') { state.status = 'unavailable'; throw makeError('invalid', 'A getContext() function is required.'); }
    if (!Server) { state.status = 'unavailable'; throw makeError('invalid', 'homework/diagram_server.js did not load.'); }
    state.db = services.firestore;
    state.api = api;
    state.auth = services.auth || null;
    state.getContext = config.getContext;
    state.onError = typeof config.onError === 'function' ? config.onError : null;
    state.server = config.diagramServer || Server.create({
      baseUrl: config.backendUrl,
      getHeaders: function () {
        const c = state.getContext && state.getContext();
        return c && isWorkspace(c.schoolId) ? { 'X-TM-Workspace': String(c.schoolId) } : {};
      },
      getIdToken: function () {
        if (!state.auth || !state.auth.currentUser) return Promise.reject(makeError('auth', 'Please sign in again.'));
        return state.auth.currentUser.getIdToken();
      }
    });
    state.status = 'ready';
    recoverInterrupted().catch(function (error) { console.warn('[TeachMate Homework data] recovery skipped:', error && error.message); });
    return api_();
  }

  // Identity comes from the signed-in Firebase user. Firestore rules and the Render
  // service make the real decision; this check only stops obviously wrong calls.
  function identity() {
    if (state.status !== 'ready') throw makeError('invalid', 'The homework data layer is not ready.');
    const ctx = state.getContext();
    if (!ctx || !ctx.schoolId || !ctx.teacherId) throw makeError('auth', 'A signed-in teacher profile is required.');
    if (state.auth && (!state.auth.currentUser || state.auth.currentUser.uid !== ctx.teacherId)) throw makeError('auth', 'Please sign in again.');
    return { schoolId: String(ctx.schoolId), teacherId: String(ctx.teacherId), role: ctx.role || '' };
  }
  // A school keeps its own path. An independent teacher's workspace id ("ind:<uid>") has its own root.
  const isWorkspace = function (schoolId) { return String(schoolId).indexOf('ind:') === 0; };
  const rootPath = function (schoolId) { return isWorkspace(schoolId) ? ['independentTeachers', String(schoolId).slice(4)] : ['schools', schoolId]; };
  const assignmentRef = function (schoolId, id) { return state.api.doc.apply(state.api, [state.db].concat(rootPath(schoolId), ['assignments', id])); };
  const keyRef = function (schoolId, teacherId, id) { return state.api.doc.apply(state.api, [state.db].concat(rootPath(schoolId), ['teachers', teacherId, 'assignmentKeys', id])); };

  function canPublish() {
    if (state.status !== 'ready' || !state.server.isConfigured()) return false;
    try { return isTeacherRole(identity().role); } catch (error) { return false; }
  }

  /* ── retrieval ───────────────────────────────────────────────────── */

  function buildQuery(me, filters) {
    const api = state.api;
    const coll = api.collection.apply(api, [state.db].concat(rootPath(me.schoolId), ['assignments']));
    const wanted = [].concat(filters.status || LIVE).filter(function (s) { return LIVE.indexOf(s) >= 0; });
    const mine = filters.scope === 'mine' || (!filters.scope && !filters.status && filters.teacherId === me.teacherId);
    // One server-side constraint only (so no composite indexes are needed); the rest is filtered below.
    return mine ? api.query(coll, api.where('teacherId', '==', me.teacherId)) : api.query(coll, api.where('status', 'in', wanted.length ? wanted : LIVE));
  }
  function refine(list, filters) {
    const wanted = filters.status ? [].concat(filters.status) : null;
    const lower = function (v) { return String(v || '').toLowerCase(); };
    const t = function (v) { const n = new Date(v).getTime(); return Number.isFinite(n) ? n : null; };
    const out = list.filter(function (a) {
      if (wanted && wanted.indexOf(a.status) < 0) return false;
      if (filters.teacherId && a.teacherId !== filters.teacherId) return false;
      if (filters.className && lower(a.className) !== lower(filters.className)) return false;
      if (filters.classId && lower(a.className) !== lower(filters.classId) && a.classId !== filters.classId) return false;
      if (filters.subject && lower(a.subject) !== lower(filters.subject)) return false;
      if (filters.dueFrom && t(a.dueAt) < t(filters.dueFrom)) return false;
      if (filters.dueTo && t(a.dueAt) > t(filters.dueTo)) return false;
      if (filters.publishedFrom && t(a.publishedAt) < t(filters.publishedFrom)) return false;
      if (filters.publishedTo && t(a.publishedAt) > t(filters.publishedTo)) return false;
      return true;
    }).sort(function (a, b) { return String(b.publishedAt || b.updatedAt).localeCompare(String(a.publishedAt || a.updatedAt)); });
    return filters.limit ? out.slice(0, filters.limit) : out;
  }
  const rows = function (snapshot) { return snapshot.docs.map(function (d) { return Object.assign({ id: d.id }, d.data()); }); };

  // Filters: scope ('mine' | 'school'), status, teacherId, className/classId, subject,
  // dueFrom/dueTo, publishedFrom/publishedTo, limit. Metadata only: no files are fetched.
  function getAssignments(filters) {
    filters = filters || {};
    return guard('getAssignments', function () {
      const me = identity();
      return state.api.getDocs(buildQuery(me, filters)).then(function (snap) { return refine(rows(snap), filters); });
    });
  }

  function getAssignment(assignmentId) {
    return guard('getAssignment', function () {
      const me = identity();
      if (!assignmentId) throw makeError('invalid', 'An assignment id is required.');
      return state.api.getDoc(assignmentRef(me.schoolId, assignmentId)).then(function (snap) {
        if (!snap.exists()) throw makeError('not_found', 'That assignment could not be found.');
        return Object.assign({ id: snap.id }, snap.data());
      });
    });
  }

  /* ── work already opened stays on this device ────────────────────
     A submission is downloaded again only when the server says it changed: a new hand-in, newer marks, a new
     release or a republished assignment. Answer photos never change under their
     id, so each is downloaded once. If storage is unavailable, everything simply comes from the server. */
  let subCacheDb = null;
  const photoLinks = {};
  function subCacheOpen() {
    if (subCacheDb) return subCacheDb;
    subCacheDb = new Promise(function (resolve, reject) {
      if (!global.indexedDB) return reject(new Error('no indexedDB'));
      const req = global.indexedDB.open('tm-teacher-homework-cache', 1);
      req.onupgradeneeded = function () { req.result.createObjectStore('kv'); };
      req.onsuccess = function () { const db = req.result; db.onversionchange = function () { db.close(); subCacheDb = null; }; resolve(db); };
      req.onerror = function () { reject(req.error); };
    }).catch(function (e) { subCacheDb = null; throw e; });
    return subCacheDb;
  }
  function subCacheRun(mode, work) {
    return subCacheOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        const tx = db.transaction('kv', mode), req = work(tx.objectStore('kv'));
        tx.oncomplete = function () { resolve(req && req.result); };
        tx.onerror = tx.onabort = function () { reject(tx.error); };
      });
    }).catch(function () { return undefined; });
  }
  const subCacheGet = function (key) { return subCacheRun('readonly', function (s) { return s.get(key); }); };
  const subCachePut = function (key, value) { return subCacheRun('readwrite', function (s) { return s.put(value, key); }); };
  const subCacheDrop = function (key) { return subCacheRun('readwrite', function (s) { return s.delete(key); }); };
  const scopeOf = function (me) { return [me.teacherId, me.schoolId].join('|') + '|'; };
  const unreachable = function (e) {
    return (global.navigator && global.navigator.onLine === false) || !!e && (e.code === 'network' || e.code === 'offline' || e.code === 'rate_limited' || e.code === 'server');
  };

  function teacherViewer() {
    const me = identity();
    if (!isTeacherRole(me.role) && !/^headteacher$|^admin$/i.test(String(me.role || ''))) {
      throw makeError('forbidden', 'Only teachers and authorized school leaders can view submissions.');
    }
    return me;
  }

  function getTeacherSubmissions(assignmentId, options) {
    options = options || {};
    return guard('getTeacherSubmissions', function () {
      const me = teacherViewer();
      if (!assignmentId || !state.server || typeof state.server.listTeacherSubmissions !== 'function') {
        throw makeError('not_configured', 'The teacher submission service is not available.');
      }
      // The inbox is always asked from the server (students may have handed in); the saved copy is for offline.
      const key = scopeOf(me) + 'inbox:' + assignmentId + ':' + (options.cursor || '');
      return state.server.listTeacherSubmissions(assignmentId, options).then(function (result) {
        subCachePut(key, result);
        return result;
      }, function (error) {
        if (!unreachable(error)) throw error;
        return subCacheGet(key).then(function (saved) { if (!saved) throw error; return saved; });
      });
    });
  }

  function withAnswerPhotos(me, assignmentId, studentId, result) {
    const submission = result && result.submission;
    const answers = submission && submission.answers || {};
    const photoIds = Array.from(new Set(Object.keys(answers).reduce(function (all, key) {
      const value = answers[key];
      return all.concat(value && typeof value === 'object' && Array.isArray(value.photos) ? value.photos : []);
    }, [])));
    if (!photoIds.length) return Promise.resolve(result);
    const scope = scopeOf(me), urls = {}, missing = [];
    const link = function (id, blob) { photoLinks[id] = photoLinks[id] || global.URL.createObjectURL(blob); urls[id] = photoLinks[id]; };
    const done = function (problem) {
      submission.answerPhotoUrls = urls;
      // Typed answers must stay markable even if the photo links could not be fetched.
      if (problem) submission.answerPhotoError = problem.message || 'The photos could not be loaded.';
      return result;
    };
    return Promise.all(photoIds.map(function (id) {
      return subCacheGet(scope + 'photo:' + id).then(function (blob) { if (blob) link(id, blob); else missing.push(id); });
    })).then(function () {
      if (!missing.length) return done();
      if (typeof state.server.getTeacherSubmissionPhotos !== 'function') throw makeError('not_configured', 'The secure student-photo viewer is not available.');
      return state.server.getTeacherSubmissionPhotos(assignmentId, studentId, missing).then(function (response) {
        return Promise.all(Object.keys(response && response.urls || {}).map(function (id) {
          const url = response.urls[id].url;
          return global.fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' }).then(function (r) {
            if (!r.ok) throw new Error('photo');
            return r.blob();
          }).then(function (blob) { link(id, blob); return subCachePut(scope + 'photo:' + id, blob); }).catch(function () { urls[id] = url; });
        })).then(function () { return done(); });
      }).catch(done);
    });
  }

  // The server is always asked, with the version held here; when nothing changed it answers in a word (two reads
  // instead of the whole submission, guide and history) and the copy on this device is shown.
  function getTeacherSubmission(assignmentId, studentId, options) {
    options = options || {};
    return guard('getTeacherSubmission', function () {
      const me = teacherViewer();
      if (!assignmentId || !studentId || !state.server || typeof state.server.getTeacherSubmission !== 'function') {
        throw makeError('invalid', 'The assignment and student are required.');
      }
      const key = scopeOf(me) + 'submission:' + assignmentId + ':' + studentId;
      return subCacheGet(key).then(function (saved) {
        const have = saved && !options.force && saved.result && saved.result.stamp || '';
        return state.server.getTeacherSubmission(assignmentId, studentId, have).then(function (result) {
          if (result && result.unchanged && saved) return saved.result;
          subCachePut(key, { result: JSON.parse(JSON.stringify(result)) });
          return result;
        }, function (error) {
          if (saved && !options.force && unreachable(error)) return saved.result;
          throw error;
        });
      }).then(function (result) { return withAnswerPhotos(me, assignmentId, studentId, result); });
    });
  }

  function saveTeacherMark(assignmentId, studentId, payload) {
    return guard('saveTeacherMark', function () {
      const me = identity();
      if (!isTeacherRole(me.role) && !/^headteacher$|^admin$/i.test(String(me.role || ''))) {
        throw makeError('forbidden', 'Only teachers and authorized school leaders can mark submissions.');
      }
      if (!assignmentId || !studentId || !payload || !state.server || typeof state.server.saveTeacherMark !== 'function') {
        throw makeError('invalid', 'The assignment, student and marks are required.');
      }
      const key = scopeOf(me) + 'submission:' + assignmentId + ':' + studentId;
      // Whatever happens to the request, the saved copy may now be out of date.
      return subCacheDrop(key).then(function () { return state.server.saveTeacherMark(assignmentId, studentId, payload); });
    });
  }

  // Notifications: the database record is the source of truth; these only read and acknowledge it.
  const notificationCall = function (operation, method, args) {
    return guard(operation, function () {
      identity();
      if (!state.server || typeof state.server[method] !== 'function') throw makeError('not_configured', 'Notifications are not available.');
      return state.server[method].apply(state.server, args || []);
    });
  };
  const getUnreadNotificationCount = function () { return notificationCall('getUnreadNotificationCount', 'getUnreadCount'); };
  const listNotifications = function (options) { return notificationCall('listNotifications', 'listNotifications', [options]); };
  const markNotificationRead = function (id) { return notificationCall('markNotificationRead', 'markNotificationRead', [id]); };
  const markAllNotificationsRead = function () { return notificationCall('markAllNotificationsRead', 'markAllNotificationsRead'); };

  function subscribeToAssignments(filters, callback) {
    filters = filters || {};
    let me;
    try { me = identity(); } catch (error) { callback(report(error, 'subscribeToAssignments'), []); return function () {}; }
    return state.api.onSnapshot(buildQuery(me, filters), function (snap) { callback(null, refine(rows(snap), filters)); },
      function (error) { callback(report(mapFirestore(error), 'subscribeToAssignments'), []); });
  }

  /* ── publication journal (so an interrupted publish can be tidied up) ── */

  function journalRead(uid) { try { return JSON.parse(global.localStorage.getItem(JOURNAL + uid) || '[]'); } catch (e) { return []; } }
  function journalWrite(uid, list) { try { global.localStorage.setItem(JOURNAL + uid, JSON.stringify(list)); } catch (e) { /* storage unavailable */ } }
  const journalAdd = function (uid, entry) { journalWrite(uid, journalRead(uid).concat(entry)); };
  const journalDrop = function (uid, publishId) { journalWrite(uid, journalRead(uid).filter(function (e) { return e.publishId !== publishId; })); };

  // An upload that never reached the commit is discarded; one that did is left alone.
  function recoverInterrupted() {
    let me;
    try { me = identity(); } catch (error) { return Promise.resolve(); }
    const stale = journalRead(me.teacherId).filter(function (e) { return Date.now() - e.at > STALE_MS && !locks.has(e.assignmentId); });
    return stale.reduce(function (chain, entry) {
      return chain.then(function () {
        return state.api.getDoc(assignmentRef(me.schoolId, entry.assignmentId)).then(function (snap) {
          if (snap.exists() && snap.data().publishId === entry.publishId) return journalDrop(me.teacherId, entry.publishId);
          return state.server.discardUpload({ assignmentId: entry.assignmentId, publishId: entry.publishId })
            .catch(function (error) { if (error.code !== 'not_found') throw error; })
            .then(function () { journalDrop(me.teacherId, entry.publishId); });
        });
      }).catch(function () { /* try again next time */ });
    }, Promise.resolve());
  }

  /* ── publication ─────────────────────────────────────────────────── */

  function sha256(blob) {
    if (!global.crypto || !global.crypto.subtle) return Promise.reject(makeError('invalid', 'This browser cannot verify files securely. Use HTTPS or a newer browser.'));
    return blob.arrayBuffer().then(function (buffer) { return global.crypto.subtle.digest('SHA-256', buffer); }).then(function (digest) {
      return Array.prototype.map.call(new Uint8Array(digest), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    });
  }
  function assertNoNestedArrays(value, path) {
    if (Array.isArray(value)) value.forEach(function (item, i) {
      if (Array.isArray(item)) throw makeError('invalid', 'Internal error: nested lists cannot be stored (' + path + '[' + i + ']).');
      assertNoNestedArrays(item, path + '[' + i + ']');
    });
    else if (value && typeof value === 'object') Object.keys(value).forEach(function (k) { assertNoNestedArrays(value[k], path + '.' + k); });
  }
  const clean = function (value) { return JSON.parse(JSON.stringify(value)); };

  // A stable content fingerprint makes an unchanged assignment idempotent.
  // Random local IDs and publication metadata are excluded; uploaded file hashes
  // are included so replacing a paper, image or diagram counts as a real change.
  function fingerprintValue(value) {
    const ignored = new Set(['id', 'schoolId', 'teacherId', 'createdAt', 'updatedAt', 'revision',
      'publication', 'schemaVersion', 'status', 'paperId', 'imageId', 'resourceId',
      'attachmentId', 'annotationId']);
    if (Array.isArray(value)) return value.map(fingerprintValue);
    if (!value || typeof value !== 'object') return value;
    const out = {};
    Object.keys(value).sort().forEach(function (key) {
      if (!ignored.has(key)) out[key] = fingerprintValue(value[key]);
    });
    return out;
  }
  function contentFingerprint(draft, files) {
    const fileParts = (files || []).map(function (f) {
      return { kind: f.kind, name: f.name, type: f.type, size: f.size, sha256: f.sha256 };
    }).sort(function (a, b) {
      return JSON.stringify(a).localeCompare(JSON.stringify(b));
    });
    const payload = JSON.stringify({ draft: fingerprintValue(draft), files: fileParts });
    return sha256(new Blob([payload], { type: 'application/json' }));
  }

  // Turns a validated local draft into: the learner-safe record, the teacher key, and the files to store.
  function prepare(draft, blobs) {
    const view = Authoring().toLearnerView(draft);
    const key = Authoring().toTeacherKey(draft);
    const files = [];
    const add = function (kind, resourceId, name, blob) {
      return sha256(blob).then(function (hash) {
        files.push({ resourceId: resourceId, kind: kind, name: String(name).slice(0, 180), type: blob.type || 'application/octet-stream', size: blob.size, sha256: hash, blob: blob });
        return hash;
      });
    };
    const need = function (id, what) { if (!blobs[id]) throw makeError('invalid', what + ' is missing from this device. Remove it and add it again.'); return blobs[id]; };
    let chain = Promise.resolve();
    view.attachments.forEach(function (a) { chain = chain.then(function () { return add('attachment', a.id, a.name, need(a.id, a.name)); }); });
    view.questions.forEach(function (q, i) {
      (q.media || []).forEach(function (m) { chain = chain.then(function () { return add('question-media', m.id, m.name, need(m.id, m.name)); }); });
      if (!q.diagram) return;
      const source = draft.questions[i].diagram;
      chain = chain.then(function () {
        const original = need(source.imageId, 'The diagram image for question ' + (i + 1));
        const redact = Diagram().needsRedaction(source);
        // The original travels untouched unless covers or a crop must keep part of it from learners.
        return (redact ? Diagram().redactedBase(original, source) : Promise.resolve(original)).then(function (base) {
          const imageId = redact ? makeId() : source.imageId;
          return add('diagram-image', imageId, 'diagram-' + (i + 1), base).then(function (hash) {
            const learner = Object.assign({}, q.diagram);
            delete learner.imageId;
            const pkg = {
              schema: 'teachmate.diagram-package', version: 1, diagram: learner,
              image: { resourceId: imageId, type: base.type, size: base.size, sha256: hash }, redacted: redact,
              rendering: { coordinates: 'normalized to the original image', sizes: 'fraction of the longer side' }
            };
            const packageId = makeId();
            q.diagram = { packageResource: packageId };
            return add('diagram-package', packageId, 'diagram-package-' + (i + 1) + '.json', new Blob([JSON.stringify(pkg)], { type: 'application/json' }));
          });
        });
      });
    });
    return chain.then(function () {
      const total = files.reduce(function (sum, f) { return sum + f.size; }, 0);
      if (files.some(function (f) { return f.size > MAX_FILE; }) || total > MAX_TOTAL) throw makeError('invalid', 'The files are too large to publish (15 MB per file, 30 MB in total).');
      return { view: view, key: key, files: files };
    });
  }

  function buildRecords(me, draft, prepared, publishId, fingerprint) {
    const view = prepared.view;
    const resources = {};
    prepared.files.forEach(function (f) { resources[f.resourceId] = { kind: f.kind, name: f.name, type: f.type, size: f.size, sha256: f.sha256 }; });
    const record = clean({
      id: draft.id, schemaVersion: SCHEMA, schoolId: me.schoolId, teacherId: me.teacherId,
      title: view.title, className: view.className, subject: view.subject, topic: view.topic,
      learningObjectives: view.learningObjectives, instructions: view.instructions, assessmentInstructions: view.assessmentInstructions,
      paper: view.paper ? { attachmentId: view.paper.attachmentId, title: view.paper.title } : null, paperInstructions: view.paperInstructions || '',
      dueAt: new Date(view.dueAt).toISOString(), estimatedMinutes: Number(view.estimatedMinutes), allowLate: !!view.allowLate, lateNote: view.lateNote || '',
      totalMarks: view.totalMarks, questionCount: view.questions.length,
      questions: view.questions.map(function (q) {
        const item = Object.assign({}, q);
        if (item.media) item.media = item.media.map(function (m) { return { resource: m.id, name: m.name }; });
        return item;
      }),
      attachments: view.attachments.map(function (a) { return { resource: a.id, name: a.name, type: a.type, size: a.size }; }),
      resources: resources, publishId: publishId, contentFingerprint: fingerprint
    });
    const key = clean({
      schemaVersion: SCHEMA, assignmentId: draft.id, schoolId: me.schoolId, teacherId: me.teacherId, publishId: publishId,
      questions: prepared.key.questions.map(function (q) {
        const item = Object.assign({}, q);
        if (item.teacherAnnotations) { item.teacherAnnotationsJson = JSON.stringify(item.teacherAnnotations); delete item.teacherAnnotations; } // Firestore forbids nested lists
        return item;
      })
    });
    assertNoNestedArrays(record, 'assignment'); assertNoNestedArrays(key, 'key');
    if (JSON.stringify(record).length > MAX_DOC_BYTES) throw makeError('invalid', 'This assignment has too much text to publish. Shorten some questions.');
    return { record: record, key: key };
  }

  // Sign, upload directly to object storage, then have Render verify every object.
  function uploadDiagramPackage(packageData) {
    packageData = packageData || {};
    const files = packageData.files || [];
    const progress = packageData.onProgress || function () {};
    const total = files.reduce(function (sum, f) { return sum + f.size; }, 0) || 1;
    const sent = {};
    const report_ = function () {
      const done = Object.keys(sent).reduce(function (sum, k) { return sum + sent[k]; }, 0);
      progress({ text: 'Uploading files (' + Math.round(done / 1048576 * 10) / 10 + ' of ' + Math.round(total / 1048576 * 10) / 10 + ' MB)…', pct: 15 + 70 * done / total });
    };
    return state.server.signUploads({
      assignmentId: packageData.assignmentId, publishId: packageData.publishId,
      resources: files.map(function (f) { return { id: f.resourceId, kind: f.kind, name: f.name, contentType: f.type, size: f.size, sha256: f.sha256 }; })
    }).then(function (signed) {
      const queue = files.slice();
      const worker = function () {
        const file = queue.shift();
        if (!file) return Promise.resolve();
        const target = (signed.uploads || []).find(function (u) { return u.id === file.resourceId; });
        if (!target) return Promise.reject(makeError('server', 'The service did not return an upload address for ' + file.name + '.'));
        return state.server.uploadObject(target, file.blob, { onProgress: function (loaded) { sent[file.resourceId] = loaded; report_(); } })
          .then(function () { sent[file.resourceId] = file.size; report_(); return worker(); });
      };
      return Promise.all([worker(), worker(), worker()]);
    }).then(function () {
      progress({ text: 'Checking the uploaded files…', pct: 88 });
      return state.server.verifyUploads({ assignmentId: packageData.assignmentId, publishId: packageData.publishId });
    });
  }

  // options: { blobs (required), onProgress }
  function publishAssignment(draft, options) {
    options = options || {};
    const progress = options.onProgress || function () {};
    const blobs = options.blobs || {};
    let me, publishId, uploaded = false, committed = null;
    return guard('publishAssignment', function () {
      me = identity();
      if (!isTeacherRole(me.role)) throw makeError('forbidden', 'Only teachers can publish assignments.');
      if (!state.server.isConfigured()) throw makeError('not_configured', 'Publishing is not set up yet.');
      if (!draft || draft.schoolId !== me.schoolId || draft.teacherId !== me.teacherId) throw makeError('forbidden', 'This draft belongs to a different account.');
      const check = Authoring().validateDraft(draft, blobs);
      if (!check.valid) throw makeError('invalid', 'Finish the highlighted details first: ' + check.errors[0].message, null, check.errors);
      if (locks.has(draft.id)) throw makeError('conflict', 'This assignment is already being published.');
      locks.add(draft.id);
      publishId = makeId();
      journalAdd(me.teacherId, { assignmentId: draft.id, publishId: publishId, at: Date.now() });
      progress({ text: 'Preparing diagrams and files…', pct: 5 });
      return prepare(draft, blobs).then(function (prepared) {
        return contentFingerprint(draft, prepared.files).then(function (fingerprint) {
          const records = buildRecords(me, draft, prepared, publishId, fingerprint);
          // Check before uploading. The transaction below repeats this check to
          // close the race between simultaneous devices or browser tabs.
          return state.api.getDocs(buildQuery(me, { scope: 'mine' })).then(function (existing) {
            const duplicate = rows(existing).some(function (item) {
              return item.id !== draft.id && item.contentFingerprint === fingerprint;
            });
            if (duplicate) throw makeError('conflict', 'This assignment has already been published to this class. No duplicate was created.');
            return state.api.getDoc(assignmentRef(me.schoolId, draft.id));
          }).then(function (existing) {
            if (existing.exists() && existing.data().contentFingerprint === fingerprint) {
              throw makeError('conflict', 'This assignment has already been published. No duplicate was created.');
            }
            return records;
          });
        }).then(function (records) {
        // Text-only assignments have no objects to upload. Skip the signing and
        // verification endpoints (which require at least one resource), but
        // continue through the same Firestore publication transaction.
        const upload = prepared.files.length
          ? uploadDiagramPackage({ assignmentId: draft.id, publishId: publishId, files: prepared.files, onProgress: progress }).then(function () {
              uploaded = true;
            })
          : Promise.resolve().then(function () {
              uploaded = true; // Nothing was uploaded, so failure cleanup has no objects to discard.
            });
        return upload.then(function () {
          progress({ text: 'Publishing…', pct: 94 });
          return commitPublication(me, draft, records);
        });
        });
      }).then(function (result) {
        committed = result;
        journalDrop(me.teacherId, publishId);
        progress({ text: 'Tidying up…', pct: 98 });
        return state.server.releaseSuperseded({ assignmentId: draft.id, keepPublishId: publishId }).then(function () { return []; }, function () {
          return ['Old file versions will be removed later.'];
        });
      }).then(function (warnings) {
        progress({ text: 'Done', pct: 100 });
        return { assignmentId: draft.id, revision: committed.revision, publishId: publishId, publishedAt: committed.publishedAt, contentFingerprint: committed.contentFingerprint, warnings: warnings };
      }).catch(function (error) {
        const definite = ['invalid', 'conflict', 'forbidden', 'not_configured', 'offline', 'auth'].indexOf(error.code) >= 0 || !uploaded;
        if (!committed && me && publishId && definite) {
          // Nothing was committed: remove what was uploaded. If that fails the journal retries it later.
          return state.server.discardUpload({ assignmentId: draft.id, publishId: publishId }).then(function () { journalDrop(me.teacherId, publishId); }, function () { /* kept in journal */ })
            .then(function () { throw error; });
        }
        if (!committed && error.code === 'network') error.message += ' Publishing may not have finished; TeachMate will check again next time.';
        throw error;
      }).finally(function () { locks.delete(draft.id); });
    });
  }

  function commitPublication(me, draft, records) {
    const ref = assignmentRef(me.schoolId, draft.id);
    const kRef = keyRef(me.schoolId, me.teacherId, draft.id);
    let outcome = null;
    return state.api.runTransaction(state.db, function (tx) {
      return tx.get(ref).then(function (snap) {
        // Firestore transactions can only read documents, not queries. Identical copies are
        // already refused by the getDocs check in publishAssignment().
        const now = nowIso();
        const known = draft.publication && draft.publication.assignmentId === draft.id ? draft.publication.revision : null;
        let revision = 1, status = 'published', firstPublishedAt = now, createdAt = draft.createdAt || now;
        if (snap.exists()) {
          const current = snap.data();
          if (current.teacherId !== me.teacherId) throw makeError('forbidden', 'This assignment belongs to another teacher.');
          if (known === null || current.revision !== known) throw makeError('conflict', 'This assignment was published or changed somewhere else. Open it from Drafts on the original device, or save your work as a copy.');
          if (current.status === 'archived') throw makeError('invalid', 'This assignment is archived. Restore it before publishing changes.');
          if (current.contentFingerprint && current.contentFingerprint === records.record.contentFingerprint) {
            throw makeError('conflict', 'This assignment has already been published. No duplicate was created.');
          }
          revision = current.revision + 1; status = current.status; firstPublishedAt = current.firstPublishedAt || now; createdAt = current.createdAt || createdAt;
        } else if (known !== null) {
          throw makeError('conflict', 'This assignment was deleted somewhere else, so the update was not published.');
        }
        outcome = { revision: revision, publishedAt: now, contentFingerprint: records.record.contentFingerprint };
        tx.set(ref, Object.assign({}, records.record, { status: status, revision: revision, createdAt: createdAt, firstPublishedAt: firstPublishedAt, publishedAt: now, updatedAt: now }));
        tx.set(kRef, Object.assign({}, records.key, { revision: revision, updatedAt: now }));
      });
    }).then(function () { return outcome; });
  }

  /* ── lifecycle ───────────────────────────────────────────────────── */

  function changeAssignmentStatus(assignmentId, status, options) {
    options = options || {};
    return guard('changeAssignmentStatus', function () {
      const me = identity();
      if (LIVE.indexOf(status) < 0) throw makeError('invalid', 'Unknown status "' + status + '".');
      const ref = assignmentRef(me.schoolId, assignmentId);
      return state.api.runTransaction(state.db, function (tx) {
        return tx.get(ref).then(function (snap) {
          if (!snap.exists()) throw makeError('not_found', 'That assignment could not be found.');
          const current = snap.data();
          if (options.expectedRevision !== undefined && current.revision !== options.expectedRevision) throw makeError('conflict', 'This assignment changed somewhere else. Reload and try again.');
          if (current.status === status) return;
          if ((TRANSITIONS[current.status] || []).indexOf(status) < 0) throw makeError('invalid', 'An assignment that is ' + current.status + ' cannot become ' + status + '.');
          const now = nowIso();
          const patch = { status: status, revision: current.revision + 1, updatedAt: now };
          if (status === 'closed') patch.closedAt = now;
          if (status === 'archived') patch.archivedAt = now;
          if (status === 'published') patch.reopenedAt = now;
          tx.update(ref, patch);
        });
      });
    });
  }
  const archiveAssignment = function (assignmentId, options) { return changeAssignmentStatus(assignmentId, 'archived', options); };

  // Metadata only (questions change through publishAssignment so files and key stay in step).
  function updateAssignment(assignmentId, changes, options) {
    options = options || {};
    return guard('updateAssignment', function () {
      const me = identity();
      const patch = {};
      Object.keys(changes || {}).forEach(function (field) {
        if (EDITABLE.indexOf(field) < 0) throw makeError('invalid', '"' + field + '" cannot be changed here. Publish an update from the editor instead.');
        patch[field] = changes[field];
      });
      if ('title' in patch && !String(patch.title).trim()) throw makeError('invalid', 'The title cannot be empty.');
      if ('instructions' in patch && !String(patch.instructions).trim()) throw makeError('invalid', 'The instructions cannot be empty.');
      if ('dueAt' in patch) {
        const due = new Date(patch.dueAt);
        if (!Number.isFinite(due.getTime())) throw makeError('invalid', 'Set a valid due date and time.');
        patch.dueAt = due.toISOString();
      }
      if ('estimatedMinutes' in patch) {
        patch.estimatedMinutes = Number(patch.estimatedMinutes);
        if (!(patch.estimatedMinutes >= 1 && patch.estimatedMinutes <= 1440)) throw makeError('invalid', 'Estimated time must be between 1 and 1,440 minutes.');
      }
      if ('allowLate' in patch) patch.allowLate = !!patch.allowLate;
      const ref = assignmentRef(me.schoolId, assignmentId);
      return state.api.runTransaction(state.db, function (tx) {
        return tx.get(ref).then(function (snap) {
          if (!snap.exists()) throw makeError('not_found', 'That assignment could not be found.');
          const current = snap.data();
          if (current.teacherId !== me.teacherId) throw makeError('forbidden', 'Only the teacher who published this can edit it.');
          if (options.expectedRevision !== undefined && current.revision !== options.expectedRevision) throw makeError('conflict', 'This assignment changed somewhere else. Reload and try again.');
          tx.update(ref, Object.assign({}, patch, { revision: current.revision + 1, updatedAt: nowIso() }));
        });
      });
    });
  }

  // Closed or archived assignments only. The record goes first, then its files, so no record ever points at deleted files.
  function deleteAssignment(assignmentId) {
    return guard('deleteAssignment', function () {
      const me = identity();
      const ref = assignmentRef(me.schoolId, assignmentId);
      return state.api.runTransaction(state.db, function (tx) {
        return tx.get(ref).then(function (snap) {
          if (!snap.exists()) throw makeError('not_found', 'That assignment could not be found.');
          const current = snap.data();
          if (current.status === 'published') throw makeError('invalid', 'Close or archive this assignment before deleting it.');
          tx.delete(ref);
          tx.delete(keyRef(me.schoolId, current.teacherId, assignmentId));
        });
      }).then(function () {
        return state.server.purgeAssignment({ assignmentId: assignmentId }).then(function () { return { deleted: true, filesRemoved: true }; },
          function () { return { deleted: true, filesRemoved: false }; });
      });
    });
  }

  /* ── resources (cache first: a published version never changes) ──── */

  const cacheUrl = function (schoolId, assignmentId, publishId, resourceId) {
    return 'https://tmhw.invalid/' + [schoolId, assignmentId, publishId, resourceId].map(encodeURIComponent).join('/');
  };
  function cacheGet(url) {
    if (!global.caches) return Promise.resolve(null);
    return global.caches.open(CACHE_NAME).then(function (c) { return c.match(url); }).then(function (r) { return r ? r.blob() : null; }).catch(function () { return null; });
  }
  function cachePut(url, blob) {
    if (!global.caches) return Promise.resolve();
    return global.caches.open(CACHE_NAME).then(function (c) { return c.put(url, new Response(blob, { headers: { 'Content-Type': blob.type || 'application/octet-stream' } })); }).catch(function () { /* storage full: still usable this time */ });
  }

  function fetchVerified(assignment, resourceId, retried) {
    const meta = assignment.resources && assignment.resources[resourceId];
    return state.server.signDownloads({ assignmentId: assignment.id, resourceIds: [resourceId] }).then(function (signed) {
      const target = signed.urls && signed.urls[resourceId];
      if (!target) throw makeError('server', 'The service did not return a download address.');
      return state.server.downloadObject(target.url);
    }).then(function (blob) {
      if (blob.size !== meta.size) throw makeError('corrupt', 'A downloaded file is incomplete. Try again.');
      return sha256(blob).then(function (hash) {
        if (hash !== meta.sha256) throw makeError('corrupt', 'A downloaded file did not match what the teacher published. Try again.');
        return blob;
      });
    }).catch(function (error) {
      if (error.code === 'expired' && !retried) return fetchVerified(assignment, resourceId, true);
      throw error;
    });
  }

  // Any stored file of a published assignment: attachment, question image, diagram image or package.
  function getResource(assignmentId, resourceId, options) {
    return guard('getResource', function () {
      const me = identity();
      return Promise.resolve(options && options.assignment ? options.assignment : getAssignment(assignmentId)).then(function (assignment) {
        const meta = assignment.resources && assignment.resources[resourceId];
        if (!meta) throw makeError('not_found', 'That file is not part of this assignment.');
        const url = cacheUrl(me.schoolId, assignment.id, assignment.publishId, resourceId);
        return cacheGet(url).then(function (cached) {
          if (cached) return cached;
          return fetchVerified(assignment, resourceId).then(function (blob) { return cachePut(url, blob).then(function () { return blob; }); });
        });
      });
    });
  }

  // Everything needed to draw a diagram question with diagram_editor.js (Figure).
  function getDiagramPackage(assignmentId, resourceId) {
    return guard('getDiagramPackage', function () {
      return getAssignment(assignmentId).then(function (assignment) {
        const meta = assignment.resources && assignment.resources[resourceId];
        if (!meta || meta.kind !== 'diagram-package') throw makeError('not_found', 'That diagram is not part of this assignment.');
        return getResource(assignmentId, resourceId, { assignment: assignment }).then(function (blob) { return blob.text(); }).then(function (json) {
          let pkg;
          try { pkg = JSON.parse(json); } catch (e) { throw makeError('corrupt', 'The diagram description is damaged.', e); }
          if (!pkg || pkg.schema !== 'teachmate.diagram-package' || !pkg.image || !pkg.diagram) throw makeError('corrupt', 'The diagram description is damaged.');
          if (pkg.version > 1) throw makeError('invalid', 'This diagram was made with a newer TeachMate. Please update the app.');
          return getResource(assignmentId, pkg.image.resourceId, { assignment: assignment }).then(function (image) {
            if (image.size !== pkg.image.size) throw makeError('corrupt', 'The diagram image is incomplete.');
            return { package: pkg, imageBlob: image, diagram: Diagram().normalize(Object.assign({}, pkg.diagram, { imageId: pkg.image.resourceId })), redacted: !!pkg.redacted };
          });
        });
      });
    });
  }

  /* ── status ──────────────────────────────────────────────────────── */

  function getStatus() {
    return Object.freeze({
      name: MODULE, version: VERSION, status: state.status,
      configured: state.status === 'ready' && state.server.isConfigured(),
      canPublish: canPublish(),
      online: !(global.navigator && global.navigator.onLine === false)
    });
  }

  function api_() { return global[MODULE]; }

  global[MODULE] = Object.freeze({
    name: MODULE, version: VERSION,
    initialize: initialize, getStatus: getStatus, canPublish: canPublish,
    getAssignments: getAssignments, getAssignment: getAssignment, getTeacherSubmissions: getTeacherSubmissions, getTeacherSubmission: getTeacherSubmission, saveTeacherMark: saveTeacherMark, subscribeToAssignments: subscribeToAssignments,
    getUnreadNotificationCount: getUnreadNotificationCount, listNotifications: listNotifications, markNotificationRead: markNotificationRead, markAllNotificationsRead: markAllNotificationsRead,
    publishAssignment: publishAssignment, updateAssignment: updateAssignment,
    changeAssignmentStatus: changeAssignmentStatus, archiveAssignment: archiveAssignment, deleteAssignment: deleteAssignment,
    uploadDiagramPackage: uploadDiagramPackage, getDiagramPackage: getDiagramPackage, getResource: getResource,
    recoverInterrupted: recoverInterrupted
  });
})(window);
