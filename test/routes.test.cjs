'use strict';

/**
 * Static contract tests for the bridge route table.
 *
 * Source-extracts the route keys declared in extension/wb_bridge/api.js and
 * verifies the surface is exactly the v1 read-only set. If somebody adds a
 * mutating route they must update this test deliberately.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const API_FILE = path.resolve(__dirname, '..', 'extension', 'wb_bridge', 'api.js');

function declaredRoutes() {
  const src = fs.readFileSync(API_FILE, 'utf8');
  // Routes are declared inside `const routes = { ... };` as quoted keys.
  const start = src.indexOf('const routes = {');
  assert.ok(start >= 0, 'route table not found in api.js');
  const end = src.indexOf('};', start);
  const block = src.slice(start, end);
  const matches = [...block.matchAll(/"([A-Z]+ \/[A-Za-z/_]*)":/g)].map(m => m[1]);
  return matches;
}

const EXPECTED = [
  'GET /health',
  'GET /accounts',
  'POST /folders',
  'POST /messages/recent',
  'POST /messages/search',
  'POST /messages/get',
  'POST /messages/display',
  'POST /messages/exists',
];

const FORBIDDEN = [
  // Mutating operations explicitly absent from v1.
  'POST /messages/send',
  'POST /messages/reply',
  'POST /messages/forward',
  'POST /messages/delete',
  'POST /messages/move',
  'POST /messages/update',
  'POST /folders/create',
  'POST /folders/delete',
  'POST /filters/create',
  'POST /contacts/create',
  'POST /calendar/create',
];

test('route surface matches v1 expected list', () => {
  const got = declaredRoutes().sort();
  assert.deepEqual(got, [...EXPECTED].sort());
});

test('no mutating routes are exposed in v1', () => {
  const got = new Set(declaredRoutes());
  for (const r of FORBIDDEN) {
    assert.equal(got.has(r), false, `forbidden route present: ${r}`);
  }
});

test('all routes are GET or POST', () => {
  for (const r of declaredRoutes()) {
    const method = r.split(' ')[0];
    assert.ok(['GET', 'POST'].includes(method), `unexpected method: ${method}`);
  }
});

test('schema.json matches manifest experiment_apis namespace', () => {
  const schema = JSON.parse(fs.readFileSync(
    path.resolve(__dirname, '..', 'extension', 'wb_bridge', 'schema.json'), 'utf8'));
  assert.equal(schema[0].namespace, 'wbBridge');
  const fnNames = schema[0].functions.map(f => f.name).sort();
  assert.deepEqual(fnNames, ['getAccountAccessConfig', 'getServerInfo', 'setAccountAccess', 'start']);
});

test('manifest declares experiment_apis.wbBridge', () => {
  const manifest = JSON.parse(fs.readFileSync(
    path.resolve(__dirname, '..', 'extension', 'manifest.json'), 'utf8'));
  assert.ok(manifest.experiment_apis, 'manifest.experiment_apis should exist');
  assert.ok(manifest.experiment_apis.wbBridge, 'wbBridge namespace should be registered');
  assert.equal(
    manifest.experiment_apis.wbBridge.parent.script,
    'wb_bridge/api.js',
  );
});

test('manifest does not request compose or messagesMove permissions', () => {
  const manifest = JSON.parse(fs.readFileSync(
    path.resolve(__dirname, '..', 'extension', 'manifest.json'), 'utf8'));
  const perms = new Set(manifest.permissions || []);
  for (const forbidden of ['compose', 'messagesMove', 'addressBooks']) {
    assert.equal(perms.has(forbidden), false, `v1 must not request '${forbidden}' permission`);
  }
});
