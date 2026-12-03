import type { Sql, SqlReader } from "apps";
import { INSTABOX_API_BASE } from "./provider.js";
import type {
  ActivityEntry,
  ExecHistoryItem,
  FileItem,
  FilesListing,
  MachineSummary,
  OperationResult,
  PublicPortEntry,
  SnapshotSummary,
  TemplateSummary,
  UsageSummary,
} from "./schema.js";

// ---------------------------------------------------------------- HTTP

const SAFE_ERROR_MESSAGES: ReadonlyMap<string, string> = new Map([
  ["missing_key", "No InstaBox API key was sent. Reconnect your account in Executor."],
  ["malformed_key", "The InstaBox API key is malformed. Reconnect your account in Executor."],
  ["invalid_key", "InstaBox rejected the API key. Reconnect your account in Executor."],
  ["expired_key", "Your InstaBox API key has expired. Connect a new key in Executor."],
  ["revoked_key", "Your InstaBox API key was revoked. Connect a new key in Executor."],
  ["missing_scope", "Your InstaBox API key lacks a scope this action needs."],
  ["permission_denied", "InstaBox denied permission for this action."],
  ["account_disabled", "This InstaBox account is disabled."],
  ["bad_request", "InstaBox rejected the request parameters."],
  ["unknown_field", "InstaBox did not recognize a field in the request."],
  ["spec_not_allowed", "Your InstaBox plan does not allow that size or setting."],
  ["template_not_allowed", "Your InstaBox plan does not allow that template."],
  ["invalid_guest_user", "The guest user name is not valid."],
  ["vault_unavailable", "The InstaBox vault is not available."],
  ["not_found", "The requested sandbox or resource was not found."],
  ["operation_conflict", "The sandbox's current state or a running operation conflicts with this action."],
  ["idempotency_conflict", "This idempotency key was already used with a different request."],
  ["delete_confirmation_required", "InstaBox needs a matching delete confirmation. Nothing was deleted."],
  ["machine_not_running", "The sandbox is not running. Start or resume it first."],
  ["desktop_not_running", "The sandbox desktop is not running."],
  ["private_ports_unavailable", "Private ports are not available for this sandbox."],
  ["minimum_lease_required", "This size has a minimum lease. Retry with acceptMinimumLease."],
  ["quota_exceeded", "An InstaBox plan quota was reached."],
  ["rate_limited", "InstaBox rate limit reached. Wait a moment and retry."],
  ["limit_exceeded", "An InstaBox limit was exceeded."],
  ["no_capacity", "InstaBox has no capacity for this right now. Retry shortly."],
  ["host_unavailable", "The sandbox's host is unavailable. Retry shortly."],
  ["payment_method_required", "InstaBox needs a payment method for this action."],
  ["subscription_required", "This action needs an InstaBox subscription."],
  ["credit_exhausted", "Your InstaBox credit is used up."],
  ["spend_limit_reached", "Your InstaBox spend limit was reached."],
  ["too_large", "The payload or file is too large for this endpoint."],
  ["service_unavailable", "InstaBox is temporarily unavailable. Retry shortly."],
]);

function safeStatusMessage(status: number): string {
  switch (status) {
    case 400:
      return "InstaBox rejected the request parameters (HTTP 400).";
    case 401:
      return "InstaBox rejected the API key. Reconnect your account in Executor (HTTP 401).";
    case 402:
      return "InstaBox billing is required for this action (HTTP 402).";
    case 403:
      return "Your InstaBox API key lacks permission for this action (HTTP 403).";
    case 404:
      return "The requested sandbox or resource was not found (HTTP 404).";
    case 409:
      return "The sandbox is in a conflicting state for this action (HTTP 409).";
    case 413:
      return "The payload or file is too large for this endpoint (HTTP 413).";
    case 429:
      return "InstaBox rate or plan limit reached. Wait a moment and retry (HTTP 429).";
    case 502:
    case 503:
    case 504:
      return `InstaBox is temporarily unavailable (HTTP ${status}). Retry shortly.`;
    default:
      return `InstaBox request failed with HTTP ${status}.`;
  }
}

function safeUpstreamError(value: unknown, fallback: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const record = asRecord(value);
  if (record) {
    const code = str(record.code);
    if (code && SAFE_ERROR_MESSAGES.has(code)) return SAFE_ERROR_MESSAGES.get(code);
    if (code || str(record.message)) return fallback;
    return undefined;
  }
  if (typeof value === "string") return SAFE_ERROR_MESSAGES.get(value) ?? fallback;
  return fallback;
}

export class InstaboxApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | undefined;
  readonly retryable: boolean;
  readonly operationId: string | undefined;

  constructor(details: {
    status: number;
    code: string;
    message: string;
    requestId?: string | undefined;
    retryable?: boolean;
    operationId?: string | undefined;
  }) {
    super(details.message);
    this.name = "InstaboxApiError";
    this.status = details.status;
    this.code = details.code;
    this.requestId = details.requestId;
    this.retryable = details.retryable ?? false;
    this.operationId = details.operationId;
  }
}

export interface InstaboxClient {
  readonly token: string;
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly signal: AbortSignal;
}

export interface InstaboxRequestOptions {
  readonly method?: "GET" | "POST" | "PATCH" | "DELETE";
  readonly query?: Readonly<Record<string, string | number | undefined>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Readonly<Record<string, unknown>>;
}

const SAFE_REQUEST_ID = /^[A-Za-z0-9_.:-]{1,100}$/;
const SAFE_ERROR_OPERATION_ID = /^op_[A-Za-z0-9_-]{1,80}$/;

const matching = (value: unknown, pattern: RegExp): string | undefined =>
  typeof value === "string" && pattern.test(value) ? value : undefined;

/**
 * One InstaBox API call. `204 No Content` returns `{}`. Failures throw `InstaboxApiError`
 * with fixed messages, so upstream text never reaches logs or screens.
 */
export async function instaboxRequest(
  client: InstaboxClient,
  path: string,
  options: InstaboxRequestOptions = {},
): Promise<Record<string, unknown>> {
  const url = new URL(`${INSTABOX_API_BASE}${path}`);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
  }

  const init: RequestInit = {
    method: options.method ?? "GET",
    headers: {
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
      "X-API-Key": client.token,
    },
    // The API never redirects; following one could send the key to another host.
    redirect: "manual",
    signal: client.signal,
  };
  if (options.body) init.body = JSON.stringify(options.body);

  const response = await client.fetch(url.toString(), init);
  if (response.status === 204) return {};

  const raw = await response.text();
  let data: Record<string, unknown> | undefined;
  try {
    data = asRecord(JSON.parse(raw));
  } catch {
    data = undefined;
  }

  if (!response.ok) {
    const error = asRecord(data?.error);
    const rawCode = str(error?.code);
    const code = rawCode && SAFE_ERROR_MESSAGES.has(rawCode) ? rawCode : "http_error";
    throw new InstaboxApiError({
      status: response.status,
      code,
      message: SAFE_ERROR_MESSAGES.get(code) ?? safeStatusMessage(response.status),
      requestId:
        matching(error?.requestId, SAFE_REQUEST_ID) ??
        matching(response.headers.get("x-request-id"), SAFE_REQUEST_ID),
      retryable: error?.retryable === true,
      operationId: matching(error?.operationId, SAFE_ERROR_OPERATION_ID),
    });
  }
  if (!data) {
    throw new InstaboxApiError({
      status: response.status,
      code: "invalid_response",
      message: "InstaBox returned a response that is not a JSON object.",
    });
  }
  return data;
}

// ---------------------------------------------------------------- Paths
// IDs are validated before they reach a URL, so no input can address another route.

export const VALID_MACHINE_ID = /^m_[a-z2-7]{26}$/;
export const VALID_SNAPSHOT_ID = /^(sn|im)_[a-z2-7]{26}$/;
export const VALID_SNAPSHOT_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const VALID_OPERATION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function machinePath(machineId: string, suffix = ""): string {
  if (!VALID_MACHINE_ID.test(machineId)) {
    throw new Error("Invalid sandbox ID. Expected m_ followed by 26 characters.");
  }
  return `/v1/machines/${machineId}${suffix}`;
}

export function snapshotPath(snapshotId: string): string {
  if (!VALID_SNAPSHOT_ID.test(snapshotId)) {
    throw new Error("Invalid snapshot ID. Expected sn_ or im_ followed by 26 characters.");
  }
  return `/v1/snapshots/${snapshotId}`;
}

export function operationPath(operationId: string): string {
  if (!VALID_OPERATION_ID.test(operationId)) throw new Error("Invalid operation ID.");
  return `/v1/operations/${operationId}`;
}

// ---------------------------------------------------------------- Coercion

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function asRecords(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.map(asRecord).filter((item): item is Record<string, unknown> => item !== undefined);
}

export function str(value: unknown): string | undefined {
  if (typeof value === "string") return value === "" ? undefined : value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

export function num(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/** Drop `undefined` keys so results are plain JSON. */
export function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

// ---------------------------------------------------------------- Redaction

/** Scrub tokens from free-form text displayed in responses. */
export function scrubSecrets(text: string): string {
  return text
    .replace(/token=[^&#\s"']+/gi, "token=[redacted]")
    .replace(/(X-API-Key["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1[redacted]")
    .replace(/\bBearer\s+[^\s"']+/gi, "Bearer [redacted]")
    .replace(/\b(ibk|iboa|ibpv|ibp|ibssh|ibsec|iboc|ibor|ibt|ibapp|ibc|ibg|ibi)_[A-Za-z0-9_-]+/g, "$1_[redacted]");
}

function safeStr(value: unknown): string | undefined {
  const s = str(value);
  return s ? scrubSecrets(s) : undefined;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

// ---------------------------------------------------------------- Normalizers
// Each one copies named fields only, so unexpected secrets never pass through.

function normalizeMetadata(value: unknown): Record<string, string> | undefined {
  const metadata = asRecord(value);
  if (!metadata) return undefined;
  return Object.fromEntries(
    Object.entries(metadata)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .map(([key, entry]) => [key, scrubSecrets(entry)]),
  );
}

export function normalizeMachine(value: unknown): MachineSummary {
  const raw = asRecord(value) ?? {};
  const runtime = asRecord(raw.runtime);
  const spec = asRecord(raw.spec);
  const template = asRecord(raw.template);
  const id = str(raw.id) ?? "";
  return compact<MachineSummary>({
    id,
    name: safeStr(raw.name) ?? id,
    state: str(raw.state) ?? "unknown",
    desiredState: str(raw.desiredState),
    ready: runtime?.ready === true,
    hostUnreachable: bool(runtime?.hostUnreachable),
    processesPreserved: bool(runtime?.processesPreserved),
    vcpus: num(spec?.vcpus),
    memMiB: num(spec?.memMiB),
    persistentDiskGiB: num(spec?.persistentDiskGiB),
    rootDiskGiB: num(spec?.rootDiskGiB),
    gpuType: str(spec?.gpuType),
    gpus: num(spec?.gpus),
    templateId: str(template?.id),
    templateVersion: str(template?.version),
    snapshotId: str(asRecord(raw.snapshot)?.id) ?? str(asRecord(raw.image)?.id),
    autoSuspendAfterSeconds: num(raw.autoSuspendAfterSeconds),
    maxRunMinutes: num(raw.maxRunMinutes),
    suspendable: bool(raw.suspendable),
    free: bool(raw.free),
    guestUser: str(raw.guestUser),
    operationId: str(raw.operationId),
    lastErrorMessage: safeUpstreamError(raw.lastError, "InstaBox reported a sandbox error."),
    createdAt: str(raw.createdAt),
    updatedAt: str(raw.updatedAt),
    readyAt: str(raw.readyAt),
    runStartedAt: str(raw.runStartedAt),
    archiveAt: str(raw.archiveAt),
    deleteAt: str(raw.deleteAt),
    metadata: normalizeMetadata(raw.metadata),
  });
}

export function normalizeUsage(value: unknown): UsageSummary {
  const raw = asRecord(value) ?? {};
  const limits = asRecord(raw.limits);
  return compact<UsageSummary>({
    available: true,
    machines: num(raw.machines),
    snapshots: num(raw.snapshots) ?? num(raw.images),
    storedBytes: num(raw.storedBytes),
    logicalBytes: num(raw.logicalBytes),
    allocatedDiskGiB: num(raw.allocatedDiskGiB),
    maxMachines: num(limits?.maxMachines),
    maxSnapshots: num(limits?.maxSnapshots) ?? num(limits?.maxImages),
    maxStoredGiB: num(limits?.maxStoredGiB),
    liveSnapshots: bool(limits?.liveSnapshots),
  });
}

export function normalizeTemplate(value: unknown): TemplateSummary {
  const raw = asRecord(value) ?? {};
  const spec = asRecord(raw.defaultSpec);
  return compact<TemplateSummary>({
    id: str(raw.id) ?? "",
    version: str(raw.version) ?? "",
    description: safeStr(raw.description),
    os: str(raw.os),
    arch: str(raw.arch),
    default: raw.default === true,
    // Older servers omit `creatable`; there, only hidden templates are refused.
    creatable: bool(raw.creatable) ?? raw.hidden !== true,
    gpu: raw.gpu === true,
    defaultVcpus: num(spec?.vcpus),
    defaultMemMiB: num(spec?.memMiB),
    defaultDiskGiB: num(spec?.persistentDiskGiB),
  });
}

export function normalizeSnapshot(value: unknown): SnapshotSummary {
  const raw = asRecord(value) ?? {};
  const id = str(raw.id) ?? "";
  return compact<SnapshotSummary>({
    id,
    name: safeStr(raw.name) ?? id,
    status: str(raw.status) ?? "unknown",
    description: safeStr(raw.description),
    sourceMachineId: str(raw.sourceMachineId),
    rootSizeBytes: num(raw.rootSizeBytes),
    dataSizeBytes: num(raw.dataSizeBytes),
    createdAt: str(raw.createdAt),
    error: safeUpstreamError(raw.error, "InstaBox reported a snapshot failure."),
  });
}

/**
 * `token` is never copied. `tokenUrl` is kept only for the publish that asked for it
 * (`includeTokenUrl`), never for listings.
 */
export function normalizePublicPort(value: unknown, options: { includeTokenUrl?: boolean } = {}): PublicPortEntry {
  const raw = asRecord(value) ?? {};
  return compact<PublicPortEntry>({
    id: str(raw.id) ?? "",
    port: num(raw.port) ?? 0,
    name: safeStr(raw.name),
    url: safeStr(raw.url) ?? "",
    access: str(raw.access) ?? "unknown",
    protocol: str(raw.protocol),
    tokenUrl: options.includeTokenUrl ? str(raw.tokenUrl) : undefined,
    createdAt: str(raw.createdAt),
  });
}

/** Output streams in history entries are deliberately dropped. */
export function normalizeExecHistory(value: unknown): ExecHistoryItem {
  const raw = asRecord(value) ?? {};
  return compact<ExecHistoryItem>({
    id: str(raw.id) ?? "",
    command: safeStr(raw.command) ?? "",
    cwd: safeStr(raw.cwd),
    status: str(raw.status) ?? "unknown",
    exitCode: num(raw.exitCode),
    timedOut: raw.timedOut === true,
    durationMs: num(raw.durationMs),
    startedAt: str(raw.startedAt),
    endedAt: str(raw.endedAt),
  });
}

function normalizeFileItem(value: unknown): FileItem {
  const raw = asRecord(value) ?? {};
  return compact<FileItem>({
    name: str(raw.name) ?? "",
    type: str(raw.type) ?? "other",
    size: num(raw.size) ?? 0,
    mode: str(raw.mode) ?? "",
    modTime: str(raw.modTime) ?? "",
    target: str(raw.target),
  });
}

/** File `content` is returned exactly as stored: it is what the caller asked to read. */
export function normalizeFilesListing(value: unknown): FilesListing {
  const raw = asRecord(value) ?? {};
  return compact<FilesListing>({
    path: str(raw.path) ?? "/",
    type: str(raw.type) ?? "other",
    size: num(raw.size) ?? 0,
    mode: str(raw.mode) ?? "",
    modTime: str(raw.modTime) ?? "",
    binary: bool(raw.binary),
    truncated: bool(raw.truncated),
    content: typeof raw.content === "string" ? raw.content : undefined,
    entries: asRecords(raw.entries).map(normalizeFileItem),
  });
}

/** Accepts an Operation (most lifecycle calls) or a bare Machine (wake, synchronous updates). */
export function normalizeOperationResult(value: unknown, fallbackMachineId?: string): OperationResult {
  const raw = asRecord(value) ?? {};
  const id = str(raw.id);
  if (id && VALID_MACHINE_ID.test(id)) {
    return { ok: true, machineId: id, machine: normalizeMachine(raw) };
  }
  const machine = asRecord(raw.machine) ? normalizeMachine(raw.machine) : undefined;
  const state = str(raw.state);
  return compact<OperationResult>({
    ok: state !== "failed",
    operationId: id,
    type: str(raw.type),
    state,
    phase: safeStr(raw.phase),
    machineId: str(raw.machineId) ?? (machine?.id || fallbackMachineId),
    machine,
    errorMessage: safeUpstreamError(raw.error, "InstaBox reported an operation failure."),
  });
}

// ---------------------------------------------------------------- Activity log
// Rows hold only fixed action descriptions and validated sandbox IDs. Commands, environment
// values, URLs, tokens, port names and upstream error text are never stored.

export interface NewActivity {
  readonly action: string;
  readonly summary: string;
  readonly status: string;
  readonly machineId?: string | undefined;
}

export function recordActivity(sql: Sql, accountId: string, entry: NewActivity): void {
  const safeMachineId = entry.machineId && VALID_MACHINE_ID.test(entry.machineId) ? entry.machineId : null;
  sql.exec(
    "INSERT INTO activity_log (id, account_id, machine_id, action, summary, status, created_at) VALUES (?, ?, ?, ?, ?, ?, CAST(? AS INTEGER))",
    crypto.randomUUID(),
    accountId,
    safeMachineId,
    entry.action,
    truncate(scrubSecrets(entry.summary), 180),
    entry.status,
    Date.now(),
  );
}

export function readActivity(
  sql: SqlReader,
  accountId: string,
  opts: { machineId?: string | undefined; limit?: number | undefined } = {},
): ActivityEntry[] {
  const limit = Math.min(100, Math.max(1, Math.trunc(opts.limit ?? 30) || 1));
  const byMachine = opts.machineId !== undefined;
  const rows = sql
    .exec(
      `SELECT id, machine_id, action, summary, status, created_at FROM activity_log WHERE account_id = ?${
        byMachine ? " AND machine_id = ?" : ""
      } ORDER BY created_at DESC LIMIT CAST(? AS INTEGER)`,
      ...(byMachine ? [accountId, opts.machineId as string, limit] : [accountId, limit]),
    )
    .toArray();
  return rows.map((row) =>
    compact<ActivityEntry>({
      id: String(row.id),
      machineId: str(row.machine_id),
      action: String(row.action),
      summary: String(row.summary),
      status: String(row.status),
      createdAt: Number(row.created_at),
    }),
  );
}
