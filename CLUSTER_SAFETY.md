# MongoDB identity and recovery

MongoDB owns elections, rollback, and ordinary replication. The controller does
not implement an HTTP election, force a minority into a single-member set, or
delete data because a peer claims a newer timestamp. MongoDB's
`settings.replicaSetId`, rather than the set name, identifies the database lineage.

## Upgrade existing deployments

Read the verified ID on a healthy authenticated member:

```javascript
db.adminCommand({replSetGetConfig: 1}).config.settings.replicaSetId.toHexString()
```

Set `EXPECTED_REPLICA_SET_ID=<24-character hex ID>` in durable deployment
configuration on every placement, including future replacements. Resolve
conflicting IDs before choosing the pin. Preserve `/data/db` and `/data/configdb`
and upgrade one member at a time with an existing healthy majority.

For compatibility, initialized volumes can migrate without an environment pin:
the controller reads their own MongoDB config and saves the ID in
`/data/configdb/cluster-identity.json` and `/data/db/.flux-cluster-identity.json`.
A peer never chooses the pin. Set the environment pin afterward to protect
placements that lose both volumes. Corrupt history or conflicting identities
block startup/reconciliation and preserve data. Existing sets need no creation
authorization.

Older controllers can remain during a rolling upgrade. Normal MongoDB replication
continues and existing monitoring endpoints remain available. Unsigned/missing
peer identity responses cannot authorize fresh creation or archival resync.
Upgrade all members before relying on automatic archival recovery; older
controllers retain their old recovery behavior until upgraded.

## Create a genuinely new set

Empty placements start MongoDB and wait to join. Missing peers or lost volumes
never authorize a different empty database. Authorize exactly one intended seed,
using the final app/set names, credentials, image, and seed volumes.

Generate a private one-time token in durable operator-managed storage:

```sh
umask 077
openssl rand -hex 32 > /secure/operator-state/mongodb-create.token
```

With that directory mounted as `/operator-state`, run inside the waiting seed
container (or the image with the seed's data/config volumes mounted):

```sh
node /app/cluster-safety.js authorize-new-cluster \
  --confirm-new-cluster "$APP_NAME" \
  --operator-token-file /operator-state/mongodb-create.token
```

The command consumes the token, retaining a `.consumed` marker in operator
storage. The controller waits for three consistent observations, complete
discovery, and signed evidence that every discovered peer is uninitialized,
has no saved ID, and is not another authorized seed. It consumes its local
authorization **before** `replSetInitiate`; failed creation requires operator
inspection rather than an automatic retry. Do not set an expected ID before
first creation; immediately afterward, record the generated ID in durable
configuration on every placement.

Never generate tokens in production entrypoints, deployment templates, or
restart hooks. Do not authorize replacements. For a disposable Compose demo,
authorize the waiting `mongo1` once; `mongo2` and `mongo3` only join. Production
tokens/consumed markers belong outside application volumes. If every data copy
is lost, restore a backup of the original database; a different new database is
a separate operator decision.

## Authenticated peer evidence

`GET /cluster-identity` requires a probe token. Its HMAC-SHA256 response signature
binds the app, set name, fresh random nonce, and exact response body. Altered,
unsigned, and replayed responses are rejected. Requests have timeouts, a size
limit, and no redirects. Set a common strong `MONGO_PEER_SECRET`, or use the
shared admin password as the compatibility default. Rotate it consistently.
A leaked read-only probe token cannot sign responses.

Signatures authenticate evidence over HTTP; they do not encrypt metadata or
protect against a compromised member holding the shared secret. MongoDB TLS is
configured separately. Public `/primary` and `/oplog` remain for monitoring but
never trigger a primary stepdown, forced configuration, or data replacement.

## Automatic archival resync

Full initial sync is allowed only when:

1. Local authenticated MongoDB reports `myState: 3` (`RECOVERING`) **and**
   `tooStale: true`. Primary, secondary, startup/initial-sync, rollback, and unknown
   states do not qualify. Larger peer timestamps alone are insufficient.
2. Every remembered active peer supplies signed evidence with the same pinned
   ID and membership. Peers are healthy primary/secondary members and agree on
   exactly one writable primary.
3. Three consecutive reconciliation cycles confirm the same source, term, ID,
   and membership. Failed observations reset confirmation.
4. A direct authenticated MongoDB connection verifies the source's ID, primary
   role, and committed configuration. Local/peer checks are repeated immediately
   before shutdown.
5. MongoDB shuts down cleanly and its process is verified stopped. Old files
   move to `/data/db/.flux-recovery-archives/<unique-id>/data` on the same volume.
   A manifest records completion; files are not deleted. The controller exits
   and the orchestrator must restart it, e.g. `restart: unless-stopped`.
6. The pinned empty member rejoins its existing configured set through MongoDB
   initial sync. The old archive remains for operator review, including divergent
   writes. Capacity must accommodate both copies.

`MONGO_AUTO_RESYNC=false` disables this recovery. An existing archive blocks a
second archival resync to prevent repeated disk growth. Incomplete/missing
manifests block startup for manual investigation. Archive cleanup is an explicit
operator action after checking replication and backups. Foreign set IDs and
unrecoverable rollback errors preserve data and require operator recovery.

## Discovery, membership, and majority loss

Configured members survive Flux API omissions/failures. Additions require
repeated observations and use one voting-member change per normal
`replSetReconfig`, with a timeout and without `force`. MongoDB enforces commitment
and voting rules. `MONGO_SEED_HOSTS` supplies comma-separated advertised
`mongo-<IP-with-dashes>.mongo-cluster:port` contact points independent of discovery.
All current/remembered names must resolve on every placement.

For permanent retirement, fence the old container/host so it cannot accept
writes or rejoin. Remove it using MongoDB's administrative procedure, then set
`MONGO_RETIRED_HOSTS` to its advertised host:port on all active placements. This
is an explicit fencing assertion, not a timeout rule. A live HTTP response from
a retired address blocks archival resync. An unreachable remembered peer that
has not been retired also blocks recovery. Discovery omission never removes a
voting member.

Majority loss waits for a majority to return or for operator-led MongoDB disaster
recovery after fencing former writers. A lone survivor is never automatically
forced into a new primary. Preserve its data and pinned ID.

## Validation

`npm test` covers signatures/replay, pins, one-time creation, missing/conflicting
evidence, minority behavior, and archive preservation. Optional Docker tests:

```sh
python3 tests/tls-smoke.py
python3 tests/recovery-smoke.py
```

These use a local `runonflux/flux-mongodb-cluster:latest` image, disposable
containers/networks/volumes, and no published ports. The recovery test needs
repository history containing `5d4822e` for its legacy controller fixture. It
tests formation, mixed-version upgrades, elections, discovery omission, and real
oplog expiry followed by archival initial sync.
