const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { peerAuth, equalSecret, probeIdentity, ClusterSafety, resyncSource, archiveData, validateIdentity } = require('../cluster-safety');

const id = '123456789012345678901234';
const otherId = '999456789012345678901234';
const env = { APP_NAME: 'test', MONGO_REPLICA_SET_NAME: 'rs0', MONGO_INITDB_ROOT_PASSWORD: 'fixture-secret' };
const config = { _id: 'rs0', settings: { replicaSetId: id }, members: [{host:'one:27017'}, {host:'two:27017'}] };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mongo-safety-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { env, dataDir: path.join(root, 'data'), configDir: path.join(root, 'config') };
  fs.mkdirSync(options.dataDir);
  return { root, options };
}

test('signed evidence binds the nonce, body, deployment and secret', () => {
  const auth = peerAuth(env);
  const body = '{"state":1}';
  const signature = auth.signature('fresh', body);
  assert(auth.verify('fresh', body, signature));
  assert(!auth.verify('replay', body, signature));
  assert(!auth.verify('fresh', '{"state":2}', signature));
  assert(!peerAuth({...env,APP_NAME:'foreign'}).verify('fresh',body,signature));
  assert(!peerAuth({...env,MONGO_INITDB_ROOT_PASSWORD:'wrong'}).verify('fresh',body,signature));
  assert(!equalSecret('a', 'é'));
  assert.throws(() => peerAuth({}).token(), /requires/);
});

test('peer probes reject unsigned/legacy responses and replayed evidence', async () => {
  const auth = peerAuth(env);
  const body = '{"kind":"uninitialized"}';
  let oldSignature;
  const fetch = async (url, options) => ({ok:true,text:async()=>body,headers:{get:()=>{
    const signature = auth.signature(options.headers['X-Flux-Probe-Nonce'],body);
    const result = oldSignature || signature;
    oldSignature = signature;
    return result;
  }}});
  assert.deepEqual(await probeIdentity(fetch,'http://fixture',auth),{kind:'uninitialized'});
  await assert.rejects(probeIdentity(fetch,'http://fixture',auth),/replayed/);
  await assert.rejects(probeIdentity(async()=>({ok:false,status:404}),'http://legacy',auth),/404/);
});

test('migration pins only local replicaSetId and preserves remembered members', t => {
  const {options} = fixture(t);
  const safety = new ClusterSafety(options);
  assert.equal(safety.record(config),id);
  safety.record({...config,members:[{host:'one:27017'}]});
  const restart = new ClusterSafety(options);
  assert.equal(restart.expected,id);
  assert.deepEqual(restart.history.members,['one:27017','two:27017']);
  assert.throws(()=>restart.record({...config,settings:{replicaSetId:otherId}}),/mismatch/);
  assert.throws(()=>new ClusterSafety({...options,env:{...env,EXPECTED_REPLICA_SET_ID:otherId}}),/conflicts/);
});

test('corrupt history blocks startup; an empty replacement retains the external pin', t => {
  const {options} = fixture(t);
  const safety = new ClusterSafety({...options,env:{...env,EXPECTED_REPLICA_SET_ID:id}});
  assert.equal(safety.expected,id);
  safety.record(config);
  fs.writeFileSync(safety.files[0], 'corrupt');
  assert.throws(()=>new ClusterSafety(options));
});

test('confirmation requires consecutive identical observations and resets on ambiguity', t => {
  const {options} = fixture(t);
  const safety = new ClusterSafety(options);
  assert(!safety.confirm('resync','a'));
  assert(!safety.confirm('resync','a'));
  safety.reset('resync');
  assert(!safety.confirm('resync','a'));
  assert(!safety.confirm('resync','b'));
  assert(!safety.confirm('resync','b'));
  assert(safety.confirm('resync','b'));
});

test('new-cluster authorization is scoped, explicit, and consumed before initialization', t => {
  const {root,options} = fixture(t);
  const safety = new ClusterSafety(options);
  assert.equal(safety.creationAuthorized(),false);
  const token = path.join(root,'token');
  fs.writeFileSync(token,'x'.repeat(32),{mode:0o600});
  assert.throws(()=>safety.authorizeCreation('wrong-app',token),/confirmation/);
  safety.authorizeCreation('test',token);
  assert.equal(safety.creationAuthorized(),true);
  assert.equal(fs.existsSync(token),false);
  assert(fs.existsSync(token+'.consumed'));
  assert.throws(()=>safety.authorizeCreation('test',token),/fresh operator token/);
  safety.consumeCreation();
  assert.equal(safety.creationAuthorized(),false);
  assert.equal(safety.creationAttempted(),true);
  // A crash between recording the attempt and unlinking authorization cannot retry.
  fs.writeFileSync(safety.creationFile,JSON.stringify({app:'test',set:'rs0'}));
  assert.equal(new ClusterSafety(options).creationAuthorized(),false);
  assert.throws(()=>safety.consumeCreation(),/one-time operator/);
  safety.record(config);
  assert.throws(()=>safety.authorizeCreation('test',token),/cannot be reinitialized/);
});

function evidence() {
  const base = {app:'test',set:'rs0',kind:'initialized',id,members:['one:27017','two:27017','three:27017'],
    primary:'two:27017',tooStale:false,writable:false,term:'3'};
  return {local:{...base,host:'one:27017',state:3,tooStale:true},peers:[
    {...base,host:'two:27017',state:1,writable:true}, {...base,host:'three:27017',state:2}]};
}

test('only a confirmed stale recovering member may select a same-set healthy source', () => {
  const {local,peers} = evidence();
  assert.equal(resyncSource(local,peers,local.members).host,'two:27017');
  for (const state of [1,2,5,7,9,10]) assert.throws(()=>resyncSource({...local,state},peers,local.members));
  assert.throws(()=>resyncSource({...local,tooStale:false},peers,local.members));
});

test('missing, foreign, duplicate, conflicting and unhealthy peers block resync', () => {
  const {local,peers} = evidence();
  for (const invalid of [[], [peers[0]], [peers[0],peers[0]],
    [peers[0],{...peers[1],id:otherId}], [peers[0],{...peers[1],app:'foreign'}],
    [peers[0],{...peers[1],state:1,writable:true}], [peers[0],{...peers[1],primary:null}],
    [peers[0],{...peers[1],state:3}], [peers[0],{...peers[1],members:['three:27017']}],
    [{...peers[0],writable:false},peers[1]]]) {
    assert.throws(()=>resyncSource(local,invalid,local.members));
  }
  assert.throws(()=>resyncSource(local,peers,[...local.members,'omitted:27017']));
});

test('empty pinned peers and wrong host identity cannot authorize new creation', () => {
  const peer = {app:'test',set:'rs0',host:'one',kind:'uninitialized',id:null};
  const scope = {app:'test',set:'rs0',host:'one',expected:null};
  assert.equal(validateIdentity(peer,scope),peer);
  assert.throws(()=>validateIdentity({...peer,id},scope));
  assert.throws(()=>validateIdentity(peer,{...scope,host:'two'}));
});

test('resync archives all files, retains identity, and blocks a repeated archive', t => {
  const {options} = fixture(t);
  const safety = new ClusterSafety(options);
  safety.record(config);
  fs.writeFileSync(path.join(options.dataDir,'WiredTiger'),'original bytes');
  fs.mkdirSync(path.join(options.dataDir,'journal'));
  fs.writeFileSync(path.join(options.dataDir,'journal','log'),'journal bytes');
  const archive = archiveData(options.dataDir);
  assert.equal(fs.readFileSync(path.join(archive,'data','WiredTiger'),'utf8'),'original bytes');
  assert.equal(fs.readFileSync(path.join(archive,'data','journal','log'),'utf8'),'journal bytes');
  assert(fs.existsSync(safety.files[1]));
  assert.equal(new ClusterSafety(options).expected,id);
  assert.throws(()=>archiveData(options.dataDir),/Previous recovery archive/);
});

test('interrupted archive blocks startup instead of initializing partially moved data', t => {
  const {options} = fixture(t);
  const archive = path.join(options.dataDir,'.flux-recovery-archives','interrupted');
  fs.mkdirSync(archive,{recursive:true});
  fs.writeFileSync(path.join(archive,'recovery-manifest.json'),JSON.stringify({complete:false}));
  assert.throws(()=>new ClusterSafety(options),/Interrupted recovery/);
});

test('an I/O failure during archival preserves both moved and unmoved files and blocks startup', t => {
  const {options} = fixture(t);
  fs.writeFileSync(path.join(options.dataDir,'first'),'first bytes');
  fs.writeFileSync(path.join(options.dataDir,'second'),'second bytes');
  const rename = fs.renameSync;
  try {
    fs.renameSync = (from,to) => {
      if (from === path.join(options.dataDir,'second')) throw Object.assign(new Error('simulated I/O failure'),{code:'EIO'});
      return rename(from,to);
    };
    assert.throws(()=>archiveData(options.dataDir),/I\/O failure/);
  } finally { fs.renameSync = rename; }
  const archiveRoot = path.join(options.dataDir,'.flux-recovery-archives');
  const archive = path.join(archiveRoot,fs.readdirSync(archiveRoot)[0]);
  assert.equal(fs.readFileSync(path.join(archive,'data','first'),'utf8'),'first bytes');
  assert.equal(fs.readFileSync(path.join(options.dataDir,'second'),'utf8'),'second bytes');
  assert.throws(()=>new ClusterSafety(options),/Interrupted recovery/);
});
