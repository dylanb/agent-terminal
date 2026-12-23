// Runtime configuration seam (§15.7): env-overridable thresholds, no magic numbers downstream.

import { MAX_TIMER_DELAY_MS } from './timerBounds';
// §27.9.1 N9b.5(e)
export const AUTO_GATE_DECISION_DEFAULT_MS = 300_000;

const DEFAULTS = {
  quietMs: 1000,
  dedupRetention: 200,
  maxCommandSummaries: 200,
  maxOpenSpans: 64,
  maxExtractedRows: 2000,
  reportMinChars: 120, // §15.3
  // §16.5: must exceed the active→quiet gap of the agent's reply, or the reply gets suppressed too.
  selfInjectWindowMs: 30_000,
  maxDoneTodos: 50, // §16.4
  // §27.12/D48 — env keeps the historical APP_TURN_TIMEOUT_MS name.
  stallTimeoutMs: 2_700_000,
  // §5: a shell that exits within this window of spawn is a startup failure — keep the window open
  // for the diagnostic rather than terminating the app.
  startupExitGraceMs: 1000,
  // §27.11
  costSampleMs: 2000,
  // §27.11
  sessionLogChunkBytes: 64 * 1024,
  shellQuitGraceMs: 2000,
  branchRefreshMs: 300_000,
  waitingLookupTimeoutMs: 1000,
  agentWaitMs: 60_000,
} as const;

/** Ceiling on `sessionLogChunkBytes`: every field-local check passes a value the `Buffer` allocator then
 *  refuses. */
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;

export interface RuntimeConfig {
  quietMs: number;
  shellIntegration: boolean;
  adapterEnabled(id: string): boolean;
  dedupRetention: number;
  maxCommandSummaries: number;
  maxOpenSpans: number;
  maxExtractedRows: number;
  reportMinChars: number;
  selfInjectWindowMs: number;
  maxDoneTodos: number;
  stallTimeoutMs: number;
  startupExitGraceMs: number;
  costSampleMs: number;
  sessionLogChunkBytes: number;
  shellQuitGraceMs: number;
  branchRefreshMs: number;
  autoGateDecisionMs: number;
  waitingLookupTimeoutMs: number;
  agentWaitMs: number;
  /** The program names that count as an agent at the terminal's prompt (§27.2). */
  agentCommands: readonly string[];
}

/** Parse a positive integer env value; fall back on unset/garbage/non-positive (§15.7). */
function posInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** `posInt` for a key whose value reaches an allocation: an above-range value is clamped to `max` rather
 *  than dropped to the default, so an operator who asked for more gets as much as the process can give. */
function posIntCapped(raw: string | undefined, fallback: number, max: number): number {
  return Math.min(posInt(raw, fallback), max);
}

const DEFAULT_AGENT_COMMANDS: readonly string[] = ['claude', 'codex'];

function nameList(raw: string | undefined, fallback: readonly string[]): readonly string[] {
  const names = (raw ?? '').split(',').map((n) => n.trim()).filter((n) => n !== '');
  return names.length > 0 ? names : fallback;
}

/** Parse a finite positive timer delay in ms: rounded up, clamped to the timer maximum (§27.9.1 N9b.5(e)). */
function timerMs(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), MAX_TIMER_DELAY_MS) : fallback;
}

export function resolveRuntimeConfig(env: NodeJS.ProcessEnv): RuntimeConfig {
  return {
    quietMs: posInt(env.APP_QUIET_MS, DEFAULTS.quietMs),
    shellIntegration: env.APP_SHELL_INTEGRATION !== '0',
    adapterEnabled: (id) => (id === 'claude-code' ? env.APP_ADAPTER_CLAUDE_CODE !== '0' : true),
    dedupRetention: posInt(env.APP_DEDUP_RETENTION, DEFAULTS.dedupRetention),
    maxCommandSummaries: posInt(env.APP_MAX_COMMAND_SUMMARIES, DEFAULTS.maxCommandSummaries),
    maxOpenSpans: posInt(env.APP_MAX_OPEN_SPANS, DEFAULTS.maxOpenSpans),
    maxExtractedRows: posInt(env.APP_MAX_EXTRACTED_ROWS, DEFAULTS.maxExtractedRows),
    reportMinChars: posInt(env.APP_REPORT_MIN_CHARS, DEFAULTS.reportMinChars),
    selfInjectWindowMs: posInt(env.APP_SELF_INJECT_WINDOW_MS, DEFAULTS.selfInjectWindowMs),
    maxDoneTodos: posInt(env.APP_MAX_DONE_TODOS, DEFAULTS.maxDoneTodos),
    stallTimeoutMs: posInt(env.APP_TURN_TIMEOUT_MS, DEFAULTS.stallTimeoutMs),
    startupExitGraceMs: posInt(env.APP_STARTUP_EXIT_GRACE_MS, DEFAULTS.startupExitGraceMs),
    costSampleMs: posIntCapped(env.APP_COST_SAMPLE_MS, DEFAULTS.costSampleMs, MAX_TIMER_DELAY_MS),
    sessionLogChunkBytes: posIntCapped(env.APP_SESSION_LOG_CHUNK_BYTES, DEFAULTS.sessionLogChunkBytes, MAX_CHUNK_BYTES),
    shellQuitGraceMs: timerMs(env.APP_SHELL_QUIT_GRACE_MS, DEFAULTS.shellQuitGraceMs),
    branchRefreshMs: timerMs(env.APP_BRANCH_REFRESH_MS, DEFAULTS.branchRefreshMs),
    autoGateDecisionMs: timerMs(env.APP_AUTO_GATE_DECISION_MS, AUTO_GATE_DECISION_DEFAULT_MS),
    waitingLookupTimeoutMs: timerMs(env.APP_WAITING_LOOKUP_TIMEOUT_MS, DEFAULTS.waitingLookupTimeoutMs),
    agentWaitMs: timerMs(env.APP_AGENT_WAIT_MS, DEFAULTS.agentWaitMs),
    agentCommands: nameList(env.APP_AGENT_COMMANDS, DEFAULT_AGENT_COMMANDS),
  };
}
