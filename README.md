# InstaBox App for Executor

Manage [InstaBox](https://instabox.sh) Firecracker cloud sandboxes from [Executor](https://executor.sh): curated lifecycle tools, the InstaBox API v1 generated from its own OpenAPI document, and approval gates on every write.

This is a community project and is not affiliated with InstaBox or Executor.

## Features

- **26 curated tools** for everyday sandbox work:
  - **8 queries:** `getDashboard`, `getMachineDetail`, `listMachines`, `listMachineFiles`, `listExecHistory`, `getUsage`, `getOperation`, `listActivity`
  - **18 mutations:** `createMachine`, `startMachine`, `stopMachine`, `suspendMachine`, `resumeMachine`, `wakeMachine`, `forkMachine`, `restoreMachine`, `updateMachine`, `deleteMachine`, `execCommand`, `publishPort`, `unpublishPort`, `createDesktopLink`, `revokeDesktopLinks`, `createSshToken`, `createSnapshot`, `deleteSnapshot`
- **Generated API tools (`api.<tag>.<operationId>`)** built at runtime from `https://api.instabox.sh/v1/openapi.json`: every API-key endpoint except the three WebSocket stream routes (`openMachineTerminal`, `openMachineVnc`, `openOrcaTunnel`). Use `api.machines.*` directly when you need `gpu`, `model`, `acceptMinimumLease` (create, fork, restore), or persistent disk resizing (update).
- **Dashboard UI** (`ui/`): a live React page for everyday sandbox work, described below.
- **Agent skill** (`skills/instabox/SKILL.md`) covering secrets, cost and safe retries.

## Connect your InstaBox account

Each user connects their own API key through Executor's secure connection link. Never put keys in source code or chat.

Create a key with the CLI, or at <https://dashboard.instabox.sh/api-keys>:

```sh
instabox keys create --name executor
```

Personal keys default to `machines:read`, `machines:write`, `machines:delete` and `images:read`. Add `images:write` and `images:delete` to save and delete snapshots. Parts of a screen the key cannot read are marked unavailable.

## Dashboard UI

Open the app in Executor to see plan usage, the progress of running operations, and four views:

- **Sandboxes:** search and filter the list, then manage one sandbox: lifecycle and settings, commands and command history, published ports, desktop and SSH access, and files.
- **Snapshots:** save, delete, or create a sandbox from one.
- **Templates:** create a sandbox from a template. GPU and macOS templates are listed and can be launched with `api.machines.createMachine` (which also accepts `model` and `acceptMinimumLease`).
- **Activity:** actions taken through this app.

Files and command history are loaded only when you explicitly click (with approval): file reads run as `root` and wake a paused sandbox, and command history can hold sensitive arguments. Links and tokens are masked, shown once, and cleared when you switch tabs, views, or leave the inspector on mobile. The page stores nothing in the browser.

## Deploy from source

1. Check your Executor host's `apps` package version, and make `"apps"` in `package.json` match it:
   ```sh
   executor apps framework
   ```
2. Create and deploy the app:
   ```sh
   executor apps create --name "InstaBox" --files .
   executor apps deploy --app <app-id> --files .
   ```

## Security and privacy

- **Host binding:** the credential is bound to `api.instabox.sh` only. Both the curated client and the provider health check send `redirect: "manual"`.
- **Approval gates:** all 18 curated mutations, `listMachineFiles`, `listExecHistory`, all generated writes, and 9 sensitive generated reads (`getMachineFiles`, `downloadMachineFile`, `getSnapshotFiles`, `getImageFiles`, `downloadExport`, `listProcesses`, `getOrgInviteCode`, `listExecHistory`, `getExecHistoryEntry`) require approval.
- **Port & option checks:** `publishPort` rejects non-`public` TCP ports and rejects `rotateToken` on public ports. Curated tools omit `gpu`, `model`, `acceptMinimumLease` (create/fork/restore), and persistent disk resizing (`updateMachine`); use `api.machines.*` for those.
- **Secrets in results:** desktop links, SSH tokens and commands, and a private port's `tokenUrl` are returned to the caller and not stored by this app. Port listings never include port tokens.
- **File & sensitive read boundaries:** `listMachineFiles` and `api.machines.getMachineFiles` wake paused sandboxes; `api.machines.downloadMachineFile` requires a running sandbox. Other non-gated `api.*` reads can still return account metadata.
- **Activity log:** scoped to the connected account. Rows hold only fixed action summaries and validated sandbox IDs (`m_...`). User-supplied snapshot names, commands, environment values, input, output, URLs, tokens, port names, and upstream error text are never stored.
- **Safe errors:** curated tools map HTTP failures and machine, operation, and snapshot error fields to fixed safe messages, and scrub documented InstaBox token prefixes (including `ibssh_`) from displayed text. Generated `api.*` tools pass through Executor's OpenAPI adapter directly, which may surface upstream error text.
- **Retries and deletes:** lifecycle and snapshot writes send `Idempotency-Key`; deletes also send `X-Confirm-Delete`.
- **InstaBox's own history:** InstaBox records commands and their output per sandbox. Use `noHistory` to skip it.

## Local type-checking

```sh
npm install --no-package-lock
npx -y -p typescript@7 tsc --ignoreConfig --noEmit --strict --skipLibCheck \
  --module nodenext --moduleResolution nodenext --target es2022 \
  --jsx react-jsx index.ts ui/main.tsx ui/assets.d.ts
```

## License

[MIT](./LICENSE)
