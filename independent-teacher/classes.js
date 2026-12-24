/* Independent workspace — classes. The class name is what homework is matched on, so it cannot be changed
   after creation; everything else can. */
(function (global) {
  'use strict';
  var UI = global.TMIndependentUI; var el = UI.el; var D = function () { return global.TMIndependentData; };

  function studentCount(cls) {
    var n = (UI.state.students || []).filter(function (s) { return s.classes.some(function (c) { return c.classId === cls.id && c.status === 'active'; }); }).length;
    return UI.state.studentsMore ? n + '+' : n; // the list is paged, so a very large class shows "100+" instead of a wrong number
  }

  function form(existing, done) {
    var name = el('input', { type: 'text', maxlength: '60', placeholder: 'e.g. Grade 10 Mathematics', value: existing ? existing.name : '', disabled: !!existing });
    var subject = el('input', { type: 'text', maxlength: '60', placeholder: 'e.g. Mathematics', value: existing ? existing.subject : '' });
    var level = el('input', { type: 'text', maxlength: '30', placeholder: 'e.g. Grade 10', value: existing ? existing.gradeLevel : '' });
    var about = el('textarea', { rows: '2', maxlength: '300', placeholder: 'Optional' }); about.value = existing ? existing.description : '';
    var msg = el('p', { class: 'tmi-error', role: 'alert' });
    var save = UI.busyButton(existing ? 'Save changes' : 'Create class', 'primary', function () {
      msg.textContent = '';
      var payload = { name: name.value, subject: subject.value, gradeLevel: level.value, description: about.value };
      var req = existing ? D().updateClass(existing.id, payload) : D().createClass(payload);
      return req.then(function () { return UI.refresh(); }).then(function () { done(true); UI.render(); UI.toast(existing ? 'Class updated.' : 'Class created.'); })
        .catch(function (e) { msg.textContent = e.message; });
    });
    return el('div', { class: 'tmi-card tmi-form' }, el('h3', { text: existing ? 'Edit class' : 'New class' }),
      UI.field('Class name', name, existing ? 'The name stays the same so homework keeps matching this class.' : 'Students see this name. It cannot be changed later.'),
      UI.field('Subject', subject), UI.field('Grade or level', level), UI.field('Description', about), msg,
      el('div', { class: 'tmi-row' }, save, el('button', { type: 'button', class: 'tmi-btn', text: 'Cancel', on: { click: function () { done(false); } } })));
  }

  UI.sections.classes = function () {
    var wrap = el('div', { class: 'tmi-stack' }); var showArchived = false;
    function paint(editing) {
      wrap.replaceChildren();
      var all = UI.state.classes; var list = all.filter(function (c) { return showArchived ? c.status === 'archived' : c.status !== 'archived'; });
      wrap.appendChild(el('div', { class: 'tmi-row tmi-between' }, el('h2', { text: showArchived ? 'Archived classes' : 'My classes' }),
        el('button', { type: 'button', class: 'tmi-btn tmi-btn-primary', text: '+ New class', on: { click: function () { paint('new'); } } })));
      if (editing === 'new') wrap.appendChild(form(null, function () { paint(); }));
      if (!list.length && editing !== 'new') wrap.appendChild(UI.empty(showArchived ? 'No archived classes' : 'No classes yet', showArchived ? '' : 'Create a class so students can join it with your code.'));
      list.forEach(function (c) {
        if (editing && editing.id === c.id) { wrap.appendChild(form(c, function () { paint(); })); return; }
        var archived = c.status === 'archived';
        wrap.appendChild(el('article', { class: 'tmi-card tmi-class' + (archived ? ' is-archived' : '') },
          el('div', { class: 'tmi-class-top' }, el('h3', { text: c.name }), el('span', { class: 'tmi-pill', text: studentCount(c) + (studentCount(c) === 1 ? ' student' : ' students') })),
          el('p', { class: 'tmi-muted', text: [c.subject, c.gradeLevel].filter(Boolean).join(' · ') || 'No subject set' }),
          c.description ? el('p', { text: c.description }) : null,
          el('div', { class: 'tmi-row' },
            archived ? null : el('button', { type: 'button', class: 'tmi-btn', text: 'Edit', on: { click: function () { paint(c); } } }),
            UI.busyButton(archived ? 'Restore' : 'Archive', archived ? 'primary' : '', function () {
              if (!archived && !global.confirm('Archive “' + c.name + '”? Students lose access to its homework until you restore it.')) return null;
              return D().setClassStatus(c.id, archived ? 'restore' : 'archive').then(function () { return UI.refresh(); }).then(function () { UI.render(); });
            }))));
      });
      var any = all.some(function (c) { return c.status === 'archived'; });
      if (any || showArchived) wrap.appendChild(el('button', { type: 'button', class: 'tmi-link', text: showArchived ? '← Back to active classes' : 'Show archived classes', on: { click: function () { showArchived = !showArchived; paint(); } } }));
    }
    paint();
    return wrap;
  };
})(window);
