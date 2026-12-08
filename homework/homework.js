/**
 * TeachMate — Homework Module
 * File: homework/homework.js
 *
 * Production module entry point and lifecycle controller.
 *
 * IMPORTANT:
 * - This module does not initialize Firebase or create a second app instance.
 * - It does not assume global access to teacher, school, or class records.
 * - The host application must inject trusted runtime context and services.
 * - Persistence, publishing, submissions, and marking will be implemented in
 *   their dedicated components and connected through this entry point.
 *
 * Load this file once from the existing TeachMate application after the
 * application shell is available:
 *   <script src="homework/homework.js" defer></script>
 */
(function bootstrapTeachMateHomework(global) {
  'use strict';

  const MODULE_NAME = 'TeachMateHomework';
  const MODULE_VERSION = '1.0.0';
  const ERROR_PREFIX = '[TeachMate Homework]';

  if (!global || !global.document) {
    throw new Error(ERROR_PREFIX + ' A browser document is required.');
  }

  // Prevent accidental duplicate script inclusion from replacing a live module.
  if (global[MODULE_NAME]) {
    if (global[MODULE_NAME].version === MODULE_VERSION) {
      console.info(ERROR_PREFIX + ' Module is already registered; duplicate load ignored.');
      return;
    }

    throw new Error(
      ERROR_PREFIX + ' A different module version is already registered. ' +
      'Resolve the duplicate script/version before continuing.'
    );
  }

  const lifecycle = {
    status: 'registered',
    root: null,
    controller: null,
    initializedAt: null
  };

  function createModuleError(message, cause) {
    const error = new Error(ERROR_PREFIX + ' ' + message);
    error.name = 'TeachMateHomeworkError';

    if (cause !== undefined) {
      error.cause = cause;
    }

    return error;
  }

  function isElement(value) {
    return value !== null &&
      typeof value === 'object' &&
      value.nodeType === 1 &&
      typeof value.querySelector === 'function';
  }

  function resolveRoot(root) {
    if (typeof root === 'string') {
      const selector = root.trim();

      if (!selector) {
        throw createModuleError('The homework root selector cannot be empty.');
      }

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
      throw createModuleError(
        'A valid root DOM element is required. Pass root as an element or selector.'
      );
    }

    if (typeof options.getContext !== 'function') {
      throw createModuleError(
        'A getContext() function is required. The host app must supply the ' +
        'currently authenticated teacher and authorized school context.'
      );
    }

    if (!options.services || typeof options.services !== 'object' ||
        Array.isArray(options.services)) {
      throw createModuleError(
        'A services object is required. Inject existing application services; ' +
        'do not initialize Firebase inside this module.'
      );
    }

    return {
      root: root,
      getContext: options.getContext,
      services: Object.freeze(Object.assign({}, options.services)),
      onError: typeof options.onError === 'function' ? options.onError : null
    };
  }

  function createController(config) {
    let destroyed = false;

    function assertActive() {
      if (destroyed) {
        throw createModuleError('This module instance has already been destroyed.');
      }
    }

    function reportError(error, operation) {
      const normalized = error instanceof Error
        ? error
        : createModuleError(String(error || 'An unknown error occurred.'));

      console.error(
        ERROR_PREFIX + (operation ? ' ' + operation + ' failed:' : ' Error:'),
        normalized
      );

      if (config.onError) {
        try {
          config.onError(normalized, operation || 'unknown');
        } catch (callbackError) {
          console.error(ERROR_PREFIX + ' The configured error handler failed:', callbackError);
        }
      }

      return normalized;
    }

    function getContext() {
      assertActive();

      let context;

      try {
        context = config.getContext();
      } catch (error) {
        throw reportError(error, 'getContext');
      }

      if (!context || typeof context !== 'object' || Array.isArray(context)) {
        throw reportError(
          createModuleError('The host application returned an invalid user context.'),
          'getContext'
        );
      }

      // Do not silently invent identity or authorization values.
      const teacherId = typeof context.teacherId === 'string'
        ? context.teacherId.trim()
        : '';
      const schoolId = typeof context.schoolId === 'string'
        ? context.schoolId.trim()
        : '';

      if (!teacherId || !schoolId) {
        throw reportError(
          createModuleError(
            'The authenticated teacherId and schoolId are required before ' +
            'homework operations can run.'
          ),
          'getContext'
        );
      }

      return Object.freeze(Object.assign({}, context, {
        teacherId: teacherId,
        schoolId: schoolId
      }));
    }

    function getService(name) {
      assertActive();

      if (typeof name !== 'string' || !name.trim()) {
        throw createModuleError('A service name must be provided.');
      }

      const service = config.services[name];

      if (service === undefined || service === null) {
        throw createModuleError('Required service "' + name + '" has not been injected.');
      }

      return service;
    }

    function destroy() {
      if (destroyed) return;

      destroyed = true;

      if (lifecycle.controller === controller) {
        lifecycle.controller = null;
        lifecycle.root = null;
        lifecycle.status = 'registered';
        lifecycle.initializedAt = null;
      }
    }

    const controller = Object.freeze({
      getContext: getContext,
      getService: getService,
      reportError: reportError,
      destroy: destroy,
      get isDestroyed() {
        return destroyed;
      }
    });

    return controller;
  }

  function init(options) {
    if (lifecycle.status === 'initialized' && lifecycle.controller) {
      if (lifecycle.root === resolveRoot(options && options.root)) {
        return lifecycle.controller;
      }

      throw createModuleError(
        'The module is already initialized on another root. Destroy the existing ' +
        'instance before mounting it elsewhere.'
      );
    }

    const config = validateOptions(options);
    const controller = createController(config);

    // Validate runtime identity before declaring initialization successful.
    // This prevents a UI from appearing ready for an unauthenticated or
    // incorrectly scoped session.
    try {
      controller.getContext();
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

    console.info(ERROR_PREFIX + ' Module initialized.');

    return controller;
  }

  function getStatus() {
    return Object.freeze({
      name: MODULE_NAME,
      version: MODULE_VERSION,
      status: lifecycle.status,
      initializedAt: lifecycle.initializedAt
    });
  }

  global[MODULE_NAME] = Object.freeze({
    name: MODULE_NAME,
    version: MODULE_VERSION,
    init: init,
    getStatus: getStatus
  });

  console.info(ERROR_PREFIX + ' Module registered. Waiting for host application initialization.');
})(window);
