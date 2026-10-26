const express = require('express');
const { MongoClient } = require('mongodb');
const fetch = require('node-fetch');
const fs = require('fs');
const { exec } = require('child_process');
const util = require('util');
const { tlsConfig, mongoTLSOptions } = require('./mongo-tls');
const { ClusterSafety, peerAuth, equalSecret, probeIdentity, validateIdentity, resyncSource, archiveData, assertNoRecoveryArchive } = require('./cluster-safety');

// Reject invalid modes before the controller starts serving requests.
tlsConfig();

const execAsync = util.promisify(exec);

// Read version
let VERSION = 'unknown';
try {
  VERSION = fs.readFileSync('/app/VERSION', 'utf8').trim();
} catch (e) {
  // Version file not found
}

// Environment variables
const APP_NAME = process.env.APP_NAME;
const REPLICA_SET_NAME = process.env.MONGO_REPLICA_SET_NAME || 'rs0';
const MONGO_USER = process.env.MONGO_INITDB_ROOT_USERNAME;
const MONGO_PASS = process.env.MONGO_INITDB_ROOT_PASSWORD;
const MONGO_PORT = process.env.MONGO_PORT || '27017';
const RECONCILE_INTERVAL = parseInt(process.env.RECONCILE_INTERVAL || '30000');
const API_PORT = parseInt(process.env.API_PORT || '3000'); // Internal port where API server listens
const EXTERNAL_API_PORT = parseInt(process.env.EXTERNAL_API_PORT || process.env.API_PORT || '3000'); // External port for peer-to-peer communication
const FLUX_API_URL = process.env.FLUX_API_OVERRIDE
  ? `${process.env.FLUX_API_OVERRIDE}/apps/location/${APP_NAME}`
  : `https://api.runonflux.io/apps/location/${APP_NAME}`;

// MongoDB connection URIs
const MONGO_URI_NO_AUTH = `mongodb://localhost:${MONGO_PORT}/?replicaSet=${REPLICA_SET_NAME}&directConnection=true`;
const MONGO_URI_WITH_AUTH = `mongodb://${encodeURIComponent(MONGO_USER)}:${encodeURIComponent(MONGO_PASS)}@localhost:${MONGO_PORT}/?replicaSet=${REPLICA_SET_NAME}&directConnection=true`;
let mongoClient = null;
let myIP = null;
let myHostname = null;
const safety = new ClusterSafety();
const auth = peerAuth();
const seedHosts = (process.env.MONGO_SEED_HOSTS || '').split(',').map(host => host.trim()).filter(Boolean);
let recoveryRunning = false;
let usingLocalhostException = false;

// Logging
function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

// Get local IP
async function getLocalIP() {
  try {
    const { stdout } = await execAsync("hostname -I | awk '{print $1}'");
    return stdout.trim();
  } catch (error) {
    log(`Error getting local IP: ${error.message}`);
    return null;
  }
}

// Update /etc/hosts with peer hostnames -> IP mappings
async function updateHostsFile(peerIPs) {
  try {
    // Read current /etc/hosts
    let hostsContent = fs.readFileSync('/etc/hosts', 'utf8');
    let modified = false;

    // Add each peer IP with its corresponding hostname
    for (const ip of peerIPs) {
      const hostname = `mongo-${ip.replace(/\./g, '-')}.mongo-cluster`;

      // Check if this hostname already exists
      if (!hostsContent.includes(hostname)) {
        hostsContent += `\n${ip} ${hostname}`;
        log(`Added ${hostname} -> ${ip} to /etc/hosts`);
        modified = true;
      }
    }

    if (modified) {
      fs.writeFileSync('/etc/hosts', hostsContent);
    }
  } catch (error) {
    log(`Error updating /etc/hosts: ${error.message}`);
  }
}

// Fetch all IPs from Flux API (including our own)
async function fetchAllIPs() {
  try {
    const response = await fetch(FLUX_API_URL, { timeout: 5000, signal: AbortSignal.timeout(5000), size: 1024 * 1024 });
    const data = await response.json();

    if (data.status === 'success' && data.data && data.data.length > 0) {
      const allIPs = [...new Set(data.data
        .map(node => node.ip.split(':')[0])
        .filter(ip => /^\d{1,3}(\.\d{1,3}){3}$/.test(ip)))].sort();

      log(`Discovered all IPs from Flux API: ${allIPs.join(', ')}`);
      return allIPs;
    }

    log('No nodes found in Flux API');
    return [];
  } catch (error) {
    log(`Error fetching IPs from Flux API: ${error.message}`);
    return [];
  }
}

// Fetch peer IPs from Flux API (excluding our own)
async function fetchPeerIPs() {
  const allIPs = await fetchAllIPs();
  return allIPs.filter(ip => ip !== myIP);
}

// Check if this node can reach itself via hostname (with retries)
async function canReachSelf() {
  const maxRetries = 3;
  const retryDelay = 2000; // 2 seconds between retries

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      // Use hostname instead of IP for self-reachability check
      // The hostname resolves to 127.0.0.1 (production) or private IP (local testing)
      // Use internal API_PORT for self-check (localhost)
      const response = await fetch(`http://${myHostname}:${API_PORT}/health`, {
        signal: AbortSignal.timeout(5000)
      });

      if (response.ok) {
        if (attempt > 1) {
          log(`Self-reachability check via ${myHostname} succeeded on attempt ${attempt}`);
        }
        return true;
      }
    } catch (error) {
      log(`Self-reachability check via ${myHostname} attempt ${attempt}/${maxRetries} failed: ${error.message}`);

      if (attempt < maxRetries) {
        log(`Retrying in ${retryDelay}ms...`);
        await new Promise(resolve => setTimeout(resolve, retryDelay));
      }
    }
  }

  log(`Self-reachability check via ${myHostname} failed after ${maxRetries} attempts`);
  return false;
}

// Connect to MongoDB (try with auth first, fall back to no auth)
async function connectMongo() {
  // Try with authentication first
  try {
    mongoClient = new MongoClient(MONGO_URI_WITH_AUTH, mongoTLSOptions());
    await mongoClient.connect();
    usingLocalhostException = false;
    log('Connected to MongoDB with authentication');
    return mongoClient;
  } catch (error) {
    await mongoClient?.close();
    if (error.message.includes('Authentication failed')) {
      log('Authentication failed, trying without auth (localhost exception)...');
      try {
        mongoClient = new MongoClient(MONGO_URI_NO_AUTH, mongoTLSOptions());
        await mongoClient.connect();
        usingLocalhostException = true;
        log('Connected to MongoDB without authentication (using localhost exception)');
        return mongoClient;
      } catch (noAuthError) {
        await mongoClient?.close();
        log(`MongoDB connection error (no auth): ${noAuthError.message}`);
        return null;
      }
    }
    log(`MongoDB connection error: ${error.message}`);
    return null;
  }
}

// Get replica set status
async function getReplicaSetStatus() {
  try {
    const admin = mongoClient.db('admin');
    const status = await admin.command({ replSetGetStatus: 1 });
    return status;
  } catch (error) {
    if (error.codeName === 'NotYetInitialized') {
      return { notInitialized: true };
    }
    // If authentication is required, replica set exists but we're not authenticated
    if (error.codeName === 'Unauthorized' || error.message.includes('Authentication') || error.message.includes('requires authentication')) {
      return { needsAuth: true };
    }
    throw error;
  }
}

// Health/read-only API calls must never replace the bootstrap connection.
async function isPrimary() {
  if (!mongoClient || mongoClient.topology?.isConnected() === false) return false;
  try {
    const result = await mongoClient.db('admin').command({ hello: 1 });
    return result.isWritablePrimary === true;
  } catch (error) {
    log(`Error checking primary status: ${error.message}`);
    return false;
  }
}

// Create root user after replica set initialization
async function createRootUserAfterInit() {
  if (!MONGO_USER || !MONGO_PASS) {
    log('No MongoDB credentials provided, skipping user creation');
    return false;
  }

  try {
    log('Creating root user after replica set initialization...');
    const admin = mongoClient.db('admin');

    await admin.command({
      createUser: MONGO_USER,
      pwd: MONGO_PASS,
      roles: [{ role: 'root', db: 'admin' }]
    });
    log(`Root user '${MONGO_USER}' created successfully`);

    // Reconnect with authentication
    log('Reconnecting with authentication...');
    await mongoClient.close();
    mongoClient = new MongoClient(MONGO_URI_WITH_AUTH, mongoTLSOptions());
    await mongoClient.connect();
    usingLocalhostException = false;
    log('Successfully reconnected with authentication');
    return true;
  } catch (error) {
    if (error.codeName === 'DuplicateKey' || error.code === 51003) {
      log('Root user already exists');
      return false;
    }
    log(`Error creating root user: ${error.message}`);
    return false;
  }
}

// Initialize replica set
async function initializeReplicaSet() {
  try {
    const admin = mongoClient.db('admin');

    // Use hostname instead of IP for NAT compatibility
    // The hostname will resolve to localhost for this node, but to public IP for others
    const config = {
      _id: REPLICA_SET_NAME,
      members: [{ _id: 0, host: `${myHostname}:${MONGO_PORT}` }]
    };

    await admin.command({ replSetInitiate: config });
    log(`Replica set initialized with ${myHostname}:${MONGO_PORT}`);

    // Wait for election
    log('Waiting for primary election...');
    await new Promise(resolve => setTimeout(resolve, 5000));

    // Create root user after replica set is initialized
    await createRootUserAfterInit();

  } catch (error) {
    if (error.codeName === 'AlreadyInitialized') {
      log('Replica set already initialized');
    } else {
      throw error;
    }
  }
}

// Get current replica set configuration
async function getReplicaSetConfig() {
  try {
    const admin = mongoClient.db('admin');
    const result = await admin.command({ replSetGetConfig: 1 });
    return result.config;
  } catch (error) {
    log(`Error getting replica set config: ${error.message}`);
    return null;
  }
}

// Get the latest oplog timestamp from this node
async function getLatestOplogTimestamp() {
  try {
    const local = mongoClient.db('local');
    const oplog = local.collection('oplog.rs');

    // Get the most recent oplog entry
    const latestEntry = await oplog.find().sort({ ts: -1 }).limit(1).toArray();

    if (latestEntry.length > 0) {
      const timestamp = latestEntry[0].ts;
      return {
        timestamp: timestamp,
        time: timestamp.getHighBits(), // Seconds since epoch
        counter: timestamp.getLowBits() // Counter within that second
      };
    }

    return null;
  } catch (error) {
    log(`Error getting oplog timestamp: ${error.message}`);
    return null;
  }
}

// Get MongoDB cluster entries from /etc/hosts file
// If useExternalIP is true, replace localhost/127.0.0.1 with actual public IP for self
function getClusterHostsEntries(useExternalIP = false) {
  try {
    const hostsContent = fs.readFileSync('/etc/hosts', 'utf8');
    const lines = hostsContent.split('\n');
    const clusterEntries = [];

    for (const line of lines) {
      // Skip empty lines and comments
      if (!line.trim() || line.trim().startsWith('#')) {
        continue;
      }

      // Look for lines containing .mongo-cluster
      if (line.includes('.mongo-cluster')) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 2) {
          let ip = parts[0];
          const hostname = parts[1];

          // If external IP mode is enabled and this is our own hostname,
          // replace 127.0.0.1 with the actual public IP
          if (useExternalIP && hostname === myHostname && (ip === '127.0.0.1' || ip === 'localhost')) {
            ip = myIP;
          }

          clusterEntries.push({ ip, hostname });
        }
      }
    }

    return clusterEntries;
  } catch (error) {
    log(`Error reading /etc/hosts: ${error.message}`);
    return [];
  }
}

// MongoDB identity is read locally; peers cannot choose or replace the pin.
async function localIdentity() {
  const admin = mongoClient.db('admin');
  // hello is permitted before the first admin user exists. The localhost
  // exception does not grant replSetGetConfig on an uninitialized server.
  const hello = await admin.command({ hello: 1 });
  if (!hello.setName && hello.isreplicaset === true) {
    return { app: APP_NAME || '', set: REPLICA_SET_NAME, host: `${myHostname}:${MONGO_PORT}`,
      kind: 'uninitialized', id: safety.expected, members: [], creationAuthorized: safety.creationAuthorized() };
  }
  if (hello.setName && hello.setName !== REPLICA_SET_NAME) throw new Error('Local replica-set name mismatch');
  let config;
  try {
    config = (await admin.command({ replSetGetConfig: 1 })).config;
  } catch (error) {
    if (error.codeName !== 'NotYetInitialized' && error.code !== 94) throw error;
    return { app: APP_NAME || '', set: REPLICA_SET_NAME, host: `${myHostname}:${MONGO_PORT}`,
      kind: 'uninitialized', id: safety.expected, members: [], creationAuthorized: safety.creationAuthorized() };
  }
  const id = safety.record(config);
  const status = await admin.command({ replSetGetStatus: 1 });
  return { app: APP_NAME || '', set: REPLICA_SET_NAME, host: `${myHostname}:${MONGO_PORT}`,
    kind: 'initialized', id, members: config.members.map(member => member.host),
    state: status.myState, tooStale: status.tooStale === true,
    writable: hello.isWritablePrimary === true, primary: hello.primary || null,
    term: String(status.term), configVersion: config.version };
}

function peerAddress(host) {
  // Advertised replica-set hosts use the deterministic MongoDB naming scheme.
  const match = /^mongo-(\d{1,3})-(\d{1,3})-(\d{1,3})-(\d{1,3})\.mongo-cluster:(\d+)$/.exec(host);
  if (!match || match.slice(1, 5).some(part => Number(part) > 255)) {
    throw new Error(`Unsupported peer host ${host}; refusing recovery`);
  }
  const ip = match.slice(1, 5).join('.');
  return ip;
}

async function peerIdentity(host, expected = safety.expected) {
  const ip = peerAddress(host);
  const identity = await probeIdentity(fetch, `http://${ip}:${EXTERNAL_API_PORT}/cluster-identity`, auth);
  return validateIdentity(identity, { app: APP_NAME || '', set: REPLICA_SET_NAME, host, expected });
}

async function directPeerIdentity(host, requireCommitment = false) {
  const client = new MongoClient(`mongodb://${encodeURIComponent(MONGO_USER)}:${encodeURIComponent(MONGO_PASS)}@${host}/?directConnection=true&authSource=admin`, {
    ...mongoTLSOptions({ peer: true }), serverSelectionTimeoutMS: 3000, connectTimeoutMS: 3000
  });
  try {
    await client.connect();
    const admin = client.db('admin');
    const result = await admin.command({ replSetGetConfig: 1,
      ...(requireCommitment ? { commitmentStatus: true } : {}) });
    const config = result.config;
    const { replicaSetId } = require('./cluster-safety');
    if (config._id !== REPLICA_SET_NAME || replicaSetId(config) !== safety.expected) {
      throw new Error('Authenticated MongoDB peer belongs to another replica set');
    }
    return { config, committed: result.commitmentStatus === true, hello: await admin.command({ hello: 1 }) };
  } finally { await client.close(); }
}

async function tryInitialBootstrap(peerIPs) {
  if (safety.expected) return false; // Existing/lost-volume placements may only join.
  if (!safety.creationAuthorized()) return false; // Only an intentionally authorized seed may initiate.
  const view = [...new Set([myIP, ...peerIPs])].sort();
  if (seedHosts.length) throw new Error('Seeded deployments must join their existing replica set');
  // Discovery failure is not proof that this is a new single-node cluster.
  const discovered = await fetchAllIPs();
  if (!discovered.includes(myIP) || JSON.stringify(discovered) !== JSON.stringify(view)) {
    throw new Error('Fresh bootstrap blocked: incomplete discovery');
  }
  const peers = await Promise.all(peerIPs.map(ip => peerIdentity(`mongo-${ip.replace(/\./g, '-')}.mongo-cluster:${MONGO_PORT}`, null)));
  if (peers.some(peer => peer.kind !== 'uninitialized' || peer.id !== null)) {
    throw new Error('Fresh bootstrap blocked: an existing replica set must be joined');
  }
  if (peers.some(peer => peer.creationAuthorized === true)) throw new Error('Multiple authorized seeds; operator review required');
  if (!safety.confirm('bootstrap', JSON.stringify(view))) return false;
  if (!(await canReachSelf())) return false;
  // Recheck immediately before initiation; never reinitialize an existing pin.
  if ((await localIdentity()).kind !== 'uninitialized' || safety.expected) return false;
  safety.consumeCreation();
  await initializeReplicaSet();
  await localIdentity();
  return true;
}

async function recoverStaleMember(local) {
  if (process.env.MONGO_AUTO_RESYNC === 'false' || recoveryRunning) return;
  if (local.state !== 3 || local.tooStale !== true) { safety.reset('resync'); return; }
  const hosts = [...new Set([...(safety.history?.members || []), ...local.members, ...seedHosts])]
    .filter(host => host !== local.host && !safety.retired.has(host)).sort();
  try {
    if (safety.retired.has(local.host)) throw new Error('Local placement is marked retired');
    // Retirement is an operator fencing assertion, never inferred from timeouts.
    // Any live HTTP response from an asserted-retired placement contradicts it.
    for (const host of safety.retired) {
      let response;
      try { response = await fetch(`http://${peerAddress(host)}:${EXTERNAL_API_PORT}/health`,
        { signal: AbortSignal.timeout(1500), timeout: 1500, redirect: 'error' }); }
      catch (error) { /* The operator, not this failed probe, asserts fencing. */ }
      if (response) throw new Error(`Retired placement ${host} still responds; fencing contradicted`);
    }
    const peers = await Promise.all(hosts.map(host => peerIdentity(host)));
    const source = resyncSource(local, peers, hosts);
    const fingerprint = JSON.stringify([local.id, source.host, source.term, local.members.slice().sort()]);
    if (!safety.confirm('resync', fingerprint)) return;
    const verified = await directPeerIdentity(source.host, true);
    if (!verified.committed || !verified.hello.isWritablePrimary || verified.hello.primary !== source.host ||
        JSON.stringify(verified.config.members.map(member => member.host).sort()) !== JSON.stringify(local.members.slice().sort())) {
      throw new Error('Recovery source changed or lost primary status');
    }
    // Immediately repeat all local/peer checks, not just the earlier observation.
    const current = await localIdentity();
    const confirmed = resyncSource(current, await Promise.all(hosts.map(host => peerIdentity(host))), hosts);
    if (confirmed.host !== source.host || confirmed.term !== source.term) throw new Error('Recovery authority changed');
    assertNoRecoveryArchive('/data/db');
    recoveryRunning = true;
    const pid = Number(fs.readFileSync('/data/db/mongod.lock', 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 1) throw new Error('Cannot verify MongoDB process identity');
    if (fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() !== 'mongod') throw new Error('MongoDB PID does not identify mongod');
    try { await mongoClient.db('admin').command({ shutdown: 1, timeoutSecs: 30 }); }
    catch (error) {
      if (!/closed|connection|socket/i.test(error.message)) throw error;
    }
    let stopped = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      try {
        process.kill(pid, 0);
        // A forked mongod can remain an unreaped zombie under Node as PID 1.
        // It has exited and holds no files; kill(pid, 0) alone cannot detect it.
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        if (stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z') { stopped = true; break; }
      }
      catch (error) { if (['ESRCH', 'ENOENT'].includes(error.code)) { stopped = true; break; } throw error; }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    if (!stopped) throw new Error('MongoDB did not stop; data preserved');
    const archive = archiveData('/data/db');
    log(`Archived stale member data at ${archive}; restarting for MongoDB initial sync`);
    process.exit(0);
  } catch (error) {
    safety.reset('resync');
    log(`AUTOMATIC RESYNC BLOCKED: ${error.message}`);
    // If shutdown began, never continue operating or moving partial data.
    if (recoveryRunning) process.exit(1);
  }
}

// MongoDB elections/rollback decide leadership. HTTP evidence never steps down a
// PRIMARY, forces a minority configuration, or authorizes deletion.
async function reconcileReplicaSet(peerIPs) {
  await updateHostsFile(peerIPs);
  const local = await localIdentity();
  if (local.kind === 'uninitialized') {
    try { await tryInitialBootstrap(peerIPs); }
    catch (error) { safety.reset('bootstrap'); log(error.message); }
    return;
  }
  await recoverStaleMember(local);
  if (local.state !== 1 || !local.writable) return;
  const config = await getReplicaSetConfig();
  if (!config) return;
  safety.record(config);
  // Remember configured members; Flux omission/failure is never removal authority.
  // Add one voting member per normal MongoDB reconfiguration (never force:true).
  const candidates = [...new Set([...peerIPs.map(ip => `mongo-${ip.replace(/\./g, '-')}.mongo-cluster:${MONGO_PORT}`), ...seedHosts])].sort();
  for (const key of safety.confirmations.keys()) {
    if (key.startsWith('add:') && !candidates.includes(key.slice(4))) safety.reset(key);
  }
  for (const host of candidates) {
    if (safety.retired.has(host)) continue;
    if (config.members.some(member => member.host === host)) continue;
    try {
      // Existing legacy members may join via authenticated MongoDB checks even
      // without the new signed API. They cannot authorize disaster recovery.
      const client = new MongoClient(`mongodb://${host}/?directConnection=true`, {
        ...mongoTLSOptions({ peer: true }), serverSelectionTimeoutMS: 3000, connectTimeoutMS: 3000
      });
      let hello;
      try { await client.connect(); hello = await client.db('admin').command({ hello: 1 }); }
      finally { await client.close(); }
      if (hello.setName) await directPeerIdentity(host); // Refuse foreign initialized sets.
      else if (!(hello.isreplicaset && hello.isWritablePrimary === false)) continue;
      if (!safety.confirm(`add:${host}`, JSON.stringify([local.id, config.version, candidates]))) continue;
      if (!(await isPrimary())) return;
      const fresh = await getReplicaSetConfig();
      if (!fresh) return;
      safety.record(fresh);
      if (fresh.members.some(member => member.host === host)) continue;
      const next = { ...fresh, version: fresh.version + 1,
        members: [...fresh.members, { _id: Math.max(...fresh.members.map(member => member._id)) + 1, host }] };
      await mongoClient.db('admin').command({ replSetReconfig: next, maxTimeMS: 10000 });
      safety.record(next);
      safety.reset(`add:${host}`);
      log(`Added member ${host}; MongoDB will perform initial sync`);
      return;
    } catch (error) { safety.reset(`add:${host}`); log(`Member ${host} not added: ${error.message}`); }
  }
}

// Main reconciliation loop
async function reconciliationLoop() {
  while (true) {
    try {
      if (!mongoClient || mongoClient.topology?.isConnected() === false) await connectMongo();
      if (usingLocalhostException && !safety.expected && safety.creationAttempted()) {
        const hello = await mongoClient.db('admin').command({ hello: 1 });
        // Finish creating the first user after a slow initial election. This
        // continuation never retries replSetInitiate or authorizes a new set.
        if (hello.setName === REPLICA_SET_NAME && hello.isWritablePrimary) await createRootUserAfterInit();
      }
      const peerIPs = await fetchPeerIPs();
      await reconcileReplicaSet(peerIPs);
    } catch (error) {
      safety.reset('bootstrap');
      safety.reset('resync');
      for (const key of safety.confirmations.keys()) { if (key.startsWith('add:')) safety.reset(key); }
      log(`Reconciliation error: ${error.message}`);
      if (error.code === 13 || error.code === 18) {
        await mongoClient?.close();
        await connectMongo();
      }
    }

    await new Promise(resolve => setTimeout(resolve, RECONCILE_INTERVAL));
  }
}

// Get public IP by making external request
async function getPublicIP() {
  try {
    // Try ipify service
    const response = await fetch('https://api.ipify.org?format=json', { timeout: 5000 });
    const data = await response.json();
    if (data.ip) {
      log(`Detected public IP from ipify: ${data.ip}`);
      return data.ip;
    }
  } catch (error) {
    log(`Could not get public IP from ipify: ${error.message}`);
  }

  // Try ip-api.com as fallback
  try {
    const response = await fetch('http://ip-api.com/json/', { timeout: 5000 });
    const data = await response.json();
    if (data.query) {
      log(`Detected public IP from ip-api: ${data.query}`);
      return data.query;
    }
  } catch (error) {
    log(`Could not get public IP from ip-api: ${error.message}`);
  }

  return null;
}

// Bootstrap cluster
async function bootstrap() {
  log(`Starting cluster bootstrap (v${VERSION})`);

  // Get private IP
  const privateIP = await getLocalIP();
  log(`Private IP: ${privateIP}`);

  // Determine which IP to use for cluster operations
  // For local testing (FLUX_API_OVERRIDE set), use private IP
  // For production (Flux network), use public IP
  if (process.env.NODE_PUBLIC_IP) {
    myIP = process.env.NODE_PUBLIC_IP;
    log(`Using NODE_PUBLIC_IP from environment: ${myIP}`);
  } else if (process.env.FLUX_API_OVERRIDE) {
    // Local testing mode - use private IP
    myIP = privateIP;
    log(`Local testing mode detected (FLUX_API_OVERRIDE set), using private IP: ${myIP}`);
  } else {
    // Production mode - detect public IP
    const publicIP = await getPublicIP();
    if (publicIP) {
      myIP = publicIP;
      log(`Using detected public IP: ${myIP}`);
    } else {
      // Fetch all IPs from Flux API
      const allIPs = await fetchAllIPs();
      if (allIPs.length === 0) {
        log('ERROR: Could not determine public IP and Flux API returned no nodes');
        process.exit(1);
      }

      if (allIPs.length === 1) {
        myIP = allIPs[0];
        log(`Single node deployment, using Flux API IP: ${myIP}`);
      } else {
        log('WARNING: Multiple nodes but cannot determine which public IP is ours');
        log('Please set NODE_PUBLIC_IP environment variable for proper operation');
        log(`Available IPs from Flux API: ${allIPs.join(', ')}`);
        // Use private IP as fallback - this will cause issues but at least shows the problem
        myIP = privateIP;
      }
    }
  }

  log(`Using IP for cluster operations: ${myIP}`);

  // In NAT environments, convert IP to hostname for replica set config
  // Format: mongo-{IP-with-dashes}.mongo-cluster (e.g., mongo-144-76-19-203.mongo-cluster)
  myHostname = `mongo-${myIP.replace(/\./g, '-')}.mongo-cluster`;
  log(`Using hostname for replica set: ${myHostname}`);

  // Update /etc/hosts with ALL peer hostnames BEFORE connecting
  // This is needed so nodes can discover existing replica sets
  const allIPs = await fetchAllIPs();
  const peerIPs = allIPs.filter(ip => ip !== myIP);
  if (peerIPs.length > 0) {
    await updateHostsFile(peerIPs);
  }

  // Add random startup delay (0-10 seconds) to prevent simultaneous initialization
  // This helps avoid race conditions when multiple nodes start at the same time
  if (peerIPs.length > 0) {
    const delay = Math.floor(Math.random() * 10000);
    log(`Adding startup jitter: ${delay}ms to prevent race conditions`);
    await new Promise(resolve => setTimeout(resolve, delay));
  }

  // Connect to MongoDB
  const client = await connectMongo();
  if (!client) {
    log('ERROR: Could not connect to MongoDB');
    process.exit(1);
  }

  // Pin only our own MongoDB identity. Initialized deployments keep their
  // original identity; empty pinned replacements must wait for initial sync.
  try {
    const local = await localIdentity();
    if (local.kind === 'initialized') log(`Pinned MongoDB replicaSetId: ${local.id}`);
    else log('Uninitialized member: checking for safe creation or waiting to join');
  } catch (error) {
    if (error.code !== 13 && error.code !== 18) throw error;
    log('Waiting for initial sync to provide the existing admin credentials');
  }

  // Start reconciliation loop
  log('Starting reconciliation loop');
  reconciliationLoop();
}

// REST API
const app = express();

app.get('/cluster-identity', async (req, res) => {
  try {
    const nonce = req.get('X-Flux-Probe-Nonce');
    if (!/^[0-9a-f]{64}$/.test(nonce || '') || !equalSecret(auth.token(), req.get('X-Flux-Cluster-Probe'))) {
      return res.status(403).json({ error: 'Authenticated identity probe required' });
    }
    const body = JSON.stringify(await localIdentity());
    res.set('Cache-Control', 'no-store');
    res.set('X-Flux-Identity-Signature', auth.signature(nonce, body));
    res.type('json').send(body);
  } catch (error) { res.status(503).json({ error: 'Local identity unavailable' }); }
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.get('/status', async (req, res) => {
  try {
    const status = await getReplicaSetStatus();
    res.json(status);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/members', async (req, res) => {
  try {
    const config = await getReplicaSetConfig();
    const members = config ? config.members.map(m => ({
      id: m._id,
      host: m.host,
      priority: m.priority || 1
    })) : [];
    res.json({ members });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/primary', async (req, res) => {
  try {
    const status = await getReplicaSetStatus();
    const primary = status.members?.find(m => m.state === 1);
    res.json({
      primary: primary ? primary.name : null,
      isPrimary: await isPrimary()
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/info', (req, res) => {
  res.json({
    myIP,
    myHostname,
    replicaSet: REPLICA_SET_NAME,
    appName: APP_NAME,
    reconcileInterval: RECONCILE_INTERVAL
  });
});

app.get('/oplog', async (req, res) => {
  try {
    const oplog = await getLatestOplogTimestamp();
    if (oplog) {
      res.json({
        hostname: myHostname,
        ip: myIP,
        timestamp: {
          time: oplog.time,
          counter: oplog.counter
        }
      });
    } else {
      res.json({
        hostname: myHostname,
        ip: myIP,
        timestamp: null
      });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/hosts', (req, res) => {
  try {
    // Check if external=true query parameter is set
    const useExternalIP = req.query.external === 'true';
    const entries = getClusterHostsEntries(useExternalIP);
    res.json({
      entries,
      count: entries.length,
      external: useExternalIP
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Start server
app.listen(API_PORT, () => {
  log(`API server listening on port ${API_PORT}`);
  bootstrap().catch(error => {
    log(`FATAL: Bootstrap failed: ${error.message}`);
    log(`Stack trace: ${error.stack}`);
    process.exit(1);
  });
});

// Global error handlers
process.on('uncaughtException', (error) => {
  log(`UNCAUGHT EXCEPTION: ${error.message}`);
  log(`Stack trace: ${error.stack}`);
  log('Container will stay running for debugging. Check logs above for details.');
});

process.on('unhandledRejection', (reason, promise) => {
  log(`UNHANDLED REJECTION at: ${promise}`);
  log(`Reason: ${reason}`);
  log('Container will stay running for debugging. Check logs above for details.');
});

// Graceful shutdown
process.on('SIGTERM', async () => {
  log('Received SIGTERM, shutting down gracefully');
  if (mongoClient) {
    await mongoClient.close();
  }
  process.exit(0);
});
