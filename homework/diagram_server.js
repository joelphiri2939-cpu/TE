/**
 * TeachMate Homework — Diagram server client
 * File: homework/diagram_server.js   (used by homework/data.js)
 *
 * The only code that talks to the TeachMate homework service on Render.
 * Render holds the Cloudflare R2 secrets; this file never sees them. It asks
 * Render (with the signed-in user's Firebase ID token) for short-lived signed
 * URLs, then moves the bytes directly to or from object storage. Firebase is
 * never used to carry diagram files.
 *
 * Errors carry a `code`: not_configured, offline, network, auth, forbidden,
 * invalid, not_found, conflict, expired, missing, corrupt, rate_limited,
 * storage, server.
 */
(function (global) {
  'use strict';

  const MODULE = 'TeachMateDiagramServer';

  function makeError(code, message, cause) {
    const error = new Error(message);
    error.name = 'TeachMateHomeworkError';
    error.code = code;
    if (cause !== undefined) error.cause = cause;
    return error;
  }

  function codeForStatus(status, serverCode) {
    if (serverCode) return serverCode;
    if (status === 401) return 'auth';
    if (status === 403) return 'forbidden';
    if (status === 404) return 'not_found';
    if (status === 409) return 'conflict';
    if (status === 400 || status === 413 || status === 422) return 'invalid';
    if (status === 429) return 'rate_limited';
    return 'server';
  }

  function create(options) {
    options = options || {};
    const baseUrl = String(options.baseUrl || '').replace(/\/+$/, '');
    const getIdToken = options.getIdToken;
    const getHeaders = typeof options.getHeaders === 'function' ? options.getHeaders : function () { return {}; };

    function isConfigured() { return !!baseUrl && typeof getIdToken === 'function'; }

    function assertOnline() {
      if (global.navigator && global.navigator.onLine === false) throw makeError('offline', 'You are offline. Connect to the internet and try again.');
    }

    function call(method, path, body) {
      if (!isConfigured()) return Promise.reject(makeError('not_configured', 'The homework service is not set up yet.'));
      try { assertOnline(); } catch (error) { return Promise.reject(error); }
      return Promise.resolve().then(getIdToken).catch(function (cause) {
        throw makeError('auth', 'Please sign in again.', cause);
      }).then(function (token) {
        return global.fetch(baseUrl + path, {
          method: method,
          headers: Object.assign({ Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, getHeaders()),
          body: body === undefined ? undefined : JSON.stringify(body)
        }).catch(function (cause) { throw makeError('network', 'Could not reach the TeachMate homework service.', cause); });
      }).then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (data) {
          if (!response.ok) {
            const error = makeError(codeForStatus(response.status, data.code), data.error || 'The homework service refused the request (' + response.status + ').');
            error.status = response.status;
            error.details = data.failures || null;
            throw error;
          }
          return data;
        });
      });
    }

    return {
      isConfigured: isConfigured,
      health: function () { return call('GET', '/health'); },
      signUploads: function (body) { return call('POST', '/homework/uploads/sign', body); },
      verifyUploads: function (body) { return call('POST', '/homework/uploads/verify', body); },
      discardUpload: function (body) { return call('POST', '/homework/uploads/discard', body); },
      releaseSuperseded: function (body) { return call('POST', '/homework/uploads/release', body); },
      purgeAssignment: function (body) { return call('POST', '/homework/uploads/purge', body); },
      signDownloads: function (body) { return call('POST', '/homework/resources/sign', body); },
      listTeacherSubmissions: function (assignmentId, options) {
        options = options || {};
        const query = '?limit=' + encodeURIComponent(options.limit || 25) +
          (options.cursor ? '&cursor=' + encodeURIComponent(options.cursor) : '');
        return call('GET', '/homework/teacher/assignments/' + encodeURIComponent(assignmentId) + '/submissions' + query);
      },
      getTeacherSubmission: function (assignmentId, studentId, have) {
        return call('GET', '/homework/teacher/assignments/' + encodeURIComponent(assignmentId) +
          '/submissions/' + encodeURIComponent(studentId) + (have ? '?have=' + encodeURIComponent(have) : ''));
      },
      getTeacherSubmissionPhotos: function (assignmentId, studentId, photoIds) {
        return call('POST', '/homework/teacher/assignments/' + encodeURIComponent(assignmentId) +
          '/submissions/' + encodeURIComponent(studentId) + '/photos', { photoIds: photoIds });
      },
      saveTeacherMark: function (assignmentId, studentId, payload) {
        return call('POST', '/homework/teacher/assignments/' + encodeURIComponent(assignmentId) +
          '/submissions/' + encodeURIComponent(studentId) + '/mark', payload);
      },
      // In-app notifications (teacher, school leader and student). Served by Render so the
      // database rules and the one source of truth stay in one place.
      getUnreadCount: function () { return call('GET', '/homework/notifications/unread-count'); },
      listNotifications: function (options) {
        options = options || {};
        return call('GET', '/homework/notifications?limit=' + encodeURIComponent(options.limit || 30) +
          (options.cursor ? '&cursor=' + encodeURIComponent(options.cursor) : ''));
      },
      markNotificationRead: function (id) { return call('POST', '/homework/notifications/' + encodeURIComponent(id) + '/read', {}); },
      markAllNotificationsRead: function () { return call('POST', '/homework/notifications/read-all', {}); },

      // Direct browser to storage upload with progress. `target` comes from signUploads().
      uploadObject: function (target, blob, handlers) {
        handlers = handlers || {};
        return new Promise(function (resolve, reject) {
          try { assertOnline(); } catch (error) { reject(error); return; }
          const xhr = new global.XMLHttpRequest();
          xhr.open(target.method || 'PUT', target.url);
          Object.keys(target.headers || {}).forEach(function (name) { xhr.setRequestHeader(name, target.headers[name]); });
          xhr.upload.onprogress = function (e) { if (e.lengthComputable && handlers.onProgress) handlers.onProgress(e.loaded, e.total); };
          xhr.onload = function () {
            if (xhr.status >= 200 && xhr.status < 300) resolve();
            else if (xhr.status === 401 || xhr.status === 403) reject(makeError('expired', 'The upload permission expired. Try publishing again.'));
            else reject(makeError('storage', 'The file store rejected an upload (' + xhr.status + ').'));
          };
          xhr.onerror = function () { reject(makeError('network', 'The connection dropped while uploading.')); };
          xhr.onabort = function () { reject(makeError('network', 'The upload was cancelled.')); };
          xhr.send(blob);
        });
      },

      // Direct storage to browser download. Returns a Blob.
      downloadObject: function (url) {
        try { assertOnline(); } catch (error) { return Promise.reject(error); }
        return global.fetch(url).catch(function (cause) {
          throw makeError('network', 'The connection dropped while downloading.', cause);
        }).then(function (response) {
          if (response.status === 401 || response.status === 403) throw makeError('expired', 'The download permission expired.');
          if (response.status === 404) throw makeError('missing', 'This file is no longer in storage.');
          if (!response.ok) throw makeError('storage', 'The file store returned an error (' + response.status + ').');
          return response.blob();
        });
      }
    };
  }

  global[MODULE] = Object.freeze({ version: '1.0.0', create: create, makeError: makeError });
})(window);
