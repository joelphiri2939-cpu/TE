/* TeachMate — Independent Teacher Workspace (shell).
 *
 * A teacher with no school registers here, gets a personal joining code, creates classes, approves students,
 * and sets and marks homework with the same homework screens the school version uses. A teacher who also
 * belongs to a school keeps the same login and switches between the two workspaces.
 *
 * Load order: independent-teacher.js, data.js, dashboard.js, classes.js, students.js, joining-code.js.
 * The school app is untouched unless a teacher chooses this workspace. */
(function (global) {
  'use strict';

  var doc = global.document;
  var UI = global.TMIndependentUI = { sections: {} };

  /* ── tiny DOM helper (text is always set as text, never as HTML) ───────────── */
  function el(tag, props) {
    var node = doc.createElement(tag);
    props = props || {};
    Object.keys(props).forEach(function (key) {
      var v = props[key];
      if (v == null || v === false) return;
      if (key === 'class') node.className = v;
      else if (key === 'text') node.textContent = v;
      else if (key === 'on') Object.keys(v).forEach(function (ev) { node.addEventListener(ev, v[ev]); });
      else if (key === 'value') node.value = v;
      else node.setAttribute(key, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i += 1) append(node, arguments[i]);
    return node;
  }
  function append(node, child) {
    if (child == null || child === false) return;
    if (Array.isArray(child)) { child.forEach(function (c) { append(node, c); }); return; }
    node.appendChild(typeof child === 'object' ? child : doc.createTextNode(String(child)));
  }
  UI.el = el;

  var toastTimer = null;
  UI.toast = function (message, kind) {
    var old = doc.getElementById('tmi-toast'); if (old) old.remove();
    var t = el('div', { id: 'tmi-toast', class: 'tmi-toast' + (kind === 'error' ? ' is-error' : ''), role: 'status', text: message });
    (doc.getElementById('tmi-root') || doc.body).appendChild(t);
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.remove(); }, kind === 'error' ? 6000 : 3000);
  };

  /* A button that shows "Working…" and cannot be double-tapped while its action runs. */
  UI.busyButton = function (label, variant, action) {
    var b = el('button', { type: 'button', class: 'tmi-btn' + (variant ? ' tmi-btn-' + variant : ''), text: label });
    b.addEventListener('click', function () {
      if (b.disabled) return;
      b.disabled = true; b.textContent = 'Working…';
      Promise.resolve().then(action).catch(function (e) { UI.toast(e && e.message ? e.message : 'Something went wrong.', 'error'); })
        .then(function () { if (b.isConnected) { b.disabled = false; b.textContent = label; } });
    });
    return b;
  };
  UI.field = function (label, input, hint) {
    return el('label', { class: 'tmi-field' }, el('span', { class: 'tmi-label', text: label }), input, hint ? el('small', { text: hint }) : null);
  };
  UI.empty = function (title, note) { return el('div', { class: 'tmi-empty' }, el('strong', { text: title }), note ? el('p', { text: note }) : null); };

  /* ── state ─────────────────────────────────────────────────────────────────── */
  var S = { open: false, tab: 'overview', teacher: null, classes: [], counts: { students: 0, pending: 0 }, students: null, pendingStudents: [], studentsMore: false, identity: null, loading: false, error: '' };
  UI.state = S;
  var TABS = [['overview', 'Overview'], ['classes', 'Classes'], ['students', 'Students'], ['code', 'Joining code'], ['homework', 'Homework'], ['profile', 'Profile']];
  var root = null; var body = null; var tabsBar = null;

  function uid() { return global.auth && global.auth.currentUser ? global.auth.currentUser.uid : ''; }
  var prefKey = function () { return 'tm_ws:' + uid(); };
  function getPref() { try { return global.localStorage.getItem(prefKey()); } catch (e) { return null; } }
  function setPref(v) { try { if (v) global.localStorage.setItem(prefKey(), v); else global.localStorage.removeItem(prefKey()); } catch (e) { /* storage unavailable */ } }

  UI.activeClasses = function () { return S.classes.filter(function (c) { return c.status !== 'archived'; }); };

  UI.refresh = function () {
    return global.TMIndependentData.me().then(function (r) {
      if (r.activated) { S.teacher = r.teacher; S.classes = r.classes || []; S.counts = r.counts || S.counts; }
      else { S.teacher = null; return null; }
      // Only the first page of each list is loaded here; the Students tab pages through the rest.
      return Promise.all([
        global.TMIndependentData.listStudents('pending').catch(function () { return { students: S.pendingStudents || [] }; }),
        global.TMIndependentData.listStudents('active').catch(function () { return { students: S.students || [], next: null }; })
      ]).then(function (both) { return { pending: both[0], active: both[1] }; });
    }).then(function (r) {
      if (r && r.active) { S.pendingStudents = r.pending.students || []; S.students = r.active.students || []; S.studentsMore = !!r.active.next; }
      else { S.pendingStudents = []; S.students = []; S.studentsMore = false; }
      S.error = '';
    });
  };

  /* ── entering and leaving ──────────────────────────────────────────────────── */
  function hasSchoolProfile() {
    if (typeof global.getIndexedDB !== 'function') return Promise.resolve(false);
    return Promise.resolve(global.getIndexedDB('userProfile', uid())).then(function (p) { return !!(p && p.schoolId); }).catch(function () { return false; });
  }

  /* Called from the sign-in router before the school screens. Returns true when this workspace should open.
     The server says what the account really is (independent teacher, school teacher, both, new...) and that answer
     wins over anything remembered on this phone, so an independent teacher is never sent to school screens and a
     school teacher is never pulled out of their school unless they asked. */
  UI.shouldEnter = function (user) {
    var pref = null; var cached = null;
    try {
      var pending = global.localStorage.getItem('tm_ws_pending');
      if (pending === 'independent' || pending === 'school') { global.localStorage.setItem('tm_ws:' + user.uid, pending); global.localStorage.removeItem('tm_ws_pending'); }
      pref = global.localStorage.getItem('tm_ws:' + user.uid);
      cached = JSON.parse(global.localStorage.getItem('tm_id:' + user.uid) || 'null');
    } catch (e) { /* storage unavailable */ }
    function decide(t, intent) {
      switch (t) {
        case 'independent_teacher': return true;                          // no school exists for this account
        case 'dual_teacher': return pref === 'independent';               // both: school unless they chose otherwise
        case 'school_teacher': return pref === 'independent';             // only if they ticked "I teach on my own"
        case 'new': return pref === 'independent' || intent === 'independent'; // signed up as independent, or still unfinished
        default: return false;                                            // students, headteachers and admins never enter here
      }
    }
    function fallback() {
      // Offline or the service is unreachable: use the last answer the service gave, then what this phone remembers.
      if (cached && cached.t) return decide(cached.t, cached.intent);
      return pref === 'independent';
    }
    if (!global.navigator.onLine) return Promise.resolve(fallback());
    // The service may be waking up (free hosting sleeps), so try a few times before giving up.
    function ask(n) {
      return global.TMIndependentData.identity().catch(function (e) {
        if (n >= 2 || (e && (e.status === 401 || e.status === 403))) throw e;
        return new Promise(function (r) { setTimeout(r, n === 0 ? 1500 : 4000); }).then(function () { return ask(n + 1); });
      });
    }
    return ask(0).then(function (id) {
      S.identity = id;
      try { global.localStorage.setItem('tm_id:' + user.uid, JSON.stringify({ t: id.accountType, intent: id.intent || null })); } catch (e) { /* ignore */ }
      return decide(id.accountType, id.intent);
    }).catch(function () { return fallback(); });
  };

  /* Remember on the server that this account is an independent teacher, so every phone agrees. */
  UI.rememberIntent = function () {
    if (!global.auth || !global.auth.currentUser) return Promise.resolve(null);
    return global.TMIndependentData.setIntent('independent').catch(function () { return null; });
  };

  /* The school listener found no school for this account. If it is an independent teacher, go to their workspace
     instead of showing "School not found". Resolves true when it took over. */
  UI.onSchoolMissing = function () {
    if (!global.auth || !global.auth.currentUser || !global.navigator.onLine) return Promise.resolve(false);
    return global.TMIndependentData.identity().then(function (id) {
      S.identity = id;
      if (id.accountType === 'independent_teacher') { setPref('independent'); UI.open(); return true; }
      return false;
    }).catch(function () { return false; });
  };

  /* Offered on the school onboarding screen: "I don't belong to a school". */
  UI.chooseIndependent = function () {
    setPref('independent');
    UI.rememberIntent();
    var m = doc.getElementById('profile-modal'); if (m) m.style.display = 'none';
    return UI.open();
  };

  UI.reset = function () { UI.close(true); S.teacher = null; S.classes = []; S.students = null; S.pendingStudents = []; S.identity = null; };

  function build() {
    if (root) return;
    tabsBar = el('nav', { class: 'tmi-tabs', 'aria-label': 'Independent workspace sections' });
    body = el('main', { class: 'tmi-body', id: 'tmi-body' });
    var switchBtn = el('button', { type: 'button', class: 'tmi-switch', id: 'tmi-switch', text: 'School workspace', on: { click: switchToSchool } });
    root = el('div', { id: 'tmi-root', class: 'tmi-root', role: 'dialog', 'aria-label': 'Independent teacher workspace' },
      el('header', { class: 'tmi-head' },
        el('div', { class: 'tmi-brand' }, el('span', { class: 'tmi-badge', text: 'Independent' }), el('strong', { id: 'tmi-who', text: 'TeachMate' })),
        el('div', { class: 'tmi-head-actions' }, switchBtn, el('button', { type: 'button', class: 'tmi-switch', text: 'Close', on: { click: function () { UI.close(); } } }))),
      tabsBar, body);
    doc.body.appendChild(root);
  }

  UI.open = function (tab) {
    build();
    S.open = true; root.style.display = 'flex'; doc.documentElement.classList.add('tmi-open');
    if (tab) S.tab = tab;
    var showSwitch = function (has) { var b = doc.getElementById('tmi-switch'); if (b) b.style.display = has ? '' : 'none'; };
    if (S.identity) showSwitch(S.identity.accountType === 'dual_teacher' || (S.identity.school && S.identity.school.linked));
    else hasSchoolProfile().then(showSwitch);
    body.replaceChildren(el('p', { class: 'tmi-loading', text: 'Loading your workspace…' }));
    return UI.refresh().then(function () { setPref('independent'); render(); }).catch(function (e) {
      body.replaceChildren(el('div', { class: 'tmi-empty' }, el('strong', { text: 'Could not load your workspace' }), el('p', { text: e.message }),
        UI.busyButton('Try again', 'primary', function () { return UI.open(); })));
    });
  };

  UI.close = function (quiet) {
    if (!root) return;
    leaveHomework();
    root.style.display = 'none'; S.open = false; doc.documentElement.classList.remove('tmi-open');
    if (!quiet) {
      // Back to the school home screen when this teacher has one.
      if (global.currentTeacher && doc.getElementById('dashboard')) doc.getElementById('dashboard').style.display = 'block';
    }
  };

  function switchToSchool() {
    setPref('school');
    leaveHomework();
    global.location.reload(); // the school app starts fresh in its own workspace
  }

  /* From the school home screen: open this workspace (or its sign-up form). */
  UI.openFromHome = function () { setPref('independent'); return UI.open(); };

  /* ── rendering ─────────────────────────────────────────────────────────────── */
  function render() {
    var who = doc.getElementById('tmi-who');
    if (who) who.textContent = S.teacher ? S.teacher.displayName : 'Independent teacher';
    tabsBar.replaceChildren();
    if (!S.teacher) { tabsBar.style.display = 'none'; leaveHomework(); body.replaceChildren(activationForm()); return; }
    tabsBar.style.display = '';
    TABS.forEach(function (t) {
      tabsBar.appendChild(el('button', {
        type: 'button', class: 'tmi-tab' + (S.tab === t[0] ? ' is-on' : ''), 'aria-current': S.tab === t[0] ? 'page' : null,
        on: { click: function () { go(t[0]); } }
      }, t[1], t[0] === 'students' && S.counts.pending ? el('span', { class: 'tmi-dot', text: String(S.counts.pending) }) : null));
    });
    renderTab();
  }
  UI.render = render;

  function go(tab) { S.tab = tab; render(); }
  UI.go = go;

  function renderTab() {
    if (S.tab !== 'homework') leaveHomework();
    var s = UI.sections[S.tab];
    if (S.tab === 'homework') { body.replaceChildren(homeworkHost()); mountHomework(); return; }
    if (!s) { body.replaceChildren(UI.empty('Not available', 'This section did not load. Reload the app.')); return; }
    body.replaceChildren(s());
    body.scrollTop = 0;
  }

  /* ── first-time setup (also the registration step for a brand-new independent teacher) ───────── */
  function activationForm() {
    var u = global.auth && global.auth.currentUser;
    var name = el('input', { type: 'text', autocomplete: 'name', maxlength: '80', value: (u && u.displayName) || '', placeholder: 'e.g. Joel Phiri' });
    var phone = el('input', { type: 'tel', autocomplete: 'tel', maxlength: '20', placeholder: 'Optional' });
    var subjects = el('input', { type: 'text', maxlength: '200', placeholder: 'e.g. Mathematics, Physics' });
    var about = el('textarea', { rows: '3', maxlength: '300', placeholder: 'Optional. A line students will see, e.g. “Grade 10–12 maths tutor in Lusaka”.' });
    var msg = el('p', { class: 'tmi-error', role: 'alert' });
    var save = UI.busyButton('Create my workspace', 'primary', function () {
      msg.textContent = '';
      return global.TMIndependentData.activate({ displayName: name.value, phone: phone.value, subjects: subjects.value.split(','), description: about.value })
        .then(function () { return UI.refresh(); }).then(function () { S.tab = 'overview'; setPref('independent'); render(); UI.toast('Your workspace is ready.'); })
        .catch(function (e) { msg.textContent = e.message; });
    });
    return el('section', { class: 'tmi-card tmi-setup' },
      el('h2', { text: 'Set up your independent workspace' }),
      el('p', { class: 'tmi-lead', text: 'No school is needed. You will get a personal joining code to share with your students.' }),
      UI.field('Your full name', name), UI.field('Phone number', phone), UI.field('Subjects you teach', subjects, 'Separate with commas.'),
      UI.field('About you', about), msg, save);
  }

  /* ── homework: the existing homework screens, running inside this workspace ──────────────── */
  var hwHost = null; var hwMoved = false;
  function homeworkHost() { hwHost = el('div', { class: 'tmi-hw', id: 'tmi-hw' }); return hwHost; }
  function mountHomework() {
    var classes = UI.activeClasses().map(function (c) { return c.name; });
    if (!classes.length) {
      hwHost.appendChild(el('div', { class: 'tmi-card' }, UI.empty('Create a class first', 'Homework is set for a class. Add one, then come back here.'),
        el('button', { type: 'button', class: 'tmi-btn tmi-btn-primary', text: 'Create a class', on: { click: function () { go('classes'); } } })));
      return;
    }
    var rootEl = doc.getElementById('homework-root');
    if (!rootEl || typeof global.__tmMountHomework !== 'function') { hwHost.appendChild(UI.empty('Homework is not available', 'Reload the app and try again.')); return; }
    hwHost.appendChild(rootEl); hwMoved = true;
    try {
      global.__tmMountHomework({ teacherId: uid(), schoolId: 'ind:' + uid(), role: 'teacher', independent: true, classes: classes });
    } catch (e) { hwHost.appendChild(UI.empty('Homework could not start', e.message)); }
  }
  function leaveHomework() {
    if (!hwMoved) return;
    hwMoved = false;
    var rootEl = doc.getElementById('homework-root'); var section = doc.getElementById('homework');
    if (global.__tmHomeworkController) { try { global.__tmHomeworkController.destroy(); } catch (e) { /* already gone */ } global.__tmHomeworkController = null; }
    if (rootEl && section) section.appendChild(rootEl);
    // A teacher who also has a school gets the school homework back as it was.
    if (global.__tmHomeworkContext && typeof global.__tmMountHomework === 'function') { try { global.__tmMountHomework(); } catch (e) { /* school app mounts it on next open */ } }
  }

  /* Sign-in screen: a teacher without a school ticks this before signing in or registering. */
  doc.addEventListener('DOMContentLoaded', function () {
    var box = doc.getElementById('tmi-auth-toggle');
    if (!box) return;
    box.addEventListener('change', function () {
      try { if (box.checked) global.localStorage.setItem('tm_ws_pending', 'independent'); else global.localStorage.setItem('tm_ws_pending', 'school'); } catch (e) { /* ignore */ }
    });
  });
})(window);
