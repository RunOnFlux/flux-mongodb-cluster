# Flux MongoDB Cluster
![Version](https://img.shields.io/badge/version-1.1.1-blue.svg)
![MongoDB](https://img.shields.io/badge/MongoDB-7.0-green.svg)
![Docker](https://img.shields.io/badge/Docker-required-blue.svg)

This project creates a self-configuring, highly-available MongoDB replica set that discovers new members through the Flux API. MongoDB manages elections and replication; retiring existing members requires explicit administration.

## Prerequisites

- Docker
- Docker Compose
- Access to Flux network for API calls

The container uses Node.js 24 LTS. For local controller development, use Node.js
24 or newer and install the committed dependency versions with `npm ci`.
Run `npm test` and `npm audit --omit=dev` before submitting dependency updates.

## Quick Start

Read [cluster identity and recovery](CLUSTER_SAFETY.md) before rollout. Existing
initialized sets retain their identity. A genuinely new set requires one-time
operator authorization on one seed; empty replacements wait to join. Persist
the verified `EXPECTED_REPLICA_SET_ID` in deployment configuration.

### Production Deployment on Flux Network

#### Architecture Overview

```
   ┌──────────────────┐       ┌──────────────────┐       ┌──────────────────┐
   │      Node 1      │       │      Node 2      │       │       Node 3     │
   │  ┌────────────┐  │       │  ┌────────────┐  │       │  ┌────────────┐  │
   │  │  Your App  │  │       │  │  Your App  │  │       │  │  Your App  │  │
   │  │ (Component)│  │       │  │ (Component)│  │       │  │ (Component)│  │
   │  └─────┬──────┘  │       │  └─────┬──────┘  │       │  └─────┬──────┘  │
   │  ┌─────▼──────┐  │       │  ┌─────▼──────┐  │       │  ┌─────▼──────┐  │
   │  │  MongoDB   │  │       │  │  MongoDB   │  │       │  │  MongoDB   │  │
   │  │  PRIMARY   │◄─┼───────┼─►│ SECONDARY  │◄─┼───────┼─►│ SECONDARY  │  │
   │  │(Read+Write)│  │       │  │ (Read-Only)│  │       │  │ (Read-Only)│  │
   │  └────────────┘  │       │  └────────────┘  │       │  └────────────┘  │
   └──────────────────┘       └──────────────────┘       └──────────────────┘
            │                          │                          │ 
            └──────────────────────────┼──────────────────────────┘
                                       │ 
                            Replication via Public Internet


Key Points:
• Each application instance connects ONLY to its local MongoDB instance directly
• MongoDB instances replicate data across nodes via public internet
• Only PRIMARY accepts writes; SECONDARY nodes are read-only
• Applications must use proper connection strings for automatic failover
```

**MongoDB Replica Set Behavior:**
- RIMARY node: Accepts both READ and WRITE operations
- SECONDARY nodes: Accept READ operations only (writes are rejected)
- Automatic Failover: If PRIMARY fails, a SECONDARY is automatically elected as new PRIMARY

**Application Implementation Requirements:**
1. **Use this format for connection string** :
   ```
   mongodb://admin:[PASSWORD]@flux{MONGO_COMPONENT_NAME}_{APPNAME}:27017/?directConnection=true&authSource=admin
   ```

2. **Handle write failures gracefully**:
   - If your app connects to a SECONDARY and tries to write, MongoDB will reject it with an error:
     - Error code: `NotWritablePrimary` (MongoDB 7.0+)
     - Error message: `"not primary"` or `"not master"` (older versions)
   - To check if connected node is PRIMARY or SECONDARY, use the `hello` command.


#### Deployment Steps

1. **Deploy MongoDB Cluster on Flux**:
   - Log in to home.runonflux.io and navigate to Applications > Register New App.
   - Add a component for MongoDB.
   - Use the official Docker image: `runonflux/flux-mongodb-cluster:latest`.
   - Set Container Data for the component to `/data/db`.
   - Add these ports to the `Cont. Ports` field: `[27017, 3000]`.
   - Using the `Ports` field, map those ports to new ones, for example: `[28017,3100]`.
   - For the `Domains` field, add this: `["",""]`.
   - Set environment variables for the MongoDB:
     ```json
     [
      "APP_NAME=your-app-name",
      "MONGO_REPLICA_SET_NAME=rs0",
      "MONGO_INITDB_ROOT_USERNAME=admin",
      "MONGO_INITDB_ROOT_PASSWORD=your-super-secret-password",
      "MONGO_KEYFILE_PASSPHRASE=your-keyfile-passphrase"
     ]
     ```

2. **Add your Application (optional)**:
   - Add a component for your application
   - Use your application's Docker image
   - Use this MongoDB connection string to point to local MongoDB instance:
     ```
     mongodb://admin:[PASSWORD]@flux{MONGO_COMPONENT_NAME}_{APPNAME}:27017/?directConnection=true&authSource=admin
     ```

3. **Monitor your cluster**:
   - Connect to any node with mongosh
   - Check cluster status with `rs.status()`
   - View replica set configuration with `rs.config()`
   - Use REST API endpoints (see API Endpoints section below)

## Configuration

### Security update: rotate previously derived keyfiles

Earlier versions derived the same insecure key (`A` repeated 756 times) for
every `MONGO_KEYFILE_PASSPHRASE`, regardless of its value or salt. Treat any
reachable deployment that used this key as potentially compromised. Restrict
network access immediately and review database users, data, and replica set
configuration. Changing the admin password alone does not fix this issue.

The corrected derivation uses PBKDF2-HMAC-SHA256 with 600,000 iterations, the
full configured salt, and a 32-byte output encoded as base64. All members must
use the same strong passphrase and salt. Updated containers refuse to start
with the known insecure key, including a key already on disk. **Coordinate
the update across all members; upgrading an affected member will stop it
until its key is rotated.**

To migrate, restrict access and stop the affected replica set during a
maintenance window. Back up the data and replace
`/data/configdb/mongodb-keyfile` on **every** member with the same new random
key, or remove only that keyfile so the corrected derivation creates it on
restart. Preserve the database files. If supplying a key manually, set its
owner to `mongodb:mongodb` and permissions to `400`. Then restart the members
with the updated image and verify replication before restoring access.

Alternatively, generate a shared random key with `openssl rand -base64 756`
and supply it as `MONGO_KEYFILE_CONTENT` in an encrypted Enterprise spec.
An existing keyfile takes precedence over both environment variables, so
setting this variable alone does **not** rotate a key already on disk.
Secure keyfiles originally supplied through `MONGO_KEYFILE_CONTENT` or
generated randomly are preserved.

### Optional MongoDB TLS

TLS is opt-in. With no new configuration, existing deployments keep accepting
plaintext connections. Configure `MONGO_TLS_MODE` to choose the migration stage:

| Mode | Incoming MongoDB connections | Outgoing replica/peer connections |
|------|------------------------------|-----------------------------------|
| `disabled` (default) | Plaintext | Plaintext |
| `allowTLS` | Plaintext and TLS | Plaintext, compatible with older members |
| `preferTLS` | Plaintext and TLS | TLS; all peers must support TLS |
| `requireTLS` | TLS only | TLS |

The local controller and startup probes use verified TLS whenever TLS is enabled.
Authentication continues to use the shared keyfile between members and the
existing username/password for clients. Clients do not need client certificates.
Mixed modes still permit unencrypted traffic; MDB-02 is fully mitigated only
once every member requires TLS and all clients use it.

For dual plaintext/TLS support, mount a CA certificate and a PEM containing this
member's certificate and private key, then set:

```text
MONGO_TLS_MODE=allowTLS
MONGO_TLS_CERTIFICATE_KEY_FILE=/certs/server.pem
MONGO_TLS_CA_FILE=/certs/ca.pem
```

Alternatively, supply the complete multiline PEM values through
`MONGO_TLS_CERTIFICATE_KEY_CONTENT` and `MONGO_TLS_CA_CONTENT` in an encrypted
Enterprise spec. These values are validated and written with mode `400` to the
configured paths (defaults below) on startup, replacing earlier TLS material at
those paths. Keep private keys out of public specs and source control. Mounts
must be writable if using content variables; file-only mounts can be read-only.
Missing or invalid TLS material stops startup rather than silently disabling TLS.

Use certificates signed by a CA that all members and clients trust. Each member
should have its own private key. Certificate SANs must cover `localhost` for
local probes/controller connections, the advertised
`mongo-<IP-with-dashes>.mongo-cluster` name for replication, and any DNS names or
IP addresses clients use (including Flux component aliases if used). With the
same PEM used for inbound and outbound TLS, include both `serverAuth` and
`clientAuth` extended key usages. New or relocated members need matching
certificates before joining; certificate issuance/renewal is operator-managed.
Do not disable certificate or hostname validation to accommodate changing IPs.

Existing clients can keep their connection strings in `allowTLS` and `preferTLS`.
TLS clients explicitly enable TLS and trust the CA, for example:

```sh
mongosh 'mongodb://admin@mongo-192-0-2-1.mongo-cluster:27017/?directConnection=true&authSource=admin' \
  --tls --tlsCAFile /certs/ca.pem --password
```

For a rolling migration, first deploy `allowTLS` with valid certificates to every
member. Switch clients to TLS, then move every member to `preferTLS`. Only after
all members send TLS should you switch to `requireTLS`. Persist each stage in
the deployment configuration. See MongoDB's
[rolling TLS upgrade procedure](https://www.mongodb.com/docs/v7.0/tutorial/upgrade-cluster-to-ssl/).
These settings cover MongoDB traffic; the controller's HTTP API is separate.

### Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `APP_NAME` | Flux application name for API discovery | `mongo-cluster` |
| `MONGO_REPLICA_SET_NAME` | Name of the MongoDB replica set | `rs0` |
| `MONGO_PORT` | MongoDB port | `27017` |
| `MONGO_INITDB_ROOT_USERNAME` | Admin username | Required |
| `MONGO_INITDB_ROOT_PASSWORD` | Admin password | Required |
| `MONGO_KEYFILE_PASSPHRASE` | Passphrase for deterministic keyfile generation | Required |
| `MONGO_KEYFILE_SALT` | Salt for keyfile generation | `mongodb-flux-cluster-salt` |
| `MONGO_KEYFILE_CONTENT` | Direct keyfile content (overrides passphrase) | - |
| `EXPECTED_REPLICA_SET_ID` | Verified 24-character MongoDB replicaSetId, pinned outside volumes | Existing local identity; otherwise join only |
| `MONGO_PEER_SECRET` | Shared secret for signed peer evidence | Admin password |
| `MONGO_AUTO_RESYNC` | Archive/resync a confirmed too-stale member; `false` disables | `true` |
| `MONGO_SEED_HOSTS` | Comma-separated advertised member host:port addresses | - |
| `MONGO_RETIRED_HOSTS` | Advertised host:port addresses explicitly fenced by the operator | - |
| `MONGO_TLS_MODE` | `disabled`, `allowTLS`, `preferTLS`, or `requireTLS` | `disabled` |
| `MONGO_TLS_CERTIFICATE_KEY_FILE` | Member certificate and private key PEM path | `/data/configdb/tls/server.pem` |
| `MONGO_TLS_CA_FILE` | Trusted CA certificate bundle PEM path | `/data/configdb/tls/ca.pem` |
| `MONGO_TLS_CERTIFICATE_KEY_CONTENT` | Optional multiline certificate/private key PEM, written to the configured file | - |
| `MONGO_TLS_CA_CONTENT` | Optional multiline CA PEM bundle, written to the configured file | - |
| `NODE_PUBLIC_IP` | Override auto-detected public IP (optional) | Auto-detected |
| `MONGO_OPLOG_SIZE` | Oplog size in MB (larger = better rollback protection) | `2048` |
| `MONGO_WRITE_CONCERN_MAJORITY` | Enable write concern majority (set to `true`) | Disabled |
| `RECONCILE_INTERVAL` | Milliseconds between reconciliation checks | `30000` |
| `API_PORT` | REST API port | `3000` |
| `FLUX_API_OVERRIDE` | Override Flux API URL (for testing) | Production API |

## How It Works

### Startup Process

1. **IP Detection**: Automatically detects public IP using ipify.org or ip-api.com (can be overridden with `NODE_PUBLIC_IP` env var)
2. **MongoDB Startup**: Generates keyfile and starts MongoDB with replica set configuration
3. **Discovery Phase**: Calls `https://api.runonflux.io/apps/location/{APP_NAME}` to get all cluster member IPs
4. **Creation Authorization**: An explicitly authorized seed confirms fresh peer evidence
5. **Replica Set Init**: The seed creates the set/admin user; replacements only join the pinned identity
6. **REST API**: Starts HTTP API on port 3000 for monitoring

### Dynamic Membership

- **Background Process**: Continuously monitors Flux API (every 30 seconds by default)
- **Preserved Membership**: Discovery omissions never remove configured voting members
- **Self-Registration**: New nodes automatically join the cluster when they start up
- **Primary-Only Operations**: Only PRIMARY nodes perform cluster management operations

### REST API Endpoints

The built-in REST API provides cluster monitoring:

- `GET /health` - Health check endpoint
- `GET /status` - Full replica set status (equivalent to `rs.status()`)
- `GET /members` - List of replica set members
- `GET /primary` - Current primary node information
- `GET /info` - Node information (IP, replica set name, etc.)
- `GET /oplog` - Latest oplog timestamp information
- `GET /hosts` - MongoDB cluster hostnames from /etc/hosts file
  - `GET /hosts` - Returns internal IPs (127.0.0.1 for self, public IPs for peers)
  - `GET /hosts?external=true` - Returns all public IPs (useful for external connections)

Access the API at `http://[node-ip]:3000` (or the port specified in `API_PORT`)

#### `/hosts` Endpoint Usage

The `/hosts` endpoint helps applications connect to the MongoDB replica set by providing hostname-to-IP mappings:

**For applications in the same Docker network (local connections):**
```bash
curl http://flux{MONGO_COMPONENT_NAME}_{APPNAME}:3000/hosts
```

**For external applications (remote connections):**
```bash
curl http://node-ip:{API_PORT}/hosts?external=true
```

**Use Case:** Applications that want to use replica set connection strings can call this endpoint to generate their own `/etc/hosts` file, allowing them to resolve MongoDB cluster hostnames properly. This is particularly useful for:
- Apps deployed alongside MongoDB in a Docker Compose on Flux network
- External tools that need to connect to the replica set using hostnames
- Applications that prefer replica set connection strings over direct connections

### Cluster Management

The Node.js controller manages three main phases:

- **Initialization**: Keyfile generation and MongoDB startup (handled by entrypoint.sh)
- **Bootstrap**: IP detection, API discovery, identity checks, and explicitly authorized initial creation
- **Reconciliation**: Background loop that maintains cluster membership

### Access MongoDB

#### Connection Strings

**For connections from within Docker containers (inside the cluster network):**
```
Host: flux{COMPONENT_NAME}_{APPNAME}
Port: [MONGO_PORT]
Database: admin
Username: admin
Password: [MONGO_INITDB_ROOT_PASSWORD]

Example connection string:
mongodb://admin:[PASSWORD]@flux{MONGO_COMPONENT_NAME}_{APPNAME}:[MONGO_PORT]/
```

**For external connections (from host machine or remote clients):**
```
Host: (node IP)
Port: [MONGO_PORT]
Database: admin
Username: admin
Password: [MONGO_INITDB_ROOT_PASSWORD]

Example connection string:
mongodb://admin:[PASSWORD]@localhost:[MONGO_PORT]/
```

**For local testing with multiple nodes:**
- Node 1: `mongodb://admin:[PASSWORD]@localhost:27017/?replicaSet=rs0`
- Node 2: `mongodb://admin:[PASSWORD]@localhost:27018/?replicaSet=rs0`
- Node 3: `mongodb://admin:[PASSWORD]@localhost:27019/?replicaSet=rs0`

## Files Overview

- **Dockerfile**: Docker image definition
- **entrypoint.sh**: Controller script for cluster management
- **docker-compose.yml**: Local testing setup
- **nginx.conf**: Mock API server configuration
- **mock-api/**: Mock Flux API responses

### Local Testing

For local development and testing, this repository includes a complete mock environment:

1. **Start local test cluster**:
   ```bash
   docker-compose up -d --build
   ```

2. **Access local services**:
   - **Mock Flux API**: http://localhost:8080
   - **MongoDB nodes**:
     - Node 1: `localhost:27017`
     - Node 2: `localhost:27018`
     - Node 3: `localhost:27019`

3. **Connect to MongoDB**:
   ```bash
   # Default credentials from .env
   mongosh "mongodb://admin:secretpassword@localhost:27017/?replicaSet=rs0"
   ```

The local setup includes:
- **3-node MongoDB replica set** with automatic failover
- **Mock Flux API server** (nginx serving JSON files)
- **Isolated Docker network** simulating real deployment
- **All services** running on separate ports for testing


### Logs

Check logs for cluster operations:
```bash
# View container logs
docker logs mongo-node1

# View MongoDB logs
docker exec mongo-node1 cat /data/db/mongod.log
```

## Support

For issues related to:
- MongoDB: Consult [MongoDB documentation](https://docs.mongodb.com/)
- Flux API: Visit [Flux documentation](https://docs.runonflux.io/)
- This project: Open an issue in the repository

## Related Projects

- Flux Postgres Cluster: [https://github.com/RunOnFlux/flux-pg-cluster](https://github.com/RunOnFlux/flux-pg-cluster)
- Flux Mysql Cluster: [https://github.com/RunOnFlux/Flux-Shared-DB](https://github.com/RunOnFlux/Flux-Shared-DB)
- Flux Redis Cluster: [https://github.com/RunOnFlux/flux-redis-cluster](https://github.com/RunOnFlux/flux-redis-cluster)
