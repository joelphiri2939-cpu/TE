/* Independent workspace — students and join requests.
   Lists come from the server one page at a time (100 students), so a teacher with hundreds of students never
   downloads them all at once. Each tab loads its own pages; "Show more" fetches the next page. */
(function (global) {
  'use strict';
  var UI = global.TMIndependentUI; var el = UI.el; var D = function () { return global.TMIndependentData; };
  var LABEL = { pending: 'Waiting', active: 'In class', rejected: 'Declined', revoked: 'Removed' };

  UI.sections.students = function () {
    var wrap = el('div', { class: 'tmi-stack' });
    var filter = 'pending';
    var lists = {};               // filter -> { rows: [], next: cursor|null, loaded: bool, error: '' }
    var counts = function () { var c = UI.state.counts || {}; return { pending: c.pending || 0, active: c.students || 0, all: null }; };

    function bucket(f) { return lists[f] || (lists[f] = { rows: [], next: null, loaded: false, loading: false, error: '' }); }
    function load(f, more) {
      var b = bucket(f);
      if (b.loading) return Promise.resolve();
      b.loading = true; b.error = ''; paint();
      return D().listStudents(f, more ? b.next : '').then(function (r) {
        b.rows = more ? b.rows.concat(r.students || []) : (r.students || []);
        b.next = r.next || null; b.loaded = true;
      }).catch(function (e) { b.error = e.message || 'Could not load students.'; })
        .then(function () { b.loading = false; paint(); });
    }
    function reloadAfterChange() {
      lists = {};
      return UI.refresh().then(function () { UI.render(); });
    }
    function act(student, cls, action, ask) {
      return UI.busyButton(ask.label, ask.variant, function () {
        if (ask.confirm && !global.confirm(ask.confirm)) return null;
        return D().decide(student.uid, cls.classId, action).then(reloadAfterChange);
      });
    }
    function paint() {
      wrap.replaceChildren();
      var c = counts();
      wrap.appendChild(el('h2', { text: 'My students' }));
      var bar = el('div', { class: 'tmi-seg', role: 'tablist' });
      [['pending', 'Waiting'], ['active', 'In my classes'], ['all', 'Everyone']].forEach(function (f) {
        var n = c[f[0]];
        bar.appendChild(el('button', { type: 'button', role: 'tab', class: 'tmi-seg-btn' + (filter === f[0] ? ' is-on' : ''), text: f[1] + (n === null ? '' : ' (' + n + ')'), on: { click: function () { filter = f[0]; paint(); } } }));
      });
      wrap.appendChild(bar);
      var b = bucket(filter);
      if (!b.loaded && !b.loading && !b.error) { load(filter, false); }
      if (b.error) {
        wrap.appendChild(el('div', { class: 'tmi-empty' }, el('strong', { text: 'Could not load students' }), el('p', { text: b.error }),
          UI.busyButton('Try again', 'primary', function () { return load(filter, false); })));
        return;
      }
      if (!b.loaded) { wrap.appendChild(el('p', { class: 'tmi-loading', text: 'Loading…' })); return; }
      if (!b.rows.length) {
        wrap.appendChild(UI.empty(filter === 'pending' ? 'No requests waiting' : 'No students yet',
          'Share your joining code. Students enter it in TeachMate Office, choose a class and appear here.'));
        return;
      }
      b.rows.forEach(function (s) {
        var card = el('article', { class: 'tmi-card tmi-student' }, el('div', { class: 'tmi-class-top' }, el('h3', { text: s.name }), el('span', { class: 'tmi-muted', text: s.email })));
        s.classes.filter(function (cl) { return filter === 'all' || cl.status === filter; }).forEach(function (cl) {
          var actions = [];
          if (cl.status === 'pending') { actions.push(act(s, cl, 'approve', { label: 'Approve', variant: 'primary' })); actions.push(act(s, cl, 'reject', { label: 'Decline' })); }
          if (cl.status === 'active') actions.push(act(s, cl, 'remove', { label: 'Remove', confirm: 'Remove ' + s.name + ' from ' + (cl.className || 'this class') + '? They lose access to its homework straight away.' }));
          card.appendChild(el('div', { class: 'tmi-student-class' }, el('div', null, el('strong', { text: cl.className || 'Class' }), el('span', { class: 'tmi-pill tmi-pill-' + cl.status, text: LABEL[cl.status] || cl.status })), el('div', { class: 'tmi-row' }, actions)));
        });
        wrap.appendChild(card);
      });
      if (b.next) wrap.appendChild(UI.busyButton('Show more students', '', function () { return load(filter, true); }));
    }
    paint();
    return wrap;
  };
})(window);
