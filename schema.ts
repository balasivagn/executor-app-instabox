// Shared by the server and the browser UI: import only from "apps".
import { array, boolean, number, object, record, string, type Infer } from "apps";

export const MachineSummary = object({
  id: string(),
  name: string(),
  state: string(),
  desiredState: string().optional(),
  ready: boolean(),
  hostUnreachable: boolean().optional(),
  processesPreserved: boolean().optional(),
  vcpus: number().optional(),
  memMiB: number().optional(),
  persistentDiskGiB: number().optional(),
  rootDiskGiB: number().optional(),
  gpuType: string().optional(),
  gpus: number().optional(),
  templateId: string().optional(),
  templateVersion: string().optional(),
  snapshotId: string().optional(),
  /** Idle seconds before auto-pause. Absent or 0 means auto-pause is off. */
  autoSuspendAfterSeconds: number().optional(),
  /** Maximum continuous runtime in minutes; -1 is unlimited. */
  maxRunMinutes: number().optional(),
  suspendable: boolean().optional(),
  free: boolean().optional(),
  guestUser: string().optional(),
  operationId: string().optional(),
  lastErrorMessage: string().optional(),
  createdAt: string().optional(),
  updatedAt: string().optional(),
  readyAt: string().optional(),
  runStartedAt: string().optional(),
  archiveAt: string().optional(),
  deleteAt: string().optional(),
  metadata: record(string()).optional(),
});
export type MachineSummary = Infer<typeof MachineSummary>;

export const UsageSummary = object({
  available: boolean(),
  message: string().optional(),
  machines: number().optional(),
  snapshots: number().optional(),
  storedBytes: number().optional(),
  logicalBytes: number().optional(),
  allocatedDiskGiB: number().optional(),
  maxMachines: number().optional(),
  maxSnapshots: number().optional(),
  maxStoredGiB: number().optional(),
  liveSnapshots: boolean().optional(),
});
export type UsageSummary = Infer<typeof UsageSummary>;

export const TemplateSummary = object({
  id: string(),
  version: string(),
  description: string().optional(),
  os: string().optional(),
  arch: string().optional(),
  default: boolean(),
  creatable: boolean(),
  gpu: boolean(),
  defaultVcpus: number().optional(),
  defaultMemMiB: number().optional(),
  defaultDiskGiB: number().optional(),
});
export type TemplateSummary = Infer<typeof TemplateSummary>;

export const SnapshotSummary = object({
  id: string(),
  name: string(),
  status: string(),
  description: string().optional(),
  sourceMachineId: string().optional(),
  rootSizeBytes: number().optional(),
  dataSizeBytes: number().optional(),
  createdAt: string().optional(),
  error: string().optional(),
});
export type SnapshotSummary = Infer<typeof SnapshotSummary>;

export const PublicPortEntry = object({
  id: string(),
  port: number(),
  name: string().optional(),
  url: string(),
  access: string(),
  protocol: string().optional(),
  /** Secret. Only in the result of the publish that created or rotated a private port's token. */
  tokenUrl: string().optional(),
  createdAt: string().optional(),
});
export type PublicPortEntry = Infer<typeof PublicPortEntry>;

export const ExecHistoryItem = object({
  id: string(),
  command: string(),
  cwd: string().optional(),
  status: string(),
  exitCode: number().optional(),
  timedOut: boolean(),
  durationMs: number().optional(),
  startedAt: string().optional(),
  endedAt: string().optional(),
});
export type ExecHistoryItem = Infer<typeof ExecHistoryItem>;

export const FileItem = object({
  name: string(),
  type: string(),
  size: number(),
  mode: string(),
  modTime: string(),
  target: string().optional(),
});
export type FileItem = Infer<typeof FileItem>;

export const FilesListing = object({
  path: string(),
  type: string(),
  size: number(),
  mode: string(),
  modTime: string(),
  binary: boolean().optional(),
  truncated: boolean().optional(),
  content: string().optional(),
  entries: array(FileItem),
});
export type FilesListing = Infer<typeof FilesListing>;

export const ActivityEntry = object({
  id: string(),
  machineId: string().optional(),
  action: string(),
  summary: string(),
  status: string(),
  createdAt: number(),
});
export type ActivityEntry = Infer<typeof ActivityEntry>;

export const DashboardData = object({
  machines: array(MachineSummary),
  usage: UsageSummary,
  snapshots: array(SnapshotSummary),
  snapshotsAvailable: boolean(),
  templates: array(TemplateSummary),
  templatesAvailable: boolean(),
  recentActivity: array(ActivityEntry),
  fetchedAt: number(),
});
export type DashboardData = Infer<typeof DashboardData>;

export const MachineDetailData = object({
  machine: MachineSummary,
  ports: array(PublicPortEntry),
  portsEnabled: boolean(),
  portsAvailable: boolean(),
  recentActivity: array(ActivityEntry),
  fetchedAt: number(),
});
export type MachineDetailData = Infer<typeof MachineDetailData>;

export const ExecHistoryResult = object({
  commands: array(ExecHistoryItem),
});
export type ExecHistoryResult = Infer<typeof ExecHistoryResult>;

export const ListMachinesResult = object({
  machines: array(MachineSummary),
  nextCursor: string().optional(),
});
export type ListMachinesResult = Infer<typeof ListMachinesResult>;

// ---------------------------------------------------------------- Mutation results

export const OperationResult = object({
  ok: boolean(),
  operationId: string().optional(),
  type: string().optional(),
  state: string().optional(),
  phase: string().optional(),
  machineId: string().optional(),
  machine: MachineSummary.optional(),
  errorMessage: string().optional(),
});
export type OperationResult = Infer<typeof OperationResult>;

export const ExecCommandResult = object({
  /** True when the command exited 0 within its time limit. */
  ok: boolean(),
  exitCode: number(),
  stdout: string(),
  stderr: string(),
  timedOut: boolean(),
  truncated: boolean(),
  signal: string().optional(),
  oomKilled: boolean().optional(),
  invalidUtf8: boolean().optional(),
});
export type ExecCommandResult = Infer<typeof ExecCommandResult>;

export const PublishPortResult = object({
  ok: boolean(),
  port: PublicPortEntry,
});
export type PublishPortResult = Infer<typeof PublishPortResult>;

export const UnpublishPortResult = object({
  ok: boolean(),
  machineId: string(),
  port: number(),
});
export type UnpublishPortResult = Infer<typeof UnpublishPortResult>;

export const DesktopStreamResult = object({
  ok: boolean(),
  url: string(),
  expiresAt: string(),
});
export type DesktopStreamResult = Infer<typeof DesktopStreamResult>;

export const RevokeDesktopResult = object({
  ok: boolean(),
  machineId: string(),
});
export type RevokeDesktopResult = Infer<typeof RevokeDesktopResult>;

export const SshTokenResult = object({
  ok: boolean(),
  id: string(),
  name: string().optional(),
  host: string(),
  port: number(),
  token: string(),
  command: string(),
  expiresAt: string().optional(),
  hostKeyFingerprint: string().optional(),
});
export type SshTokenResult = Infer<typeof SshTokenResult>;

export const SnapshotResult = object({
  ok: boolean(),
  snapshot: SnapshotSummary,
});
export type SnapshotResult = Infer<typeof SnapshotResult>;

export const DeleteSnapshotResult = object({
  ok: boolean(),
  snapshotId: string(),
});
export type DeleteSnapshotResult = Infer<typeof DeleteSnapshotResult>;
