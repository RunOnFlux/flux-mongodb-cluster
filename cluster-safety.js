const fs = require('node:fs');
const path = require('node:path');
const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');

function equalSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const first = Buffer.from(a);
  const second = Buffer.from(b);
  return first.length === second.length && timingSafeEqual(first, second);
}

function peerAuth(env = process.env) {
  const secret = env.MONGO_PEER_SECRET || env.MONGO_INITDB_ROOT_PASSWORD;
  const context = `${env.APP_NAME || ''}\0${env.MONGO_REPLICA_SET_NAME || 'rs0'}`;
  const mac = value => {
    if (!secret) throw new Error('Peer authentication requires MONGO_PEER_SECRET or the admin password');
    return createHmac('sha256', secret).update(`mongo-peer-v1\0${context}\0${value}`).digest('hex');
  };
  return {
    token: () => mac('probe'),
    signature: (nonce, body) => mac(`identity\0${nonce}\0${body}`),
    verify: (nonce, body, signature) => equalSecret(mac(`identity\0${nonce}\0${body}`), signature)
  };
}

async function probeIdentity(fetch, url, auth) {
  const nonce = randomBytes(32).toString('hex');
  const response = await fetch(url, {
    headers: { 'X-Flux-Cluster-Probe': auth.token(), 'X-Flux-Probe-Nonce': nonce },
    signal: AbortSignal.timeout(3000), timeout: 3000, size: 1024 * 1024, redirect: 'error'
  });
  if (!response.ok) throw new Error(`Peer identity unavailable: HTTP ${response.status}`);
  const body = await response.text();
  if (!auth.verify(nonce, body, response.headers.get('X-Flux-Identity-Signature'))) {
    throw new Error('Unsigned, altered, or replayed peer identity');
  }
  return JSON.parse(body);
}

function replicaSetId(config) {
  const id = config?.settings?.replicaSetId;
  const value = typeof id?.toHexString === 'function' ? id.toHexString() : id;
  if (typeof value !== 'string' || !/^[0-9a-f]{24}$/.test(value)) {
    throw new Error('Missing or invalid MongoDB replicaSetId');
  }
  return value;
}

function atomicJSON(filename, value) {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.tmp.${randomBytes(8).toString('hex')}`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, filename);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

class ClusterSafety {
  constructor({ env = process.env, dataDir = '/data/db', configDir = '/data/configdb' } = {}) {
    this.app = env.APP_NAME || '';
    this.set = env.MONGO_REPLICA_SET_NAME || 'rs0';
    this.expected = env.EXPECTED_REPLICA_SET_ID || null;
    this.retired = new Set((env.MONGO_RETIRED_HOSTS || '').split(',').map(host => host.trim()).filter(Boolean));
    if (this.expected && !/^[0-9a-f]{24}$/.test(this.expected)) throw new Error('Invalid EXPECTED_REPLICA_SET_ID');
    this.files = [path.join(configDir, 'cluster-identity.json'), path.join(dataDir, '.flux-cluster-identity.json')];
    this.dataDir = dataDir;
    this.creationFile = path.join(configDir, 'new-cluster-authorized.json');
    this.creationAttemptFile = path.join(configDir, 'new-cluster-attempted.json');
    assertCompleteArchives(dataDir);
    this.history = null;
    this.confirmations = new Map();
    for (const file of this.files) {
      if (!fs.existsSync(file)) continue;
      const history = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (history.app !== this.app || history.set !== this.set ||
          !/^[0-9a-f]{24}$/.test(history.id) || !Array.isArray(history.members) ||
          history.members.some(host => typeof host !== 'string') ||
          (this.expected && this.expected !== history.id)) {
        throw new Error('Persisted MongoDB identity conflicts with deployment configuration');
      }
      this.expected = history.id;
      this.history = { ...history, members: [...new Set([...(this.history?.members || []), ...history.members])] };
    }
  }

  record(config) {
    const id = replicaSetId(config);
    if (config._id !== this.set || (this.expected && this.expected !== id)) {
      throw new Error('Replica-set identity mismatch; preserving local data');
    }
    const members = config.members.map(member => member.host);
    this.expected = id;
    this.history = { app: this.app, set: this.set, id,
      members: [...new Set([...(this.history?.members || []), ...members])].sort() };
    for (const file of this.files) atomicJSON(file, this.history);
    return id;
  }

  confirm(operation, fingerprint, cycles = 3) {
    if (!Number.isInteger(cycles) || cycles < 2) throw new Error('Safety confirmation cycles must be at least 2');
    const old = this.confirmations.get(operation);
    const count = old?.fingerprint === fingerprint ? old.count + 1 : 1;
    this.confirmations.set(operation, { fingerprint, count });
    return count >= cycles;
  }

  reset(operation) { this.confirmations.delete(operation); }

  authorizeCreation(confirmation, tokenFile) {
    if (!this.app || confirmation !== this.app) throw new Error('Explicit app-name confirmation is required');
    if (this.expected || this.history) throw new Error('Existing replica sets cannot be reinitialized');
    if (fs.existsSync(this.creationAttemptFile)) throw new Error('Previous creation attempt requires operator review');
    if (!tokenFile || fs.existsSync(tokenFile + '.consumed')) throw new Error('A fresh operator token file is required');
    const stat = fs.lstatSync(tokenFile);
    if (!stat.isFile() || (stat.mode & 0o077) || fs.readFileSync(tokenFile).length < 32) {
      throw new Error('Operator token must be a private regular file with at least 32 bytes');
    }
    // O_EXCL prevents two authorizers from consuming the same token. Retain the
    // consumed marker outside deployment volumes so replacements cannot reuse it.
    fs.writeFileSync(tokenFile + '.consumed', 'consumed\n', { flag: 'wx', mode: 0o600 });
    fs.unlinkSync(tokenFile);
    atomicJSON(this.creationFile, { app: this.app, set: this.set });
  }

  creationAuthorized() {
    if (this.expected || fs.existsSync(this.creationAttemptFile) || !fs.existsSync(this.creationFile)) return false;
    const value = JSON.parse(fs.readFileSync(this.creationFile, 'utf8'));
    if (value.app !== this.app || value.set !== this.set) throw new Error('Creation authorization scope mismatch');
    return true;
  }

  consumeCreation() {
    if (!this.creationAuthorized()) throw new Error('Fresh replica-set creation requires one-time operator authorization');
    // Consume BEFORE replSetInitiate; failure/crash must not retry creation.
    atomicJSON(this.creationAttemptFile, { app: this.app, set: this.set });
    fs.unlinkSync(this.creationFile);
  }

  creationAttempted() {
    if (!fs.existsSync(this.creationAttemptFile)) return false;
    const value = JSON.parse(fs.readFileSync(this.creationAttemptFile, 'utf8'));
    if (value.app !== this.app || value.set !== this.set) throw new Error('Creation attempt scope mismatch');
    return true;
  }
}

function validateIdentity(identity, { app, set, host, expected }) {
  if (identity?.app !== app || identity.set !== set || identity.host !== host ||
      !['uninitialized', 'initialized'].includes(identity.kind)) throw new Error('Peer scope/host mismatch');
  if (identity.kind === 'initialized') {
    if (!/^[0-9a-f]{24}$/.test(identity.id) || (expected && identity.id !== expected) ||
        !Array.isArray(identity.members) || !identity.members.includes(host) ||
        identity.members.some(member => typeof member !== 'string')) {
      throw new Error('Peer replica-set identity mismatch');
    }
  } else if (identity.id !== null) {
    throw new Error('Uninitialized peer has persisted identity; cannot authorize creation');
  }
  return identity;
}

// Only MongoDB's own tooStale diagnosis justifies an automatic initial sync.
// A larger timestamp or a peer's opinion about the PRIMARY is insufficient.
function resyncSource(local, peers, expectedHosts) {
  if (local.kind !== 'initialized' || local.state !== 3 || local.tooStale !== true || !local.id) {
    throw new Error('Local member is not a confirmed too-stale RECOVERING member');
  }
  const hosts = [...new Set(expectedHosts)].filter(host => host !== local.host).sort();
  if (!hosts.length || peers.length !== hosts.length ||
      new Set(peers.map(peer => peer.host)).size !== hosts.length) throw new Error('Incomplete peer evidence');
  for (const peer of peers) {
    validateIdentity(peer, { app: local.app, set: local.set, expected: local.id, host: peer.host });
    if (!hosts.includes(peer.host) || peer.kind !== 'initialized' || ![1, 2].includes(peer.state) ||
        peer.tooStale || !peer.members.includes(local.host) ||
        JSON.stringify([...peer.members].sort()) !== JSON.stringify([...local.members].sort())) {
      throw new Error('Recovery requires healthy peers with matching committed membership');
    }
  }
  const primaries = peers.filter(peer => peer.state === 1 && peer.writable === true);
  if (primaries.length !== 1 || peers.some(peer => peer.primary !== primaries[0].host)) {
    throw new Error('No unique agreed writable primary');
  }
  return primaries[0];
}

function archiveData(dataDir) {
  const directory = path.join(dataDir, '.flux-recovery-archives');
  // A prior archive is retained and blocks a destructive retry / disk growth loop.
  assertNoRecoveryArchive(dataDir);
  const archive = path.join(directory, `${Date.now()}-${randomBytes(4).toString('hex')}`);
  fs.mkdirSync(archive, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(archive, 'data'), { mode: 0o700 });
  const entries = fs.readdirSync(dataDir).filter(name => !['.flux-recovery-archives', '.flux-cluster-identity.json'].includes(name));
  atomicJSON(path.join(archive, 'recovery-manifest.json'), { entries, complete: false });
  for (const name of entries) fs.renameSync(path.join(dataDir, name), path.join(archive, 'data', name));
  atomicJSON(path.join(archive, 'recovery-manifest.json'), { entries, complete: true });
  return archive;
}

function assertNoRecoveryArchive(dataDir) {
  const directory = path.join(dataDir, '.flux-recovery-archives');
  if (fs.existsSync(directory) && fs.readdirSync(directory).length) throw new Error('Previous recovery archive requires operator review');
}

function assertCompleteArchives(dataDir) {
  const directory = path.join(dataDir, '.flux-recovery-archives');
  if (!fs.existsSync(directory)) return;
  for (const name of fs.readdirSync(directory)) {
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, name, 'recovery-manifest.json'), 'utf8'));
    if (manifest.complete !== true) throw new Error('Interrupted recovery archive; preserve files and resolve manually before startup');
  }
}

module.exports = { peerAuth, equalSecret, probeIdentity, replicaSetId, ClusterSafety,
  validateIdentity, resyncSource, archiveData, assertCompleteArchives, assertNoRecoveryArchive };

if (require.main === module) {
  try {
    const safety = new ClusterSafety();
    if (process.argv[2] === 'authorize-new-cluster') {
      const option = name => process.argv[process.argv.indexOf(name) + 1];
      if (!process.argv.includes('--confirm-new-cluster') || !process.argv.includes('--operator-token-file')) {
        throw new Error('Use authorize-new-cluster --confirm-new-cluster APP_NAME --operator-token-file PATH');
      }
      safety.authorizeCreation(option('--confirm-new-cluster'), option('--operator-token-file'));
      console.log('One-time new-cluster authorization recorded; keep the consumed token marker outside deployment volumes');
    } else if (process.argv.length > 2) throw new Error('Unknown cluster-safety command');
  }
  catch (error) { console.error('MongoDB safety preflight failed: ' + error.message); process.exitCode = 1; }
}
