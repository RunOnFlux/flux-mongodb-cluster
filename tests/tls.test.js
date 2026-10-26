const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { tlsConfig, mongoTLSOptions, prepareTLS } = require('../mongo-tls');

test('existing deployments remain plaintext without TLS configuration', () => {
  assert.equal(tlsConfig({}).mode, 'disabled');
  assert.deepEqual(mongoTLSOptions({ env: {} }), {});
  assert.deepEqual(mongoTLSOptions({ peer: true, env: {} }), {});
  // No TLS files are read or written in disabled mode.
  prepareTLS({ MONGO_TLS_CERTIFICATE_KEY_FILE: '/does/not/exist' });
});

test('mixed mode preserves old peers and uses verified TLS locally', () => {
  const env = { MONGO_TLS_MODE: 'allowTLS', MONGO_TLS_CA_FILE: '/certs/ca.pem' };
  assert.deepEqual(mongoTLSOptions({ env }), { tls: true, tlsCAFile: '/certs/ca.pem' });
  assert.deepEqual(mongoTLSOptions({ peer: true, env }), {});
  for (const mode of ['preferTLS', 'requireTLS']) {
    env.MONGO_TLS_MODE = mode;
    assert.deepEqual(mongoTLSOptions({ peer: true, env }), { tls: true, tlsCAFile: '/certs/ca.pem' });
  }
});

test('invalid modes and missing certificate files fail instead of disabling TLS', () => {
  assert.throws(() => tlsConfig({ MONGO_TLS_MODE: 'allowtls' }), /MONGO_TLS_MODE/);
  assert.throws(() => prepareTLS({ MONGO_TLS_MODE: 'requireTLS',
    MONGO_TLS_CERTIFICATE_KEY_FILE: '/does/not/exist' }), /ENOENT/);
});

test('supplied PEM material is validated, stored privately, and reusable as files', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mongodb-tls-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')],
  { stdio: 'ignore' });
  const ca = fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8');
  const pem = fs.readFileSync(path.join(dir, 'key.pem'), 'utf8') + ca;
  const env = { MONGO_TLS_MODE: 'allowTLS',
    MONGO_TLS_CERTIFICATE_KEY_FILE: path.join(dir, 'tls/server.pem'),
    MONGO_TLS_CA_FILE: path.join(dir, 'tls/ca.pem'),
    MONGO_TLS_CERTIFICATE_KEY_CONTENT: pem, MONGO_TLS_CA_CONTENT: ca };
  prepareTLS(env);
  for (const file of [env.MONGO_TLS_CERTIFICATE_KEY_FILE, env.MONGO_TLS_CA_FILE]) {
    assert.equal(fs.statSync(file).mode & 0o777, 0o400);
  }
  assert.equal(fs.statSync(path.join(dir, 'tls')).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'tls')).sort(), ['ca.pem', 'server.pem']);
  const { MONGO_TLS_CERTIFICATE_KEY_CONTENT, MONGO_TLS_CA_CONTENT, ...filesOnly } = env;
  prepareTLS(filesOnly);
  assert.throws(() => prepareTLS({ ...env, MONGO_TLS_CA_CONTENT: 'invalid CA' }), /PEM certificate/);
  assert.throws(() => prepareTLS({ ...env, MONGO_TLS_CERTIFICATE_KEY_CONTENT: ca }));
  assert.throws(() => prepareTLS({ ...env, MONGO_TLS_CA_FILE: env.MONGO_TLS_CERTIFICATE_KEY_FILE }), /different files/);
  // Failed validation must preserve existing usable material.
  assert.equal(fs.readFileSync(env.MONGO_TLS_CERTIFICATE_KEY_FILE, 'utf8'), pem);
  assert.equal(fs.readFileSync(env.MONGO_TLS_CA_FILE, 'utf8'), ca);
});
