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
  const MODULE_VERSION = '1.4.0';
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
        classes: Array.isArray(getContext().classes) ? getContext().classes : undefined, // independent workspaces list their own classes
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

      // ───────────── Illustration, notification bell and marking workspace ─────────────
      function HeroArt() {
        return html`<svg className="tmh-hero-art" viewBox="0 0 280 170" role="img" aria-label="Books, a pencil and a marked worksheet" focusable="false">
          <circle cx="212" cy="46" r="30" fill="#ff7a3d"/>
          <circle cx="212" cy="46" r="30" fill="none" stroke="#191a23" stroke-width="2"/>
          <path d="M18 150h244" stroke="#191a23" stroke-width="3" stroke-linecap="round"/>
          <rect x="30" y="112" width="98" height="30" rx="4" fill="#2f6bff" stroke="#191a23" stroke-width="2"/>
          <rect x="30" y="112" width="98" height="8" fill="#b9ff66" stroke="#191a23" stroke-width="2"/>
          <rect x="42" y="82" width="86" height="30" rx="4" fill="#ff7a3d" stroke="#191a23" stroke-width="2"/>
          <rect x="42" y="82" width="86" height="8" fill="#fff" stroke="#191a23" stroke-width="2"/>
          <rect x="140" y="50" width="96" height="100" rx="6" fill="#fff" stroke="#191a23" stroke-width="2.5"/>
          <path d="M154 74h50 M154 90h66 M154 106h42 M154 122h58" stroke="#c9ccd6" stroke-width="3" stroke-linecap="round"/>
          <path d="M214 70l8 9 16-20" fill="none" stroke="#1a9e4a" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
          <g transform="rotate(32 236 128)"><rect x="196" y="120" width="78" height="14" rx="3" fill="#b9ff66" stroke="#191a23" stroke-width="2"/><path d="M274 120l14 7-14 7z" fill="#f4d3a8" stroke="#191a23" stroke-width="2"/><rect x="196" y="120" width="12" height="14" fill="#ff7a3d" stroke="#191a23" stroke-width="2"/></g>
          <path d="M60 40l4 9 9 4-9 4-4 9-4-9-9-4 9-4z" fill="#2f6bff"/>
        </svg>`;
      }

      function NotificationBell(props) {
        const countState = useState(0); const unread = countState[0], setUnread = countState[1];
        const openState = useState(false); const open = openState[0], setOpen = openState[1];
        const listState = useState({ loading: false, error: '', items: [] }); const list = listState[0], setList = listState[1];
        useEffect(function () {
          if (!data) return undefined;
          let alive = true;
          const poll = function () {
            if (global.document.hidden) return;
            data.getUnreadNotificationCount().then(function (r) { if (alive) setUnread(Number(r && r.unreadCount) || 0); }).catch(function () { /* the badge is a convenience; ignore */ });
          };
          poll();
          const timer = global.setInterval(poll, 60000);
          const onVisible = function () { if (!global.document.hidden) poll(); };
          global.document.addEventListener('visibilitychange', onVisible);
          return function () { alive = false; global.clearInterval(timer); global.document.removeEventListener('visibilitychange', onVisible); };
        }, []);
        function load() {
          setList(function (l) { return Object.assign({}, l, { loading: true, error: '' }); });
          data.listNotifications({ limit: 20 }).then(function (r) {
            setList({ loading: false, error: '', items: r.notifications || [] });
            setUnread(Number(r.unreadCount) || 0);
          }).catch(function (e) { setList({ loading: false, error: e && e.message ? e.message : 'Could not load notifications.', items: [] }); });
        }
        function toggle() { const next = !open; setOpen(next); if (next) load(); }
        function openItem(n) {
          setOpen(false);
          if (!n.isRead) {
            setUnread(function (c) { return Math.max(0, c - 1); });
            data.markNotificationRead(n.id).catch(function () { /* re-synced on the next poll */ });
          }
          if (n.assignmentId && n.studentId && props.onOpen) props.onOpen(n.assignmentId, n.studentId);
        }
        function readAll() {
          data.markAllNotificationsRead().then(function () {
            setUnread(0);
            setList(function (l) { return Object.assign({}, l, { items: l.items.map(function (n) { return Object.assign({}, n, { isRead: true }); }) }); });
          }).catch(function () { /* ignore */ });
        }
        if (!data) return null;
        return html`<div className="tmh-bell">
          <button type="button" className="tmh-bell-btn" aria-label=${unread ? unread + ' unread notifications' : 'Notifications'} aria-expanded=${open} onClick=${toggle}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9 M10.3 21a1.9 1.9 0 0 0 3.4 0"/></svg>
            ${unread ? html`<span className="tmh-bell-badge">${unread > 99 ? '99+' : unread}</span>` : null}
          </button>
          ${open ? html`<div className="tmh-bell-panel" role="dialog" aria-label="Notifications">
            <div className="tmh-bell-head"><strong>Notifications</strong>${unread ? html`<button type="button" className="tmh-link" onClick=${readAll}>Mark all read</button>` : null}</div>
            ${list.loading ? html`<div className="tmh-loading">Loading…</div>` : null}
            ${list.error ? html`<div className="tmh-notice tmh-notice-error">${list.error}</div>` : null}
            ${!list.loading && !list.error && !list.items.length ? html`<p className="tmh-bell-empty">You are all caught up.</p>` : null}
            <ul className="tmh-bell-list">${list.items.map(function (n) {
              return html`<li key=${n.id}><button type="button" className=${'tmh-bell-item' + (n.isRead ? '' : ' is-unread')} onClick=${function () { openItem(n); }}>
                <strong>${n.title}</strong><span>${n.message}</span><em>${dateText(n.createdAt)}</em></button></li>`;
            })}</ul>
          </div>` : null}
        </div>`;
      }

      const STATUS_TEXT = { not_marked: 'Not marked', in_progress: 'In progress', ready_to_release: 'Ready to release', released: 'Released' };
      const MARK_PATTERN = /^\d{1,4}(\.\d{1,2})?$/;
      const optionLabel = function (options, value) {
        const option = Array.isArray(options) ? options[Number(value)] : null;
        return option && typeof option === 'object' ? (option.text || option.label || String(value)) : (option == null ? String(value) : String(option));
      };
      function readableAnswer(q, answer) {
        if (answer === undefined || answer === null || answer === '' || (Array.isArray(answer) && !answer.length)) return '';
        if (answer && typeof answer === 'object' && !Array.isArray(answer)) return String(answer.text || '');
        if (!q) return typeof answer === 'string' ? answer : JSON.stringify(answer);
        if (q.type === 'multiple_choice') return optionLabel(q.options, answer);
        if (q.type === 'multiple_select' && Array.isArray(answer)) return answer.map(function (v) { return optionLabel(q.options, v); }).join(', ');
        if (q.type === 'ordering' && Array.isArray(answer)) return answer.map(function (v) { return optionLabel(q.items, v); }).join(' → ');
        if (q.type === 'matching' && Array.isArray(answer)) return answer.map(function (v, i) {
          const left = Array.isArray(q.left) ? q.left[i] : null;
          return (left && typeof left === 'object' ? (left.text || left.label || '') : String(left || '')) + ' → ' + optionLabel(q.right || q.options, v);
        }).join(' · ');
        return typeof answer === 'string' ? answer : JSON.stringify(answer);
      }
      const newRequestId = function () {
        try { return 'rel_' + global.crypto.randomUUID().replace(/-/g, ''); } catch (e) { return 'rel_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12); }
      };

      // Groups a paper's flat list ("4(a)", "4(b)", "11(b)(i)") under its question number so it reads like the paper.
      function paperRuleOf(g) {
        const r = g && g.rule;
        if (!r || !Array.isArray(r.optional) || !r.optional.length) return null;
        return { optional: r.optional.map(function (x) { return String(x).replace(/\s+/g, '').toUpperCase(); }), pick: Math.max(0, Math.floor(Number(r.pick)) || 0) };
      }
      function paperGroups(parts, rule) {
        const order = [], map = {};
        (parts || []).forEach(function (part, index) {
          const m = /^\s*([A-Za-z]{0,2}\s?\d+)\s*(.*)$/.exec(String(part.label || ''));
          const gk = m ? m[1].replace(/\s+/g, '').toUpperCase() : '#' + index;
          if (!map[gk]) { map[gk] = { key: gk, items: [], marks: 0, labelled: !!m, section: (/^([A-Z]{1,2})\d/.exec(gk) || [])[1] || '', optional: !!(rule && rule.optional.indexOf(gk) >= 0) }; order.push(map[gk]); }
          map[gk].items.push({ part: part, index: index, depth: m && m[2] ? Math.min(2, (m[2].match(/\(/g) || []).length) : 0 });
          map[gk].marks = Math.round((map[gk].marks + (Number(part.marks) || 0)) * 100) / 100;
        });
        order.forEach(function (g) { g.title = g.labelled && (g.items.length > 1 || g.items[0].depth > 0 || g.optional) ? 'Question ' + g.key : ''; });
        return order;
      }
      // Same sums the server makes: with an "answer N of these" rule, only the compulsory questions plus the best N optional ones count.
      function paperTally(g, awarded) {
        const rule = paperRuleOf(g), groups = paperGroups(g.parts || [], rule);
        groups.forEach(function (gr) { gr.got = 0; gr.marked = 0; gr.items.forEach(function (it) { const v = awarded[String(it.index)]; if (v !== undefined && v !== null) { gr.got += v; gr.marked += 1; } }); });
        const r2 = function (n) { return Math.round(n * 100) / 100; };
        const sum = function (list, f) { return list.reduce(function (t, x) { return t + f(x); }, 0); };
        if (!rule) return { score: r2(sum(groups, function (x) { return x.got; })), max: r2(sum(groups, function (x) { return x.marks; })), complete: groups.every(function (x) { return x.marked === x.items.length; }), counted: {} };
        const opt = groups.filter(function (x) { return x.optional; }), comp = groups.filter(function (x) { return !x.optional; });
        const pick = Math.min(rule.pick, opt.length);
        const answered = opt.filter(function (x) { return x.marked === x.items.length; });
        const chosen = answered.slice().sort(function (a, b) { return b.got - a.got; }).slice(0, pick);
        const best = opt.map(function (x) { return x.marks; }).sort(function (a, b) { return b - a; }).slice(0, pick);
        const counted = {}; chosen.forEach(function (x) { counted[x.key] = true; });
        return { score: r2(sum(comp, function (x) { return x.got; }) + sum(chosen, function (x) { return x.got; })), max: r2(sum(comp, function (x) { return x.marks; }) + best.reduce(function (t, x) { return t + x; }, 0)),
          complete: comp.every(function (x) { return x.marked === x.items.length; }) && opt.every(function (x) { return x.marked === 0 || x.marked === x.items.length; }) && answered.length >= pick, counted: counted };
      }
      // Multiple-choice items the student tapped in the app: what they chose, what the key says, and the mark that follows.
      function choiceInfo(part, pi, answerValue, mode) {
        if (!part || !part.key) return null;
        const chosen = answerValue && answerValue.choices ? answerValue.choices[String(pi)] : '';
        const key = String(part.key).toUpperCase();
        const max = Number(part.marks) || 0;
        return { chosen: chosen || '', key: key, suggested: chosen ? (chosen === key ? String(max) : '0') : (mode === 'grid' ? '0' : null) };
      }

      function MarkingWorkspace(props) {
        const detail = props.detail;
        const guide = detail.markingGuide || [];
        const questions = detail.questions || [];
        const initMarks = function () { const m = {}; Object.keys(detail.marksByQuestion || {}).forEach(function (k) { m[k] = String(detail.marksByQuestion[k]); }); return m; };
        const marksState = useState(initMarks); const marks = marksState[0], setMarks = marksState[1];
        const initPartMarks = function () { const m = {}; Object.keys(detail.marksByPart || {}).forEach(function (q) { m[q] = {}; Object.keys(detail.marksByPart[q] || {}).forEach(function (p) { m[q][p] = String(detail.marksByPart[q][p]); }); }); return m; };
        const partMarksState = useState(initPartMarks); const partMarks = partMarksState[0], setPartMarks = partMarksState[1];
        const fbState = useState(function () { return Object.assign({}, detail.questionFeedback || {}); }); const qfb = fbState[0], setQfb = fbState[1];
        const overallState = useState(detail.feedback || ''); const overall = overallState[0], setOverall = overallState[1];
        const shareState = useState(!!detail.shareModelAnswers); const share = shareState[0], setShare = shareState[1];
        const savingState = useState(''); const saving = savingState[0], setSaving = savingState[1];
        const msgState = useState(null); const msg = msgState[0], setMsg = msgState[1];
        const reasonState = useState({ open: false, text: '' }); const reason = reasonState[0], setReason = reasonState[1];
        const dirtyState = useState(false); const dirty = dirtyState[0], setDirty = dirtyState[1];
        const initBoxes = function () {
          const m = {};
          Object.keys(detail.markBoxes || {}).forEach(function (q) {
            m[q] = (detail.markBoxes[q] || []).map(function (b, i) {
              return { id: q + '-' + i, name: b.name || '', max: String(b.max), awarded: b.awarded === null || b.awarded === undefined ? '' : String(b.awarded), comment: b.comment || '' };
            });
          });
          return m;
        };
        const boxState = useState(initBoxes); const boxes = boxState[0], setBoxes = boxState[1];
        const boxSeq = React.useRef(0);
        const requestRef = React.useRef(null);
        const notationRootRef = React.useRef(null);
        React.useEffect(function () {
          const root = notationRootRef.current;
          if (!root || !global.TMNotation) return;
          global.TMNotation.enhanceAll(root);
          /* Student answers are plain text or handwritten photos; do not parse answer notation. */
        }, []);

        const autoState = useState(0); const autoCount = autoState[0], setAutoCount = autoState[1];
        const splitState = useState({}); const splits = splitState[0], setSplits = splitState[1];
        React.useEffect(function () {
          // Items the student answered by tapping A-D are marked from the teacher's key, unless the teacher already marked them.
          const next = {}; let n = 0;
          guide.forEach(function (g, i) {
            const q = questions[i] || {}, parts = Array.isArray(g.parts) ? g.parts : [], saved = (detail.marksByPart || {})[String(i)] || {};
            parts.forEach(function (part, pi) {
              if (Object.prototype.hasOwnProperty.call(saved, String(pi))) return;
              const info = choiceInfo(part, pi, detail.answers ? detail.answers[String(i)] : null, q.answerMode);
              if (info && info.suggested !== null) { (next[String(i)] = next[String(i)] || {})[String(pi)] = info.suggested; n += 1; }
            });
          });
          if (!n) return;
          setPartMarks(function (o) { const out = Object.assign({}, o); Object.keys(next).forEach(function (q) { out[q] = Object.assign({}, next[q], out[q] || {}); }); return out; });
          setAutoCount(n); setDirty(true);
        }, []);

        const released = detail.releasedVersion > 0;
        const edit = function (fn) { requestRef.current = null; setDirty(true); setMsg(null); fn(); };
        const errors = {};
        let total = 0, filled = 0, allDone = guide.length > 0;
        const round = function (n) { return Math.round(n * 100) / 100; };
        const maxOf = function (g, key) {
          const own = Number(g.marks) || 0, list = boxes[key];
          if (!list || !list.length) return own;
          const extra = list.reduce(function (t, b) { return t + (MARK_PATTERN.test(String(b.max).trim()) ? Number(b.max) : 0); }, 0);
          return round(Array.isArray(g.parts) && g.parts.length ? own + extra : extra);
        };
        guide.forEach(function (g, i) {
          const key = String(i), parts = Array.isArray(g.parts) ? g.parts : [];
          const rows = boxes[key] || [];
          rows.forEach(function (b) {
            const max = String(b.max).trim(), raw = String(b.awarded).trim();
            if (!MARK_PATTERN.test(max) || !(Number(max) > 0) || Number(max) > 1000) { errors[b.id] = 'Say what this box is out of, for example 2.'; errors[key] = errors[key] || 'Check the marking boxes.'; return; }
            if (raw === '') { allDone = false; return; }
            if (!MARK_PATTERN.test(raw)) { errors[b.id] = 'Enter a number such as 1 or 1.5.'; errors[key] = errors[key] || 'Check the marking boxes.'; return; }
            if (Number(raw) > Number(max)) { errors[b.id] = 'Cannot be more than ' + max + '.'; errors[key] = errors[key] || 'Check the marking boxes.'; return; }
            total += Number(raw); filled += 1;
          });
          if (rows.length && !parts.length) return;
          if (parts.length) {
            let partTotal = 0, answeredHere = 0; const awarded = {};
            parts.forEach(function (part, pi) {
              const pk = String(pi), raw = (partMarks[key] && partMarks[key][pk] != null ? String(partMarks[key][pk]) : '').trim(), max = Number(part.marks) || 0;
              if (raw === '') return;
              if (!MARK_PATTERN.test(raw)) { errors[key + '.' + pk] = 'Enter a number such as 1 or 1.5.'; return; }
              const n = Number(raw);
              if (n > max) { errors[key + '.' + pk] = 'Cannot be more than ' + max + '.'; return; }
              partTotal += n; filled += 1; answeredHere += 1; awarded[pk] = n;
            });
            if (paperRuleOf(g)) { const t = paperTally(g, awarded); total += t.score; if (!t.complete) allDone = false; }
            else { total += partTotal; if (answeredHere !== parts.length) allDone = false; }
          } else {
            const raw = (marks[key] == null ? '' : String(marks[key])).trim(), max = Number(g.marks) || 0;
            if (raw === '') { allDone = false; return; }
            if (!MARK_PATTERN.test(raw)) { errors[key] = 'Enter a number such as 3 or 2.5.'; return; }
            const n = Number(raw);
            if (n > max) { errors[key] = 'Cannot be more than ' + max + '.'; return; }
            total += n; filled += 1;
          }
        });
        total = round(total);
        const maxTotal = round(guide.reduce(function (s, g, i) { return s + maxOf(g, String(i)); }, 0));
        const hasErrors = Object.keys(errors).length > 0;
        const complete = allDone && filled > 0;
        const pct = maxTotal > 0 ? Math.round(total / maxTotal * 1000) / 10 : 0;
        const status = released ? 'released' : complete ? 'ready_to_release' : filled ? 'in_progress' : 'not_marked';
        const busy = !!saving;

        function submit(release, why) {
          if (busy || hasErrors) return;
          const payload = { marksByQuestion: {}, marksByPart: {}, markBoxes: {}, questionFeedback: {}, feedback: overall, releaseFeedback: !!release, shareModelAnswers: share, expectedVersion: detail.markVersion || 0 };
          guide.forEach(function (g, i) {
            const k = String(i), parts = Array.isArray(g.parts) ? g.parts : [];
            if (parts.length) {
              payload.marksByPart[k] = {};
              parts.forEach(function (part, pi) {
                const pk = String(pi), raw = (partMarks[k] && partMarks[k][pk] != null ? String(partMarks[k][pk]) : '').trim();
                if (raw !== '') payload.marksByPart[k][pk] = raw;
              });
            } else if (!(boxes[k] && boxes[k].length)) {
              const raw = (marks[k] == null ? '' : String(marks[k])).trim();
              if (raw !== '') payload.marksByQuestion[k] = raw;
            }
            if (boxes[k] && boxes[k].length) {
              payload.markBoxes[k] = boxes[k].map(function (b, n) {
                return { name: b.name.trim() || 'Box ' + (n + 1), max: String(b.max).trim(), awarded: String(b.awarded).trim(), comment: b.comment || '' };
              });
            }
            if (qfb[k] && String(qfb[k]).trim()) payload.questionFeedback[k] = qfb[k];
          });
          if (release) {
            if (!requestRef.current) requestRef.current = newRequestId();
            payload.releaseRequestId = requestRef.current;
            if (why) payload.correctionReason = why;
          }
          setSaving(release ? 'release' : 'save'); setMsg(null);
          data.saveTeacherMark(detail.assignmentId, detail.studentId, payload).then(function (saved) {
            requestRef.current = null; setDirty(false); setReason({ open: false, text: '' });
            props.onSaved(saved, release, saved && saved.idempotent);
          }).catch(function (e) {
            const code = e && e.code;
            if (code === 'version_conflict') setMsg({ kind: 'error', conflict: true, text: 'This submission was changed in another session. Reload to see the latest marks before you continue. Your typing here has not been saved.' });
            else if (code === 'reason_required') { setReason({ open: true, text: '' }); setMsg({ kind: 'error', text: 'This result was already released. Say briefly why you are correcting it.' }); }
            else setMsg({ kind: 'error', text: e && e.message ? e.message : 'Could not save. Check your connection and try again; nothing was released.' });
          }).then(function () { setSaving(''); });
        }
        const changeBoxes = function (key, fn) {
          edit(function () { setBoxes(function (all) { const next = Object.assign({}, all); next[key] = fn((next[key] || []).slice()); if (!next[key].length) delete next[key]; return next; }); });
        };
        const setBox = function (key, id, field, value) {
          changeBoxes(key, function (rows) { return rows.map(function (b) { return b.id === id ? Object.assign({}, b, { [field]: value }) : b; }); });
        };
        const addBox = function (key) {
          boxSeq.current += 1;
          const id = key + '-new' + boxSeq.current;
          changeBoxes(key, function (rows) { const last = rows[rows.length - 1]; rows.push({ id: id, name: '', max: last ? last.max : '1', awarded: '', comment: '', fresh: true }); return rows; });
        };
        const removeBox = function (key, box) {
          if ((box.name || box.awarded || box.comment) && !global.confirm('Remove the marking box "' + (box.name || 'unnamed') + '"?')) return;
          changeBoxes(key, function (rows) { return rows.filter(function (b) { return b.id !== box.id; }); });
        };
        const boxEditor = function (g, key) {
          const rows = boxes[key] || [], hasParts = Array.isArray(g.parts) && g.parts.length > 0, own = Number(g.marks) || 0;
          const got = round(rows.reduce(function (t, b) { return t + (MARK_PATTERN.test(String(b.awarded).trim()) ? Number(b.awarded) : 0); }, 0));
          return html`<div className="tmh-boxes">
            ${rows.map(function (b, n) {
              return html`<div className=${'tmh-box' + (errors[b.id] ? ' has-error' : '')} key=${b.id}>
                <input className="tmh-box-name" type="text" maxLength="80" autoComplete="off" autoFocus=${!!b.fresh} value=${b.name} aria-label=${'Name of marking box ' + (n + 1)} placeholder=${'Name, e.g. Question ' + (n + 1) + ' or 19(a)'}
                  onChange=${function (e) { setBox(key, b.id, 'name', e.target.value); }}/>
                <button type="button" className="tmh-box-remove" aria-label=${'Remove ' + (b.name || 'box ' + (n + 1))} onClick=${function () { removeBox(key, b); }}>✕</button>
                <div className="tmh-box-marks">
                  <input className="tmh-mark-input" inputMode="decimal" autoComplete="off" value=${b.awarded} placeholder="–" aria-label=${'Marks awarded for ' + (b.name || 'box ' + (n + 1))} onChange=${function (e) { setBox(key, b.id, 'awarded', e.target.value); }}/>
                  <span className="tmh-part-max">out of</span>
                  <input className="tmh-mark-input" inputMode="decimal" autoComplete="off" value=${b.max} aria-label=${(b.name || 'Box ' + (n + 1)) + ' is out of'} onChange=${function (e) { setBox(key, b.id, 'max', e.target.value); }}/>
                  <button type="button" className="tmh-quick-btn" onClick=${function () { setBox(key, b.id, 'awarded', String(b.max)); }}>Full</button>
                  <button type="button" className="tmh-quick-btn" onClick=${function () { setBox(key, b.id, 'awarded', '0'); }}>0</button>
                </div>
                <input className="tmh-box-comment" type="text" maxLength="500" autoComplete="off" value=${b.comment} placeholder="Comment for the student (optional)" aria-label=${'Comment on ' + (b.name || 'box ' + (n + 1))} onChange=${function (e) { setBox(key, b.id, 'comment', e.target.value); }}/>
                ${errors[b.id] ? html`<p className="tmh-field-error" role="alert">${errors[b.id]}</p>` : null}
              </div>`;
            })}
            <button type="button" className="tmh-btn tmh-btn-sm tmh-btn-light tmh-box-add" disabled=${rows.length >= 60} onClick=${function () { addBox(key); }}>+ Add marking box</button>
            ${rows.length ? html`<p className="tmh-field-hint">${hasParts
              ? 'These boxes are added to the marks above. This question is now out of ' + maxOf(g, key) + '.'
              : 'Boxes: ' + got + ' / ' + maxOf(g, key) + (maxOf(g, key) !== own ? '. The paper gave this question ' + own + '; your boxes now set what it is out of.' : '.')}</p>`
              : html`<p className="tmh-field-hint">Add one box for each answer you want to mark separately, such as essay or short-explanation answers.</p>`}
          </div>`;
        };
        function startRelease() {
          if (released && (dirty || detail.hasUnreleasedChanges)) { setReason({ open: true, text: reason.text }); return; }
          submit(true, '');
        }

        return html`<div className="tmh-ws" ref=${notationRootRef}>
          <div className="tmh-ws-bar">
            <div className="tmh-ws-score"><strong>${total}</strong><span>/ ${maxTotal} marks · ${pct}%</span></div>
            <span className=${'tmh-state tmh-state-' + status}>${STATUS_TEXT[status]}${released ? ' · v' + detail.releasedVersion : ''}</span>
            ${detail.hasUnreleasedChanges || (released && dirty) ? html`<span className="tmh-state tmh-state-warn">Unreleased changes</span>` : null}
          </div>
          ${autoCount ? html`<p className="tmh-ws-note tmh-auto-note">${autoCount} multiple-choice ${autoCount === 1 ? 'item was' : 'items were'} marked from your key. Check them, then press Save marks.</p>` : null}
          <p className="tmh-ws-note">${released ? 'The student sees the last released version. Edits stay private until you release a correction.' : 'Everything you save stays private to you until you release it.'}</p>
          <div className="tmh-q-list">
            ${guide.map(function (g, index) {
              const key = String(index), q = questions[index] || null, max = Number(g.marks) || 0;
              const answerValue = detail.answers ? detail.answers[key] : undefined;
              const shown = readableAnswer(q, answerValue);
              const answerPhotos = answerValue && typeof answerValue === 'object' && Array.isArray(answerValue.photos) ? answerValue.photos : [];
              const photoUrls = detail.answerPhotoUrls || {};
              return html`<article className=${'tmh-q' + (errors[key] ? ' has-error' : '')} key=${key}>
                <div className="tmh-q-head"><span className="tmh-q-no">Q${index + 1}</span><span className="tmh-q-type">${q && q.type ? String(q.type).replace(/_/g, ' ') : 'question'}</span><span className="tmh-q-max">${maxOf(g, key)} ${maxOf(g, key) === 1 ? 'mark' : 'marks'}</span></div>
                <p className="tmh-q-prompt">${q ? (q.prompt || q.text || q.question || q.title || '') : ''}</p>
                <div className="tmh-q-label">Student answer</div>
                <div className=${'tmh-answer-value' + (shown || answerPhotos.length || (answerValue && answerValue.choices && Object.keys(answerValue.choices).length) ? '' : ' is-empty')}>${shown || (answerPhotos.length ? 'Handwritten work attached' : answerValue && answerValue.choices && Object.keys(answerValue.choices).length ? 'Answered by tapping letters. See each item below.' : 'No answer supplied')}</div>
                ${answerPhotos.length ? h('div', { className: 'tmh-answer-photos', 'aria-label': 'Student handwritten work' }, answerPhotos.map(function (photoId, photoIndex) {
                  const url = photoUrls[photoId];
                  return url ? h('a', { className: 'tmh-answer-photo', key: photoId, href: url, target: '_blank', rel: 'noopener noreferrer' }, h('img', { src: url, alt: 'Student handwritten calculation, photo ' + (photoIndex + 1), loading: 'lazy' }), h('span', { text: 'Open photo ' + (photoIndex + 1) })) : h('p', { className: 'tmh-field-hint', key: photoId, text: 'Photo ' + (photoIndex + 1) + ' could not be loaded. ' + (detail.answerPhotoError ? detail.answerPhotoError + ' ' : '') + 'Reload this submission to try again.' });
                })) : null}
                ${g.expectedAnswer || g.rubric ? html`<details className="tmh-q-guide"><summary>Marking guide (only you can see this)</summary>
                  ${g.expectedAnswer ? html`<p><strong>Expected answer:</strong> ${g.expectedAnswer}</p>` : null}
                  ${g.rubric ? html`<p><strong>Rubric:</strong> ${g.rubric}</p>` : null}</details>` : null}
                ${Array.isArray(g.parts) && g.parts.length ? html`<div className="tmh-part-marking">
                  <p className="tmh-field-hint">Mark each one. The total is added up for you. Leave blank if not yet marked.</p>
                  ${paperRuleOf(g) ? html`<p className="tmh-rule-note">Students answer the compulsory questions and any ${paperRuleOf(g).pick} of the optional ones. The best ${paperRuleOf(g).pick} count towards the total.</p>` : null}
                  ${(function () {
                    const rule = paperRuleOf(g), awardedNow = {};
                    (g.parts || []).forEach(function (part, pi) { const raw = partMarks[key] && partMarks[key][String(pi)]; if (raw !== undefined && raw !== null && String(raw).trim() !== '' && MARK_PATTERN.test(String(raw).trim())) awardedNow[String(pi)] = Number(raw); });
                    const tally = paperTally(g, awardedNow);
                    let lastSection = null;
                    return paperGroups(g.parts, rule).map(function (grp) {
                      const setPart = function (pi, value) { edit(function () { setPartMarks(function (o) { const next = Object.assign({}, o), row = Object.assign({}, next[key] || {}); row[String(pi)] = value; next[key] = row; return next; }); }); };
                      const got = Math.round(grp.items.reduce(function (sum, it) { const v = partMarks[key] && Number(partMarks[key][String(it.index)]); return sum + (Number.isFinite(v) ? v : 0); }, 0) * 100) / 100;
                      const sectionHead = grp.section && grp.section !== lastSection ? html`<h4 className="tmh-section-head" key=${key + '-s-' + grp.section + grp.key}>Section ${grp.section}</h4>` : null;
                      lastSection = grp.section || lastSection;
                      return html`<div className="tmh-part-group" key=${key + '-g-' + grp.key}>
                        ${sectionHead}
                        ${grp.title ? html`<div className="tmh-part-group-head"><strong>${grp.title}${grp.optional ? html` <em className="tmh-tag">Optional${tally.counted[grp.key] ? ' · counts' : ''}</em>` : null}</strong><span>${got} / ${grp.marks}</span></div>` : null}
                        ${grp.items.map(function (it) {
                          const part = it.part, pi = it.index;
                          const pk = String(pi), partKey = key + '.' + pk, partMax = Number(part.marks) || 0, raw = partMarks[key] && partMarks[key][pk] != null ? partMarks[key][pk] : '';
                          const info = choiceInfo(part, pi, answerValue, q && q.answerMode);
                          const lang = Number(part.languageMarks) || 0;
                          const sp = splits[partKey] || {};
                          const setSplit = function (field, val) {
                            const cur = Object.assign({}, splits[partKey] || {}, { [field]: val });
                            setSplits(function (o) { return Object.assign({}, o, { [partKey]: cur }); });
                            const parts2 = [cur.c, cur.l].filter(function (x) { return x !== undefined && String(x).trim() !== ''; });
                            setPart(pi, parts2.length ? String(Math.round(parts2.reduce(function (t, x) { return t + (Number(x) || 0); }, 0) * 100) / 100) : '');
                          };
                          return html`<div className=${'tmh-part-grade tmh-depth-' + it.depth} key=${partKey}>
                            <label className="tmh-part-name" for=${'tmh-m-' + partKey}>${part.label || ('Part ' + String.fromCharCode(97 + pi))}
                              ${info ? html`<small className=${'tmh-choice ' + (info.chosen ? (info.chosen === info.key ? 'is-right' : 'is-wrong') : 'is-blank')}>${info.chosen ? 'Chose ' + info.chosen : 'No answer tapped'} · key ${info.key}</small>` : null}
                            </label>
                            <input id=${'tmh-m-' + partKey} className="tmh-mark-input" inputMode="decimal" autoComplete="off" aria-invalid=${errors[partKey] ? 'true' : 'false'} value=${raw}
                              onChange=${function (e) { setPart(pi, e.target.value); }} placeholder="–"/>
                            <span className="tmh-part-max">/ ${partMax}</span>
                            <span className="tmh-part-quick">
                              <button type="button" className="tmh-quick-btn" aria-label=${'Full marks for ' + part.label} onClick=${function () { setPart(pi, String(partMax)); }}>Full</button>
                              <button type="button" className="tmh-quick-btn" aria-label=${'Zero for ' + part.label} onClick=${function () { setPart(pi, '0'); }}>0</button>
                            </span>
                            ${lang > 0 && lang < partMax ? html`<div className="tmh-part-split">
                              <label>Content / ${Math.round((partMax - lang) * 100) / 100}<input inputMode="decimal" autoComplete="off" value=${sp.c === undefined ? '' : sp.c} onChange=${function (e) { setSplit('c', e.target.value); }} placeholder="–"/></label>
                              <label>Language / ${lang}<input inputMode="decimal" autoComplete="off" value=${sp.l === undefined ? '' : sp.l} onChange=${function (e) { setSplit('l', e.target.value); }} placeholder="–"/></label>
                              <span>Adds up to the mark above</span></div>` : null}
                            ${errors[partKey] ? html`<p className="tmh-field-error" role="alert">${errors[partKey]}</p>` : null}
                          </div>`;
                        })}
                      </div>`;
                    });
                  })()}
                  <p className="tmh-field-hint">Awarded for this question: ${(function () { const aw = {}; (g.parts || []).forEach(function (part, pi) { const raw = partMarks[key] && partMarks[key][String(pi)]; if (raw !== undefined && raw !== null && String(raw).trim() !== '' && MARK_PATTERN.test(String(raw).trim())) aw[String(pi)] = Number(raw); }); return paperTally(g, aw).score; })()} / ${max}</p>
                </div>` : (boxes[key] && boxes[key].length) ? null : html`<div><label className="tmh-mark-label" for=${'tmh-m-' + key}>Marks (0–${max})</label>
                    <input id=${'tmh-m-' + key} className="tmh-mark-input" inputMode="decimal" autoComplete="off" aria-invalid=${errors[key] ? 'true' : 'false'} value=${marks[key] == null ? '' : marks[key]}
                      onChange=${function (e) { const v = e.target.value; edit(function () { setMarks(function (o) { return Object.assign({}, o, { [key]: v }); }); }); }} placeholder="–"/>
                    ${errors[key] ? html`<p className="tmh-field-error" role="alert">${errors[key]}</p>` : html`<p className="tmh-field-hint">Leave blank if not yet marked. Blank is not zero.</p>`}</div>`}
                ${detail.markBoxes !== undefined ? boxEditor(g, key) : null}
                <div className="tmh-q-grade">
                  <div><label className="tmh-mark-label" for=${'tmh-f-' + key}>Feedback on this question</label>
                    <textarea id=${'tmh-f-' + key} className="tmh-mark-feedback" data-tm-notation="true" rows="2" maxLength="1000" value=${qfb[key] || ''}
                      onChange=${function (e) { const v = e.target.value; edit(function () { setQfb(function (o) { return Object.assign({}, o, { [key]: v }); }); }); }} placeholder="Optional"></textarea></div>
                </div>
              </article>`;
            })}
          </div>
          <label className="tmh-mark-label" for="tmh-overall">Overall feedback</label>
          <textarea id="tmh-overall" className="tmh-mark-feedback" data-tm-notation="true" rows="4" maxLength="5000" value=${overall} onChange=${function (e) { const v = e.target.value; edit(function () { setOverall(v); }); }} placeholder="A short, encouraging summary of what went well and what to improve."></textarea>
          <label className="tmh-check"><input type="checkbox" checked=${share} onChange=${function (e) { const v = e.target.checked; edit(function () { setShare(v); }); }}/> <span>Show the model answers to the student when released</span></label>
          ${msg ? html`<div className=${'tmh-notice tmh-notice-' + msg.kind} role="alert">${msg.text}${msg.conflict ? html` <button type="button" className="tmh-link" onClick=${props.onReload}>Reload latest</button>` : null}</div>` : null}
          ${reason.open ? html`<div className="tmh-reason">
            <label className="tmh-mark-label" for="tmh-reason">Reason for correction (the student is told, and it is kept in the audit history)</label>
            <textarea id="tmh-reason" className="tmh-mark-feedback" data-tm-notation="true" rows="2" maxLength="500" value=${reason.text} onChange=${function (e) { setReason({ open: true, text: e.target.value }); }} placeholder="e.g. Question 3 was marked wrongly"></textarea>
            <div className="tmh-mark-actions"><button type="button" className="tmh-btn tmh-btn-primary" disabled=${busy || hasErrors || reason.text.trim().length < 5} onClick=${function () { submit(true, reason.text.trim()); }}>${saving === 'release' ? 'Releasing…' : 'Release correction'}</button>
              <button type="button" className="tmh-btn tmh-btn-light" onClick=${function () { setReason({ open: false, text: '' }); }}>Cancel</button></div>
          </div>` : null}
          <div className="tmh-mark-actions tmh-sticky">
            <button type="button" className="tmh-btn tmh-btn-dark" disabled=${busy || hasErrors || !dirty} onClick=${function () { submit(false, ''); }}>${saving === 'save' ? 'Saving…' : 'Save marks'}</button>
            <button type="button" className="tmh-btn tmh-btn-primary" disabled=${busy || hasErrors || !complete || (released && !dirty && !detail.hasUnreleasedChanges)} onClick=${startRelease}>${saving === 'release' ? 'Releasing…' : released ? 'Release correction' : 'Save & release'}</button>
          </div>
          ${!complete ? html`<p className="tmh-field-hint">Finish marking to enable release (${filled} marks entered; optional questions only need the number the paper asks for).</p>` : null}
          ${detail.history && detail.history.length ? html`<details className="tmh-history"><summary>Release history (${detail.history.length})</summary><ul>${detail.history.map(function (v) {
            return html`<li key=${v.version}><strong>Version ${v.version}</strong> · ${v.score}/${v.totalPossible} · ${dateText(v.releasedAt)}${v.reason ? html`<br/><em>Correction: ${v.reason}</em>` : null}</li>`;
          })}</ul></details>` : null}
        </div>`;
      }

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
        const pendingState = useState(null);
        const pendingOpen = pendingState[0], setPendingOpen = pendingState[1];
        const workspaceState = useState(0);
        const workspaceKey = workspaceState[0], setWorkspaceKey = workspaceState[1];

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
          return function () { active = false; };
        }, [activeTab, reloadKey]);

        // One live listener for the teacher's assignments: changes arrive by themselves and only the changed
        // ones are read, instead of reading every assignment again each time a tab is opened.
        const retryState = useState(0); const listenRetry = retryState[0], setListenRetry = retryState[1];
        const listenFailed = React.useRef(false);
        useEffect(function () {
          if (!data) return undefined;
          listenFailed.current = false;
          setAssignments(function (a) { return Object.assign({}, a, { loading: !a.loaded, error: '' }); });
          return data.subscribeToAssignments({ scope: 'mine' }, function (error, items) {
            if (error) {
              listenFailed.current = true;
              setAssignments(function (a) { return Object.assign({}, a, { loading: false, error: error.message || 'Could not load assignments.' }); });
            } else setAssignments({ items: items, loading: false, error: '', loaded: true });
          });
        }, [listenRetry]);
        useEffect(function () { if (listenFailed.current) setListenRetry(function (n) { return n + 1; }); }, [activeTab, reloadKey]);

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
            if (active) setInbox({ items: result.submissions || [], loading: false, error: '', next: result.next || null, assignment: result.assignment || null, forAssignment: submissionAssignment });
          }).catch(function (error) {
            if (active) setInbox({ items: [], loading: false, error: error && error.message ? error.message : 'Could not load student submissions.', next: null, forAssignment: submissionAssignment });
          });
          return function () { active = false; };
        }, [activeTab, submissionAssignment, reloadKey, assignments.loaded]);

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

        function openRow(row, force) {
          setOpenedSubmission(row);
          setSubmissionDetail({ loading: true, error: '', value: null });
          setNotice(null);
          data.getTeacherSubmission(row.assignmentId, row.studentId, { force: force === true }).then(function (result) {
            setSubmissionDetail({ loading: false, error: '', value: result.submission });
            setWorkspaceKey(function (n) { return n + 1; });
          }).catch(function (error) {
            setSubmissionDetail({ loading: false, error: error && error.message ? error.message : 'Could not open this submission.', value: null });
          });
        }
        function openFromNotification(assignmentId, studentId) {
          setActiveTab('submissions');
          setSubmissionAssignment(assignmentId);
          setPendingOpen({ assignmentId: assignmentId, studentId: studentId });
        }
        useEffect(function () {
          if (!pendingOpen || inbox.loading || inbox.forAssignment !== pendingOpen.assignmentId) return;
          const row = inbox.items.find(function (r) { return r.studentId === pendingOpen.studentId; });
          setPendingOpen(null);
          if (row) openRow(row);
          else setNotice({ kind: 'error', text: 'That submission is not in the first page of this inbox. Use Refresh or scroll the list.' });
        }, [pendingOpen, inbox]);
        function onMarkSaved(saved, released, replay) {
          const row = openedSubmission;
          if (!row) return;
          setInbox(function (old) {
            return Object.assign({}, old, { items: old.items.map(function (r) {
              return r.studentId === row.studentId ? Object.assign({}, r, { marked: true, score: saved.score, totalPossible: saved.totalMarks, markVersion: saved.markVersion, releasedVersion: saved.releasedVersion, resultStatus: saved.resultStatus, feedbackReleased: !!saved.feedbackReleased }) : r;
            }) });
          });
          setNotice({ kind: 'success', text: replay ? 'Already released. Nothing was sent twice.' : released ? 'Released. The student has been notified.' : 'Marks saved privately. The student cannot see them yet.' });
          openRow(row, true);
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
                    <div className="tmh-row-title"><strong>${row.studentName}</strong><span className=${'tmh-state tmh-state-' + (row.resultStatus || 'not_marked')}>${STATUS_TEXT[row.resultStatus || 'not_marked']}</span>${row.late ? html`<span className="tmh-chip tmh-chip-incomplete">Late</span>` : null}</div>
                    <div className="tmh-row-meta">Student ID: ${row.officialStudentId || row.studentId} · ${row.className || selectedAssignment && selectedAssignment.className || ''}</div>
                    <div className="tmh-row-meta">Received ${dateText(row.receivedAt)}${row.marked && row.score !== null ? ' · ' + row.score + (row.totalPossible ? ' / ' + row.totalPossible : '') + ' marks' : ''}</div>
                  </div>
                  <div className="tmh-row-actions"><button type="button" className="tmh-btn tmh-btn-sm tmh-btn-dark" onClick=${function () { openRow(row); }}>${row.feedbackReleased ? 'Review' : 'Mark'}</button></div>
                </article>`; })}
              </div>
              ${openedSubmission ? html`<aside className="tmh-submission-detail tmh-fullview" role="dialog" aria-modal="true" aria-label=${'Marking ' + openedSubmission.studentName}>
                <div className="tmh-fullview-head"><button type="button" className="tmh-btn tmh-btn-sm tmh-btn-light" onClick=${function () { setOpenedSubmission(null); setSubmissionDetail({ loading: false, error: '', value: null }); }}>← Back</button><div><h2>${openedSubmission.studentName}</h2><p className="tmh-row-meta">${openedSubmission.officialStudentId || openedSubmission.studentId} · ${dateText(openedSubmission.receivedAt)}</p></div></div>
                ${submissionDetail.loading ? html`<div className="tmh-loading">Loading submitted answers…</div>` : null}
                ${submissionDetail.error ? html`<div className="tmh-notice tmh-notice-error">${submissionDetail.error}</div>` : null}
                ${submissionDetail.value ? html`<${MarkingWorkspace} key=${workspaceKey} detail=${submissionDetail.value} onSaved=${onMarkSaved} onReload=${function () { openRow(openedSubmission, true); }}/>` : null}
              </aside>` : null}
            </div>` : null}
          </section>`;
        }

        return html`<div className=${'tmh-page' + (activeTab === 'authoring' ? ' is-authoring' : '')}>
          ${activeTab !== 'authoring' ? html`<div className="tmh-head">
            <div className="tmh-head-copy"><p className="tmh-eyebrow">Homework studio</p><h1 className="tmh-title">Set, mark and return homework</h1><p className="tmh-sub">${config.services.schoolName || 'Create assignments, review what students hand in and release feedback when you are ready.'}</p>
              <div className="tmh-head-actions"><button type="button" className="tmh-btn tmh-btn-primary" onClick=${function () { openAuthoring(null); }}><${Icon} name="plus" size=${16}/> Create assignment</button><${NotificationBell} onOpen=${openFromNotification}/></div></div>
            <${HeroArt}/>
          </div>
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
