// The flow audit record (§25): the on-disk vocabulary, path derivation, serialize↔parse pair, and
// the start-opens/advance-appends classifier — one definition shared by the main-process writer, the
// tests, and a future viewer so the format and its meaning cannot drift (CLAUDE.md src/shared rule).

import yaml from 'js-yaml';
import type { TurnOrigin } from './turnOrigin';
import { GATE_DECISION_OPTIONS, type FlowStatus, type GateDecisionOption, type TodoStatus } from './ipc';
import { AUTO_HALT_REASONS, autoHaltLetter, autoHaltReasonLabel, type AutoHaltReason } from './gateAuthority';
import { stripStatusControlChars } from './loopStatus';
import type { CostResult } from './pricing';
import { isRepositoryName } from './appBootstrap';
import { isStepTokens, runTokens, type RunTokens, type StepTokens } from './tokenCounts';
import { isAgentKind, type AgentKind } from './agentKind';
import { isIssueNumber } from './issueNumber';

export interface AuditHeader {
  flow: string;
  /** Repo basename (§25.2) — the per-repo directory name. */
  repo: string;
  /** Absolute repo path (the run's true identity under basename collision, §25.7). */
  repoPath: string;
  started: string;
}

/** The flow statuses the §25.5 `flow.status` event records — the lifecycle trio, never the `error`
 *  view (which is a benign malformed-request view, not a recorded run state). */
export type AuditFlowStatus = Exclude<FlowStatus, 'error'>;

export interface McpAuditCall {
  callId: string;
  tool: string;
  outcome: string;
  origin: TurnOrigin;
  promptId?: string;
  reason?: string;
}

export type AuditEvent = AuditEventBody & { mcp?: McpAuditCall };

type AuditEventBody =
  | { ts: string; type: 'mcp.prompt'; id: string; text: string }
  | { ts: string; type: 'mcp.call'; mcp: McpAuditCall }
  | { ts: string; type: 'mcp.delivery'; sendId: string; outcome: 'submitted' | 'dropped'; reason?: string }
  | { ts: string; type: 'flow.started'; step: string }
  | { ts: string; type: 'flow.status'; from: AuditFlowStatus; to: AuditFlowStatus }
  | { ts: string; type: 'step.entered'; step: string }
  | { ts: string; type: 'flow.completed'; step: string }
  | { ts: string; type: 'flow.terminated' }
  | { ts: string; type: 'todo.created'; id: string; text: string }
  | { ts: string; type: 'todo.status'; id: string; from: TodoStatus; to: TodoStatus }
  | { ts: string; type: 'todo.text'; id: string; text: string }
  | { ts: string; type: 'todo.deleted'; id: string }
  // Phase 2 — loop integration (§25.5).
  | { ts: string; type: 'input.resolved'; name: string; value: string }
  | { ts: string; type: 'ticket.assoc'; ticket: number; repo?: string }
  | { ts: string; type: 'pr.assoc'; pr: number }
  | { ts: string; type: 'loop.status'; from: string; to: string }
  | { ts: string; type: 'loop.iteration'; n: number }
  | { ts: string; type: 'command'; source: string; cmd: string; exit: number | null }
  | { ts: string; type: 'outputs.snapshot'; pr: number | null; files: AuditOutputFile[] }
  // The per-iteration cost meter: the priced dollars + any unpriced model ids, tagged by iteration.
  | { ts: string; type: 'loop.cost'; iteration: number; usd: number; unpriced: string[] }
  // §27.11 — the §27 whole-run cost meter: the run's priced dollars + any unpriced model ids. Carries no
  // iteration, because the figure is the RUN's rather than any one round's — a fabricated round identity is
  // exactly what §27.15 forbids a §27 action from writing into the §26 series.
  | { ts: string; type: 'app.cost'; usd: number; unpriced: string[] }
  // The per-iteration CI snapshot (run-don't-block): the check counts read at review time, tagged
  // by iteration. Display-only — recorded best-effort, never gates the loop.
  | { ts: string; type: 'loop.ci'; iteration: number; total: number; passed: number; failed: number; pending: number }
  // §24.2.3 T4 — the OS refused to deliver a raised attention notification. Not folded into the
  // RunTimeline's state: a rejected raise is an event about the delivery surface, not about the run.
  | { ts: string; type: 'notify.failed'; reason: string }
  | { ts: string; type: 'decision'; step: string; value: string }
  | { ts: string; type: 'step.tokens'; step: string; counts: StepTokens }
  | { ts: string; type: 'agent.hosted'; agent: AgentKind };

/** One file captured in an `outputs.snapshot` (§25.5): a `.agent-loop/`-relative path and its size. */
export interface AuditOutputFile {
  path: string;
  bytes: number;
}

/** The minimal flow shape the lifecycle classifier reads (a subset of FlowStateView). */
export interface FlowLike {
  status: FlowStatus;
  stepName: string;
}

/** The minimal todo shape the todo classifier reads (a subset of TodoItem). */
export interface TodoLike {
  id: string;
  text: string;
  status: TodoStatus;
}

/** The minimal agent-loop shape the loop classifier diffs (a subset of FlowLoopView, §24.2.3 T2).
 *  `iteration` is absent for a run-less §27 view (no round has run); no `loop.iteration` event is
 *  recorded for it, rather than a fabricated zero. */
export interface LoopLike {
  status: string;
  iteration?: number;
  pr: number | null;
}

export type TransitionKind = 'start' | 'advance' | 'restart' | 'undo' | 'rollback';

/** The header's `started`: a run is matched by comparing it as a string, so it keeps its second-precision form. */
export function auditTimestamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** An event's `ts` keeps milliseconds: agent logs do, and a call in the same second as a step change must land in
 *  the right step's window. */
export function auditEventTimestamp(date: Date): string {
  return date.toISOString();
}

/** §25.2 — the file stamp keeps milliseconds, so two Starts of one flow in the same second get separate files. */
export function auditFileStamp(date: Date): string {
  return date.toISOString().replace(/:/g, '-');
}

/** One complete YAML document, framed as a `---`-delimited block ready to append (§25.3). */
export function serializeDoc(doc: AuditHeader | AuditEvent): string {
  return `---\n${yaml.dump(doc)}`;
}

type FieldCheck = (value: unknown) => boolean;
const textField: FieldCheck = (value) => typeof value === 'string';
const numberField: FieldCheck = (value) => typeof value === 'number' && Number.isFinite(value);
const nullableNumber: FieldCheck = (value) => value === null || numberField(value);
const todoStatus: FieldCheck = (value) => value === 'active' || value === 'in_progress' || value === 'done';
const flowStatus: FieldCheck = (value) => value === 'not_started' || value === 'in_progress' || value === 'done';

// Each event's required fields are checked here before replay, including syntactically valid partial appends.
const eventFields: {
  [K in AuditEvent['type']]: Record<Exclude<keyof Extract<AuditEvent, { type: K }>, 'ts' | 'type' | 'mcp'>, FieldCheck>
} = {
  'mcp.prompt': { id: textField, text: textField },
  'mcp.call': {},
  'mcp.delivery': { sendId: textField, outcome: value => value === 'submitted' || value === 'dropped', reason: value => value === undefined || textField(value) },
  'flow.started': { step: textField },
  'flow.status': { from: flowStatus, to: flowStatus },
  'step.entered': { step: textField },
  'flow.completed': { step: textField },
  'flow.terminated': {},
  'todo.created': { id: textField, text: textField },
  'todo.status': { id: textField, from: todoStatus, to: todoStatus },
  'todo.text': { id: textField, text: textField },
  'todo.deleted': { id: textField },
  'input.resolved': { name: textField, value: textField },
  'ticket.assoc': { ticket: numberField, repo: (value) => value === undefined || isRepositoryName(value) },
  'pr.assoc': { pr: numberField },
  'loop.status': { from: textField, to: textField },
  'loop.iteration': { n: numberField },
  'command': { source: textField, cmd: textField, exit: nullableNumber },
  'outputs.snapshot': { pr: nullableNumber, files: (value) => Array.isArray(value) && value.every((file: unknown) =>
    file !== null && typeof file === 'object' && 'path' in file && textField(file.path) && 'bytes' in file && numberField(file.bytes)) },
  'loop.cost': { iteration: numberField, usd: numberField, unpriced: (value) => Array.isArray(value) && value.every(textField) },
  'app.cost': { usd: numberField, unpriced: (value) => Array.isArray(value) && value.every(textField) },
  'loop.ci': { iteration: numberField, total: numberField, passed: numberField, failed: numberField, pending: numberField },
  'notify.failed': { reason: textField },
  'decision': { step: textField, value: textField },
  'step.tokens': { step: textField, counts: isStepTokens },
  'agent.hosted': { agent: isAgentKind },
};

function isAuditEvent(value: unknown): value is AuditEvent {
  if (!value || typeof value !== 'object') return false;
  const doc = value as Record<string, unknown>;
  if (!textField(doc.ts) || typeof doc.type !== 'string' || !Object.hasOwn(eventFields, doc.type)) return false;
  if (doc.type === 'mcp.call' || doc.mcp !== undefined) {
    if (!doc.mcp || typeof doc.mcp !== 'object') return false;
    const call = doc.mcp as Record<string, unknown>;
    if (![call.callId, call.tool, call.outcome].every(textField)
      || typeof call.origin !== 'string' || !['human', 'not-human', 'undetermined'].includes(call.origin)
      || (call.promptId !== undefined && !textField(call.promptId))
      || (call.reason !== undefined && !textField(call.reason))) return false;
  }
  if (doc.type === 'mcp.delivery' && doc.outcome === 'dropped' && !textField(doc.reason)) return false;
  return Object.entries(eventFields[doc.type as AuditEvent['type']]).every(([field, check]) => check(doc[field]));
}

/** Read a run's append-only stream into its header + ordered events, discarding a trailing partial
 *  document (a crash mid-append) by stopping at the first document that fails to parse (§25.3). */
export function parseAuditStream(text: string): { header: AuditHeader | null; events: AuditEvent[]; incomplete: boolean } {
  const docs: string[] = [];
  let cur: string[] | null = null;
  for (const line of text.split('\n')) {
    if (line === '---') {
      if (cur) docs.push(cur.join('\n'));
      cur = [];
    } else if (cur) {
      cur.push(line);
    }
  }
  if (cur) docs.push(cur.join('\n'));

  let incomplete = false;
  let header: AuditHeader | null = null;
  const events: AuditEvent[] = [];
  for (let i = 0; i < docs.length; i++) {
    let parsed: unknown;
    try {
      parsed = yaml.load(docs[i]);
    } catch {
      incomplete = true;
      break; // trailing partial / tail corruption — append-only means it can only be at the end
    }
    if (i === 0) {
      if (parsed && typeof parsed === 'object' && 'flow' in parsed) header = parsed as AuditHeader;
      continue;
    }
    if (!isAuditEvent(parsed)) { incomplete = true; break; }
    events.push(parsed);
  }
  return { header, events, incomplete };
}

/** The events a flow transition produces, from the before/after view diff (§25.4/§25.5). `start`
 *  opens the run with a single `flow.started`; the append kinds land in Slice 2. */
export function lifecycleEvents(kind: TransitionKind, before: FlowLike, after: FlowLike, ts: string): AuditEvent[] {
  if (kind === 'start') {
    return after.status === 'in_progress' ? [{ ts, type: 'flow.started', step: after.stepName }] : [];
  }
  const events: AuditEvent[] = [];
  if (before.status !== after.status && before.status !== 'error' && after.status !== 'error') {
    events.push({ ts, type: 'flow.status', from: before.status, to: after.status });
  }
  if (after.status === 'in_progress' && before.stepName !== after.stepName) {
    events.push({ ts, type: 'step.entered', step: after.stepName });
  }
  if (after.status === 'done') {
    events.push({ ts, type: 'flow.completed', step: after.stepName });
  }
  return events;
}

/** The step each event (re)enters, per what `lifecycleEvents` writes; `null` for a non-entering event. A
 *  `flow.status` to `in_progress` directly followed by a `step.entered` is one Restart that enters that
 *  `step.entered`'s step, not the step the run had stopped on. */
function enteredSteps(events: AuditEvent[]): (string | null)[] {
  let current: string | null = null;
  return events.map((e, i) => {
    if (e.type === 'flow.started' || e.type === 'step.entered') return (current = e.step);
    if (e.type === 'flow.status' && e.to === 'in_progress' && events[i + 1]?.type !== 'step.entered') return current;
    return null;
  });
}

/** The events of `step`'s last (re)entry window: after the last event that (re)enters `step`, up to the next
 *  event that enters another step. Throws when nothing enters `step`, so an empty read is never mistaken for
 *  "the step ran and recorded none". */
export function stepWindowEvents(events: AuditEvent[], step: string): AuditEvent[] {
  const entered = enteredSteps(events);
  const start = entered.lastIndexOf(step);
  if (start === -1) throw new Error(`no audit event enters step "${step}"`);
  const rest = entered.slice(start + 1);
  const end = rest.findIndex((s) => s !== null && s !== step);
  return events.slice(start + 1, end === -1 ? undefined : start + 1 + end);
}

/** The single event a flow Terminate produces (#26 / §25): a timestamped `flow.terminated`, distinct
 *  from the lifecycle transitions, from which the reconstructed timeline reads not_started again. */
export function terminateEvents(ts: string): AuditEvent[] {
  return [{ ts, type: 'flow.terminated' }];
}

/** The events a todo-list mutation produces, from the before/after diff (§25.5). A pure reorder
 *  (no id/text/status change) yields nothing. */
export function todoEvents(before: TodoLike[], after: TodoLike[], ts: string): AuditEvent[] {
  const events: AuditEvent[] = [];
  const beforeById = new Map(before.map((t) => [t.id, t]));
  const afterIds = new Set(after.map((t) => t.id));
  for (const t of after) {
    const prev = beforeById.get(t.id);
    if (!prev) {
      events.push({ ts, type: 'todo.created', id: t.id, text: t.text });
      continue;
    }
    if (prev.status !== t.status) events.push({ ts, type: 'todo.status', id: t.id, from: prev.status, to: t.status });
    if (prev.text !== t.text) events.push({ ts, type: 'todo.text', id: t.id, text: t.text });
  }
  for (const t of before) if (!afterIds.has(t.id)) events.push({ ts, type: 'todo.deleted', id: t.id });
  return events;
}

/** The events a loop-view observation produces, from the before/after diff (§25.5).
 *  First observation (`before` null) records the initial status + iteration (and PR if present); a
 *  later observation records only what changed. An absent `after` (left the loop step) yields nothing. */
export function loopEvents(before: LoopLike | null, after: LoopLike | null, ts: string): AuditEvent[] {
  if (!after) return [];
  const events: AuditEvent[] = [];
  if (!before || before.status !== after.status) {
    events.push({
      ts,
      type: 'loop.status',
      from: before ? stripStatusControlChars(before.status) : '',
      to: stripStatusControlChars(after.status),
    });
  }
  if (after.iteration !== undefined && (!before || before.iteration !== after.iteration)) {
    events.push({ ts, type: 'loop.iteration', n: after.iteration });
  }
  if (after.pr !== null && (!before || before.pr !== after.pr)) {
    events.push({ ts, type: 'pr.assoc', pr: after.pr });
  }
  return events;
}

const AUDIT_TEXT_MAX = 200;
/** CWE-117 / CWE-770 */
export function boundExternalText(text: string): string {
  return stripStatusControlChars(text).slice(0, AUDIT_TEXT_MAX);
}

export function notifyFailedEvent(reason: string, ts: string): AuditEvent {
  return { ts, type: 'notify.failed', reason: boundExternalText(reason) };
}

const AUDIT_UNPRICED_MAX = 32;

/** What a §25 record carries for a §27 run's cost (§27.11). Both the length of each model id and how many
 *  of them one record carries are bounded: the ids come from Claude Code's private log format (CWE-117 /
 *  CWE-770). Whoever decides whether restating the cost would say anything new compares against THIS, not
 *  against the live figure, so a run discovering ids past the bound cannot append records identical to
 *  their predecessor. */
export function auditCost(cost: CostResult): CostResult {
  return { usd: cost.usd, unpricedModels: cost.unpricedModels.slice(0, AUDIT_UNPRICED_MAX).map(boundExternalText) };
}

/** The §27 run's cost as one append-only §25 event. The stream holds a series whose LAST entry is the run's
 *  figure. */
export function appCostEvent(cost: CostResult, ts: string): AuditEvent {
  const bounded = auditCost(cost);
  return { ts, type: 'app.cost', usd: bounded.usd, unpriced: bounded.unpricedModels };
}


/** A run replayed from its append-only stream (§25.6): the ordered events plus the folded final
 *  state they reconstruct — proof that a complete timeline is recoverable from the record alone. */
export interface AuditVisit {
  step: string;
  entered: string;
  exited: string | null;
  elapsedMs: number | null;
  completedTodoCount: number;
  unfinishedTodos: (TodoLike & { deleted: boolean })[];
}

export interface RunTimeline {
  coverage: 'complete' | 'incomplete' | 'unavailable';
  visits: AuditVisit[];
  header: AuditHeader | null;
  events: AuditEvent[];
  flow: { status: FlowStatus; step: string };
  ticket: number | null;
  pr: number | null;
  loop: { status: string; iteration: number } | null;
  inputs: Record<string, string>;
  todos: TodoLike[];
  commands: { source: string; cmd: string; exit: number | null }[];
  snapshots: { pr: number | null; files: AuditOutputFile[] }[];
  /** The per-iteration cost events, in order — priced dollars + any unpriced model ids per iteration. */
  costs: { iteration: number; usd: number; unpriced: string[] }[];
  /** The §27.11 whole-run cost: the LAST `app.cost` entry, never a sum of the series — each entry restates
   *  the run's total, so summing them reports several times what the run spent. Null when none was recorded. */
  appCost: { usd: number; unpriced: string[] } | null;
  /** The per-iteration CI snapshot events, in order — the check counts read at review time. */
  ci: { iteration: number; total: number; passed: number; failed: number; pending: number }[];
  /** The agents that ran in the run, each once, in the order first recorded. */
  agents: AgentKind[];
  /** `null` for a record with no `step.tokens` entry. */
  tokens: { steps: { step: string; counts: StepTokens }[]; run: RunTokens | null } | null;
}

function closedStepTokens(visits: AuditVisit[], events: AuditEvent[]): RunTimeline['tokens'] {
  const entries = events.flatMap((e) => (e.type === 'step.tokens' ? [e] : []));
  if (entries.length === 0) return null;
  const steps = [...new Set(visits.map((v) => v.step))].flatMap((step) => {
    const lastClose = visits.filter((v) => v.step === step && v.exited !== null).at(-1)?.exited;
    if (lastClose === undefined) return [];
    const entry = entries.filter((e) => e.step === step && e.ts === lastClose).at(-1);
    const counts: StepTokens = entry === undefined ? { state: 'unavailable' } : entry.counts;
    return [{ step, counts }];
  });
  return { steps, run: runTokens(steps.map((s) => s.counts)) };
}

/** Replay a run's stream into its ordered timeline and folded final state (§25.6), tolerating a
 *  trailing partial document (parseAuditStream stops at the first unparseable doc). */
export function reconstructTimeline(text: string, run?: Pick<AuditHeader, 'repoPath' | 'flow' | 'started'>): RunTimeline {
  const parsed = parseAuditStream(text);
  let { header, events } = parsed;
  const { incomplete } = parsed;
  if (!header || (run && (header.repoPath !== run.repoPath || header.flow !== run.flow || header.started !== run.started))) {
    header = null;
    events = [];
  }
  const tl: RunTimeline = {
    coverage: header === null ? 'unavailable' : incomplete ? 'incomplete' : 'complete',
    visits: [],
    header,
    events,
    flow: { status: 'not_started', step: '' },
    ticket: null,
    pr: null,
    loop: null,
    inputs: {},
    todos: [],
    commands: [],
    snapshots: [],
    costs: [],
    appCost: null,
    ci: [],
    agents: [],
    tokens: null,
  };
  const entered = enteredSteps(events);
  let visit: AuditVisit | undefined;
  const knownTodos = new Map<string, TodoLike & { deleted: boolean }>();
  let visitTodos = new Map<string, TodoLike & { deleted: boolean }>();
  const finishVisit = (exit?: string): void => {
    if (!visit) return;
    if (exit) {
      visit.exited = exit;
      const elapsed = Date.parse(exit) - Date.parse(visit.entered);
      visit.elapsedMs = Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null;
    }
    visit.completedTodoCount = [...visitTodos.values()].filter((t) => t.status === 'done').length;
    visit.unfinishedTodos = [...visitTodos.values()].filter((t) => t.status !== 'done');
  };
  events.forEach((e, index) => {
    const step = entered[index];
    if (step !== null) {
      finishVisit(e.ts);
      visitTodos = new Map();
      visit = { step, entered: e.ts, exited: null, elapsedMs: null, completedTodoCount: 0, unfinishedTodos: [] };
      tl.visits.push(visit);
    }
    if (e.type === 'todo.created') {
      const todo = { id: e.id, text: e.text, status: 'active' as const, deleted: false };
      knownTodos.delete(e.id);
      knownTodos.set(e.id, todo);
      visitTodos.set(e.id, todo);
    }
    if (e.type === 'todo.status' || e.type === 'todo.text' || e.type === 'todo.deleted') {
      const previous = knownTodos.get(e.id);
      if (previous) {
        const todo = { ...previous };
        if (e.type === 'todo.status') todo.status = e.to;
        if (e.type === 'todo.text') todo.text = e.text;
        if (e.type === 'todo.deleted') todo.deleted = true;
        knownTodos.set(e.id, todo);
        visitTodos.set(e.id, todo);
      }
    }
    if (e.type === 'flow.completed' || e.type === 'flow.terminated' || (e.type === 'flow.status' && e.to !== 'in_progress')) {
      finishVisit(e.ts);
      visit = undefined;
    }
    switch (e.type) {
      case 'flow.started':
        tl.flow = { status: 'in_progress', step: e.step };
        break;
      case 'flow.status':
        tl.flow.status = e.to;
        break;
      case 'step.entered':
      case 'flow.completed':
        tl.flow.step = e.step;
        break;
      case 'flow.terminated':
        tl.flow = { status: 'not_started', step: '' };
        break;
      case 'input.resolved':
        tl.inputs[e.name] = e.value;
        break;
      case 'ticket.assoc':
        tl.ticket = e.ticket;
        break;
      case 'pr.assoc':
        tl.pr = e.pr;
        break;
      case 'loop.status':
        tl.loop = { status: e.to, iteration: tl.loop?.iteration ?? 0 };
        break;
      case 'loop.iteration':
        tl.loop = { status: tl.loop?.status ?? '', iteration: e.n };
        break;
      case 'command':
        tl.commands.push({ source: e.source, cmd: e.cmd, exit: e.exit });
        break;
      case 'outputs.snapshot':
        tl.snapshots.push({ pr: e.pr, files: e.files });
        break;
      case 'loop.cost':
        tl.costs.push({ iteration: e.iteration, usd: e.usd, unpriced: e.unpriced });
        break;
      case 'app.cost':
        tl.appCost = { usd: e.usd, unpriced: e.unpriced };
        break;
      case 'loop.ci':
        tl.ci.push({ iteration: e.iteration, total: e.total, passed: e.passed, failed: e.failed, pending: e.pending });
        break;
      case 'agent.hosted':
        if (!tl.agents.includes(e.agent)) tl.agents.push(e.agent);
        break;
    }
  });
  finishVisit();
  tl.tokens = closedStepTokens(tl.visits, events);
  tl.todos = [...knownTodos.values()]
    .filter((todo) => !todo.deleted)
    .map(({ id, text, status }) => ({ id, text, status }));
  return tl;
}

/** The lifecycle points of a §27 review-and-fix round the §25 audit records (§27.5/§27.12) — one definition
 *  so the main-process writer and any future viewer share the vocabulary, never re-spelled as ad-hoc strings. */
export type ReviewRoundAuditKind = 'boundary' | 'complete' | 'error' | 'accept' | 'retry';

export function reviewRoundAuditCmd(kind: ReviewRoundAuditKind, round: number, detail?: string): string {
  switch (kind) {
    case 'boundary':
      return `§27 review round ${round} boundary: ${detail ?? ''}`;
    case 'complete':
      return `§27 review round ${round} complete`;
    case 'error':
      return `§27 review round ${round} failed: ${detail ?? ''}`;
    case 'accept':
      return `§27 review round ${round} accepted (override — malformed report kept)`;
    case 'retry':
      return `§27 review round ${round} retry`;
  }
}

/** The lifecycle points of a §27 consolidator turn the §25 audit records (§27.6/§27.12) — one definition
 *  beside ReviewRoundAuditKind so the main-process writer and any future viewer share the vocabulary. The
 *  `interrupt` kind records an honored armed interrupt distinctly from a terminal `complete` (§27.9/AC9). */
export type ConsolidateAuditKind = 'boundary' | 'complete' | 'error' | 'accept' | 'retry' | 'interrupt';

export function consolidateAuditCmd(kind: ConsolidateAuditKind, round: number, detail?: string): string {
  switch (kind) {
    case 'boundary':
      return `§27 consolidate round ${round} boundary: ${detail ?? ''}`;
    case 'complete':
      return `§27 consolidate round ${round} complete: ${detail ?? ''}`;
    case 'error':
      return `§27 consolidate round ${round} failed: ${detail ?? ''}`;
    case 'retry':
      return `§27 consolidate round ${round} retry`;
    case 'accept':
      return `§27 consolidate round ${round} accepted`;
    case 'interrupt':
      return `§27 consolidate round ${round} interrupt honored: ${detail ?? ''}`;
  }
}

/** The lifecycle points of a §27 human-gate decision the §25 audit records (§27.9/§27.13/§28.3 / N5) — one
 *  definition beside the round/consolidate vocabularies so the main-process writer and any future viewer
 *  share it, never re-spelled as ad-hoc strings. `decision` records the option the human took; `side-effect`,
 *  `side-effect-skipped`, and `side-effect-failed` record an approve side-effect's outcome — a `gh` call
 *  (§27.13) or a local `commit` (§28.3). `side-effect-skipped` is a benign no-op (e.g. a `commit` with nothing
 *  to commit): surfaced distinctly at exit 0 so a reader never mistakes it for a failure. `side-effect-failed`
 *  records a genuine failure — recorded, never swallowed, yet never aborts the terminal accept (§27.13 / AC3).
 *  `accept-failed` records an unpersisted terminal accept, which — unlike a side-effect failure — DOES abort
 *  the decision so the flow never advances over it. `decision-dropped` records a request-changes the engine
 *  could not start (the runner was mid-turn or the gate raced out), distinct from `decision` so the audit
 *  never claims a round that never ran (AC4). `clear-polish-failed` records an approve whose best-effort
 *  polish-stand-down cleanup threw AFTER the accept persisted — recorded (never swallowed) yet never aborting
 *  the terminal accept, since a residual stand-down file is harmless once the gate has been accepted (§27.9 / AC6).
 *  `baseline-record-failed` records an approve whose best-effort §28.5.1 baseline-commit recording threw AFTER the
 *  phase commit LANDED — recorded distinctly (never re-attributed to `side-effect-failed`, which would falsely
 *  imply the commit itself failed) and never aborting the accept, since the downstream frozen check safely
 *  refuses on the absent baseline (fail toward firing, §28.5.1).
 *  `source-slices-failed` records an approve whose best-effort §28.4.1 impl-slice-count sourcing threw — recorded
 *  distinctly and never aborting the advance, since the count safely degrades to 1 (a single-slice run). */
export type GateDecisionAuditKind = 'decision' | 'decision-dropped' | 'side-effect' | 'side-effect-skipped' | 'side-effect-failed' | 'accept-failed' | 'clear-polish-failed' | 'baseline-record-failed' | 'source-slices-failed' | 'clear-brief-failed' | 'epic-promotion-preview';

const GATE_DETAIL_MAX = 200;

export type GateDecider = 'human' | 'engine';

const ENGINE_MARK = ' (engine-decided)';

const GATE_KIND_SHAPE: Record<GateDecisionAuditKind, { section: '§27' | '§28'; tail: string; detail: boolean }> = {
  'decision': { section: '§27', tail: '', detail: false },
  'decision-dropped': { section: '§27', tail: ' dropped: ', detail: true },
  'side-effect': { section: '§27', tail: ' side-effect: ', detail: true },
  'side-effect-skipped': { section: '§27', tail: ' side-effect skipped: ', detail: true },
  'side-effect-failed': { section: '§27', tail: ' side-effect failed: ', detail: true },
  'accept-failed': { section: '§27', tail: ' accept failed: ', detail: true },
  'clear-polish-failed': { section: '§27', tail: ' clear-polish failed: ', detail: true },
  'baseline-record-failed': { section: '§27', tail: ' baseline-record failed: ', detail: true },
  'source-slices-failed': { section: '§28', tail: ' source-slices failed: ', detail: true },
  'clear-brief-failed': { section: '§28', tail: ' clear-brief failed: ', detail: true },
  'epic-promotion-preview': { section: '§28', tail: ' epic-promotion preview raised', detail: false },
};

export function gateDecisionAuditCmd(kind: GateDecisionAuditKind, option: GateDecisionOption, detail: string | undefined, decider: GateDecider): string {
  // The detail can carry untrusted content (a def-supplied side-effect action / commit phase label), so it
  // is neutralized before it lands in the append-only §25 stream — the same CWE-117 treatment loopStatus
  // mandates for every human-facing sink and notifyFailedEvent already applies.
  const d = detail === undefined ? '' : stripStatusControlChars(detail).slice(0, GATE_DETAIL_MAX);
  const head = (section: '§27' | '§28'): string => `${section} gate ${option}${decider === 'engine' ? ENGINE_MARK : ''}`;
  const shape = GATE_KIND_SHAPE[kind];
  return `${head(shape.section)}${shape.tail}${shape.detail ? d : ''}`;
}

/** §28.7 — the epic coordinator's own gate entries. Only a human click writes a confirm or a decline. */
export type EpicPromotionAuditKind = 'blocked' | 'declined' | 'confirm' | 'terminate-failed';

export type GateDecisionClass =
  | { family: 'gate'; kind: GateDecisionAuditKind | 'auto-halt'; option?: GateDecisionOption }
  | { family: 'epic-promotion'; kind: EpicPromotionAuditKind };

const EPIC_PREFIX = '§28 epic-promotion';

export function epicPromotionAuditCmd(kind: 'confirm' | 'declined', detail: undefined, decider: 'human'): string;
export function epicPromotionAuditCmd(kind: 'blocked' | 'terminate-failed', detail: string, decider: GateDecider): string;
export function epicPromotionAuditCmd(kind: EpicPromotionAuditKind, detail: string | undefined, decider: GateDecider): string {
  const head = `${EPIC_PREFIX}${decider === 'engine' ? ENGINE_MARK : ''}`;
  switch (kind) {
    case 'blocked':
      return `${head} blocked — ${detail ?? ''}`;
    case 'declined':
      return `${head} declined`;
    case 'confirm':
      return head;
    case 'terminate-failed':
      return `${head} terminate failed: ${detail ?? ''}`;
  }
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const OPTION_ALT = GATE_DECISION_OPTIONS.map(escapeRe).join('|');
// §25.5 — anchored by position: the option (or none, for a halt) then the optional mark, never a substring search.
const OPTION_RE = new RegExp(`^(?:${OPTION_ALT})(?= |$)`);
const GATE_PREFIX_RE = /^(§2[78]) gate /;
const EPIC_HEAD_RE = /^§28 epic-promotion( \(engine-decided\))?(?= |$)/;

const HALT_SLOT = ' halted: ';

function gateHead(cmd: string): { section: string; option?: GateDecisionOption; engine: boolean; rest: string } | null {
  const m = GATE_PREFIX_RE.exec(cmd);
  if (m === null) return null;
  let rest = cmd.slice(m[0].length);
  const om = OPTION_RE.exec(rest);
  const option = om === null ? undefined : (om[0] as GateDecisionOption);
  if (om !== null) rest = rest.slice(om[0].length);
  const mark = option === undefined ? ENGINE_MARK.trimStart() : ENGINE_MARK;
  const engine = rest.startsWith(mark);
  if (engine) rest = rest.slice(mark.length);
  return { section: m[1], option, engine, rest };
}

/** Who decided a §25 gate entry (§27.9.1 N9b.9): `null` for a command that is not a gate entry. */
export function gateDecisionDecider(cmd: string): GateDecider | null {
  const epic = EPIC_HEAD_RE.exec(cmd);
  if (epic !== null) return epic[1] !== undefined ? 'engine' : 'human';
  const head = gateHead(cmd);
  if (head === null) return null;
  return head.engine && (head.rest === '' || head.rest.startsWith(' ')) ? 'engine' : 'human';
}

export function gateDecisionKind(cmd: string): GateDecisionClass | null {
  const epic = EPIC_HEAD_RE.exec(cmd);
  if (epic !== null) {
    const rest = cmd.slice(epic[0].length);
    if (rest === '') return { family: 'epic-promotion', kind: 'confirm' };
    if (rest.startsWith(' blocked — ')) return { family: 'epic-promotion', kind: 'blocked' };
    if (rest === ' declined') return { family: 'epic-promotion', kind: 'declined' };
    if (rest.startsWith(' terminate failed: ')) return { family: 'epic-promotion', kind: 'terminate-failed' };
    return null;
  }
  const head = gateHead(cmd);
  if (head === null) return null;
  if (head.option === undefined) return head.engine && head.section === '§27' && head.rest.startsWith(HALT_SLOT) ? { family: 'gate', kind: 'auto-halt' } : null;
  const kind = (Object.keys(GATE_KIND_SHAPE) as GateDecisionAuditKind[]).find((k) => {
    const shape = GATE_KIND_SHAPE[k];
    return shape.section === head.section && (shape.detail ? head.rest.startsWith(shape.tail) : head.rest === shape.tail);
  });
  return kind === undefined ? null : { family: 'gate', kind, option: head.option };
}

const haltToken = (r: AutoHaltReason): string => autoHaltLetter(r) ?? r;

/** §27.9.1 N9b.9 — one engine-decided entry naming every halt reason that holds. The letters are a closed set
 *  and come first, never truncated; the untrusted details follow, neutralized and bounded (CWE-117). */
export function autoHaltAuditCmd(reasons: { reason: AutoHaltReason; detail?: string }[]): string {
  const held = AUTO_HALT_REASONS.filter((r) => reasons.some((x) => x.reason === r));
  const tail = held
    .map((r) => {
      const detail = reasons.find((x) => x.reason === r && x.detail !== undefined)?.detail;
      return detail === undefined ? autoHaltReasonLabel(r) : `${autoHaltReasonLabel(r)}: ${detail}`;
    })
    .join('; ');
  return `§27 gate${ENGINE_MARK}${HALT_SLOT}${held.map(haltToken).join(', ')} — ${stripStatusControlChars(tail).slice(0, GATE_DETAIL_MAX)}`;
}

const HALT_RE = /^§27 gate \(engine-decided\) halted: ([a-z, -]*?) — /;

export function parseAutoHaltReasons(cmd: string): AutoHaltReason[] | null {
  const m = HALT_RE.exec(cmd);
  if (m === null) return null;
  const reasons = m[1].split(', ').map((t) => AUTO_HALT_REASONS.find((r) => haltToken(r) === t));
  return reasons.every((r): r is AutoHaltReason => r !== undefined) ? reasons : null;
}

export function chainedTransitionAuditCmd(step: string, artifactIds: string[], unresolvedIds: string[] = []): string {
  const carried = `§27 chained transition into ${step}: ${artifactIds.length > 0 ? artifactIds.join(', ') : '(none)'}`;
  return unresolvedIds.length > 0 ? `${carried} (declared but unresolved: ${unresolvedIds.join(', ')})` : carried;
}

export type AppBootstrapAuditKind =
  | 'start'
  | 'success'
  | 'failure'
  | 'conflict'
  | 'wipe'
  | 'decline'
  | 'rollback'
  | 'rollback-failed'
  | 'stale';

export function appBootstrapAuditExit(kind: AppBootstrapAuditKind): number | null {
  switch (kind) {
    case 'success':
    case 'wipe':
    case 'decline':
      return 0;
    case 'failure':
    case 'rollback':
    case 'rollback-failed':
      return 1;
    case 'start':
    case 'conflict':
    case 'stale':
      return null;
  }
}

export function appBootstrapAuditCmd(kind: AppBootstrapAuditKind, step: string, detail?: string): string {
  const suffix = detail ? `: ${detail}` : '';
  switch (kind) {
    case 'start':
      return `§27 bootstrap ${step} started${suffix}`;
    case 'success':
      return `§27 bootstrap ${step} succeeded${suffix}`;
    case 'failure':
      return `§27 bootstrap ${step} failed${suffix}`;
    case 'conflict':
      return `§27 bootstrap ${step} found a conflict${suffix}`;
    case 'wipe':
      return `§27 bootstrap ${step} wipe confirmed${suffix}`;
    case 'decline':
      return `§27 bootstrap ${step} wipe declined${suffix}`;
    case 'rollback':
      return `§27 bootstrap ${step} rolled back${suffix}`;
    case 'rollback-failed':
      return `§27 bootstrap ${step} rollback failed${suffix}`;
    case 'stale':
      return `§27 bootstrap ${step} stale${suffix}`;
  }
}

/** The events resolving a step's typed inputs produces (§25.5): an `input.resolved` per value, plus a
 *  `ticket.assoc` when a `github-ticket` input (per `typeByName`) resolved to a positive integer —
 *  explicit ID sourcing only, never scraped (§25.7). */
export function inputEvents(
  values: Record<string, string>,
  typeByName: Record<string, string>,
  ts: string,
): AuditEvent[] {
  const events: AuditEvent[] = [];
  for (const name of Object.keys(values)) {
    const value = values[name];
    events.push({ ts, type: 'input.resolved', name, value });
    if (typeByName[name] === 'github-ticket') {
      if (isIssueNumber(value)) events.push({ ts, type: 'ticket.assoc', ticket: Number(value) });
    }
  }
  return events;
}
