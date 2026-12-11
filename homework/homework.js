/**
 * TeachMate — Homework Module
 * File: homework/homework.js
 *
 * React-powered Homework feature entry point.
 * Uses the React 18, ReactDOM and HTM libraries already loaded by TeachMate.
 * Published assignments come from homework/data.js; drafts from authoring.js.
 * Firebase is injected by the host application; this module never creates a
 * second Firebase app or assumes client-side data is authorized.
 */
(function bootstrapTeachMateHomework(global) {
  'use strict';

  const MODULE_NAME = 'TeachMateHomework';
  const MODULE_VERSION = '1.3.0';
  const ERROR_PREFIX = '[TeachMate Homework]';

  if (!global || !global.document) {
    throw new Error(ERROR_PREFIX + ' A browser document is required.');
  }

  if (global[MODULE_NAME]) {
    if (global[MODULE_NAME].version === MODULE_VERSION) {
      console.info(ERROR_PREFIX + ' Module is already registered; duplicate load ignored.');
      return;
    }
    throw new Error(ERROR_PREFIX + ' A different module version is already registered. Resolve the duplicate script/version before continuing.');
  }

  const lifecycle = {
    status: 'registered',
    root: null,
    controller: null,
    reactRoot: null,
    initializedAt: null
  };

  function createModuleError(message, cause) {
    const error = new Error(ERROR_PREFIX + ' ' + message);
    error.name = 'TeachMateHomeworkError';
    if (cause !== undefined) error.cause = cause;
    return error;
  }

  function isElement(value) {
    return value !== null && typeof value === 'object' &&
      value.nodeType === 1 && typeof value.querySelector === 'function';
  }

  function resolveRoot(root) {
    if (typeof root === 'string') {
      const selector = root.trim();
      if (!selector) throw createModuleError('The homework root selector cannot be empty.');
      try {
        return global.document.querySelector(selector);
      } catch (error) {
        throw createModuleError('The homework root selector is invalid.', error);
      }
    }
    return root;
  }

  function validateOptions(options) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw createModuleError('init() requires an options object.');
    }

    const root = resolveRoot(options.root);
    if (!isElement(root)) {
      throw createModuleError('A valid root DOM element is required.');
    }
    if (typeof options.getContext !== 'function') {
      throw createModuleError('A getContext() function is required from the host application.');
    }
    if (!options.services || typeof options.services !== 'object' || Array.isArray(options.services)) {
      throw createModuleError('A services object is required. Inject existing application services.');
    }

    return {
      root,
      getContext: options.getContext,
      services: Object.freeze(Object.assign({}, options.services)),
      onError: typeof options.onError === 'function' ? options.onError : null
    };
  }

  function createController(config) {
    let destroyed = false;

    function assertActive() {
      if (destroyed) throw createModuleError('This module instance has already been destroyed.');
    }

    function reportError(error, operation) {
      const normalized = error instanceof Error
        ? error
        : createModuleError(String(error || 'An unknown error occurred.'));
      console.error(ERROR_PREFIX + (operation ? ' ' + operation + ' failed:' : ' Error:'), normalized);
      if (config.onError) {
        try { config.onError(normalized, operation || 'unknown'); }
        catch (callbackError) { console.error(ERROR_PREFIX + ' The configured error handler failed:', callbackError); }
      }
      return normalized;
    }

    function getContext() {
      assertActive();
      let context;
      try { context = config.getContext(); }
      catch (error) { throw reportError(error, 'getContext'); }

      if (!context || typeof context !== 'object' || Array.isArray(context)) {
        throw reportError(createModuleError('The host application returned an invalid user context.'), 'getContext');
      }

      const teacherId = typeof context.teacherId === 'string' ? context.teacherId.trim() : '';
      const schoolId = typeof context.schoolId === 'string' ? context.schoolId.trim() : '';
      if (!teacherId || !schoolId) {
        throw reportError(createModuleError('The authenticated teacherId and schoolId are required.'), 'getContext');
      }
      return Object.freeze(Object.assign({}, context, { teacherId, schoolId }));
    }

    function getService(name) {
      assertActive();
      if (typeof name !== 'string' || !name.trim()) throw createModuleError('A service name must be provided.');
      const service = config.services[name];
      if (service === undefined || service === null) {
        throw createModuleError('Required service "' + name + '" has not been injected.');
      }
      return service;
    }

    function render() {
      assertActive();
      const React = global.React;
      const ReactDOM = global.ReactDOM;
      const htm = global.htm;

      if (!React || !ReactDOM || typeof htm !== 'function') {
        throw createModuleError('React, ReactDOM and HTM must be loaded before the Homework dashboard is mounted.');
      }

      const h = React.createElement;
      const html = htm.bind(h);
      const useState = React.useState;
      const useEffect = React.useEffect;
      const authoringModule = global.TeachMateHomeworkAuthoring;
      if (!authoringModule || typeof authoringModule.createComponent !== 'function') {
        throw createModuleError('The assignment authoring component did not load.');
      }

      // Published-assignment data layer (Firestore records + object storage through Render).
      const dataModule = global.TeachMateHomeworkData;
      let data = null;
      let dataProblem = '';
      if (dataModule && typeof dataModule.initialize === 'function') {
        try {
          dataModule.initialize({
            services: config.services,
            getContext: getContext,
            backendUrl: config.services.backendUrl || '',
            onError: function (error, operation) { reportError(error, operation); }
          });
          data = dataModule;
        } catch (error) {
          dataProblem = error && error.message ? error.message : 'Published assignments are unavailable.';
        }
      } else {
        dataProblem = 'Published assignments are unavailable right now.';
      }

      const Authoring = authoringModule.createComponent(React, htm.bind(h), {
        context: getContext(),
        schoolName: config.services.schoolName || '',
        publisher: data ? {
          available: function () { return data.canPublish(); },
          publish: function (draft, blobs, options) {
            return data.publishAssignment(draft, { blobs: blobs, onProgress: options && options.onProgress });
          }
        } : null,
        onSaved: function () { /* the studio shows its own saved state */ }
      });

      function Icon(props) {
        const paths = {
          plus: 'M12 5v14 M5 12h14',
          clipboard: 'M9 5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2 M9 5a3 3 0 0 1 6 0v2H9z',
          check: 'M20 6 9 17l-5-5',
          file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M8 13h8 M8 17h8',
          search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z M21 21l-4.35-4.35',
          arrow: 'M5 12h14 M12 5l7 7-7 7'
        };
        return html`<svg width=${props.size || 19} height=${props.size || 19} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d=${paths[props.name] || paths.file}/></svg>`;
      }

      function EmptyState(props) {
        return html`<div className="tmh-empty">
          <div className="tmh-empty-icon"><${Icon} name=${props.icon || 'file'} size=${22}/></div>
          <strong>${props.title}</strong>
          <p>${props.description}</p>
          ${props.action ? html`<button type="button" className="tmh-btn tmh-btn-primary" onClick=${props.action.onClick}>${props.action.label}</button>` : null}
        </div>`;
      }

      const dateText = function (value) {
        const t = new Date(value);
        return Number.isFinite(t.getTime()) ? t.toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'Not set';
      };
      const plural = function (n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); };
      const STATUS_LABEL = { published: 'Published', closed: 'Closed', archived: 'Archived' };

      function DueDialog(props) {
        const a = props.item;
        const local = new Date(new Date(a.dueAt).getTime() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
        const valueState = useState(local);
        return html`<div className="tmh-dialog-back" onClick=${function (e) { if (e.target === e.currentTarget) props.onClose(); }}>
          <div className="tmh-dialog" role="dialog" aria-modal="true" aria-label="Change due date">
            <h2>Change due date</h2>
            <p className="tmh-sub">${a.title}</p>
            <input type="datetime-local" value=${valueState[0]} onChange=${function (e) { valueState[1](e.target.value); }} aria-label="New due date and time"/>
            <div className="tmh-actions">
              <button type="button" className="tmh-btn tmh-btn-primary" disabled=${!valueState[0]} onClick=${function () { props.onSave(a, valueState[0]); }}>Save</button>
              <button type="button" className="tmh-btn tmh-btn-light" onClick=${props.onClose}>Cancel</button>
            </div>
          </div>
        </div>`;
      }

      function Dashboard() {
        const tabState = useState('overview');
        const activeTab = tabState[0], setActiveTab = tabState[1];
        const searchState = useState('');
        const search = searchState[0], setSearch = searchState[1];
        const filterState = useState('all');
        const statusFilter = filterState[0], setStatusFilter = filterState[1];
        const noticeState = useState(null);
        const notice = noticeState[0], setNotice = noticeState[1];
        const draftsState = useState([]);
        const drafts = draftsState[0], setDrafts = draftsState[1];
        const assignState = useState({ items: [], loading: false, error: '', loaded: false });
        const assignments = assignState[0], setAssignments = assignState[1];
        const draftErrorState = useState('');
        const draftError = draftErrorState[0], setDraftError = draftErrorState[1];
        const editingState = useState(null);
        const editingDraft = editingState[0], setEditingDraft = editingState[1];
        const dueState = useState(null);
        const dueDialog = dueState[0], setDueDialog = dueState[1];
        const busyState = useState('');
        const busyId = busyState[0], setBusyId = busyState[1];
        const reloadState = useState(0);
        const reloadKey = reloadState[0], setReloadKey = reloadState[1];
        const inboxState = useState({ items: [], loading: false, error: '', next: null });
        const inbox = inboxState[0], setInbox = inboxState[1];
        const submissionAssignmentState = useState('');
        const submissionAssignment = submissionAssignmentState[0], setSubmissionAssignment = submissionAssignmentState[1];
        const openedSubmissionState = useState(null);
        const openedSubmission = openedSubmissionState[0], setOpenedSubmission = openedSubmissionState[1];
        const detailState = useState({ loading: false, error: '', value: null });
        const submissionDetail = detailState[0], setSubmissionDetail = detailState[1];
        const markDraftState = useState({});
        const markDrafts = markDraftState[0], setMarkDrafts = markDraftState[1];
        const feedbackDraftState = useState('');
        const feedbackDraft = feedbackDraftState[0], setFeedbackDraft = feedbackDraftState[1];
        const markSavingState = useState(false);
        const markSaving = markSavingState[0], setMarkSaving = markSavingState[1];

        useEffect(function () {
          if (activeTab === 'authoring') return;
          let active = true;
          const current = getContext();
          setDraftError('');
          authoringModule.listDrafts(current.schoolId, current.teacherId).then(function (items) {
            if (active) setDrafts(items);
          }).catch(function (error) {
            if (active) setDraftError(error && error.message ? error.message : 'Could not load saved drafts.');
          });
          if (data) {
            setAssignments(function (a) { return Object.assign({}, a, { loading: true, error: '' }); });
            data.getAssignments({ scope: 'mine' }).then(function (items) {
              if (active) setAssignments({ items: items, loading: false, error: '', loaded: true });
            }).catch(function (error) {
              if (active) setAssignments(function (a) { return Object.assign({}, a, { loading: false, error: error && error.message ? error.message : 'Could not load assignments.' }); });
            });
          }
          return function () { active = false; };
        }, [activeTab, reloadKey]);

        useEffect(function () {
          if (activeTab !== 'submissions' || !data) return;
          const available = assignments.items.filter(function (a) { return a.status !== 'archived'; });
          if (!submissionAssignment) {
            if (available.length) setSubmissionAssignment(available[0].id);
            return;
          }
          let active = true;
          setInbox(function (old) { return Object.assign({}, old, { loading: true, error: '' }); });
          setOpenedSubmission(null);
          setSubmissionDetail({ loading: false, error: '', value: null });
          data.getTeacherSubmissions(submissionAssignment, { limit: 25 }).then(function (result) {
            if (active) setInbox({ items: result.submissions || [], loading: false, error: '', next: result.next || null, assignment: result.assignment || null });
          }).catch(function (error) {
            if (active) setInbox({ items: [], loading: false, error: error && error.message ? error.message : 'Could not load student submissions.', next: null });
          });
          return function () { active = false; };
        }, [activeTab, submissionAssignment, reloadKey, assignments.items]);

        const tabs = [
          { id: 'overview', label: 'Overview' },
          { id: 'assignments', label: 'Assignments' },
          { id: 'drafts', label: 'Drafts' },
          { id: 'submissions', label: 'Submissions' }
        ];

        function openAuthoring(draft) {
          setEditingDraft(draft && draft.schemaVersion ? draft : null);
          setActiveTab('authoring');
          setNotice(null);
        }
        function leaveAuthoring() {
          const destination = editingDraft ? 'drafts' : 'overview';
          setEditingDraft(null);
          setActiveTab(destination);
        }
        function selectTab(id) { setActiveTab(id); setNotice(null); }

        function deleteSavedDraft(draft) {
          if (!global.confirm('Delete this saved draft from this device? This cannot be undone.')) return;
          const current = getContext();
          authoringModule.removeDraft(draft.id, current.schoolId, current.teacherId).then(function () {
            setDrafts(function (items) { return items.filter(function (item) { return item.id !== draft.id; }); });
          }).catch(function (error) {
            setDraftError(error && error.message ? error.message : 'Could not delete this draft.');
          });
        }

        function run(item, success, work) {
          setBusyId(item.id);
          setNotice(null);
          work().then(function (result) {
            setNotice({ kind: 'success', text: typeof success === 'function' ? success(result) : success });
          }).catch(function (error) {
            setNotice({ kind: 'error', text: error && error.message ? error.message : 'That did not work.' });
          }).then(function () { setBusyId(''); setReloadKey(function (n) { return n + 1; }); });
        }
        const move = function (item, status, text) { run(item, text, function () { return data.changeAssignmentStatus(item.id, status, { expectedRevision: item.revision }); }); };
        function remove(item) {
          if (!global.confirm('Delete "' + item.title + '" for good? Learners will no longer see it.')) return;
          run(item, function (r) { return r.filesRemoved ? 'Assignment deleted.' : 'Assignment deleted. Its files will be cleared later.'; }, function () { return data.deleteAssignment(item.id); });
        }
        function saveDue(item, value) {
          run(item, 'Due date updated.', function () { return data.updateAssignment(item.id, { dueAt: value }, { expectedRevision: item.revision }); });
          setDueDialog(null);
        }

        const draftById = {};
        drafts.forEach(function (d) { draftById[d.id] = d; });
        const items = assignments.items;
        const soon = items.filter(function (a) { const t = new Date(a.dueAt).getTime(); return a.status === 'published' && t > Date.now() && t < Date.now() + 7 * 864e5; }).length;
        const count = function (status) { return items.filter(function (a) { return a.status === status; }).length; };

        function AssignmentCard(props) {
          const a = props.item;
          const local = draftById[a.id];
          const busy = busyId === a.id;
          const button = function (label, onClick, variant) {
            return html`<button type="button" className=${'tmh-btn tmh-btn-sm tmh-btn-' + (variant || 'light')} disabled=${busy} onClick=${onClick}>${label}</button>`;
          };
          return html`<article className="tmh-row" key=${a.id}>
            <div className="tmh-row-main">
              <div className="tmh-row-title"><strong>${a.title}</strong><span className=${'tmh-chip tmh-chip-' + a.status}>${STATUS_LABEL[a.status] || a.status}</span></div>
              <div className="tmh-row-meta">${[a.className, a.subject].filter(Boolean).join(' · ')} · ${plural(a.questionCount || 0, 'question')} · ${a.totalMarks} marks · Due ${dateText(a.dueAt)}</div>
              ${local || a.status === 'archived' ? null : html`<div className="tmh-row-meta">To change the questions, open this assignment on the device that published it.</div>`}
            </div>
            <div className="tmh-row-actions">
              ${local && a.status !== 'archived' ? button('Edit', function () { openAuthoring(local); }, 'dark') : null}
              ${a.status !== 'archived' ? button('Due date', function () { setDueDialog(a); }) : null}
              ${a.status === 'published' ? button('Close', function () { move(a, 'closed', 'Closed. Learners can no longer submit.'); }) : null}
              ${a.status === 'closed' ? button('Reopen', function () { move(a, 'published', 'Reopened.'); }) : null}
              ${a.status !== 'archived' ? button('Archive', function () { move(a, 'archived', 'Archived.'); }) : button('Restore', function () { move(a, 'closed', 'Restored as closed.'); })}
              ${a.status !== 'published' ? button('Delete', function () { remove(a); }, 'danger') : null}
            </div>
          </article>`;
        }

        const assignmentsBody = function (list, emptyText) {
          if (!data) return html`<${EmptyState} icon="clipboard" title="Published assignments are unavailable" description=${dataProblem} />`;
          if (assignments.error && !assignments.loaded) return html`<div className="tmh-notice tmh-notice-error" role="alert">${assignments.error}</div>`;
          if (assignments.loading && !assignments.loaded) return html`<div className="tmh-loading">Loading your assignments…</div>`;
          if (!list.length) return html`<${EmptyState} icon="clipboard" title="No assignments here" description=${emptyText} action=${{ label: 'Create assignment', onClick: function () { openAuthoring(null); } }}/>`;
          return html`<div className="tmh-list">${list.map(function (a) { return html`<${AssignmentCard} key=${a.id} item=${a}/>`; })}</div>`;
        };
        const draftCard = function (draft) {
          const marks = (draft.questions || []).reduce(function (sum, q) { return sum + (Number(q.marks) || 0); }, 0);
          return html`<article className="tmh-row" key=${draft.id}>
            <div className="tmh-row-main">
              <div className="tmh-row-title"><strong>${draft.title || 'Untitled assignment'}</strong>
                ${draft.complete === false ? html`<span className="tmh-chip tmh-chip-incomplete">Unfinished</span>` : null}
                ${draft.publication ? html`<span className="tmh-chip tmh-chip-published">Published</span>` : html`<span className="tmh-chip tmh-chip-draft">Draft</span>`}</div>
              <div className="tmh-row-meta">${[draft.className, draft.subject].filter(Boolean).join(' · ') || 'Class and subject not set'} · ${plural((draft.questions || []).length, 'question')} · ${marks} marks · Saved ${dateText(draft.updatedAt)}</div>
            </div>
            <div className="tmh-row-actions">
              <button type="button" className="tmh-btn tmh-btn-sm tmh-btn-dark" onClick=${function () { openAuthoring(draft); }}>Continue editing</button>
              <button type="button" className="tmh-btn tmh-btn-sm tmh-btn-danger" onClick=${function () { deleteSavedDraft(draft); }}>Delete</button>
            </div>
          </article>`;
        };

        function saveMarking(releaseFeedback) {
          if (!openedSubmission || !submissionDetail.value || markSaving) return;
          setMarkSaving(true);
          data.saveTeacherMark(openedSubmission.assignmentId, openedSubmission.studentId, {
            marksByQuestion: markDrafts,
            feedback: feedbackDraft,
            releaseFeedback: !!releaseFeedback
          }).then(function (saved) {
            return data.getTeacherSubmission(openedSubmission.assignmentId, openedSubmission.studentId).then(function (result) {
              setSubmissionDetail({ loading: false, error: '', value: result.submission });
              setMarkDrafts(Object.assign({}, result.submission.marksByQuestion || {}));
              setFeedbackDraft(result.submission.feedback || '');
              setInbox(function (old) {
                return Object.assign({}, old, { items: old.items.map(function (row) {
                  return row.studentId === openedSubmission.studentId
                    ? Object.assign({}, row, { marked: true, score: saved.score })
                    : row;
                }) });
              });
              setNotice({ kind: 'success', text: releaseFeedback ? 'Marks saved and feedback released to the student.' : 'Marks saved. Feedback has not been released.' });
            });
          }).catch(function (error) {
            setNotice({ kind: 'error', text: error && error.message ? error.message : 'Could not save the marking.' });
          }).then(function () { setMarkSaving(false); });
        }

        let body;
        if (activeTab === 'overview') {
          body = html`<div>
            <div className="tmh-stats">
              <div className="tmh-stat tmh-stat-lime"><span>Published</span><strong>${count('published')}</strong></div>
              <div className="tmh-stat"><span>Drafts</span><strong>${drafts.length}</strong></div>
              <div className="tmh-stat tmh-stat-ink"><span>Due in 7 days</span><strong>${soon}</strong></div>
              <div className="tmh-stat"><span>Closed</span><strong>${count('closed')}</strong></div>
            </div>
            <div className="tmh-grid">
              <section className="tmh-panel">
                <div className="tmh-panel-head"><h2>Recent assignments</h2><button type="button" className="tmh-link" onClick=${function () { selectTab('assignments'); }}>View all <${Icon} name="arrow" size=${13}/></button></div>
                ${assignmentsBody(items.slice(0, 4), 'Create and publish an assignment to see it here.')}
              </section>
              <section className="tmh-panel">
                <div className="tmh-panel-head"><h2>Continue a draft</h2><button type="button" className="tmh-link" onClick=${function () { selectTab('drafts'); }}>All drafts <${Icon} name="arrow" size=${13}/></button></div>
                ${drafts.length ? html`<div className="tmh-list">${drafts.slice(0, 3).map(draftCard)}</div>` : html`<${EmptyState} icon="file" title="No saved drafts" description="Drafts save automatically on this device while you work." action=${{ label: 'Create assignment', onClick: function () { openAuthoring(null); } }}/>`}
              </section>
            </div>
          </div>`;
        } else if (activeTab === 'authoring') {
          body = html`<${Authoring} initialDraft=${editingDraft} onBack=${leaveAuthoring} onSaved=${function (draft) { setEditingDraft(draft); }}/>`;
        } else if (activeTab === 'assignments') {
          const q = search.trim().toLowerCase();
          const shown = items.filter(function (a) {
            return (statusFilter === 'all' || a.status === statusFilter) &&
              (!q || [a.title, a.subject, a.className, a.topic].join(' ').toLowerCase().indexOf(q) >= 0);
          });
          body = html`<section className="tmh-panel">
            <div className="tmh-toolbar">
              <div className="tmh-search"><span className="tmh-search-icon"><${Icon} name="search" size=${16}/></span><input type="search" value=${search} onChange=${function (e) { setSearch(e.target.value); }} placeholder="Search assignments" aria-label="Search assignments"/></div>
              <div className="tmh-filters" role="group" aria-label="Filter by status">
                ${['all', 'published', 'closed', 'archived'].map(function (f) {
                  return html`<button key=${f} type="button" aria-pressed=${statusFilter === f} className=${'tmh-filter' + (statusFilter === f ? ' is-active' : '')} onClick=${function () { setStatusFilter(f); }}>${f === 'all' ? 'All' : STATUS_LABEL[f]}</button>`;
                })}
              </div>
            </div>
            ${assignments.error && assignments.loaded ? html`<div className="tmh-notice tmh-notice-error" role="alert">${assignments.error} Showing what was loaded before.</div>` : null}
            ${assignmentsBody(shown, q || statusFilter !== 'all' ? 'No assignments match your search.' : 'Published assignments will be listed here.')}
          </section>`;
        } else if (activeTab === 'drafts') {
          body = html`<section className="tmh-panel">
            <div className="tmh-panel-head"><h2>Saved drafts</h2></div>
            ${draftError ? html`<div className="tmh-notice tmh-notice-error" role="alert">${draftError}</div>` : null}
            ${drafts.length ? html`<div className="tmh-list">${drafts.map(draftCard)}</div>` : html`<${EmptyState} icon="file" title="No saved drafts" description="Drafts are kept on this device and save automatically." action=${{ label: 'Create assignment', onClick: function () { openAuthoring(null); } }}/>`}
          </section>`;
        } else {
          const selectedAssignment = items.find(function (a) { return a.id === submissionAssignment; });
          const answerEntries = submissionDetail.value && submissionDetail.value.answers
            ? Object.keys(submissionDetail.value.answers).sort(function (a, b) { return Number(a) - Number(b); })
            : [];
          body = html`<section className="tmh-panel">
            <div className="tmh-panel-head">
              <div><h2>Student submissions</h2><p className="tmh-row-meta">Open an assignment to review the work learners have handed in.</p></div>
              <button type="button" className="tmh-btn tmh-btn-sm tmh-btn-light" onClick=${function () { setReloadKey(function (n) { return n + 1; }); }}>Refresh</button>
            </div>
            ${!items.length && assignments.loading ? html`<div className="tmh-loading">Loading your assignments…</div>` : null}
            ${items.length ? html`<div className="tmh-submission-toolbar">
              <label for="tmh-submission-assignment">Assignment</label>
              <select id="tmh-submission-assignment" value=${submissionAssignment} onChange=${function (e) { setSubmissionAssignment(e.target.value); }}>
                ${items.filter(function (a) { return a.status !== 'archived'; }).map(function (a) { return html`<option key=${a.id} value=${a.id}>${a.title} · ${a.className || 'Class'}</option>`; })}
              </select>
            </div>` : null}
            ${inbox.error ? html`<div className="tmh-notice tmh-notice-error" role="alert">${inbox.error}</div>` : null}
            ${inbox.loading ? html`<div className="tmh-loading">Loading submissions…</div>` : null}
            ${!inbox.loading && !inbox.error && submissionAssignment && !inbox.items.length ? html`<${EmptyState} icon="check" title="No submissions received" description="When students hand in this assignment, their work will appear here."/>` : null}
            ${inbox.items.length ? html`<div className="tmh-submission-layout">
              <div className="tmh-list">
                ${inbox.items.map(function (row) { return html`<article className="tmh-row" key=${row.studentId}>
                  <div className="tmh-row-main">
                    <div className="tmh-row-title"><strong>${row.studentName}</strong><span className="tmh-chip tmh-chip-published">${row.status || 'Submitted'}</span>${row.late ? html`<span className="tmh-chip tmh-chip-incomplete">Late</span>` : null}</div>
                    <div className="tmh-row-meta">Student ID: ${row.officialStudentId || row.studentId} · ${row.className || selectedAssignment && selectedAssignment.className || ''}</div>
                    <div className="tmh-row-meta">Received ${dateText(row.receivedAt)}${row.marked && row.score !== null ? ' · ' + row.score + ' marks' : ''}</div>
                  </div>
                  <div className="tmh-row-actions"><button type="button" className="tmh-btn tmh-btn-sm tmh-btn-dark" onClick=${function () {
                    setOpenedSubmission(row);
                    setSubmissionDetail({ loading: true, error: '', value: null });
                    data.getTeacherSubmission(row.assignmentId, row.studentId).then(function (result) {
                      setSubmissionDetail({ loading: false, error: '', value: result.submission });
                      setMarkDrafts(Object.assign({}, result.submission.marksByQuestion || {}));
                      setFeedbackDraft(result.submission.feedback || '');
                    }).catch(function (error) {
                      setSubmissionDetail({ loading: false, error: error && error.message ? error.message : 'Could not open this submission.', value: null });
                    });
                  }}>Review answers</button></div>
                </article>`; })}
              </div>
              ${openedSubmission ? html`<aside className="tmh-submission-detail">
                <div className="tmh-panel-head"><div><h2>${openedSubmission.studentName}</h2><p className="tmh-row-meta">${openedSubmission.officialStudentId || openedSubmission.studentId} · ${dateText(openedSubmission.receivedAt)}</p></div><button type="button" className="tmh-link" onClick=${function () { setOpenedSubmission(null); setSubmissionDetail({ loading: false, error: '', value: null }); }}>Close</button></div>
                ${submissionDetail.loading ? html`<div className="tmh-loading">Loading submitted answers…</div>` : null}
                ${submissionDetail.error ? html`<div className="tmh-notice tmh-notice-error">${submissionDetail.error}</div>` : null}
                ${submissionDetail.value ? html`<div>
                  <div className="tmh-answer-list">
                    ${(submissionDetail.value.markingGuide || []).map(function (guide, index) {
                      const key = String(index);
                      const q = selectedAssignment && selectedAssignment.questions ? selectedAssignment.questions[index] : null;
                      const answer = submissionDetail.value.answers[key];
                      const optionText = function (options, value) {
                        const option = Array.isArray(options) ? options[Number(value)] : null;
                        return option && typeof option === 'object' ? (option.text || option.label || String(value)) : (option == null ? String(value) : String(option));
                      };
                      let shown = typeof answer === 'string' ? answer : JSON.stringify(answer);
                      if (q && q.type === 'multiple_choice' && answer != null) shown = optionText(q.options, answer);
                      if (q && q.type === 'multiple_select' && Array.isArray(answer)) shown = answer.map(function (v) { return optionText(q.options, v); }).join(', ');
                      if (q && q.type === 'ordering' && Array.isArray(answer)) shown = answer.map(function (v) { return optionText(q.items, v); }).join(' → ');
                      if (q && q.type === 'matching' && Array.isArray(answer)) shown = answer.map(function (v, i) {
                        const left = Array.isArray(q.left) ? q.left[i] : null;
                        const leftText = left && typeof left === 'object' ? (left.text || left.label || '') : String(left || '');
                        return leftText + ' → ' + optionText(q.right || q.options, v);
                      }).join(' · ');
                      const max = Number(guide.marks) || 0;
                      return html`<article className="tmh-answer-card" key=${key}>
                        <strong>Question ${index + 1} · ${max} marks</strong>
                        ${q ? html`<p className="tmh-answer-question">${q.prompt || q.text || q.question || q.title || 'Question details are available in the assignment.'}</p>` : null}
                        <div className="tmh-answer-value">${shown == null || shown === '' ? 'No answer supplied' : shown}</div>
                        ${guide.expectedAnswer ? html`<p className="tmh-mark-guide"><strong>Expected answer:</strong> ${guide.expectedAnswer}</p>` : null}
                        ${guide.rubric ? html`<p className="tmh-mark-guide"><strong>Marking guidance:</strong> ${guide.rubric}</p>` : null}
                        <label className="tmh-mark-label">Awarded marks (0–${max})</label>
                        <input className="tmh-mark-input" type="number" min="0" max=${max} step="0.5" value=${markDrafts[key] == null ? '' : markDrafts[key]} onChange=${function (e) { setMarkDrafts(function (old) { const next = Object.assign({}, old); if (e.target.value === '') delete next[key]; else next[key] = e.target.value; return next; }); }} />
                      </article>`;
                    })}
                  </div>
                  <label className="tmh-mark-label" for="tmh-mark-feedback">Feedback for the student</label>
                  <textarea id="tmh-mark-feedback" className="tmh-mark-feedback" rows="4" maxLength="5000" value=${feedbackDraft} onChange=${function (e) { setFeedbackDraft(e.target.value); }} placeholder="Write helpful feedback…"></textarea>
                  <div className="tmh-mark-actions">
                    <button type="button" className="tmh-btn tmh-btn-dark" disabled=${markSaving} onClick=${function () { saveMarking(false); }}>${markSaving ? 'Saving…' : 'Save marks'}</button>
                    <button type="button" className="tmh-btn tmh-btn-primary" disabled=${markSaving || (submissionDetail.value.markingGuide || []).some(function (q, i) { return markDrafts[String(i)] == null || markDrafts[String(i)] === ''; })} onClick=${function () { saveMarking(true); }}>Save & release feedback</button>
                  </div>
                  ${submissionDetail.value.feedbackReleased ? html`<p className="tmh-row-meta">Feedback has been released to this student.</p>` : html`<p className="tmh-row-meta">Saved marks remain private until you release feedback.</p>`}
                </div>` : null}
              </aside>` : null}
            </div>` : null}
          </section>`;
        }

        return html`<div className=${'tmh-page' + (activeTab === 'authoring' ? ' is-authoring' : '')}>
          ${activeTab !== 'authoring' ? html`<header className="tmh-head">
            <div><h1 className="tmh-title">Homework</h1><p className="tmh-sub">${config.services.schoolName || 'Create assignments, publish them and keep track of the work.'}</p></div>
            <button type="button" className="tmh-btn tmh-btn-primary" onClick=${function () { openAuthoring(null); }}><${Icon} name="plus" size=${16}/> Create assignment</button>
          </header>
          <nav className="tmh-tabs" aria-label="Homework sections">
            ${tabs.map(function (tab) {
              return html`<button key=${tab.id} type="button" className=${'tmh-tab' + (activeTab === tab.id ? ' is-active' : '')} aria-current=${activeTab === tab.id ? 'page' : undefined} onClick=${function () { selectTab(tab.id); }}>${tab.label}</button>`;
            })}
          </nav>` : null}
          ${notice ? html`<div className=${'tmh-notice tmh-notice-' + notice.kind} role="status">${notice.text}</div>` : null}
          ${body}
          ${dueDialog ? html`<${DueDialog} item=${dueDialog} onClose=${function () { setDueDialog(null); }} onSave=${saveDue}/>` : null}
        </div>`;
      }

      if (!lifecycle.reactRoot) {
        if (typeof ReactDOM.createRoot === 'function') {
          lifecycle.reactRoot = ReactDOM.createRoot(config.root);
        } else if (typeof ReactDOM.render === 'function') {
          lifecycle.reactRoot = { render: function (node) { ReactDOM.render(node, config.root); }, unmount: function () { ReactDOM.unmountComponentAtNode(config.root); } };
        } else {
          throw createModuleError('The loaded ReactDOM version does not support mounting.');
        }
      }

      lifecycle.reactRoot.render(h(Dashboard));
      return true;
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      if (lifecycle.reactRoot) {
        try { lifecycle.reactRoot.unmount(); }
        catch (error) { console.warn(ERROR_PREFIX + ' React unmount warning:', error); }
        lifecycle.reactRoot = null;
      }
      if (lifecycle.controller === controller) {
        lifecycle.controller = null;
        lifecycle.root = null;
        lifecycle.status = 'registered';
        lifecycle.initializedAt = null;
      }
    }

    const controller = Object.freeze({
      getContext,
      getService,
      reportError,
      render,
      destroy,
      get isDestroyed() { return destroyed; }
    });
    return controller;
  }

  function init(options) {
    if (lifecycle.status === 'initialized' && lifecycle.controller) {
      if (lifecycle.root === resolveRoot(options && options.root)) return lifecycle.controller;
      throw createModuleError('The module is already initialized on another root. Destroy the existing instance first.');
    }

    const config = validateOptions(options);
    const controller = createController(config);
    try {
      controller.getContext();
      controller.render();
    } catch (error) {
      controller.destroy();
      throw error;
    }

    lifecycle.root = config.root;
    lifecycle.controller = controller;
    lifecycle.status = 'initialized';
    lifecycle.initializedAt = new Date().toISOString();

    config.root.setAttribute('data-teachmate-module', 'homework');
    config.root.setAttribute('data-homework-module-version', MODULE_VERSION);
    console.info(ERROR_PREFIX + ' React dashboard mounted.');
    return controller;
  }

  function getStatus() {
    return Object.freeze({
      name: MODULE_NAME,
      version: MODULE_VERSION,
      status: lifecycle.status,
      initializedAt: lifecycle.initializedAt,
      reactMounted: !!lifecycle.reactRoot
    });
  }

  global[MODULE_NAME] = Object.freeze({
    name: MODULE_NAME,
    version: MODULE_VERSION,
    init,
    getStatus
  });

  console.info(ERROR_PREFIX + ' Module registered. Waiting for host application initialization.');
})(window);
