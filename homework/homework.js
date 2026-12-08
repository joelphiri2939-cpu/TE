/**
 * TeachMate — Homework Module
 * File: homework/homework.js
 *
 * React-powered Homework feature entry point.
 * Uses the React 18, ReactDOM and HTM libraries already loaded by TeachMate.
 * Firebase is injected by the host application; this module never creates a
 * second Firebase app or assumes client-side data is authorized.
 */
(function bootstrapTeachMateHomework(global) {
  'use strict';

  const MODULE_NAME = 'TeachMateHomework';
  const MODULE_VERSION = '1.2.0';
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
      const Authoring = authoringModule.createComponent(React, htm.bind(h), {
        context: getContext(),
        schoolName: config.services.schoolName || '',
        onSaved: function () { console.info(ERROR_PREFIX + ' Assignment draft saved locally.'); }
      });

      function Icon(props) {
        const paths = {
          book: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20 M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z',
          plus: 'M12 5v14 M5 12h14',
          clipboard: 'M9 5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2 M9 5a3 3 0 0 1 6 0v2H9z',
          clock: 'M12 8v4l3 2 M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z',
          check: 'M20 6 9 17l-5-5',
          file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M8 13h8 M8 17h8',
          search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z M21 21l-4.35-4.35',
          arrow: 'M5 12h14 M12 5l7 7-7 7',
          spark: 'm12 3 1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2L12 3z'
        };
        return html`<svg width=${props.size || 19} height=${props.size || 19} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d=${paths[props.name] || paths.file}/></svg>`;
      }

      function EmptyState(props) {
        return html`<div className="tmh-empty">
          <div className="tmh-empty-icon"><${Icon} name=${props.icon || 'file'} size=${23}/></div>
          <strong>${props.title}</strong>
          <p>${props.description}</p>
          ${props.action ? html`<button type="button" className="tmh-btn tmh-btn-primary tmh-btn-sm" onClick=${props.action.onClick}>${props.action.label}</button>` : null}
        </div>`;
      }

      function Dashboard() {
        const tabState = useState('overview');
        const activeTab = tabState[0], setActiveTab = tabState[1];
        const searchState = useState('');
        const search = searchState[0], setSearch = searchState[1];
        const noticeState = useState('');
        const notice = noticeState[0], setNotice = noticeState[1];
        const draftsState = useState([]);
        const drafts = draftsState[0], setDrafts = draftsState[1];
        const loadingDraftsState = useState(false);
        const loadingDrafts = loadingDraftsState[0], setLoadingDrafts = loadingDraftsState[1];
        const draftErrorState = useState('');
        const draftError = draftErrorState[0], setDraftError = draftErrorState[1];
        const editingDraftState = useState(null);
        const editingDraft = editingDraftState[0], setEditingDraft = editingDraftState[1];

        useEffect(function () {
          if (activeTab !== 'drafts') return;
          let active = true;
          setLoadingDrafts(true);
          setDraftError('');
          const current = getContext();
          authoringModule.listDrafts(current.schoolId, current.teacherId).then(function (items) {
            if (active) setDrafts(items);
          }).catch(function (error) {
            if (active) setDraftError(error && error.message ? error.message : 'Could not load saved drafts.');
          }).finally(function () {
            if (active) setLoadingDrafts(false);
          });
          return function () { active = false; };
        }, [activeTab]);

        const tabs = [
          { id: 'overview', label: 'Overview' },
          { id: 'assignments', label: 'All assignments' },
          { id: 'drafts', label: 'Drafts' },
          { id: 'submissions', label: 'Submissions' }
        ];

        function openAuthoring(draft) {
          setEditingDraft(draft || null);
          setActiveTab('authoring');
          setNotice('');
        }

        function leaveAuthoring() {
          const destination = editingDraft ? 'drafts' : 'overview';
          setEditingDraft(null);
          setActiveTab(destination);
        }

        function deleteSavedDraft(draft) {
          if (!global.confirm('Delete this saved assignment draft? This cannot be undone.')) return;
          const current = getContext();
          authoringModule.removeDraft(draft.id, current.schoolId, current.teacherId).then(function () {
            setDrafts(function (items) { return items.filter(function (item) { return item.id !== draft.id; }); });
          }).catch(function (error) {
            setDraftError(error && error.message ? error.message : 'Could not delete this draft.');
          });
        }

        function handleDraftSaved(draft) {
          setEditingDraft(draft);
          setDrafts(function (items) {
            return [draft].concat(items.filter(function (item) { return item.id !== draft.id; }));
          });
        }

        function selectTab(id) {
          setActiveTab(id);
          setNotice('');
        }

        const title = activeTab === 'authoring' ? 'Create an assignment' :
          activeTab === 'assignments' ? 'All assignments' :
          activeTab === 'drafts' ? 'Draft assignments' :
          activeTab === 'submissions' ? 'Student submissions' : 'Homework overview';

        return html`<div className="tmh-page">
          <header className="tmh-page-header">
            <div className="tmh-heading-copy">
              <div className="tmh-eyebrow"><${Icon} name="book" size=${14}/> TEACHING & LEARNING</div>
              <h1 className="tmh-page-title">Homework Management</h1>
              <p className="tmh-page-subtitle">Create meaningful assignments, keep track of learner work and manage marking in one place.</p>
            </div>
            ${activeTab !== 'authoring' ? html`<div className="tmh-header-actions">
              <button type="button" className="tmh-btn tmh-btn-primary" onClick=${function(){openAuthoring(null);}}>
                <${Icon} name="plus" size=${16}/> Create assignment
              </button>
            </div>` : null}
          </header>



          ${activeTab !== 'authoring' ? html`<nav className="tmh-tabs" aria-label="Homework sections">
            ${tabs.map(function(tab) {
              return html`<button key=${tab.id} type="button" className=${'tmh-tab' + (activeTab === tab.id ? ' is-active' : '')} aria-current=${activeTab === tab.id ? 'page' : undefined} onClick=${function(){selectTab(tab.id);}}>${tab.label}</button>`;
            })}
          </nav>` : null}

          ${notice ? html`<div className="tmh-notice" role="status"><${Icon} name="spark" size=${17}/><span>${notice}</span></div>` : null}

          ${activeTab === 'overview' ? html`
            <div className="tmh-workspace">
              <div className="tmh-main-column">
                <section className="tmh-panel">
                  <div className="tmh-panel-header"><div><h2 className="tmh-panel-title">Get started</h2><p className="tmh-panel-description">Your essential homework workflow.</p></div></div>
                  <div className="tmh-workflow-grid">
                    <button type="button" className="tmh-workflow-card" onClick=${openAuthoring}><span className="tmh-workflow-icon"><${Icon} name="plus" size=${19}/></span><strong>Create assignment</strong><span>Set instructions, questions and marks</span></button>
                    <button type="button" className="tmh-workflow-card" onClick=${function(){selectTab('assignments');}}><span className="tmh-workflow-icon"><${Icon} name="clipboard" size=${19}/></span><strong>Manage assignments</strong><span>Review drafts and published work</span></button>
                    <button type="button" className="tmh-workflow-card" onClick=${function(){selectTab('submissions');}}><span className="tmh-workflow-icon"><${Icon} name="check" size=${19}/></span><strong>Review submissions</strong><span>Follow learner work and marking</span></button>
                  </div>
                </section>
                <section className="tmh-panel">
                  <div className="tmh-panel-header"><div><h2 className="tmh-panel-title">Recent assignments</h2><p className="tmh-panel-description">Your latest homework activity will appear here.</p></div><button type="button" className="tmh-panel-link" onClick=${function(){selectTab('assignments');}}>View all <${Icon} name="arrow" size=${13}/></button></div>
                  <EmptyState icon="clipboard" title="No recent assignments" description="Create an assignment to start building your homework library." action=${{label:'Start an assignment',onClick:openAuthoring}}/>
                </section>
              </div>
              <aside className="tmh-side-column">
                <section className="tmh-panel">
                  <div className="tmh-panel-header"><div><h2 className="tmh-panel-title">A good assignment starts here</h2><p className="tmh-panel-description">Build clear learning activities.</p></div></div>
                  <p className="tmh-panel-description">Keep instructions clear, align each question with a learning objective, allocate marks carefully and set a realistic due date.</p>
                </section>
              </aside>
            </div>`  : activeTab === 'authoring' ? html`<${Authoring} initialDraft=${editingDraft} onBack=${leaveAuthoring} onSaved=${handleDraftSaved}/>` : activeTab === 'drafts' ? html`
              <section className="tmh-panel">
                <div className="tmh-panel-header"><div><h2 className="tmh-panel-title">Draft assignments</h2><p className="tmh-panel-description">Continue working on an assignment you have saved.</p></div></div>
                ${draftError ? html`<div className="tmh-notice" role="alert">${draftError}</div>` : null}
                ${loadingDrafts ? html`<div className="tmh-empty"><p>Loading your drafts…</p></div>` : drafts.length ? html`<div className="tma-saved-drafts">${drafts.map(function(draft){
                  const marks = (draft.questions || []).reduce(function(sum,q){return sum + (Number(q.marks)||0);},0);
                  return html`<article className="tma-saved-draft" key=${draft.id}>
                    <div className="tma-saved-draft-copy"><strong>${draft.title || 'Untitled assignment'}</strong><span>${[draft.className,draft.subject].filter(Boolean).join(' · ') || 'Class and subject not set'}</span><small>${(draft.questions || []).length} question${(draft.questions || []).length===1?'':'s'} · ${marks} marks · Updated ${new Date(draft.updatedAt).toLocaleString()}</small></div>
                    <div className="tma-saved-draft-actions"><button type="button" className="tmh-btn tmh-btn-primary tmh-btn-sm" onClick=${function(){openAuthoring(draft);}}>Continue editing</button><button type="button" className="tmh-btn tmh-btn-secondary tmh-btn-sm" onClick=${function(){deleteSavedDraft(draft);}}>Delete</button></div>
                  </article>`;
                })}</div>` : html`<${EmptyState} icon="file" title="No saved drafts" description="Your saved assignment drafts will appear here." action=${{label:'Create an assignment',onClick:function(){openAuthoring(null);}}}/>`}
              </section>` : html`
              <section className="tmh-panel">
                <div className="tmh-panel-header"><div><h2 className="tmh-panel-title">${title}</h2><p className="tmh-panel-description">${activeTab === 'drafts' ? 'Assignments saved as drafts will be listed here.' : activeTab === 'submissions' ? 'Learner submissions and marking progress will be listed here.' : 'Search and manage your homework assignments.'}</p></div></div>
                ${activeTab !== 'submissions' ? html`<div className="tmh-toolbar"><div className="tmh-search"><span className="tmh-search-icon"><${Icon} name="search" size=${16}/></span><input type="search" value=${search} onChange=${function(e){setSearch(e.target.value);}} placeholder="Search assignments..." aria-label="Search assignments"/></div></div>` : null}
                <EmptyState icon=${activeTab === 'submissions' ? 'check' : 'clipboard'} title=${activeTab === 'submissions' ? 'No submissions available' : 'No assignments to display'} description=${activeTab === 'submissions' ? 'Learner responses will appear here when work is submitted.' : (search ? 'No assignments match your search.' : 'Your assignments will appear here.')}/>
              </section>`}
          <footer className="tmh-footer">TeachMate Homework <span>·</span> Feature workspace</footer>
        </div>`;
      }

      if (!lifecycle.reactRoot) {
        if (typeof ReactDOM.createRoot === 'function') {
          lifecycle.reactRoot = ReactDOM.createRoot(config.root);
        } else if (typeof ReactDOM.render === 'function') {
          lifecycle.reactRoot = { render: function(node){ ReactDOM.render(node, config.root); }, unmount: function(){ ReactDOM.unmountComponentAtNode(config.root); } };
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
