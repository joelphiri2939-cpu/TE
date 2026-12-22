/* Independent workspace — Overview and Profile. */
(function (global) {
  'use strict';
  var UI = global.TMIndependentUI; var el = UI.el; var D = function () { return global.TMIndependentData; };

  function stat(label, value, onClick) {
    return el('button', { type: 'button', class: 'tmi-stat', on: { click: onClick } }, el('strong', { text: String(value) }), el('span', { text: label }));
  }

  UI.sections.overview = function () {
    var S = UI.state; var t = S.teacher;
    var classes = UI.activeClasses();
    var pending = (S.students || []).filter(function (s) { return s.classes.some(function (c) { return c.status === 'pending'; }); });
    var out = el('div', { class: 'tmi-stack' });
    out.appendChild(el('section', { class: 'tmi-card tmi-hero' },
      el('p', { class: 'tmi-eyebrow', text: 'Independent teacher' }),
      el('h2', { text: 'Welcome, ' + t.displayName.split(' ')[0] }),
      el('p', { class: 'tmi-lead', text: 'Your own classes, students and homework. No school needed.' })));
    out.appendChild(el('div', { class: 'tmi-stats' },
      stat('Classes', classes.length, function () { UI.go('classes'); }),
      stat('Students', S.counts.students, function () { UI.go('students'); }),
      stat('Waiting for you', S.counts.pending, function () { UI.go('students'); })));

    if (UI.codeCard) out.appendChild(UI.codeCard(true));

    if (!classes.length) {
      out.appendChild(el('section', { class: 'tmi-card' }, el('h3', { text: 'Next step' }), el('p', { text: 'Create your first class. Students pick a class when they join with your code.' }),
        el('button', { type: 'button', class: 'tmi-btn tmi-btn-primary', text: 'Create a class', on: { click: function () { UI.go('classes'); } } })));
    } else {
      out.appendChild(el('section', { class: 'tmi-card' }, el('h3', { text: 'Homework' }), el('p', { text: 'Set work for a class, then mark what students hand in.' }),
        el('button', { type: 'button', class: 'tmi-btn tmi-btn-primary', text: 'Open homework', on: { click: function () { UI.go('homework'); } } })));
    }
    if (pending.length) {
      out.appendChild(el('section', { class: 'tmi-card' }, el('h3', { text: pending.length + (pending.length === 1 ? ' student is' : ' students are') + ' waiting' }),
        el('p', { text: 'Approve the ones you know before they can see your homework.' }),
        el('button', { type: 'button', class: 'tmi-btn', text: 'Review requests', on: { click: function () { UI.go('students'); } } })));
    }
    return out;
  };

  UI.sections.profile = function () {
    var t = UI.state.teacher;
    var name = el('input', { type: 'text', maxlength: '80', value: t.displayName });
    var phone = el('input', { type: 'tel', maxlength: '20', value: t.phone || '' });
    var subjects = el('input', { type: 'text', maxlength: '200', value: (t.subjects || []).join(', ') });
    var about = el('textarea', { rows: '3', maxlength: '300' }); about.value = t.description || '';
    var msg = el('p', { class: 'tmi-error', role: 'alert' });
    var save = UI.busyButton('Save profile', 'primary', function () {
      msg.textContent = '';
      return D().saveProfile({ displayName: name.value, phone: phone.value, subjects: subjects.value.split(','), description: about.value })
        .then(function () { return UI.refresh(); }).then(function () { UI.render(); UI.toast('Profile saved.'); })
        .catch(function (e) { msg.textContent = e.message; });
    });
    return el('section', { class: 'tmi-card' }, el('h2', { text: 'Your profile' }),
      el('p', { class: 'tmi-lead', text: 'Students see your name, subjects and the line below when they enter your code.' }),
      UI.field('Full name', name), UI.field('Phone number', phone), UI.field('Subjects', subjects, 'Separate with commas.'),
      UI.field('About you', about), UI.field('Sign-in email', el('input', { type: 'email', value: t.email || '', disabled: true })), msg, save);
  };
})(window);
