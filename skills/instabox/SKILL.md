---
name: instabox
description: Run InstaBox (instabox.sh) Firecracker cloud sandboxes - create, start, stop, suspend, resume, fork, restore, run commands, publish ports, open the desktop, make SSH tokens, manage snapshots, and reach the rest of the InstaBox API.
---

# InstaBox

Use the curated root tools first. Use `api.<tag>.<operationId>` for everything else.

## Security rules

- **These values are secrets.** Desktop link `url`, SSH `token` and `command`, a private port's
  `tokenUrl` (and any URL containing `token=`). Give them only to the person who asked. Never log,
  store, repeat or paste them elsewhere. `api.*` responses are raw InstaBox data and can contain
  these and other secrets (Secrets, webhook signing secrets, upload and access tickets, login tokens).
- **File contents, command history, processes, snapshots, exports and invite codes can be sensitive.**
  `listMachineFiles`, `listExecHistory`, and generated reads `getMachineFiles`, `downloadMachineFile`,
  `getSnapshotFiles`, `getImageFiles`, `downloadExport`, `listProcesses`, `listExecHistory`,
  `getExecHistoryEntry` and `getOrgInviteCode` all ask for approval (`getOrgInviteCode` can create
  a reusable invite code on first call).
- **Every write asks for approval**, curated and generated alike.
- **Secrets in commands:** use `secretEnvs` (variable name to org Secret *name*), or else `envs` or
  `stdin`, not the command line. InstaBox records commands and output in the sandbox's history;
  `noHistory: true` skips that.
- **Public ports** (`access: "public"`) are open to anyone with the URL. The default is `private`.
  Raw TCP (`protocol: "tcp"`) requires explicit `access: "public"`, and public ports reject `rotateToken`.
- **`desktop` links** open without sign-in until they expire. Use `revokeDesktopLinks` when done.
- **Never-expiring SSH tokens** (`noExpiry`) only when explicitly asked for.

## Cost rules

- Running sandboxes bill. When the work is done, suspend, stop or delete.
- `suspendMachine` keeps memory and running programs for a quick `resumeMachine`.
  `stopMachine` ends processes; disks are kept.
- `listMachineFiles`, `api.machines.getMachineFiles`, and `api.connections.listProcesses` resume a
  sandbox paused for idleness (which then bills); `api.machines.downloadMachineFile` requires an
  already-running sandbox.
- `noAutoSuspend: true` keeps a sandbox running until someone stops it. Not every plan allows it.

## Retry safely

- `createMachine`, `startMachine`, `stopMachine`, `suspendMachine`, `resumeMachine`, `forkMachine`,
  `restoreMachine`, `deleteMachine`, `createSnapshot` and `deleteSnapshot` require `idempotencyKey`.
  Use a new UUID for each new action and **the same key when retrying it**. `updateMachine` accepts
  one and generates it when omitted.
- `createSshToken`, `execCommand` and `createDesktopLink` are not idempotent. A failed call may
  still have taken effect: check before sending it again.
- Lifecycle calls return an operation, not a finished sandbox. Follow it with
  `getOperation({ operationId, wait: "25s" })` until `state` is `succeeded` or `failed`.

## Permanent actions

`deleteMachine`, `deleteSnapshot` and `restoreMachine` destroy data. Confirm which sandbox or
snapshot is meant before calling them.

## Curated tools

Queries (`listMachineFiles` and `listExecHistory` ask for approval; all other queries run without approval):

| Tool | Does |
|---|---|
| `getDashboard` | Sandboxes (up to 100), usage, snapshots, templates, recent activity |
| `getMachineDetail` | `machineId`: sandbox, published ports, recent app activity |
| `listMachines` | Page with `limit` and `cursor` |
| `listMachineFiles` | `machineId`, `path`: directory listing or text file content (asks for approval; reads as root and wakes paused sandboxes) |
| `listExecHistory` | `machineId`, `limit`: recent commands run in a sandbox (asks for approval) |
| `getUsage` | Counts, storage and limits |
| `getOperation` | `operationId`, `wait` |
| `listActivity` | Actions taken through this app, optionally for one `machineId` |

Mutations (approval required):

| Tool | Does |
|---|---|
| `createMachine` | `name`, `templateId` or `snapshotId`, `vcpus`, `memMiB`, `persistentDiskGiB`, `autoSuspendAfterSeconds` or `noAutoSuspend`, `desiredState` |
| `startMachine` | `vcpus`, `memMiB`, `acceptMinimumLease` |
| `stopMachine` | `discardMemory`, `now`, `timeoutSeconds` |
| `suspendMachine` | Pause, keeping memory |
| `resumeMachine` | Resume a paused sandbox |
| `wakeMachine` | Record activity or wait for an idle pause to resume |
| `forkMachine` | Copy disks into a new sandbox |
| `restoreMachine` | Replace disks with `snapshotId` |
| `updateMachine` | `name`, auto-pause, `vcpus`, `memMiB`, `apply: "restart"` |
| `deleteMachine` | Permanently delete |
| `execCommand` | `cmd`, `cwd`, `timeoutSeconds` (max 600), `envs`, `secretEnvs`, `stdin`, `noHistory` |
| `publishPort` | `port` (1024-65535), `access` (must be `"public"` for `"tcp"`), `name`, `protocol`, `rotateToken` (private only) |
| `unpublishPort` | `port` |
| `createDesktopLink` | `ttlSeconds`, `viewOnly` (default true) |
| `revokeDesktopLinks` | End every desktop link |
| `createSshToken` | `name`, `ttlSeconds`, `noExpiry`, `background` |
| `createSnapshot` | `name`, `description`, `rootOnly` |
| `deleteSnapshot` | `snapshotId` |

Curated tools take sandbox IDs (`m_...`), not names. The activity log stores only fixed action
summaries and validated sandbox IDs (no user-supplied names, commands, or error text). Curated
tools map HTTP and upstream error fields to fixed safe messages and scrub documented InstaBox token
prefixes (including `ibssh_`).

## Other operations: `api.<tag>.<operationId>`

Generated from InstaBox's OpenAPI document (names verified with `openapiToolNames`). Most reads
run directly, while all writes and 9 sensitive reads (`getMachineFiles`, `downloadMachineFile`,
`getSnapshotFiles`, `getImageFiles`, `downloadExport`, `listProcesses`, `listExecHistory`,
`getExecHistoryEntry`, `getOrgInviteCode`) ask for approval. Generated `api.*` errors come from
Executor's OpenAPI adapter and may include upstream error text. Use `search` to find tools and
`describe` for exact inputs. Names marked `*` are writes; `[approval]` marks gated reads.

- **Machines:** `api.machines.listMachines`, `getMachine`, `createMachine`* (supports `gpu`, `model`,
  `acceptMinimumLease`), `updateMachine`* (supports `persistentDiskGiB`), `deleteMachine`*,
  `startMachine`*, `stopMachine`*, `suspendMachine`*, `resumeMachine`*, `wakeMachine`*,
  `forkMachine`* (supports `acceptMinimumLease`), `restoreMachine`* (supports `acceptMinimumLease`),
  `listTemplates`, `getMachineLogs`, `getMachineDisk`, `listGpuQueue`, `cancelGpuQueueEntry`*,
  `putActivityLease`*, `deleteActivityLease`*, `createMachineAccessTicket`*, `installPortAgent`*
- **Files** (under `api.machines`): `getMachineFiles` [approval, wakes idle sandbox],
  `downloadMachineFile` [approval, requires running sandbox], `createMachineFileUploadUrl`*,
  `writeMachineFile`*
- **Ports:** `api.machines.listPublicPorts`, `publishPort`*, `unpublishPort`*,
  `api.ports.listAllPublicPorts`
- **Desktop:** `api.machines.machineDesktop`*, `createMachineDesktopLink`*,
  `revokeMachineDesktopLinks`*, `getMachineDesktopLinkState`
- **Commands and SSH:** `api.connections.execCommand`*, `listExecHistory` [approval],
  `getExecHistoryEntry` [approval, full output], `listProcesses` [approval, wakes idle sandbox],
  `getConnectionInfo`, `createConnection`*, `claimOomKill`*, `listSshTokens`, `createSshToken`*,
  `revokeSshToken`*, `revokeSshTokens`*
- **Snapshots:** `api.snapshots.listSnapshots`, `getSnapshot`, `getSnapshotFiles` [approval],
  `createSnapshot`*, `deleteSnapshot`*, and the older `listImages`, `getImage`, `getImageFiles`
  [approval], `createImage`*, `deleteImage`*
- **Operations and usage:** `api.operations.getOperation`, `api.usage.getUsage`,
  `listMachineUsage`, `getMachineUsage`, `getMachineMetrics`
- **Account and orgs:** `api.auth.getMe`, `api.orgs.listOrgs`, `getOrg`, `updateOrg`*,
  `listOrgMembers`, `updateOrgMember`*, `removeOrgMember`*, `listOrgInvites`, `createOrgInvite`*,
  `resendOrgInvite`*, `revokeOrgInvite`*, `getOrgInviteCode` [approval],
  `regenerateOrgInviteCode`*, `listGitHubJobs`, `getGitHubJob`, `getGitHubJobStats`
- **Secrets:** `api.secrets.listSecrets`, `putSecret`*, `deleteSecret`*, `importSecrets`*,
  `getMachineSecrets`, `updateMachineSecrets`*, `pushMachineSecrets`*,
  `api.vault.getMachineVault`, `pushMachineVault`*
- **Webhooks:** `api.webhooks.listWebhooks`, `getWebhook`, `createWebhook`*, `updateWebhook`*,
  `deleteWebhook`*, `testWebhook`*, `rotateWebhookSecret`*, `listWebhookDeliveries`,
  `retryWebhookDelivery`*
- **Exports and support:** `api.exports.listExports`, `getExport`, `downloadExport` [approval],
  `createExport`*, `api.support.sendFeedback`*

The document's unauthenticated sign-in, OAuth and provider-webhook routes are generated too; they
are not useful with an API key.

## Limits of the generated tools

- **Scopes:** a 403 usually means the key lacks a scope. Personal keys default to
  `machines:read/write/delete` and `images:read`; snapshot writes need `images:write` and
  `images:delete`.
- **Dashboard-only routes** (API key management, billing, sessions, vault items) are left out.
- **`writeMachineFile`** sends no API key: get a `token` from `createMachineFileUploadUrl` first.
  For small text files, `execCommand` with `stdin` is simpler.
- **Excluded live streams:** `openMachineTerminal`, `openMachineVnc`, and `openOrcaTunnel` are
  removed from `api.*` because WebSocket streams do not suit single tool calls.
- Raw `api.*` deletes need their `Idempotency-Key` and `X-Confirm-Delete` inputs. Prefer the curated
  `deleteMachine` and `deleteSnapshot`.
