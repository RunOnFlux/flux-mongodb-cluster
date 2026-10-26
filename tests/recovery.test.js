const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { test } = require('node:test');
const realSafety = require('../cluster-safety');

function controller(t, {state = 1, initialized = true, foreign = false, expected = '', signedPeer = false, authorized = true,
  tooStale = false, retired = ''} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mongo-controller-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const env = {APP_NAME:'fixture',MONGO_INITDB_ROOT_USERNAME:'admin',MONGO_INITDB_ROOT_PASSWORD:'fixture-password',
    EXPECTED_REPLICA_SET_ID:expected,MONGO_RETIRED_HOSTS:retired};
  const routes = new Map();
  const commands = [];
  const requests = [];
  const id = foreign ? '999456789012345678901234' : '123456789012345678901234';
  const hosts = [1,2,3].map(i=>`mongo-192-0-2-${i}.mongo-cluster:27017`);
  const config = {_id:'rs0',version:1,settings:{replicaSetId:id},members:hosts.map((host,_id)=>({_id,host}))};
  const client = {topology:{isConnected:()=>true},close:async()=>{},db:()=>({command:async command=>{
    commands.push(command);
    if(command.replSetGetConfig) {
      if(!initialized) throw Object.assign(new Error('not initialized'),{code:94,codeName:'NotYetInitialized'});
      return {config};
    }
    if(command.replSetGetStatus) return {myState:state,tooStale,term:1,members:[{self:true,health:1,state},
      {health:0,state:8},{health:0,state:8}]};
    if(command.hello) return initialized ? {setName:'rs0',isWritablePrimary:state===1,primary:hosts[0]}
      : {isreplicaset:true,isWritablePrimary:false};
    throw new Error('Unexpected mutation: '+JSON.stringify(command));
  }})};
  const safetyModule = {...realSafety,peerAuth:()=>realSafety.peerAuth(env),ClusterSafety:class extends realSafety.ClusterSafety {
    constructor() {
      super({env,dataDir:path.join(dir,'data'),configDir:path.join(dir,'config')});
      if (!expected && authorized) {
        const token=path.join(dir,'operator-token');
        fs.writeFileSync(token,'x'.repeat(32),{mode:0o600});
        this.authorizeCreation('fixture',token);
      }
    }
  }};
  const express = ()=>({get:(route,handler)=>routes.set(route,handler),listen:()=>{}});
  const fetch = async (url,options)=>{
    requests.push(url);
    if(url.endsWith('/health')) return {ok:true};
    if(url.includes('/apps/location/')) return {json:async()=>({status:'success',data:[1,2,3].map(i=>({ip:`192.0.2.${i}`}))})};
    if(url.endsWith('/cluster-identity')) {
      const host = `mongo-${new URL(url).hostname.replace(/\./g,'-')}.mongo-cluster:27017`;
      const body = JSON.stringify({app:'fixture',set:'rs0',host,kind:'uninitialized',id:null,members:[]});
      return {ok:true,text:async()=>body,headers:{get:()=>signedPeer
        ? realSafety.peerAuth(env).signature(options.headers['X-Flux-Probe-Nonce'],body) : 'forged'}};
    }
    throw new Error('Unexpected legacy peer request: '+url);
  };
  const context = {process:{env,on:()=>{},exit:()=>{throw new Error('unexpected exit');}},
    console:{log:()=>{}},setTimeout,AbortSignal,Buffer,
    require:name=>{
      if(name==='express') return express;
      if(name==='mongodb') return {MongoClient:class {constructor(){throw new Error('Unexpected peer connection');}}};
      if(name==='node-fetch') return fetch;
      if(name==='./cluster-safety') return safetyModule;
      if(name==='./mongo-tls') return require('../mongo-tls');
      if(name==='fs') return {...fs,readFileSync:(file,...args)=>file==='/etc/hosts'?hosts.join('\n'):fs.readFileSync(file,...args)};
      if(name==='child_process') return {exec:()=>{throw new Error('Shell execution forbidden');}};
      return require(name);
    }};
  vm.createContext(context);
  let source = fs.readFileSync(path.join(__dirname,'../index.js'),'utf8');
  source += '\nmongoClient = testClient; myIP="192.0.2.1"; myHostname="mongo-192-0-2-1.mongo-cluster"; globalThis.api={reconcileReplicaSet,tryInitialBootstrap,safety};';
  context.testClient=client;
  vm.runInContext(source,context);
  return {api:context.api,routes,commands,requests,env,hosts};
}

test('forged HTTP votes cannot step down a primary or touch files', async t=>{
  const c=controller(t);
  await c.api.reconcileReplicaSet(['192.0.2.2','192.0.2.3']);
  assert(!c.commands.some(cmd=>cmd.replSetStepDown||cmd.shutdown||cmd.replSetReconfig));
  assert(!c.requests.some(url=>url.endsWith('/primary')||url.endsWith('/oplog')));
});

test('an isolated secondary never forces itself into a single-node primary', async t=>{
  const c=controller(t,{state:2});
  await c.api.reconcileReplicaSet([]);
  assert(!c.commands.some(cmd=>cmd.replSetReconfig));
});

test('a responding retired placement contradicts fencing and blocks archival resync', async t=>{
  const c=controller(t,{state:3,tooStale:true,retired:'mongo-192-0-2-2.mongo-cluster:27017'});
  await c.api.reconcileReplicaSet(['192.0.2.2','192.0.2.3']);
  assert(c.requests.includes('http://192.0.2.2:3000/health'));
  assert(!c.commands.some(cmd=>cmd.shutdown||cmd.replSetReconfig));
});

test('unsigned evidence cannot authorize resync even when MongoDB reports tooStale', async t=>{
  const c=controller(t,{state:3,tooStale:true});
  for(let i=0;i<4;i++) await c.api.reconcileReplicaSet(['192.0.2.2','192.0.2.3']);
  assert(!c.commands.some(cmd=>cmd.shutdown||cmd.replSetReconfig));
  assert.equal(c.api.safety.confirmations.has('resync'),false);
});

test('foreign local replicaSetId cannot replace a pinned cluster', async t=>{
  const c=controller(t,{foreign:true,expected:'123456789012345678901234'});
  await assert.rejects(c.api.reconcileReplicaSet([]),/identity mismatch/);
  assert(!c.commands.some(cmd=>cmd.shutdown||cmd.replSetReconfig));
});

test('empty pinned replacements never initiate a new replica set', async t=>{
  const c=controller(t,{initialized:false,expected:'123456789012345678901234'});
  for(let i=0;i<4;i++) assert.equal(await c.api.tryInitialBootstrap([]),false);
  assert(!c.commands.some(cmd=>cmd.replSetInitiate));
});

test('an empty unpinned replacement cannot create a database without operator authorization', async t=>{
  const c=controller(t,{initialized:false,authorized:false});
  for(let i=0;i<4;i++) assert.equal(await c.api.tryInitialBootstrap([]),false);
  assert(!c.commands.some(cmd=>cmd.replSetInitiate));
});

test('legacy or forged evidence blocks fresh multi-node bootstrap', async t=>{
  const c=controller(t,{initialized:false});
  await assert.rejects(c.api.tryInitialBootstrap(['192.0.2.2','192.0.2.3']),/Unsigned/);
  assert(!c.commands.some(cmd=>cmd.replSetInitiate));
});

test('identity endpoint rejects anonymous probes and signs a fresh authenticated response', async t=>{
  const c=controller(t);
  const handler=c.routes.get('/cluster-identity');
  function response(){return {code:200,headers:{},status(code){this.code=code;return this;},json(body){this.body=body;return this;},
    set(key,value){this.headers[key]=value;return this;},type(){return this;},send(body){this.body=body;return this;}};}
  const denied=response();
  await handler({get:()=>undefined},denied);
  assert.equal(denied.code,403);
  const auth=realSafety.peerAuth(c.env);
  const nonce='a'.repeat(64);
  const allowed=response();
  await handler({get:key=>key==='X-Flux-Probe-Nonce'?nonce:auth.token()},allowed);
  assert.equal(allowed.code,200);
  assert(auth.verify(nonce,allowed.body,allowed.headers['X-Flux-Identity-Signature']));
  assert.equal(JSON.parse(allowed.body).id,'123456789012345678901234');
});
