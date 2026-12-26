/**
 * TeachMate Homework — Assignment Creation Studio
 * File: homework/authoring.js   (diagram engine: homework/diagram_editor.js)
 *
 * Uses the host application's React runtime. Drafts and their files are stored
 * in a dedicated IndexedDB database, scoped by school and teacher. No Firebase
 * app, authentication state or remote writes are created.
 *
 * Sections: 1 storage · 2 data model · 3 validation · 4 learner view
 *           5 question editors · 6 preview · 7 studio shell and autosave
 */
(function (global) {
  'use strict';

  const MODULE = 'TeachMateHomeworkAuthoring';
  const DB_NAME = 'TeachMateHomeworkAuthoring';
  const DB_VERSION = 2;
  const STORE = 'drafts';
  const FILES = 'files';
  const SCHEMA = 2;
  const MAX_FILE_BYTES = 15 * 1024 * 1024;
  const MAX_TOTAL_FILES = 30 * 1024 * 1024;
  const IMAGE_TYPES = /^image\/(png|jpeg|webp)$/i;
  /* Native offline notation is loaded by index.html as homework/math_editor.js. */

  const MATERIAL_TYPES = /^(image\/(png|jpeg|webp|gif)|application\/pdf|application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document|application\/msword)$/i;

  const TYPES = [
    { id: 'multiple_choice', label: 'Multiple choice', note: 'One correct option', icon: '◉' },
    { id: 'multiple_select', label: 'Multiple select', note: 'Several correct options', icon: '☑' },
    { id: 'short_answer', label: 'Short answer', note: 'A few words or a sentence', icon: '✎' },
    { id: 'long_answer', label: 'Extended response', note: 'Essay or explanation', icon: '¶' },
    { id: 'true_false', label: 'True or false', note: 'Judge a statement', icon: '✓✗' },
    { id: 'fill_blank', label: 'Fill in the blank', note: 'Complete a sentence', icon: '▁' },
    { id: 'diagram', label: 'Diagram or image', note: 'Label, measure, interpret, draw', icon: '⌖' },
    { id: 'matching', label: 'Matching', note: 'Pair items together', icon: '⇄' },
    { id: 'ordering', label: 'Ordering', note: 'Put items in sequence', icon: '↕' },
    { id: 'numerical', label: 'Numerical response', note: 'A value with tolerance', icon: '123' },
    { id: 'paper_question', label: 'Past paper question', note: 'A question printed in the uploaded paper', icon: '📄' }
  ];
  const DIAGRAM_MODES = [
    { id: 'identify', label: 'Identify', note: 'Learners name the parts you mark X, Y, Z.', prompt: 'Study the diagram below. Identify the parts labelled.' },
    { id: 'label', label: 'Label', note: 'Learners supply labels for unmarked parts.', prompt: 'Label the parts indicated on the diagram.' },
    { id: 'explain', label: 'Explain', note: 'Learners explain a process or structure.', prompt: 'Explain what the diagram shows.' },
    { id: 'measure', label: 'Measure', note: 'Learners read or calculate distances, angles or values.', prompt: 'Use the diagram to find the following.' },
    { id: 'interpret', label: 'Interpret', note: 'Learners analyse a graph, map or drawing.', prompt: 'Study the figure and answer the question.' },
    { id: 'draw', label: 'Draw', note: 'Learners draw their own diagram or annotate yours.', prompt: 'Draw on the diagram to show your answer.' }
  ];

  /* ═══ 1. Storage ═════════════════════════════════════════════════════ */

  let databasePromise = null;

  function openDatabase() {
    if (!global.indexedDB) return Promise.reject(new Error('Local draft storage is not available in this browser.'));
    if (databasePromise) return databasePromise;
    databasePromise = new Promise(function (resolve, reject) {
      const request = global.indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = function () {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const store = db.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex('owner', ['schoolId', 'teacherId'], { unique: false });
          store.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(FILES)) {
          db.createObjectStore(FILES, { keyPath: 'key' }).createIndex('draftId', 'draftId', { unique: false });
        }
      };
      request.onsuccess = function () {
        const db = request.result;
        db.onversionchange = function () { db.close(); databasePromise = null; };
        resolve(db);
      };
      request.onerror = function () { reject(request.error || new Error('Could not open local draft storage.')); };
      request.onblocked = function () { reject(new Error('Local draft storage is busy in another TeachMate tab. Close the other tab and try again.')); };
    }).catch(function (error) {
      databasePromise = null;
      throw error;
    });
    return databasePromise;
  }

  // Resolves only after the transaction has completed.
  function transact(mode, action) {
    return openDatabase().then(function (db) {
      return new Promise(function (resolve, reject) {
        const tx = db.transaction([STORE, FILES], mode);
        const out = { value: undefined, error: null };
        tx.oncomplete = function () { resolve(out.value); };
        tx.onerror = tx.onabort = function () {
          const error = out.error || tx.error;
          if (error && error.name === 'QuotaExceededError') reject(new Error('This device is out of storage space. Remove a large attachment or free some space, then save again.'));
          else reject(error || new Error('The local draft operation failed.'));
        };
        try { action(tx.objectStore(STORE), tx.objectStore(FILES), out, tx); }
        catch (error) { out.error = error; tx.abort(); }
      });
    });
  }

  function owns(draft, schoolId, teacherId) {
    return !!draft && draft.schoolId === schoolId && draft.teacherId === teacherId;
  }

  // Draft and files are written in one transaction, with ownership and revision checks.
  function saveRecord(draft, blobs, baseRevision) {
    return transact('readwrite', function (drafts, files, out, tx) {
      const fail = function (name, message) { out.error = new Error(message); out.error.name = name; tx.abort(); };
      drafts.get(draft.id).onsuccess = function (event) {
        const existing = event.target.result;
        if (existing && !owns(existing, draft.schoolId, draft.teacherId)) return fail('OwnerError', 'This draft belongs to another teacher account and was not changed.');
        if (existing && (existing.revision || 0) !== baseRevision) return fail('ConflictError', 'This draft was changed in another tab.');
        if (!existing && baseRevision > 0) return fail('ConflictError', 'This draft was deleted elsewhere.');
        const wanted = referencedFiles(draft);
        const record = Object.assign({}, draft, { revision: baseRevision + 1 });
        files.index('draftId').getAllKeys(draft.id).onsuccess = function (e) {
          const have = new Set(e.target.result);
          wanted.forEach(function (fileId) {
            const key = draft.id + '/' + fileId;
            if (!have.has(key) && blobs[fileId]) files.put({ key: key, draftId: draft.id, fileId: fileId, blob: blobs[fileId] });
            have.delete(key);
          });
          have.forEach(function (key) { files.delete(key); });
          drafts.put(record);
        };
        out.value = record;
      };
    });
  }

  function loadRecord(id, schoolId, teacherId) {
    return transact('readonly', function (drafts, files, out) {
      drafts.get(id).onsuccess = function (event) {
        const draft = event.target.result;
        if (!owns(draft, schoolId, teacherId)) return;
        out.value = { draft: draft, blobs: {} };
        // schema 1 kept attachment blobs inside the draft; they move on the next save
        (draft.attachments || []).forEach(function (a) { if (a.blob) out.value.blobs[a.id] = a.blob; });
        files.index('draftId').getAll(id).onsuccess = function (e) {
          e.target.result.forEach(function (row) { out.value.blobs[row.fileId] = row.blob; });
        };
      };
    });
  }

  function getDraft(id, schoolId, teacherId) {
    return transact('readonly', function (drafts, files, out) {
      drafts.get(id).onsuccess = function (e) {
        const record = e.target.result;
        out.value = owns(record, schoolId, teacherId) ? record : undefined;
      };
    });
  }

  function listDrafts(schoolId, teacherId) {
    return transact('readonly', function (drafts, files, out) {
      drafts.index('owner').getAll([schoolId, teacherId]).onsuccess = function (e) { out.value = e.target.result; };
    }).then(function (items) {
      return (items || []).sort(function (a, b) { return String(b.updatedAt).localeCompare(String(a.updatedAt)); });
    });
  }

  function removeDraft(id, schoolId, teacherId) {
    return transact('readwrite', function (drafts, files, out, tx) {
      drafts.get(id).onsuccess = function (event) {
        if (!owns(event.target.result, schoolId, teacherId)) {
          out.error = new Error('This draft could not be found for the current teacher.');
          tx.abort();
          return;
        }
        drafts.delete(id);
        files.index('draftId').getAllKeys(id).onsuccess = function (e) { e.target.result.forEach(function (key) { files.delete(key); }); };
      };
    });
  }

  /* ═══ 2. Data model ══════════════════════════════════════════════════ */

  function makeId() {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') return global.crypto.randomUUID();
    return 'hw-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }
  const text = function (value) { return String(value == null ? '' : value).trim(); };
  const classKey = function (value) { return text(value).replace(/\\s+/g, '_').toLowerCase(); };
  const blank = function () { return { id: makeId(), text: '' }; };
  const newPair = function () { return { id: makeId(), left: '', right: '' }; };
  const newItem = function (extra) { return Object.assign({ id: makeId(), label: '', answer: '', alternatives: '', marks: 1, tolerance: '', unit: '', guidance: '' }, extra); };

  function makeQuestion(type) {
    return {
      id: makeId(), type: type, prompt: '', instructions: '', marks: 1, required: true, media: [],
      options: type === 'multiple_choice' || type === 'multiple_select' ? [blank(), blank(), blank(), blank()] : [],
      correctOptionId: '', correctOptionIds: [], expectedAnswer: '', rubric: '', tolerance: '', unit: '',
      pairs: type === 'matching' ? [newPair(), newPair(), newPair()] : [],
      items: type === 'ordering' ? [blank(), blank(), blank()] : [],
      mode: 'identify', diagram: null, parts: [], responseMethod: 'draw', paperRef: ''
    };
  }

  // Diagram parts follow the lettered markers; measure items are managed by the teacher.
  function syncDiagram(q) {
    if (q.type !== 'diagram') return q;
    let parts = q.parts || [];
    if (q.mode === 'identify' || q.mode === 'label') {
      const markers = q.diagram ? q.diagram.annotations.filter(function (a) { return a.type === 'marker'; }) : [];
      parts = markers.map(function (m) {
        const found = (q.parts || []).find(function (p) { return p.annotationId === m.id; });
        return Object.assign(found || newItem({ annotationId: m.id }), { label: m.text });
      });
    }
    const itemised = q.mode === 'identify' || q.mode === 'label' || q.mode === 'measure';
    const marks = itemised ? parts.reduce(function (sum, p) { return sum + (Number(p.marks) || 0); }, 0) : q.marks;
    // never drop typed answers: undoing a deleted marker or switching mode back restores them
    const keep = (q.parts || []).filter(function (p) { return !parts.some(function (n) { return n.id === p.id; }); });
    return Object.assign({}, q, { parts: parts.concat(keep), marks: marks });
  }
  function activeParts(q) {
    if (q.mode === 'measure') return (q.parts || []).filter(function (p) { return !p.annotationId; });
    if (q.mode !== 'identify' && q.mode !== 'label') return [];
    const ids = new Set(q.diagram ? q.diagram.annotations.map(function (a) { return a.id; }) : []);
    return (q.parts || []).filter(function (p) { return ids.has(p.annotationId); });
  }

  // Past paper breakdown: the questions and sub-questions the teacher will mark one by one.
  function paperParts(q) {
    return q.type === 'paper_question' ? (q.parts || []).filter(function (p) { return text(p.label) || text(p.marks); }) : [];
  }
  // Reads a typed outline such as "1[4] 4(a)[2] 4(b)[4] 11(b)(i)[3]" into labelled parts with marks.
  function parsePaperQuick(value) {
    const out = [];
    const re = /([A-Za-z]{0,2}\s?\d+(?:\s*\(\s*[A-Za-z0-9]{1,4}\s*\))*)\s*(?:\[\s*(\d+(?:\.\d+)?)\s*\]|[=:]\s*(\d+(?:\.\d+)?)\b)/g;
    let m;
    while ((m = re.exec(String(value || ''))) && out.length < 200) {
      const marks = Number(m[2] != null ? m[2] : m[3]);
      if (!(marks > 0)) continue;
      out.push({ label: m[1].replace(/\s+/g, '').slice(0, 40), marks: marks });
    }
    return out;
  }
  // Groups the flat list under its question number ("4(a)" and "4(b)" belong to question 4).
  function paperGroupKey(label, index) {
    const m = /^\s*([A-Za-z]{0,2}\s?\d+)/.exec(String(label || ''));
    return m ? m[1].replace(/\s+/g, '').toUpperCase() : '#' + index;
  }
  function paperGroupList(parts) {
    const order = [], map = {};
    (parts || []).forEach(function (p, i) {
      const k = paperGroupKey(p.label, i);
      if (!map[k]) { map[k] = { key: k, marks: 0, size: 0 }; order.push(map[k]); }
      map[k].marks = Math.round((map[k].marks + (Number(p.marks) || 0)) * 100) / 100;
      map[k].size += 1;
    });
    return order;
  }
  // The "answer N of these" rule the teacher set, limited to questions that still exist in the list.
  function paperRule(q, parts) {
    const keys = paperGroupList(parts || q.parts || []).map(function (g) { return g.key; });
    const optional = (q.optional || []).filter(function (k) { return keys.indexOf(k) >= 0; });
    if (!optional.length) return null;
    return { optional: optional, pick: Math.max(1, Math.min(optional.length, Math.floor(Number(q.pick)) || 1)) };
  }
  // Marks that can be earned: everything compulsory, plus the largest N optional questions.
  function paperMax(q, parts) {
    const rule = paperRule(q, parts), groups = paperGroupList(parts);
    if (!rule) return partsTotal(parts);
    const sum = function (list) { return list.reduce(function (t, x) { return t + x; }, 0); };
    const compulsory = groups.filter(function (g) { return rule.optional.indexOf(g.key) < 0; }).map(function (g) { return g.marks; });
    const best = groups.filter(function (g) { return rule.optional.indexOf(g.key) >= 0; }).map(function (g) { return g.marks; }).sort(function (a, b) { return b - a; }).slice(0, rule.pick);
    return Math.round((sum(compulsory) + sum(best)) * 100) / 100;
  }
  // "1B 2A 3D" or "BADCA" into letters for numbered multiple-choice items.
  function parseChoiceKey(value) {
    const out = []; const text = String(value || '');
    const re = /(\d{1,3})\s*[.):\-]?\s*([A-Ea-e])(?![A-Za-z])/g; let m;
    while ((m = re.exec(text)) && out.length < 200) out.push({ n: Number(m[1]), letter: m[2].toUpperCase() });
    if (!out.length && /^[\sA-Ea-e,]+$/.test(text)) text.replace(/[A-Ea-e]/g, function (c) { out.push({ n: out.length + 1, letter: c.toUpperCase() }); return c; });
    return out;
  }
  // How deep a label sits: "4" is 0, "4(a)" is 1, "11(b)(i)" is 2.
  function paperDepth(label) {
    const m = /^\s*[A-Za-z]{0,2}\s?\d+\s*(.*)$/.exec(String(label || ''));
    return m && m[1] ? Math.min(2, (m[1].match(/\(/g) || []).length) : 0;
  }
  function partsTotal(parts) { return Math.round(parts.reduce(function (sum, p) { return sum + (Number(p.marks) || 0); }, 0) * 100) / 100; }
  function nextPartLabel(parts, sub) {
    const last = parts.length ? String(parts[parts.length - 1].label || '') : '';
    const match = /^(\d+)\s*(?:\(?([a-z])\)?)?/i.exec(last);
    const number = match ? Number(match[1]) : parts.length;
    if (!sub) return String(number + 1);
    return (number || 1) + '(' + (match && match[2] ? String.fromCharCode(match[2].toLowerCase().charCodeAt(0) + 1) : 'a') + ')';
  }

  function referencedFiles(draft) {
    const ids = new Set((draft.attachments || []).map(function (a) { return a.id; }));
    (draft.questions || []).forEach(function (q) {
      (q.media || []).forEach(function (m) { ids.add(m.id); });
      if (q.diagram && q.diagram.imageId) ids.add(q.diagram.imageId);
    });
    return ids;
  }

  // Migrates any older draft without discarding fields. Ownership always comes from the signed-in context.
  function normalizeDraft(source, context) {
    const s = source && source.schemaVersion ? source : {};
    const questions = (s.questions || []).map(function (q) { return Object.assign(makeQuestion(q.type), q); });
    if (s.paperId && !questions.some(function (q) { return q.type === 'paper_question'; })) {
      const response = makeQuestion('paper_question');
      response.prompt = 'Write your answers to the questions specified in the assignment instructions.';
      response.paperAuto = true;
      questions.push(response);
    }
    return Object.assign({}, s, {
      id: s.id || makeId(),
      schoolId: context.schoolId,
      teacherId: context.teacherId,
      title: s.title || '', className: s.className || '', subject: s.subject || '', topic: s.topic || '',
      learningObjectives: s.learningObjectives || '', instructions: s.instructions || '',
      assessmentInstructions: s.assessmentInstructions || '',
      paperInstructions: s.paperInstructions || '',
      dueAt: s.dueAt || '',
      estimatedMinutes: s.estimatedMinutes === undefined ? 30 : s.estimatedMinutes,
      allowLate: !!s.allowLate, lateNote: s.lateNote || '',
      attachments: (s.attachments || []).map(function (a) { return { id: a.id, name: a.name, type: a.type, size: a.size }; }),
      paperId: s.paperId || '', paperTitle: s.paperTitle || '',
      questions: questions,
      createdAt: s.createdAt || new Date().toISOString(),
      updatedAt: s.updatedAt || new Date().toISOString(),
      revision: s.revision || 0,
      status: 'draft',
      schemaVersion: SCHEMA
    });
  }

  // datetime-local values are wall-clock times, not UTC timestamps.
  // Parse their components explicitly so device timezone parsing cannot shift them.
  function parseLocalDateTime(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(value || ''));
    if (!match) return NaN;
    const parts = match.slice(1).map(Number);
    const date = new Date(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], 0, 0);
    if (date.getFullYear() !== parts[0] || date.getMonth() !== parts[1] - 1 ||
        date.getDate() !== parts[2] || date.getHours() !== parts[3] ||
        date.getMinutes() !== parts[4]) return NaN;
    return date.getTime();
  }

  function localDateTimeNow() {
    const d = new Date();
    const pad = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function totalMarks(draft) {
    return Math.round(draft.questions.reduce(function (sum, q) { return sum + (Number(q.marks) || 0); }, 0) * 100) / 100;
  }
  function fileBytes(draft, blobs) {
    const seen = new Map();
    draft.attachments.forEach(function (a) { seen.set(a.id, a.size || 0); });
    draft.questions.forEach(function (q) {
      q.media.forEach(function (m) { seen.set(m.id, m.size || 0); });
      if (q.diagram && q.diagram.imageId) {
        const blob = blobs && blobs[q.diagram.imageId];
        seen.set(q.diagram.imageId, q.diagram.imageSize || (blob && blob.size) || 0);
      }
    });
    return Array.from(seen.values()).reduce(function (a, b) { return a + b; }, 0);
  }

  /* ═══ 3. Validation ══════════════════════════════════════════════════ */

  const isNumber = function (v) { return text(v) !== '' && Number.isFinite(Number(String(v).replace(',', '.'))); };
  const validMarks = function (v) { const n = Number(v); return n > 0 && n <= 1000 && Number.isInteger(n * 2); };

  function questionErrors(q, blobs) {
    const out = [];
    const need = function (ok, message) { if (!ok) out.push(message); };
    const filled = function (list) { return (list || []).filter(function (o) { return text(o.text); }); };
    need(text(q.prompt), 'Write the question.');
    const breakdown = paperParts(q);
    if (breakdown.length) {
      need(breakdown.length <= 100, 'A past paper can have at most 100 questions and sub-questions.');
      need(breakdown.every(function (p) { return text(p.label) && validMarks(p.marks); }), 'Give every question in the list a number and marks (0.5 or more, in steps of 0.5).');
      need(new Set(breakdown.map(function (p) { return text(p.label).toLowerCase(); })).size === breakdown.length, 'Two questions in the list have the same number.');
    } else if (q.type !== 'diagram' || ['explain', 'interpret', 'draw'].indexOf(q.mode) >= 0) need(validMarks(q.marks), 'Marks must be between 0.5 and 1,000, in steps of 0.5.');
    if (q.type === 'multiple_choice' || q.type === 'multiple_select') {
      const options = filled(q.options);
      const has = function (id) { return options.some(function (o) { return o.id === id; }); };
      need(options.length >= 2, 'Provide at least two answer options.');
      // Correct answer selection is optional; teachers may mark manually.
    }
    // Expected answers are optional for every question type.
    // Fill-in-the-blank expected answers are optional.
    if (q.type === 'numerical') {
      // Numerical expected values are optional; manual marking remains available.
      need(text(q.tolerance) === '' || (isNumber(q.tolerance) && Number(String(q.tolerance).replace(',', '.')) >= 0), 'Tolerance must be zero or more.');
    }
    if (q.type === 'matching') {
      const used = q.pairs.filter(function (p) { return text(p.left) || text(p.right); });
      need(used.length >= 2 && used.every(function (p) { return text(p.left) && text(p.right); }), 'Complete at least two pairs, with both sides filled.');
    }
    if (q.type === 'ordering') need(filled(q.items).length >= 2, 'Add at least two items in the correct order.');
    if (q.type === 'diagram') {
      const d = q.diagram;
      if (!d) { if (q.mode !== 'draw') need(false, 'Upload the diagram image.'); }
      else {
        if (blobs) need(blobs[d.imageId], 'The diagram image is missing from this device. Upload it again.');
        need(d.annotations.every(function (a) { return Array.isArray(a.pts) && a.pts.length && a.pts.every(function (p) { return p[0] >= 0 && p[0] <= 1 && p[1] >= 0 && p[1] <= 1; }); }), 'A diagram mark is damaged. Open the editor and delete it.');
        need(d.annotations.every(function (a) { return (a.type !== 'marker' && a.type !== 'text') || text(a.text); }), 'Give every letter and text mark some text.');
      }
      const parts = activeParts(q);
      if (q.mode === 'identify' || q.mode === 'label') {
        if (d) need(parts.length, 'Add at least one part marker in the diagram editor.');
        const names = parts.map(function (p) { return text(p.label); });
        need(new Set(names).size === names.length, 'Each part marker needs a different letter or number.');
      }
      if (q.mode === 'measure') need(parts.length, 'Add at least one measurement to answer.');
      parts.forEach(function (p) {
        const name = (q.mode === 'measure' ? 'Measurement ' : 'Part ') + (p.label || '');
        need(text(p.answer), name + ': add the expected answer.');
        need(validMarks(p.marks), name + ': check the marks.');
        if (q.mode === 'measure' && text(p.tolerance)) need(isNumber(p.tolerance), name + ': tolerance must be a number.');
      });
    }
    if (blobs) need(q.media.every(function (m) { return blobs[m.id]; }), 'A question image is missing. Remove it and add it again.');
    return out;
  }

  // blobs is optional; when supplied, file availability is checked too.
  function validateDraft(draft, blobs) {
    const errors = [];
    const add = function (field, section, message) { errors.push({ field: field, section: section, message: message }); };
    if (!text(draft.title)) add('title', 'details', 'Add an assignment title.');
    if (!text(draft.className)) add('className', 'details', 'Choose or enter a class.');
    if (!text(draft.subject)) add('subject', 'details', 'Choose or enter a subject.');
    if (!text(draft.instructions)) add('instructions', 'details', 'Write instructions for learners.');
    // Learning objectives are optional; no validation is required.
    const due = parseLocalDateTime(draft.dueAt);
    if (!Number.isFinite(due)) add('dueAt', 'details', 'Set a valid due date and time.');
    else if (due <= Date.now()) add('dueAt', 'details', 'The due date must be in the future.');
    const minutes = Number(draft.estimatedMinutes);
    if (!(minutes >= 1 && minutes <= 1440)) add('estimatedMinutes', 'details', 'Estimated time must be between 1 and 1,440 minutes.');
    const questions = draft.questions || [];
    if (!questions.length) add('questions', 'questions', 'Add at least one question.');
    if (draft.paperId) {
      const paper = (draft.attachments || []).find(function (attachment) { return attachment.id === draft.paperId; });
      if (!paper) add('attachments', 'questions', 'The selected past paper is missing. Upload it again or choose another file.');
      else if (!/^(application\/pdf|image\/(jpeg|png))$/i.test(paper.type || '')) add('attachments', 'questions', 'Use a PDF, JPG or PNG as the past paper.');
      if (!text(draft.paperTitle)) add('paperTitle', 'questions', 'Give the past paper a title students can recognise.');
      if (!text(draft.paperInstructions)) add('paperInstructions', 'questions', 'Write the questions and instructions students must follow.');
    }
    questions.forEach(function (q, i) {
      questionErrors(Object.assign(makeQuestion(q.type), q), blobs).forEach(function (message) {
        add('question-' + q.id, 'questions', 'Question ' + (i + 1) + ': ' + message);
      });
    });
    if (blobs) (draft.attachments || []).forEach(function (a) {
      if (!blobs[a.id]) add('attachments', 'materials', a.name + ' is missing from this device. Remove it and add it again.');
    });
    const total = totalMarks({ questions: questions });
    if (total > 10000) add('questions', 'questions', 'The assignment total cannot exceed 10,000 marks.');
    return { valid: errors.length === 0, errors: errors, totalMarks: total };
  }

  /* ═══ 4. Learner view ════════════════════════════════════════════════
     An allow-list: only what a learner may see is copied. No answers,
     marking guidance or internal ids (file ids are used to load images). */

  // Stable shuffle that never returns the original order (when order matters).
  function scramble(list, seed) {
    let h = 2166136261;
    for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
    const out = list.slice();
    for (let i = out.length - 1; i > 0; i--) {
      h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0;
      const j = h % (i + 1);
      const t = out[i]; out[i] = out[j]; out[j] = t;
    }
    if (out.length > 1 && out.every(function (v, i) { return v === list[i]; })) out.push(out.shift());
    return out;
  }

  function toLearnerView(source) {
    const draft = normalizeDraft(source, source);
    const view = {};
    ['title', 'className', 'subject', 'topic', 'learningObjectives', 'instructions', 'assessmentInstructions', 'paperInstructions', 'dueAt', 'estimatedMinutes', 'allowLate', 'lateNote']
      .forEach(function (k) { view[k] = draft[k]; });
    view.totalMarks = totalMarks(draft);
    view.attachments = draft.attachments.map(function (a) { return { id: a.id, name: a.name, type: a.type, size: a.size }; });
    view.paper = draft.paperId && draft.attachments.some(function (a) { return a.id === draft.paperId; }) ? { attachmentId: draft.paperId, title: draft.paperTitle || '' } : null;
    view.questions = draft.questions.map(function (q) {
      const item = { type: q.type, prompt: q.prompt, instructions: q.instructions, marks: q.marks, required: q.required, media: q.media.map(function (m) { return { id: m.id, name: m.name }; }) };
      if (q.type === 'paper_question') {
        item.paperRef = String(q.paperRef || '').trim().slice(0, 40);
        const breakdown = paperParts(q);
        if (breakdown.length) {
          item.marks = paperMax(q, breakdown);
          item.parts = breakdown.map(function (p) { const o = { label: text(p.label).slice(0, 40), marks: Number(p.marks) }; if (p.choice) o.choice = true; return o; });
          const rule = paperRule(q, breakdown);
          if (rule) item.rule = rule;
          if (breakdown.some(function (p) { return p.choice; })) { item.answerMode = q.answerMode === 'grid' || q.answerMode === 'photo' ? q.answerMode : 'both'; item.choiceCount = q.choiceCount === 5 ? 5 : 4; }
        }
      }
      const texts = function (list) { return list.map(function (o) { return o.text; }).filter(text); };
      if (q.type === 'multiple_choice' || q.type === 'multiple_select') item.options = texts(q.options);
      if (q.type === 'numerical') item.unit = q.unit;
      if (q.type === 'matching') {
        const pairs = q.pairs.filter(function (p) { return text(p.left) && text(p.right); });
        item.left = pairs.map(function (p) { return p.left; });
        item.right = scramble(pairs.map(function (p) { return p.right; }), q.id);
      }
      if (q.type === 'ordering') item.items = scramble(texts(q.items), q.id);
      if (q.type === 'diagram') {
        item.mode = q.mode;
        item.responseMethod = q.mode === 'draw' ? q.responseMethod : '';
        // learner-safe description only: no teacher-only marks, no editor ids
        item.diagram = q.diagram ? global.TeachMateDiagramEditor.learnerDiagram(q.diagram) : null;
        item.parts = activeParts(q).map(function (p) { return { label: p.label, marks: p.marks, unit: p.unit }; });
      }
      return item;
    });
    return view;
  }

  /* Teacher-only counterpart of the learner view. Questions are matched by position. */
  function toTeacherKey(source) {
    const draft = normalizeDraft(source, source);
    return {
      questions: draft.questions.map(function (q, index) {
        const item = { index: index, type: q.type, marks: q.marks, expectedAnswer: q.expectedAnswer || '', rubric: q.rubric || '' };
        if (q.type === 'multiple_choice' || q.type === 'multiple_select') {
          const filled = q.options.filter(function (o) { return text(o.text); });
          item.correctIndexes = filled.map(function (o, i) {
            return (q.type === 'multiple_choice' ? q.correctOptionId === o.id : q.correctOptionIds.indexOf(o.id) >= 0) ? i : -1;
          }).filter(function (i) { return i >= 0; });
        }
        if (q.type === 'numerical') { item.tolerance = q.tolerance || ''; item.unit = q.unit || ''; }
        const breakdown = paperParts(q);
        if (breakdown.length) {
          item.marks = paperMax(q, breakdown);
          item.parts = breakdown.map(function (p) {
            const o = { label: text(p.label).slice(0, 40), marks: Number(p.marks) };
            if (p.choice && /^[A-E]$/.test(String(p.key || '').toUpperCase())) o.key = String(p.key).toUpperCase();
            if (Number(p.languageMarks) > 0 && Number(p.languageMarks) < Number(p.marks)) o.languageMarks = Number(p.languageMarks);
            return o;
          });
          const rule = paperRule(q, breakdown);
          if (rule) item.rule = rule;
        }
        if (q.type === 'matching') item.pairs = q.pairs.filter(function (p) { return text(p.left) && text(p.right); }).map(function (p) { return { left: p.left, right: p.right }; });
        if (q.type === 'ordering') item.order = q.items.map(function (o) { return o.text; }).filter(text);
        if (q.type === 'diagram') {
          item.mode = q.mode;
          item.parts = activeParts(q).map(function (p) { return { label: p.label, answer: p.answer, alternatives: p.alternatives || '', marks: p.marks, tolerance: p.tolerance || '', unit: p.unit || '', guidance: p.guidance || '' }; });
          item.teacherAnnotations = q.diagram ? q.diagram.annotations.filter(function (a) { return a.teacherOnly; }) : [];
        }
        return item;
      })
    };
  }

  /* ═══ React components ═══════════════════════════════════════════════ */

  function createComponent(React, html, config) {
    if (!React || typeof React.useState !== 'function' || typeof html !== 'function') {
      throw new Error('The assignment editor requires the existing React and HTM runtime.');
    }
    const Diagram = global.TeachMateDiagramEditor;
    if (!Diagram) throw new Error('The diagram editor (homework/diagram_editor.js) did not load.');
    config = config || {};
    const h = React.createElement;
    const useState = React.useState, useEffect = React.useEffect, useRef = React.useRef;
    const context = config.context || {};
    const schoolId = text(context.schoolId), teacherId = text(context.teacherId);
    if (!schoolId || !teacherId) throw new Error('A school and authenticated teacher are required to open the assignment editor.');
    const diagramKit = Diagram.create(React);

    /* ── shared native notation engine ── */
    function useMathReady() {
      const state = useState(!!global.TMNotation), ready = state[0], setReady = state[1];
      useEffect(function () {
        if (global.TMNotation) { setReady(true); return undefined; }
        const on = function () { setReady(!!global.TMNotation); };
        global.addEventListener('load', on);
        return function () { global.removeEventListener('load', on); };
      }, []);
      return ready;
    }
    function MathText(props) {
      const ready = useMathReady(), ref = useRef(null), value = props.text == null ? '' : String(props.text);
      useEffect(function () {
        const node = ref.current; if (!node) return;
        if (ready && global.TMNotation) global.TMNotation.renderInto(node, value); else node.textContent = value;
      }, [ready, value]);
      return h(props.tag || 'div', { ref: ref, className: 'tmm' + (props.className ? ' ' + props.className : '') });
    }
    function MathField(props) {
      const ready = useMathReady(), ta = useRef(null), value = props.textarea.value;
      const textarea = Object.assign({}, props.textarea, { ref: ta, 'data-tm-notation': 'true' });
      useEffect(function () {
        if (!ready || !ta.current || !global.TMNotation) return undefined;
        global.TMNotation.enhance(ta.current, function(value){if(typeof props.textarea.onChange==='function')props.textarea.onChange({target:{value:value},currentTarget:{value:value}});});
        const studio = ta.current.closest('.tma-studio'); if (studio) global.TMNotation.install(studio);
        return undefined;
      }, [ready]);
      useEffect(function () { if (ta.current && ta.current.__tmNotationRefresh) ta.current.__tmNotationRefresh(); }, [value]);
      return h('textarea', textarea);
    }
    const Figure = diagramKit.Figure, DiagramEditor = diagramKit.Editor, useObjectUrl = diagramKit.useObjectUrl;

    /* ── small building blocks ───────────────────────────────────────── */
    function Field(props) {
      return h('label', { className: 'tma-field' + (props.wide ? ' is-wide' : '') + (props.error ? ' has-error' : '') },
        h('span', { className: 'tma-label' }, props.label, props.required ? h('b', null, ' *') : null),
        props.children,
        props.hint ? h('small', { className: 'tma-hint' }, props.hint) : null,
        props.error ? h('small', { className: 'tma-error' }, props.error) : null
      );
    }
    function input(value, onChange, props) {
      return h('input', Object.assign({ type: 'text', value: value == null ? '' : value, onChange: function (e) { onChange(e.target.value); } }, props));
    }
    function area(value, onChange, props) {
      const textarea = Object.assign({ rows: 3, value: value || '', onChange: function (e) { onChange(e.target.value); } }, props);
      return h(MathField, { textarea: textarea });   // every long-text field gets the equation button and live preview
    }
    function button(label, onClick, variant, props) {
      return h('button', Object.assign({ type: 'button', className: 'tma-btn' + (variant ? ' tma-btn-' + variant : ''), onClick: onClick }, props), label);
    }
    function icon(label, symbol, onClick, props) {
      return h('button', Object.assign({ type: 'button', className: 'tma-icon', title: label, 'aria-label': label, onClick: onClick }, props), symbol);
    }
    function FilePick(props) {
      return h('label', { className: props.className || 'tma-btn tma-btn-light' },
        props.children,
        h('input', {
          type: 'file', className: 'tma-file-input', accept: props.accept, multiple: props.multiple,
          onChange: function (e) { const list = Array.prototype.slice.call(e.target.files || []); e.target.value = ''; if (list.length) props.onFiles(list); }
        })
      );
    }
    function Heading(props) {
      return h('div', { className: 'tma-heading' }, h('h2', null, props.title), props.note ? h('p', null, props.note) : null);
    }
    function Picture(props) {
      const url = useObjectUrl(props.blob);
      return url ? h('img', { src: url, alt: props.alt || '', className: 'tma-picture' }) : h('p', { className: 'tma-error' }, 'Image not available.');
    }
    function Dialog(props) {
      const ref = useRef(null);
      useEffect(function () { if (ref.current) ref.current.focus(); }, []);
      return h('div', { className: 'tma-dialog-back', onClick: function (e) { if (e.target === e.currentTarget) props.onClose(); } },
        h('div', {
          className: 'tma-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': props.title, tabIndex: -1, ref: ref,
          onKeyDown: function (e) { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); props.onClose(); } }
        },
          h('div', { className: 'tma-dialog-head' }, h('h2', null, props.title), icon('Close', '×', props.onClose)),
          props.children
        )
      );
    }

    /* ═══ 5. Question editors ══════════════════════════════════════════ */

    function listEditor(q, key, patch, config_) {
      const list = q[key];
      return h('div', { className: 'tma-list' },
        list.map(function (row, i) {
          return h('div', { className: 'tma-row', key: row.id },
            config_.lead(row, i),
            config_.fields(row, i, function (change) {
              patch({ [key]: list.map(function (r) { return r.id === row.id ? Object.assign({}, r, change) : r; }) });
            }),
            config_.reorder ? icon('Move up', '↑', function () {
              const next = list.slice(); next.splice(i - 1, 0, next.splice(i, 1)[0]); patch({ [key]: next });
            }, { disabled: i === 0 }) : null,
            icon('Remove', '×', function () { patch({ [key]: list.filter(function (r) { return r.id !== row.id; }) }); }, { disabled: list.length <= 2 })
          );
        }),
        button('+ Add ' + config_.noun, function () { patch({ [key]: list.concat(config_.make()) }); }, 'text', { disabled: list.length >= 12 })
      );
    }

    function choiceEditor(q, patch) {
      const many = q.type === 'multiple_select';
      return h('div', null,
        h('h4', null, 'Answer options ', h('span', { className: 'tma-private' }, many ? 'tick all correct' : 'select the correct one')),
        listEditor(q, 'options', patch, {
          noun: 'option', make: blank,
          lead: function (o, i) {
            const checked = many ? q.correctOptionIds.indexOf(o.id) >= 0 : q.correctOptionId === o.id;
            return h('input', {
              type: many ? 'checkbox' : 'radio', name: 'correct-' + q.id, checked: checked, 'aria-label': 'Mark option ' + (i + 1) + ' correct',
              onChange: function () {
                if (!many) patch({ correctOptionId: o.id });
                else patch({ correctOptionIds: checked ? q.correctOptionIds.filter(function (id) { return id !== o.id; }) : q.correctOptionIds.concat(o.id) });
              }
            });
          },
          fields: function (o, i, set) { return input(o.text, function (v) { set({ text: v }); }, { placeholder: 'Option ' + (i + 1), maxLength: 500, 'aria-label': 'Option ' + (i + 1) }); }
        })
      );
    }

    function DiagramQuestion(props) {
      const q = props.question, patch = props.patch, blobs = props.blobs;
      const d = q.diagram;
      const mode = DIAGRAM_MODES.find(function (m) { return m.id === q.mode; });
      const parts = activeParts(q);

      function upload(files) {
        const file = files[0];
        if (!IMAGE_TYPES.test(file.type)) return props.notify('Use a JPEG, PNG or WebP image.');
        props.addFile(file).then(function (meta) {
          if (!meta) return null;
          props.beginFileOperation();
          return Diagram.loadImage(meta.blob).then(function (img) {
            patch({ diagram: Diagram.normalize({ imageId: meta.id, imageSize: meta.size, width: img.naturalWidth, height: img.naturalHeight }) });
            if (d) props.offerUndo('Image replaced', q.id, { diagram: d, parts: q.parts });
            props.openDiagram(q.id);
          }).finally(props.endFileOperation);
        }).catch(function (error) { props.notify(error.message); });
      }

      const itemFields = function (p, i) {
        const set = function (change) { patch({ parts: q.parts.map(function (x) { return x.id === p.id ? Object.assign({}, x, change) : x; }) }); };
        const measure = q.mode === 'measure';
        return h('div', { className: 'tma-key-item', key: p.id },
          h('div', { className: 'tma-key-head' },
            h('span', { className: 'tma-badge' }, measure ? String(i + 1) : p.label || '?'),
            measure ? input(p.label, function (v) { set({ label: v }); }, { placeholder: 'What to measure, e.g. angle ABC', 'aria-label': 'Measurement name' }) : h('strong', null, 'Part ' + (p.label || '?')),
            measure ? icon('Remove measurement', '×', function () { patch({ parts: q.parts.filter(function (x) { return x.id !== p.id; }) }); }) : null
          ),
          h('div', { className: 'tma-grid' },
            h(Field, { label: 'Expected answer (teacher only)' }, input(p.answer, function (v) { set({ answer: v }); })),
            h(Field, { label: 'Marks', required: true }, input(p.marks, function (v) { set({ marks: v }); }, { type: 'number', min: 0.5, step: 0.5, inputMode: 'decimal' })),
            measure ? h(Field, { label: 'Tolerance (±)' }, input(p.tolerance, function (v) { set({ tolerance: v }); }, { inputMode: 'decimal' })) : null,
            measure ? h(Field, { label: 'Unit' }, input(p.unit, function (v) { set({ unit: v }); }, { placeholder: 'cm, °, V…' })) : null,
            h(Field, { label: 'Also accept' }, input(p.alternatives, function (v) { set({ alternatives: v }); }, { placeholder: 'Other correct wording' })),
            h(Field, { label: 'Marking note' }, input(p.guidance, function (v) { set({ guidance: v }); }))
          )
        );
      };

      return h('div', { className: 'tma-stack' },
        h('div', null,
          h('h4', null, 'How learners use the diagram'),
          h('div', { className: 'tma-chips' }, DIAGRAM_MODES.map(function (m) {
            return h('button', {
              key: m.id, type: 'button', className: 'tma-chip' + (q.mode === m.id ? ' is-active' : ''), 'aria-pressed': q.mode === m.id,
              onClick: function () {
                const suggested = !text(q.prompt) || DIAGRAM_MODES.some(function (x) { return x.prompt === q.prompt; });
                patch(Object.assign({ mode: m.id }, suggested ? { prompt: m.prompt } : {}));
              }
            }, m.label);
          })),
          h('p', { className: 'tma-hint' }, mode.note)
        ),
        d ? h('div', { className: 'tma-diagram-card' },
          h(Figure, { diagram: d, blob: blobs[d.imageId] }),
          h('div', { className: 'tma-actions-row' },
            button('Open diagram editor', function () { props.openDiagram(q.id); }, 'dark', { disabled: !blobs[d.imageId] }),
            h(FilePick, { accept: 'image/png,image/jpeg,image/webp', onFiles: upload }, 'Replace image'),
            button('Remove image', function () { patch({ diagram: null }); props.offerUndo('Image removed', q.id, { diagram: d, parts: q.parts }); }, 'light')
          )
        ) : h(FilePick, { className: 'tma-upload', accept: 'image/png,image/jpeg,image/webp', onFiles: upload },
          h('span', { className: 'tma-upload-icon' }, '+'), h('strong', null, 'Upload a diagram'), h('small', null, 'Any subject: map, circuit, graph, drawing, photo · JPEG, PNG or WebP')
        ),
        q.mode === 'identify' || q.mode === 'label' ? h('div', null,
          h('h4', null, 'Answer key ', h('span', { className: 'tma-private' }, 'teacher only')),
          parts.length ? parts.map(itemFields) : h('p', { className: 'tma-hint' }, 'Use the Part marker tool in the diagram editor. Each marker appears here for its answer.')
        ) : null,
        q.mode === 'measure' ? h('div', null,
          h('h4', null, 'Measurements to answer ', h('span', { className: 'tma-private' }, 'answers are teacher only')),
          parts.map(itemFields),
          button('+ Add measurement', function () { patch({ parts: q.parts.concat(newItem()) }); }, 'text'),
          h('p', { className: 'tma-hint' }, 'Learners may view the picture at a different size from the original, so state the scale on the diagram if they must measure lengths.')
        ) : null,
        q.mode === 'draw' ? h(Field, { label: 'How learners respond', hint: 'Online drawing and uploading need the learner response system, which is not available yet.' },
          h('select', { value: q.responseMethod, onChange: function (e) { patch({ responseMethod: e.target.value }); } },
            h('option', { value: 'draw' }, 'Draw on the image'),
            h('option', { value: 'upload' }, 'Upload a photo of their drawing'),
            h('option', { value: 'paper' }, 'Draw on paper')
          )
        ) : null,
        q.mode === 'explain' || q.mode === 'interpret' || q.mode === 'draw' ? h(Field, { label: 'Model answer (teacher only)' }, area(q.expectedAnswer, function (v) { patch({ expectedAnswer: v }); })) : null
      );
    }

    function QuestionEditor(props) {
      const q = props.question, patch = props.patch;
      const quickState = useState(''), quickText = quickState[0], setQuickText = quickState[1];
      const breakdown = q.type === 'paper_question' ? (q.parts || []) : [];
      const autoMarks = breakdown.length > 0 || (q.type === 'diagram' && ['identify', 'label', 'measure'].indexOf(q.mode) >= 0);
      const setBreakdown = function (next, extra) { patch(next.length ? Object.assign({ parts: next, marks: paperMax(Object.assign({}, q, extra || {}), next) }, extra || {}) : { parts: [], marks: 1 }); };
      const choiceQuickState = useState(''), choiceQuick = choiceQuickState[0], setChoiceQuick = choiceQuickState[1];
      const choiceEachState = useState('1'), choiceEach = choiceEachState[0], setChoiceEach = choiceEachState[1];
      const addPart = function (sub) { setBreakdown(breakdown.concat({ id: makeId(), label: nextPartLabel(breakdown, sub), marks: 1 })); };
      let body = null;
      if (q.type === 'multiple_choice' || q.type === 'multiple_select') body = choiceEditor(q, patch);
      if (q.type === 'true_false') body = h(Field, { label: 'Expected answer (teacher only)' },
        h('select', { value: q.expectedAnswer, onChange: function (e) { patch({ expectedAnswer: e.target.value }); } },
          h('option', { value: '' }, 'Choose'), h('option', { value: 'true' }, 'True'), h('option', { value: 'false' }, 'False')));
      if (q.type === 'paper_question') body = h('div', { className: 'tma-stack' },
        h('p', { className: 'tma-hint' }, 'Learners answer the paper below. They can type their work or attach up to 16 photos of handwritten answers.'),
        h('div', { className: 'tma-breakdown' },
          h('strong', null, 'Questions in this paper'),
          h('p', { className: 'tma-hint' }, 'List each question or sub-question students must answer, with its marks. Marks go on the last level only: 4(a) and 4(b), or 11(b)(i) and 11(b)(ii). You will mark them one by one.'),
          h('details', { className: 'tma-quick' },
            h('summary', null, 'Quick entry: type the whole paper at once'),
            h('p', { className: 'tma-hint' }, 'Write each item with its marks in square brackets, for example: 1[4] 2[5] 4(a)[2] 4(b)[4] 11(a)[3] 11(b)(i)[3] 11(b)(ii)[4]'),
            h('textarea', { className: 'tma-quick-text', rows: 4, value: quickText, 'aria-label': 'Paper outline', placeholder: '1[4]  2[5]  3[4]  4(a)[2]  4(b)[4]', onChange: function (e) { setQuickText(e.target.value); } }),
            h('div', { className: 'tma-breakdown-actions' },
              button('Replace list', function () { const list = parsePaperQuick(quickText); if (list.length) { setBreakdown(list.map(function (x) { return { id: makeId(), label: x.label, marks: x.marks }; })); setQuickText(''); } }, 'dark'),
              button('Add to list', function () { const list = parsePaperQuick(quickText); if (list.length) { setBreakdown(breakdown.concat(list.map(function (x) { return { id: makeId(), label: x.label, marks: x.marks }; }))); setQuickText(''); } }, 'light')),
            quickText && !parsePaperQuick(quickText).length ? h('p', { className: 'tma-hint' }, 'Nothing found yet. Use the form 4(a)[2].') : (quickText ? h('p', { className: 'tma-hint' }, parsePaperQuick(quickText).length + ' items found.') : null)),
          breakdown.map(function (part, at) {
            const change = function (p) { setBreakdown(breakdown.map(function (x, i) { return i === at ? Object.assign({}, x, p) : x; })); };
            return h('div', { className: 'tma-breakdown-item tma-depth-' + paperDepth(part.label), key: part.id || at },
              h('div', { className: 'tma-breakdown-row' },
                h('label', null, h('span', null, 'Question'), input(part.label, function (v) { change({ label: v }); }, { maxLength: 40, 'aria-label': 'Question number ' + (at + 1) })),
                h('label', null, h('span', null, 'Marks'), input(part.marks, function (v) { change({ marks: v }); }, { type: 'number', min: 0.5, max: 1000, step: 0.5, inputMode: 'decimal', 'aria-label': 'Marks for question ' + part.label })),
                icon('Remove question ' + part.label, '×', function () { setBreakdown(breakdown.filter(function (x, i) { return i !== at; })); })),
              h('div', { className: 'tma-breakdown-more' },
                h('label', null, h('span', null, 'Answered by'),
                  h('select', { value: part.choice ? 'choice' : 'written', 'aria-label': 'How ' + part.label + ' is answered', onChange: function (e) { change(e.target.value === 'choice' ? { choice: true } : { choice: false, key: '' }); } },
                    h('option', { value: 'written' }, 'Writing'), h('option', { value: 'choice' }, 'Tap A–D'))),
                part.choice ? h('label', null, h('span', null, 'Correct letter'),
                  h('select', { value: part.key || '', 'aria-label': 'Correct letter for ' + part.label, onChange: function (e) { change({ key: e.target.value }); } },
                    h('option', { value: '' }, '–'), ['A', 'B', 'C', 'D', 'E'].map(function (l) { return h('option', { key: l, value: l }, l); }))) : null,
                !part.choice ? h('label', null, h('span', null, 'Language marks'), input(part.languageMarks == null ? '' : part.languageMarks, function (v) { change({ languageMarks: v }); }, { type: 'number', min: 0, max: 100, step: 0.5, inputMode: 'decimal', placeholder: 'none', 'aria-label': 'Marks for language in ' + part.label })) : null));
          }),
          h('div', { className: 'tma-breakdown-actions' },
            button('+ Question', function () { addPart(false); }, 'dark'),
            button('+ Sub-question', function () { addPart(true); }, 'light')),
          breakdown.length ? h('p', { className: 'tma-breakdown-total' }, breakdown.length + (breakdown.length === 1 ? ' item · ' : ' items · ') + partsTotal(breakdown) + ' marks in total') : null,
          h('label', { className: 'tma-paper-total' }, h('span', null, 'Total printed on the paper (optional check)'), input(q.paperTotal == null ? '' : q.paperTotal, function (v) { patch({ paperTotal: v }); }, { type: 'number', min: 0, max: 1000, step: 0.5, inputMode: 'decimal', 'aria-label': 'Total marks printed on the paper' })),
          breakdown.length && Number(q.paperTotal) > 0 ? h('p', { className: 'tma-breakdown-total ' + (Math.abs(partsTotal(breakdown) - Number(q.paperTotal)) < 0.001 ? 'is-ok' : 'is-off') },
            Math.abs(partsTotal(breakdown) - Number(q.paperTotal)) < 0.001 ? '✓ Matches the paper total of ' + q.paperTotal : 'Your list adds up to ' + partsTotal(breakdown) + ', but the paper says ' + q.paperTotal + '. Check for a missing or extra item.') : null
        ),
        h('details', { className: 'tma-quick' },
          h('summary', null, 'Multiple-choice paper: type the answer key'),
          h('p', { className: 'tma-hint' }, 'For papers answered A, B, C or D. Type the key as 1B 2A 3D 4C … or just the letters BADC… in order. Each item becomes a tap-the-letter question.'),
          h('textarea', { className: 'tma-quick-text', rows: 3, value: choiceQuick, 'aria-label': 'Multiple-choice answer key', placeholder: '1B 2A 3D 4C 5A', onChange: function (e) { setChoiceQuick(e.target.value); } }),
          h('label', { className: 'tma-paper-total' }, h('span', null, 'Marks for each item'), input(choiceEach, function (v) { setChoiceEach(v); }, { type: 'number', min: 0.5, max: 100, step: 0.5, inputMode: 'decimal', 'aria-label': 'Marks for each multiple-choice item' })),
          h('div', { className: 'tma-breakdown-actions' },
            button('Replace list', function () { const k = parseChoiceKey(choiceQuick), each = Number(choiceEach) > 0 ? Number(choiceEach) : 1; if (k.length) { setBreakdown(k.map(function (x) { return { id: makeId(), label: String(x.n), marks: each, choice: true, key: x.letter }; })); setChoiceQuick(''); } }, 'dark'),
            button('Add to list', function () { const k = parseChoiceKey(choiceQuick), each = Number(choiceEach) > 0 ? Number(choiceEach) : 1; if (k.length) { setBreakdown(breakdown.concat(k.map(function (x) { return { id: makeId(), label: String(x.n), marks: each, choice: true, key: x.letter }; }))); setChoiceQuick(''); } }, 'light')),
          choiceQuick ? h('p', { className: 'tma-hint' }, parseChoiceKey(choiceQuick).length ? parseChoiceKey(choiceQuick).length + ' items found.' : 'Nothing found yet. Use the form 1B 2A 3D.') : null),
        breakdown.some(function (p) { return p.choice; }) ? h('div', { className: 'tma-breakdown' },
          h('strong', null, 'How learners answer the multiple-choice items'),
          h('div', { className: 'tma-grid' },
            h(Field, { label: 'Answer by' },
              h('select', { value: q.answerMode || 'both', onChange: function (e) { patch({ answerMode: e.target.value }); } },
                h('option', { value: 'both' }, 'Tapping in the app or a photo of their sheet'),
                h('option', { value: 'grid' }, 'Tapping in the app only'),
                h('option', { value: 'photo' }, 'A photo of their sheet only'))),
            h(Field, { label: 'Letters' },
              h('select', { value: String(q.choiceCount === 5 ? 5 : 4), onChange: function (e) { patch({ choiceCount: Number(e.target.value) }); } },
                h('option', { value: '4' }, 'A to D'), h('option', { value: '5' }, 'A to E')))),
          h('p', { className: 'tma-hint' }, 'Items learners tap are marked from your key when you open their work. Photos you mark yourself, and the key is shown beside each item.')) : null,
        (function () {
          const groups = paperGroupList(breakdown);
          if (groups.length < 2) return null;
          const rule = paperRule(q, breakdown);
          const toggle = function (key, on) {
            const cur = (q.optional || []).filter(function (k) { return k !== key; });
            const optional = on ? cur.concat(key) : cur;
            setBreakdown(breakdown, { optional: optional, pick: Math.max(1, Math.min(optional.length || 1, Number(q.pick) || 1)) });
          };
          return h('div', { className: 'tma-breakdown' },
            h('strong', null, 'Which questions must be answered?'),
            h('p', { className: 'tma-hint' }, 'Leave everything unticked if learners answer all questions. Tick the questions learners may choose between; the rest stay compulsory.'),
            h('div', { className: 'tma-rule-list' }, groups.map(function (g) {
              const on = !!(rule && rule.optional.indexOf(g.key) >= 0);
              return h('label', { className: 'tma-rule-item', key: g.key },
                h('input', { type: 'checkbox', checked: on, onChange: function (e) { toggle(g.key, e.target.checked); } }),
                h('span', null, 'Question ' + g.key + ' · ' + g.marks + (g.marks === 1 ? ' mark' : ' marks')),
                h('em', null, on ? 'Optional' : 'Compulsory'));
            })),
            rule ? h('div', { className: 'tma-rule-pick' },
              h('label', null, h('span', null, 'Learners answer this many of the optional questions'),
                h('select', { value: String(rule.pick), onChange: function (e) { setBreakdown(breakdown, { pick: Number(e.target.value) }); } },
                  rule.optional.map(function (_, n) { return h('option', { key: n, value: String(n + 1) }, String(n + 1)); }))),
              h('p', { className: 'tma-breakdown-total' }, 'Marks that count: ' + paperMax(q, breakdown) + ' (the best ' + rule.pick + ' of the optional questions are counted when marking)')) : null);
        })(),
        h(Field, { label: 'Expected answer or marking guidance (teacher only)', hint: 'Optional. You can also mark the submitted work manually.' }, area(q.expectedAnswer, function (v) { patch({ expectedAnswer: v }); })));
      if (q.type === 'short_answer' || q.type === 'fill_blank' || q.type === 'long_answer') {
        body = h(Field, { label: 'Expected answer (teacher only)', hint: q.type === 'fill_blank' ? 'Type ____ in the question where the blank goes. Optional; you can mark manually.' : 'Optional; you can mark manually.' },
          area(q.expectedAnswer, function (v) { patch({ expectedAnswer: v }); }));
      }
      if (q.type === 'numerical') body = h('div', { className: 'tma-grid' },
        h(Field, { label: 'Expected value (teacher only)' }, input(q.expectedAnswer, function (v) { patch({ expectedAnswer: v }); }, { inputMode: 'decimal' })),
        h(Field, { label: 'Tolerance (±)' }, input(q.tolerance, function (v) { patch({ tolerance: v }); }, { inputMode: 'decimal' })),
        h(Field, { label: 'Unit shown to learners' }, input(q.unit, function (v) { patch({ unit: v }); }, { placeholder: 'kg, m/s, K…' }))
      );
      if (q.type === 'matching') body = h('div', null,
        h('h4', null, 'Correct pairs ', h('span', { className: 'tma-private' }, 'shuffled for learners')),
        listEditor(q, 'pairs', patch, {
          noun: 'pair', make: newPair,
          lead: function (p, i) { return h('span', { className: 'tma-badge' }, i + 1); },
          fields: function (p, i, set) {
            return h('div', { className: 'tma-pair' },
              input(p.left, function (v) { set({ left: v }); }, { placeholder: 'Item', 'aria-label': 'Item ' + (i + 1) }),
              input(p.right, function (v) { set({ right: v }); }, { placeholder: 'Matches with', 'aria-label': 'Match ' + (i + 1) }));
          }
        }));
      if (q.type === 'ordering') body = h('div', null,
        h('h4', null, 'Items in the correct order ', h('span', { className: 'tma-private' }, 'shuffled for learners')),
        listEditor(q, 'items', patch, {
          noun: 'item', make: blank, reorder: true,
          lead: function (o, i) { return h('span', { className: 'tma-badge' }, i + 1); },
          fields: function (o, i, set) { return input(o.text, function (v) { set({ text: v }); }, { placeholder: 'Step ' + (i + 1), 'aria-label': 'Step ' + (i + 1) }); }
        }));
      if (q.type === 'diagram') body = h(DiagramQuestion, props);

      return h('div', { className: 'tma-card tma-stack' },
        h('div', { className: 'tma-question-head' },
          h('span', { className: 'tma-mark' }, 'Question ' + (props.index + 1)),
          h('div', { className: 'tma-actions-row' },
            icon('Move question up', '↑', function () { props.move(-1); }, { disabled: props.index === 0 }),
            icon('Move question down', '↓', function () { props.move(1); }, { disabled: props.index === props.count - 1 }),
            icon('Duplicate question', '⧉', props.duplicate),
            icon('Delete question', '×', props.remove)
          )
        ),
        props.errors.length ? h('ul', { className: 'tma-errors', role: 'alert' }, props.errors.map(function (m, i) { return h('li', { key: i }, m); })) : null,
        h('p', { className: 'tma-type-name' }, TYPES.find(function (t) { return t.id === q.type; }).label),
        h(Field, { label: 'Question', required: true }, area(q.prompt, function (v) { patch({ prompt: v }); }, { maxLength: 3000, placeholder: 'Write a clear question.' })),
        h(Field, { label: 'Instructions for this question' }, area(q.instructions, function (v) { patch({ instructions: v }); }, { rows: 2, maxLength: 1000, placeholder: 'Optional, e.g. Show your working' })),
        h('div', { className: 'tma-meta' },
          h(Field, { label: 'Marks', hint: breakdown.length ? 'Added up from the questions below' : autoMarks ? 'Added up from the parts' : '' },
            input(q.marks, function (v) { patch({ marks: v }); }, { type: 'number', min: 0.5, max: 1000, step: 0.5, inputMode: 'decimal', disabled: autoMarks })),
          h('label', { className: 'tma-check' }, h('input', { type: 'checkbox', checked: !!q.required, onChange: function (e) { patch({ required: e.target.checked }); } }), 'Required')
        ),
        body,
        h('div', null,
          q.media.map(function (m) {
            return h('div', { className: 'tma-media', key: m.id },
              h(Picture, { blob: props.blobs[m.id], alt: m.name }),
              button('Remove ' + m.name, function () {
                patch({ media: q.media.filter(function (x) { return x.id !== m.id; }) });
                props.offerUndo('Image removed', q.id, { media: q.media });
              }, 'text'));
          }),
          h(FilePick, {
            className: 'tma-btn tma-btn-text', accept: 'image/png,image/jpeg,image/webp',
            onFiles: function (files) {
              if (!IMAGE_TYPES.test(files[0].type)) return props.notify('Use a JPEG, PNG or WebP image.');
              props.addFile(files[0]).then(function (meta) {
                if (meta) patch({ media: q.media.concat({ id: meta.id, name: meta.name, type: meta.type, size: meta.size }) });
              });
            }
          }, '+ Add supporting image')
        ),
        h(Field, { label: 'Marking guidance (teacher only)' }, area(q.rubric, function (v) { patch({ rubric: v }); }, { maxLength: 3000, placeholder: 'What should a good answer include?' }))
      );
    }

    /* ═══ 6. Preview ═══════════════════════════════════════════════════ */

    function LearnerDiagram(props) {
      const [out, setOut] = useState(null);
      const [failed, setFailed] = useState(false);
      useEffect(function () {
        let alive = true;
        if (props.blob) Diagram.renderFlattened(props.blob, props.diagram).then(function (b) { if (alive) setOut(b); }).catch(function () { if (alive) setFailed(true); });
        return function () { alive = false; };
      }, [props.blob, props.diagram]);
      if (failed || !props.blob) return h('p', { className: 'tma-error' }, 'This diagram could not be displayed.');
      return out ? h(Picture, { blob: out, alt: 'Question diagram' }) : h('p', { className: 'tma-hint' }, 'Preparing diagram…');
    }

    function previewResponse(q, n) {
      const line = function (label, suffix) {
        return h('div', { className: 'tma-answer-line', key: label }, h('span', null, label), h('input', { type: 'text', disabled: true, 'aria-label': label }), suffix ? h('span', null, suffix) : null);
      };
      if (q.type === 'multiple_choice' || q.type === 'multiple_select' || q.type === 'true_false') {
        return h('div', { className: 'tma-preview-options' }, (q.type === 'true_false' ? ['True', 'False'] : q.options).map(function (o, i) {
          return h('label', { key: i }, h('input', { type: q.type === 'multiple_select' ? 'checkbox' : 'radio', disabled: true, name: 'preview-' + n }), h('span', null, o));
        }));
      }
      if (q.type === 'matching') return h('div', { className: 'tma-preview-match' },
        h('ol', null, q.left.map(function (v, i) { return h('li', { key: i }, v, ' → ____'); })),
        h('ol', { type: 'A' }, q.right.map(function (v, i) { return h('li', { key: i }, v); })));
      if (q.type === 'ordering') return h('div', null, h('p', { className: 'tma-hint' }, 'Number these in the correct order.'), q.items.map(function (v, i) {
        return h('div', { className: 'tma-answer-line', key: i }, h('input', { type: 'text', disabled: true, className: 'is-small', 'aria-label': 'Position' }), h('span', null, v));
      }));
      if (q.type === 'numerical') return line('Answer', q.unit);
      if (q.type === 'diagram') {
        if (q.parts.length) return h('div', null, q.parts.map(function (p, i) { return line(p.label || String(i + 1), p.unit); }));
        if (q.mode === 'draw') return h('div', { className: 'tma-response' }, q.responseMethod === 'paper' ? 'Draw your answer on paper.' : q.responseMethod === 'upload' ? 'Upload a photo of your drawing.' : 'Draw your answer on the diagram.');
      }
      return h('div', { className: 'tma-response' + (q.type === 'long_answer' || q.type === 'diagram' || q.type === 'paper_question' ? ' is-long' : '') }, q.type === 'paper_question' ? 'Your answer (typed, with equations, or photos of your handwritten work)' : 'Your answer');
    }

    function Preview(props) {
      const v = props.view, blobs = props.blobs;
      const due = v.dueAt ? new Date(v.dueAt).toLocaleString() : 'Not set';
      return h('div', { className: 'tma-sheet' },
        config.schoolName ? h('div', { className: 'tma-kicker' }, config.schoolName) : null,
        h('h1', null, v.title),
        h('p', { className: 'tma-hint' }, [v.className, v.subject, v.topic].filter(Boolean).join(' · ')),
        h('p', { className: 'tma-hint' }, 'Due: ' + due + ' · About ' + v.estimatedMinutes + ' minutes · ' + v.totalMarks + ' marks'),
        v.allowLate ? h('p', { className: 'tma-hint' }, 'Late submissions accepted. ' + (v.lateNote || '')) : null,
        v.learningObjectives ? h(MathText, { tag: 'p', className: 'tma-pre', text: 'Learning objectives: ' + v.learningObjectives }) : null,
        h(MathText, { tag: 'p', className: 'tma-instructions', text: v.instructions }),
        v.assessmentInstructions ? h(MathText, { tag: 'p', className: 'tma-instructions', text: v.assessmentInstructions }) : null,
        v.attachments.length ? h('div', null, h('h3', null, 'Learning materials'), v.attachments.map(function (a) { return h(FileRow, { key: a.id, file: a, blob: blobs[a.id] }); })) : null,
        v.questions.map(function (q, i) {
          return h('article', { className: 'tma-preview-question', key: i },
            h('div', { className: 'tma-preview-title' },
              h('strong', { className: 'tma-pre' }, (i + 1) + '. ', h(MathText, { tag: 'span', text: q.prompt })),
              h('span', null, q.marks + (Number(q.marks) === 1 ? ' mark' : ' marks') + (q.required ? '' : ' · optional'))),
            q.instructions ? h(MathText, { tag: 'p', className: 'tma-hint', text: q.instructions }) : null,
            q.media.map(function (m) { return h(Picture, { key: m.id, blob: blobs[m.id], alt: m.name }); }),
            q.type === 'diagram' && q.diagram ? h(LearnerDiagram, { diagram: props.source.questions[i].diagram, blob: blobs[q.diagram.imageId] }) : null,
            q.type === 'paper_question' && q.parts ? h('ul', { className: 'tma-preview-parts' }, q.parts.map(function (p, n) { return h('li', { key: n }, p.label + ' — ' + p.marks + (p.marks === 1 ? ' mark' : ' marks')); })) : null,
            previewResponse(q, i));
        })
      );
    }

    function FileRow(props) {
      const url = useObjectUrl(props.blob);
      const file = props.file;
      const canOpen = /^(image\/|application\/pdf)/.test(file.type);
      return h('div', { className: 'tma-file' },
        h('span', { className: 'tma-file-name' }, file.name),
        h('small', null, ((file.size || 0) / 1048576).toFixed(1) + ' MB'),
        url ? h('a', { href: url, target: '_blank', rel: 'noopener', download: canOpen ? undefined : file.name }, canOpen ? 'Open' : 'Download') : h('small', { className: 'tma-error' }, 'Missing'),
        props.onRemove ? icon('Remove ' + file.name, '×', props.onRemove) : null
      );
    }

    /* ═══ 7. Studio shell and autosave ═════════════════════════════════ */

    function Studio(componentProps) {
      componentProps = componentProps || {};
      const supplied = useRef(componentProps.initialDraft || config.initialDraft || null).current;
      // a click event can arrive here as "initialDraft"; only a real draft is loaded
      const existingId = supplied && supplied.schemaVersion ? supplied.id : '';
      const [draft, setDraft] = useState(function () { return normalizeDraft(existingId ? supplied : null, context); });
      const [loading, setLoading] = useState(!!existingId);
      const [loadError, setLoadError] = useState('');
      const [section, setSection] = useState('details');
      const [activeId, setActiveId] = useState('');
      const [sidebar, setSidebar] = useState(function () { return !(global.matchMedia && global.matchMedia('(max-width: 800px)').matches); });
      const [picker, setPicker] = useState(false);
      const [diagramFor, setDiagramFor] = useState('');
      const [status, setStatus] = useState({ kind: existingId ? 'saved' : 'new', text: existingId ? 'Saved on this device' : 'Not saved yet' });
      const [conflict, setConflict] = useState(false);
      const [toast, setToast] = useState(null);
      const [showErrors, setShowErrors] = useState(false);
      const [adding, setAdding] = useState(false);
      const [classes, setClasses] = useState(config.classes || []);
      const [publishing, setPublishing] = useState(null);
      const [confirmPublish, setConfirmPublish] = useState(false);
      const publishInFlight = useRef(false);

      const draftRef = useRef(draft); draftRef.current = draft;
      const blobs = useRef({});
      const version = useRef(0), savedVersion = useRef(0), revision = useRef(0);
      const chain = useRef(Promise.resolve(true));
      const timer = useRef(null), conflictRef = useRef(false), alive = useRef(true);
      const mainRef = useRef(null);
      const pendingFiles = useRef(0);
      function beginFileOperation() { pendingFiles.current++; setAdding(true); }
      function endFileOperation() { pendingFiles.current = Math.max(0, pendingFiles.current - 1); if (!pendingFiles.current && alive.current) setAdding(false); }

      useEffect(function () {
        if (!existingId) return;
        loadRecord(existingId, schoolId, teacherId).then(function (record) {
          if (!record) throw new Error('That saved assignment is no longer available.');
          blobs.current = record.blobs;
          revision.current = record.draft.revision || 0;
          const loaded = normalizeDraft(record.draft, context);
          draftRef.current = loaded;
          setDraft(loaded);
          setLoading(false);
        }).catch(function (error) { setLoadError(error.message || 'We could not open that saved assignment.'); });
      }, []);

      useEffect(function () {
        if (Array.isArray(config.classes)) {
          setClasses(config.classes.filter(function (value) { return typeof value === 'string' && text(value); }));
          return;
        }
        if (typeof global.getIndexedDB !== 'function') return;
        // Only use the signed-in teacher's assigned classes. Never expose the
        // school's complete class list as a fallback in the assignment form.
        Promise.resolve(global.getIndexedDB('userProfile', teacherId)).then(function (profile) {
          if (!alive.current || !profile) return;
          const assigned = Array.isArray(profile.assignedClasses) && profile.assignedClasses.length
            ? profile.assignedClasses : Array.isArray(profile.classes) ? profile.classes : [];
          setClasses(assigned.map(function (value) {
            return typeof value === 'string' ? text(value) : '';
          }).filter(Boolean));
        }).catch(function (error) {
          console.warn('[TeachMate Homework] Could not load this teacher\'s assigned classes:', error);
          if (alive.current) setClasses([]);
        });
      }, []);

      // Saves run one at a time. Resolves true only when IndexedDB confirmed the write.
      function save() {
        clearTimeout(timer.current);
        chain.current = chain.current.then(function () {
          if (conflictRef.current) return false;
          if (version.current === savedVersion.current && revision.current > 0) {
            if (alive.current) setStatus({ kind: 'saved', text: 'Already saved on this device · ' + new Date().toLocaleTimeString() });
            return true;
          }
          const saving = version.current;
          const snapshot = Object.assign({}, draftRef.current, { updatedAt: new Date().toISOString() });
          snapshot.complete = validateDraft(snapshot, blobs.current).valid;
          if (alive.current) setStatus({ kind: 'saving', text: 'Saving…' });
          return saveRecord(snapshot, blobs.current, revision.current).then(function (record) {
            revision.current = record.revision;
            savedVersion.current = saving;
            if (alive.current) {
              setStatus(version.current === saving ? { kind: 'saved', text: 'Saved on this device · ' + new Date().toLocaleTimeString() } : { kind: 'dirty', text: 'Unsaved changes' });
              const callback = typeof componentProps.onSaved === 'function' ? componentProps.onSaved : config.onSaved;
              if (typeof callback === 'function') callback(record);
            }
            return true;
          }).catch(function (error) {
            if (error.name === 'ConflictError') { conflictRef.current = true; if (alive.current) setConflict(true); }
            if (alive.current) setStatus({ kind: 'failed', text: 'Not saved: ' + (error.message || 'storage error') });
            return false;
          });
        }).catch(function (error) {
          if (alive.current) setStatus({ kind: 'failed', text: 'Not saved: ' + (error && error.message ? error.message : 'unexpected storage error') });
          console.error('[TeachMate Homework] Draft save failed:', error);
          return false;
        });
        return chain.current;
      }
      const saveRef = useRef(save); saveRef.current = save;

      // All edits go through here: update, mark dirty, schedule autosave.
      function change(update) {
        const next = update(draftRef.current);
        draftRef.current = next;
        version.current++;
        setDraft(next);
        if (!conflictRef.current) setStatus({ kind: 'dirty', text: 'Unsaved changes' });
        clearTimeout(timer.current);
        timer.current = setTimeout(function () { saveRef.current(); }, 1200);
      }
      const set = function (patch) { change(function (d) { return Object.assign({}, d, patch); }); };
      function handleDueDateInput(event) {
        const value = event.target.value;
        if (value !== draftRef.current.dueAt) set({ dueAt: value });
      }
      function patchQuestion(id, patch) {
        change(function (d) {
          return Object.assign({}, d, { questions: d.questions.map(function (q) { return q.id === id ? syncDiagram(Object.assign({}, q, patch)) : q; }) });
        });
      }

      useEffect(function () {
        alive.current = true;
        const flush = function () { if (version.current !== savedVersion.current) saveRef.current(); };
        const warn = function (e) { if (version.current !== savedVersion.current) { flush(); e.preventDefault(); e.returnValue = ''; } };
        const hidden = function () { if (document.visibilityState === 'hidden') flush(); };
        document.addEventListener('visibilitychange', hidden);
        global.addEventListener('pagehide', flush);
        global.addEventListener('beforeunload', warn);
        return function () {
          document.removeEventListener('visibilitychange', hidden);
          global.removeEventListener('pagehide', flush);
          global.removeEventListener('beforeunload', warn);
          flush();
          alive.current = false;
        };
      }, []);

      useEffect(function () {
        if (!toast) return undefined;
        const t = setTimeout(function () { setToast(null); }, toast.undo ? 9000 : 6000);
        return function () { clearTimeout(t); };
      }, [toast]);

      const notify = function (message) { setToast({ message: message }); };
      const offerUndo = function (message, questionId, patch) { setToast({ message: message, undo: function () { patchQuestion(questionId, patch); } }); };

      // Copies the file into memory so it survives even if the device file moves.
      function addFile(file) {
        if (file.size > MAX_FILE_BYTES) { notify(file.name + ' is larger than 15 MB.'); return Promise.resolve(null); }
        if (fileBytes(draftRef.current, blobs.current) + file.size > MAX_TOTAL_FILES) { notify('Files cannot exceed 30 MB in total.'); return Promise.resolve(null); }
        beginFileOperation();
        return file.arrayBuffer().then(function (buffer) {
          const meta = { id: makeId(), name: file.name.slice(0, 180), type: file.type, size: file.size };
          blobs.current[meta.id] = new Blob([buffer], { type: file.type });
          return Object.assign({ blob: blobs.current[meta.id] }, meta);
        }).catch(function () { notify('Could not read ' + file.name + '.'); return null; })
          .finally(function () { if (alive.current) endFileOperation(); });
      }
      function addPaper(files) {
        const file = files[0];
        if (!file) return;
        if (!/^(application\/pdf|image\/(jpeg|png))$/i.test(file.type)) { notify('Use a PDF, JPG or PNG as the past paper.'); return; }
        addFile(file).then(function (meta) {
          if (!meta) return;
          change(function (d) {
            const kept = d.attachments.filter(function (a) { return a.id !== d.paperId; });
            return Object.assign({}, d, {
              attachments: kept.concat({ id: meta.id, name: meta.name, type: meta.type, size: meta.size }),
              paperId: meta.id, paperTitle: d.paperTitle || meta.name.replace(/\.[^.]+$/, '')
            });
          });
        });
      }
      function addMaterials(files) {
        files.reduce(function (prev, file) {
          return prev.then(function () {
            if (!MATERIAL_TYPES.test(file.type)) { notify(file.name + ' is not supported. Use images, PDF or Word documents.'); return null; }
            return addFile(file).then(function (meta) {
              if (meta) change(function (d) { return Object.assign({}, d, { attachments: d.attachments.concat({ id: meta.id, name: meta.name, type: meta.type, size: meta.size }) }); });
            });
          });
        }, Promise.resolve());
      }

      function go(next, questionId) {
        setSection(next);
        if (questionId !== undefined) setActiveId(questionId);
        if (global.matchMedia && global.matchMedia('(max-width: 800px)').matches) setSidebar(false);
        if (mainRef.current) mainRef.current.scrollTop = 0;
      }

      function addQuestion(type) {
        let q = makeQuestion(type);
        if (type === 'diagram') q.prompt = DIAGRAM_MODES[0].prompt;
        if (type === 'paper_question') q.prompt = 'Answer the questions from the past paper.';
        q = syncDiagram(q);
        change(function (d) { return Object.assign({}, d, { questions: d.questions.concat(q) }); });
        setPicker(false);
        go('questions', q.id);
      }
      function moveQuestion(id, direction) {
        change(function (d) {
          const list = d.questions.slice();
          const from = list.findIndex(function (q) { return q.id === id; });
          const to = from + direction;
          if (from < 0 || to < 0 || to >= list.length) return d;
          list.splice(to, 0, list.splice(from, 1)[0]);
          return Object.assign({}, d, { questions: list });
        });
      }
      function duplicateQuestion(q) {
        const copy = Object.assign(JSON.parse(JSON.stringify(q)), { id: makeId() });
        change(function (d) {
          const list = d.questions.slice();
          list.splice(list.findIndex(function (x) { return x.id === q.id; }) + 1, 0, copy);
          return Object.assign({}, d, { questions: list });
        });
        setActiveId(copy.id);
      }
      function deleteQuestion(q) {
        const at = draftRef.current.questions.findIndex(function (x) { return x.id === q.id; });
        const old = draftRef.current;
        const dropPaper = q.type === 'paper_question' && !!old.paperId && !old.questions.some(function (x) { return x.id !== q.id && x.type === 'paper_question'; });
        change(function (d) {
          const next = Object.assign({}, d, { questions: d.questions.filter(function (x) { return x.id !== q.id; }) });
          if (dropPaper) Object.assign(next, { paperId: '', paperTitle: '', attachments: d.attachments.filter(function (a) { return a.id !== old.paperId; }) });
          return next;
        });
        const rest = draftRef.current.questions;
        setActiveId(rest.length ? rest[Math.min(at, rest.length - 1)].id : '');
        setToast({
          message: dropPaper ? 'Past paper question deleted' : 'Question deleted',
          undo: function () {
            change(function (d) {
              const list = d.questions.slice(); list.splice(at, 0, q);
              return Object.assign({}, d, { questions: list }, dropPaper ? { paperId: old.paperId, paperTitle: old.paperTitle, attachments: old.attachments } : {});
            });
            setActiveId(q.id);
          }
        });
      }

      const validation = validateDraft(draft, loading ? undefined : blobs.current);
      const fieldError = function (field) {
        if (!showErrors) return '';
        const found = validation.errors.find(function (e) { return e.field === field; });
        return found ? found.message : '';
      };
      const sectionIssues = function (id) { return validation.errors.filter(function (e) { return e.section === id; }).length; };

      function showProblems(what) {
        setShowErrors(true);
        const first = validation.errors[0];
        go(first.section, first.field.indexOf('question-') === 0 ? first.field.slice(9) : undefined);
        notify('Finish these before ' + what + ': ' + first.message);
      }

      function saveUntilCurrent() {
        return save().then(function (ok) {
          if (!ok) return false;
          return version.current === savedVersion.current ? true : saveUntilCurrent();
        });
      }

      function handleManualSave() {
        if (loading) { notify('Please wait until the assignment has finished opening.'); return; }
        if (pendingFiles.current > 0) { notify('Please wait until files finish adding before saving.'); return; }
        if (version.current === 0 && revision.current === 0) version.current = 1;
        setStatus({ kind: 'saving', text: 'Saving…' });
        saveRef.current().then(function (ok) {
          if (!ok && alive.current) notify('The draft was not saved. Check the status message above and try again.');
        }).catch(function (error) {
          console.error('[TeachMate Homework] Manual draft save failed:', error);
          if (alive.current) {
            setStatus({ kind: 'failed', text: 'Not saved: ' + (error && error.message ? error.message : 'unexpected storage error') });
            notify('The draft could not be saved. Please try again.');
          }
        });
      }

      function openPreview() {
        if (pendingFiles.current > 0) {
          notify('Wait for the file to finish adding before previewing.');
          return;
        }
        if (!validation.valid) {
          setShowErrors(true);
          const first = validation.errors[0];
          go(first.section, first.field.indexOf('question-') === 0 ? first.field.slice(9) : undefined);
          notify('Finish these before previewing: ' + first.message);
          return;
        }
        saveUntilCurrent().then(function (ok) {
          if (ok) go('preview');
          else notify('Your assignment could not be saved. Check the saving message and try again before previewing.');
        });
      }
      const publisher = config.publisher;
      const canPublish = !!(publisher && typeof publisher.available === 'function' && publisher.available());
      function startPublish() {
        if (publishInFlight.current || publishing) return;
        if (pendingFiles.current > 0) { notify('Wait for the file to finish adding before publishing.'); return; }
        if (!validation.valid) return showProblems('publishing');
        saveUntilCurrent().then(function (ok) {
          if (ok) setConfirmPublish(true);
          else notify('Your draft could not be saved on this device, so it was not published.');
        });
      }
      function runPublish() {
        if (publishInFlight.current) return;
        publishInFlight.current = true;
        setConfirmPublish(false);
        setPublishing({ text: 'Preparing…', pct: 0 });
        Promise.resolve().then(function () {
          return publisher.publish(draftRef.current, blobs.current, { onProgress: function (p) { if (alive.current) setPublishing({ text: p.text, pct: p.pct }); } });
        }).then(function (result) {
          change(function (d) { return Object.assign({}, d, { publication: { assignmentId: result.assignmentId, revision: result.revision, publishedAt: result.publishedAt, contentFingerprint: result.contentFingerprint } }); });
          save();
          setToast({ message: result.warnings && result.warnings.length ? 'Published. ' + result.warnings[0] : 'Published to your school.' });
        }).catch(function (error) {
          setToast({ message: 'Not published: ' + (error && error.message ? error.message : 'something went wrong.') });
        }).then(function () { publishInFlight.current = false; if (alive.current) setPublishing(null); });
      }
      function leave() {
        const back = function () { if (typeof componentProps.onBack === 'function') componentProps.onBack(); };
        if (version.current === savedVersion.current) return back();
        return save().then(function (ok) {
          if (ok || global.confirm('Your latest changes could not be saved. Leave and lose them?')) { savedVersion.current = version.current; back(); }
        });
      }
      function keepAsCopy() {
        conflictRef.current = false; setConflict(false);
        revision.current = 0;
        change(function (d) { return Object.assign({}, d, { id: makeId(), title: (d.title || 'Assignment') + ' (copy)' }); });
        save();
      }

      if (loadError) return h('div', { className: 'tma-studio is-message' }, h('p', null, loadError), button('Back to Homework', componentProps.onBack, 'dark'));
      if (loading) return h('div', { className: 'tma-studio is-message' }, h('p', null, 'Opening your assignment…'));

      const index = Math.max(0, draft.questions.findIndex(function (q) { return q.id === activeId; }));
      const question = draft.questions[index];
      const diagramQuestion = draft.questions.find(function (q) { return q.id === diagramFor; });

      // Shown with the past paper question itself, so the paper is not mixed up with learning materials.
      function paperPanel() {
        const paper = draft.attachments.find(function (a) { return a.id === draft.paperId; });
        return h('section', { className: 'tma-paper-panel tma-paper-inline' },
          h('h3', null, 'Past paper'),
          h(FilePick, { className: 'tma-paper-drop', accept: 'application/pdf,image/jpeg,image/png', onFiles: addPaper },
            h('span', { className: 'tma-paper-upload-icon' }, '+'),
            h('strong', null, adding ? 'Adding paper…' : paper ? 'Replace past paper' : 'Upload past paper'),
            h('small', null, 'PDF, JPG or PNG · maximum 15 MB')),
          fieldError('attachments') ? h('p', { className: 'tma-error' }, fieldError('attachments')) : null,
          paper ? h('div', { className: 'tma-paper-selected' },
            h('span', { className: 'tma-paper-file-icon' }, paper.type === 'application/pdf' ? 'PDF' : 'IMG'),
            h('div', { className: 'tma-paper-file-copy' }, h('strong', null, paper.name), h('small', null, (paper.size / 1048576).toFixed(2) + ' MB')),
            button('Remove', function () {
              const before = draft.attachments, beforePaper = draft.paperId, beforeTitle = draft.paperTitle;
              set({ attachments: before.filter(function (a) { return a.id !== beforePaper; }), paperId: '', paperTitle: '' });
              setToast({ message: 'Past paper removed', undo: function () { set({ attachments: before, paperId: beforePaper, paperTitle: beforeTitle }); } });
            }, 'ghost')
          ) : null,
          paper ? h(Field, { label: 'Paper title shown to students', required: true, error: fieldError('paperTitle') }, input(draft.paperTitle, function (v) { set({ paperTitle: v }); }, { maxLength: 120, placeholder: 'Mathematics 2024 Paper 1' })) : null,
          paper ? h(Field, { label: 'What must students answer?', required: true, error: fieldError('paperInstructions'), hint: 'Example: Answer questions 1(a), 2(b) and 4. Show all your working.' },
            area(draft.paperInstructions, function (v) { set({ paperInstructions: v }); }, { rows: 4, maxLength: 5000 })) : null
        );
      }

      const nav = [['details', 'Assignment details'], ['questions', 'Questions'], ['materials', 'Learning materials'], ['settings', 'Assessment settings'], ['preview', 'Preview']];

      let content;
      if (section === 'details') {
        content = h('div', null,
          h(Heading, { title: 'Assignment details', note: 'What the work is about and when it is due.' }),
          h('div', { className: 'tma-card tma-grid' },
            h(Field, { label: 'Assignment title', required: true, wide: true, error: fieldError('title') }, input(draft.title, function (v) { set({ title: v }); }, { maxLength: 160 })),
            h(Field, {
              label: 'Assigned class', required: true, error: fieldError('className'),
              hint: classes.length ? 'Choose one of the classes assigned to your teacher account.' : 'No classes are currently assigned to your teacher account.'
            },
              h('select', {
                value: classes.find(function (value) { return classKey(value) === classKey(draft.className); }) || (draft.className ? '__unavailable__' : ''),
                disabled: !classes.length,
                onChange: function (e) { set({ className: e.target.value === '__unavailable__' ? '' : e.target.value }); },
                'aria-label': 'Select assigned class'
              },
                h('option', { value: '' }, classes.length ? 'Select a class…' : 'No assigned classes'),
                classes.map(function (value) {
                  return h('option', { key: value, value: value }, value.replace(/_/g, ' '));
                }),
                draft.className && !classes.some(function (value) { return classKey(value) === classKey(draft.className); })
                  ? h('option', { value: '__unavailable__', disabled: true }, 'Previously selected class is no longer assigned')
                  : null
              )),
            h(Field, { label: 'Subject', required: true, error: fieldError('subject') }, input(draft.subject, function (v) { set({ subject: v }); }, { maxLength: 120 })),
            h(Field, { label: 'Topic or unit' }, input(draft.topic, function (v) { set({ topic: v }); }, { maxLength: 160 })),
            h(Field, { label: 'Due date and time', required: true, error: fieldError('dueAt') },
              h('input', {
                type: 'datetime-local', value: draft.dueAt || '', min: localDateTimeNow(),
                onInput: handleDueDateInput, onChange: handleDueDateInput,
                'aria-label': 'Assignment due date and time'
              })),
            h(Field, { label: 'Learning objectives', wide: true }, area(draft.learningObjectives, function (v) { set({ learningObjectives: v }); }, { maxLength: 1200 })),
            h(Field, { label: 'Instructions for learners', required: true, wide: true, error: fieldError('instructions') }, area(draft.instructions, function (v) { set({ instructions: v }); }, { rows: 4, maxLength: 5000 }))
          ));
      } else if (section === 'questions') {
        content = h('div', null,
          h(Heading, { title: 'Questions', note: draft.questions.length + ' question' + (draft.questions.length === 1 ? '' : 's') + ' · ' + validation.totalMarks + ' marks' }),
          question && question.type === 'paper_question' ? paperPanel() : null,
          question ? h('div', null,
            h(QuestionEditor, {
              key: question.id, question: question, index: index, count: draft.questions.length, blobs: blobs.current,
              errors: showErrors ? questionErrors(question, blobs.current) : [],
              patch: function (p) { patchQuestion(question.id, p); },
              move: function (dir) { moveQuestion(question.id, dir); },
              duplicate: function () { duplicateQuestion(question); },
              remove: function () { deleteQuestion(question); },
              addFile: addFile, notify: notify, offerUndo: offerUndo, openDiagram: setDiagramFor,
              beginFileOperation: beginFileOperation, endFileOperation: endFileOperation
            }),
            button('+ Add question', function () { setPicker(true); }, 'dark', { className: 'tma-btn tma-btn-dark tma-add' })
          ) : h('div', { className: 'tma-empty' },
            h('h3', null, 'No questions yet'), h('p', null, 'Choose from ten question types, including diagram questions for any subject.'),
            button('+ Add question', function () { setPicker(true); }, 'lime')
          ));
      } else if (section === 'materials') {
        content = h('div', { className: 'tma-paper-studio' },
          h(Heading, { title: 'Learning materials', note: 'Optional notes and reference files. Upload a past paper inside its Past paper question.' }),
          h('section', { className: 'tma-paper-panel tma-materials-panel' },
            h('div', { className: 'tma-paper-panel-head' },
              h('div', null, h('h3', null, 'Supporting learning materials'), h('p', null, 'Optional notes, diagrams and reference documents.')),
              h('span', { className: 'tma-paper-step' }, 'OPTIONAL')),
            h(FilePick, { className: 'tma-upload', multiple: true, accept: 'image/png,image/jpeg,image/webp,image/gif,application/pdf,.doc,.docx', onFiles: addMaterials },
              h('span', { className: 'tma-upload-icon' }, '+'), h('strong', null, adding ? 'Adding files…' : 'Add supporting files'), h('small', null, 'PDF, Word and images · 15 MB per file · 30 MB total')),
            h('p', { className: 'tma-hint' }, (fileBytes(draft) / 1048576).toFixed(1) + ' MB of 30 MB used'),
            fieldError('attachments') ? h('p', { className: 'tma-error' }, fieldError('attachments')) : null,
            draft.attachments.filter(function (a) { return a.id !== draft.paperId; }).map(function (a) {
              return h(FileRow, { key: a.id, file: a, blob: blobs.current[a.id], onRemove: function () {
                const before = draft.attachments;
                set({ attachments: before.filter(function (x) { return x.id !== a.id; }) });
                setToast({ message: a.name + ' removed', undo: function () { set({ attachments: before }); } });
              } });
            })
          )
        );
      } else if (section === 'settings') {
        content = h('div', null,
          h(Heading, { title: 'Assessment settings', note: 'Timing, late work and extra rules.' }),
          h('div', { className: 'tma-card tma-stack' },
            h(Field, { label: 'Estimated completion time (minutes)', error: fieldError('estimatedMinutes') }, input(draft.estimatedMinutes, function (v) { set({ estimatedMinutes: v }); }, { type: 'number', min: 1, max: 1440 })),
            h('label', { className: 'tma-check' }, h('input', { type: 'checkbox', checked: draft.allowLate, onChange: function (e) { set({ allowLate: e.target.checked }); } }), 'Allow late submissions'),
            draft.allowLate ? h(Field, { label: 'Late work note (shown to learners)' }, input(draft.lateNote, function (v) { set({ lateNote: v }); }, { placeholder: 'e.g. Up to two days late' })) : null,
            h(Field, { label: 'Additional assessment instructions' }, area(draft.assessmentInstructions, function (v) { set({ assessmentInstructions: v }); }, { maxLength: 3000 })),
            h('div', { className: 'tma-total' }, h('span', null, 'Total marks'), h('strong', null, validation.totalMarks))
          ));
      } else {
        content = validation.valid
          ? h(Preview, { view: toLearnerView(draft), blobs: blobs.current, source: draft })
          : h('div', { className: 'tma-empty' }, h('h3', null, 'Not ready to preview'), h('ul', { className: 'tma-errors' }, validation.errors.map(function (e, i) { return h('li', { key: i }, e.message); })));
      }

      return h('div', { className: 'tma-studio' },
        h('div', { className: 'tma-top' },
          icon('Show or hide sections', '☰', function () { setSidebar(!sidebar); }, { 'aria-expanded': sidebar }),
          h('div', { className: 'tma-top-title' },
            h('strong', null, draft.title || 'Untitled assignment'),
            h('small', { className: 'tma-status is-' + status.kind, role: 'status' }, status.text + (draft.publication ? ' · Published, revision ' + draft.publication.revision : ''))),
          button('← Homework', leave, 'light')
        ),
        conflict ? h('div', { className: 'tma-banner', role: 'alert' },
          h('span', null, 'This assignment was changed elsewhere, so your edits here are not being saved over it.'),
          button('Save mine as a copy', keepAsCopy, 'dark')) : null,
        h('div', { className: 'tma-body' },
          sidebar ? h('div', { className: 'tma-scrim', onClick: function () { setSidebar(false); } }) : null,
          sidebar ? h('nav', { className: 'tma-side', 'aria-label': 'Assignment sections' },
            nav.map(function (n) {
              const issues = sectionIssues(n[0]);
              return h(React.Fragment, { key: n[0] },
                h('button', {
                  type: 'button', className: 'tma-nav' + (section === n[0] ? ' is-active' : ''), 'aria-current': section === n[0] ? 'page' : undefined,
                  onClick: function () { if (n[0] === 'preview') openPreview(); else go(n[0]); }
                }, h('span', null, n[1]), issues ? h('em', { title: issues + ' to finish' }, issues) : null),
                n[0] === 'questions' ? h('div', { className: 'tma-qlist' }, draft.questions.map(function (q, i) {
                  return h('button', {
                    key: q.id, type: 'button', className: 'tma-qlink' + (section === 'questions' && question.id === q.id ? ' is-active' : ''),
                    onClick: function () { go('questions', q.id); }
                  }, h('b', null, i + 1), h('span', null, q.prompt || TYPES.find(function (t) { return t.id === q.type; }).label), questionErrors(q, blobs.current).length ? h('i', { title: 'Incomplete' }) : null);
                })) : null
              );
            })
          ) : null,
          h('main', { className: 'tma-main', ref: mainRef }, h('div', { className: 'tma-content' }, content))
        ),
        h('div', { className: 'tma-bar' },
          h('span', { className: 'tma-bar-info' }, validation.totalMarks + ' marks · ' + (validation.valid ? 'Ready to preview' : 'Incomplete: ' + validation.errors.length + ' to finish')),
          button(status.kind === 'saving' ? 'Saving…' : 'Save draft', handleManualSave, 'light', { disabled: status.kind === 'saving' || loading || adding }),
          section === 'preview' ? button('Continue editing', function () { go('questions'); }, canPublish ? 'light' : 'lime') : button('Next and preview assignment', openPreview, canPublish ? 'light' : 'lime'),
          canPublish ? button(draft.publication ? 'Publish update' : 'Publish', startPublish, 'lime', { disabled: !!publishing || loading || adding }) : null
        ),
        picker ? h(Dialog, { title: 'Choose a question type', onClose: function () { setPicker(false); } },
          h('div', { className: 'tma-types' }, TYPES.map(function (t, i) {
            return h('button', { key: t.id, type: 'button', className: 'tma-type tma-tone-' + (i % 4), onClick: function () { addQuestion(t.id); } },
              h('span', { className: 'tma-type-icon', 'aria-hidden': true }, t.icon), h('strong', null, t.label), h('small', null, t.note));
          }))) : null,
        diagramQuestion && diagramQuestion.diagram ? h(DiagramEditor, {
          diagram: diagramQuestion.diagram, blob: blobs.current[diagramQuestion.diagram.imageId],
          initialTool: !diagramQuestion.diagram.annotations.length && (diagramQuestion.mode === 'identify' || diagramQuestion.mode === 'label') ? 'marker' : 'select',
          onChange: function (d) { patchQuestion(diagramQuestion.id, { diagram: d }); },
          onClose: function () { setDiagramFor(''); }
        }) : null,
        confirmPublish ? h(Dialog, { title: draft.publication ? 'Publish this update?' : 'Publish this assignment?', onClose: function () { setConfirmPublish(false); } },
          h('p', null, 'Everyone in your school who can view assignments will see it. Answers and marking guidance stay private to you.'),
          h('p', { className: 'tma-hint' }, 'Diagrams and files are uploaded first. The assignment appears only after they are all verified.'),
          h('div', { className: 'tma-actions-row' }, button('Publish now', runPublish, 'lime', { disabled: !!publishing || publishInFlight.current }), button('Cancel', function () { setConfirmPublish(false); }, 'light'))) : null,
        publishing ? h('div', { className: 'tma-dialog-back' }, h('div', { className: 'tma-dialog', role: 'alertdialog', 'aria-label': 'Publishing', 'aria-live': 'polite' },
          h('h2', null, 'Publishing…'), h('p', null, publishing.text),
          h('div', { className: 'tma-progress', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(publishing.pct || 0) }, h('i', { style: { width: Math.round(publishing.pct || 0) + '%' } })),
          h('p', { className: 'tma-hint' }, 'Keep this page open until it finishes.'))) : null,
        toast ? h('div', { className: 'tma-toast', role: 'status' }, h('span', null, toast.message),
          toast.undo ? button('Undo', function () { toast.undo(); setToast(null); }, 'lime') : null) : null
      );
    }

    /* The studio is portalled into the open full-screen Homework page, so it
       fills the screen yet hides with that page without losing any work. */
    return function AssignmentAuthoring(props) {
      const anchor = useRef(null);
      const [host, setHost] = useState(null);
      useEffect(function () {
        const page = anchor.current && anchor.current.closest('.tm-fp');
        const node = document.createElement('div');
        node.className = 'tma-host';
        (page || document.body).appendChild(node);
        setHost(node);
        return function () { setTimeout(function () { node.remove(); }, 0); };
      }, []);
      const ReactDOM = global.ReactDOM;
      return h('div', { ref: anchor }, host ? ReactDOM.createPortal(h(Studio, props), host) : null);
    };
  }

  global[MODULE] = Object.freeze({
    version: '2.1.0',
    createComponent: createComponent,
    listDrafts: listDrafts,
    getDraft: getDraft,
    removeDraft: removeDraft,
    validateDraft: validateDraft,
    toLearnerView: toLearnerView,
    toTeacherKey: toTeacherKey
  });
})(window);
