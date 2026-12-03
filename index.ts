import {
  array,
  boolean,
  defineApp,
  mutation,
  number,
  object,
  query,
  record,
  renameTools,
  router,
  string,
  withApprovals,
  type AccountOf,
  type MutationContext,
  type QueryContext,
  type Sql,
} from "apps";
import { liveOpenapiRouter } from "apps/openapi";
import { always } from "apps/operations/approval";
import {
  InstaboxApiError,
  VALID_MACHINE_ID,
  asRecord,
  asRecords,
  bool,
  compact,
  instaboxRequest,
  machinePath,
  normalizeExecHistory,
  normalizeFilesListing,
  normalizeMachine,
  normalizeOperationResult,
  normalizePublicPort,
  normalizeSnapshot,
  normalizeTemplate,
  normalizeUsage,
  num,
  operationPath,
  readActivity,
  recordActivity,
  snapshotPath,
  str,
  type InstaboxClient,
  type NewActivity,
} from "./instabox-client.js";
import { instaboxOpenapiOptions } from "./openapi.js";
import { instabox } from "./provider.js";
import {
  ActivityEntry,
  DashboardData,
  DeleteSnapshotResult,
  DesktopStreamResult,
  ExecCommandResult,
  ExecHistoryResult,
  FilesListing,
  ListMachinesResult,
  MachineDetailData,
  OperationResult,
  PublishPortResult,
  RevokeDesktopResult,
  SnapshotResult,
  SshTokenResult,
  UnpublishPortResult,
  UsageSummary,
} from "./schema.js";

const requirements = {
  user: { accounts: { instabox } },
  icons: [
    {
      src: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMxZTFiNGIiLz48cGF0aCBkPSJNMzIgMTAgNTEgMjEgMzIgMzIgMTMgMjF6IiBmaWxsPSIjMzhiZGY4Ii8+PHBhdGggZD0iTTEzIDI1IDMwIDM1djE5TDEzIDQ0eiIgZmlsbD0iI2Y5NzMxNiIvPjxwYXRoIGQ9Ik01MSAyNSAzNCAzNXYxOWwxNy0xMHoiIGZpbGw9IiNmYjkyM2MiLz48L3N2Zz4K",
      mimeType: "image/svg+xml",
    },
  ],
} as const;

type Query = QueryContext<typeof requirements>;
type Mutation = MutationContext<typeof requirements>;

const client = (context: {
  readonly user: { readonly accounts: { readonly instabox: AccountOf<typeof instabox> } };
  readonly fetch: InstaboxClient["fetch"];
  readonly signal: AbortSignal;
}): InstaboxClient => ({
  token: context.user.accounts.instabox.fields.token,
  fetch: context.fetch,
  signal: context.signal,
});

const machineId = () => string({ minLength: 1, title: "Sandbox ID", description: "m_ followed by 26 characters" });

const idempotencyKey = () =>
  string({
    minLength: 1,
    description: "Unique key (e.g. UUID) per distinct request; reuse the same key when retrying.",
  });

const idempotent = (key: string): Record<string, string> => ({ "Idempotency-Key": key });

const noAutoSuspend = () =>
  boolean({ description: "Turn auto-pause off (not available on every plan)." }).optional();

/** InstaBox turns auto-pause off with 0; an omitted field keeps the default or current value. */
const autoSuspend = (input: {
  autoSuspendAfterSeconds?: number | undefined;
  noAutoSuspend?: boolean | undefined;
}) => (input.noAutoSuspend ? 0 : input.autoSuspendAfterSeconds);

// ---------------------------------------------------------------- Reads

/** Fall back for an optional part of a screen; a cancelled call still fails. */
async function optional<T>(signal: AbortSignal, load: () => Promise<T>, fallback: (error: unknown) => T) {
  try {
    return await load();
  } catch (error) {
    if (signal.aborted) throw error;
    return fallback(error);
  }
}

const USAGE_FORBIDDEN = "Usage requires the machines:read or images:read scope.";

const usageUnavailable = (error: unknown): UsageSummary => ({
  available: false,
  message:
    error instanceof InstaboxApiError && error.status === 403
      ? USAGE_FORBIDDEN
      : error instanceof InstaboxApiError
        ? `Usage could not be loaded (HTTP ${error.status}).`
        : "Usage could not be loaded.",
});

const loadUsage = async (api: InstaboxClient) => normalizeUsage(await instaboxRequest(api, "/v1/usage"));

const machineList = (data: Record<string, unknown>) => asRecords(data.machines).map(normalizeMachine);

export const getDashboard = query(
  {
    description: "Sandboxes, usage and limits, snapshots, templates and recent activity in one call.",
    input: object({}),
    output: DashboardData,
  },
  async (context: Query): Promise<DashboardData> => {
    const api = client(context);
    const [list, usage, snapshots, templates] = await Promise.all([
      instaboxRequest(api, "/v1/machines", { query: { limit: 100 } }),
      optional(context.signal, () => loadUsage(api), usageUnavailable),
      optional(
        context.signal,
        async () => {
          const data = await instaboxRequest(api, "/v1/snapshots");
          return { available: true, items: asRecords(data.snapshots).map(normalizeSnapshot) };
        },
        () => ({ available: false, items: [] }),
      ),
      optional(
        context.signal,
        async () => {
          const data = await instaboxRequest(api, "/v1/templates");
          return { available: true, items: asRecords(data.templates).map(normalizeTemplate) };
        },
        () => ({ available: false, items: [] }),
      ),
    ]);
    return {
      machines: machineList(list),
      usage,
      snapshots: snapshots.items,
      snapshotsAvailable: snapshots.available,
      templates: templates.items,
      templatesAvailable: templates.available,
      recentActivity: readActivity(context.sql, context.user.accounts.instabox.id, { limit: 30 }),
      fetchedAt: Date.now(),
    };
  },
);

export const getMachineDetail = query(
  {
    description: "One sandbox with its published ports and recent app activity.",
    input: object({ machineId: machineId() }),
    output: MachineDetailData,
  },
  async (context: Query, input): Promise<MachineDetailData> => {
    const api = client(context);
    const [info, ports] = await Promise.all([
      instaboxRequest(api, machinePath(input.machineId)),
      optional(
        context.signal,
        async () => {
          const data = await instaboxRequest(api, machinePath(input.machineId, "/ports"));
          return {
            available: true,
            enabled: data.enabled === true,
            items: asRecords(data.ports).map((port) => normalizePublicPort(port)),
          };
        },
        () => ({ available: false, enabled: false, items: [] }),
      ),
    ]);
    return {
      machine: normalizeMachine(info),
      ports: ports.items,
      portsEnabled: ports.enabled,
      portsAvailable: ports.available,
      recentActivity: readActivity(context.sql, context.user.accounts.instabox.id, {
        machineId: input.machineId,
        limit: 25,
      }),
      fetchedAt: Date.now(),
    };
  },
);

export const listMachines = query(
  {
    description: "List sandboxes, one page at a time.",
    input: object({ limit: number().optional(), cursor: string().optional() }),
    output: ListMachinesResult,
  },
  async (context: Query, input): Promise<ListMachinesResult> => {
    const data = await instaboxRequest(client(context), "/v1/machines", {
      query: { limit: input.limit, cursor: input.cursor },
    });
    return compact<ListMachinesResult>({ machines: machineList(data), nextCursor: str(data.nextCursor) });
  },
);

export const listMachineFiles = query(
  {
    description:
      "List a directory or read a text file in a sandbox, as root. File contents may be secret. Resumes a sandbox paused for idleness, which then bills.",
    input: object({ machineId: machineId(), path: string({ description: "Absolute path, default /" }).optional() }),
    output: FilesListing,
    approval: always(),
  },
  async (context: Query, input): Promise<FilesListing> =>
    normalizeFilesListing(
      await instaboxRequest(client(context), machinePath(input.machineId, "/files"), {
        query: { path: input.path },
      }),
    ),
);

export const listExecHistory = query(
  {
    description:
      "Read recent commands run in a sandbox. Command text may contain sensitive arguments; requires approval.",
    input: object({
      machineId: machineId(),
      limit: number({ description: "1 to 100, default 25" }).optional(),
    }),
    output: ExecHistoryResult,
    approval: always(),
  },
  async (context: Query, input): Promise<ExecHistoryResult> => {
    const limit =
      input.limit === undefined ? 25 : Math.min(100, Math.max(1, Math.trunc(input.limit) || 1));
    const data = await instaboxRequest(client(context), machinePath(input.machineId, "/history"), {
      query: { limit },
    });
    return { commands: asRecords(data.commands).map(normalizeExecHistory) };
  },
);

export const getUsage = query(
  { description: "Sandbox, snapshot and storage usage with limits.", input: object({}), output: UsageSummary },
  async (context: Query): Promise<UsageSummary> => {
    try {
      return await loadUsage(client(context));
    } catch (error) {
      if (error instanceof InstaboxApiError && error.status === 403) return usageUnavailable(error);
      throw error;
    }
  },
);

export const getOperation = query(
  {
    description: "Progress of a lifecycle operation. Set wait (e.g. 25s, at most 30s) to long-poll.",
    input: object({ operationId: string({ minLength: 1 }), wait: string().optional() }),
    output: OperationResult,
  },
  async (context: Query, input): Promise<OperationResult> =>
    normalizeOperationResult(
      await instaboxRequest(client(context), operationPath(input.operationId), {
        query: { wait: input.wait },
      }),
    ),
);

export const listActivity = query(
  {
    description: "Actions taken through this app with the selected account, newest first.",
    input: object({ machineId: string().optional(), limit: number().optional() }),
    output: array(ActivityEntry),
  },
  async (context: Query, input) => readActivity(context.sql, context.user.accounts.instabox.id, input),
);

// ---------------------------------------------------------------- Writes

function log(sql: Sql, accountId: string, entry: NewActivity): void {
  try {
    recordActivity(sql, accountId, entry);
  } catch {
    // InstaBox has already acted; failing here would invite a duplicate retry.
    console.error("Could not record InstaBox activity");
  }
}

/** Run an InstaBox write and record a fixed safe summary, whether it succeeds or fails. */
async function logged<T>(
  context: Mutation,
  entry: Omit<NewActivity, "status">,
  run: () => Promise<T>,
  outcome: (result: T) => Partial<NewActivity> = () => ({}),
): Promise<T> {
  const accountId = context.user.accounts.instabox.id;
  let result: T;
  try {
    result = await run();
  } catch (error) {
    const reason = error instanceof InstaboxApiError ? `HTTP ${error.status}` : "request error";
    log(context.sql, accountId, { ...entry, summary: `Failed (${reason}): ${entry.summary}`, status: "failed" });
    throw error;
  }
  log(context.sql, accountId, { ...entry, status: "ok", ...outcome(result) });
  return result;
}

const operationOutcome = (result: OperationResult): Partial<NewActivity> =>
  result.ok ? {} : { status: "failed" };

/** For create and fork, attribute the row to the new sandbox. */
const newMachineOutcome = (result: OperationResult): Partial<NewActivity> =>
  compact({
    ...operationOutcome(result),
    machineId: result.machineId && VALID_MACHINE_ID.test(result.machineId) ? result.machineId : undefined,
  });

export const createMachine = mutation(
  {
    description: "Create a sandbox from a template or snapshot. It bills while running. Returns an operation.",
    input: object({
      idempotencyKey: idempotencyKey(),
      name: string().optional(),
      templateId: string().optional(),
      snapshotId: string().optional(),
      vcpus: number().optional(),
      memMiB: number().optional(),
      persistentDiskGiB: number().optional(),
      autoSuspendAfterSeconds: number().optional(),
      noAutoSuspend: noAutoSuspend(),
      desiredState: string({ description: "running (default) or stopped" }).optional(),
    }),
    output: OperationResult,
    approval: always(),
  },
  async (context: Mutation, input) =>
    logged(
      context,
      { action: "create", summary: "Created sandbox" },
      async () =>
        normalizeOperationResult(
          await instaboxRequest(client(context), "/v1/machines", {
            method: "POST",
            headers: idempotent(input.idempotencyKey),
            body: compact({
              name: input.name,
              templateId: input.templateId,
              snapshotId: input.snapshotId,
              vcpus: input.vcpus,
              memMiB: input.memMiB,
              persistentDiskGiB: input.persistentDiskGiB,
              autoSuspendAfterSeconds: autoSuspend(input),
              desiredState: input.desiredState,
            }),
          }),
        ),
      newMachineOutcome,
    ),
);

export const startMachine = mutation(
  {
    description: "Start a stopped (or paused) sandbox. It bills while running.",
    input: object({
      idempotencyKey: idempotencyKey(),
      machineId: machineId(),
      vcpus: number().optional(),
      memMiB: number().optional(),
      acceptMinimumLease: boolean().optional(),
    }),
    output: OperationResult,
    approval: always(),
  },
  async (context: Mutation, input) =>
    logged(
      context,
      { action: "start", summary: "Started sandbox", machineId: input.machineId },
      async () =>
        normalizeOperationResult(
          await instaboxRequest(client(context), machinePath(input.machineId, "/start"), {
            method: "POST",
            headers: idempotent(input.idempotencyKey),
            body: compact({
              vcpus: input.vcpus,
              memMiB: input.memMiB,
              acceptMinimumLease: input.acceptMinimumLease,
            }),
          }),
          input.machineId,
        ),
      operationOutcome,
    ),
);

export const stopMachine = mutation(
  {
    description: "Stop a sandbox. Running processes end; disks are kept. Use suspend to keep memory.",
    input: object({
      idempotencyKey: idempotencyKey(),
      machineId: machineId(),
      discardMemory: boolean({ description: "Stop a paused sandbox, discarding its saved memory." }).optional(),
      now: boolean().optional(),
      timeoutSeconds: number().optional(),
    }),
    output: OperationResult,
    approval: always(),
  },
  async (context: Mutation, input) =>
    logged(
      context,
      {
        action: "stop",
        summary: input.discardMemory ? "Stopped sandbox (discarded memory)" : "Stopped sandbox",
        machineId: input.machineId,
      },
      async () =>
        normalizeOperationResult(
          await instaboxRequest(client(context), machinePath(input.machineId, "/stop"), {
            method: "POST",
            headers: idempotent(input.idempotencyKey),
            body: compact({
              discardMemory: input.discardMemory,
              now: input.now,
              timeoutSeconds: input.timeoutSeconds,
            }),
          }),
          input.machineId,
        ),
      operationOutcome,
    ),
);

export const suspendMachine = mutation(
  {
    description: "Pause a sandbox, keeping memory and running processes for a later resume.",
    input: object({ idempotencyKey: idempotencyKey(), machineId: machineId() }),
    output: OperationResult,
    approval: always(),
  },
  async (context: Mutation, input) =>
    logged(
      context,
      { action: "suspend", summary: "Suspended sandbox", machineId: input.machineId },
      async () =>
        normalizeOperationResult(
          await instaboxRequest(client(context), machinePath(input.machineId, "/suspend"), {
            method: "POST",
            headers: idempotent(input.idempotencyKey),
            // InstaBox rejects any field here with 400 unknown_field.
            body: {},
          }),
          input.machineId,
        ),
      operationOutcome,
    ),
);

export const resumeMachine = mutation(
  {
    description: "Resume a paused sandbox. It bills while running.",
    input: object({ idempotencyKey: idempotencyKey(), machineId: machineId() }),
    output: OperationResult,
    approval: always(),
  },
  async (context: Mutation, input) =>
    logged(
      context,
      { action: "resume", summary: "Resumed sandbox", machineId: input.machineId },
      async () =>
        normalizeOperationResult(
          await instaboxRequest(client(context), machinePath(input.machineId, "/resume"), {
            method: "POST",
            headers: idempotent(input.idempotencyKey),
            body: {},
          }),
          input.machineId,
        ),
      operationOutcome,
    ),
);

export const wakeMachine = mutation(
  {
    description:
      "Record activity on a sandbox, or wait for an idle pause and resume to finish. Does not undo a manual stop or suspend.",
    input: object({ machineId: machineId() }),
    output: OperationResult,
    approval: always(),
  },
  async (context: Mutation, input) =>
    logged(
      context,
      { action: "wake", summary: "Woke sandbox", machineId: input.machineId },
      async () =>
        normalizeOperationResult(
          await instaboxRequest(client(context), machinePath(input.machineId, "/wake"), {
            method: "POST",
            body: {},
          }),
          input.machineId,
        ),
      operationOutcome,
    ),
);

export const forkMachine = mutation(
  {
    description: "Copy a running or stopped sandbox's disks into a new sandbox. The fork bills while running.",
    input: object({
      idempotencyKey: idempotencyKey(),
      machineId: machineId(),
      name: string().optional(),
      vcpus: number().optional(),
      memMiB: number().optional(),
      autoSuspendAfterSeconds: number().optional(),
      noAutoSuspend: noAutoSuspend(),
    }),
    output: OperationResult,
    approval: always(),
  },
  async (context: Mutation, input) =>
    logged(
      context,
      { action: "fork", summary: "Forked sandbox", machineId: input.machineId },
      async () =>
        normalizeOperationResult(
          await instaboxRequest(client(context), machinePath(input.machineId, "/fork"), {
            method: "POST",
            headers: idempotent(input.idempotencyKey),
            body: compact({
              name: input.name,
              vcpus: input.vcpus,
              memMiB: input.memMiB,
              autoSuspendAfterSeconds: autoSuspend(input),
            }),
          }),
        ),
      // The row stays on the source sandbox; the new ID is part of the summary.
      (result) => ({
        ...operationOutcome(result),
        summary:
          result.machineId && VALID_MACHINE_ID.test(result.machineId)
            ? `Forked into ${result.machineId}`
            : "Forked sandbox",
      }),
    ),
);

export const restoreMachine = mutation(
  {
    description:
      "Replace a sandbox's disks with a snapshot's. Everything written since that snapshot is lost.",
    input: object({
      idempotencyKey: idempotencyKey(),
      machineId: machineId(),
      snapshotId: string({ description: "Default: the snapshot the sandbox was created from" }).optional(),
      desiredState: string({ description: "running (default) or stopped" }).optional(),
    }),
    output: OperationResult,
    approval: always(),
  },
  async (context: Mutation, input) =>
    logged(
      context,
      { action: "restore", summary: "Restored sandbox from snapshot", machineId: input.machineId },
      async () =>
        normalizeOperationResult(
          await instaboxRequest(client(context), machinePath(input.machineId, "/restore"), {
            method: "POST",
            headers: idempotent(input.idempotencyKey),
            body: compact({ snapshotId: input.snapshotId, desiredState: input.desiredState }),
          }),
          input.machineId,
        ),
      operationOutcome,
    ),
);

export const updateMachine = mutation(
  {
    description:
      "Rename a sandbox, change auto-pause, or resize it. Resizing needs a stopped sandbox unless apply is restart, which ends running processes.",
    input: object({
      machineId: machineId(),
      name: string().optional(),
      autoSuspendAfterSeconds: number().optional(),
      noAutoSuspend: noAutoSuspend(),
      vcpus: number().optional(),
      memMiB: number().optional(),
      apply: string({ description: "restart" }).optional(),
      idempotencyKey: string({
        minLength: 1,
        description: "Reuse when retrying. Generated when omitted.",
      }).optional(),
    }),
    output: OperationResult,
    approval: always(),
  },
  async (context: Mutation, input) => {
    const changes = compact({
      name: input.name,
      autoSuspendAfterSeconds: autoSuspend(input),
      vcpus: input.vcpus,
      memMiB: input.memMiB,
    });
    if (Object.keys(changes).length === 0) {
      throw new Error("Give name, autoSuspendAfterSeconds, noAutoSuspend, vcpus or memMiB to change.");
    }
    const labels = [
      input.name === undefined ? undefined : "renamed",
      changes.autoSuspendAfterSeconds === undefined
        ? undefined
        : changes.autoSuspendAfterSeconds === 0
          ? "auto-pause off"
          : `auto-pause ${Math.trunc(changes.autoSuspendAfterSeconds)}s`,
      input.vcpus === undefined && input.memMiB === undefined ? undefined : "resized",
      input.apply === "restart" ? "restart" : undefined,
    ].filter(Boolean);
    return logged(
      context,
      { action: "update", summary: `Updated sandbox (${labels.join(", ")})`, machineId: input.machineId },
      async () =>
        normalizeOperationResult(
          await instaboxRequest(client(context), machinePath(input.machineId), {
            method: "PATCH",
            headers: idempotent(input.idempotencyKey ?? crypto.randomUUID()),
            body: compact({ ...changes, apply: input.apply }),
          }),
          input.machineId,
        ),
      operationOutcome,
    );
  },
);

export const deleteMachine = mutation(
  {
    description: "Permanently delete a sandbox and its disks. This cannot be undone. Saved snapshots are kept.",
    input: object({ idempotencyKey: idempotencyKey(), machineId: machineId() }),
    output: OperationResult,
    approval: always(),
  },
  async (context: Mutation, input) =>
    logged(
      context,
      { action: "delete", summary: "Requested permanent deletion", machineId: input.machineId },
      async () =>
        normalizeOperationResult(
          await instaboxRequest(client(context), machinePath(input.machineId), {
            method: "DELETE",
            headers: { ...idempotent(input.idempotencyKey), "X-Confirm-Delete": input.machineId },
          }),
          input.machineId,
        ),
      operationOutcome,
    ),
);

export const execCommand = mutation(
  {
    description:
      "Run a shell command in a sandbox and wait for it. InstaBox records the command and its output in the sandbox's history unless noHistory is true.",
    input: object({
      machineId: machineId(),
      cmd: string({ minLength: 1 }),
      cwd: string().optional(),
      timeoutSeconds: number({ description: "1 to 600, default 60" }).optional(),
      envs: record(string()).optional(),
      secretEnvs: record(
        string({ description: "Name of an InstaBox org Secret, not its value" }),
      ).optional(),
      stdin: string().optional(),
      noHistory: boolean().optional(),
    }),
    output: ExecCommandResult,
    approval: always(),
  },
  async (context: Mutation, input) =>
    // `cmd`, `envs`, `stdin` and output can all carry secrets: none of them is persisted here.
    logged(
      context,
      { action: "exec", summary: "Run shell command", machineId: input.machineId },
      async (): Promise<ExecCommandResult> => {
        const data = await instaboxRequest(client(context), machinePath(input.machineId, "/exec"), {
          method: "POST",
          body: compact({
            cmd: input.cmd,
            cwd: input.cwd,
            timeoutSeconds: input.timeoutSeconds,
            envs: input.envs,
            secretEnvs: input.secretEnvs,
            stdin: input.stdin,
            noHistory: input.noHistory,
          }),
        });
        const exitCode = num(data.exitCode) ?? -1;
        const timedOut = data.timedOut === true;
        return compact<ExecCommandResult>({
          ok: exitCode === 0 && !timedOut,
          exitCode,
          stdout: typeof data.stdout === "string" ? data.stdout : "",
          stderr: typeof data.stderr === "string" ? data.stderr : "",
          timedOut,
          truncated: data.truncated === true,
          signal: str(data.signal),
          oomKilled: bool(data.oomKilled),
          invalidUtf8: bool(data.invalidUtf8),
        });
      },
      (result) =>
        result.timedOut
          ? { summary: "Command timed out", status: "timeout" }
          : {
              summary: `Command exited ${Math.trunc(result.exitCode)}`,
              status: result.ok ? "ok" : "failed",
            },
    ),
);

const wholeNumber = (value: number, min: number, max: number): number => {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Port must be a whole number from ${min} to ${max}.`);
  }
  return value;
};

export const publishPort = mutation(
  {
    description:
      "Expose a sandbox port on a URL. Private by default. A private port's tokenUrl is a secret, returned only when its token is created or rotated.",
    input: object({
      machineId: machineId(),
      port: number({ description: "1024 to 65535" }),
      access: string({ description: "private (default) or public: anyone with the URL" }).optional(),
      name: string().optional(),
      protocol: string({ description: "http (default) or tcp" }).optional(),
      rotateToken: boolean().optional(),
    }),
    output: PublishPortResult,
    approval: always(),
  },
  async (context: Mutation, input) => {
    const port = wholeNumber(input.port, 1024, 65535);
    const access = input.access ?? "private";
    // Anything else would be sent upstream and echoed into the activity summary.
    if (access !== "private" && access !== "public") throw new Error("access must be private or public.");
    if (input.protocol !== undefined && input.protocol !== "http" && input.protocol !== "tcp") {
      throw new Error("protocol must be http or tcp.");
    }
    if (input.protocol === "tcp" && input.access !== "public") {
      throw new Error('TCP ports must set access to "public" explicitly.');
    }
    if (access === "public" && input.rotateToken === true) {
      throw new Error("Public ports do not use access tokens, so rotateToken cannot be used.");
    }
    return logged(
      context,
      { action: "publish_port", summary: `Published port ${port} (${access})`, machineId: input.machineId },
      async (): Promise<PublishPortResult> => {
        const data = await instaboxRequest(client(context), machinePath(input.machineId, "/ports"), {
          method: "POST",
          body: compact({
            port,
            access,
            name: input.name,
            protocol: input.protocol,
            rotateToken: input.rotateToken,
          }),
        });
        return { ok: true, port: normalizePublicPort(data, { includeTokenUrl: true }) };
      },
    );
  },
);

export const unpublishPort = mutation(
  {
    description: "Remove a sandbox port's URL.",
    input: object({ machineId: machineId(), port: number() }),
    output: UnpublishPortResult,
    approval: always(),
  },
  async (context: Mutation, input) => {
    const port = wholeNumber(input.port, 1, 65535);
    return logged(
      context,
      { action: "unpublish_port", summary: `Unpublished port ${port}`, machineId: input.machineId },
      async (): Promise<UnpublishPortResult> => {
        await instaboxRequest(client(context), machinePath(input.machineId, `/ports/${port}`), {
          method: "DELETE",
        });
        return { ok: true, machineId: input.machineId, port };
      },
    );
  },
);

export const createDesktopLink = mutation(
  {
    description:
      "Create a desktop viewer link. Anyone with the URL can open it: treat it as a secret. View-only unless viewOnly is false.",
    input: object({
      machineId: machineId(),
      ttlSeconds: number({ description: "60 to 86400, default 3600" }).optional(),
      viewOnly: boolean().optional(),
    }),
    output: DesktopStreamResult,
    approval: always(),
  },
  async (context: Mutation, input) =>
    logged(
      context,
      {
        action: "desktop_link",
        summary: input.viewOnly === false ? "Created desktop link (control)" : "Created desktop link (view only)",
        machineId: input.machineId,
      },
      async (): Promise<DesktopStreamResult> => {
        const data = await instaboxRequest(client(context), machinePath(input.machineId, "/desktop/stream"), {
          method: "POST",
          body: compact({ ttlSeconds: input.ttlSeconds, viewOnly: input.viewOnly }),
        });
        const url = str(data.url);
        if (!url) throw new Error("InstaBox did not return a desktop link.");
        return { ok: true, url, expiresAt: str(data.expiresAt) ?? "" };
      },
    ),
);

export const revokeDesktopLinks = mutation(
  {
    description: "Revoke every desktop link made for a sandbox and end the sessions opened through them.",
    input: object({ machineId: machineId() }),
    output: RevokeDesktopResult,
    approval: always(),
  },
  async (context: Mutation, input) =>
    logged(
      context,
      { action: "revoke_desktop_links", summary: "Revoked desktop links", machineId: input.machineId },
      async (): Promise<RevokeDesktopResult> => {
        await instaboxRequest(client(context), machinePath(input.machineId, "/desktop/stream"), {
          method: "DELETE",
        });
        return { ok: true, machineId: input.machineId };
      },
    ),
);

export const createSshToken = mutation(
  {
    description:
      "Create an SSH token for a sandbox. The token and command are secrets. Retrying creates another token.",
    input: object({
      machineId: machineId(),
      name: string().optional(),
      ttlSeconds: number({ description: "1 to 2592000" }).optional(),
      noExpiry: boolean({ description: "The token never expires on its own." }).optional(),
      background: boolean().optional(),
    }),
    output: SshTokenResult,
    approval: always(),
  },
  async (context: Mutation, input) =>
    logged(
      context,
      {
        action: "ssh_token",
        summary: input.noExpiry ? "Created SSH token (no expiry)" : "Created SSH token",
        machineId: input.machineId,
      },
      async (): Promise<SshTokenResult> => {
        const data = await instaboxRequest(client(context), machinePath(input.machineId, "/ssh-tokens"), {
          method: "POST",
          body: compact({
            name: input.name,
            ttlSeconds: input.ttlSeconds,
            noExpiry: input.noExpiry,
            background: input.background,
          }),
        });
        const token = str(data.token);
        const command = str(data.command);
        const host = str(data.host);
        const port = num(data.port);
        if (!token || !command || !host || port === undefined) {
          throw new Error("InstaBox did not return a complete SSH token.");
        }
        return compact<SshTokenResult>({
          ok: true,
          id: str(data.id) ?? "",
          name: str(data.name),
          host,
          port,
          token,
          command,
          expiresAt: str(data.expiresAt),
          hostKeyFingerprint: str(data.hostKeyFingerprint),
        });
      },
    ),
);

export const createSnapshot = mutation(
  {
    description:
      "Save a sandbox's disks as a snapshot. Unless rootOnly is true it includes /data and any credentials under HOME.",
    input: object({
      idempotencyKey: idempotencyKey(),
      machineId: machineId(),
      name: string({ minLength: 1 }),
      description: string().optional(),
      rootOnly: boolean().optional(),
    }),
    output: SnapshotResult,
    approval: always(),
  },
  async (context: Mutation, input) =>
    logged(
      context,
      { action: "snapshot", summary: "Saved snapshot", machineId: input.machineId },
      async (): Promise<SnapshotResult> => {
        const data = await instaboxRequest(client(context), machinePath(input.machineId, "/snapshots"), {
          method: "POST",
          headers: idempotent(input.idempotencyKey),
          body: compact({ name: input.name, description: input.description, rootOnly: input.rootOnly }),
        });
        const snapshot = normalizeSnapshot(asRecord(data.snapshot) ?? data);
        return { ok: snapshot.status !== "failed", snapshot };
      },
      (result) => (result.ok ? {} : { status: "failed" }),
    ),
);

export const deleteSnapshot = mutation(
  {
    description: "Permanently delete a snapshot. Sandboxes created from it are not affected.",
    input: object({ idempotencyKey: idempotencyKey(), snapshotId: string({ minLength: 1 }) }),
    output: DeleteSnapshotResult,
    approval: always(),
  },
  async (context: Mutation, input) =>
    logged(
      context,
      { action: "delete_snapshot", summary: "Deleted snapshot" },
      async (): Promise<DeleteSnapshotResult> => {
        await instaboxRequest(client(context), snapshotPath(input.snapshotId), {
          method: "DELETE",
          headers: { ...idempotent(input.idempotencyKey), "X-Confirm-Delete": input.snapshotId },
        });
        return { ok: true, snapshotId: input.snapshotId };
      },
    ),
);

const UNUSABLE_STREAM_TOOLS = new Set([
  "openMachineTerminal",
  "openMachineVnc",
  "openOrcaTunnel",
]);

const SENSITIVE_OPENAPI_READS = new Set([
  "getMachineFiles",
  "downloadMachineFile",
  "getSnapshotFiles",
  "getImageFiles",
  "downloadExport",
  "listProcesses",
  "getOrgInviteCode",
  "listExecHistory",
  "getExecHistoryEntry",
]);

export default defineApp(requirements, async ({ user, cache, fetch, signal }) => ({
  tools: router({
    getDashboard,
    getMachineDetail,
    listMachines,
    listMachineFiles,
    listExecHistory,
    getUsage,
    getOperation,
    listActivity,
    createMachine,
    startMachine,
    stopMachine,
    suspendMachine,
    resumeMachine,
    wakeMachine,
    forkMachine,
    restoreMachine,
    updateMachine,
    deleteMachine,
    execCommand,
    publishPort,
    unpublishPort,
    createDesktopLink,
    revokeDesktopLinks,
    createSshToken,
    createSnapshot,
    deleteSnapshot,
    // Every other API-key endpoint, generated from InstaBox's own API definition.
    api: withApprovals(
      renameTools(
        liveOpenapiRouter({
          ...instaboxOpenapiOptions,
          cache,
          fetch,
          signal,
          account: user?.accounts.instabox,
        }),
        (name) => (UNUSABLE_STREAM_TOOLS.has(name.split(".").pop() ?? "") ? undefined : name),
      ),
      (tool, name) =>
        tool.kind === "mutation" || SENSITIVE_OPENAPI_READS.has(name.split(".").pop() ?? "")
          ? always()
          : undefined,
    ),
  }),
}));
