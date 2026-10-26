"""Disposable three-member integration test: python3 tests/recovery-smoke.py.

Tests real elections, rolling legacy upgrades, discovery omissions, pinned
identity, and an oplog-expired member's archival initial sync. No published ports.
"""
import ipaddress
import json
from pathlib import Path
import secrets
import subprocess
import tempfile
import time

REPO = Path(__file__).resolve().parents[1]
IMAGE = 'runonflux/flux-mongodb-cluster:latest'
PREFIX = 'mdb03-' + secrets.token_hex(4)


def run(*args, timeout=30):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(result.stderr + result.stdout)
    return result.stdout.strip()


CLIENT = r'''
const assert=require('node:assert/strict');
const {MongoClient}=require('mongodb');
const {randomBytes}=require('node:crypto');
const hosts=JSON.parse(process.env.PROOF_HOSTS);
const action=process.argv[1];
const input=JSON.parse(process.argv[2]||'{}');
const uri=host=>`mongodb://proofadmin:disposable-proof-password@${host}/?directConnection=true&authSource=admin`;
async function withClient(host,fn){const c=new MongoClient(uri(host),{serverSelectionTimeoutMS:1500,connectTimeoutMS:1000,readPreference:'secondaryPreferred'});
 try{await c.connect();return await fn(c);}finally{await c.close();}}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function ready(count){let last;for(let attempt=0;attempt<180;attempt++){
 try{const states=await Promise.all(hosts.map(host=>withClient(host,async c=>{
   const s=await c.db('admin').command({replSetGetStatus:1});
   const cfg=(await c.db('admin').command({replSetGetConfig:1})).config;
   return {host,state:s.myState,id:cfg.settings.replicaSetId.toHexString(),members:cfg.members.map(m=>m.host)};
 })));
 assert.equal(states.filter(s=>s.state===1).length,1);
 assert.equal(states.filter(s=>s.state===2).length,count-1);
 assert.equal(new Set(states.map(s=>s.id)).size,1);
 assert(states.every(s=>s.members.length===count));return states;
 }catch(e){last=e;await sleep(500);}}
 throw last;}
(async()=>{
 if(action==='uninitialized'){
   const {peerAuth,probeIdentity}=require('/app/cluster-safety');
   for(let attempt=0;attempt<120;attempt++){
     try{
       for(const host of hosts){
         const address=host.split(':')[0];
         const identity=await probeIdentity(require('node-fetch'),`http://${address}:3000/cluster-identity`,peerAuth());
         assert.equal(identity.kind,'uninitialized');assert.equal(identity.id,null);
         assert.equal(identity.creationAuthorized,false);
       }
       console.log('PASS unauthorized empty placements wait without creating a database');return;
     }catch(e){if(attempt===119) throw e;await sleep(500);}
   }
 }
 if(action==='ready'){console.log(JSON.stringify(await ready(3)));return;}
 if(action==='write'){
   await withClient(input.primary,async c=>{await c.db('proof').collection('sentinel').updateOne({_id:'preserved'},{$set:{ok:true}},{upsert:true,writeConcern:{w:input.w||3,wtimeout:20000}});});
   console.log('PASS majority write');return;
 }
 if(action==='read'){
   for(const host of hosts) await withClient(host,async c=>assert.equal((await c.db('proof').collection('sentinel').findOne({_id:'preserved'})).ok,true));
   console.log('PASS data read on all members');return;
 }
 if(action==='primary'){
   for(let attempt=0;attempt<100;attempt++){
     for(const host of hosts.filter(h=>h!==input.excluded)){
       try{if(await withClient(host,async c=>(await c.db('admin').command({hello:1})).isWritablePrimary)){console.log(host);return;}}catch{}
     }await sleep(500);
   }throw Error('No primary elected');
 }
 if(action==='oplog-end'){
   const ts=await withClient(input.host,async c=>(await c.db('local').collection('oplog.rs').find().sort({$natural:-1}).limit(1).next()).ts);
   console.log(JSON.stringify([ts.getHighBitsUnsigned(),ts.getLowBitsUnsigned()]));return;
 }
 if(action==='expire-oplog'){
   await withClient(input.primary,async c=>{
     // Startup supports a small fixture oplog; runtime resize enforces a 990 MB floor.
     const stats=await c.db('local').command({collStats:'oplog.rs'});
     assert(stats.maxSize<=32*1024*1024,'Fixture oplog must stay small');
     for(let batch=0;batch<40;batch++) {
       await c.db('proof').collection('churn').insertMany(Array.from({length:64},()=>({payload:randomBytes(32768)})),{writeConcern:{w:2,wtimeout:20000}});
     }
     for(let attempt=0;attempt<120;attempt++){
       const first=(await c.db('local').collection('oplog.rs').find().sort({$natural:1}).limit(1).next()).ts;
       if(first.getHighBitsUnsigned()>input.end[0]||(first.getHighBitsUnsigned()===input.end[0]&&first.getLowBitsUnsigned()>input.end[1])){
         console.log('PASS stale member oplog position expired on primary');return;
       }
       await c.db('proof').collection('churn').insertMany(Array.from({length:16},()=>({payload:randomBytes(32768)})),{writeConcern:{w:2,wtimeout:20000}});
       await sleep(1000);
     }throw Error('Oplog did not expire');
   });return;
 }
 if(action==='identity'){
   const {peerAuth,probeIdentity}=require('/app/cluster-safety');
   for(const host of hosts){
     const address=host.split(':')[0];
     assert.equal((await fetch(`http://${address}:3000/cluster-identity`)).status,403);
     const identity=await probeIdentity(require('node-fetch'),`http://${address}:3000/cluster-identity`,peerAuth());
     assert.equal(identity.host,host);assert.equal(identity.id,input.id);
   }console.log('PASS authenticated peer identities; anonymous requests rejected');return;
 }
 throw Error('Unknown test action');
})().catch(e=>{console.error(e);process.exitCode=1;});
'''

containers = []
network_created = False
with tempfile.TemporaryDirectory(prefix=PREFIX) as folder:
    root = Path(folder)
    try:
        run('docker', 'network', 'create', '--internal', '--subnet', f'10.233.{secrets.randbelow(256)}.0/24', PREFIX)
        network_created = True
        subnet = json.loads(run('docker', 'network', 'inspect', PREFIX))[0]['IPAM']['Config'][0]['Subnet']
        addresses = list(ipaddress.ip_network(subnet).hosts())
        ips = [str(addresses[i]) for i in range(1, 4)]
        hosts = [f'mongo-{ip.replace(".", "-")}.mongo-cluster:27017' for ip in ips]
        view = root/'view.json'
        view.write_text(json.dumps({'status':'success','data':[{'ip':ip} for ip in ips]}))
        discovery = PREFIX + '-discovery'
        run('docker', 'run', '-d', '--name', discovery, '--network', PREFIX, '--ip', str(addresses[9]), '--network-alias', 'discovery',
            '-v', f'{folder}:/fixture:ro', '--entrypoint', 'node', IMAGE, '-e',
            "require('http').createServer((q,r)=>{r.setHeader('Content-Type','application/json');r.end(require('fs').readFileSync('/fixture/view.json'))}).listen(4000)")
        containers.append(discovery)
        legacy = root/'legacy-index.js'
        legacy.write_text(run('git', '-C', str(REPO), 'show', '5d4822e:index.js'))

        def start_node(index, old=False):
            name = f'{PREFIX}-{index}'
            if name not in containers:
                containers.append(name)
            data = root/f'data-{index}'
            config = root/f'config-{index}'
            data.mkdir(exist_ok=True)
            config.mkdir(exist_ok=True)
            run('docker', 'run', '-d', '--name', name, '--network', PREFIX, '--ip', ips[index],
                '--memory', '1g', '-v', f'{REPO}:/proof-code:ro',
                '-v', f'{legacy if old else REPO/"index.js"}:/app/index.js:ro',
                '-v', f'{REPO}/mongo-tls.js:/app/mongo-tls.js:ro',
                '-v', f'{REPO}/cluster-safety.js:/app/cluster-safety.js:ro',
                '-v', f'{data}:/data/db', '-v', f'{config}:/data/configdb',
                '-e', 'APP_NAME=recovery-proof', '-e', f'NODE_PUBLIC_IP={ips[index]}',
                '-e', 'FLUX_API_OVERRIDE=http://discovery:4000', '-e', f'TEST_PUBLIC_IP={ips[index]}',
                '-e', 'RECONCILE_INTERVAL=1000', '-e', 'MONGO_OPLOG_SIZE=16',
                '-e', 'MONGO_INITDB_ROOT_USERNAME=proofadmin',
                '-e', 'MONGO_INITDB_ROOT_PASSWORD=disposable-proof-password',
                '-e', 'MONGO_KEYFILE_PASSPHRASE=disposable-proof-key',
                '-e', 'PROOF_HOSTS=' + json.dumps(hosts),
                '--entrypoint', 'bash', IMAGE, '/proof-code/entrypoint.sh')

        def client(index, action, parameters=None, timeout=130):
            return run('docker', 'exec', f'{PREFIX}-{index}', 'node', '-e', CLIENT,
                       action, json.dumps(parameters or {}), timeout=timeout)

        def recreate(index, old=False):
            name = f'{PREFIX}-{index}'
            run('docker', 'stop', '--time=30', name, timeout=45)
            run('docker', 'rm', name)
            start_node(index, old)

        for i in range(3):
            start_node(i)
        print(client(0, 'uninitialized', timeout=150), flush=True)
        # Explicitly authorize exactly one seed. Other empty placements may only join.
        run('docker', 'exec', f'{PREFIX}-0', 'node', '-e',
            'require("fs").writeFileSync("/tmp/proof-token",require("crypto").randomBytes(32),{mode:384})')
        run('docker', 'exec', f'{PREFIX}-0', 'node', '/app/cluster-safety.js', 'authorize-new-cluster',
            '--confirm-new-cluster', 'recovery-proof', '--operator-token-file', '/tmp/proof-token')
        states = json.loads(client(0, 'ready', timeout=150))
        original_id = states[0]['id']
        primary = next(state['host'] for state in states if state['state'] == 1)
        print('PASS fresh three-member bootstrap, sequential membership changes, matching replicaSetId', flush=True)
        print(client(0, 'write', {'primary':primary}), flush=True)
        print(client(0, 'identity', {'id':original_id}), flush=True)

        # A changed deployment pin must fail preflight without starting MongoDB
        # or touching the surviving data files.
        check = subprocess.run(['docker','run','--rm','--network','none',
            '-v',f'{REPO}:/proof-code:ro', '-v',f'{root}/data-0:/data/db:ro',
            '-v',f'{root}/config-0:/data/configdb:ro', '-e','APP_NAME=recovery-proof',
            '-e','EXPECTED_REPLICA_SET_ID=000000000000000000000001',
            '--entrypoint','node',IMAGE,'/proof-code/cluster-safety.js'],
            capture_output=True,text=True,timeout=30)
        assert check.returncode != 0 and 'conflicts' in check.stderr
        assert (root/'data-0'/'WiredTiger').exists()
        print('PASS conflicting deployment pin blocks preflight and preserves database files', flush=True)

        # Persistent omission must not shrink the replica-set configuration.
        view.write_text(json.dumps({'status':'success','data':[{'ip':ips[0]}]}))
        time.sleep(5)
        assert all(state['members'] == states[0]['members'] for state in json.loads(client(0, 'ready')))
        view.write_text(json.dumps({'status':'success','data':[{'ip':ip} for ip in ips]}))
        print('PASS discovery omission retains healthy configured members', flush=True)

        # A previous image has no signed identity endpoint but ordinary membership
        # and MongoDB elections must remain functional across a rolling upgrade.
        legacy_index = next(i for i, host in enumerate(hosts) if host != primary)
        recreate(legacy_index, old=True)
        assert json.loads(client(0, 'ready'))[0]['id'] == original_id
        print('PASS mixed legacy/new controller deployment retains the existing set', flush=True)
        recreate(legacy_index)
        client(0, 'ready')

        old_primary_index = hosts.index(primary)
        run('docker', 'stop', '--time=30', f'{PREFIX}-{old_primary_index}', timeout=45)
        executor = next(i for i in range(3) if i != old_primary_index)
        primary = client(executor, 'primary', {'excluded':hosts[old_primary_index]})
        print(client(executor, 'write', {'primary':primary,'w':2}), flush=True)
        run('docker', 'start', f'{PREFIX}-{old_primary_index}')
        states = json.loads(client(executor, 'ready'))
        assert states[0]['id'] == original_id
        print('PASS native MongoDB failover and old-primary rejoin without forced configuration', flush=True)

        stale = next(i for i, host in enumerate(hosts) if host != primary)
        executor = hosts.index(primary)
        end = json.loads(client(executor, 'oplog-end', {'host':hosts[stale]}))
        run('docker', 'stop', '--time=30', f'{PREFIX}-{stale}', timeout=45)
        print(client(executor, 'expire-oplog', {'primary':primary,'end':end}, timeout=200), flush=True)
        run('docker', 'start', f'{PREFIX}-{stale}')
        archives = root/f'data-{stale}'/'.flux-recovery-archives'
        for _ in range(180):
            if archives.exists() and list(archives.glob('*/recovery-manifest.json')):
                manifests = list(archives.glob('*/recovery-manifest.json'))
                if json.loads(manifests[0].read_text()).get('complete'):
                    break
            time.sleep(1)
        else:
            raise AssertionError('Stale member did not complete an archival resync')
        manifest = json.loads(manifests[0].read_text())
        assert 'WiredTiger' in manifest['entries']
        for _ in range(30):
            if run('docker', 'inspect', '--format', '{{.State.Running}}', f'{PREFIX}-{stale}') == 'false':
                break
            time.sleep(0.2)
        run('docker', 'start', f'{PREFIX}-{stale}')
        states = json.loads(client(executor, 'ready', timeout=160))
        assert states[0]['id'] == original_id
        print(client(executor, 'read'), flush=True)
        assert (manifests[0].parent/'data'/'WiredTiger').exists()
        print('PASS real tooStale member archived old files and completed initial sync with original identity', flush=True)
    except Exception:
        for name in containers:
            print(name, subprocess.run(['docker','logs','--tail','45',name],capture_output=True,text=True).stdout, flush=True)
        raise
    finally:
        for name in reversed(containers):
            subprocess.run(['docker','stop','--time=0',name],capture_output=True,timeout=30)
            subprocess.run(['docker','rm',name],capture_output=True,timeout=30)
        if network_created:
            subprocess.run(['docker','network','rm',PREFIX],capture_output=True,timeout=30)
        print('Disposable cluster, network, and volumes cleaned up', flush=True)
