"""Optional Docker integration test: python3 tests/tls-smoke.py.

Uses the existing local image, the working tree's code, disposable certificates,
and containers with networking disabled. Publishes no ports.
"""
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile

REPO = Path(__file__).resolve().parents[1]
IMAGE = 'runonflux/flux-mongodb-cluster:latest'
PREFIX = 'mdb02-smoke-' + secrets.token_hex(4)


def run(*args, timeout=30):
    return subprocess.run(args, text=True, check=True, capture_output=True, timeout=timeout)


containers = []
with tempfile.TemporaryDirectory(prefix=PREFIX) as folder:
    root = Path(folder)
    run('openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-subj', '/CN=Disposable CA', '-keyout', str(root/'ca.key'), '-out', str(root/'ca.pem'))
    run('openssl', 'req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost',
        '-keyout', str(root/'server.key'), '-out', str(root/'server.csr'))
    (root/'server.ext').write_text('subjectAltName=DNS:localhost,DNS:mongo-127-0-0-1.mongo-cluster\n'
                                  'extendedKeyUsage=serverAuth,clientAuth\n')
    run('openssl', 'x509', '-req', '-in', str(root/'server.csr'), '-CA', str(root/'ca.pem'),
        '-CAkey', str(root/'ca.key'), '-CAcreateserial', '-days', '1',
        '-extfile', str(root/'server.ext'), '-out', str(root/'server.crt'))
    pem = (root/'server.key').read_text() + (root/'server.crt').read_text()
    # Files mounted here are disposable, contain no production secrets, and never leave the host.
    modes = sys.argv[1:] or ['disabled', 'allowTLS', 'preferTLS', 'requireTLS']
    assert all(mode in ['disabled', 'allowTLS', 'preferTLS', 'requireTLS'] for mode in modes)
    try:
        result = run('docker', 'run', '--pull=never', '--rm', '--network', 'none',
                     '-v', f'{REPO}:/proof-code:ro', '--entrypoint', 'node', IMAGE,
                     '--test', '/proof-code/tests/keyfile.test.js', '/proof-code/tests/tls.test.js',
                     '/proof-code/tests/cluster-safety.test.js', '/proof-code/tests/recovery.test.js', timeout=60)
        print('\n'.join(result.stdout.splitlines()[-9:]), flush=True)
        for mode in modes:
            name = f'{PREFIX}-{mode.lower()}'
            command = ['docker', 'run', '--pull=never', '-d', '--name', name,
                       '--network', 'none', '--memory', '1g',
                       '--tmpfs', '/data/db:rw,size=512m', '--tmpfs', '/data/configdb:rw,size=4m',
                       '--add-host', 'api.runonflux.io:127.0.0.1',
                       '-v', f'{REPO}:/proof-code:ro',
                       '-v', f'{REPO}/index.js:/app/index.js:ro',
                       '-v', f'{REPO}/mongo-tls.js:/app/mongo-tls.js:ro',
                       '-v', f'{REPO}/cluster-safety.js:/app/cluster-safety.js:ro',
                       '-e', 'APP_NAME=tls-smoke', '-e', 'NODE_PUBLIC_IP=127.0.0.1',
                       '-e', 'TEST_PUBLIC_IP=127.0.0.1', '-e', 'MONGO_OPLOG_SIZE=32',
                       '-e', 'FLUX_API_OVERRIDE=http://127.0.0.1:4000', '-e', 'RECONCILE_INTERVAL=1000',
                       '-e', 'MONGO_INITDB_ROOT_USERNAME=proofadmin',
                       '-e', 'MONGO_INITDB_ROOT_PASSWORD=disposable-proof-password',
                       '-e', 'MONGO_KEYFILE_PASSPHRASE=disposable-proof-key']
            if mode != 'disabled':
                command += ['-e', f'MONGO_TLS_MODE={mode}',
                            '-e', 'MONGO_TLS_CERTIFICATE_KEY_CONTENT=' + pem,
                            '-e', 'MONGO_TLS_CA_CONTENT=' + (root/'ca.pem').read_text()]
            command += ['--entrypoint', 'bash', IMAGE, '-c',
                        'node -e \'require("fs").writeFileSync("/tmp/proof-token",require("crypto").randomBytes(32),{mode:384})\' '
                        '&& node /app/cluster-safety.js authorize-new-cluster --confirm-new-cluster tls-smoke --operator-token-file /tmp/proof-token '
                        '&& { node /proof-code/tests/discovery-fixture.cjs & exec bash /proof-code/entrypoint.sh; }']
            run(*command)
            containers.append(name)
        script = r'''
const assert = require('node:assert/strict');
const {MongoClient} = require('mongodb');
const {mongoTLSOptions} = require('/app/mongo-tls');
const mode = process.env.MONGO_TLS_MODE || 'disabled';
const uri = 'mongodb://proofadmin:disposable-proof-password@localhost:27017/?directConnection=true&authSource=admin';
async function check(options) {
  const client = new MongoClient(uri, {...options, serverSelectionTimeoutMS:1500, connectTimeoutMS:1000});
  try {
    await client.connect();
    const collection = client.db('proof').collection('tls');
    await collection.updateOne({_id:mode}, {$set:{ok:true}}, {upsert:true});
    assert.equal((await collection.findOne({_id:mode})).ok,true);
  } finally {await client.close();}
}
(async()=>{
  let lastError;
  for(let attempt=0;attempt<60;attempt++) {
    try {
      const primary = await fetch('http://localhost:3000/primary');
      assert.equal((await primary.json()).isPrimary,true);
      await check(mongoTLSOptions());
      lastError=null;
      break;
    } catch(e) {lastError=e; await new Promise(r=>setTimeout(r,500));}
  }
  if(lastError) throw lastError;
  console.log(`PASS ${mode}: actual entrypoint, startup probe, controller bootstrap, auth and read/write`);
  if(mode==='requireTLS') {
    await assert.rejects(check({}));
    console.log('PASS requireTLS: plaintext client rejected');
  } else {
    await check({});
    console.log(`PASS ${mode}: legacy plaintext client read/write`);
  }
  if(mode!=='disabled') {
    await check({tls:true,tlsCAFile:'/data/configdb/tls/ca.pem'});
    await assert.rejects(check({tls:true}));
    console.log(`PASS ${mode}: verified TLS client read/write; untrusted CA rejected`);
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
'''
        for name in containers:
            result = run('docker', 'exec', name, 'node', '-e', script, timeout=100)
            print(result.stdout, end='', flush=True)
    except subprocess.CalledProcessError as error:
        print(error.stdout)
        print(error.stderr)
        for name in containers:
            result = subprocess.run(['docker', 'logs', '--tail', '35', name], text=True,
                                    capture_output=True, timeout=15)
            print(name, result.stdout, result.stderr)
        raise
    finally:
        for name in containers:
            subprocess.run(['docker', 'stop', '--time=0', name], text=True, capture_output=True, timeout=30)
            subprocess.run(['docker', 'rm', name], text=True, capture_output=True, timeout=30)
        print('Disposable containers and certificate material cleaned up', flush=True)
