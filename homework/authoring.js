/**
 * TeachMate Homework — Assignment Authoring
 * File: homework/authoring.js
 *
 * React component factory. Uses the host application's existing React runtime.
 * Drafts are stored locally in a dedicated IndexedDB database, scoped by school
 * and teacher. No Firebase app, authentication state, or remote writes are created.
 */
(function (global) {
  'use strict';

  const MODULE = 'TeachMateHomeworkAuthoring';
  const DB_NAME = 'TeachMateHomeworkAuthoring';
  const DB_VERSION = 1;
  const STORE = 'drafts';
  const MAX_FILE_BYTES = 15 * 1024 * 1024;
  const MAX_TOTAL_FILES = 30 * 1024 * 1024;
  const TYPES = [
    { id: 'multiple_choice', label: 'Multiple choice' },
    { id: 'short_answer', label: 'Short answer' },
    { id: 'long_answer', label: 'Extended response' },
    { id: 'true_false', label: 'True or false' },
    { id: 'fill_blank', label: 'Fill in the blank' }
  ];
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
      };
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || new Error('Could not open local draft storage.')); };
      request.onblocked = function () { reject(new Error('Local draft storage is busy in another TeachMate tab. Close the other tab and try again.')); };
    }).catch(function (error) {
      databasePromise = null;
      throw error;
    });
    return databasePromise;
  }

  function transact(mode, action) {
    return openDatabase().then(function (db) {
      return new Promise(function (resolve, reject) {
        const tx = db.transaction(STORE, mode);
        const store = tx.objectStore(STORE);
        let result;
        try { result = action(store); }
        catch (error) { reject(error); return; }
        tx.oncomplete = function () { resolve(result && result.result !== undefined ? result.result : result); };
        tx.onerror = function () { reject(tx.error || new Error('The local draft operation failed.')); };
        tx.onabort = function () { reject(tx.error || new Error('The local draft operation was cancelled.')); };
      });
    });
  }

  function putDraft(draft) {
    return transact('readwrite', function (store) { return store.put(draft); });
  }

  function getDraft(id) {
    return transact('readonly', function (store) { return store.get(id); });
  }

  function listDrafts(schoolId, teacherId) {
    return transact('readonly', function (store) {
      return store.index('owner').getAll([schoolId, teacherId]);
    }).then(function (items) {
      return (items || []).sort(function (a, b) { return String(b.updatedAt).localeCompare(String(a.updatedAt)); });
    });
  }

  function removeDraft(id, schoolId, teacherId) {
    return getDraft(id).then(function (draft) {
      if (!draft || draft.schoolId !== schoolId || draft.teacherId !== teacherId) {
        throw new Error('This draft could not be found for the current teacher.');
      }
      return transact('readwrite', function (store) { return store.delete(id); });
    });
  }

  function makeId() {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') return global.crypto.randomUUID();
    return 'hw-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function cleanText(value, max) {
    return String(value == null ? '' : value).replace(/\r\n/g, '\n').trim().slice(0, max || 10000);
  }

  function makeQuestion(type) {
    const q = {
      id: makeId(),
      type: type || 'multiple_choice',
      prompt: '',
      marks: 1,
      required: true,
      options: type === 'multiple_choice' ? [
        { id: makeId(), text: '' }, { id: makeId(), text: '' },
        { id: makeId(), text: '' }, { id: makeId(), text: '' }
      ] : [],
      correctOptionId: '',
      expectedAnswer: '',
      rubric: ''
    };
    return q;
  }

  function normalizeDraft(draft, context) {
    const source = draft || {};
    return {
      id: source.id || makeId(),
      schoolId: context.schoolId,
      teacherId: context.teacherId,
      title: cleanText(source.title, 160),
      className: cleanText(source.className, 120),
      subject: cleanText(source.subject, 120),
      topic: cleanText(source.topic, 160),
      learningObjectives: cleanText(source.learningObjectives, 1200),
      instructions: cleanText(source.instructions, 5000),
      dueAt: source.dueAt || '',
      estimatedMinutes: Number(source.estimatedMinutes) || 30,
      allowLate: !!source.allowLate,
      attachments: Array.isArray(source.attachments) ? source.attachments : [],
      questions: Array.isArray(source.questions) && source.questions.length ? source.questions : [makeQuestion('multiple_choice')],
      createdAt: source.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: 'draft',
      schemaVersion: 1
    };
  }

  function validateDraft(draft) {
    const errors = [];
    if (!draft.title.trim()) errors.push({ field: 'title', message: 'Add an assignment title.' });
    if (!draft.className.trim()) errors.push({ field: 'className', message: 'Choose or enter a class.' });
    if (!draft.subject.trim()) errors.push({ field: 'subject', message: 'Choose or enter a subject.' });
    if (!draft.instructions.trim()) errors.push({ field: 'instructions', message: 'Write instructions for learners.' });
    const dueTime = draft.dueAt ? new Date(draft.dueAt).getTime() : NaN;
    if (!draft.dueAt || !Number.isFinite(dueTime)) errors.push({ field: 'dueAt', message: 'Set a valid due date and time.' });
    else if (dueTime <= Date.now()) errors.push({ field: 'dueAt', message: 'The due date must be in the future.' });
    if (!draft.questions.length) errors.push({ field: 'questions', message: 'Add at least one question.' });
    draft.questions.forEach(function (q, index) {
      const prefix = 'Question ' + (index + 1) + ': ';
      if (!cleanText(q.prompt, 3000)) errors.push({ field: 'question-' + q.id, message: prefix + 'write the question.' });
      if (!Number.isInteger(Number(q.marks)) || Number(q.marks) < 1 || Number(q.marks) > 1000) errors.push({ field: 'question-' + q.id, message: prefix + 'marks must be a whole number from 1 to 1,000.' });
      if (q.type === 'multiple_choice') {
        const options = (q.options || []).filter(function (o) { return cleanText(o.text, 500); });
        if (options.length < 2) errors.push({ field: 'question-' + q.id, message: prefix + 'provide at least two answer options.' });
        if (q.correctOptionId && !options.some(function (o) { return o.id === q.correctOptionId; })) errors.push({ field: 'question-' + q.id, message: prefix + 'select a valid correct answer.' });
      }
      if (q.type === 'fill_blank' && !cleanText(q.expectedAnswer, 500)) errors.push({ field: 'question-' + q.id, message: prefix + 'add an expected answer for teacher reference.' });
    });
    draft.questions.forEach(function (q, index) {
      if (q.type === 'multiple_choice' && !q.correctOptionId) errors.push({ field: 'question-' + q.id, message: 'Question ' + (index + 1) + ': select the expected answer.' });
      if (q.type === 'true_false' && !['true', 'false'].includes(q.expectedAnswer)) errors.push({ field: 'question-' + q.id, message: 'Question ' + (index + 1) + ': choose True or False as the expected answer.' });
    });
    const total = draft.questions.reduce(function (sum, q) { return sum + (Number(q.marks) || 0); }, 0);
    if (!Number.isFinite(Number(draft.estimatedMinutes)) || Number(draft.estimatedMinutes) < 1 || Number(draft.estimatedMinutes) > 1440) errors.push({ field: 'estimatedMinutes', message: 'Estimated time must be between 1 and 1,440 minutes.' });
    if (total > 10000) errors.push({ field: 'questions', message: 'The assignment total cannot exceed 10,000 marks.' });
    return { valid: errors.length === 0, errors: errors, totalMarks: total };
  }

  function createComponent(React, html, config) {
    if (!React || typeof React.useState !== 'function' || typeof html !== 'function') {
      throw new Error('The assignment editor requires the existing React and HTM runtime.');
    }
    config = config || {};
    const h = React.createElement;
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useMemo = React.useMemo;
    const context = config.context || {};
    const schoolId = cleanText(context.schoolId, 180);
    const teacherId = cleanText(context.teacherId, 180);
    if (!schoolId || !teacherId) throw new Error('A school and authenticated teacher are required to open the assignment editor.');

    function Field(props) {
      return h('label', { className: 'tma-field' },
        h('span', { className: 'tma-label' }, props.label, props.required ? h('span', { className: 'tma-required' }, ' *') : null),
        props.children,
        props.hint ? h('small', { className: 'tma-hint' }, props.hint) : null,
        props.error ? h('small', { className: 'tma-error' }, props.error) : null
      );
    }

    function AssignmentAuthoring(componentProps) {
      componentProps = componentProps || {};
      const suppliedDraft = componentProps.initialDraft || config.initialDraft || null;
      const initial = normalizeDraft(suppliedDraft, context);
      const [draft, setDraft] = useState(initial);
      const [activeView, setActiveView] = useState('edit');
      const [activeQuestion, setActiveQuestion] = useState(initial.questions[0] ? initial.questions[0].id : '');
      const [busy, setBusy] = useState(false);
      const [message, setMessage] = useState('');
      const [errors, setErrors] = useState([]);
      const [savedAt, setSavedAt] = useState('');
      const [fileInputKey, setFileInputKey] = useState(0);
      const validation = useMemo(function () { return validateDraft(draft); }, [draft]);
      const totalMarks = validation.totalMarks;

      useEffect(function () {
        let alive = true;
        const requested = componentProps.initialDraft || config.initialDraft || null;
        if (requested && requested.id) {
          getDraft(requested.id).then(function (stored) {
            if (alive && stored && stored.schoolId === schoolId && stored.teacherId === teacherId) {
              setDraft(normalizeDraft(stored, context));
              setActiveQuestion(stored.questions && stored.questions[0] ? stored.questions[0].id : '');
            } else if (alive) {
              setDraft(normalizeDraft(null, context));
              setMessage('That saved assignment is no longer available. A new assignment has been started.');
            }
          }).catch(function () {
            if (alive) {
              setDraft(normalizeDraft(null, context));
              setMessage('We could not open that saved assignment. Please try again.');
            }
          });
        }
        return function () { alive = false; };
      }, [suppliedDraft && suppliedDraft.id]);

      function update(patch) {
        setDraft(function (current) { return Object.assign({}, current, patch, { updatedAt: new Date().toISOString() }); });
        setMessage('');
      }

      function updateQuestion(id, patch) {
        setDraft(function (current) {
          return Object.assign({}, current, {
            questions: current.questions.map(function (q) {
              return q.id === id ? Object.assign({}, q, patch) : q;
            }),
            updatedAt: new Date().toISOString()
          });
        });
        setMessage('');
      }

      function addQuestion(type) {
        const q = makeQuestion(type);
        setDraft(function (current) { return Object.assign({}, current, { questions: current.questions.concat(q) }); });
        setActiveQuestion(q.id);
        setActiveView('edit');
      }

      function removeQuestion(id) {
        if (draft.questions.length <= 1) {
          setMessage('An assignment must contain at least one question.');
          return;
        }
        const next = draft.questions.filter(function (q) { return q.id !== id; });
        setDraft(function (current) { return Object.assign({}, current, { questions: next }); });
        if (activeQuestion === id) setActiveQuestion(next[0].id);
      }

      function moveQuestion(id, direction) {
        const from = draft.questions.findIndex(function (q) { return q.id === id; });
        const to = from + direction;
        if (from < 0 || to < 0 || to >= draft.questions.length) return;
        const next = draft.questions.slice();
        const temp = next[from]; next[from] = next[to]; next[to] = temp;
        update({ questions: next });
      }

      function saveDraft() {
        setBusy(true); setMessage(''); setErrors([]);
        const prepared = normalizeDraft(draft, context);
        prepared.questions = prepared.questions.map(function (q) {
          return Object.assign({}, q, {
            prompt: cleanText(q.prompt, 3000),
            marks: Number(q.marks),
            options: (q.options || []).map(function (o) { return { id: o.id || makeId(), text: cleanText(o.text, 500) }; }),
            expectedAnswer: cleanText(q.expectedAnswer, 2000),
            rubric: cleanText(q.rubric, 3000)
          });
        });
        prepared.attachments = prepared.attachments.map(function (a) {
          return { id: a.id, name: a.name, type: a.type, size: a.size, blob: a.blob };
        });
        putDraft(prepared).then(function () {
          setDraft(prepared);
          setSavedAt(prepared.updatedAt);
          setMessage('Draft saved on this device.');
          const savedCallback = typeof componentProps.onSaved === 'function' ? componentProps.onSaved : config.onSaved;
          if (typeof savedCallback === 'function') savedCallback(prepared);
        }).catch(function (error) {
          setMessage(error && error.message ? error.message : 'We could not save this draft. Please try again.');
        }).finally(function () { setBusy(false); });
      }

      function checkAndPreview() {
        const result = validateDraft(draft);
        setErrors(result.errors);
        if (!result.valid) {
          setMessage('Please complete the highlighted details before previewing.');
          setActiveView('edit');
          const first = result.errors[0];
          if (first && first.field.indexOf('question-') === 0) setActiveQuestion(first.field.slice(9));
          return;
        }
        setActiveView('preview');
        setMessage('');
      }

      function addFiles(fileList) {
        const incoming = Array.prototype.slice.call(fileList || []);
        if (!incoming.length) return;
        const currentBytes = draft.attachments.reduce(function (sum, file) { return sum + (file.size || 0); }, 0);
        const accepted = [];
        let total = currentBytes;
        incoming.forEach(function (file) {
          if (file.size > MAX_FILE_BYTES) { setMessage(file.name + ' is larger than 15 MB.'); return; }
          if (total + file.size > MAX_TOTAL_FILES) { setMessage('Attachments cannot exceed 30 MB in total.'); return; }
          if (!/^(image\/(png|jpeg|webp|gif)|application\/pdf|application\/vnd.openxmlformats-officedocument.wordprocessingml.document|application\/msword)$/i.test(file.type)) {
            setMessage(file.name + ' is not a supported file type. Use images, PDF or Word documents.');
            return;
          }
          total += file.size;
          accepted.push({ id: makeId(), name: file.name.slice(0, 180), type: file.type, size: file.size, blob: file });
        });
        if (accepted.length) update({ attachments: draft.attachments.concat(accepted) });
        setFileInputKey(function (n) { return n + 1; });
      }

      function removeAttachment(id) {
        update({ attachments: draft.attachments.filter(function (file) { return file.id !== id; }) });
      }

      function fieldError(name) {
        const found = errors.find(function (item) { return item.field === name; });
        return found ? found.message : '';
      }

      function renderQuestionEditor(q, index) {
        const options = q.options || [];
        return h('section', { className: 'tma-question-card', key: q.id },
          h('div', { className: 'tma-question-head' },
            h('div', { className: 'tma-question-number' }, 'Question ' + (index + 1)),
            h('div', { className: 'tma-question-actions' },
              h('button', { type: 'button', className: 'tma-icon-btn', title: 'Move question up', disabled: index === 0, onClick: function () { moveQuestion(q.id, -1); } }, '↑'),
              h('button', { type: 'button', className: 'tma-icon-btn', title: 'Move question down', disabled: index === draft.questions.length - 1, onClick: function () { moveQuestion(q.id, 1); } }, '↓'),
              h('button', { type: 'button', className: 'tma-icon-btn tma-danger', title: 'Delete question', onClick: function () { removeQuestion(q.id); } }, '×')
            )
          ),
          h(Field, { label: 'Question type', required: true },
            h('select', { value: q.type, onChange: function (e) {
              const nextType = e.target.value;
              updateQuestion(q.id, Object.assign(makeQuestion(nextType), { id: q.id, prompt: q.prompt, marks: q.marks, required: q.required }));
            } }, TYPES.map(function (type) { return h('option', { key: type.id, value: type.id }, type.label); }))
          ),
          h(Field, { label: 'Question', required: true, error: fieldError('question-' + q.id) },
            h('textarea', { rows: 3, maxLength: 3000, value: q.prompt, placeholder: 'Write a clear question. Include any data, context or instructions learners need.', onChange: function (e) { updateQuestion(q.id, { prompt: e.target.value }); } })
          ),
          h('div', { className: 'tma-question-meta' },
            h(Field, { label: 'Marks', required: true },
              h('input', { type: 'number', min: 1, max: 1000, step: 1, inputMode: 'numeric', value: q.marks, onChange: function (e) { updateQuestion(q.id, { marks: e.target.value }); } })
            ),
            h('label', { className: 'tma-check-label' },
              h('input', { type: 'checkbox', checked: !!q.required, onChange: function (e) { updateQuestion(q.id, { required: e.target.checked }); } }),
              h('span', null, 'Required')
            )
          ),
          q.type === 'multiple_choice' ? h('div', { className: 'tma-answer-options' },
            h('div', { className: 'tma-subheading' }, 'Answer options'),
            options.map(function (option, optionIndex) {
              return h('div', { className: 'tma-option-row', key: option.id },
                h('input', { type: 'radio', name: 'correct-' + q.id, checked: q.correctOptionId === option.id, onChange: function () { updateQuestion(q.id, { correctOptionId: option.id }); }, title: 'Set as expected answer', 'aria-label': 'Set option ' + (optionIndex + 1) + ' as expected answer' }),
                h('input', { type: 'text', maxLength: 500, value: option.text, placeholder: 'Option ' + (optionIndex + 1), onChange: function (e) {
                  updateQuestion(q.id, { options: options.map(function (o) { return o.id === option.id ? Object.assign({}, o, { text: e.target.value }) : o; }) });
                } }),
                h('button', { type: 'button', className: 'tma-icon-btn', disabled: options.length <= 2, title: 'Remove option', onClick: function () {
                  updateQuestion(q.id, { options: options.filter(function (o) { return o.id !== option.id; }), correctOptionId: q.correctOptionId === option.id ? '' : q.correctOptionId });
                } }, '×')
              );
            }),
            h('button', { type: 'button', className: 'tma-text-btn', disabled: options.length >= 8, onClick: function () {
              updateQuestion(q.id, { options: options.concat({ id: makeId(), text: '' }) });
            } }, '+ Add option'),
            h('p', { className: 'tma-hint' }, 'Select the radio button beside the expected answer. This answer key is kept in the teacher draft.')
          ) : null,
          q.type === 'true_false' ? h(Field, { label: 'Expected answer' },
            h('select', { value: q.expectedAnswer, onChange: function (e) { updateQuestion(q.id, { expectedAnswer: e.target.value }); } },
              h('option', { value: '' }, 'Choose expected answer'),
              h('option', { value: 'true' }, 'True'),
              h('option', { value: 'false' }, 'False')
            )
          ) : null,
          q.type === 'fill_blank' || q.type === 'short_answer' ? h(Field, { label: 'Expected answer (teacher reference)', hint: 'Accept equivalent correct wording when marking.' },
            h('textarea', { rows: 2, maxLength: 2000, value: q.expectedAnswer, onChange: function (e) { updateQuestion(q.id, { expectedAnswer: e.target.value }); }, placeholder: 'Optional guidance for marking' })
          ) : null,
          h(Field, { label: 'Marking guidance (teacher only)', hint: 'Use this for key points, acceptable alternatives or a marking rubric.' },
            h('textarea', { rows: 2, maxLength: 3000, value: q.rubric, onChange: function (e) { updateQuestion(q.id, { rubric: e.target.value }); }, placeholder: 'What should a good answer include?' })
          )
        );
      }

      function renderPreviewQuestion(q, index) {
        return h('article', { className: 'tma-preview-question', key: q.id },
          h('div', { className: 'tma-preview-q-title' },
            h('strong', null, (index + 1) + '. ' + q.prompt),
            h('span', null, q.marks + ' mark' + (Number(q.marks) === 1 ? '' : 's'))
          ),
          q.type === 'multiple_choice' ? h('div', { className: 'tma-preview-options' }, (q.options || []).filter(function (o) { return cleanText(o.text); }).map(function (o) {
            return h('label', { key: o.id }, h('input', { type: 'radio', disabled: true, name: 'preview-' + q.id }), h('span', null, o.text));
          })) : q.type === 'true_false' ? h('div', { className: 'tma-preview-options' }, ['True', 'False'].map(function (v) {
            return h('label', { key: v }, h('input', { type: 'radio', disabled: true, name: 'preview-' + q.id }), h('span', null, v));
          })) : h('div', { className: 'tma-preview-response' }, q.type === 'long_answer' ? 'Write your answer in the space provided.' : 'Your answer'),
          q.required ? h('small', { className: 'tma-hint' }, 'Required') : h('small', { className: 'tma-hint' }, 'Optional')
        );
      }

      if (activeView === 'preview') {
        return h('div', { className: 'tma-authoring' },
          h('div', { className: 'tma-topbar' },
            h('button', { type: 'button', className: 'tma-back-btn', onClick: function () { setActiveView('edit'); } }, '← Back to editor'),
            h('span', { className: 'tma-preview-label' }, 'Learner preview')
          ),
          h('article', { className: 'tma-preview-sheet' },
            h('div', { className: 'tma-preview-school' }, config.schoolName || 'Assignment'),
            h('h1', null, draft.title),
            h('div', { className: 'tma-preview-meta' }, [draft.className, draft.subject, draft.topic].filter(Boolean).join(' · ')),
            h('div', { className: 'tma-preview-meta' }, 'Due: ' + new Date(draft.dueAt).toLocaleString()),
            h('div', { className: 'tma-preview-meta' }, 'Estimated time: ' + draft.estimatedMinutes + ' minutes' + (draft.allowLate ? ' · Late submissions accepted' : '')),
            draft.learningObjectives ? h('p', { className: 'tma-preview-meta' }, 'Learning objectives: ' + draft.learningObjectives) : null,
            h('p', { className: 'tma-preview-instructions' }, draft.instructions),
            draft.attachments.length ? h('section', { className: 'tma-preview-attachments' }, h('h3', null, 'Learning materials'), draft.attachments.map(function (file) { return h('div', { key: file.id }, '📎 ' + file.name); })) : null,
            h('div', { className: 'tma-preview-total' }, 'Total: ' + totalMarks + ' marks'),
            draft.questions.map(renderPreviewQuestion)
          ),
          h('div', { className: 'tma-preview-actions' },
            h('button', { type: 'button', className: 'tma-btn tma-btn-secondary', onClick: function () { setActiveView('edit'); } }, 'Continue editing'),
            h('button', { type: 'button', className: 'tma-btn tma-btn-primary', disabled: busy, onClick: saveDraft }, busy ? 'Saving…' : 'Save draft')
          ),
          message ? h('div', { className: 'tma-message', role: 'status' }, message) : null
        );
      }

      return h('div', { className: 'tma-authoring' },
        h('div', { className: 'tma-topbar' },
          h('button', { type: 'button', className: 'tma-back-btn', onClick: function () { if (typeof componentProps.onBack === 'function') componentProps.onBack(); } }, '← Homework'),
          h('div', { className: 'tma-topbar-right' },
            savedAt ? h('span', { className: 'tma-saved-indicator' }, 'Saved ' + new Date(savedAt).toLocaleTimeString()) : null,
            h('button', { type: 'button', className: 'tma-btn tma-btn-secondary', disabled: busy, onClick: saveDraft }, busy ? 'Saving…' : 'Save draft'),
            h('button', { type: 'button', className: 'tma-btn tma-btn-primary', onClick: checkAndPreview }, 'Preview assignment')
          )
        ),
        h('header', { className: 'tma-heading' },
          h('div', { className: 'tma-kicker' }, 'HOMEWORK'),
          h('h1', null, config.initialDraft ? 'Edit assignment' : 'Create assignment'),
          h('p', null, 'Prepare clear instructions, meaningful questions and fair marking guidance.')
        ),
        message ? h('div', { className: 'tma-message', role: 'status' }, message) : null,
        errors.length ? h('div', { className: 'tma-validation-summary', role: 'alert' },
          h('strong', null, 'A few details need your attention'),
          h('ul', null, errors.map(function (item, index) { return h('li', { key: item.field + index }, item.message); }))
        ) : null,
        h('div', { className: 'tma-layout' },
          h('main', { className: 'tma-main' },
            h('section', { className: 'tma-panel' },
              h('div', { className: 'tma-section-heading' }, h('div', null, h('h2', null, 'Assignment details'), h('p', null, 'Tell learners what this work is about and when it is due.')),
                h('span', { className: 'tma-step' }, '01')
              ),
              h('div', { className: 'tma-form-grid' },
                h('div', { className: 'tma-span-2' }, h(Field, { label: 'Assignment title', required: true, error: fieldError('title') }, h('input', { type: 'text', maxLength: 160, value: draft.title, placeholder: 'e.g. Fractions and equivalent values', onChange: function (e) { update({ title: e.target.value }); } }))),
                h(Field, { label: 'Class or year group', required: true, error: fieldError('className') },
                  config.classes && config.classes.length ? h('select', { value: draft.className, onChange: function (e) { update({ className: e.target.value }); } }, h('option', { value: '' }, 'Select a class'), config.classes.map(function (item) { const value = typeof item === 'string' ? item : item.name || item.className || item.id; return h('option', { key: value, value: value }, value); })) :
                  h('input', { type: 'text', maxLength: 120, value: draft.className, placeholder: 'e.g. Grade 7 / Year 8', onChange: function (e) { update({ className: e.target.value }); } })
                ),
                h(Field, { label: 'Subject', required: true, error: fieldError('subject') },
                  config.subjects && config.subjects.length ? h('select', { value: draft.subject, onChange: function (e) { update({ subject: e.target.value }); } }, h('option', { value: '' }, 'Select a subject'), config.subjects.map(function (item) { const value = typeof item === 'string' ? item : item.name || item.subject || item.id; return h('option', { key: value, value: value }, value); })) :
                  h('input', { type: 'text', maxLength: 120, value: draft.subject, placeholder: 'e.g. Mathematics', onChange: function (e) { update({ subject: e.target.value }); } })
                ),
                h(Field, { label: 'Topic or unit' }, h('input', { type: 'text', maxLength: 160, value: draft.topic, placeholder: 'e.g. Fractions', onChange: function (e) { update({ topic: e.target.value }); } })),
                h(Field, { label: 'Estimated time (minutes)' }, h('input', { type: 'number', min: 1, max: 1440, step: 5, value: draft.estimatedMinutes, onChange: function (e) { update({ estimatedMinutes: e.target.value }); } })),
                h('div', { className: 'tma-span-2' }, h(Field, { label: 'Learning objectives', hint: 'What knowledge or skills should learners demonstrate?' }, h('textarea', { rows: 2, maxLength: 1200, value: draft.learningObjectives, placeholder: 'By completing this assignment, learners should be able to…', onChange: function (e) { update({ learningObjectives: e.target.value }); } }))),
                h('div', { className: 'tma-span-2' }, h(Field, { label: 'Instructions for learners', required: true, error: fieldError('instructions'), hint: 'Explain what to do, how to present the work and any rules learners should follow.' }, h('textarea', { rows: 4, maxLength: 5000, value: draft.instructions, placeholder: 'Read each question carefully. Show your working where necessary…', onChange: function (e) { update({ instructions: e.target.value }); } }))),
                h(Field, { label: 'Due date and time', required: true, error: fieldError('dueAt') }, h('input', { type: 'datetime-local', value: draft.dueAt, onChange: function (e) { update({ dueAt: e.target.value }); } })),
                h('label', { className: 'tma-check-label tma-late-toggle' }, h('input', { type: 'checkbox', checked: draft.allowLate, onChange: function (e) { update({ allowLate: e.target.checked }); } }), h('span', null, 'Allow late submissions'))
              )
            ),
            h('section', { className: 'tma-panel' },
              h('div', { className: 'tma-section-heading' }, h('div', null, h('h2', null, 'Questions'), h('p', null, 'Mix question styles and assign marks to match the learning objective.')),
                h('span', { className: 'tma-step' }, '02')
              ),
              h('div', { className: 'tma-question-list' }, draft.questions.map(renderQuestionEditor)),
              h('div', { className: 'tma-add-question' },
                h('label', { htmlFor: 'tma-question-type' }, 'Add a question'),
                h('select', { id: 'tma-question-type', value: 'multiple_choice', onChange: function (e) { addQuestion(e.target.value); e.target.value = 'multiple_choice'; } },
                  h('option', { value: 'multiple_choice' }, 'Multiple choice'),
                  h('option', { value: 'short_answer' }, 'Short answer'),
                  h('option', { value: 'long_answer' }, 'Extended response'),
                  h('option', { value: 'true_false' }, 'True or false'),
                  h('option', { value: 'fill_blank' }, 'Fill in the blank')
                )
              )
            ),
            h('section', { className: 'tma-panel' },
              h('div', { className: 'tma-section-heading' }, h('div', null, h('h2', null, 'Learning materials'), h('p', null, 'Attach reference notes, diagrams or supporting documents.')),
                h('span', { className: 'tma-step' }, '03')
              ),
              h('label', { className: 'tma-upload-zone' },
                h('input', { key: fileInputKey, type: 'file', multiple: true, accept: 'image/png,image/jpeg,image/webp,image/gif,application/pdf,.doc,.docx', onChange: function (e) { addFiles(e.target.files); } }),
                h('span', { className: 'tma-upload-icon' }, '＋'),
                h('strong', null, 'Add files or images'),
                h('small', null, 'PDF, Word documents and images · Up to 15 MB per file · 30 MB total')
              ),
              draft.attachments.length ? h('div', { className: 'tma-file-list' }, draft.attachments.map(function (file) {
                return h('div', { className: 'tma-file-item', key: file.id }, h('span', null, '📎 ' + file.name), h('small', null, (file.size / 1024 / 1024).toFixed(1) + ' MB'), h('button', { type: 'button', className: 'tma-icon-btn tma-danger', onClick: function () { removeAttachment(file.id); }, 'aria-label': 'Remove ' + file.name }, '×'));
              })) : null
            )
          ),
          h('aside', { className: 'tma-sidebar' },
            h('section', { className: 'tma-panel tma-summary-panel' },
              h('h2', null, 'Assignment summary'),
              h('div', { className: 'tma-summary-row' }, h('span', null, 'Questions'), h('strong', null, String(draft.questions.length))),
              h('div', { className: 'tma-summary-row' }, h('span', null, 'Total marks'), h('strong', null, String(totalMarks))),
              h('div', { className: 'tma-summary-row' }, h('span', null, 'Attachments'), h('strong', null, String(draft.attachments.length))),
              h('div', { className: 'tma-summary-row' }, h('span', null, 'Estimated time'), h('strong', null, String(draft.estimatedMinutes || 0) + ' min')),
              h('div', { className: 'tma-summary-divider' }),
              h('p', null, 'Check that the marks, instructions and due date are appropriate for your learners.'),
              h('button', { type: 'button', className: 'tma-btn tma-btn-primary tma-full', onClick: checkAndPreview }, 'Preview assignment'),
              h('button', { type: 'button', className: 'tma-btn tma-btn-secondary tma-full', disabled: busy, onClick: saveDraft }, busy ? 'Saving…' : 'Save draft')
            ),
            h('section', { className: 'tma-panel tma-tip-panel' },
              h('h3', null, 'A useful check'),
              h('p', null, 'Use clear language, avoid ambiguous instructions, make marks reflect the effort required and ensure every question supports the lesson objective.')
            )
          )
        ),
        h('div', { className: 'tma-mobile-actions' },
          h('button', { type: 'button', className: 'tma-btn tma-btn-secondary', disabled: busy, onClick: saveDraft }, 'Save draft'),
          h('button', { type: 'button', className: 'tma-btn tma-btn-primary', onClick: checkAndPreview }, 'Preview')
        )
      );
    }

    return AssignmentAuthoring;
  }

  global[MODULE] = Object.freeze({
    version: '1.0.0',
    createComponent: createComponent,
    listDrafts: listDrafts,
    getDraft: getDraft,
    removeDraft: removeDraft,
    validateDraft: validateDraft
  });
})(window);
