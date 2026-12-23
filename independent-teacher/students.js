/* Independent workspace — students and join requests. */
(function (global) {
  'use strict';
  var UI = global.TMIndependentUI; var el = UI.el; var D = function () { return global.TMIndependentData; };
  var LABEL = { pending: 'Waiting', active: 'In class', rejected: 'Declined', revoked: 'Removed' };

  UI.sections.students = function () {
    var wrap = el('div', { class: 'tmi-stack' }); var filter = 'pending';
    function act(student, cls, action, ask) {
      return UI.busyButton(ask.label, ask.variant, function () {
        if (ask.confirm && !global.confirm(ask.confirm)) return null;
        return D().decide(student.uid, cls.classId, action).then(function () { return UI.refresh(); }).then(function () { UI.render(); });
      });
    }
    function paint() {
      wrap.replaceChildren();
      var all = UI.state.students || [];
      var counts = { pending: 0, active: 0, all: all.length };
      all.forEach(function (s) { if (s.classes.some(function (c) { return c.status === 'pending'; })) counts.pending += 1; if (s.classes.some(function (c) { return c.status === 'active'; })) counts.active += 1; });
      wrap.appendChild(el('h2', { text: 'My students' }));
      var bar = el('div', { class: 'tmi-seg', role: 'tablist' });
      [['pending', 'Waiting'], ['active', 'In my classes'], ['all', 'Everyone']].forEach(function (f) {
        bar.appendChild(el('button', { type: 'button', role: 'tab', class: 'tmi-seg-btn' + (filter === f[0] ? ' is-on' : ''), text: f[1] + ' (' + counts[f[0]] + ')', on: { click: function () { filter = f[0]; paint(); } } }));
      });
      wrap.appendChild(bar);
      var rows = all.filter(function (s) {
        if (filter === 'all') return true;
        return s.classes.some(function (c) { return c.status === filter; });
      });
      if (!rows.length) {
        wrap.appendChild(UI.empty(filter === 'pending' ? 'No requests waiting' : filter === 'active' ? 'No students yet' : 'No students yet',
          'Share your joining code. Students enter it in TeachMate Office, choose a class and appear here.'));
        return;
      }
      rows.forEach(function (s) {
        var card = el('article', { class: 'tmi-card tmi-student' }, el('div', { class: 'tmi-class-top' }, el('h3', { text: s.name }), el('span', { class: 'tmi-muted', text: s.email })));
        s.classes.filter(function (c) { return filter === 'all' || c.status === filter; }).forEach(function (c) {
          var actions = [];
          if (c.status === 'pending') { actions.push(act(s, c, 'approve', { label: 'Approve', variant: 'primary' })); actions.push(act(s, c, 'reject', { label: 'Decline' })); }
          if (c.status === 'active') actions.push(act(s, c, 'remove', { label: 'Remove', confirm: 'Remove ' + s.name + ' from ' + (c.className || 'this class') + '? They lose access to its homework straight away.' }));
          card.appendChild(el('div', { class: 'tmi-student-class' }, el('div', null, el('strong', { text: c.className || 'Class' }), el('span', { class: 'tmi-pill tmi-pill-' + c.status, text: LABEL[c.status] || c.status })), el('div', { class: 'tmi-row' }, actions)));
        });
        wrap.appendChild(card);
      });
    }
    paint();
    return wrap;
  };
})(window);
