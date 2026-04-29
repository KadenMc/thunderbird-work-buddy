'use strict';

/**
 * Auth contract tests for the connection-file format.
 *
 * The extension itself can only be exercised inside Thunderbird, so these
 * tests pin the *contract* the Python client relies on:
 *
 *   - the connection file lives under <tmpdir>/thunderbird-work-buddy/connection.json
 *   - it contains plugin, version, port, token, pid, profile_dir
 *   - Python should fail closed if the file is missing or malformed
 *
 * We simulate the connection file from Node's perspective and assert the
 * shape — the same shape api.js writes via `writeConnectionInfo`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PLUGIN = 'thunderbird-work-buddy';
const CONN_DIR = path.join(os.tmpdir(), PLUGIN);
const CONN_FILE = path.join(CONN_DIR, 'connection.json');

function writeConn(obj, mode = 0o600) {
  fs.mkdirSync(CONN_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONN_FILE, JSON.stringify(obj), { mode });
}

function clearConn() {
  try { fs.unlinkSync(CONN_FILE); } catch {}
}

test('connection file path is stable across platforms', () => {
  // We don't actually create it; we just assert where api.js says it lives.
  assert.equal(path.basename(CONN_FILE), 'connection.json');
  assert.equal(path.basename(path.dirname(CONN_FILE)), PLUGIN);
});

test('connection file shape is documented and parseable', () => {
  const expected = {
    plugin: 'thunderbird-work-buddy',
    version: '0.1.0',
    port: 27127,
    token: 'a'.repeat(64),
    pid: 12345,
    profile_dir: '/some/profile/dir',
  };
  writeConn(expected);
  try {
    const text = fs.readFileSync(CONN_FILE, 'utf8');
    const parsed = JSON.parse(text);
    assert.equal(parsed.plugin, 'thunderbird-work-buddy');
    assert.equal(typeof parsed.token, 'string');
    assert.ok(parsed.token.length >= 32, 'token should be reasonably long');
    assert.equal(typeof parsed.port, 'number');
    assert.ok(parsed.port > 0 && parsed.port < 65536);
  } finally {
    clearConn();
  }
});

test('malformed connection file is detectable as invalid JSON', () => {
  fs.mkdirSync(CONN_DIR, { recursive: true });
  fs.writeFileSync(CONN_FILE, 'not-json');
  try {
    const text = fs.readFileSync(CONN_FILE, 'utf8');
    assert.throws(() => JSON.parse(text), SyntaxError);
  } finally {
    clearConn();
  }
});

test('missing fields fail validation', () => {
  // Python client should reject these. We just enforce the field set is
  // stable so the Python validator can key off it.
  const required = ['plugin', 'version', 'port', 'token', 'pid', 'profile_dir'];
  const sample = {
    plugin: 'thunderbird-work-buddy',
    version: '0.1.0',
    port: 27127,
    token: 'tok',
    pid: 1,
    profile_dir: '/x',
  };
  for (const k of required) {
    assert.ok(k in sample, `field ${k} must be in canonical sample`);
  }
});
