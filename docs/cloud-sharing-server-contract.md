# Wisle Cloud Sharing Server Contract Specification

> **Status**: Normative Server Contract (Wisle v4 — Online-Only Live Federation + Plane B Companion Sync)  
> **Audience**: Wisle Cloud backend engineers implementing REST APIs, Outbound Device Tunnel WSS, Desktop Gateway Aggregators, and Mobile Gateway WebSockets.  
> **Verification**: Every endpoint path, HTTP method, header, JSON payload, close code, error code, and wire frame below has been verified directly against the landed Wisle Desktop, Mobile Web, and Android client implementations.

## Table of Contents

- [1. Architecture and Non-Negotiable Invariants](#1-architecture-and-non-negotiable-invariants)
- [2. Stateless Routing and Lossless Peer ID Namespace](#2-stateless-routing-and-lossless-peer-id-namespace)
- [3. REST API Contract](#3-rest-api-contract)
- [4. Outbound Device Tunnel WSS Contract](#4-outbound-device-tunnel-wss-contract)
- [5. Desktop Aggregated Gateway Endpoints](#5-desktop-aggregated-gateway-endpoints)
- [6. Mobile Gateway WebSocket Contract](#6-mobile-gateway-websocket-contract)
- [7. Security Invariants and Consolidated Error Code Reference](#7-security-invariants-and-consolidated-error-code-reference)

---

## 1. Architecture and Non-Negotiable Invariants

Wisle cross-device sharing is strictly split into two orthogonal planes anchored to the user's verified single-owner personal **Account Hub Space** (`accountHubSpaceId`):

| Plane | Scope | Persistence on Wisle Cloud | Behavior When Source Device Is Offline |
|---|---|---|---|
| **Plane A — Online-Only Live Federation** | Live Conversations, Workspaces/File Trees, and Whale Bots shared from online Desktop PCs | **Zero persistence (Ephemeral Process RAM only)** bound to the active WSS handle | **Hidden immediately** from all peer sidebars/drawers (after grace window for unexpected drops, `0 ms` for sleep or toggle-off); no offline mirrors, no sandbox auto-takeover |
| **Plane B — Companion Account Sync (Opt-in)** | Versioned settings/keybindings/skills/plugins/MCP/routing profiles, optional wallpaper blobs, Mode A KMS-encrypted model credentials, optional Mode B opaque E2EE vault | **Persisted in Wisle Cloud** (ETag CAS JSON, Space Drive blobs, KMS-wrapped DEK ciphertext) | **Unaffected** by Plane A online/offline transitions or disabling per-machine Cloud Share |

### 1.1 Hard Architectural Invariants

1. **Zero-Persistence Ephemeral RAM (Plane A)**:
   - Wisle Cloud **MUST NEVER** write `share.catalog_sync`, `share.catalog_delta`, conversation transcripts, workspace files, or Bot transcripts/snapshots into any relational database, Redis persistent store, or object storage.
   - Peer catalog state exists strictly in ephemeral Gateway memory bound to a device's active outbound WSS tunnel.
2. **Verified Single-Owner Personal `accountHubSpaceId`**:
   - Plane A federation and Plane B personal profile/wallpaper sync are strictly scoped to the signed-in user's personal Account Hub space (`kind === "personal" && ownerUserId === user.id && role === "owner"`).
   - Team Spaces **NEVER** expose a user's personal PC files, sessions, or bots.
   - Clients fail closed (`null`) if `accountHubSpaceId` is missing, absent from `spaces[]`, not `kind: "personal"`, or not owned by `user.id` (never falling back to `spaces[0]`).
3. **Coexistence With `cloud-sandbox`**:
   - Explicit cloud-hosted sandboxes (`shareSource: "cloud-sandbox"`) continue to live in personal and team spaces unchanged.
   - Disabling Cloud Share or going offline on a PC **MUST NEVER** delete, mutate, or hide `cloud-sandbox` assets (including sessions/bots previously migrated to cloud sandbox via `execution-switch`).
4. **Source-Side Fail-Closed Authority**:
   - The source Desktop PC enforces local-only exclusions (`cloud-share-exclusions.json`), the secret-file barrier (`.env*`, `.ssh`, `.aws`, `.gnupg`, `.kube`), client-side triple gate (`cloudShareEnabled && tunnelSpaceId === accountHubSpaceId && actorUserId === activeSession.userId`), and Owner Live-Share Run Grant scope.
   - The Gateway **MUST** still independently enforce same-account ownership, online/enabled state, `actorUserId` injection (never client-spoofable), bounded RAM quotas, and stream cleanup.

### 1.2 Verified Client-to-Server Wire Alignment Notes

Backend implementers should pay special attention to the following exact details verified directly in landed client code:

1. **Mobile WebSocket path is `/mobile/v2/ws`** (NOT `/api/v1/mobile/ws`), with optional `?spaceId=<spaceId>` query param. JWT tokens are strictly forbidden in the query string (`JWT_IN_QUERY_FORBIDDEN`).
2. **Device listing path is `GET /api/v1/devices`** across all three clients (Desktop passes `?spaceId=<spaceId>`, Mobile Web passes `?scope=all&includeRevoked=true|false` + `X-Wisle-Space-Id`, Android passes `?spaceId=<spaceId>` + `X-Wisle-Space-Id`), while Cloud Share toggle is **`PUT /api/v1/spaces/:spaceId/devices/:deviceId/cloud-share`**.
3. **OAuth token refresh (`POST /api/v1/auth/oauth/token`)**: Desktop sends snake_case `{ "grant_type": "refresh_token", "refresh_token": "..." }`, while Mobile Web and Android send camelCase `{ "grantType": "refresh_token", "refreshToken": "..." }`. The server **MUST** accept both field casings.
4. **Mobile `dshBots` RPC wrapping**: Mobile Web and Android send Bot RPCs inside `dshd.host.rpc.request` with `method: "dshBots.rpc"` and `payload: { "method": "<botMethod>", "params": { ... } }`. Both clients accept responses under `dshd.host.rpc.response`, `dshBots.rpc.response`, or `dshd.bots.rpc.response`.

### 1.3 Client Reference Map

- Desktop Cloud REST & Auth: [cloud-api.js](../src/main/cloud/cloud-api.js), [cloud-runtime-helpers.js](../src/main/cloud/cloud-runtime-helpers.js)
- Desktop Tunnel & Live Share Bridge: [tunnel-protocol.js](../src/main/cloud/tunnel-protocol.js), [tunnel-client.js](../src/main/cloud/tunnel-client.js), [cloud-share-bridge.js](../src/main/cloud/cloud-share-bridge.js), [cloud-share-streams.js](../src/main/cloud/cloud-share-streams.js), [cloud-share-dispatch.js](../src/main/cloud/cloud-share-dispatch.js), [cloud-share-id.js](../src/main/cloud/cloud-share-id.js)
- Desktop Security & Credential Broker: [credential-broker.js](../src/main/cloud/credential-broker.js), [credential-broker-helpers.js](../src/main/cloud/credential-broker-helpers.js), [cloud-proxy-security.js](../src/main/cloud/cloud-proxy-security.js), [secret-file-barrier.js](../src/main/cloud/secret-file-barrier.js), [trust-policy.js](../src/main/cloud/trust-policy.js), [space-drive-sync.js](../src/main/cloud/space-drive-sync.js)
- Shared RPC Spec & Multiplexer: [dshd-host-rpc-spec.js](../src/shared/dshd-host-rpc-spec.js), [peer-routing.js](../src/shared/cloud-multiplexer/peer-routing.js), [transport-mux.js](../src/shared/cloud-multiplexer/transport-mux.js), [peer-routing.ts](../vendor/dsh-whale/src/client/store/peer-routing.ts)
- Mobile Web & Android Clients: [cloud-api.js](../mobile/web/cloud/cloud-api.js), [cloud-client.js](../mobile/web/cloud/cloud-client.js), [cloud-frames.js](../mobile/web/cloud/cloud-frames.js), [cloud-session-sync.js](../mobile/web/cloud/cloud-session-sync.js), [peer-provenance.js](../mobile/web/host/peer-provenance.js), [CloudGatewayClient.kt](../mobile/android/protocol/src/main/kotlin/ai/deepseek/harness/mobile/remote/CloudGatewayClient.kt)

---

## 2. Stateless Routing and Lossless Peer ID Namespace

To route direct-ID RPCs (`session/page`, `session/prompt`, `workspaceFiles.*`, `dshBots.*`, `$events/result`) in **O(1)** without a database routing table and without cross-PC ID collisions, all live-peer entities use a stateless `peer~<machineId>~` prefix.

### 2.1 `machineId` Format Constraint

- Every Desktop machine generates one stable `machineId` once (`userData/cloud-share-machine-id.json`, mode `0600`):
  - **Strict Regex**: `^mch_[0-9a-f]{32}$` (exact length 36, lowercase hex, matches `dev_<32-hex>` convention).
- This guarantees `<machineId>` never contains `~`, `:`, `/`, whitespace, or control characters.
- `~` is an RFC 3986 unreserved character and passes all URL path and loopback proxy validation untouched.

### 2.2 Lossless First-Two-Tilde Parsing Rule (Mandatory)

Gateways and clients **MUST NEVER** parse peer IDs using full `.split('~')`. Local entity IDs (sessions, workspaces, custom bots) may legitimately contain `~`, `:`, or `/`.

Normative parsing algorithm (matching [cloud-share-id.js](../src/main/cloud/cloud-share-id.js), [peer-routing.js](../src/shared/cloud-multiplexer/peer-routing.js), and [peer-provenance.js](../mobile/web/host/peer-provenance.js)):

```ts
const PEER_PREFIX = 'peer~';
const MACHINE_ID_RE = /^mch_[0-9a-f]{32}$/;

function parsePeerId(raw: unknown): { machineId: string; localRawId: string } | null {
  if (typeof raw !== 'string' || !raw.startsWith(PEER_PREFIX)) return null;
  const secondTilde = raw.indexOf('~', PEER_PREFIX.length);
  if (secondTilde <= PEER_PREFIX.length) return null;
  const machineId = raw.slice(PEER_PREFIX.length, secondTilde);
  if (!MACHINE_ID_RE.test(machineId)) return null;
  const localRawId = raw.slice(secondTilde + 1);
  if (!localRawId || localRawId.trim().length === 0 || /[\0\r\n]/.test(localRawId)) return null;
  return { machineId, localRawId };
}
```

Example lossless round-trip:
- Source local ID: `bot~custom:v2/alpha`
- Gateway / Mobile wire ID: `peer~mch_0123456789abcdef0123456789abcdef~bot~custom:v2/alpha`
- Parsed: `machineId = "mch_0123456789abcdef0123456789abcdef"`, `localRawId = "bot~custom:v2/alpha"`.

### 2.3 Wire Formats Across Layers

| Layer | Entity Type | Exact Wire Format |
|---|---|---|
| **Source PC ↔ Gateway (WSS Tunnel)** | All local entities | Raw `<localRawId>` (unprefixed) |
| **Gateway ↔ Mobile WS & Desktop Proxy** | Sessions, workspaces, bots, groups, items, automations, work, events | `peer~<machineId>~<localRawId>` |
| **Desktop Renderer Multiplexer (internal)** | Sessions, workspaces | `cloud:<accountHubSpaceId>:peer~<machineId>~<localRawId>` (stripped back to `peer~<machineId>~<localRawId>` before hitting Gateway) |
| **Desktop Renderer `$events` (internal)** | Approval / user-question `eventId` | `cloud::<accountHubSpaceId>::peer~<machineId>~<rawEventId>` (stripped back to `peer~<machineId>~<rawEventId>` on `$events/result`) |
| **Zero-Session Workspace File Tree Scope** | `workspaceFileScopeId` only | `peer~<machineId>~ws~<localWorkspaceId>` |

### 2.4 Field-Scoped `ws~` Disambiguation Rule

- The `ws~<localWorkspaceId>` infix is parsed **ONLY** on `workspaceFileScopeId` and `workspaceFiles.*` directory-scope parameters.
- Gateways and clients **MUST NEVER** strip or reinterpret a leading `ws~` on ordinary `sessionId` fields (a real session whose local ID happens to start with `ws~` remains a session).

```ts
function parsePeerWorkspaceFileScopeId(scopeId: unknown): { machineId: string; localWorkspaceId: string } | null {
  const parsed = parsePeerId(scopeId);
  if (!parsed || !parsed.localRawId.startsWith('ws~')) return null;
  const localWorkspaceId = parsed.localRawId.slice(3);
  if (!localWorkspaceId || localWorkspaceId.trim().length === 0 || /[\0\r\n]/.test(localWorkspaceId)) return null;
  return { machineId: parsed.machineId, localWorkspaceId };
}
```

### 2.5 Non-`botId` Entity Prefixes and Provenance Fields

When the Gateway returns aggregated or forwarded entities from a live peer (in `workspace/follow`, `session/list`, `session/search`, `session/projections`, `dsh-bots/rpc`, `dsh-bots/events`, and Mobile WS frames):

1. **IDs that MUST carry `peer~<machineId>~` on outbound responses and be stripped before upstream tunnel forwarding**:
   - Sessions/Workspaces/Events: `sessionId`, `workspaceId`, `parentSessionId`, `childSessionId`, `workspaceFileScopeId`, `agentId`, `eventId`, `pinnedSessionIds[]`, `archivedSessionIds[]`, `sessionIds[]`.
   - Bots and non-`botId` related entities (matching [peer-routing.ts](../vendor/dsh-whale/src/client/store/peer-routing.ts)): `botId`, `groupId`, `itemUid`, `uid`, `itemId`, `reviewUid`, `automationId`, `waitId`, `workId`, `dispatchId`, `id`, `chatId`, `botIds[]`, `uids[]`, `ids[]`, `items[].uid`, `items[].id`.
2. **Mandatory Provenance Fields attached to every peer entity summary**:
   ```json
   {
     "shareSource": "live-peer",
     "originMachineId": "mch_0123456789abcdef0123456789abcdef",
     "originDeviceId": "dev_9876543210fedcba9876543210fedcba",
     "originHostName": "Alice-MacBook-Pro",
     "originPlatform": "darwin"
   }
   ```
   - For peer Bots, ALSO set `"hostKind": "device-shared"`.
   - For scratch (workspace-less) sessions, preserve `"isScratch": true` and `"scratchCwd": "<sourceScratchCwd>"` so cross-OS clients (Win ↔ macOS ↔ Mobile) do not filter out ungrouped sessions.
3. **Self-Echo Preservation Invariant**:
   - Clients suppress self-echo strictly when `shareSource === "live-peer" && originMachineId === selfMachineId`.
   - Cloud sandbox entities **MUST** set `shareSource: "cloud-sandbox"` (or omit `shareSource: "live-peer"`) even if they retain an informational `originMachineId`, so migrated cloud-sandbox items are never hidden on their origin PC.

### 2.6 Gateway O(1) Routing Decision and `peer/offline` Error Contract

On every request to `/spaces/:spaceId/api/*`, `WSS /spaces/:spaceId/api/remote.mux`, `/spaces/:spaceId/dsh-bots/{rpc,events}`, or `WSS /mobile/v2/ws`:

1. Inspect the request's target ID field(s) using `parsePeerId` (or `parsePeerWorkspaceFileScopeId` for `workspaceFileScopeId`).
2. **No `peer~<machineId>~` prefix**: Route unchanged to existing `cloud-sandbox` / space runtime.
3. **Matched `peer~<machineId>~`**:
   - Verify `spaceId === caller.accountHubSpaceId` (personal space owned by `caller.userId`). Reject cross-space or non-owner requests with HTTP `403` / `RBAC_SPACE_ACCESS_DENIED`.
   - Look up `<machineId>` in the Gateway's ephemeral RAM table for `caller.userId`.
   - Verify target machine has an active WSS tunnel, `cloudShareEnabled === true`, and is not revoked/tombstoned.
   - If offline, disabled, or unknown: immediately return the typed **`peer/offline`** error (never hang or fall back to `cloud-sandbox`):
     ```json
     {
       "code": "peer/offline",
       "message": "Target shared device is offline",
       "details": {
         "originMachineId": "mch_0123456789abcdef0123456789abcdef",
         "originHostName": "Alice-MacBook-Pro"
       }
     }
     ```
     - Desktop clients rely on the exact error code `peer/offline` to keep open session tabs intact, preserve pasted draft images, display the non-blocking offline banner, and auto-invoke `session.resync()` upon reconnect.
   - Otherwise, strip `peer~<machineId>~` from target IDs, inject server-authoritative `actorUserId` and `spaceId` onto the tunnel `rpc.request` (or `stream.open`), forward to `<machineId>`'s WSS socket, and re-prefix entity IDs + attach provenance on the response.

---

## 3. REST API Contract

### 3.1 Common Envelope, Headers, and Errors

- **Transport**: HTTPS required for all non-loopback/non-RFC1918 origins. Clients disable automatic redirects (`redirect: "manual"`) and reject HTTP `3xx` responses (`SSRF_REDIRECT_BLOCKED`).
- **Standard Request Headers**:
  - `Accept: application/json`
  - `Authorization: Bearer <accessToken>` (for authenticated endpoints)
  - `Content-Type: application/json` (for JSON bodies)
  - `X-Wisle-Space-Id: <spaceId>` (optional space scope hint; always validated against JWT + URL `:spaceId`)
  - `X-Wisle-Client-Version: <semver>` (sent by Mobile/Desktop)
- **Standard Success Envelope**:
  ```json
  { "ok": true, "data": { } }
  ```
- **Standard Error Envelope**:
  ```json
  {
    "ok": false,
    "error": {
      "code": "ERROR_CODE",
      "message": "Human-readable error message",
      "details": {},
      "retryable": false
    }
  }
  ```

### 3.2 Server Discovery — `GET /api/v1/server-info`

Unauthenticated discovery endpoint (Desktop timeout `5_000 ms`).

**Response (`200 OK`)**:
```json
{
  "ok": true,
  "data": {
    "serverId": "srv_official_cn_01",
    "serverMode": "official",
    "displayName": "Wisle Cloud",
    "protocolVersion": "1.0",
    "minClientVersion": "0.3.19",
    "authMethods": ["password", "oauth"],
    "oauth": {
      "enabled": true,
      "authorizationEndpoint": "https://wisle.example.com/oauth/authorize",
      "tokenEndpoint": "https://wisle.example.com/api/v1/auth/oauth/token"
    },
    "capabilities": {
      "cloudSharing": true
    }
  }
}
```

- `capabilities.cloudSharing`: **Strict boolean**. Desktop coerces `rawCaps?.cloudSharing === true` ([cloud-api.js](../src/main/cloud/cloud-api.js)). When `false` or omitted, clients disable the Cloud Sharing toggle cleanly (`CLOUD_SHARING_UNSUPPORTED`) for graceful downgrade on older self-hosted servers.

### 3.3 Authenticated Profile and Account Hub — `GET /api/v1/auth/me`

Authenticated with `Authorization: Bearer <accessToken>`.

**Response (`200 OK`)**:
```json
{
  "ok": true,
  "data": {
    "user": {
      "id": "usr_01abc",
      "username": "alice",
      "email": "alice@example.com",
      "displayName": "Alice",
      "authProvider": "password",
      "avatarUrl": null,
      "hasPassword": true,
      "updatedAtMs": 1797763800000
    },
    "activeSpace": {
      "id": "spc_personal_01",
      "name": "Personal",
      "kind": "personal",
      "role": "owner",
      "ownerUserId": "usr_01abc",
      "sandboxMachineSize": "s_1c2g",
      "sandboxMachineSizeExplicit": false,
      "sandboxConfigAllowed": true
    },
    "accountHubSpaceId": "spc_personal_01",
    "spaces": [
      {
        "id": "spc_personal_01",
        "name": "Personal",
        "kind": "personal",
        "role": "owner",
        "ownerUserId": "usr_01abc"
      },
      {
        "id": "spc_team_99",
        "name": "Engineering Team",
        "kind": "team",
        "role": "member",
        "ownerUserId": "usr_admin"
      }
    ]
  }
}
```

**Mandatory Server Invariant**:
- `data.accountHubSpaceId` **MUST** identify a single-owner personal space present in `data.spaces` with `kind: "personal"`, `ownerUserId === data.user.id`, and `role: "owner"`.
- Return `accountHubSpaceId: null` if the user has no personal space; **NEVER** return a `team` space ID.
- `POST /api/v1/auth/login` and `POST /api/v1/auth/register` should likewise include `accountHubSpaceId` alongside `user`, `spaces`, `defaultSpace`, `accessToken`, `refreshToken`, and `expiresAtMs`/`expiresInSec`.

### 3.4 OAuth Refresh Token Rotation — `POST /api/v1/auth/oauth/token`

- Optional Header: `Idempotency-Key: <token>` (clients send this on rotation to avoid refresh-race invalidation across tabs/retries).
- **Request Body** (server **MUST** accept both snake_case from Desktop and camelCase from Mobile Web/Android):
  ```json
  { "grant_type": "refresh_token", "refresh_token": "<refreshToken>" }
  ```
  or
  ```json
  { "grantType": "refresh_token", "refreshToken": "<refreshToken>" }
  ```
- **Response (`200 OK`)**:
  ```json
  {
    "ok": true,
    "data": {
      "accessToken": "<newAccessToken>",
      "refreshToken": "<newRefreshToken>",
      "expiresInSec": 3600,
      "expiresAtMs": 1797767400000,
      "user": { "id": "usr_01abc", "displayName": "Alice" }
    }
  }
  ```

### 3.5 Device Registration — `POST /api/v1/devices/register`

**Request Body**:
```json
{
  "deviceId": "dev_9876543210fedcba9876543210fedcba",
  "spaceId": "spc_personal_01",
  "name": "Alice-MacBook-Pro",
  "platform": "darwin",
  "arch": "arm64",
  "clientVersion": "0.3.19",
  "capabilities": ["worktree", "handoff", "dev-loop", "ports", "fs", "subprocess"]
}
```

**Response (`200 OK` / `201 Created`)**:
```json
{
  "ok": true,
  "data": {
    "deviceId": "dev_9876543210fedcba9876543210fedcba",
    "deviceSecret": "<high-entropy-secret>",
    "serverId": "srv_official_cn_01"
  }
}
```

### 3.6 Device List — `GET /api/v1/devices`

Used by Desktop (`Settings -> 同账号设备列表`), Mobile Web, and Android to list all paired devices (both online and offline) for device management, revocation, and online shared peer discovery.

- **Query Parameters**:
  - `spaceId=<spaceId>` (sent by Desktop and Android)
  - `scope=all|space` (Mobile Web sends `scope=all`)
  - `includeRevoked=true|false` (Mobile Web)
- **Headers**: `Authorization: Bearer <accessToken>`, optional `X-Wisle-Space-Id: <spaceId>`.
- **Response (`200 OK`)**:
  - Desktop reads `data.items` (or bare array); Android reads `data.devices` falling back to `data.items`. Returning `items` works across all clients; returning `items` (and optionally aliasing `devices` to the same array) ensures full compatibility:
  ```json
  {
    "ok": true,
    "data": {
      "items": [
        {
          "id": "dev_9876543210fedcba9876543210fedcba",
          "deviceId": "dev_9876543210fedcba9876543210fedcba",
          "machineId": "mch_0123456789abcdef0123456789abcdef",
          "name": "Alice-MacBook-Pro",
          "hostname": "Alice-MacBook-Pro.local",
          "alias": "Office Mac",
          "platform": "darwin",
          "os": "darwin",
          "arch": "arm64",
          "clientVersion": "0.3.19",
          "status": "online_idle",
          "state": "active",
          "online": true,
          "cloudShareEnabled": true,
          "shareCapabilities": ["conversations", "workspaces", "bots", "streams"],
          "lastSeenAtMs": 1797763800000,
          "updatedAtMs": 1797763800000,
          "revoked": false
        }
      ]
    }
  }
  ```
- **Recognized `status` / `state` Values** (matching [peer-provenance.js](../mobile/web/host/peer-provenance.js)):
  - Online: `status` in `["online_idle", "busy", "online", "active"]` (or `online: true` when not in an offline/revoked state).
  - Offline: `status` in `["offline", "paired_offline"]` or `state` in `["stopped", "foreign", "broken", "orphaned", "unpaired", "signed-out"]`.
  - Revoked: `revoked: true`, `status: "revoked"`, or `state: "tombstone"`.

### 3.7 Toggle Device Cloud Sharing — `PUT /api/v1/spaces/:spaceId/devices/:deviceId/cloud-share`

Persists per-machine Cloud Share toggle state, validates ownership, records an audit event, and enforces `0 ms` eviction on disable.

**Request Body**:
```json
{
  "enabled": true,
  "machineId": "mch_0123456789abcdef0123456789abcdef",
  "shareCapabilities": ["conversations", "workspaces", "bots", "streams"]
}
```
- `enabled` (`boolean`, required).
- `machineId` (`string`, required when `enabled === true`; must match `^mch_[0-9a-f]{32}$`).
- `shareCapabilities` (`string[]`, optional; deduplicated non-empty strings, default `["conversations", "workspaces", "bots", "streams"]`).

**Server Authorization and Validation**:
1. Verify `spaceId` equals the caller's verified `accountHubSpaceId` (`kind === "personal" && ownerUserId === caller.userId`); otherwise return `403` (`CLOUD_SHARE_SPACE_MISMATCH` or `FORBIDDEN`).
2. Verify `deviceId` belongs to `caller.userId` and is not revoked/tombstoned (`404 DEVICE_NOT_FOUND` / `403 DEVICE_REVOKED`).
3. Validate `machineId` against `^mch_[0-9a-f]{32}$` when provided (`400 VALIDATION_ERROR`).

**Side Effects**:
- Persist `{ cloudShareEnabled: enabled, machineId, shareCapabilities, updatedAtMs }` on the device record and emit an audit log entry.
- Broadcast `devices.updated` to all active peer sessions (Desktop + Mobile WS) of `caller.userId`.
- **When `enabled === false`**: execute **`0 ms` immediate eviction** — purge the machine's ephemeral RAM catalog immediately, synthesize `stream.cancel` for all active downstream streams pointing at that machine, terminate downstream streams with `peer/offline`, and fan out removals (`workspace/follow` `remove`, `$events` `api-session/removed`, `/dsh-bots/events` `bots:changed`). Never modify `cloud-sandbox` assets.

**Response (`200 OK`)**:
```json
{
  "ok": true,
  "data": {
    "deviceId": "dev_9876543210fedcba9876543210fedcba",
    "spaceId": "spc_personal_01",
    "machineId": "mch_0123456789abcdef0123456789abcdef",
    "enabled": true,
    "cloudShareEnabled": true,
    "shareCapabilities": ["conversations", "workspaces", "bots", "streams"],
    "updatedAtMs": 1797763800000
  }
}
```

### 3.8 Revoke Device — `POST /api/v1/devices/:deviceId/revoke`

- **Request Body**: `{ "reason": "revoked" }` (or `"second-factor"`, or `{}`).
- **Server Side Effects**:
  1. Mark device permanently revoked (`tombstone`).
  2. Immediately close any active tunnel for `deviceId` with WebSocket close code **`4003`** and reason `"DEVICE_REVOKED"` (include `"second-factor"` in the close reason string when `reason === "second-factor"`).
  3. Immediately purge the machine's RAM catalog (`0 ms`) and fail all active peer streams.
  4. Broadcast `devices.updated` with `{ "action": "revoked", "revoked": true, "deviceId": "...", "updatedAtMs": ... }` to all remaining user sessions.
  5. Reject all future `/unseal` and tunnel handshakes from this device (`DEVICE_REVOKED` / `DEVICE_TOMBSTONED`).

### 3.9 Plane B — Mode A Credentials REST

All Mode A credential endpoints are authenticated with `Authorization: Bearer <accessToken>`.

#### 3.9.1 List Credential Metadata — `GET /api/v1/credentials[?spaceId=<spaceId>]`

- **CRITICAL SECURITY INVARIANT**: This endpoint **MUST NEVER** return plaintext `apiKey`, `env` values, `refreshToken`, or `clientSecret`.
- **Response (`200 OK`)**:
  ```json
  {
    "ok": true,
    "data": {
      "items": [
        {
          "id": "cred_01xyz",
          "scope": "personal",
          "spaceId": null,
          "provider": "openai",
          "modelPattern": "gpt-*",
          "authKind": "api_key",
          "label": "OpenAI (personal)",
          "status": "active",
          "maskedPreview": "sk-...9a2f",
          "envKeys": ["OPENAI_API_KEY", "CUSTOM_MCP_TOKEN"],
          "updatedAtMs": 1797763800000
        }
      ]
    }
  }
  ```
- `envKeys`: Array of **non-secret** POSIX environment variable names (`^[A-Za-z_][A-Za-z0-9_]*$`, max 128 chars each) derived from `Object.keys(secret.env)` at upload time. Clients match `envKeys` on cold start before triggering `/unseal`.

#### 3.9.2 Upsert Credential — `POST /api/v1/credentials`

- **Request Body**:
  ```json
  {
    "id": "cred_01xyz",
    "scope": "personal",
    "spaceId": null,
    "provider": "openai",
    "modelPattern": "gpt-*",
    "authKind": "api_key",
    "label": "OpenAI (personal)",
    "secret": {
      "apiKey": "sk-...",
      "env": { "CUSTOM_MCP_TOKEN": "tok_..." }
    }
  }
  ```
  - For `authKind: "oauth"`, `secret` carries `{ "refreshToken": "...", ... }`.
  - When `scope === "space"`, `spaceId` is required and caller must have write authorization in that space.
- **Server Storage Requirements**:
  - Encrypt `secret` using **per-record random 256-bit DEK + KMS/KEK envelope encryption (AES-256-GCM)** with AAD binding `(userId, scope, spaceId, credentialId)`.
  - Persist non-secret `envKeys` (validated against `^[A-Za-z_][A-Za-z0-9_]*$`) and `maskedPreview` alongside the encrypted envelope.
- **Response (`200 OK` / `201 Created`)**: Returns the non-secret `CredentialMetadata` object (same shape as an item in `GET /api/v1/credentials`).

#### 3.9.3 Delete Cloud Credential — `DELETE /api/v1/credentials/:id?revokeUpstream=false`

- Clients always pass `revokeUpstream=false` when disabling cloud credential sync ([credential-broker.js](../src/main/cloud/credential-broker.js)).
- **Mandatory Semantics**:
  1. Delete **ONLY** Wisle Cloud's encrypted record; when `revokeUpstream=false` (or omitted), **MUST NOT** call any upstream provider token revocation API.
  2. Immediately push `{ "type": "credential.revoked", "credentialId": "<id>" }` over all active device tunnels for the credential's owner (or space members for `scope: "space"`).
- **Response (`200 OK`)**: `{ "ok": true, "data": { "deleted": true, "id": "<id>", "revokedUpstream": false } }`.

#### 3.9.4 Mint Short-Lived OAuth Access Token — `POST /api/v1/credentials/:id/access-token`

- Only valid for `authKind === "oauth"`. Centralizes upstream OAuth refresh on the server to prevent multi-PC `refresh_token` rotation races.
- **Request Body**:
  ```json
  { "minTtlSec": 360 }
  ```
  - Client defaults to `minTtlSec: 360` and enforces remaining TTL strictly **`> 300_000 ms` (5 minutes)**; if remaining TTL `<= 300_000 ms`, the client throws `CREDENTIAL_TTL_TOO_SHORT`.
- **Response (`200 OK`)**:
  ```json
  {
    "ok": true,
    "data": {
      "credentialId": "cred_oauth_01",
      "provider": "anthropic",
      "accessToken": "<short-lived-access-token>",
      "tokenType": "Bearer",
      "expiresAtMs": 1797767400000,
      "expiresInSec": 3600,
      "refreshed": false
    }
  }
  ```
  - **MUST** omit `refreshToken` and `clientSecret`.

#### 3.9.5 Unseal Static API Key — `POST /api/v1/credentials/:id/unseal`

Dedicated, audited, rate-limited endpoint for Mode A `authKind === "api_key"` decryption across devices and restarts (strictly separate from `GET /api/v1/credentials`).

- **Request Body**:
  ```json
  {
    "spaceId": "spc_personal_01",
    "deviceId": "dev_9876543210fedcba9876543210fedcba"
  }
  ```
  - Both `spaceId` and `deviceId` are optional (omitted when not applicable).
- **Mandatory Server Checks**:
  1. Verify caller JWT validity and `authEpoch` freshness (`401 AUTH_EPOCH_STALE` / `UNAUTHORIZED` if stale).
  2. Verify caller owns the credential (`scope === "personal"`) or is an authorized member of `credential.spaceId` (`scope === "space"`).
  3. If `deviceId` is supplied, verify the device belongs to caller and is NOT in `tombstone`, `revoked`, `foreign`, or `stopped` state.
  4. Verify `authKind === "api_key"` (reject OAuth credentials from `/unseal` with `403 CREDENTIAL_UNSEAL_DENIED`).
  5. Enforce per-user / per-device rate limit (`429`) and write an immutable audit log record `(actorUserId, deviceId, credentialId, spaceId, outcome, ip, tsMs)`.
- **Response (`200 OK`)**:
  ```json
  {
    "ok": true,
    "data": {
      "id": "cred_01xyz",
      "provider": "openai",
      "scope": "personal",
      "spaceId": null,
      "maskedPreview": "sk-...9a2f",
      "envKeys": ["OPENAI_API_KEY", "CUSTOM_MCP_TOKEN"],
      "ttlSec": 900,
      "expiresAtMs": 1797764700000,
      "secret": {
        "apiKey": "sk-...",
        "env": {
          "CUSTOM_MCP_TOKEN": "tok_..."
        }
      }
    }
  }
  ```
  - Client bounds RAM cache TTL to `min(15 min, serverExp)` and DPAPI offline seal TTL (`cloud-synced-secrets.seal`) to `24h`, stripping any OAuth refresh fields.
  - At least one of `secret.apiKey` or non-empty `secret.env` must be present (else client throws `CREDENTIAL_INVALID`).
- **Error Code Classification (Client Fail-Closed vs Offline Seal Fallback)** ([credential-broker-helpers.js](../src/main/cloud/credential-broker-helpers.js)):
  - **Permanent denial (MUST evict RAM + wipe DPAPI offline seal immediately)**: HTTP `401`/`403`/`404`/`410` with codes `CREDENTIAL_REVOKED`, `CREDENTIAL_NOT_FOUND`, `CREDENTIAL_UNSEAL_DENIED`, `DEVICE_TOMBSTONED`, `DEVICE_REVOKED`, `DEVICE_FOREIGN`, `DEVICE_STOPPED`, `AUTH_EPOCH_STALE`, `UNAUTHORIZED`, `FORBIDDEN`.
  - **Transient outage (client may serve unexpired `<24h` DPAPI offline seal)**: HTTP `408`/`429`/`502`/`503`/`504` with codes `SERVER_UNREACHABLE`, `BAD_GATEWAY`, `SERVICE_UNAVAILABLE`, `GATEWAY_TIMEOUT`, `TIMEOUT`.

#### 3.9.6 Resolve Model Route — `POST /api/v1/model-routes/resolve`

- **Request Body**:
  ```json
  {
    "spaceId": "spc_personal_01",
    "provider": "deepseek",
    "model": "deepseek-chat",
    "blockServerFallback": false
  }
  ```
- **Response (`200 OK`)**:
  ```json
  {
    "ok": true,
    "data": {
      "source": "personal",
      "credentialId": "cred_01xyz",
      "provider": "deepseek",
      "model": "deepseek-chat"
    }
  }
  ```
  - `source` is one of `"personal" | "space" | "server_default"`. If `blockServerFallback === true`, the server should not resolve to `"server_default"` (clients also enforce `MODEL_FALLBACK_BLOCKED`).

### 3.10 Plane B — Account Profile Sync, Wallpaper Drive, and Optional E2EE Vault

#### 3.10.1 Versioned Profile Domains — `GET` and `PUT /api/v1/spaces/:spaceId/account-profile/:domain`

- **Path Constraints**:
  - `:spaceId` **MUST** equal the caller's verified `accountHubSpaceId` (`kind === "personal" && ownerUserId === caller.userId`); reject Team Spaces with `403 FORBIDDEN`.
  - `:domain` **MUST** match `^[a-z][a-z0-9_-]{0,63}$` ([cloud-api.js](../src/main/cloud/cloud-api.js)).
  - Standard companion domains: `settings`, `keybindings`, `skills`, `plugins`, `mcp`, `routing`.
- **`GET /api/v1/spaces/:spaceId/account-profile/:domain`**:
  - Returns `200 OK` with HTTP `ETag` header (and/or `data.etag`), or `404 NOT_FOUND` when never written yet:
    ```json
    {
      "ok": true,
      "data": {
        "domain": "settings",
        "etag": "\"v12-9a3f...\"",
        "updatedAtMs": 1797763800000,
        "schemaVersion": 1,
        "payload": {
          "theme": "whale-light",
          "removedKey": null
        }
      }
    }
    ```
- **`PUT /api/v1/spaces/:spaceId/account-profile/:domain`**:
  - Optional Concurrency Header: `If-Match: <expectedEtag>`.
  - **Explicit `null` Tombstone Preservation**: Server **MUST** store and return explicit `null` property values verbatim (do NOT strip `null` keys during JSON serialization or DB merge); clients use explicit `null` values as cross-device deletion/unbinding tombstones.
  - **Concurrency Conflict (`412 Precondition Failed`)**: When `If-Match` does not match the current stored ETag, return HTTP `412` with the current `ETag` header and/or `error.details.currentEtag`:
    ```json
    {
      "ok": false,
      "error": {
        "code": "ETAG_CONFLICT",
        "message": "Account profile ETag precondition failed",
        "details": { "currentEtag": "\"v13-bc10...\"" }
      }
    }
    ```
  - **Success (`200 OK`)**: Return new `ETag` header and updated `{ domain, etag, updatedAtMs, schemaVersion, payload }`.
  - **Recommended Quota**: Cap per-domain JSON body size (e.g., `2 MiB` for `skills`, `512 KiB` for `settings`/`keybindings`/`plugins`/`mcp`/`routing`).

#### 3.10.2 Wallpaper Blob Offloading (Existing Space Drive API)

Custom user wallpaper images are offloaded out of `account-profile/settings` onto the existing Space Drive endpoints pinned strictly to `accountHubSpaceId` ([space-drive-sync.js](../src/main/cloud/space-drive-sync.js)):

- `GET /api/v1/spaces/:hubSpaceId/drive/manifest[?prefix=<posixPrefix>]`
  - Returns `ETag` header and `{ entries: [{ path, sha256, size, etag }], etag, manifestSha256 }`.
- `PUT /api/v1/spaces/:hubSpaceId/drive/artifacts/<artifactPath>`
  - Headers: `Content-Type: application/octet-stream`, `X-Content-SHA256: <64-hex>`, `X-Chunk-SHA256: <64-hex>`, optional `If-Match: <etag>`, optional `Content-Range: bytes <start>-<end>/<total>` (`256 KiB` chunks).
  - Returns `200`/`201` with `ETag`, or `412 Precondition Failed` (`DRIVE_ETAG_CONFLICT` with `ETag` / `currentEtag`).
- `GET /api/v1/spaces/:hubSpaceId/drive/artifacts/<artifactPath>`
  - Supports `Range: bytes=<offset>-` resumable download returning `206 Partial Content` + `Content-Range: bytes <start>-<end>/<total>`.

#### 3.10.3 Optional Mode B Zero-Knowledge E2EE Vault — `GET` / `PUT /api/v1/spaces/:hubSpaceId/e2ee-vault`

Opaque ciphertext store for optional Mode B desktop BYOK users (server has zero decryption capability; strictly pinned to `accountHubSpaceId`, ETag CAS identical to `account-profile`):

- `GET /api/v1/spaces/:hubSpaceId/e2ee-vault` -> `200 OK` (with `ETag`) or `404 NOT_FOUND`.
- `PUT /api/v1/spaces/:hubSpaceId/e2ee-vault` (with optional `If-Match: <etag>`) -> `200 OK` (with new `ETag`) or `412 Precondition Failed` (`ETAG_CONFLICT`).
- **Opaque Envelope Shape** (server validates schema/size bounds only, never inspects plaintext):
  ```json
  {
    "version": 1,
    "kdf": { "algorithm": "argon2id", "saltB64": "...", "memoryKiB": 65536, "iterations": 3, "parallelism": 1 },
    "cipher": "aes-256-gcm",
    "ivB64": "...",
    "ciphertextB64": "...",
    "tagB64": "...",
    "aad": "wisle-e2ee-vault-v1",
    "prfExtension": null,
    "updatedAtMs": 1797763800000
  }
  ```

---

## 4. Outbound Device Tunnel WSS Contract

**Endpoint**: `wss://<origin>/api/v1/devices/tunnel` (or `ws://` for local loopback/private dev origins).

Desktop opens a dedicated persistent tunnel partition for `accountHubSpaceId` (independent of any `activeSpaceId` Team Space tunnel partition).

### 4.1 Upgrade Headers and Handshake

**HTTP Upgrade Request Headers** ([tunnel-client.js](../src/main/cloud/tunnel-client.js)):
```http
X-Wisle-Device-Id: <deviceId>
Authorization: Device <deviceSecret>
X-Wisle-Client-Version: <semver>
X-Wisle-Protocol-Version: 1.0
X-Wisle-Space-Id: <spaceId>
```

Client configures TCP keepalive at `15_000 ms` and HTTP upgrade handshake timeout at `10_000 ms`.

**Step 1 — Client sends `device.hello` immediately on WebSocket `open`**:
```json
{
  "type": "device.hello",
  "deviceId": "dev_9876543210fedcba9876543210fedcba",
  "deviceSecret": "<deviceSecret>",
  "clientVersion": "0.3.19",
  "protocolVersion": "1.0",
  "trustMode": "enforce",
  "sealIntact": true,
  "capabilities": ["worktree", "handoff", "dev-loop", "ports", "fs", "subprocess"]
}
```

**Step 2 — Server replies within `10_000 ms` (`helloAckTimeoutMs`)**:
- **Success (`device.hello_ack`)**:
  ```json
  {
    "type": "device.hello_ack",
    "deviceId": "dev_9876543210fedcba9876543210fedcba",
    "spaceId": "spc_personal_01",
    "protocolVersion": "1.0",
    "userProfileUpdatedAtMs": 1797763800000
  }
  ```
- **Failure (`device.hello_error`)**:
  ```json
  {
    "type": "device.hello_error",
    "code": "DEVICE_REVOKED",
    "message": "Device has been revoked",
    "minClientVersion": "0.4.0"
  }
  ```
  - Server **MUST** wait until `device.hello_ack` has been sent before dispatching any `rpc.request` or `stream.open` (client rejects earlier RPCs with `TUNNEL_NOT_READY`).
  - Immediately after receiving `device.hello_ack`, the client automatically transmits `device.account_remote` (if enabled), `device.cloud_share` (if configured), and `share.catalog_sync`.

### 4.2 WebSocket Close Codes and Terminal Classification

Verified against [tunnel-protocol.js](../src/main/cloud/tunnel-protocol.js):

| Close Code | `device.hello_error.code` | Client Classification | Client Behavior |
|---|---|---|---|
| `4003` | `DEVICE_REVOKED` | **Immediate `tombstone`** (`second-factor` if reason mentions `second-factor`/`second_factor`, else `revoked`) | Halts reconnect permanently, wipes offline credential cache, revokes Owner Live-Share Run Grant |
| `4009` | `DEVICE_VERSION_TOO_OLD` | **Immediate `stopped`** (`update-required`; parses SemVer `X.Y.Z` from reason or `minClientVersion`) | Halts reconnect permanently, wipes offline credential cache |
| `4004` | `DEVICE_NOT_FOUND` | **`orphaned`** (immediate on `device.hello_error`, or after 2 consecutive closes) | Halts reconnect; allows read-only Account Hub browsing if user JWT remains valid |
| `4001` | `UNAUTHORIZED` | **`broken`** (immediate on `device.hello_error`, or after 2 consecutive closes) | Halts reconnect; allows read-only Account Hub browsing if user JWT remains valid |
| `4008` | `SESSION_REPLACED` | **Non-terminal transient** | Reconnects with exponential backoff starting at `2_000 ms` + up to 35% jitter (normal backoff starts at `1_000 ms` + 15% jitter, max `30_000 ms`) |

### 4.3 Heartbeat, `OFFLINE_GRACE_MS = 10_000`, and 0ms Immediate Eviction

| Mechanism | Timing / Trigger | Required Server Behavior |
|---|---|---|
| **Server Heartbeat** | Every **`15 s`** ping, **`5 s`** pong deadline | Send WebSocket control Ping and/or `{ "type": "device.ping", "seq": <int>, "tsMs": <ms> }`. Client responds to `device.ping` with `{ "type": "device.pong", "seq": <int>, "tsMs": <ms>, "activeJobs": <int> }`. (Client also runs its own `45 s` idle / `10 s` pong liveness watchdog.) |
| **Unexpected Disconnect / Wi-Fi Roam / `4008`** | Socket drops without `device.going_offline`, or ping/pong times out | Enter **`OFFLINE_GRACE_MS = 10_000` (10 seconds)** grace hold: keep the machine's RAM catalog intact so short reconnects (`~2 s` on `4008`) cause **zero sidebar flicker**. If the same `machineId` does not complete `device.hello_ack` within `10_000 ms`, purge RAM catalog, fail active streams with `peer/offline`, and broadcast removals + `devices.updated`. |
| **Graceful OS Suspend (`device.going_offline`)** | Client sends `device.going_offline` on `powerMonitor.on('suspend')` (flushed within `200 ms`) | **`0 ms` grace period**: immediately purge RAM catalog, cancel/fail downstream streams with `peer/offline`, and broadcast removals + `devices.updated`. |
| **Manual Cloud Share Disable (`device.cloud_share { enabled: false }` or REST `PUT .../cloud-share`)** | User disables Cloud Share or exclusions file becomes corrupt | **`0 ms` grace period**: identical immediate RAM purge, stream teardown, and peer removal fan-out. |

**Control Frames (Client -> Server)**:

- `device.cloud_share`:
  ```json
  {
    "type": "device.cloud_share",
    "enabled": true,
    "machineId": "mch_0123456789abcdef0123456789abcdef",
    "shareCapabilities": ["conversations", "workspaces", "bots", "streams"]
  }
  ```
- `device.going_offline`:
  ```json
  {
    "type": "device.going_offline",
    "reason": "sleep",
    "tsMs": 1797763800000,
    "machineId": "mch_0123456789abcdef0123456789abcdef"
  }
  ```
- `device.trust_state`:
  ```json
  { "type": "device.trust_state", "trustMode": "enforce", "sealIntact": true }
  ```
- `device.account_remote`:
  ```json
  { "type": "device.account_remote", "enabled": true }
  ```

### 4.4 Ephemeral RAM Catalog Frames and Hard Quotas

All catalog frames below are **Client -> Server** over the `accountHubSpaceId` tunnel and stored **strictly in ephemeral process RAM** bound to the active socket.

#### Hard Per-Device RAM Quotas (Enforced by Both Client and Server)

| Quota | Hard Limit | Overflow Behavior |
|---|---|---|
| Single `share.catalog_sync` UTF-8 JSON payload | **`512 KiB` (`524_288` bytes)** | Client trims deterministically (`sessions` tail 20% -> `bots` tail 25% -> `workspaces` tail 25%) and sets `truncated: true`. Server **MUST** reject/truncate any frame exceeding `524_288` bytes to protect Gateway RAM from OOM. |
| Workspaces per machine | **`200`** | Excess truncated; `truncated: true`. |
| Session summaries per machine | **`2_000`** | Sorted by `updatedAtMs` descending; slimmed to metadata/projections only (**zero message bodies, files, or attachments**). |
| Bots per machine | **`200`** | Compact summaries only (no files/memory/transcripts). |

#### Frame 1 — `share.catalog_sync` (Full Snapshot on Connect / Re-enable / Exclusion Reset)

```json
{
  "type": "share.catalog_sync",
  "machineId": "mch_0123456789abcdef0123456789abcdef",
  "deviceId": "dev_9876543210fedcba9876543210fedcba",
  "hostName": "Alice-MacBook-Pro",
  "platform": "darwin",
  "scratchCwd": "/Users/alice/.dsh/scratch",
  "generatedAtMs": 1797763800000,
  "truncated": false,
  "workspaces": [
    {
      "workspaceId": "ws_01",
      "title": "wisle",
      "path": "/Users/alice/code/wisle",
      "sessionIds": ["ses_01"],
      "shareSource": "live-peer",
      "originMachineId": "mch_0123456789abcdef0123456789abcdef",
      "originDeviceId": "dev_9876543210fedcba9876543210fedcba",
      "originHostName": "Alice-MacBook-Pro",
      "originPlatform": "darwin"
    }
  ],
  "sessions": [
    {
      "sessionId": "ses_01",
      "workspaceId": "ws_01",
      "cwd": "/Users/alice/code/wisle",
      "updatedAtMs": 1797763795000,
      "projections": {
        "values": {
          "title": "Fix cloud routing",
          "sessionListMetadata": { "status": "idle" }
        }
      },
      "shareSource": "live-peer",
      "originMachineId": "mch_0123456789abcdef0123456789abcdef",
      "originDeviceId": "dev_9876543210fedcba9876543210fedcba",
      "originHostName": "Alice-MacBook-Pro",
      "originPlatform": "darwin"
    },
    {
      "sessionId": "ses_scratch_02",
      "workspaceId": "",
      "cwd": "/Users/alice/.dsh/scratch",
      "isScratch": true,
      "scratchCwd": "/Users/alice/.dsh/scratch",
      "updatedAtMs": 1797763700000,
      "shareSource": "live-peer",
      "originMachineId": "mch_0123456789abcdef0123456789abcdef",
      "originDeviceId": "dev_9876543210fedcba9876543210fedcba",
      "originHostName": "Alice-MacBook-Pro",
      "originPlatform": "darwin"
    }
  ],
  "bots": [
    {
      "id": "bot_dev",
      "botId": "bot_dev",
      "name": "Dev Bot",
      "role": "engineer",
      "status": "idle",
      "paused": false,
      "homePath": "/Users/alice/.dsh/bots/bot_dev",
      "hostKind": "device-shared",
      "shareSource": "live-peer",
      "originMachineId": "mch_0123456789abcdef0123456789abcdef",
      "originDeviceId": "dev_9876543210fedcba9876543210fedcba",
      "originHostName": "Alice-MacBook-Pro",
      "originPlatform": "darwin"
    }
  ],
  "pinnedSessionIds": ["ses_01"],
  "archivedSessionIds": []
}
```

- **Gateway Action**: Atomically replace `<machineId>`'s RAM catalog (verifying `machineId` matches the socket's registered `machineId` and `cloudShareEnabled === true`), enforce quotas, and fan out updates to subscribed peer Desktop (`workspace/follow`, `$events`, `/dsh-bots/events`) and Mobile WS clients (`dshd.host.mux.frame`, `dshBots.events.frame`, `devices.updated`).

#### Frame 2 — `share.catalog_delta` (300 ms Debounced Incremental Update)

```json
{
  "type": "share.catalog_delta",
  "machineId": "mch_0123456789abcdef0123456789abcdef",
  "deviceId": "dev_9876543210fedcba9876543210fedcba",
  "hostName": "Alice-MacBook-Pro",
  "platform": "darwin",
  "tsMs": 1797763801200,
  "workspacesUpsert": [],
  "workspacesRemove": ["ws_old"],
  "sessionsUpsert": [],
  "sessionsRemove": ["ses_deleted"],
  "botsChanged": true
}
```

- **Gateway Action**: Merge upserts/removals into `<machineId>`'s RAM catalog while continuing to enforce the `200 / 2_000 / 200` and `512 KiB` caps. Fan out incremental updates to peers. If `botsChanged: true`, emit `bots:changed` to peer `/dsh-bots/events` SSE and Mobile `dshBots.events.frame` subscribers (peers refresh via `bots.list` or updated RAM summary).

#### Frame 3 — `share.evict` (`<100 ms` Immediate Exclusion Eviction)

Emitted immediately when the source user marks a workspace, session, or bot as local-only ("设为仅本地"):

```json
{
  "type": "share.evict",
  "machineId": "mch_0123456789abcdef0123456789abcdef",
  "workspaceIds": ["ws_secret_01"],
  "sessionIds": ["ses_secret_01", "ses_child_02"],
  "botIds": ["bot_private_01"]
}
```

- **Gateway Action** (target latency `<100 ms`):
  1. Immediately delete all matching workspace, session, and bot entries from `<machineId>`'s RAM catalog (and strip evicted `sessionIds` from `pinnedSessionIds`, `archivedSessionIds`, and `workspaces[].sessionIds`).
  2. Immediately cancel/error any active peer streams referencing evicted `sessionIds` (`EXCLUDED_LOCAL_ONLY`).
  3. Broadcast `workspace/follow` (`type: "remove"`), `$events` (`api-session/removed`), and `/dsh-bots/events` (`bots:changed`) to all connected peers.

#### Frame 4 — `bot.events_changed` (Filtered Real-Time Bot Event Relay)

Emitted by the source's single loopback `GET /dsh-bots/events?client=external` SSE consumer after filtering out local-only excluded bots:

```json
{
  "type": "bot.events_changed",
  "machineId": "mch_0123456789abcdef0123456789abcdef",
  "event": {
    "type": "bots:changed",
    "botId": "bot_dev",
    "ts": 1797763802000
  }
}
```

- **Gateway Action**: Re-prefix `botId` / `botIds[]` / `groupId` / `itemUid` inside `event` with `peer~<machineId>~`, attach `originMachineId`, and fan out to:
  - Desktop `GET /spaces/:hubSpaceId/dsh-bots/events` SSE subscribers (`event: bots:changed`).
  - Mobile `/mobile/v2/ws` subscribers registered via `dshBots.events.subscribe` (`type: "dshBots.events.frame"` or `"bot.events_changed"`).

### 4.5 Stream Multiplexing and Leak Prevention

On-demand and standing logical streams share the single Account Hub WSS tunnel using 5 frame types ([tunnel-protocol.js](../src/main/cloud/tunnel-protocol.js), [cloud-share-streams.js](../src/main/cloud/cloud-share-streams.js)).

**Allowed Stream Endpoints** (source rejects all others with `STREAM_ENDPOINT_FORBIDDEN`):
- `session/follow` (on-demand ONLY when a peer has the conversation tab open; source applies `80 ms` `createChunkCoalescer` to `assistant/chunk` events and flushes immediately before any non-chunk or approval frame)
- `$events` (standing approval/session lifecycle events; source filters excluded sessions)
- `/dsh-bots/events` (filtered bot event subscription)
- `workspace/follow`
- `session/control`
- `sessionStatus/follow`

#### Stream Frame Schemas

1. **`stream.open` (Server -> Source Client)**:
   ```json
   {
     "type": "stream.open",
     "streamId": "str_01abc",
     "endpoint": "session/follow",
     "payload": {
       "args": {
         "request": { "address": { "sessionId": "ses_01" } }
       }
     }
   }
   ```
   - Server strips `peer~<machineId>~` from `sessionId` inside `payload` before sending to the source client.
   - Source client also accepts `params` as a shorthand for `{ args: params }`.
2. **`stream.item` (Source Client -> Server)**:
   ```json
   {
     "type": "stream.item",
     "streamId": "str_01abc",
     "seq": 42,
     "value": { "type": "event", "event": { "type": "assistant/chunk", "delta": "Hello" } }
   }
   ```
3. **`stream.end` (Source Client -> Server)**:
   ```json
   { "type": "stream.end", "streamId": "str_01abc", "reason": "upstream-end" }
   ```
4. **`stream.error` (Source Client -> Server)**:
   ```json
   {
     "type": "stream.error",
     "streamId": "str_01abc",
     "error": {
       "code": "BACKPRESSURE_OVERFLOW",
       "message": "Tunnel outbox exceeded 1048576 bytes",
       "details": {}
     }
   }
   ```
   - Source-emitted stream error codes: `CLOUD_SHARE_DISABLED`, `STREAM_ENDPOINT_FORBIDDEN`, `STREAM_LIMIT_EXCEEDED`, `STREAM_OPEN_FAILED`, `VALIDATION_ERROR`, `EXCLUDED_LOCAL_ONLY`, `BACKPRESSURE_OVERFLOW`, `peer/offline`, `STREAM_ERROR`.
5. **`stream.cancel` (Server -> Source Client)**:
   ```json
   { "type": "stream.cancel", "streamId": "str_01abc", "reason": "downstream-closed" }
   ```

#### Mandatory Gateway Stream Leak Prevention and Backpressure Rules

1. **`downstreamSocket -> Set<streamId>` Tracking**:
   - The Gateway **MUST** maintain a `downstreamSocket -> Set<streamId>` map for every Desktop `/spaces/:hubSpaceId/api/remote.mux` WS, Desktop `/dsh-bots/events` SSE, and Mobile `/mobile/v2/ws` subscriber.
   - Whenever a downstream socket closes, errors, times out, or switches spaces, the Gateway **MUST** immediately synthesize and send `stream.cancel` upstream to the source PC for every `streamId` in that socket's set (unless shared by another live downstream subscriber).
2. **Orphan Stream Sweeper**:
   - Run a periodic sweeper (e.g., every `30 s`) that reconciles active upstream `streamId`s against live downstream subscribers and sends `stream.cancel { reason: "orphan-reaped" }` for any orphaned stream.
3. **Concurrency and Outbox Caps**:
   - Source enforces **`MAX_CONCURRENT_STREAMS = 32`** per tunnel (`STREAM_LIMIT_EXCEEDED`) and **`MAX_STREAM_OUTBOX_BYTES = 1 MiB` (`1_048_576` bytes)** (`BACKPRESSURE_OVERFLOW`).
   - The Gateway **SHOULD** mirror both caps per downstream/upstream tunnel and actively cancel slow-consumer streams (`BACKPRESSURE_OVERFLOW`) rather than buffering unbounded memory.

### 4.6 Inbound `rpc.request` and `rpc.response` Contract

#### Envelopes

- **`rpc.request` (Server -> Source Client)**:
  ```json
  {
    "type": "rpc.request",
    "rpcId": "rpc_01xyz",
    "method": "host.session.prompt",
    "params": {
      "sessionId": "ses_01",
      "clientRequestId": "creq_9f8e7d",
      "text": "Run the unit tests",
      "permissionPreset": "workspace-write"
    },
    "spaceId": "spc_personal_01",
    "deviceId": "dev_9876543210fedcba9876543210fedcba",
    "actorUserId": "usr_01abc",
    "permissionTier": "run"
  }
  ```
- **`rpc.response` (Source Client -> Server)**:
  ```json
  { "type": "rpc.response", "rpcId": "rpc_01xyz", "ok": true, "result": { } }
  ```
  or on failure:
  ```json
  {
    "type": "rpc.response",
    "rpcId": "rpc_01xyz",
    "ok": false,
    "error": { "code": "EXCLUDED_LOCAL_ONLY", "message": "Session is excluded (local-only)", "retryable": false }
  }
  ```

#### Mandatory Server Injection and Client Gates

1. **Authoritative Server Injection**: The Gateway **MUST** inject the JWT-authenticated `actorUserId`, bound `spaceId`, and `deviceId` on every `rpc.request` (never trusting client-supplied identity fields).
2. **Client-Side Triple Gate**: For all `host.*` cloud-share RPCs, the source PC enforces fail-closed:
   - `cloudShareEnabled === true` (and `cloud-share-exclusions.json` not corrupt) -> else `CLOUD_SHARE_DISABLED` / `EXCLUDED_LOCAL_ONLY`
   - `tunnelSpaceId === accountHubSpaceId` -> else `CLOUD_SHARE_SPACE_MISMATCH`
   - `actorUserId === activeSession.userId` -> else `CLOUD_SHARE_ACTOR_MISMATCH`
3. **In-Flight Concurrency Cap**: Client enforces `maxInFlightRpcs = 32` per tunnel (`TUNNEL_BACKPRESSURE`).
4. **Tier Classification & Owner Live-Share Run Grant** ([trust-policy.js](../src/main/cloud/trust-policy.js)):
   - Claiming a lower `permissionTier` than a method's canonical tier is rejected with `DEVICE_TRUST_DENIED` (`reason: "tier-mismatch"`).
   - Under default `enforce` mode, `read-only` methods execute with zero native prompt; the 5 live-share `run` methods (`host.session.create`, `host.session.prompt`, `host.session.cancel`, `host.events.result`, `host.dshBots.mutate`) are authorized unattended via the DPAPI-sealed **Same-Account Owner Live-Share Run Grant** (which NEVER authorizes `fs.write`, `fs.delete`, `subprocess.exec`, `pty.*`, `git.commit`, or `computer-use`).

#### Complete Cloud Share RPC Method Catalog

##### A. Conversations (`host.session.*`)

| Method | Tier | Key `params` | Response Contract and Notes |
|---|---|---|---|
| `host.session.page` | `read-only` | `{ sessionId, address?, cursor?, limit?, ... }` | Forwards to local Harness `session/page` (`wireMode: "harness"`). Recursively verifies `parentSessionId` ancestry against exclusions. |
| `host.session.projections` | `read-only` | `{ sessionId }` | Forwards to local Harness `session.projections` (`wireMode: "harness"`). |
| `host.session.catalog` | `read-only` | `{ sessionId? }` | Returns `{ models, permissionPresets, remotePermissionPresetCap: "workspace-write" }` with unsafe presets stripped (`REMOTE_SAFE_PERMISSION_PRESETS`: `default`, `read-only`, `ask`, `plan`, `workspace-write`, `supervised`, `safe`). |
| `host.session.create` | `run` | `{ workspaceId?, cwd?, permissionPreset?, ... }` | Validates workspace/cwd exclusions + workspace authority; caps unsafe presets to `"workspace-write"`. Returns Harness session object + `{ remotePermissionPresetCap: "workspace-write", permissionPresetCapped?: true }`. |
| `host.session.prompt` | `run` | `{ sessionId, clientRequestId, ... }` | **`clientRequestId` is REQUIRED** (`VALIDATION_ERROR` if absent). Source deduplicates by `sessionId:clientRequestId` for `120_000 ms` (max `512` entries) and caps permission preset to `"workspace-write"`. Returns `{ ...harnessVal, accepted: true, deduplicated: boolean, clientRequestId, sessionId, remotePermissionPresetCap: "workspace-write", permissionPresetCapped?: true, turn_ack: { accepted: true, clientRequestId, sessionId, receivedAtMs } }`. |
| `host.session.cancel` | `run` | `{ sessionId }` | Cancels active turn on source PC. |

##### B. Workspaces and Files (`host.workspaceFiles.*` and upgraded `fs.*`)

| Method | Tier | Key `params` | Response Contract and Notes |
|---|---|---|---|
| `host.workspaceFiles.list` | `read-only` | `{ workspaceFileScopeId? \| sessionId?, path?, cursor?, limit? }` | Resolves scope fail-closed (`peer~<m>~ws~<wsId>`, `ws~<wsId>`, or `sessionId`). Default `limit: 500`, max `2000`. Cursor is base64url JSON `{"offset": N}`. Filters `.git`, symlinks, sensitive files (`.env*`, `.ssh`, `.aws`, `.gnupg`, `.kube`), and excluded subdirs. Returns `{ cwd, entries: [{ name, kind: "file" \| "directory" }], hasMore, nextCursor, totalCount }`. |
| `host.workspaceFiles.stat` | `read-only` | `{ workspaceFileScopeId? \| sessionId?, path? }` | Returns `{ path, size, isFile, isDirectory, mtimeMs }`. |
| `host.workspaceFiles.read` | `read-only` | `{ workspaceFileScopeId? \| sessionId?, path, encoding?: "utf8" \| "base64", offset?, length? }` | Full read `<= 1 MiB` (`FILE_TOO_LARGE` above `1_048_576` B) returning `{ content, encoding, size }`, OR ranged read (`offset` >= 0, `length` clamped to `1 MiB`) returning `{ content, encoding, size, offset, totalSize, eof }`. |
| `host.workspaceFiles.readImage` | `read-only` | `{ workspaceFileScopeId? \| sessionId?, path }` | Raster images only (PNG, JPEG, GIF, WebP, BMP by magic bytes; `UNSUPPORTED_MEDIA_TYPE` otherwise), max `2 MiB` (`IMAGE_MAX_BYTES`). Returns `{ absolutePath, bytes, mediaType, data: "<base64>" }`. |
| `host.workspaceFiles.changes` | `read-only` | `{ workspaceFileScopeId? \| sessionId? }` | No WAN `fs.watch`. Returns `{ kind: "ready", watchSupported: false, code: "workspace-file/watch-unsupported" }`. |
| `fs.list` / `folder_browse` | `read-only` | `{ cwd?, relativePath?, cursor?, limit? }` | Same cursor-paginated response and secret/exclusion filters as `host.workspaceFiles.list`. |
| `fs.stat`, `fs.read`, `fs.readImage` | `read-only` | `{ cwd, relativePath, ... }` | Same ranged read (`<= 1 MiB`), image (`<= 2 MiB`), and secret-file barrier semantics. |

##### C. Whale Bots (`host.dshBots.read` and `host.dshBots.mutate`)

Both methods accept `params: { method: "<botMethod>", params: { ... } }` ([cloud-share-dispatch.js](../src/main/cloud/cloud-share-dispatch.js), [dshd-host-rpc-spec.js](../src/shared/dshd-host-rpc-spec.js)).

- **`host.dshBots.read` (`read-only` tier, 44 allowlisted methods)**:
  `bots.list`, `bots.get`, `bots.roster`, `bots.chats`, `bots.chats.own`, `bots.chats.search`, `bots.chatTree`, `bots.activity`, `bots.avatar.read`, `bots.soul.read`, `bots.files.list`, `bots.files.read`, `bots.memory.list`, `bots.memory.read`, `bots.memory.search`, `bots.memory.teamRead`, `bots.memory.team.read`, `bots.items.list`, `bots.items.detail`, `bots.items.show`, `bots.items.owner.list`, `bots.items.owner.show`, `bots.work.list`, `bots.work.diff`, `bots.upNext.list`, `bots.request.outcome`, `bots.models`, `bots.automations.list`, `bots.groups.list`, `bots.groups.read`, `bots.groups.messages`, `bots.groups.items`, `bots.budget.get`, `bots.budget.usage`, `bots.decisions.read`, `bots.prompt.inspect`, `bots.prompt.diff`, `bots.tools.list`, `bots.tools.details`, `bots.tools.problems`, `bots.connectors`, `bots.connectors.list`, `bots.access.list`, `bots.permissions.resolved`.
- **`host.dshBots.mutate` (`run` tier, 37 allowlisted methods)**:
  `bots.chat.open`, `bots.chat.reset`, `bots.chats.seen`, `bots.chats.unseen`, `bots.upNext.seen`, `bots.upNext.unseen`, `bots.session.start`, `bots.files.write`, `bots.soul.write`, `bots.memory.add`, `bots.memory.edit`, `bots.memory.teamWrite`, `bots.memory.team.write`, `bots.items.owner.opened`, `bots.items.ownerComment`, `bots.items.ownerStatus`, `bots.items.ownerSnooze`, `bots.items.ownerReassign`, `bots.items.owner.comment`, `bots.items.owner.status`, `bots.items.owner.snooze`, `bots.items.owner.reassign`, `bots.items.owner.review`, `bots.groups.send`, `bots.groups.stop`, `bots.groups.approvePlan`, `bots.groups.newThread`, `bots.groups.create`, `bots.groups.rename`, `bots.automations.create`, `bots.automations.update`, `bots.automations.delete`, `bots.automations.runNow`, `bots.automations.cancelWait`, `bots.access.decide`, `bots.update`, `bots.work.stop`.
- **Permanently Blocked Admin Methods (`DSH_BOTS_METHOD_FORBIDDEN`)**:
  `bots.delete`, `bots.settings.set`, `bots.settings.update`, `bots.connectors.update` (source-local only; Gateway should also reject these on peer targets).
- **Gateway Routing Note**: When a peer calls `POST /spaces/:hubSpaceId/dsh-bots/rpc` or Mobile `dshBots.rpc` targeting a `peer~<machineId>~` entity, the Gateway classifies `<botMethod>` into `host.dshBots.read` vs `host.dshBots.mutate` before issuing `rpc.request` to the source tunnel.

##### D. Live Search Fan-Out (`session/search`)

Because conversation bodies are never stored in Gateway RAM, full-text `session/search` on `accountHubSpaceId` MUST be fanned out in parallel:

- Run `Promise.allSettled` across `cloud-sandbox` (if present) and all online shared peer tunnels with a **per-device hard timeout of `1_500–2_000 ms`**.
- Re-prefix peer hit `sessionId` / `workspaceId` with `peer~<machineId>~` and attach provenance fields.
- If one or more peers time out, return all fast hits immediately plus:
  ```json
  {
    "items": [ ],
    "partial": true,
    "timedOutDevices": ["mch_0123456789abcdef0123456789abcdef"]
  }
  ```

##### E. Remote Approval Bridge (`host.events.result` / `$events/result`)

- When a source PC emits a `$events` `waterfall` frame (`approval/request`, `user-questions/request`) on a peer-opened session, the Gateway prefixes `eventId` with `peer~<machineId>~` and relays it to the peer's `$events` stream.
- When the peer posts `$events/result` carrying `eventId: "peer~<machineId>~<rawEventId>"`, the Gateway strips `peer~<machineId>~`, verifies same-account ownership, and issues an inbound tunnel `rpc.request` with `method: "host.events.result"` (`run` tier, allowlisted in `OWNER_LIVE_SHARE_RUN_METHODS`, gated by the client-side triple gate + session exclusion check) to `<machineId>`.
- **Tunnel `rpc.request` (`host.events.result`)**:
  ```json
  {
    "type": "rpc.request",
    "rpcId": "rpc_evt_01",
    "method": "host.events.result",
    "params": {
      "eventId": "ev_01abc",
      "sessionId": "ses_01",
      "clientId": "mux_cli_1",
      "outcome": { "kind": "result", "value": "allowed-once" },
      "action": "allow-once",
      "peerMachineId": "mch_peer..."
    },
    "spaceId": "spc_personal_01",
    "deviceId": "dev_9876543210fedcba9876543210fedcba",
    "actorUserId": "usr_01abc",
    "permissionTier": "run"
  }
  ```
  - Accepts both flat `params` (`{ eventId, outcome, sessionId?, agentId?, clientId?, action?, peerMachineId? }`) and wrapped Harness `{ args: { eventId, outcome, clientId?, sessionId?, ... } }`.
  - `eventId` (non-empty string) and `outcome` (plain Harness `$events/result` outcome object, e.g. `{ kind: "result", value: "allowed-once" | "rejected" | { answers: [...] } }` or `{ kind: "rejected", error: { ... } }`) are REQUIRED (`VALIDATION_ERROR` otherwise).
  - Source resolves the owning session from the tracked pending approval (and/or `sessionId`/`agentId`) and fails closed with `EXCLUDED_LOCAL_ONLY` if the session or any `parentSessionId` ancestor is excluded, if `sessionId` conflicts with the tracked pending approval, or if exclusions are active and the session cannot be verified.
  - On pass, source calls `cloudShareBridge.forwardRemoteApprovalDecision(...)`, which authoritatively resolves its local Harness `$events` `clientId` (from the tracked pending approval or local loopback mux, ignoring any foreign Gateway/peer-supplied `clientId` such as `gw_mux_...`), posts `/api/$events/result` to local Harness, and invokes `notifyRemoteApprovalSettled` to dismiss duplicate local popups / 15s IM escalation.
- If the peer disconnects before settling an active approval, the Gateway's synthesized `stream.cancel` triggers fail-closed `rejected` on the source PC.

### 4.7 Server-to-Device Push Control Frames

| Frame `type` | Payload Fields | Client Action |
|---|---|---|
| `account.profile_updated` | `{ type, userId?, user?: CloudUserSummary, updatedAtMs?: number }` | Refreshes cached user display name/avatar |
| `account.subscription_updated` | `{ type, userId?, updatedAtMs?: number }` | Invalidates cached billing/subscription state |
| `credential.revoked` | `{ type, credentialId?: string, id?: string }` | Evicts OAuth token cache, RAM unsealed API keys, catalog cache, and wipes `cloud-synced-secrets.seal` (empty/omitted ID evicts **all** cached credentials) |
| `device.account_remote_revoked` | `{ type, deviceId?, reason? }` | Tears down active `account-remote` desktop control sessions |

---

## 5. Desktop Aggregated Gateway Endpoints

Desktop mounts **two cloud spaces simultaneously** (`accountHubSpaceId` + optional `activeTeamSpaceId`) so switching Team Spaces never tears down the Account Hub tunnel or peer streams.

### 5.1 Electron Loopback Proxy Allowlist Invariant

Desktop renderer requests pass through Electron Main's loopback proxy ([cloud-proxy-security.js](../src/main/cloud/cloud-proxy-security.js)), which:
- Enforces `outerSpaceId === innerSpaceId` on all `/spaces/:spaceId/*` and `/api/v1/spaces/:spaceId/*` paths.
- Strips `cookie`, `authorization`, `origin`, `referer`, `x-wisle-internal-token`, `x-wisle-trusted-actor-id`, and `x-wisle-trusted-owner-id` from renderer requests and injects `Authorization: Bearer <accessToken>` + `X-Wisle-Space-Id: <spaceId>`.
- Exposes response headers `X-Wisle-Placement-Epoch`, `X-Wisle-Snapshot-Revision`, `X-Wisle-Target-Device-Id`, `X-Wisle-Origin-Machine-Id`.
- The Gateway **MUST** still independently verify JWT + `X-Wisle-Space-Id === :spaceId` on every request.

### 5.2 Harness Unary RPC Proxy — `POST /spaces/:spaceId/api/<endpoint>`

- **Request**: Harness JSON envelope `{ "type": "client-request", "rpcId": "...", "method": "...", "payload": { ... } }` (or `multipart/form-data` for uploads).
- **Response**: `{ "type": "server-response", "rpcId": "...", "result": { "ok": true, "value": ... } }` or `{ "type": "server-response", "rpcId": "...", "result": { "ok": false, "error": { "code": "...", "message": "...", "details": ... } } }`.
- **Account Hub Aggregation Semantics** (when `:spaceId === caller.accountHubSpaceId`):
  - `session/list` & `workspace/list`: Aggregate `cloud-sandbox` items + all online shared peers' **ephemeral RAM catalogs** in **`<20 ms`** (zero WAN fan-out). Prefix peer IDs with `peer~<machineId>~` and include provenance fields.
  - `session/search`: Parallel `Promise.allSettled` fan-out (`1_500–2_000 ms` per-device budget) returning `{ items, partial, timedOutDevices }`.
  - Direct-ID endpoints (`session/page`, `session/projections`, `session/prompt`, `session/cancel`, `session/create` targeting a peer workspace, `workspaceFiles/*`, `$events/result`): Stateless O(1) route via `peer~<machineId>~` to the corresponding source tunnel `rpc.request` (`host.session.*` / `host.workspaceFiles.*` / `host.events.result`).
  - **Source-Only Deletion Protection**: Reject `session/delete` and `workspace/delete` targeting any `peer~<machineId>~` ID with `LIVE_PEER_DELETE_SOURCE_ONLY` (matching [transport-mux.js](../src/shared/cloud-multiplexer/transport-mux.js)).

### 5.3 Harness Stream Multiplexer — `WSS /spaces/:spaceId/api/remote.mux`

- **Subprotocol**: `wisle.v1`.
- **Client -> Server Frames**: `{ "type": "open", "streamId": "...", "endpoint": "...", "payload": { ... } }`, `{ "type": "cancel", "streamId": "..." }`, `{ "type": "item", "streamId": "...", "value": ... }`, `{ "type": "end", "streamId": "..." }`.
- **Server -> Client Frames**: `{ "type": "item", "streamId": "...", "value": ... }`, `{ "type": "end", "streamId": "..." }`, `{ "type": "error", "streamId": "...", "error": { "code": "...", "message": "...", "details": ... } }`.
- **Account Hub Stream Behavior**:
  - Standing streams (`workspace/follow`, `$events`, `session/control`, `sessionStatus/follow`): Serve initial baseline from ephemeral RAM catalogs (`<20 ms`) merged with `cloud-sandbox`, then stream deltas (`upsert`/`remove`, `api-session/added`/`removed`, `waterfall`/`cancel`) as peers connect, update, evict, or go offline.
  - On-demand `session/follow` targeting `peer~<machineId>~<localSessionId>`: Open an upstream `stream.open` on `<machineId>`'s tunnel, register `streamId` in `downstreamSocket -> Set<streamId>`, relay `stream.item`/`stream.end`/`stream.error`, and synthesize upstream `stream.cancel` on client `cancel` or socket disconnect.

### 5.4 Whale Bots Proxy and SSE

- **`POST /spaces/:spaceId/dsh-bots/rpc`**:
  - Request Body: `{ "method": "<botMethod>", "params": { ... } }`.
  - Response Body: `{ "ok": true, "result": <value>, "placementEpoch"?: <int>, "snapshotRevision"?: <int> }` or `{ "ok": false, "error": { "code": "...", "message": "..." } }`.
  - Optional Headers: `X-Wisle-Placement-Epoch`, `X-Wisle-Snapshot-Revision`, `X-Wisle-Target-Device-Id`, `X-Wisle-Origin-Machine-Id`.
  - When `:spaceId === accountHubSpaceId`:
    - `bots.list` / `bots.roster`: Merge `cloud-sandbox` bots with all online shared peers' RAM bot summaries (each carrying `id: "peer~<m>~<localBotId>"`, `hostKind: "device-shared"`, and provenance fields).
    - Targeted calls with any `peer~<machineId>~` entity ID (`botId`, `groupId`, `itemUid`, `uid`, `itemId`, `reviewUid`, `automationId`, `waitId`, `workId`, `dispatchId`, `id`, `sessionId`, `chatId`, `botIds[]`, `uids[]`, `ids[]`, `items[].uid`): Strip prefix, route to `host.dshBots.read` or `host.dshBots.mutate`, and re-prefix entity IDs in `result`.
    - Permanently reject `bots.delete`, `bots.settings.set`, `bots.settings.update`, `bots.connectors.update` on peer targets (`DSH_BOTS_METHOD_FORBIDDEN`).
- **`GET /spaces/:spaceId/dsh-bots/events`**:
  - `Accept: text/event-stream`, `Cache-Control: no-store`.
  - Emits SSE events:
    - `event: ready` -> `data: {"spaceId":"...","placementEpoch":1,"snapshotRevision":1,"ts":...}`
    - `event: bots:changed` -> `data: {"type":"bots:changed","originMachineId":"mch_...","botId":"peer~mch_...~bot_dev","offlineMachineId":null,"ts":...}`
    - `event: placement:changed` -> `data: {"type":"placement:changed","placementEpoch":2,"snapshotRevision":5,"ts":...}`
  - Track SSE connection in `downstreamSocket -> Set<streamId>` to prevent upstream leaks on disconnect.

---

## 6. Mobile Gateway WebSocket Contract

Used by both Mobile Web ([cloud-client.js](../mobile/web/cloud/cloud-client.js), [cloud-frames.js](../mobile/web/cloud/cloud-frames.js), [cloud-session-sync.js](../mobile/web/cloud/cloud-session-sync.js)) and Android ([CloudGatewayClient.kt](../mobile/android/protocol/src/main/kotlin/ai/deepseek/harness/mobile/remote/CloudGatewayClient.kt)).

### 6.1 Connection URL and Authentication Handshake

- **Exact Endpoint**: `wss://<origin>/mobile/v2/ws` with optional query parameter `?spaceId=<spaceId>`.
- **STRICT SECURITY RULE**: JWTs **MUST NEVER** appear in the URL query string. If `token` or `access_token` is present in query params, the server **MUST** reject/close with `4001` and reason **`JWT_IN_QUERY_FORBIDDEN`**.
- **Supported Authentication Modes**:
  1. **Android / Native HTTP Header**: `Authorization: Bearer <accessToken>` + `X-Wisle-Client-Version: 0.4.0` on the WebSocket HTTP upgrade request.
  2. **Mobile Web Subprotocol**: `Sec-WebSocket-Protocol: wisle.v1, bearer.<accessToken>` (server selects `wisle.v1` in response header when accepting).
  3. **Mobile Web First-Frame Fallback**: If the client has not received `mobile.hello_ack` within `80 ms` (or immediately when the token contains characters outside RFC 7230 token syntax), the client sends:
     ```json
     { "type": "mobile.auth", "token": "<accessToken>", "spaceId": "spc_personal_01" }
     ```
- Upon successful authentication and space RBAC verification, the server **MUST** immediately send `mobile.hello_ack`.

### 6.2 Client-to-Server Frames

| Frame `type` | Exact JSON Payload | Expected Server Response |
|---|---|---|
| `mobile.auth` | `{ "type": "mobile.auth", "token": "<jwt>", "spaceId"?: "<spaceId>" }` | `mobile.hello_ack` (or close `4001 UNAUTHORIZED` / `4003 RBAC_SPACE_ACCESS_DENIED`) |
| `mobile.ping` | `{ "type": "mobile.ping", "seq": 1 }` (sent every `25 s` on Mobile Web, `pingInterval = 25 s` on Android) | `{ "type": "mobile.pong", "seq": 1 }` |
| `mobile.space.select` | `{ "type": "mobile.space.select", "requestId": "spc_01", "spaceId": "spc_team_99" }` | New `mobile.hello_ack` with updated `spaceId` (or error RPC response with matching `requestId`) |
| `dshd.host.rpc.request` | `{ "type": "dshd.host.rpc.request", "requestId": "rpc_01", "method": "<method>", "payload": { ... }, "spaceId"?: "<spaceId>" }` | `dshd.host.rpc.response` carrying matching `requestId` |
| `dshd.host.rpc.request` (Whale Bots) | `{ "type": "dshd.host.rpc.request", "requestId": "bot_01", "method": "dshBots.rpc", "payload": { "method": "<botMethod>", "params": { ... } }, "spaceId"?: "<spaceId>" }` | `dshd.host.rpc.response` (or `dshBots.rpc.response` / `dshd.bots.rpc.response`) carrying matching `requestId` |
| `dshd.git.rpc.request` | `{ "type": "dshd.git.rpc.request", "requestId": "git_01", "action": "<action>", "cwd": ".", "payload": { ... }, "spaceId"?: "<spaceId>" }` | `dshd.git.rpc.response` carrying matching `requestId` (`120 s` client timeout) |
| `dshd.host.mux.subscribe` | `{ "type": "dshd.host.mux.subscribe", "requestId": "mux_01", "spaceId"?: "<spaceId>" }` | Starts streaming `dshd.host.mux.frame` events for the active space (including peer RAM baselines & live updates) |
| `dshd.host.mux.unsubscribe` | `{ "type": "dshd.host.mux.unsubscribe", "requestId": "mux_02" }` | Stops mux delivery and synthesizes `stream.cancel` upstream for any peer streams held solely by this socket |
| `dshBots.events.subscribe` | `{ "type": "dshBots.events.subscribe", "requestId": "bot_sub_01", "spaceId"?: "<spaceId>" }` | Starts streaming `dshBots.events.frame` (or `bot.events_changed`) events |
| `dshBots.events.unsubscribe` | `{ "type": "dshBots.events.unsubscribe", "requestId": "bot_unsub_01", "spaceId"?: "<spaceId>" }` | Stops bot event delivery and releases upstream subscriptions |

### 6.3 Server-to-Client Frames

#### 1. `mobile.hello_ack`
```json
{
  "type": "mobile.hello_ack",
  "userId": "usr_01abc",
  "actorUserId": "usr_01abc",
  "executionOwnerId": "usr_01abc",
  "spaceId": "spc_personal_01",
  "role": "owner",
  "runtimeState": "running",
  "boundDeviceId": "dev_9876543210fedcba9876543210fedcba",
  "protocolVersion": "2.0",
  "updatedAtMs": 1797763800000,
  "devices": [
    {
      "id": "dev_9876543210fedcba9876543210fedcba",
      "deviceId": "dev_9876543210fedcba9876543210fedcba",
      "machineId": "mch_0123456789abcdef0123456789abcdef",
      "name": "Alice-MacBook-Pro",
      "platform": "darwin",
      "status": "online_idle",
      "online": true,
      "cloudShareEnabled": true,
      "lastSeenAtMs": 1797763800000
    }
  ]
}
```
- Including the initial `devices` snapshot in `mobile.hello_ack` allows Mobile Web and Android to render online shared PCs immediately upon connect without an extra REST round-trip.

#### 2. RPC Responses (`dshd.host.rpc.response`, `dshd.git.rpc.response`, `dshBots.rpc.response`, `dshd.bots.rpc.response`)
```json
{
  "type": "dshd.host.rpc.response",
  "payload": {
    "requestId": "rpc_01",
    "ok": true,
    "value": { }
  }
}
```
or on error:
```json
{
  "type": "dshd.host.rpc.response",
  "payload": {
    "requestId": "rpc_01",
    "ok": false,
    "error": {
      "code": "peer/offline",
      "message": "Target shared device is offline",
      "details": {
        "originMachineId": "mch_0123456789abcdef0123456789abcdef",
        "originHostName": "Alice-MacBook-Pro"
      }
    }
  }
}
```

#### 3. Multiplexed Stream Frame (`dshd.host.mux.frame`)
```json
{
  "type": "dshd.host.mux.frame",
  "payload": {
    "rpcId": "mux_01",
    "envelope": {
      "type": "session/event",
      "sessionId": "peer~mch_0123456789abcdef0123456789abcdef~ses_01",
      "event": { "type": "assistant/chunk", "delta": "Done." }
    }
  }
}
```

#### 4. Real-Time Bot Event Push (`dshBots.events.frame` / `dshBots.events` / `dshd.bots.events.frame` / `bot.events_changed`)
Canonical form (all four `type` names are accepted by Mobile Web & Android):
```json
{
  "type": "dshBots.events.frame",
  "payload": {
    "type": "bots:changed",
    "originMachineId": "mch_0123456789abcdef0123456789abcdef",
    "botId": "peer~mch_0123456789abcdef0123456789abcdef~bot_dev",
    "ts": 1797763802000
  }
}
```

#### 5. Device Presence Update (`devices.updated`)
```json
{
  "type": "devices.updated",
  "updatedAtMs": 1797763805000,
  "boundDeviceId": "dev_9876543210fedcba9876543210fedcba",
  "devices": [ ],
  "device": {
    "deviceId": "dev_9876543210fedcba9876543210fedcba",
    "machineId": "mch_0123456789abcdef0123456789abcdef",
    "name": "Alice-MacBook-Pro",
    "platform": "darwin",
    "status": "offline",
    "online": false,
    "cloudShareEnabled": true,
    "lastSeenAtMs": 1797763805000
  }
}
```
- **Monotonic Timestamp Contract**: Always set a monotonically non-decreasing `updatedAtMs` (epoch ms). Clients discard out-of-order frames where `frame.updatedAtMs < lastDevicesUpdatedAtMs`.
- To clear `boundDeviceId`, explicitly send `"boundDeviceId": null` (or send `"action": "revoked", "revoked": true, "deviceId": "..."`).
- Either full `devices[]` replacement OR incremental `device` / `{ deviceId, machineId, online, cloudShareEnabled, status, action, revoked }` delta is supported; full `devices[]` on state transitions guarantees convergence.

#### 6. Account & Billing Invalidation and Error Frames
- `account.profile_updated`: `{ "type": "account.profile_updated", "userId": "usr_01abc", "updatedAtMs": 1797763806000, "user": { "id": "usr_01abc", "displayName": "Alice", "avatarUrl": "..." } }`
- `account.subscription_updated`: `{ "type": "account.subscription_updated", "userId": "usr_01abc", "updatedAtMs": 1797763806000 }`
- `mobile.pong`: `{ "type": "mobile.pong", "seq": 1 }`
- `error`: `{ "type": "error", "message": "Fatal gateway error message" }`

### 6.4 Gateway Edge `wireMode: 'spa'` Adaptation

- Source Desktop PCs emit native Harness payloads (`wireMode: "harness"`) so Desktop `cloud-multiplexer` consumes them with zero double-conversion.
- When serving `/mobile/v2/ws`, the Gateway adapts peer `host.session.page` / `host.session.projections` / `session/list` / `workspace/list` responses once at the edge into Mobile SPA wire format (`wireMode: "spa"`), while preserving `peer~<machineId>~` IDs, provenance fields (`shareSource`, `originMachineId`, `originDeviceId`, `originHostName`, `originPlatform`), and `isScratch` / `scratchCwd`.

### 6.5 Mobile WebSocket Close Codes

| Close Code | Close Reason | Client Behavior |
|---|---|---|
| `4001` or `4401` | `UNAUTHORIZED`, `AUTH_TIMEOUT`, `JWT_IN_QUERY_FORBIDDEN` | Triggers single-shot OAuth refresh retry; if refresh fails, halts reconnect and prompts re-login |
| `4003` | `RBAC_SPACE_ACCESS_DENIED` | Fails with `CloudGatewayForbiddenException` (`RBAC_SPACE_ACCESS_DENIED`), does not loop reconnect |
| `4008` | `HEARTBEAT_TIMEOUT` | Closes stale socket and triggers exponential backoff reconnect (`1 s` to `15 s`) |

---

## 7. Security Invariants and Consolidated Error Code Reference

### 7.1 Backend Security Acceptance Checklist

1. **Tenant & Space Isolation**:
   - Never route a `peer~<machineId>~` request unless `spaceId === caller.accountHubSpaceId`, `accountHubSpaceId` is `kind === "personal" && ownerUserId === caller.userId && role === "owner"`, and `<machineId>` is bound to `caller.userId`.
   - Always overwrite `actorUserId`, `spaceId`, and `deviceId` on outbound `rpc.request` frames from verified server session state.
2. **Zero-Persistence Plane A**:
   - Confirm no Plane A catalog, session message, file content, or bot payload is written to disk, DB, or object storage.
   - Confirm `share.catalog_sync` payloads `> 512 KiB` and counts `> 200 workspaces / 2_000 sessions / 200 bots` are strictly bounded in Gateway RAM.
3. **Timing and Eviction Guarantees**:
   - Heartbeat is `15 s` ping / `5 s` pong.
   - `OFFLINE_GRACE_MS = 10_000` applies ONLY to unexpected network drops / `4008`; `device.going_offline`, `device.cloud_share { enabled: false }`, `PUT .../cloud-share { enabled: false }`, and `POST .../revoke` execute **`0 ms`** immediate RAM purge and peer notification.
   - `share.evict` completes RAM purge + peer removal broadcast in `<100 ms`.
4. **Stream Leak & Backpressure Protection**:
   - Every downstream Desktop mux WS, SSE, and Mobile WS socket has a `downstreamSocket -> Set<streamId>` table that synthesizes upstream `stream.cancel` on disconnect.
   - Orphan sweeper cleans any stale stream without active downstream consumers.
   - Slow consumers hit `BACKPRESSURE_OVERFLOW` (`1 MiB` budget) and cancel cleanly.
5. **Defense-in-Depth on Source Barriers**:
   - Even though the source PC enforces `secret-file-barrier.js` (`.env`, `.env.*` except `.env.example`/`.sample`/`.template`/`.dist`/`.defaults`, `.ssh`, `.aws`, `.gnupg`, `.kube`, case-insensitive + Windows trailing dot/space), `cloud-share-exclusions.json`, `DSH_BOTS_BLOCKED_METHODS`, and `LIVE_PEER_DELETE_SOURCE_ONLY`, the Gateway **SHOULD** also reject `bots.delete`, `bots.settings.set`, `bots.settings.update`, `bots.connectors.update`, `session/delete`, and `workspace/delete` on `peer~<machineId>~` targets at the edge.
6. **Plane B Secret Protection**:
   - `GET /api/v1/credentials` NEVER returns secret material (`envKeys` contains POSIX variable names only).
   - `POST /api/v1/credentials/:id/unseal` requires independent auth, auth-epoch, device-health, rate-limit, and audit-log enforcement; uses per-record DEK + KMS/KEK AES-256-GCM envelope encryption.
   - `DELETE /api/v1/credentials/:id?revokeUpstream=false` deletes ONLY Wisle Cloud ciphertext and pushes `credential.revoked` over active tunnels.

### 7.2 Consolidated Error Code Reference

| Error Code | Layer / HTTP or WS Status | Meaning and Client Handling |
|---|---|---|
| `peer/offline` | Gateway RPC / Stream / Mobile WS | Target live-peer machine is offline or disabled. Desktop keeps open tab, preserves draft images, shows offline banner, and auto-`resync()`s on return; Mobile shows offline banner. |
| `CLOUD_SHARING_UNSUPPORTED` | Client / `server-info` | Server `capabilities.cloudSharing !== true`; UI disables Cloud Share toggle cleanly. |
| `CLOUD_SHARE_DISABLED` | Tunnel RPC / Stream | Source PC has Cloud Share turned off or halted. |
| `CLOUD_SHARE_SPACE_MISMATCH` | Tunnel RPC / REST `403` | Request did not arrive on the verified personal `accountHubSpaceId`. |
| `CLOUD_SHARE_ACTOR_MISMATCH` | Tunnel RPC / `403` | Server-injected `actorUserId` does not match local signed-in account owner. |
| `EXCLUDED_LOCAL_ONLY` | Tunnel RPC / Stream | Target workspace, session (or ancestor via `parentSessionId`), bot, or mixed group is marked local-only (or exclusions file is corrupt — fail-closed). |
| `SENSITIVE_PATH_BLOCKED` | Tunnel RPC (`fs.*` / `workspaceFiles.*` / `dshBots.*`) | Blocked by secret-file barrier (`.env*` outside safe templates, `.ssh`, `.aws`, `.gnupg`, `.kube`). |
| `DSH_BOTS_METHOD_FORBIDDEN` | Tunnel RPC / Gateway `403` | Bot method is blocked (`bots.delete`, `bots.settings.set`, `bots.settings.update`, `bots.connectors.update`) or not in the read/mutate allowlist. |
| `LIVE_PEER_DELETE_SOURCE_ONLY` | Multiplexer / Gateway `403` | `session/delete` or `workspace/delete` attempted remotely against a `live-peer` asset. |
| `workspace-file/watch-unsupported` | `host.workspaceFiles.changes` | Non-fatal indicator that WAN `fs.watch` is intentionally disabled; UI renders cleanly with manual/focus refresh. |
| `STREAM_ENDPOINT_FORBIDDEN` | Tunnel `stream.error` | `stream.open` requested an endpoint outside the 6-endpoint allowlist. |
| `STREAM_LIMIT_EXCEEDED` | Tunnel `stream.error` | Exceeded `32` concurrent streams per device tunnel. |
| `BACKPRESSURE_OVERFLOW` | Tunnel `stream.error` | Outbox exceeded `1 MiB` (`1_048_576` B); stream cancelled to protect memory. |
| `TUNNEL_BACKPRESSURE` | Tunnel `rpc.response` | Exceeded `32` concurrent in-flight RPCs on the tunnel. |
| `TUNNEL_NOT_READY` | Tunnel `rpc.response` | Server sent `rpc.request` before `device.hello_ack` completed. |
| `SPACE_MISMATCH` / `DEVICE_MISMATCH` | Tunnel `rpc.response` | Inbound `rpc.request` `spaceId` or `deviceId` mismatched bound tunnel target. |
| `DEVICE_TRUST_DENIED` | Tunnel `rpc.response` | Tier spoofing (`tier-mismatch`), untrusted `run`/`computer-use` method outside Owner Live-Share Run Grant, or user denied confirmation. |
| `FILE_TOO_LARGE` / `UNSUPPORTED_MEDIA_TYPE` | Tunnel `fs.read` / `readImage` | Full read `> 1 MiB`, image `> 2 MiB`, or non-PNG/JPEG/GIF/WebP/BMP raster file. |
| `ETAG_CONFLICT` / `DRIVE_ETAG_CONFLICT` | REST `412 Precondition Failed` | `If-Match` mismatch on `account-profile/:domain`, `e2ee-vault`, or Space Drive artifact; include `ETag` header / `details.currentEtag`. |
| `CREDENTIAL_REVOKED`, `CREDENTIAL_NOT_FOUND`, `CREDENTIAL_UNSEAL_DENIED`, `DEVICE_TOMBSTONED`, `DEVICE_REVOKED`, `DEVICE_FOREIGN`, `DEVICE_STOPPED`, `AUTH_EPOCH_STALE`, `UNAUTHORIZED`, `FORBIDDEN` | REST `401`/`403`/`404`/`410` on `/credentials/:id/unseal` | Permanent denial: client immediately evicts RAM secret cache and wipes `cloud-synced-secrets.seal`. |
| `CREDENTIAL_TTL_TOO_SHORT` | Client check on `/access-token` | Server returned an OAuth access token with `expiresAtMs - now <= 300_000 ms`. |
| `JWT_IN_QUERY_FORBIDDEN` | Mobile WS `4001` | Client attempted to pass JWT in `/mobile/v2/ws` URL query parameters. |
| `RBAC_SPACE_ACCESS_DENIED` | Mobile WS `4003` / HTTP `403` | Caller lacks RBAC membership for requested `spaceId`. |
