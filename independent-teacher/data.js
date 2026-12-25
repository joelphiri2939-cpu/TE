/* TeachMate — Independent Teacher Workspace: data access.
 * Every call goes to the TeachMate homework service with the teacher's Firebase sign-in. The service decides
 * what the teacher may see; nothing here is trusted as proof of who someone is. */
(function (global) {
  'use strict';

  function backendUrl() { return String(global.TM_HOMEWORK_BACKEND_URL || '').replace(/\/+$/, ''); }

  function fail(message, code, status) { var e = new Error(message); e.code = code || 'error'; e.status = status || 0; return e; }

  function call(method, path, body) {
    var auth = global.auth;
    if (!backendUrl()) return Promise.reject(fail('The homework service is not set up yet.', 'not_configured'));
    if (global.navigator && global.navigator.onLine === false) return Promise.reject(fail('You are offline. Connect to the internet and try again.', 'offline'));
    if (!auth || !auth.currentUser) return Promise.reject(fail('Please sign in again.', 'auth'));
    return auth.currentUser.getIdToken().then(function (token) {
      return fetch(backendUrl() + path, {
        method: method,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
      }).catch(function () { throw fail('Could not reach the TeachMate service. Check your connection and try again.', 'network'); });
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (!response.ok) throw fail(data.error || 'The service refused the request (' + response.status + ').', data.code || 'error', response.status);
        return data;
      });
    });
  }

  var q = encodeURIComponent;
  global.TMIndependentData = {
    me: function () { return call('GET', '/independent/teacher/me'); },
    activate: function (profile) { return call('POST', '/independent/teacher/activate', profile); },
    saveProfile: function (profile) { return call('PUT', '/independent/teacher/profile', profile); },
    code: function (action, extra) { return call('POST', '/independent/teacher/code', Object.assign({ action: action }, extra || {})); },
    listClasses: function () { return call('GET', '/independent/teacher/classes'); },
    createClass: function (c) { return call('POST', '/independent/teacher/classes', c); },
    updateClass: function (id, c) { return call('PUT', '/independent/teacher/classes/' + q(id), c); },
    setClassStatus: function (id, action) { return call('POST', '/independent/teacher/classes/' + q(id) + '/' + action, {}); },
    identity: function () { return call('GET', '/identity/me'); },
    setIntent: function (intent) { return call('POST', '/identity/intent', { intent: intent }); },
    listStudents: function (filter, after) {
      return call('GET', '/independent/teacher/students?filter=' + q(filter || 'all') + (after ? '&after=' + q(after) : ''));
    },
    decide: function (studentUid, classId, action) {
      return call('POST', '/independent/teacher/students/' + q(studentUid) + '/' + q(classId) + '/' + action, {});
    }
  };
})(window);
