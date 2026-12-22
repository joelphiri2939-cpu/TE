/* Independent workspace — joining code: view, copy, share, rotate, pause, and who may join. */
(function (global) {
  'use strict';
  var UI = global.TMIndependentUI; var el = UI.el; var D = function () { return global.TMIndependentData; };

  function copy(text) {
    if (global.navigator.clipboard && global.navigator.clipboard.writeText) return global.navigator.clipboard.writeText(text).then(function () { UI.toast('Code copied.'); }, function () { UI.toast('Could not copy. Select the code and copy it.', 'error'); });
    var ta = el('textarea', { value: text }); global.document.body.appendChild(ta); ta.select();
    try { global.document.execCommand('copy'); UI.toast('Code copied.'); } catch (e) { UI.toast('Could not copy. Select the code and copy it.', 'error'); }
    ta.remove(); return Promise.resolve();
  }
  function share(t) {
    var message = 'Join my class on TeachMate Office. Choose “Join an Independent Teacher” and enter this code: ' + t.joiningCode;
    if (global.navigator.share) return global.navigator.share({ title: 'Join my class on TeachMate', text: message }).catch(function () { /* cancelled */ });
    global.open('https://wa.me/?text=' + encodeURIComponent(message), '_blank', 'noopener');
    return Promise.resolve();
  }

  /* Shown on Overview (compact) and on the Joining code tab (full). */
  UI.codeCard = function (compact) {
    var t = UI.state.teacher;
    var off = !t.joiningEnabled;
    return el('section', { class: 'tmi-card tmi-code' + (off ? ' is-off' : '') },
      el('p', { class: 'tmi-eyebrow', text: 'Your joining code' }),
      el('div', { class: 'tmi-code-value', text: t.joiningCode, 'aria-label': 'Joining code ' + t.joiningCode.split('').join(' ') }),
      off ? el('p', { class: 'tmi-warn', text: 'Joining is paused. Students cannot use this code right now.' }) : null,
      el('div', { class: 'tmi-row' }, el('button', { type: 'button', class: 'tmi-btn tmi-btn-primary', text: 'Copy', on: { click: function () { copy(t.joiningCode); } } }),
        el('button', { type: 'button', class: 'tmi-btn', text: 'Share', on: { click: function () { share(t); } } }),
        compact ? el('button', { type: 'button', class: 'tmi-btn', text: 'Manage', on: { click: function () { UI.go('code'); } } }) : null));
  };

  UI.sections.code = function () {
    var S = UI.state; var t = S.teacher; var wrap = el('div', { class: 'tmi-stack' });
    wrap.appendChild(el('h2', { text: 'Joining code' }));
    wrap.appendChild(UI.codeCard(false));
    wrap.appendChild(el('section', { class: 'tmi-card' }, el('h3', { text: 'Who can join' }),
      el('p', { class: 'tmi-muted', text: 'Students create a TeachMate account, enter your code, see your name, then choose a class.' }),
      el('div', { class: 'tmi-seg' },
        [['approval', 'I approve each student'], ['auto', 'Join automatically']].map(function (o) {
          return el('button', { type: 'button', class: 'tmi-seg-btn' + (t.joinPolicy === o[0] ? ' is-on' : ''), text: o[1], on: { click: function () {
            if (t.joinPolicy === o[0]) return;
            if (o[0] === 'auto' && !global.confirm('Anyone who has your code will join straight away. Keep approval on if you want to check each student first. Continue?')) return;
            D().code('policy', { joinPolicy: o[0] }).then(function () { return UI.refresh(); }).then(function () { UI.render(); UI.toast('Saved.'); }).catch(function (e) { UI.toast(e.message, 'error'); });
          } } });
        })),
      el('p', { class: 'tmi-muted', text: t.joinPolicy === 'auto' ? 'New students are added to the class they choose without waiting.' : 'Recommended. New students wait until you approve them.' })));
    wrap.appendChild(el('section', { class: 'tmi-card' }, el('h3', { text: 'Pause or replace the code' }),
      el('p', { class: 'tmi-muted', text: 'Pausing stops new students from joining. Students already in your classes keep their access. A new code makes the old one stop working.' }),
      el('div', { class: 'tmi-row' },
        UI.busyButton(t.joiningEnabled ? 'Pause joining' : 'Allow joining again', t.joiningEnabled ? '' : 'primary', function () {
          return D().code(t.joiningEnabled ? 'disable' : 'enable').then(function () { return UI.refresh(); }).then(function () { UI.render(); });
        }),
        UI.busyButton('Make a new code', '', function () {
          if (!global.confirm('Make a new code? The current code “' + t.joiningCode + '” will stop working. Students already in your classes are not affected.')) return null;
          return D().code('rotate').then(function () { return UI.refresh(); }).then(function () { UI.render(); UI.toast('New code ready.'); });
        }))));
    return wrap;
  };
})(window);
