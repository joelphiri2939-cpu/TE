'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const server = fs.readFileSync(path.join(root, '..', 'server.js'), 'utf8');
const operations = fs.readFileSync(path.join(root, '..', 'operations.js'), 'utf8');

function routes(source) {
  return [...source.matchAll(/app\.(get|post|patch|put|delete)\(\s*['"`]([^'"`]+)['"`]/g)]
    .map(m => m[1].toUpperCase() + ' ' + m[2]);
}

test('server and operations do not register duplicate method/path handlers', () => {
  const all = [...routes(server), ...routes(operations)];
  const duplicates = all.filter((route, i) => all.indexOf(route) !== i);
  assert.deepEqual(duplicates, []);
});

test('trusted operations expose the expected core workflows', () => {
  const registered = new Set([...routes(server), ...routes(operations)]);
  for (const route of [
    'POST /schools/:schoolId/staff-attendance',
    'POST /schools/:schoolId/leave-requests',
    'POST /schools/:schoolId/teachers/:teacherId/revoke',
    'POST /schools/:schoolId/expenses',
    'POST /schools/:schoolId/payroll-periods',
    'POST /schools/:schoolId/promotion-batches',
    'POST /schools/:schoolId/assignments',
    'POST /student-portal/verify'
  ]) assert.ok(registered.has(route), 'Missing route: ' + route);
});

test('school-scoped middleware validates the school identifier before lookup', () => {
  assert.match(operations, /const manager = async[\s\S]*?if \(!validId\(req\.params\.schoolId\)\)/);
  assert.match(operations, /const staff = async[\s\S]*?if \(!validId\(req\.params\.schoolId\)\)/);
});

test('server normalizes teacher role casing before self-service checks', () => {
  assert.doesNotMatch(server, /req\.actor\.role === ['"]teacher['"]/);
  assert.match(server, /String\(req\.actor\.role \|\| ''\)\.toLowerCase\(\) === ['"]teacher['"]/);
});


test('student PIN attempts are reserved atomically before credential verification', () => {
  const verify = operations.slice(operations.indexOf("app.post('/student-portal/verify'"));
  assert.match(verify, /db\.runTransaction\(async tx=>/);
  assert.match(verify, /blockedUntil/);
  assert.match(verify, /if\(!attemptAllowed\)/);
});

test('finance writes enforce known categories and strict calendar-date shape', () => {
  assert.match(operations, /expenseCategories = new Set/);
  assert.match(operations, /const validDate = v => typeof v === 'string'/);
  assert.match(operations, /Date\.parse\(v \+ 'T00:00:00Z'\)/);
  assert.match(operations, /expenseCategories\.has\(b\.category\)/);
});

test('date validators reject impossible calendar dates rather than relying on Date.parse normalization', () => {
  assert.match(server, /getUTCFullYear\(\) === year && date\.getUTCMonth\(\) === month - 1 && date\.getUTCDate\(\) === day/);
  assert.match(operations, /getUTCFullYear\(\) === year && date\.getUTCMonth\(\) === month - 1 && date\.getUTCDate\(\) === day/);
});
