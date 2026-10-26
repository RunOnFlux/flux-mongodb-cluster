const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, X509Certificate } = require('node:crypto');
const { createSecureContext } = require('node:tls');

function tlsConfig(env = process.env) {
  const mode = env.MONGO_TLS_MODE || 'disabled';
  if (!['disabled', 'allowTLS', 'preferTLS', 'requireTLS'].includes(mode)) {
    throw new Error('MONGO_TLS_MODE must be disabled, allowTLS, preferTLS, or requireTLS');
  }
  return {
    mode,
    certificateKeyFile: env.MONGO_TLS_CERTIFICATE_KEY_FILE || '/data/configdb/tls/server.pem',
    caFile: env.MONGO_TLS_CA_FILE || '/data/configdb/tls/ca.pem'
  };
}

// allowTLS deliberately uses plaintext to peers so older members remain reachable.
// Local controller connections use TLS whenever the local server supports it.
function mongoTLSOptions({ peer = false, env = process.env } = {}) {
  const config = tlsConfig(env);
  if (config.mode === 'disabled' || (peer && config.mode === 'allowTLS')) return {};
  return { tls: true, tlsCAFile: config.caFile };
}

function writeSecret(filename, content) {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.tmp.${randomBytes(8).toString('hex')}`;
  try {
    fs.writeFileSync(temporary, content, { mode: 0o400, flag: 'wx' });
    fs.renameSync(temporary, filename);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function prepareTLS(env = process.env) {
  const config = tlsConfig(env);
  if (config.mode === 'disabled') return;
  if (path.resolve(config.certificateKeyFile) === path.resolve(config.caFile)) {
    throw new Error('TLS certificate/key and CA must use different files');
  }
  const pem = env.MONGO_TLS_CERTIFICATE_KEY_CONTENT || fs.readFileSync(config.certificateKeyFile, 'utf8');
  const ca = env.MONGO_TLS_CA_CONTENT || fs.readFileSync(config.caFile, 'utf8');
  const certificates = ca.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  if (!certificates?.length) throw new Error('TLS CA file must contain a PEM certificate');
  for (const certificate of certificates) new X509Certificate(certificate);
  // Validate key/certificate pairing before writing supplied secrets or starting mongod.
  createSecureContext({ key: pem, cert: pem, ca, minVersion: 'TLSv1.2' });
  if (env.MONGO_TLS_CERTIFICATE_KEY_CONTENT) writeSecret(config.certificateKeyFile, pem);
  if (env.MONGO_TLS_CA_CONTENT) writeSecret(config.caFile, ca);
}

module.exports = { tlsConfig, mongoTLSOptions, prepareTLS };

if (require.main === module) {
  try {
    prepareTLS();
  } catch (error) {
    console.error('MongoDB TLS setup failed: ' + error.message);
    process.exitCode = 1;
  }
}
