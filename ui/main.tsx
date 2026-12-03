import {
  StrictMode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type FormEvent,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { array } from "apps";
import { createAppClient, mutationReference, queryReference } from "apps/client";
import { useAppQuery } from "apps/react";
import type {
  createDesktopLink,
  createMachine,
  createSnapshot,
  createSshToken,
  deleteMachine,
  deleteSnapshot,
  execCommand,
  forkMachine,
  getDashboard,
  getMachineDetail,
  getOperation,
  getUsage,
  listActivity,
  listExecHistory,
  listMachineFiles,
  listMachines,
  publishPort,
  restoreMachine,
  resumeMachine,
  revokeDesktopLinks,
  startMachine,
  stopMachine,
  suspendMachine,
  unpublishPort,
  updateMachine,
  wakeMachine,
} from "../index.js";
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
  type ExecHistoryItem,
  type FileItem,
  type MachineSummary,
  type SnapshotSummary,
  type TemplateSummary,
} from "../schema.js";
import "./style.css";

// ---------------------------------------------------------------- Client and operations

const client = createAppClient();

const reads = {
  dashboard: queryReference<typeof getDashboard>("getDashboard"),
  detail: queryReference<typeof getMachineDetail>("getMachineDetail"),
  machines: queryReference<typeof listMachines>("listMachines"),
  files: queryReference<typeof listMachineFiles>("listMachineFiles"),
  history: queryReference<typeof listExecHistory>("listExecHistory"),
  usage: queryReference<typeof getUsage>("getUsage"),
  operation: queryReference<typeof getOperation>("getOperation"),
  activity: queryReference<typeof listActivity>("listActivity"),
};

const writes = {
  create: mutationReference<typeof createMachine>("createMachine"),
  start: mutationReference<typeof startMachine>("startMachine"),
  stop: mutationReference<typeof stopMachine>("stopMachine"),
  suspend: mutationReference<typeof suspendMachine>("suspendMachine"),
  resume: mutationReference<typeof resumeMachine>("resumeMachine"),
  wake: mutationReference<typeof wakeMachine>("wakeMachine"),
  fork: mutationReference<typeof forkMachine>("forkMachine"),
  restore: mutationReference<typeof restoreMachine>("restoreMachine"),
  update: mutationReference<typeof updateMachine>("updateMachine"),
  remove: mutationReference<typeof deleteMachine>("deleteMachine"),
  exec: mutationReference<typeof execCommand>("execCommand"),
  publishPort: mutationReference<typeof publishPort>("publishPort"),
  unpublishPort: mutationReference<typeof unpublishPort>("unpublishPort"),
  desktopLink: mutationReference<typeof createDesktopLink>("createDesktopLink"),
  revokeDesktop: mutationReference<typeof revokeDesktopLinks>("revokeDesktopLinks"),
  sshToken: mutationReference<typeof createSshToken>("createSshToken"),
  snapshot: mutationReference<typeof createSnapshot>("createSnapshot"),
  removeSnapshot: mutationReference<typeof deleteSnapshot>("deleteSnapshot"),
};

/** One shared live subscription for the whole page. */
const dashboardAtom = client.queryAtom(reads.dashboard, {}, DashboardData);

// ---------------------------------------------------------------- Requests

/** Drop `undefined` fields: the client rejects inputs that are not plain JSON. */
function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

const pendingKeys = new Map<string, string>();

/**
 * Send with an idempotency key bound to the exact action and payload for as long as this page is
 * open. Retrying an unresolved request reuses the key; a different machine, action or input gets
 * a new one. Memory only.
 */
async function keyed<T>(
  scope: string,
  action: string,
  payload: object,
  send: (idempotencyKey: string) => Promise<T>,
): Promise<T> {
  const slot = `${scope}\0${JSON.stringify([action, payload])}`;
  const key = pendingKeys.get(slot) ?? crypto.randomUUID();
  pendingKeys.set(slot, key);
  const result = await send(key);
  pendingKeys.delete(slot);
  return result;
}

/** Fixed text only. Executor gives app pages a reason, never upstream messages or secrets. */
function errorMessage(error: unknown, hint = ""): string {
  const { reason, _tag: tag } = (typeof error === "object" && error !== null ? error : {}) as {
    reason?: unknown;
    _tag?: unknown;
  };
  if (tag === "UiUnauthorized") return "Your Executor session ended. Reload this page to sign in again.";
  if (tag === "UiDeploymentChanged") return "This app was updated. Reload the page, then try again.";
  if (reason === "account_required") return "Connect your InstaBox account in Executor, then try again.";
  const text =
    reason === "operation_failed"
      ? "This didn't complete. Approval may have been declined, or your API key, plan or the sandbox's current state doesn't allow it."
      : "Executor couldn't be reached, so the result is unknown.";
  return hint ? `${text} ${hint}` : text;
}

const SAFE_RETRY =
  "Trying again from this open page reuses the same request key. If you reload first, check the list before trying again.";
const NOT_REPEATABLE = "It may still have taken effect, so check before trying again.";

// ---------------------------------------------------------------- Domain rules

const RUNNING = "running";
const STATE_GROUPS: Readonly<Record<string, readonly string[]>> = {
  running: ["creating", "starting", "running", "resuming"],
  paused: ["suspending", "suspended"],
  stopped: ["stopping", "stopped"],
  error: ["error"],
};
const SETTLED_STATES = new Set(["running", "suspended", "stopped", "error"]);

const PROGRESS: Readonly<Record<string, string>> = {
  create: "Creating",
  start: "Starting",
  stop: "Stopping",
  suspend: "Pausing",
  resume: "Resuming",
  delete: "Deleting",
  restore: "Restoring",
  resize: "Resizing",
  move: "Moving",
  migrate: "Moving",
};

/** The operation behind a state that is still changing. */
const STATE_OPERATIONS: Readonly<Record<string, string>> = {
  creating: "create",
  starting: "start",
  stopping: "stop",
  suspending: "suspend",
  resuming: "resume",
  deleting: "delete",
};
/** Long polls hold a connection each, so only a few run at once. */
const MAX_FOLLOWED = 3;

const MACHINE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/i;
const SNAPSHOT_NAME = /^(?!sn_|im_)[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** `getDashboard` returns one page of this size; `listMachines` reads the rest. */
const DASHBOARD_PAGE = 100;

const isTerminal = (result: OperationResult) =>
  !result.ok || result.state === "succeeded" || result.state === "failed";

/** A machine record and the host time it was read at. */
type Seen = { readonly machine: MachineSummary; readonly at: number };

/** Keep one whole record, so fields InstaBox cleared stay cleared. `updatedAt` decides, then read time. */
function fresher(current: Seen | undefined, next: Seen): Seen {
  if (!current) return next;
  const a = toMs(current.machine.updatedAt);
  const b = toMs(next.machine.updatedAt);
  if (a !== undefined && b !== undefined && a !== b) return b > a ? next : current;
  return next.at >= current.at ? next : current;
}

function newest<T extends { fetchedAt: number }>(a: T | undefined, b: T | undefined): T | undefined {
  if (!a || !b) return a ?? b;
  return b.fetchedAt > a.fetchedAt ? b : a;
}

/** Why this app can't create from a template, when it can't. */
function templateBlocked(template: TemplateSummary): string | undefined {
  if (!template.creatable) return "No longer offered";
  if (template.gpu) return "GPU sandboxes can't be created here yet";
  if (template.os === "macos") return "macOS sandboxes can't be created here yet";
  return undefined;
}

const templateRef = (template: TemplateSummary) =>
  template.version ? `${template.id}@${template.version}` : template.id;

// ---------------------------------------------------------------- Formatting

function toMs(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function agoText(value: string | number | undefined, now: number): string {
  const at = toMs(value);
  if (at === undefined) return "—";
  const diff = Math.max(0, now - at);
  if (diff < 45_000) return "just now";
  const minutes = Math.round(diff / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function dateText(value: string | number | undefined): string {
  const at = toMs(value);
  if (at === undefined) return "—";
  return new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function bytesText(bytes: number | undefined): string {
  if (bytes === undefined) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function secondsText(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  if (seconds < 172_800) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86_400)} days`;
}

const titleCase = (text: string) => text.charAt(0).toUpperCase() + text.slice(1).replace(/[-_]/g, " ");
const gib = (mib: number) => Number((mib / 1024).toFixed(2));

function specText(machine: MachineSummary): string {
  const gpus = machine.gpus ?? (machine.gpuType ? 1 : 0);
  return (
    [
      machine.vcpus !== undefined && `${machine.vcpus} vCPU`,
      machine.memMiB !== undefined && `${gib(machine.memMiB)} GiB`,
      gpus > 0 && `${gpus}× ${machine.gpuType?.toUpperCase() ?? ""} GPU`,
    ]
      .filter(Boolean)
      .join(" · ") || "Size unknown"
  );
}

const sourceText = (machine: MachineSummary) =>
  machine.snapshotId ? `Snapshot ${machine.snapshotId}` : (machine.templateId ?? "Unknown source");

/** Parse an optional whole number from a text field; `null` means the text is not valid. */
function wholeNumber(text: string, min: number, max: number): number | undefined | null {
  if (!text.trim()) return undefined;
  const value = Number(text);
  return Number.isInteger(value) && value >= min && value <= max ? value : null;
}

/** Memory is typed in GiB and sent in MiB. */
function memoryMiB(text: string): number | undefined | null {
  if (!text.trim()) return undefined;
  const value = Math.round(Number(text) * 1024);
  return Number.isFinite(value) && value >= 512 && value <= 131_072 ? value : null;
}

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

// ---------------------------------------------------------------- Shared page state

type Tone = "ok" | "warn" | "danger" | "info" | "neutral";

type Shell = {
  /** In-flight work by key, with the name of the action. */
  readonly busy: ReadonlyMap<string, string>;
  readonly begin: (key: string, what: string) => boolean;
  readonly end: (key: string) => void;
  readonly notify: (tone: Tone, text: string) => void;
  /** Take over the result of a lifecycle write: show the machine and follow the operation. */
  readonly accept: (result: OperationResult, done?: string) => void;
  readonly now: number;
};

const ShellContext = createContext<Shell | undefined>(undefined);

function useShell(): Shell {
  const shell = useContext(ShellContext);
  if (!shell) throw new Error("Shell context is missing.");
  return shell;
}

/**
 * Run one request at a time per key, with the error kept beside the control that caused it. The
 * lock is page-wide, so leaving a sandbox and coming back cannot start the same work twice.
 */
function useAction(key: string) {
  const { busy, begin, end, notify } = useShell();
  const [error, setError] = useState<string>();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = async <T,>(
    what: string,
    task: () => Promise<T>,
    hint = SAFE_RETRY,
  ): Promise<{ value: T; visible: boolean } | undefined> => {
    if (!begin(key, what)) return undefined;
    setError(undefined);
    try {
      const value = await task();
      return { value, visible: mounted.current };
    } catch (failure) {
      const message = errorMessage(failure, hint);
      if (mounted.current) setError(message);
      else notify("danger", `${what}: ${message}`);
      return undefined;
    } finally {
      end(key);
    }
  };
  return { running: busy.get(key), busy: busy.has(key), error, setError, run };
}

// ---------------------------------------------------------------- Controls

const TONES: Readonly<Record<Tone, string>> = {
  ok: "border-ok-line bg-ok-soft text-ok",
  warn: "border-warn-line bg-warn-soft text-warn",
  danger: "border-danger-line bg-danger-soft text-danger",
  info: "border-info-line bg-info-soft text-info",
  neutral: "border-line bg-sunken text-muted",
};

const BUTTONS = {
  plain: "border-line bg-white text-ink hover:border-line-strong hover:bg-sunken",
  primary: "border-transparent bg-brand text-white hover:bg-brand-hover",
  danger: "border-transparent bg-danger text-white hover:bg-danger-hover",
  quietDanger: "border-danger-line bg-white text-danger hover:bg-danger-soft",
} as const;

const focusRing = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand";
const inputClass =
  "h-9 w-full min-w-0 rounded-md border border-line-strong bg-white px-2.5 text-[13px] text-ink placeholder:text-faint focus-visible:border-brand focus-visible:outline-2 focus-visible:outline-sky/40 disabled:bg-sunken disabled:text-muted";
const areaClass = `${inputClass.replace("h-9", "min-h-16")} py-2 font-mono text-[12.5px]`;
const cardClass = "rounded-xl border border-line bg-white";

function Button({
  look = "plain",
  small,
  busy,
  children,
  disabled,
  className = "",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { look?: keyof typeof BUTTONS; small?: boolean; busy?: boolean }) {
  return (
    <button
      type="button"
      {...rest}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={`inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-md border font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 ${focusRing} ${
        small ? "h-7 px-2.5 text-[12px]" : "h-9 px-3.5 text-[13px]"
      } ${BUTTONS[look]} ${className}`}
    >
      {busy && <Spinner />}
      {children}
    </button>
  );
}

function Spinner() {
  return (
    <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" fill="none">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

/** The artwork of `icon.svg`, inline because the page bundle does not serve that file. */
function BoxMark({ className }: { className: string }) {
  return (
    <svg viewBox="0 0 64 64" className={className} aria-hidden="true">
      <rect width="64" height="64" rx="14" fill="#1e1b4b" />
      <path d="M32 10 51 21 32 32 13 21z" fill="#38bdf8" />
      <path d="M13 25 30 35v19L13 44z" fill="#f97316" />
      <path d="M51 25 34 35v19l17-10z" fill="#fb923c" />
    </svg>
  );
}

function Badge({ tone = "neutral", title, children }: { tone?: Tone; title?: string; children: ReactNode }) {
  return (
    <span
      title={title}
      className={`inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${TONES[tone]}`}
    >
      <span className="truncate">{children}</span>
    </span>
  );
}

const STATE_TONES: Readonly<Record<string, Tone>> = {
  running: "ok",
  ready: "ok",
  succeeded: "ok",
  ok: "ok",
  exited: "neutral",
  suspended: "info",
  stopped: "neutral",
  error: "danger",
  failed: "danger",
  deleting: "danger",
  lost: "danger",
  unreachable: "danger",
};

function StatePill({ state }: { state: string }) {
  const label = state === "suspended" ? "Paused" : state === "suspending" ? "Pausing" : titleCase(state);
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11.5px] font-medium before:h-1.5 before:w-1.5 before:rounded-full before:bg-current before:content-[''] ${
        TONES[STATE_TONES[state] ?? "warn"]
      }`}
    >
      {label}
    </span>
  );
}

function Notice({ tone, children, onDismiss }: { tone: Tone; children: ReactNode; onDismiss?: () => void }) {
  return (
    <div
      role={tone === "danger" ? "alert" : undefined}
      className={`flex items-start gap-3 rounded-lg border px-3.5 py-2.5 text-[12.5px] leading-relaxed ${TONES[tone]}`}
    >
      <div className="min-w-0 flex-1">{children}</div>
      {onDismiss && <DismissButton onClick={onDismiss} />}
    </div>
  );
}

function DismissButton({ onClick, label = "Dismiss" }: { onClick: () => void; label?: string }) {
  return (
    <button type="button" aria-label={label} onClick={onClick} className={`cursor-pointer rounded px-1 ${focusRing}`}>
      ✕
    </button>
  );
}

function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className={`${cardClass} px-6 py-12 text-center`}>
      <h3 className="text-[14px] font-semibold">{title}</h3>
      <div className="mx-auto mt-1.5 max-w-[460px] text-[13px] leading-relaxed text-muted">{children}</div>
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block min-w-0">
      <span className="mb-1 block text-[12px] font-medium text-muted">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[11.5px] leading-snug text-faint">{hint}</span>}
    </label>
  );
}

function Check({
  checked,
  onChange,
  disabled,
  children,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <label className="flex items-start gap-2 text-[13px] leading-snug">
      <input
        type="checkbox"
        className="mt-0.5 h-4 w-4 shrink-0 accent-brand"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className={disabled ? "text-faint" : ""}>{children}</span>
    </label>
  );
}

function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [state, setState] = useState<"copied" | "failed">();
  useEffect(() => {
    if (!state) return;
    const timer = window.setTimeout(() => setState(undefined), 1800);
    return () => window.clearTimeout(timer);
  }, [state]);
  return (
    <Button
      small
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setState("copied");
        } catch {
          setState("failed");
        }
      }}
    >
      {state === "copied" ? "Copied" : state === "failed" ? "Couldn't copy" : label}
    </Button>
  );
}

/** A one-time secret: masked until asked for, held only in the component that received it. */
function SecretRow({ label, value, openable }: { label: string; value: string; openable?: boolean }) {
  const [shown, setShown] = useState(false);
  return (
    <div>
      <span className="text-[11.5px] font-medium text-muted">{label}</span>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <code className="min-w-40 flex-1 break-all rounded-md border border-line bg-white px-2 py-1.5 text-[12px] text-ink">
          {shown ? value : "••••••••"}
        </code>
        <Button small aria-pressed={shown} onClick={() => setShown(!shown)}>
          {shown ? "Hide" : "Reveal"}
        </Button>
        <CopyButton value={value} />
        {openable && (
          <Button small look="primary" onClick={() => window.open(value, "_blank", "noopener,noreferrer")}>
            Open
          </Button>
        )}
      </div>
    </div>
  );
}

function SecretCard({ title, onClear, children }: { title: string; onClear: () => void; children: ReactNode }) {
  return (
    <div className="space-y-3 rounded-lg border border-warn-line bg-warn-soft p-3.5" role="status">
      <div className="flex items-start gap-3 text-warn">
        <p className="flex-1 text-[12.5px] leading-relaxed">
          <strong className="block text-[13px]">{title}</strong>
          Shown once. Copy it now and share it only with people who need access.
        </p>
        <DismissButton label="Clear secret" onClick={onClear} />
      </div>
      {children}
    </div>
  );
}

function Modal({
  title,
  onClose,
  canClose,
  children,
}: {
  title: string;
  onClose: () => void;
  canClose: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  // On the window, because focus leaves the dialog when its submit button is disabled.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (canClose) onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [canClose, onClose]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(event) => event.preventDefault()}
      onClose={() => {
        // The browser closed it by itself, for example with a back gesture.
        if (!ref.current || ref.current.open) return;
        if (canClose) onClose();
        else ref.current.showModal();
      }}
      className="m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-[540px] overflow-y-auto rounded-2xl border border-line bg-white p-0 text-ink shadow-2xl"
    >
      <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-3.5">
        <h2 id={titleId} className="text-[15px] font-semibold">
          {title}
        </h2>
        <Button small onClick={onClose} disabled={!canClose} aria-label="Close">
          ✕
        </Button>
      </div>
      {children}
    </dialog>
  );
}

/** A modal form: its request's error stays inside, and it can't close while the request runs. */
function FormModal({
  title,
  submit,
  danger,
  action,
  valid = true,
  onSubmit,
  onClose,
  children,
}: {
  title: string;
  submit: string;
  danger?: boolean;
  action: { busy: boolean; error: string | undefined };
  valid?: boolean;
  onSubmit: () => Promise<void>;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Modal title={title} onClose={onClose} canClose={!action.busy}>
      <form
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          if (valid && !action.busy) void onSubmit();
        }}
      >
        <fieldset disabled={action.busy} className="space-y-4 px-5 py-5">
          {children}
          {action.error && <Notice tone="danger">{action.error}</Notice>}
        </fieldset>
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line bg-canvas px-5 py-3.5">
          <span className="mr-auto text-[11.5px] text-faint">You may be asked to approve this.</span>
          <Button onClick={onClose} disabled={action.busy}>
            Cancel
          </Button>
          <Button type="submit" look={danger ? "danger" : "primary"} busy={action.busy} disabled={!valid}>
            {submit}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function SectionTitle({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="mb-2.5 flex items-center justify-between gap-3">
      <h3 className="text-[13px] font-semibold">{children}</h3>
      {aside}
    </div>
  );
}

function Tabs<T extends string>({
  label,
  tabs,
  value,
  onChange,
}: {
  label: string;
  tabs: ReadonlyArray<{ id: T; label: string; count?: number | undefined }>;
  value: T;
  onChange: (id: T) => void;
}) {
  return (
    <nav aria-label={label} className="flex gap-5 overflow-x-auto border-b border-line">
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          aria-current={value === tab.id ? "page" : undefined}
          onClick={() => onChange(tab.id)}
          className={`flex shrink-0 cursor-pointer items-center gap-1.5 border-b-2 py-2.5 text-[13.5px] font-medium transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand ${
            value === tab.id ? "border-box text-ink" : "border-transparent text-muted hover:text-ink"
          }`}
        >
          {tab.label}
          {tab.count !== undefined && (
            <span className="rounded-full bg-sunken px-1.5 text-[11px] tabular-nums text-muted">{tab.count}</span>
          )}
        </button>
      ))}
    </nav>
  );
}

// ---------------------------------------------------------------- Shared form fields

const AUTO_PAUSE_SECONDS = [300, 600, 900, 1200, 1800];

/** `""` leaves the setting alone, `"0"` turns auto-pause off. */
function AutoPauseField({
  value,
  onChange,
  unchanged,
  current,
}: {
  value: string;
  onChange: (value: string) => void;
  unchanged?: string;
  current?: number | undefined;
}) {
  const options = [...new Set([...AUTO_PAUSE_SECONDS, ...(current ? [current] : [])])].sort((a, b) => a - b);
  return (
    <Field
      label="Auto-pause when idle"
      hint={value === "0" ? "It keeps running, and billing, until someone stops it. Not every plan allows this." : undefined}
    >
      <select className={inputClass} value={value} onChange={(event) => onChange(event.target.value)}>
        {unchanged && <option value="">{unchanged}</option>}
        {options.map((seconds) => (
          <option key={seconds} value={seconds}>
            After {secondsText(seconds)}
          </option>
        ))}
        <option value="0">Off</option>
      </select>
    </Field>
  );
}

const autoPauseInput = (value: string) => (value === "" ? undefined : Number(value));

function SizeFields({
  vcpus,
  memory,
  onVcpus,
  onMemory,
  placeholder,
}: {
  vcpus: string;
  memory: string;
  onVcpus: (value: string) => void;
  onMemory: (value: string) => void;
  placeholder: string;
}) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <Field label="vCPUs" hint={wholeNumber(vcpus, 1, 32) === null ? "Use 1 to 32." : "Must match a size on your plan."}>
        <input className={inputClass} inputMode="numeric" value={vcpus} placeholder={placeholder} onChange={(e) => onVcpus(e.target.value)} />
      </Field>
      <Field label="Memory (GiB)" hint={memoryMiB(memory) === null ? "Use 0.5 to 128." : undefined}>
        <input className={inputClass} inputMode="decimal" value={memory} placeholder={placeholder} onChange={(e) => onMemory(e.target.value)} />
      </Field>
    </div>
  );
}

function NameField({ value, onChange, placeholder }: { value: string; onChange: (value: string) => void; placeholder?: string }) {
  return (
    <Field label="Name" hint="Letters, numbers and dashes, up to 63 characters.">
      <input
        className={inputClass}
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={value !== "" && !MACHINE_NAME.test(value)}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );
}

const nameValid = (name: string) => name === "" || MACHINE_NAME.test(name);

// ---------------------------------------------------------------- Operations

type Operation = {
  readonly id: string;
  readonly machineId?: string | undefined;
  readonly type?: string | undefined;
  readonly phase?: string | undefined;
  readonly error?: string | undefined;
  readonly status: "active" | "succeeded" | "failed" | "stalled";
};

const pause = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

/** One tracked operation. Long-polls until it ends; a lost connection pauses instead of looping. */
function OperationRow({
  operation,
  name,
  onResult,
  onStalled,
  onRetry,
  onDismiss,
}: {
  operation: Operation;
  name: string;
  onResult: (result: OperationResult) => void;
  onStalled: (id: string) => void;
  onRetry: (id: string) => void;
  onDismiss: (id: string) => void;
}) {
  const { id, status } = operation;
  useEffect(() => {
    if (status !== "active") return;
    let cancelled = false;
    const poll = async () => {
      let failures = 0;
      while (!cancelled) {
        try {
          const result = await client.query(reads.operation, { operationId: id, wait: "25s" }, OperationResult);
          if (cancelled) return;
          failures = 0;
          onResult({ ...result, operationId: id });
          if (isTerminal(result)) return;
        } catch {
          if (cancelled) return;
          failures += 1;
          if (failures >= 4) return onStalled(id);
        }
        await pause(1500 * 2 ** failures);
      }
    };
    void poll();
    return () => {
      cancelled = true;
    };
  }, [id, status, onResult, onStalled]);

  useEffect(() => {
    if (status !== "succeeded") return;
    const timer = window.setTimeout(() => onDismiss(id), 5000);
    return () => window.clearTimeout(timer);
  }, [id, status, onDismiss]);

  const tone: Tone = status === "failed" ? "danger" : status === "succeeded" ? "ok" : status === "stalled" ? "warn" : "info";
  const what = `${PROGRESS[operation.type ?? ""] ?? "Updating"} ${name}`;
  return (
    <li className={`flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border px-3.5 py-2 text-[13px] ${TONES[tone]}`}>
      {status === "active" && <Spinner />}
      <span className="min-w-0 flex-1 break-words">
        <strong className="font-semibold">{what}</strong>
        {status === "active" && operation.phase && <span> · {titleCase(operation.phase)}</span>}
        {status === "succeeded" && " · Done"}
        {status === "failed" && ` · Failed. ${operation.error ?? "InstaBox gave no reason."}`}
        {status === "stalled" && " · Progress couldn't be checked. It may still be running."}
      </span>
      {status === "stalled" && (
        <Button small onClick={() => onRetry(id)}>
          Check again
        </Button>
      )}
      {status !== "active" && <DismissButton onClick={() => onDismiss(id)} />}
    </li>
  );
}

// ---------------------------------------------------------------- App

type View = "sandboxes" | "snapshots" | "templates" | "activity";
type CreateFrom = { templateId?: string; snapshotId?: string };
type Toast = { readonly id: number; readonly tone: Tone; readonly text: string };

/** Deletions by ID: `Infinity` while in progress, then the read time a newer list must confirm. */
type Deletions = Readonly<Record<string, number>>;

type DeletionStep = "started" | "accepted" | "failed";

const without = <T,>(current: Readonly<Record<string, T>>, id: string): Readonly<Record<string, T>> =>
  Object.fromEntries(Object.entries(current).filter(([key]) => key !== id));

function App() {
  const live = useAppQuery(dashboardAtom);
  const now = useNow(30_000);

  // ------------------------------------------------ Dashboard data

  const [manual, setManual] = useState<DashboardData>();
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string>();
  const refreshSeq = useRef(0);
  const data = newest(live.data, manual);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeq.current;
    setRefreshing(true);
    try {
      const next = await client.query(reads.dashboard, {}, DashboardData);
      if (seq !== refreshSeq.current) return;
      setManual((current) => newest(current, next));
      setRefreshError(undefined);
    } catch (error) {
      if (seq === refreshSeq.current) setRefreshError(errorMessage(error));
    } finally {
      if (seq === refreshSeq.current) setRefreshing(false);
    }
  }, []);

  // Host time of the newest list, so ordering never depends on this computer's clock.
  const hostTime = useRef(0);
  hostTime.current = Math.max(hostTime.current, data?.fetchedAt ?? 0);

  /** Machines from details, operations and further pages, which may be newer than the list. */
  const [seen, setSeen] = useState<Readonly<Record<string, Seen>>>({});
  const remember = useCallback((machines: readonly MachineSummary[], at: number) => {
    setSeen((current) => {
      const next = { ...current };
      let changed = false;
      for (const machine of machines) {
        const winner = fresher(current[machine.id], { machine, at });
        if (winner !== current[machine.id]) {
          next[machine.id] = winner;
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, []);

  const [deletedMachines, setDeletedMachines] = useState<Readonly<Record<string, number>>>({});
  const [deletedSnapshots, setDeletedSnapshots] = useState<Readonly<Record<string, number>>>({});
  const deletedMachineIds = useMemo<ReadonlySet<string>>(
    () => new Set(Object.keys(deletedMachines)),
    [deletedMachines],
  );
  const deletedSnapshotIds = useMemo<ReadonlySet<string>>(
    () => new Set(Object.keys(deletedSnapshots)),
    [deletedSnapshots],
  );

  const capped = (data?.machines.length ?? 0) >= DASHBOARD_PAGE;
  const machines = useMemo(() => {
    if (!data) return [];
    const merged = new Map<string, MachineSummary>();
    for (const machine of data.machines) {
      if (!deletedMachineIds.has(machine.id)) {
        merged.set(machine.id, fresher(seen[machine.id], { machine, at: data.fetchedAt }).machine);
      }
    }
    for (const { machine, at } of Object.values(seen)) {
      if (
        !deletedMachineIds.has(machine.id) &&
        !merged.has(machine.id) &&
        (capped || at > data.fetchedAt)
      ) {
        merged.set(machine.id, machine);
      }
    }
    return [...merged.values()].filter((machine) => machine.state !== "deleted");
  }, [data, seen, capped, deletedMachineIds]);

  const uiData = useMemo(
    () =>
      data
        ? { ...data, snapshots: data.snapshots.filter((snapshot) => !deletedSnapshotIds.has(snapshot.id)) }
        : undefined,
    [data, deletedSnapshotIds],
  );

  // ------------------------------------------------ Shared request state

  const [busy, setBusy] = useState<ReadonlyMap<string, string>>(new Map());
  const locks = useRef(new Map<string, string>());
  const begin = useCallback((key: string, what: string) => {
    if (locks.current.has(key)) return false;
    locks.current.set(key, what);
    setBusy(new Map(locks.current));
    return true;
  }, []);
  const end = useCallback((key: string) => {
    locks.current.delete(key);
    setBusy(new Map(locks.current));
  }, []);

  const [toasts, setToasts] = useState<readonly Toast[]>([]);
  const toastId = useRef(0);
  const dismissToast = useCallback((id: number) => setToasts((all) => all.filter((toast) => toast.id !== id)), []);
  const notify = useCallback(
    (tone: Tone, text: string) => {
      const id = ++toastId.current;
      setToasts((all) => [...all.slice(-3), { id, tone, text }]);
      if (tone === "ok") window.setTimeout(() => dismissToast(id), 5000);
    },
    [dismissToast],
  );

  // ------------------------------------------------ Deletions and operations

  const [deletingIds, setDeletingIds] = useState<Deletions>({});
  const [deletingSnapshotIds, setDeletingSnapshotIds] = useState<Deletions>({});
  const [operations, setOperations] = useState<readonly Operation[]>([]);
  const followed = useRef(new Set<string>());
  const settled = useRef(new Set<string>());
  const opTypes = useRef(new Map<string, string>());
  /** Bumped when an operation ends, so the open sandbox re-reads its details. */
  const [revision, setRevision] = useState(0);

  const markMachineDeleted = useCallback((machineId: string) => {
    setDeletedMachines((all) => ({ ...all, [machineId]: hostTime.current }));
    setSeen((all) => (machineId in all ? without(all, machineId) : all));
    setDeletingIds((all) => (machineId in all ? without(all, machineId) : all));
  }, []);

  const markSnapshotDeleted = useCallback((snapshotId: string) => {
    setDeletedSnapshots((all) => ({ ...all, [snapshotId]: hostTime.current }));
  }, []);

  const onOperation = useCallback(
    (result: OperationResult) => {
      if (result.machine) remember([result.machine], hostTime.current + 1);
      const id = result.operationId;
      if (!id || settled.current.has(id)) return;
      const ended = isTerminal(result);
      const failed = ended && result.state !== "succeeded";
      const machineId = result.machineId;
      const opType = result.type ?? opTypes.current.get(id);
      if (opType) opTypes.current.set(id, opType);
      followed.current.add(id);
      setOperations((all) => {
        const previous = all.find((operation) => operation.id === id);
        const next: Operation = {
          id,
          machineId: machineId ?? previous?.machineId,
          type: result.type ?? previous?.type,
          phase: result.phase,
          error: result.errorMessage,
          status: !ended ? "active" : failed ? "failed" : "succeeded",
        };
        return previous ? all.map((operation) => (operation.id === id ? next : operation)) : [...all, next];
      });
      if (!ended) return;
      settled.current.add(id);
      if (machineId && !failed && opType === "delete") {
        markMachineDeleted(machineId);
      } else if (machineId && failed) {
        setDeletingIds((all) => (machineId in all ? without(all, machineId) : all));
      } else if (machineId) {
        setDeletingIds((all) => (machineId in all ? { ...all, [machineId]: hostTime.current } : all));
      }
      setRevision((value) => value + 1);
      void refresh();
    },
    [markMachineDeleted, refresh, remember],
  );

  const setOperationStatus = useCallback(
    (id: string, status: Operation["status"]) =>
      setOperations((all) => all.map((operation) => (operation.id === id ? { ...operation, status } : operation))),
    [],
  );
  const stallOperation = useCallback((id: string) => setOperationStatus(id, "stalled"), [setOperationStatus]);
  const retryOperation = useCallback((id: string) => setOperationStatus(id, "active"), [setOperationStatus]);
  const dismissOperation = useCallback((id: string) => {
    settled.current.add(id);
    setOperations((all) => {
      const operation = all.find((entry) => entry.id === id);
      const machineId = operation?.machineId;
      // Giving up on a stalled deletion lets a complete newer list decide whether the sandbox still exists.
      if (operation?.status === "stalled" && machineId) {
        setDeletingIds((current) => (machineId in current ? { ...current, [machineId]: hostTime.current } : current));
      }
      return all.filter((entry) => entry.id !== id);
    });
  }, []);

  const accept = useCallback(
    (result: OperationResult, done = "Done") => {
      onOperation(result);
      if (result.operationId) return;
      setRevision((value) => value + 1);
      if (result.ok) notify("ok", done);
      else notify("danger", result.errorMessage ?? "InstaBox reported a failure.");
    },
    [notify, onOperation],
  );

  // Follow work that started elsewhere, such as an idle pause or before a page reload.
  useEffect(() => {
    let active = operations.filter((operation) => operation.status === "active").length;
    for (const machine of machines) {
      const id = machine.operationId;
      if (!id || followed.current.has(id)) continue;
      if (++active > MAX_FOLLOWED) break;
      onOperation(defined({ ok: true, operationId: id, machineId: machine.id, type: STATE_OPERATIONS[machine.state] }));
    }
  }, [machines, operations, onOperation]);

  const mark = (set: typeof setDeletingIds) => (id: string, step: DeletionStep) =>
    set((all) =>
      step === "failed" ? without(all, id) : { ...all, [id]: step === "started" ? Infinity : hostTime.current },
    );

  // Release deletion locks and hidden tombstones only once a newer authoritative list confirms the outcome.
  useEffect(() => {
    if (!data) return;
    const activeDeleteMachines = new Set(
      operations
        .filter((operation) => operation.status === "active" && operation.type === "delete" && operation.machineId)
        .map((operation) => operation.machineId!),
    );
    setDeletingIds((all) => {
      const kept = Object.entries(all).filter(([id, at]) => {
        if (activeDeleteMachines.has(id) || data.fetchedAt <= at) return true;
        const listed = data.machines.find((machine) => machine.id === id);
        if (listed) return listed.state === "deleting";
        return capped;
      });
      return kept.length === Object.keys(all).length ? all : Object.fromEntries(kept);
    });
    if (!capped) {
      setDeletedMachines((all) => {
        const kept = Object.entries(all).filter(
          ([id, at]) => data.fetchedAt <= at || data.machines.some((machine) => machine.id === id),
        );
        return kept.length === Object.keys(all).length ? all : Object.fromEntries(kept);
      });
    }
    if (data.snapshotsAvailable) {
      setDeletingSnapshotIds((all) => {
        const kept = Object.entries(all).filter(
          ([id, at]) => data.fetchedAt <= at || data.snapshots.some((snapshot) => snapshot.id === id),
        );
        return kept.length === Object.keys(all).length ? all : Object.fromEntries(kept);
      });
      setDeletedSnapshots((all) => {
        const kept = Object.entries(all).filter(
          ([id, at]) => data.fetchedAt <= at || data.snapshots.some((snapshot) => snapshot.id === id),
        );
        return kept.length === Object.keys(all).length ? all : Object.fromEntries(kept);
      });
    }
  }, [data, operations, capped]);

  // Snapshots upload without an operation: look again while one is pending.
  const snapshotPending = uiData?.snapshots.some((snapshot) => snapshot.status === "pending") ?? false;
  useEffect(() => {
    if (!snapshotPending) return;
    const timer = window.setInterval(() => void refresh(), 20_000);
    return () => window.clearInterval(timer);
  }, [snapshotPending, refresh]);

  // ------------------------------------------------ Usage and further pages

  const [checkedUsage, setCheckedUsage] = useState<{ usage: UsageSummary; at: number }>();
  const usage = checkedUsage && data && checkedUsage.at >= data.fetchedAt ? checkedUsage.usage : data?.usage;
  const checkUsage = async () => {
    if (!begin("usage", "Check usage")) return;
    try {
      const next = await client.query(reads.usage, {}, UsageSummary);
      setCheckedUsage({ usage: next, at: hostTime.current });
    } catch (error) {
      notify("danger", errorMessage(error));
    } finally {
      end("usage");
    }
  };

  const [allLoaded, setAllLoaded] = useState(false);
  const loadAll = async () => {
    if (!begin("all", "Load all sandboxes")) return;
    try {
      let cursor: string | undefined;
      do {
        const page: ListMachinesResult = await client.query(
          reads.machines,
          defined({ limit: DASHBOARD_PAGE, cursor }),
          ListMachinesResult,
        );
        remember(page.machines, hostTime.current);
        cursor = page.nextCursor;
      } while (cursor);
      setAllLoaded(true);
    } catch (error) {
      notify("danger", errorMessage(error));
    } finally {
      end("all");
    }
  };

  // ------------------------------------------------ Navigation

  const [view, setView] = useState<View>("sandboxes");
  const [selected, setSelected] = useState<string>();
  /** On narrow screens the inspector replaces the list. */
  const [inspecting, setInspecting] = useState(false);
  /** Incremented when hiding the inspector so secret panels unmount immediately. */
  const [secretEpoch, setSecretEpoch] = useState(0);
  const [creating, setCreating] = useState<CreateFrom>();

  const open = useCallback((id: string) => {
    setSelected(id);
    setInspecting(true);
    setView("sandboxes");
  }, []);

  const wasListed = useRef(new Set<string>());
  useEffect(() => {
    const listed = machines.map((machine) => machine.id);
    const gone = selected !== undefined && wasListed.current.has(selected) && !listed.includes(selected);
    wasListed.current = new Set(listed);
    if (selected !== undefined && !gone) return;
    setSelected(listed.find((id) => !(id in deletingIds)));
    if (gone) {
      setInspecting(false);
      setSecretEpoch((n) => n + 1);
    }
  }, [machines, selected, deletingIds]);

  const shell = useMemo<Shell>(() => ({ busy, begin, end, notify, accept, now }), [busy, begin, end, notify, accept, now]);
  // Keeps the names of deleted sandboxes, which progress and activity still mention.
  const [knownNames] = useState(() => new Map<string, string>());
  const names = useMemo(() => {
    for (const machine of machines) knownNames.set(machine.id, machine.name);
    return new Map(knownNames);
  }, [machines, knownNames]);
  const isDeleting = (machine: MachineSummary) => machine.id in deletingIds || machine.state === "deleting";

  return (
    <ShellContext.Provider value={shell}>
      <Header
        status={live.error ? "Reconnecting" : data ? "Live" : "Connecting"}
        fetchedAt={data?.fetchedAt}
        usage={usage}
        refreshing={refreshing}
        onRefresh={() => {
          setRevision((value) => value + 1);
          void refresh();
        }}
        onCheckUsage={() => void checkUsage()}
        onCreate={uiData ? () => setCreating({}) : undefined}
      />

      <main className="mx-auto w-full max-w-[1360px] px-4 pb-16 sm:px-6">
        <div aria-live="polite" className="space-y-2 pt-4 empty:hidden">
          {operations.length > 0 && (
            <ul aria-label="Operations" className="space-y-2">
              {operations.map((operation) => (
                <OperationRow
                  key={operation.id}
                  operation={operation}
                  name={names.get(operation.machineId ?? "") ?? operation.machineId ?? "sandbox"}
                  onResult={onOperation}
                  onStalled={stallOperation}
                  onRetry={retryOperation}
                  onDismiss={dismissOperation}
                />
              ))}
            </ul>
          )}
          {uiData && refreshError && (
            <Notice tone="danger" onDismiss={() => setRefreshError(undefined)}>
              Couldn't refresh, so this may be out of date. {refreshError}
            </Notice>
          )}
        </div>

        {!uiData ? (
          live.error || refreshError ? (
            <div className="mx-auto mt-12 max-w-[560px]">
              <Empty title="Couldn't load your sandboxes">
                <p>Check that your InstaBox account is connected in Executor, then try again.</p>
                <Button look="primary" className="mt-5" busy={refreshing} onClick={() => void refresh()}>
                  Try again
                </Button>
              </Empty>
            </div>
          ) : (
            <p className="flex items-center justify-center gap-2 py-24 text-[13px] text-muted" role="status">
              <Spinner /> Loading sandboxes…
            </p>
          )
        ) : (
          <>
            <div className="mb-5 mt-2">
              <Tabs
                label="Views"
                value={view}
                onChange={setView}
                tabs={[
                  { id: "sandboxes", label: "Sandboxes", count: machines.length },
                  { id: "snapshots", label: "Snapshots", count: uiData.snapshotsAvailable ? uiData.snapshots.length : undefined },
                  { id: "templates", label: "Templates", count: uiData.templatesAvailable ? uiData.templates.length : undefined },
                  { id: "activity", label: "Activity" },
                ]}
              />
            </div>

            {/* Kept mounted: switching views must not drop a running command's output. */}
            <div hidden={view !== "sandboxes"}>
              {machines.length === 0 ? (
                <Empty title="No sandboxes yet">
                  <p>Create one to run commands, publish a port or open a desktop.</p>
                  <Button look="primary" className="mt-5" onClick={() => setCreating({})}>
                    New Sandbox
                  </Button>
                </Empty>
              ) : (
                <div className="grid items-start gap-5 lg:grid-cols-[360px_minmax(0,1fr)]">
                  <section aria-label="Sandbox list" className={inspecting ? "hidden lg:block" : ""}>
                    <MachineList machines={machines} selected={selected} isDeleting={isDeleting} onSelect={open} />
                    {capped && !allLoaded && (
                      <Button className="mt-3 w-full" busy={busy.has("all")} onClick={() => void loadAll()}>
                        Load all sandboxes
                      </Button>
                    )}
                  </section>
                  <section aria-label="Selected sandbox" className={`min-w-0 ${inspecting ? "" : "hidden lg:block"}`}>
                    <Button
                      small
                      className="mb-3 lg:hidden"
                      onClick={() => {
                        setInspecting(false);
                        setSecretEpoch((n) => n + 1);
                      }}
                    >
                      ← All sandboxes
                    </Button>
                    {selected && (
                      <Inspector
                        key={selected}
                        machineId={selected}
                        visible={view === "sandboxes"}
                        secretEpoch={secretEpoch}
                        listed={machines.find((machine) => machine.id === selected)}
                        deleting={selected in deletingIds}
                        operating={operations.some((o) => o.machineId === selected && o.status === "active")}
                        revision={revision}
                        data={uiData}
                        usage={usage}
                        remember={remember}
                        onCreated={open}
                        onDeletion={mark(setDeletingIds)}
                        onDeleted={markMachineDeleted}
                      />
                    )}
                  </section>
                </div>
              )}
            </div>
            {view === "snapshots" && (
              <SnapshotsView
                data={uiData}
                machines={machines}
                names={names}
                usage={usage}
                deletingIds={deletingSnapshotIds}
                onCreate={(snapshotId) => setCreating({ snapshotId })}
                onDeletion={mark(setDeletingSnapshotIds)}
                onDeleted={markSnapshotDeleted}
                onRefresh={() => void refresh()}
              />
            )}
            {view === "templates" && <TemplatesView data={uiData} onCreate={(templateId) => setCreating({ templateId })} />}
            {view === "activity" && <ActivityView data={uiData} machines={machines} names={names} />}
          </>
        )}
      </main>

      <div aria-live="polite" className="fixed inset-x-4 bottom-4 z-10 ml-auto max-w-[400px] space-y-2">
        {toasts.map((toast) => (
          <div key={toast.id} className="rounded-lg shadow-lg">
            <Notice tone={toast.tone} onDismiss={() => dismissToast(toast.id)}>
              {toast.text}
            </Notice>
          </div>
        ))}
      </div>

      {creating && uiData && (
        <CreateModal
          from={creating}
          data={uiData}
          onClose={() => setCreating(undefined)}
          onCreated={(machineId) => {
            setCreating(undefined);
            if (machineId) open(machineId);
          }}
        />
      )}
    </ShellContext.Provider>
  );
}

// ---------------------------------------------------------------- Header

function Header({
  status,
  fetchedAt,
  usage,
  refreshing,
  onRefresh,
  onCheckUsage,
  onCreate,
}: {
  status: "Live" | "Connecting" | "Reconnecting";
  fetchedAt: number | undefined;
  usage: UsageSummary | undefined;
  refreshing: boolean;
  onRefresh: () => void;
  onCheckUsage: () => void;
  onCreate: (() => void) | undefined;
}) {
  const { busy, now } = useShell();
  return (
    <header className="border-b border-line bg-white">
      <div className="mx-auto flex w-full max-w-[1360px] flex-wrap items-center gap-x-8 gap-y-3 px-4 py-3 sm:px-6">
        <div className="flex items-center gap-2.5">
          <BoxMark className="h-9 w-9 shrink-0" />
          <div className="leading-tight">
            <h1 className="text-[15px] font-semibold">InstaBox</h1>
            <span className="text-[12px] text-muted">
              {status}
              {fetchedAt !== undefined && `, updated ${agoText(fetchedAt, now)}`}
            </span>
          </div>
        </div>

        <div className="order-3 w-full lg:order-none lg:w-auto lg:flex-1">
          {usage?.available && (
            <div className="grid max-w-[560px] grid-cols-3 gap-5">
              <Meter label="Sandboxes" value={usage.machines} max={usage.maxMachines} />
              <Meter label="Snapshots" value={usage.snapshots} max={usage.maxSnapshots} />
              <Meter
                label="Storage"
                value={usage.storedBytes}
                max={usage.maxStoredGiB === undefined ? undefined : usage.maxStoredGiB * 1024 ** 3}
                format={bytesText}
              />
            </div>
          )}
          {usage && !usage.available && (
            <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-muted">
              <span>{usage.message ?? "Usage isn't available."}</span>
              <Button small busy={busy.has("usage")} onClick={onCheckUsage}>
                Check again
              </Button>
            </div>
          )}
        </div>

        <div className="ml-auto flex items-center gap-2">
          <Button onClick={onRefresh} busy={refreshing}>
            Refresh
          </Button>
          <Button look="primary" onClick={onCreate} disabled={!onCreate}>
            New Sandbox
          </Button>
        </div>
      </div>
    </header>
  );
}

function Meter({
  label,
  value,
  max,
  format = String,
}: {
  label: string;
  value: number | undefined;
  max: number | undefined;
  format?: (value: number) => string;
}) {
  // A missing or non-positive limit means there is nothing to measure against.
  const share = value !== undefined && max !== undefined && max > 0 ? Math.min(1, value / max) : undefined;
  const high = share !== undefined && share >= 0.9;
  const text = value === undefined ? "—" : share === undefined ? format(value) : `${format(value)} of ${format(max ?? 0)}`;
  return (
    <div className="min-w-0" title={`${label}: ${text}`}>
      <div className="text-[11.5px] text-muted">{label}</div>
      <div className="text-[12.5px] font-medium leading-snug tabular-nums">
        {text}
        {high && <span className="text-warn"> {share === 1 ? "(full)" : "(nearly full)"}</span>}
      </div>
      {share !== undefined && (
        <div
          role="meter"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={max}
          aria-valuenow={value}
          aria-valuetext={text}
          className="mt-1 h-1 overflow-hidden rounded-full bg-line"
        >
          <div className={`h-full rounded-full ${high ? "bg-box" : "bg-brand"}`} style={{ width: `${share * 100}%` }} />
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Sandbox list

function MachineBadges({ machine }: { machine: MachineSummary }) {
  const idle = machine.autoSuspendAfterSeconds;
  return (
    <>
      {machine.hostUnreachable && <Badge tone="danger">Host unreachable</Badge>}
      {machine.state === RUNNING && !machine.hostUnreachable && (
        <Badge tone={machine.ready ? "ok" : "warn"}>{machine.ready ? "Ready" : "Not ready yet"}</Badge>
      )}
      {machine.processesPreserved && (
        <Badge tone="info" title="Running programs were kept across the last pause">
          Processes kept
        </Badge>
      )}
      {idle ? (
        <Badge title="Pauses by itself when idle">Pauses after {secondsText(idle)}</Badge>
      ) : (
        <Badge tone="warn" title="Keeps running, and billing, until someone stops it">
          Auto-pause off
        </Badge>
      )}
    </>
  );
}

function MachineList({
  machines,
  selected,
  isDeleting,
  onSelect,
}: {
  machines: readonly MachineSummary[];
  selected: string | undefined;
  isDeleting: (machine: MachineSummary) => boolean;
  onSelect: (id: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [group, setGroup] = useState("");
  const term = search.trim().toLowerCase();
  const visible = machines.filter(
    (machine) =>
      (!group || STATE_GROUPS[group]?.includes(machine.state)) &&
      (!term ||
        [machine.name, machine.id, machine.templateId ?? "", machine.snapshotId ?? ""].some((field) =>
          field.toLowerCase().includes(term),
        )),
  );
  return (
    <>
      <div className="mb-3 grid grid-cols-[minmax(0,1fr)_130px] gap-2">
        <input
          type="search"
          aria-label="Search sandboxes"
          placeholder="Search name or ID"
          className={inputClass}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <select aria-label="Filter by state" className={inputClass} value={group} onChange={(event) => setGroup(event.target.value)}>
          <option value="">All states</option>
          {Object.entries(STATE_GROUPS).map(([id, states]) => (
            <option key={id} value={id}>
              {titleCase(id)} ({machines.filter((machine) => states.includes(machine.state)).length})
            </option>
          ))}
        </select>
      </div>
      {visible.length === 0 && (
        <p className={`${cardClass} px-4 py-8 text-center text-[13px] text-muted`}>No sandboxes match.</p>
      )}
      <ul className="space-y-2">
        {visible.map((machine) => (
          <li key={machine.id}>
            <button
              type="button"
              aria-current={machine.id === selected ? "true" : undefined}
              onClick={() => onSelect(machine.id)}
              className={`block w-full cursor-pointer rounded-xl border bg-white px-3.5 py-3 text-left transition-colors ${focusRing} ${
                machine.id === selected ? "border-brand ring-1 ring-brand" : "border-line hover:border-line-strong"
              }`}
            >
              <span className="flex items-center justify-between gap-2">
                <span className="truncate text-[14px] font-semibold">{machine.name}</span>
                <StatePill state={isDeleting(machine) ? "deleting" : machine.state} />
              </span>
              <code className="mt-0.5 block truncate text-[11px] text-faint">{machine.id}</code>
              <span className="mt-2 block text-[12.5px]">{specText(machine)}</span>
              <span className="block truncate text-[12px] text-muted">{sourceText(machine)}</span>
              <span className="mt-2 flex flex-wrap gap-1.5">
                <MachineBadges machine={machine} />
              </span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

// ---------------------------------------------------------------- Inspector

type InspectorTab = "overview" | "exec" | "ports" | "access" | "files";

/** Live details plus explicit re-reads. Only the newest re-read may land, and the newest read wins. */
function useMachineDetail(machineId: string, revision: number) {
  const atom = useMemo(() => client.queryAtom(reads.detail, { machineId }, MachineDetailData), [machineId]);
  const live = useAppQuery(atom);
  const [manual, setManual] = useState<MachineDetailData>();
  const [error, setError] = useState<string>();
  const seq = useRef(0);

  const reload = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const next = await client.query(reads.detail, { machineId }, MachineDetailData);
      if (mine !== seq.current) return;
      setManual((current) => newest(current, next));
      setError(undefined);
    } catch (failure) {
      if (mine === seq.current) setError(errorMessage(failure));
    }
  }, [machineId]);

  const firstRevision = useRef(revision);
  useEffect(() => {
    if (revision !== firstRevision.current) void reload();
  }, [revision, reload]);
  useEffect(
    () => () => {
      seq.current += 1;
    },
    [],
  );

  const detail = newest(live.data, manual);
  return { detail, failed: !detail && (error !== undefined || live.error !== undefined), error, reload };
}

function Inspector({
  machineId,
  visible,
  secretEpoch,
  listed,
  deleting,
  operating,
  revision,
  data,
  usage,
  remember,
  onCreated,
  onDeletion,
  onDeleted,
}: {
  machineId: string;
  visible: boolean;
  secretEpoch: number;
  listed: MachineSummary | undefined;
  deleting: boolean;
  operating: boolean;
  revision: number;
  data: DashboardData;
  usage: UsageSummary | undefined;
  remember: (machines: readonly MachineSummary[], at: number) => void;
  onCreated: (machineId: string) => void;
  onDeletion: (id: string, step: DeletionStep) => void;
  onDeleted: (machineId: string) => void;
}) {
  const { detail, failed, error, reload } = useMachineDetail(machineId, revision);
  const [tab, setTab] = useState<InspectorTab>("overview");
  useEffect(() => {
    if (detail) remember([detail.machine], detail.fetchedAt);
  }, [detail, remember]);

  // `listed` already holds the freshest record, details included.
  const machine = listed ?? detail?.machine;
  if (!machine) {
    return failed ? (
      <Empty title="Couldn't load this sandbox">
        <p>It may have been deleted.</p>
        <Button className="mt-4" onClick={() => void reload()}>
          Try again
        </Button>
      </Empty>
    ) : (
      <p className={`${cardClass} flex items-center gap-2 p-5 text-[13px] text-muted`} role="status">
        <Spinner /> Loading sandbox…
      </p>
    );
  }

  const gone = deleting || machine.state === "deleting";
  const locked = gone || operating;
  return (
    <div className={`${cardClass} px-5 pb-6 pt-4`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <h2 className="min-w-0 truncate text-[18px] font-semibold tracking-tight">{machine.name}</h2>
        <StatePill state={gone ? "deleting" : machine.state} />
      </div>
      <div className="mb-3 mt-1 flex flex-wrap items-center gap-2">
        <code className="break-all text-[12px] text-muted">{machine.id}</code>
        <CopyButton value={machine.id} label="Copy ID" />
      </div>
      <Tabs
        label="Sandbox sections"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "overview", label: "Overview" },
          { id: "exec", label: "Exec" },
          { id: "ports", label: "Ports", count: detail?.portsAvailable ? detail.ports.length : undefined },
          { id: "access", label: "Access" },
          { id: "files", label: "Files" },
        ]}
      />
      <div className="flex flex-col gap-5 pt-5">
        {error && detail && <Notice tone="danger">Couldn't refresh these details. {error}</Notice>}
        {tab === "overview" && (
          <OverviewTab
            machine={machine}
            locked={locked}
            gone={gone}
            data={data}
            usage={usage}
            activity={detail?.recentActivity ?? []}
            onCreated={onCreated}
            onDeletion={onDeletion}
            onDeleted={onDeleted}
          />
        )}
        {/* Kept mounted so output and listings survive a tab change. Neither reads anything by itself. */}
        <div hidden={tab !== "exec"}>
          <ExecTab machine={machine} locked={gone} />
        </div>
        <div hidden={tab !== "files"}>
          <FilesTab machine={machine} locked={gone} />
        </div>
        {/* Unmounted on tab/view change or mobile back navigation, clearing one-time secrets. */}
        {visible && tab === "ports" && (
          <PortsTab key={secretEpoch} machine={machine} locked={gone} detail={detail} onChanged={() => void reload()} />
        )}
        {visible && tab === "access" && <AccessTab key={secretEpoch} machine={machine} locked={gone} />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- Overview and lifecycle

type Dialog = "start" | "stop" | "fork" | "settings" | "snapshot" | "restore" | "delete";

function OverviewTab({
  machine,
  locked,
  gone,
  data,
  usage,
  activity,
  onCreated,
  onDeletion,
  onDeleted,
}: {
  machine: MachineSummary;
  locked: boolean;
  gone: boolean;
  data: DashboardData;
  usage: UsageSummary | undefined;
  activity: readonly ActivityEntry[];
  onCreated: (machineId: string) => void;
  onDeletion: (id: string, step: DeletionStep) => void;
  onDeleted: (machineId: string) => void;
}) {
  const { accept, now } = useShell();
  const machineId = machine.id;
  const action = useAction(`machine:${machineId}`);
  const [dialog, setDialog] = useState<Dialog>();
  const close = () => setDialog(undefined);

  const { state } = machine;
  const settled = SETTLED_STATES.has(state);
  const simple = async (
    what: string,
    ref: typeof writes.suspend | typeof writes.resume | typeof writes.start,
  ) => {
    const done = await action.run(what, () =>
      keyed(`machine:${machineId}`, what, { machineId }, (idempotencyKey) =>
        client.mutate(ref, { machineId, idempotencyKey }, OperationResult),
      ),
    );
    if (done) accept(done.value);
  };
  const wake = async () => {
    const done = await action.run("Wake", () => client.mutate(writes.wake, { machineId }, OperationResult));
    if (done) accept(done.value, `${machine.name} is awake.`);
  };
  const quick = (what: string, onClick: () => void, look?: "primary") => (
    <Button look={look} busy={action.running === what} disabled={locked || action.busy} onClick={onClick}>
      {what}
    </Button>
  );
  const opens = (what: string, name: Dialog, disabled = !settled, title?: string) => (
    <Button title={title} disabled={locked || action.busy || disabled} onClick={() => setDialog(name)}>
      {what}
    </Button>
  );

  return (
    <>
      {machine.lastErrorMessage && <Notice tone="danger">Last error: {machine.lastErrorMessage}</Notice>}
      {locked && (
        <Notice tone="info">{gone ? "This sandbox is being deleted." : "Wait for the current operation to finish."}</Notice>
      )}

      <div className="flex flex-wrap gap-2">
        {(state === "stopped" || state === "error") && quick("Start", () => void simple("Start", writes.start), "primary")}
        {state === "suspended" && quick("Resume", () => void simple("Resume", writes.resume), "primary")}
        {state === "running" &&
          machine.suspendable !== false &&
          quick("Suspend", () => void simple("Suspend", writes.suspend), "primary")}
        {(state === "running" || state === "suspended") && quick("Wake", () => void wake())}
        {(state === "running" || state === "suspended") && opens("Stop…", "stop")}
        {(state === "stopped" || state === "error") && opens("Start options…", "start")}
        {opens("Fork…", "fork", state !== "running" && state !== "stopped", "Copies the disks of a running or stopped sandbox")}
        {opens("Save snapshot…", "snapshot", state !== "running" && state !== "stopped")}
        {opens("Settings…", "settings", false)}
      </div>
      {!dialog && action.error && (
        <Notice tone="danger" onDismiss={() => action.setError(undefined)}>
          {action.error}
        </Notice>
      )}

      <div className="flex flex-wrap gap-1.5">
        <MachineBadges machine={machine} />
        {machine.free && <Badge>Free plan</Badge>}
      </div>

      <dl className="grid grid-cols-[repeat(auto-fill,minmax(190px,1fr))] gap-x-6 gap-y-3.5 border-y border-line py-4">
        <Fact name="Size">{specText(machine)}</Fact>
        <Fact name="Disk">
          {machine.persistentDiskGiB ?? "—"} GiB data, {machine.rootDiskGiB ?? "—"} GiB system
        </Fact>
        <Fact name={machine.snapshotId ? "Created from snapshot" : "Template"}>
          {machine.snapshotId ?? ([machine.templateId, machine.templateVersion].filter(Boolean).join(" · ") || "—")}
        </Fact>
        <Fact name="Guest user">{machine.guestUser ?? "—"}</Fact>
        <Fact name="Longest run">
          {machine.maxRunMinutes === undefined
            ? "—"
            : machine.maxRunMinutes < 0
              ? "Unlimited"
              : secondsText(machine.maxRunMinutes * 60)}
        </Fact>
        <Fact name="Running since">{state === RUNNING ? dateText(machine.runStartedAt) : "Not running"}</Fact>
        <Fact name="Created">{dateText(machine.createdAt)}</Fact>
        {machine.archiveAt && <Fact name="Stops at">{dateText(machine.archiveAt)}</Fact>}
        {machine.deleteAt && <Fact name="Deleted at">{dateText(machine.deleteAt)}</Fact>}
        {Object.entries(machine.metadata ?? {}).map(([key, value]) => (
          <Fact key={key} name={key}>
            {value}
          </Fact>
        ))}
      </dl>

      <section>
        <SectionTitle>Recent activity</SectionTitle>
        <ActivityList entries={activity.slice(0, 6)} now={now} />
      </section>

      <section className="rounded-lg border border-danger-line p-4">
        <SectionTitle>Replace or delete data</SectionTitle>
        <p className="mb-3 text-[12.5px] leading-relaxed text-muted">
          Restoring replaces the disks with a snapshot's. Deleting removes the sandbox for good. Saved snapshots are kept.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button look="quietDanger" disabled={locked || action.busy || !settled} onClick={() => setDialog("restore")}>
            Restore from snapshot…
          </Button>
          <Button look="quietDanger" disabled={gone || action.busy} onClick={() => setDialog("delete")}>
            {gone ? "Deleting…" : "Delete sandbox…"}
          </Button>
        </div>
      </section>

      {dialog === "start" && <StartModal machine={machine} onClose={close} />}
      {dialog === "stop" && <StopModal machine={machine} onClose={close} />}
      {dialog === "fork" && <ForkModal machine={machine} onClose={close} onCreated={onCreated} />}
      {dialog === "settings" && <SettingsModal machine={machine} onClose={close} />}
      {dialog === "snapshot" && <SnapshotModal machines={[machine]} usage={usage} onClose={close} />}
      {dialog === "restore" && <RestoreModal machine={machine} data={data} onClose={close} />}
      {dialog === "delete" && (
        <DeleteModal
          kind="sandbox"
          name={machine.name}
          id={machineId}
          busyKey={`machine:${machineId}`}
          hint={SAFE_RETRY}
          onClose={close}
          onStep={(step) => onDeletion(machineId, step)}
          remove={async () => {
            const result = await keyed(`machine:${machineId}`, "Delete", { machineId }, (idempotencyKey) =>
              client.mutate(writes.remove, { machineId, idempotencyKey }, OperationResult),
            );
            if (!result.ok) {
              accept(result);
              return { error: result.errorMessage ?? "InstaBox reported a failure." };
            }
            return {
              apply: () => {
                // With an operation, the lock holds until that operation ends.
                if (!result.operationId) onDeleted(machineId);
                accept(result);
              },
            };
          }}
        />
      )}
    </>
  );
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="truncate text-[12px] text-muted">{name}</dt>
      <dd className="mt-0.5 break-words text-[13px]">{children}</dd>
    </div>
  );
}

function StartModal({ machine, onClose }: { machine: MachineSummary; onClose: () => void }) {
  const { accept } = useShell();
  const action = useAction(`machine:${machine.id}`);
  const [vcpus, setVcpus] = useState("");
  const [memory, setMemory] = useState("");
  const [lease, setLease] = useState(false);
  const cpu = wholeNumber(vcpus, 1, 32);
  const mem = memoryMiB(memory);
  return (
    <FormModal
      title={`Start ${machine.name}`}
      submit="Start sandbox"
      action={action}
      valid={cpu !== null && mem !== null}
      onClose={onClose}
      onSubmit={async () => {
        const input = defined({
          machineId: machine.id,
          vcpus: cpu ?? undefined,
          memMiB: mem ?? undefined,
          acceptMinimumLease: lease || undefined,
        });
        const done = await action.run("Start", () =>
          keyed(`machine:${machine.id}`, "Start", input, (idempotencyKey) =>
            client.mutate(writes.start, { ...input, idempotencyKey }, OperationResult),
          ),
        );
        if (!done) return;
        accept(done.value);
        if (!done.value.ok) {
          action.setError(done.value.errorMessage ?? "InstaBox reported a failure.");
          return;
        }
        onClose();
      }}
    >
      <SizeFields vcpus={vcpus} memory={memory} onVcpus={setVcpus} onMemory={setMemory} placeholder="Keep current" />
      <Check checked={lease} onChange={setLease}>
        Accept the minimum lease. Only macOS sandboxes need this, and the whole lease is billed.
      </Check>
    </FormModal>
  );
}

function StopModal({ machine, onClose }: { machine: MachineSummary; onClose: () => void }) {
  const { accept } = useShell();
  const action = useAction(`machine:${machine.id}`);
  const paused = machine.state === "suspended";
  const [discard, setDiscard] = useState(false);
  const [immediately, setImmediately] = useState(false);
  const [timeout, setTimeoutText] = useState("");
  const seconds = wholeNumber(timeout, 0, 600);
  return (
    <FormModal
      title={`Stop ${machine.name}`}
      submit="Stop sandbox"
      danger={discard}
      action={action}
      valid={seconds !== null}
      onClose={onClose}
      onSubmit={async () => {
        const input = defined({
          machineId: machine.id,
          discardMemory: discard || undefined,
          now: immediately || undefined,
          timeoutSeconds: seconds ?? undefined,
        });
        const done = await action.run("Stop", () =>
          keyed(`machine:${machine.id}`, "Stop", input, (idempotencyKey) =>
            client.mutate(writes.stop, { ...input, idempotencyKey }, OperationResult),
          ),
        );
        if (!done) return;
        accept(done.value);
        if (!done.value.ok) {
          action.setError(done.value.errorMessage ?? "InstaBox reported a failure.");
          return;
        }
        onClose();
      }}
    >
      <p className="text-[13px] leading-relaxed text-muted">
        Running programs end. Files are kept. To keep programs for later, suspend it instead.
      </p>
      <Field label="Wait for a clean shutdown (seconds)" hint={seconds === null ? "Use 0 to 600." : undefined}>
        <input className={inputClass} inputMode="numeric" value={timeout} placeholder="Default" onChange={(e) => setTimeoutText(e.target.value)} />
      </Field>
      {paused && (
        <Check checked={discard} onChange={setDiscard}>
          Stop without resuming. Saved memory, running programs and unsaved file writes are lost.
        </Check>
      )}
      <Check checked={immediately} onChange={setImmediately}>
        Stop now, inside a macOS lease. The rest of the lease is still billed.
      </Check>
    </FormModal>
  );
}

function ForkModal({
  machine,
  onClose,
  onCreated,
}: {
  machine: MachineSummary;
  onClose: () => void;
  onCreated: (machineId: string) => void;
}) {
  const { accept } = useShell();
  const action = useAction(`machine:${machine.id}`);
  const [name, setName] = useState("");
  const [vcpus, setVcpus] = useState("");
  const [memory, setMemory] = useState("");
  const [autoPause, setAutoPause] = useState("");
  const cpu = wholeNumber(vcpus, 1, 32);
  const mem = memoryMiB(memory);
  return (
    <FormModal
      title={`Fork ${machine.name}`}
      submit="Create fork"
      action={action}
      valid={nameValid(name) && cpu !== null && mem !== null}
      onClose={onClose}
      onSubmit={async () => {
        const input = defined({
          machineId: machine.id,
          name: name || undefined,
          vcpus: cpu ?? undefined,
          memMiB: mem ?? undefined,
          autoSuspendAfterSeconds: autoPauseInput(autoPause),
        });
        const done = await action.run("Fork", () =>
          keyed(`fork:${machine.id}`, "Fork", input, (idempotencyKey) =>
            client.mutate(writes.fork, { ...input, idempotencyKey }, OperationResult),
          ),
        );
        if (!done) return;
        accept(done.value);
        if (!done.value.ok) {
          action.setError(done.value.errorMessage ?? "InstaBox reported a failure.");
          return;
        }
        onClose();
        if (done.value.machineId) onCreated(done.value.machineId);
      }}
    >
      <p className="text-[13px] leading-relaxed text-muted">
        Copies the disks into a new sandbox, which bills while it runs. Running programs are not copied.
      </p>
      <NameField value={name} onChange={setName} placeholder={`${machine.name}-fork`} />
      <SizeFields vcpus={vcpus} memory={memory} onVcpus={setVcpus} onMemory={setMemory} placeholder="Same as source" />
      <AutoPauseField value={autoPause} onChange={setAutoPause} unchanged="Same as source" />
    </FormModal>
  );
}

function SettingsModal({ machine, onClose }: { machine: MachineSummary; onClose: () => void }) {
  const { accept } = useShell();
  const action = useAction(`machine:${machine.id}`);
  // The values the form opened with: only what the person changed is sent.
  const [initial] = useState({
    name: machine.name,
    autoPause: String(machine.autoSuspendAfterSeconds ?? 0),
    vcpus: String(machine.vcpus ?? ""),
    memory: machine.memMiB === undefined ? "" : String(gib(machine.memMiB)),
  });
  const [name, setName] = useState(initial.name);
  const [autoPause, setAutoPause] = useState(initial.autoPause);
  const [vcpus, setVcpus] = useState(initial.vcpus);
  const [memory, setMemory] = useState(initial.memory);
  const [restart, setRestart] = useState(false);

  const cpu = wholeNumber(vcpus, 1, 32);
  const mem = memoryMiB(memory);
  const resized = vcpus !== initial.vcpus || memory !== initial.memory;
  const needsRestart = resized && machine.state !== "stopped";
  const input = defined({
    machineId: machine.id,
    name: name !== initial.name && name ? name : undefined,
    // 0 turns auto-pause off.
    autoSuspendAfterSeconds: autoPause !== initial.autoPause ? Number(autoPause) : undefined,
    vcpus: resized ? (cpu ?? undefined) : undefined,
    memMiB: resized ? (mem ?? undefined) : undefined,
    apply: needsRestart && restart ? "restart" : undefined,
  });
  const changed = Object.keys(input).length > 1;
  return (
    <FormModal
      title={`Settings for ${machine.name}`}
      submit={needsRestart ? "Save and restart" : "Save changes"}
      danger={needsRestart}
      action={action}
      valid={changed && name !== "" && nameValid(name) && cpu !== null && mem !== null && (!needsRestart || restart)}
      onClose={onClose}
      onSubmit={async () => {
        const done = await action.run("Update", () =>
          keyed(`machine:${machine.id}`, "Update", input, (idempotencyKey) =>
            client.mutate(writes.update, { ...input, idempotencyKey }, OperationResult),
          ),
        );
        if (!done) return;
        accept(done.value, done.value.ok ? `Saved settings for ${name}.` : undefined);
        if (!done.value.ok) {
          action.setError(done.value.errorMessage ?? "InstaBox reported a failure.");
          return;
        }
        onClose();
      }}
    >
      <NameField value={name} onChange={setName} />
      <AutoPauseField value={autoPause} onChange={setAutoPause} current={machine.autoSuspendAfterSeconds} />
      <SizeFields vcpus={vcpus} memory={memory} onVcpus={setVcpus} onMemory={setMemory} placeholder="Unchanged" />
      {needsRestart && (
        <Check checked={restart} onChange={setRestart}>
          Restart to apply the new size. Running programs end.
        </Check>
      )}
    </FormModal>
  );
}

function RestoreModal({ machine, data, onClose }: { machine: MachineSummary; data: DashboardData; onClose: () => void }) {
  const { accept } = useShell();
  const action = useAction(`machine:${machine.id}`);
  const [snapshotId, setSnapshotId] = useState("");
  const [after, setAfter] = useState("running");
  const [confirmed, setConfirmed] = useState(false);
  const ready = data.snapshots.filter((snapshot) => snapshot.status === "ready");
  return (
    <FormModal
      title={`Restore ${machine.name}`}
      submit="Replace disks"
      danger
      action={action}
      valid={confirmed && (snapshotId !== "" || machine.snapshotId !== undefined)}
      onClose={onClose}
      onSubmit={async () => {
        const input = defined({ machineId: machine.id, snapshotId: snapshotId.trim() || undefined, desiredState: after });
        const done = await action.run("Restore", () =>
          keyed(`machine:${machine.id}`, "Restore", input, (idempotencyKey) =>
            client.mutate(writes.restore, { ...input, idempotencyKey }, OperationResult),
          ),
        );
        if (!done) return;
        accept(done.value);
        if (!done.value.ok) {
          action.setError(done.value.errorMessage ?? "InstaBox reported a failure.");
          return;
        }
        onClose();
      }}
    >
      {data.snapshotsAvailable ? (
        <Field label="Snapshot" hint={ready.length === 0 ? "There are no ready snapshots." : undefined}>
          <select className={inputClass} value={snapshotId} onChange={(event) => setSnapshotId(event.target.value)}>
            <option value="">{machine.snapshotId ? "The snapshot it was created from" : "Choose a snapshot"}</option>
            {ready.map((snapshot) => (
              <option key={snapshot.id} value={snapshot.id}>
                {snapshot.name} ({dateText(snapshot.createdAt)})
              </option>
            ))}
          </select>
        </Field>
      ) : (
        <Field label="Snapshot ID" hint="Your API key can't list snapshots (images:read), so enter the ID.">
          <input className={inputClass} value={snapshotId} placeholder="sn_…" onChange={(event) => setSnapshotId(event.target.value)} />
        </Field>
      )}
      <Field label="Afterwards">
        <select className={inputClass} value={after} onChange={(event) => setAfter(event.target.value)}>
          <option value="running">Start the sandbox</option>
          <option value="stopped">Leave it stopped</option>
        </select>
      </Field>
      <Check checked={confirmed} onChange={setConfirmed}>
        Replace the disks of <strong>{machine.name}</strong>. Everything written since that snapshot is lost.
      </Check>
    </FormModal>
  );
}

/** Permanent deletion: the name must be typed, and the item stays locked while InstaBox works. */
function DeleteModal({
  kind,
  name,
  id,
  busyKey,
  hint,
  onClose,
  onStep,
  remove,
}: {
  kind: "sandbox" | "snapshot";
  name: string;
  id: string;
  busyKey: string;
  hint: string;
  onClose: () => void;
  onStep: (step: DeletionStep) => void;
  /** Resolves to an inline error or an action to run after closing the dialog. */
  remove: () => Promise<{ apply?: () => void; error?: string }>;
}) {
  const action = useAction(busyKey);
  const [typed, setTyped] = useState("");
  const deleting = action.busy;
  return (
    <FormModal
      title={`Delete ${kind} permanently?`}
      submit={deleting ? "Deleting…" : `Delete ${kind}`}
      danger
      action={action}
      valid={typed === name}
      onClose={onClose}
      onSubmit={async () => {
        onStep("started");
        const done = await action.run("Delete", remove, hint);
        if (!done) return onStep("failed");
        if (done.value.error) {
          onStep("failed");
          action.setError(done.value.error);
          return;
        }
        onClose();
        done.value.apply?.();
      }}
    >
      <p className="text-[13px] leading-relaxed text-muted">
        {kind === "sandbox"
          ? "The sandbox and its disks are deleted. This can't be undone. Saved snapshots are kept."
          : "The snapshot is deleted. This can't be undone. Sandboxes created from it are not affected."}
      </p>
      <code className="block break-all text-[12px] text-muted">{id}</code>
      <Field label={`Type ${name} to confirm`}>
        <input
          className={inputClass}
          value={typed}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setTyped(event.target.value)}
        />
      </Field>
    </FormModal>
  );
}

// ---------------------------------------------------------------- Exec

type Pair = { readonly id: number; readonly name: string; readonly value: string };

/** Names to values; `null` when a filled-in name is not a valid variable name. */
function pairsInput(pairs: readonly Pair[]): Record<string, string> | undefined | null {
  const filled = pairs.filter((pair) => pair.name.trim() !== "" || pair.value !== "");
  if (filled.length === 0) return undefined;
  if (filled.some((pair) => !ENV_NAME.test(pair.name.trim()))) return null;
  return Object.fromEntries(filled.map((pair) => [pair.name.trim(), pair.value]));
}

function PairFields({
  title,
  hint,
  valueLabel,
  secret,
  pairs,
  onChange,
}: {
  title: string;
  hint: string;
  valueLabel: string;
  secret?: boolean;
  pairs: readonly Pair[];
  onChange: (pairs: readonly Pair[]) => void;
}) {
  const edit = (id: number, change: Partial<Pair>) =>
    onChange(pairs.map((pair) => (pair.id === id ? { ...pair, ...change } : pair)));
  return (
    <fieldset>
      <legend className="text-[12px] font-medium text-muted">{title}</legend>
      <p className="mb-1.5 mt-0.5 text-[11.5px] text-faint">{hint}</p>
      <div className="space-y-1.5">
        {pairs.map((pair) => (
          <div key={pair.id} className="grid grid-cols-[1fr_1fr_auto] items-center gap-1.5">
            <input
              aria-label="Variable name"
              className={`${inputClass} font-mono`}
              placeholder="NAME"
              autoComplete="off"
              spellCheck={false}
              value={pair.name}
              onChange={(event) => edit(pair.id, { name: event.target.value })}
            />
            <input
              aria-label={valueLabel}
              type={secret ? "password" : "text"}
              className={`${inputClass} font-mono`}
              placeholder={valueLabel}
              autoComplete={secret ? "new-password" : "off"}
              value={pair.value}
              onChange={(event) => edit(pair.id, { value: event.target.value })}
            />
            <DismissButton label="Remove variable" onClick={() => onChange(pairs.filter((other) => other.id !== pair.id))} />
          </div>
        ))}
        <Button
          small
          onClick={() => onChange([...pairs, { id: Math.max(0, ...pairs.map((pair) => pair.id)) + 1, name: "", value: "" }])}
        >
          Add variable
        </Button>
      </div>
      {pairsInput(pairs) === null && (
        <p className="mt-1 text-[11.5px] text-danger">Names use letters, numbers and underscores, and can't start with a number.</p>
      )}
    </fieldset>
  );
}

function ExecTab({ machine, locked }: { machine: MachineSummary; locked: boolean }) {
  const action = useAction(`exec:${machine.id}`);
  const [cmd, setCmd] = useState("");
  const [cwd, setCwd] = useState("");
  const [timeout, setTimeoutText] = useState("60");
  const [stdin, setStdin] = useState("");
  const [noHistory, setNoHistory] = useState(false);
  const [envs, setEnvs] = useState<readonly Pair[]>([]);
  const [secretEnvs, setSecretEnvs] = useState<readonly Pair[]>([]);
  const [result, setResult] = useState<ExecCommandResult>();
  const [history, setHistory] = useState<readonly ExecHistoryItem[]>();
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string>();
  const historySeq = useRef(0);

  useEffect(
    () => () => {
      historySeq.current += 1;
    },
    [],
  );

  const loadHistory = async () => {
    const mine = ++historySeq.current;
    setHistoryLoading(true);
    setHistoryError(undefined);
    try {
      const next = await client.query(reads.history, { machineId: machine.id, limit: 25 }, ExecHistoryResult);
      if (mine !== historySeq.current) return;
      setHistory(next.commands);
    } catch (failure) {
      if (mine === historySeq.current) {
        setHistoryError(errorMessage(failure, "Loading command history requires approval and machines:write."));
      }
    } finally {
      if (mine === historySeq.current) setHistoryLoading(false);
    }
  };

  const seconds = wholeNumber(timeout, 1, 600);
  const envInput = pairsInput(envs);
  const secretInput = pairsInput(secretEnvs);
  const available = machine.state === RUNNING || machine.state === "suspended";
  const valid = cmd.trim() !== "" && seconds !== null && envInput !== null && secretInput !== null;

  const run = async (event: FormEvent) => {
    event.preventDefault();
    if (!valid || locked || !available) return;
    const done = await action.run(
      "Run command",
      () =>
        client.mutate(
          writes.exec,
          defined({
            machineId: machine.id,
            cmd,
            cwd: cwd.trim() || undefined,
            timeoutSeconds: seconds,
            envs: envInput,
            secretEnvs: secretInput,
            stdin: stdin || undefined,
            noHistory: noHistory || undefined,
          }),
          ExecCommandResult,
        ),
      NOT_REPEATABLE,
    );
    if (done) setResult(done.value);
  };

  return (
    <div className="space-y-5">
      <Notice tone="warn">
        Output and history can contain secrets. InstaBox records each command and its output unless you leave it out of history.
      </Notice>
      <form onSubmit={(event) => void run(event)}>
        <fieldset disabled={action.busy} className="space-y-3">
          <Field label="Command">
            <textarea
              className={areaClass}
              rows={3}
              value={cmd}
              spellCheck={false}
              autoComplete="off"
              placeholder="uname -a"
              onChange={(event) => setCmd(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) event.currentTarget.form?.requestSubmit();
              }}
            />
          </Field>
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_160px]">
            <Field label="Working directory">
              <input className={`${inputClass} font-mono`} value={cwd} placeholder="Home folder" onChange={(e) => setCwd(e.target.value)} />
            </Field>
            <Field label="Time limit (seconds)" hint={seconds === null ? "Use 1 to 600." : undefined}>
              <input className={inputClass} inputMode="numeric" value={timeout} placeholder="60" onChange={(e) => setTimeoutText(e.target.value)} />
            </Field>
          </div>
          <Check checked={noHistory} onChange={setNoHistory}>
            Leave this command out of InstaBox history
          </Check>
          <details className="rounded-lg border border-line px-3.5 py-2.5">
            <summary className={`cursor-pointer text-[13px] font-medium ${focusRing}`}>Variables and input</summary>
            <div className="mt-3 space-y-4">
              <PairFields
                title="Organization Secrets"
                hint="Give a variable the value of a Secret saved in InstaBox. Enter the Secret's name, not its value."
                valueLabel="Secret name"
                pairs={secretEnvs}
                onChange={setSecretEnvs}
              />
              <PairFields
                title="Environment variables"
                hint="Set for this command only."
                valueLabel="Value"
                secret
                pairs={envs}
                onChange={setEnvs}
              />
              <Field label="Standard input">
                <textarea className={areaClass} rows={2} value={stdin} spellCheck={false} onChange={(e) => setStdin(e.target.value)} />
              </Field>
            </div>
          </details>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" look="primary" busy={action.busy} disabled={!valid || locked || !available}>
              {action.busy ? "Running…" : "Run command"}
            </Button>
            <span className="text-[12px] text-muted">
              {action.busy
                ? "Other changes wait until this command ends."
                : !available
                  ? "Start the sandbox to run commands."
                  : machine.state === "suspended"
                    ? "This may wake the sandbox, which then bills."
                    : "You may be asked to approve this."}
            </span>
          </div>
        </fieldset>
      </form>
      {action.error && <Notice tone="danger">{action.error}</Notice>}
      {result && <ExecOutput result={result} onClear={() => setResult(undefined)} />}

      <section className="space-y-3">
        <SectionTitle
          aside={
            <div className="flex items-center gap-1.5">
              {history !== undefined && (
                <Button small onClick={() => { historySeq.current += 1; setHistoryLoading(false); setHistory(undefined); setHistoryError(undefined); }}>
                  Hide
                </Button>
              )}
              <Button small busy={historyLoading} onClick={() => void loadHistory()}>
                {history === undefined ? "Load command history" : "Refresh history"}
              </Button>
            </div>
          }
        >
          Command history
        </SectionTitle>
        {history === undefined && !historyError && (
          <Notice tone="warn">
            Command history is not loaded automatically because command text may contain sensitive arguments. Loading it asks for approval and needs machines:write.
          </Notice>
        )}
        {historyError && <Notice tone="danger">{historyError}</Notice>}
        {history !== undefined && <CommandHistory commands={history} onUse={setCmd} />}
      </section>
    </div>
  );
}

function ExecOutput({ result, onClear }: { result: ExecCommandResult; onClear: () => void }) {
  return (
    <section aria-label="Command output" className="overflow-hidden rounded-lg border border-line">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-line bg-canvas px-3 py-2">
        <Badge tone={result.ok ? "ok" : "danger"}>Exit code {result.exitCode}</Badge>
        {result.timedOut && <Badge tone="warn">Timed out</Badge>}
        {result.signal && <Badge tone="warn">Signal {result.signal}</Badge>}
        {result.oomKilled && <Badge tone="danger">Out of memory</Badge>}
        {result.truncated && <Badge tone="warn">Output cut short</Badge>}
        {result.invalidUtf8 && <Badge tone="warn">Some bytes weren't text</Badge>}
        <span className="ml-auto flex gap-1.5">
          <CopyButton value={[result.stdout, result.stderr].filter(Boolean).join("\n")} />
          <Button small onClick={onClear}>
            Clear
          </Button>
        </span>
      </div>
      <div className="max-h-[420px] overflow-auto bg-terminal p-3.5 font-mono text-[12.5px] leading-relaxed text-[#e8e8f4]">
        {result.stdout && <pre className="whitespace-pre-wrap break-words">{result.stdout}</pre>}
        {result.stderr && (
          <pre className="whitespace-pre-wrap break-words text-[#ffb4a8]">
            <span className="sr-only">Error output: </span>
            {result.stderr}
          </pre>
        )}
        {!result.stdout && !result.stderr && <p className="text-[#a9a8c4]">No output</p>}
      </div>
    </section>
  );
}

function CommandHistory({ commands, onUse }: { commands: readonly ExecHistoryItem[]; onUse: (command: string) => void }) {
  const { now } = useShell();
  if (commands.length === 0) return <p className="text-[13px] text-muted">No commands recorded.</p>;
  return (
    <ul className="divide-y divide-line rounded-lg border border-line">
      {commands.map((command) => (
        <li key={command.id} className="flex items-center gap-3 px-3 py-2">
          <div className="min-w-0 flex-1">
            <code className="block truncate text-[12.5px]">{command.command}</code>
            <span className="text-[11.5px] text-muted">
              {command.timedOut ? "Timed out" : command.status === "exited" ? `Exit code ${command.exitCode ?? "?"}` : titleCase(command.status)}
              {command.durationMs !== undefined && ` in ${(command.durationMs / 1000).toFixed(1)} s`}
              {`, ${agoText(command.startedAt, now)}`}
            </span>
          </div>
          <Button small onClick={() => onUse(command.command)}>
            Use again
          </Button>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------- Ports

function PortsTab({
  machine,
  locked,
  detail,
  onChanged,
}: {
  machine: MachineSummary;
  locked: boolean;
  detail: MachineDetailData | undefined;
  onChanged: () => void;
}) {
  const { notify } = useShell();
  const action = useAction(`ports:${machine.id}`);
  const [port, setPort] = useState("");
  const [name, setName] = useState("");
  const [protocol, setProtocol] = useState("http");
  const [access, setAccess] = useState("private");
  const [rotate, setRotate] = useState(false);
  /** The link with its token, from the publish that created it. Cleared when this tab unmounts. */
  const [secret, setSecret] = useState<{ port: number; tokenUrl: string }>();

  const number = wholeNumber(port, 1024, 65535);
  // InstaBox serves raw TCP ports publicly only.
  const effectiveAccess = protocol === "tcp" ? "public" : access;

  const publish = async (event: FormEvent) => {
    event.preventDefault();
    if (!number || locked) return;
    const done = await action.run(
      "Publish port",
      () =>
        client.mutate(
          writes.publishPort,
          defined({
            machineId: machine.id,
            port: number,
            access: effectiveAccess,
            name: name.trim() || undefined,
            protocol,
            rotateToken: (effectiveAccess === "private" && rotate) || undefined,
          }),
          PublishPortResult,
        ),
      "If the port is now listed, make a new token to get its private link.",
    );
    if (!done) return;
    const { tokenUrl } = done.value.port;
    if (!done.visible) {
      notify("warn", `Port ${number} was published, but you left before its link was shown. Publish it again with a new token.`);
      return;
    }
    setSecret(tokenUrl ? { port: number, tokenUrl } : undefined);
    setPort("");
    setName("");
    setRotate(false);
    onChanged();
  };

  const unpublish = async (target: number) => {
    const done = await action.run(`Unpublish ${target}`, () =>
      client.mutate(writes.unpublishPort, { machineId: machine.id, port: target }, UnpublishPortResult),
    );
    if (!done) return;
    setSecret((current) => (current?.port === target ? undefined : current));
    onChanged();
  };

  return (
    <div className="space-y-5">
      {secret && (
        <SecretCard title={`Private link for port ${secret.port}`} onClear={() => setSecret(undefined)}>
          <SecretRow key={secret.tokenUrl} label="Link with access token" value={secret.tokenUrl} openable />
        </SecretCard>
      )}

      {!detail ? (
        <p className="text-[13px] text-muted">Loading ports…</p>
      ) : !detail.portsAvailable ? (
        <Notice tone="neutral">Published ports couldn't be listed. Your API key may lack machines:read.</Notice>
      ) : !detail.portsEnabled ? (
        <Notice tone="neutral">Published ports aren't turned on for this sandbox.</Notice>
      ) : detail.ports.length === 0 ? (
        <p className="text-[13px] text-muted">No published ports.</p>
      ) : (
        <Table head={["Port", "Access", "Address", ""]}>
          {detail.ports.map((entry) => (
            <tr key={entry.id || entry.port} className="border-t border-line">
              <td className="px-3 py-2.5">
                <span className="font-medium tabular-nums">{entry.port}</span>
                <span className="block text-[12px] text-muted">{entry.name ?? `Port ${entry.port}`}</span>
              </td>
              <td className="px-3 py-2.5">
                <Badge tone={entry.access === "public" ? "warn" : "ok"}>{titleCase(entry.access)}</Badge>
                <span className="mt-0.5 block text-[12px] uppercase text-muted">{entry.protocol ?? "http"}</span>
              </td>
              <td className="px-3 py-2.5">
                {entry.url.startsWith("https://") ? (
                  <a className="break-all text-info underline underline-offset-2" href={entry.url} target="_blank" rel="noopener noreferrer">
                    {entry.url}
                  </a>
                ) : (
                  <code className="break-all text-[12px]">{entry.url || "No address"}</code>
                )}
              </td>
              <td className="px-3 py-2.5">
                <div className="flex justify-end gap-1.5">
                  {entry.access === "private" && (
                    <Button
                      small
                      title="Fills in the form below. The old link stops working."
                      disabled={locked || action.busy}
                      onClick={() => {
                        setPort(String(entry.port));
                        setName(entry.name ?? "");
                        setProtocol("http");
                        setAccess("private");
                        setRotate(true);
                      }}
                    >
                      New link…
                    </Button>
                  )}
                  <Button
                    small
                    look="quietDanger"
                    busy={action.running === `Unpublish ${entry.port}`}
                    disabled={locked || action.busy}
                    onClick={() => void unpublish(entry.port)}
                  >
                    Unpublish
                  </Button>
                </div>
              </td>
            </tr>
          ))}
        </Table>
      )}

      <form className="rounded-lg border border-line p-4" onSubmit={(event) => void publish(event)}>
        <fieldset disabled={locked || action.busy} className="space-y-3">
          <SectionTitle>Publish a port</SectionTitle>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Port" hint={port && !number ? "Use 1024 to 65535." : "1024 to 65535, except 5901 and 6768."}>
              <input className={inputClass} inputMode="numeric" value={port} placeholder="3000" onChange={(e) => setPort(e.target.value)} />
            </Field>
            <Field label="Name">
              <input className={inputClass} value={name} maxLength={100} placeholder="Optional" onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label="Protocol">
              <select className={inputClass} value={protocol} onChange={(event) => setProtocol(event.target.value)}>
                <option value="http">HTTP</option>
                <option value="tcp">Raw TCP</option>
              </select>
            </Field>
            <Field label="Who can open it">
              <select
                className={inputClass}
                value={effectiveAccess}
                disabled={protocol === "tcp"}
                onChange={(event) => setAccess(event.target.value)}
              >
                <option value="private">Private: needs a token</option>
                <option value="public">Public: anyone with the address</option>
              </select>
            </Field>
          </div>
          {effectiveAccess === "public" ? (
            <Notice tone="warn">
              {protocol === "tcp" && "Raw TCP ports are always public. "}Anyone who has the address can reach this port.
            </Notice>
          ) : (
            <Check checked={rotate} onChange={setRotate}>
              Make a new token. Links made earlier for this port stop working.
            </Check>
          )}
          <Button type="submit" look="primary" busy={action.running === "Publish port"} disabled={!number}>
            Publish port
          </Button>
        </fieldset>
      </form>
      {action.error && <Notice tone="danger">{action.error}</Notice>}
    </div>
  );
}

function Table({ head, children }: { head: readonly string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto rounded-lg border border-line bg-white">
      <table className="w-full min-w-[620px] border-collapse text-left align-top text-[13px]">
        <thead>
          <tr className="text-[12px] text-muted">
            {head.map((title, index) => (
              <th key={title || index} scope="col" className="px-3 py-2 font-medium">
                {title || <span className="sr-only">Actions</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- Desktop and SSH access

const HOUR = 3600;

function TtlField({
  value,
  options,
  disabled,
  onChange,
}: {
  value: number;
  options: readonly number[];
  disabled?: boolean;
  onChange: (value: number) => void;
}) {
  return (
    <Field label="Works for">
      <select className={inputClass} value={value} disabled={disabled} onChange={(event) => onChange(Number(event.target.value))}>
        {options.map((seconds) => (
          <option key={seconds} value={seconds}>
            {secondsText(seconds)}
          </option>
        ))}
      </select>
    </Field>
  );
}

/** Holds one-time secrets in state only. The inspector unmounts it on every tab, view or sandbox change. */
function AccessTab({ machine, locked }: { machine: MachineSummary; locked: boolean }) {
  const { notify } = useShell();
  const desktop = useAction(`desktop:${machine.id}`);
  const [desktopTtl, setDesktopTtl] = useState(HOUR);
  const [viewOnly, setViewOnly] = useState(true);
  const [link, setLink] = useState<DesktopStreamResult>();
  const [revoking, setRevoking] = useState(false);

  const ssh = useAction(`ssh:${machine.id}`);
  const [tokenName, setTokenName] = useState("");
  const [sshTtl, setSshTtl] = useState(24 * HOUR);
  const [noExpiry, setNoExpiry] = useState(false);
  const [background, setBackground] = useState(false);
  const [token, setToken] = useState<SshTokenResult>();

  const makeLink = async () => {
    const done = await desktop.run(
      "Create link",
      () =>
        client.mutate(writes.desktopLink, { machineId: machine.id, ttlSeconds: desktopTtl, viewOnly }, DesktopStreamResult),
      NOT_REPEATABLE,
    );
    if (!done) return;
    if (done.visible) setLink(done.value);
    else notify("warn", `A desktop link for ${machine.name} was created after you left, so it wasn't shown. Revoke it if you don't need it.`);
  };

  const makeToken = async () => {
    const done = await ssh.run(
      "Create token",
      () =>
        client.mutate(
          writes.sshToken,
          defined({
            machineId: machine.id,
            name: tokenName.trim() || undefined,
            ttlSeconds: noExpiry ? undefined : sshTtl,
            noExpiry: noExpiry || undefined,
            background: background || undefined,
          }),
          SshTokenResult,
        ),
      NOT_REPEATABLE,
    );
    if (!done) return;
    if (done.visible) setToken(done.value);
    else notify("warn", `An SSH token for ${machine.name} was created after you left, so it wasn't shown. Revoke it in InstaBox.`);
  };

  return (
    <div className="grid gap-8 xl:grid-cols-2">
      <section className="min-w-0 space-y-3.5">
        <div>
          <SectionTitle>Desktop</SectionTitle>
          <p className="text-[12.5px] leading-relaxed text-muted">
            Anyone with the link can open this desktop without signing in. The sandbox must be running.
          </p>
        </div>
        <fieldset disabled={locked || desktop.busy} className="space-y-3.5">
          <TtlField value={desktopTtl} options={[900, HOUR, 8 * HOUR, 24 * HOUR]} onChange={setDesktopTtl} />
          <Check checked={viewOnly} onChange={setViewOnly}>
            View only
          </Check>
          {!viewOnly && <Notice tone="warn">Anyone with this link can control the mouse and keyboard.</Notice>}
          <div className="flex flex-wrap gap-2">
            <Button look="primary" busy={desktop.running === "Create link"} onClick={() => void makeLink()}>
              Create desktop link
            </Button>
            <Button look="quietDanger" onClick={() => setRevoking(true)}>
              Revoke all links…
            </Button>
          </div>
        </fieldset>
        {desktop.error && !revoking && <Notice tone="danger">{desktop.error}</Notice>}
        {link && (
          <SecretCard title="Desktop link" onClear={() => setLink(undefined)}>
            <SecretRow key={link.url} label={`Works until ${dateText(link.expiresAt)}`} value={link.url} openable />
          </SecretCard>
        )}
      </section>

      <section className="min-w-0 space-y-3.5">
        <div>
          <SectionTitle>SSH</SectionTitle>
          <p className="text-[12.5px] leading-relaxed text-muted">
            The token signs in by itself. Revoke tokens in the InstaBox dashboard.
          </p>
        </div>
        <fieldset disabled={locked || ssh.busy} className="space-y-3.5">
          <Field label="Token name">
            <input className={inputClass} value={tokenName} maxLength={100} placeholder="Optional" onChange={(e) => setTokenName(e.target.value)} />
          </Field>
          <TtlField
            value={sshTtl}
            options={[HOUR, 24 * HOUR, 7 * 24 * HOUR, 30 * 24 * HOUR]}
            disabled={noExpiry}
            onChange={setSshTtl}
          />
          <Check checked={noExpiry} onChange={setNoExpiry}>
            Never expires
          </Check>
          {noExpiry && <Notice tone="danger">This token works until someone revokes it. Use an expiry unless you must not.</Notice>}
          <Check checked={background} onChange={setBackground}>
            For an app that stays connected in the background. Don't use this for editors.
          </Check>
          <Button look="primary" busy={ssh.busy} onClick={() => void makeToken()}>
            Create SSH token
          </Button>
        </fieldset>
        {ssh.error && <Notice tone="danger">{ssh.error}</Notice>}
        {token && (
          <SecretCard title={token.name ? `SSH token ${token.name}` : "SSH token"} onClear={() => setToken(undefined)}>
            <SecretRow key={token.command} label="SSH command" value={token.command} />
            <SecretRow key={token.token} label="Token" value={token.token} />
            <dl className="grid grid-cols-2 gap-3">
              <Fact name="Host">
                {token.host}:{token.port}
              </Fact>
              <Fact name="Expires">{token.expiresAt ? dateText(token.expiresAt) : "Never"}</Fact>
            </dl>
            {token.hostKeyFingerprint && (
              <Fact name="Host key">
                <code className="break-all text-[12px]">{token.hostKeyFingerprint}</code>
              </Fact>
            )}
          </SecretCard>
        )}
      </section>

      {revoking && (
        <FormModal
          title="Revoke all desktop links?"
          submit="Revoke links"
          danger
          action={desktop}
          onClose={() => setRevoking(false)}
          onSubmit={async () => {
            const done = await desktop.run("Revoke links", () =>
              client.mutate(writes.revokeDesktop, { machineId: machine.id }, RevokeDesktopResult),
            );
            if (!done) return;
            setLink(undefined);
            setRevoking(false);
            notify("ok", `Desktop links for ${machine.name} no longer work.`);
          }}
        >
          <p className="text-[13px] leading-relaxed text-muted">
            Every desktop link for <strong>{machine.name}</strong> stops working, and open sessions end.
          </p>
        </FormModal>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Files

const joinPath = (folder: string, name: string) => `${folder.replace(/\/+$/, "")}/${name}`;
const parentPath = (path: string) => path.replace(/\/+$/, "").replace(/\/[^/]*$/, "") || "/";

/**
 * Reads only when the person asks. Each read runs as root, needs approval and can wake a paused
 * sandbox, which then bills, so nothing here may load from an effect.
 */
function FilesTab({ machine, locked }: { machine: MachineSummary; locked: boolean }) {
  const [path, setPath] = useState("/");
  const [listing, setListing] = useState<FilesListing>();
  const [loading, setLoading] = useState<string>();
  const [error, setError] = useState<string>();
  const seq = useRef(0);
  const available = !locked && (machine.state === RUNNING || machine.state === "suspended");

  const cancel = () => {
    seq.current += 1;
    setLoading(undefined);
  };
  const browse = async (target: string) => {
    if (!available) return;
    const mine = ++seq.current;
    setLoading(target);
    setError(undefined);
    try {
      const next = await client.query(reads.files, { machineId: machine.id, path: target }, FilesListing);
      if (mine !== seq.current) return;
      setListing(next);
      setPath(next.path);
    } catch (failure) {
      if (mine === seq.current) setError(errorMessage(failure, "Check that the path exists."));
    } finally {
      if (mine === seq.current) setLoading(undefined);
    }
  };

  return (
    <div className="space-y-4">
      <Notice tone="warn">
        Each folder or file you open is read as root, so it can show secrets. It also wakes a paused sandbox, which then bills.
        Nothing is read until you ask.
      </Notice>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (path.startsWith("/")) void browse(path);
        }}
      >
        <div className="min-w-52 flex-1">
          <Field label="Path">
            <input
              className={`${inputClass} font-mono`}
              value={path}
              spellCheck={false}
              aria-invalid={!path.startsWith("/")}
              onChange={(event) => setPath(event.target.value)}
            />
          </Field>
        </div>
        <Button type="submit" disabled={!available || loading !== undefined || !path.startsWith("/")}>
          Open path
        </Button>
        <Button look={listing ? "plain" : "primary"} disabled={!available || loading !== undefined} onClick={() => void browse("/")}>
          Browse files (/)
        </Button>
      </form>
      {!available && <p className="text-[12.5px] text-muted">Start the sandbox to read its files.</p>}
      {loading !== undefined && (
        <div className="flex flex-wrap items-center gap-3 text-[13px] text-muted" role="status">
          <Spinner />
          <span className="min-w-0 truncate">Reading {loading}</span>
          <Button
            small
            title="Stops waiting for this response in the browser; an approved read may still complete on InstaBox."
            onClick={cancel}
          >
            Stop waiting
          </Button>
          <span className="text-[11.5px] text-faint">An approved read may still finish on InstaBox.</span>
        </div>
      )}
      {error && <Notice tone="danger">{error}</Notice>}
      {listing && (
        <FileView
          listing={listing}
          disabled={!available || loading !== undefined}
          onOpen={(target) => void browse(target)}
          onClear={() => {
            cancel();
            setListing(undefined);
            setPath("/");
          }}
        />
      )}
    </div>
  );
}

function FileView({
  listing,
  disabled,
  onOpen,
  onClear,
}: {
  listing: FilesListing;
  disabled: boolean;
  onOpen: (path: string) => void;
  onClear: () => void;
}) {
  const folder = listing.type === "dir";
  const detail = (entry: FileItem) => (entry.type === "dir" ? "Folder" : entry.type === "symlink" ? "Link" : bytesText(entry.size));
  return (
    <section aria-label="Files" className="overflow-hidden rounded-lg border border-line">
      <div className="flex flex-wrap items-center gap-2 border-b border-line bg-canvas px-3 py-2">
        <Button small disabled={disabled || listing.path === "/"} onClick={() => onOpen(parentPath(listing.path))}>
          Up
        </Button>
        <code className="min-w-0 flex-1 break-all text-[12.5px]">{listing.path}</code>
        {!folder && <span className="text-[12px] text-muted">{bytesText(listing.size)}</span>}
        {listing.content !== undefined && !listing.binary && <CopyButton value={listing.content} />}
        <Button small onClick={onClear}>
          Clear
        </Button>
      </div>
      {listing.truncated && (
        <p className="border-b border-warn-line bg-warn-soft px-3 py-2 text-[12.5px] text-warn">
          {folder ? "This folder has more items than are shown." : "This file is longer than what is shown."}
        </p>
      )}
      {folder ? (
        listing.entries.length === 0 ? (
          <p className="px-3 py-6 text-center text-[13px] text-muted">This folder is empty.</p>
        ) : (
          <ul className="max-h-[480px] divide-y divide-line overflow-y-auto">
            {listing.entries.map((entry) => (
              <li key={entry.name}>
                <button
                  type="button"
                  disabled={disabled || entry.type === "other"}
                  onClick={() => onOpen(joinPath(listing.path, entry.name))}
                  className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_80px] gap-3 px-3 py-2 text-left text-[13px] hover:bg-sunken focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand disabled:cursor-default disabled:text-faint sm:grid-cols-[minmax(0,1fr)_80px_110px_110px]"
                >
                  <span className={`truncate font-mono ${entry.type === "dir" ? "font-semibold" : ""}`}>
                    {entry.name}
                    {entry.type === "dir" && "/"}
                    {entry.target && <span className="font-normal text-muted"> → {entry.target}</span>}
                  </span>
                  <span className="text-right text-[12px] tabular-nums text-muted">{detail(entry)}</span>
                  <span className="hidden font-mono text-[12px] text-muted sm:block">{entry.mode}</span>
                  <span className="hidden truncate text-[12px] text-muted sm:block">{dateText(entry.modTime)}</span>
                </button>
              </li>
            ))}
          </ul>
        )
      ) : listing.binary || listing.content === undefined ? (
        <p className="px-3 py-6 text-center text-[13px] text-muted">
          {listing.binary ? "This is a binary file, so it can't be shown as text." : "This item has no text to show."}
        </p>
      ) : (
        <pre className="max-h-[480px] overflow-auto whitespace-pre-wrap break-words bg-terminal p-3.5 text-[12.5px] leading-relaxed text-[#e8e8f4]">
          {listing.content || "(empty file)"}
        </pre>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- Snapshots

function SnapshotModal({
  machines,
  usage,
  onClose,
}: {
  machines: readonly MachineSummary[];
  usage: UsageSummary | undefined;
  onClose: () => void;
}) {
  const { notify } = useShell();
  const [machineId, setMachineId] = useState(machines[0]?.id ?? "");
  const machine = machines.find((entry) => entry.id === machineId);
  const action = useAction(`snapshot:${machineId}`);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [rootOnly, setRootOnly] = useState(false);
  const mustStop = usage?.liveSnapshots === false && machine?.state === RUNNING;
  return (
    <FormModal
      title="Save snapshot"
      submit="Save snapshot"
      action={action}
      valid={machine !== undefined && SNAPSHOT_NAME.test(name) && !mustStop}
      onClose={onClose}
      onSubmit={async () => {
        const input = defined({
          machineId,
          name,
          description: description.trim() || undefined,
          rootOnly: rootOnly || undefined,
        });
        const done = await action.run(
          "Save snapshot",
          () =>
            keyed(`snapshot:${machineId}`, "Snapshot", input, (idempotencyKey) =>
              client.mutate(writes.snapshot, { ...input, idempotencyKey }, SnapshotResult),
            ),
          `Saving snapshots needs an API key with images:write. ${SAFE_RETRY}`,
        );
        if (!done) return;
        const { ok, snapshot } = done.value;
        if (!ok) {
          action.setError(snapshot.error ?? `Couldn't save snapshot ${snapshot.name}.`);
          return;
        }
        onClose();
        notify("ok", snapshot.status === "ready" ? `Saved ${snapshot.name}.` : `Saving ${snapshot.name}. It's ready once uploaded.`);
      }}
    >
      {machines.length > 1 && (
        <Field label="Sandbox">
          <select className={inputClass} value={machineId} onChange={(event) => setMachineId(event.target.value)}>
            {machines.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      {mustStop && <Notice tone="warn">Your plan saves snapshots of stopped sandboxes only. Stop this one first.</Notice>}
      <Field label="Snapshot name" hint="Letters, numbers, dots, dashes and underscores. It can't start with sn_ or im_.">
        <input className={inputClass} value={name} autoComplete="off" spellCheck={false} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Description">
        <input className={inputClass} value={description} placeholder="Optional" onChange={(e) => setDescription(e.target.value)} />
      </Field>
      <Check checked={rootOnly} onChange={setRootOnly}>
        System files only. Leaves out /data.
      </Check>
      {!rootOnly && <Notice tone="warn">The snapshot includes /data and any passwords or keys saved in the home folder.</Notice>}
    </FormModal>
  );
}

function SnapshotsView({
  data,
  machines,
  names,
  usage,
  deletingIds,
  onCreate,
  onDeletion,
  onDeleted,
  onRefresh,
}: {
  data: DashboardData;
  machines: readonly MachineSummary[];
  names: ReadonlyMap<string, string>;
  usage: UsageSummary | undefined;
  deletingIds: Deletions;
  onCreate: (snapshotId: string) => void;
  onDeletion: (id: string, step: DeletionStep) => void;
  onDeleted: (snapshotId: string) => void;
  onRefresh: () => void;
}) {
  const { now, notify } = useShell();
  const [saving, setSaving] = useState(false);
  const [target, setTarget] = useState<SnapshotSummary>();
  const sources = machines.filter((machine) => machine.state === RUNNING || machine.state === "stopped");
  if (!data.snapshotsAvailable) {
    return (
      <Empty title="Snapshots aren't available">
        This API key can't list snapshots, or InstaBox didn't answer. Listing needs images:read, saving needs images:write and
        deleting needs images:delete. Sandboxes still work.
      </Empty>
    );
  }
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <p className="text-[12.5px] text-muted">Saving needs an API key with images:write. Deleting needs images:delete.</p>
        <Button disabled={sources.length === 0} onClick={() => setSaving(true)}>
          Save snapshot…
        </Button>
      </div>
      {data.snapshots.length === 0 ? (
        <Empty title="No snapshots yet">Save a sandbox's disks to start new sandboxes from them later.</Empty>
      ) : (
        <Table head={["Snapshot", "Status", "Saved from", "Disk size", "Created", ""]}>
          {data.snapshots.map((snapshot) => {
            const deleting = snapshot.id in deletingIds;
            return (
              <tr key={snapshot.id} className="border-t border-line">
                <td className="px-3 py-2.5">
                  <span className="font-medium">{snapshot.name}</span>
                  {snapshot.description && <span className="block text-[12px] text-muted">{snapshot.description}</span>}
                  {snapshot.error && <span className="block text-[12px] text-danger">{snapshot.error}</span>}
                </td>
                <td className="px-3 py-2.5">
                  <StatePill state={deleting ? "deleting" : snapshot.status} />
                </td>
                <td className="px-3 py-2.5">
                  {names.get(snapshot.sourceMachineId ?? "") ?? <code className="text-[11.5px] text-muted">{snapshot.sourceMachineId ?? "—"}</code>}
                </td>
                <td className="whitespace-nowrap px-3 py-2.5 tabular-nums">
                  {bytesText((snapshot.rootSizeBytes ?? 0) + (snapshot.dataSizeBytes ?? 0) || undefined)}
                </td>
                <td className="whitespace-nowrap px-3 py-2.5">{agoText(snapshot.createdAt, now)}</td>
                <td className="px-3 py-2.5">
                  <div className="flex justify-end gap-1.5">
                    <Button small disabled={deleting || snapshot.status !== "ready"} onClick={() => onCreate(snapshot.id)}>
                      Create sandbox
                    </Button>
                    <Button small look="quietDanger" disabled={deleting} onClick={() => setTarget(snapshot)}>
                      Delete…
                    </Button>
                  </div>
                </td>
              </tr>
            );
          })}
        </Table>
      )}
      {saving && <SnapshotModal machines={sources} usage={usage} onClose={() => setSaving(false)} />}
      {target && (
        <DeleteModal
          kind="snapshot"
          name={target.name}
          id={target.id}
          busyKey={`snapshot-delete:${target.id}`}
          hint={`Deleting snapshots needs an API key with images:delete. ${SAFE_RETRY}`}
          onClose={() => setTarget(undefined)}
          onStep={(step) => onDeletion(target.id, step)}
          remove={async () => {
            const result = await keyed(
              `snapshot-delete:${target.id}`,
              "Delete",
              { snapshotId: target.id },
              (idempotencyKey) =>
                client.mutate(writes.removeSnapshot, { snapshotId: target.id, idempotencyKey }, DeleteSnapshotResult),
            );
            if (!result.ok) {
              return { error: `Couldn't delete snapshot ${target.name}.` };
            }
            return {
              apply: () => {
                onDeletion(target.id, "accepted");
                onDeleted(target.id);
                onRefresh();
                notify("ok", `Deleted snapshot ${target.name}.`);
              },
            };
          }}
        />
      )}
    </>
  );
}

// ---------------------------------------------------------------- Templates

function TemplatesView({ data, onCreate }: { data: DashboardData; onCreate: (templateId: string) => void }) {
  if (!data.templatesAvailable) {
    return <Empty title="Templates couldn't be loaded">You can still create a sandbox from the default template.</Empty>;
  }
  if (data.templates.length === 0) return <Empty title="No templates">InstaBox returned no templates for this account.</Empty>;
  return (
    <Table head={["Template", "System", "Default size", ""]}>
      {data.templates.map((template) => {
        const blocked = templateBlocked(template);
        return (
          <tr key={templateRef(template)} className="border-t border-line">
            <td className="max-w-[460px] px-3 py-2.5">
              <span className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium">{template.id}</span>
                {template.default && <Badge tone="info">Default</Badge>}
                {template.gpu && <Badge>GPU</Badge>}
              </span>
              {template.description && <span className="mt-0.5 block text-[12.5px] text-muted">{template.description}</span>}
              <code className="text-[11.5px] text-faint">{template.version}</code>
            </td>
            <td className="px-3 py-2.5">{[template.os ?? "linux", template.arch].filter(Boolean).join(", ")}</td>
            <td className="px-3 py-2.5">
              {[
                template.defaultVcpus !== undefined && `${template.defaultVcpus} vCPU`,
                template.defaultMemMiB !== undefined && `${gib(template.defaultMemMiB)} GiB`,
                template.defaultDiskGiB !== undefined && `${template.defaultDiskGiB} GiB disk`,
              ]
                .filter(Boolean)
                .join(" · ") || "—"}
            </td>
            <td className="px-3 py-2.5 text-right">
              {blocked ? (
                <span className="text-[12px] text-muted">{blocked}</span>
              ) : (
                <Button small onClick={() => onCreate(templateRef(template))}>
                  Create sandbox
                </Button>
              )}
            </td>
          </tr>
        );
      })}
    </Table>
  );
}

// ---------------------------------------------------------------- Activity

function ActivityList({ entries, now, names }: { entries: readonly ActivityEntry[]; now: number; names?: ReadonlyMap<string, string> }) {
  if (entries.length === 0) return <p className="text-[13px] text-muted">Nothing done through this app yet.</p>;
  return (
    <ul className="divide-y divide-line">
      {entries.map((entry) => (
        <li key={entry.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-[13px]">
          <span className="min-w-0 flex-1 break-words">
            {entry.summary}
            {names && entry.machineId && <span className="text-muted"> on {names.get(entry.machineId) ?? entry.machineId}</span>}
          </span>
          {entry.status !== "ok" && <Badge tone={entry.status === "failed" ? "danger" : "warn"}>{titleCase(entry.status)}</Badge>}
          <time className="text-[12px] text-muted" dateTime={new Date(entry.createdAt).toISOString()} title={dateText(entry.createdAt)}>
            {agoText(entry.createdAt, now)}
          </time>
        </li>
      ))}
    </ul>
  );
}

function ActivityView({
  data,
  machines,
  names,
}: {
  data: DashboardData;
  machines: readonly MachineSummary[];
  names: ReadonlyMap<string, string>;
}) {
  const { now } = useShell();
  const [machineId, setMachineId] = useState("");
  const [loaded, setLoaded] = useState<{ machineId: string; entries: readonly ActivityEntry[] }>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let cancelled = false;
    client.query(reads.activity, defined({ machineId: machineId || undefined, limit: 100 }), array(ActivityEntry)).then(
      (entries) => {
        if (cancelled) return;
        setLoaded({ machineId, entries });
        setError(undefined);
      },
      (failure: unknown) => {
        if (!cancelled) setError(errorMessage(failure));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [machineId, data.fetchedAt]);

  // Until the full log arrives, the dashboard's latest rows stand in.
  const entries =
    loaded?.machineId === machineId
      ? loaded.entries
      : data.recentActivity.filter((entry) => !machineId || entry.machineId === machineId);
  return (
    <div className={`${cardClass} px-5 pb-3 pt-4`}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
        <p className="text-[12.5px] text-muted">Actions taken through this app with your account.</p>
        <select
          aria-label="Filter by sandbox"
          className={`${inputClass} max-w-60`}
          value={machineId}
          onChange={(event) => setMachineId(event.target.value)}
        >
          <option value="">All sandboxes</option>
          {machines.map((machine) => (
            <option key={machine.id} value={machine.id}>
              {machine.name}
            </option>
          ))}
        </select>
      </div>
      {error && <Notice tone="danger">{error}</Notice>}
      <ActivityList entries={entries} now={now} names={names} />
    </div>
  );
}

// ---------------------------------------------------------------- Create sandbox

function CreateModal({
  from,
  data,
  onClose,
  onCreated,
}: {
  from: CreateFrom;
  data: DashboardData;
  onClose: () => void;
  onCreated: (machineId: string | undefined) => void;
}) {
  const { accept } = useShell();
  const action = useAction("create");
  const [source, setSource] = useState(
    from.snapshotId ? `snapshot:${from.snapshotId}` : from.templateId ? `template:${from.templateId}` : "",
  );
  const [name, setName] = useState("");
  const [autoPause, setAutoPause] = useState("");
  const [vcpus, setVcpus] = useState("");
  const [memory, setMemory] = useState("");
  const [disk, setDisk] = useState("");
  const [start, setStart] = useState(true);

  const cpu = wholeNumber(vcpus, 1, 32);
  const mem = memoryMiB(memory);
  const diskGiB = wholeNumber(disk, 1, 1024);
  const [kind, sourceId] = [source.slice(0, source.indexOf(":")), source.slice(source.indexOf(":") + 1)];
  const templates = data.templates.filter((template) => !templateBlocked(template));
  const snapshots = data.snapshots.filter((snapshot) => snapshot.status === "ready");
  return (
    <FormModal
      title="New sandbox"
      submit="Create sandbox"
      action={action}
      valid={nameValid(name) && cpu !== null && mem !== null && diskGiB !== null}
      onClose={onClose}
      onSubmit={async () => {
        const input = defined({
          name: name || undefined,
          templateId: kind === "template" ? sourceId : undefined,
          snapshotId: kind === "snapshot" ? sourceId : undefined,
          vcpus: cpu ?? undefined,
          memMiB: mem ?? undefined,
          persistentDiskGiB: diskGiB ?? undefined,
          autoSuspendAfterSeconds: autoPauseInput(autoPause),
          desiredState: start ? undefined : "stopped",
        });
        const done = await action.run("Create sandbox", () =>
          keyed("create", "Create", input, (idempotencyKey) =>
            client.mutate(writes.create, { ...input, idempotencyKey }, OperationResult),
          ),
        );
        if (!done) return;
        accept(done.value);
        if (!done.value.ok) {
          action.setError(done.value.errorMessage ?? "InstaBox reported a failure.");
          return;
        }
        onCreated(done.value.machineId);
      }}
    >
      <Field
        label="Start from"
        hint={
          !data.templatesAvailable
            ? "Templates couldn't be loaded."
            : !data.snapshotsAvailable
              ? "Snapshots aren't listed: that needs images:read."
              : undefined
        }
      >
        <select className={inputClass} value={source} onChange={(event) => setSource(event.target.value)}>
          <option value="">Default template</option>
          {templates.length > 0 && (
            <optgroup label="Templates">
              {templates.map((template) => (
                <option key={templateRef(template)} value={`template:${templateRef(template)}`}>
                  {template.id} ({template.version})
                </option>
              ))}
            </optgroup>
          )}
          {snapshots.length > 0 && (
            <optgroup label="Snapshots">
              {snapshots.map((snapshot) => (
                <option key={snapshot.id} value={`snapshot:${snapshot.id}`}>
                  {snapshot.name}
                </option>
              ))}
            </optgroup>
          )}
        </select>
      </Field>
      <NameField value={name} onChange={setName} placeholder="Chosen for you" />
      <AutoPauseField value={autoPause} onChange={setAutoPause} unchanged="Plan default" />
      <details className="rounded-lg border border-line px-3.5 py-2.5">
        <summary className={`cursor-pointer text-[13px] font-medium ${focusRing}`}>Size</summary>
        <div className="mt-3 space-y-3">
          <SizeFields vcpus={vcpus} memory={memory} onVcpus={setVcpus} onMemory={setMemory} placeholder="Default" />
          <Field label="Data disk (GiB)" hint={diskGiB === null ? "Use 1 to 1024." : "Most plans set this from the size."}>
            <input className={inputClass} inputMode="numeric" value={disk} placeholder="Default" onChange={(e) => setDisk(e.target.value)} />
          </Field>
        </div>
      </details>
      <Check checked={start} onChange={setStart}>
        Start it now. A running sandbox bills.
      </Check>
    </FormModal>
  );
}

// ---------------------------------------------------------------- Mount

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
