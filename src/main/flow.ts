// Flow lifecycle state machine (§18.2 / §24.2.2). Illegal transitions throw, so transition
// legality is a machine invariant the UI cannot subvert, not just an affordance. The step
// definition is read from <worktree>/.agent-terminal/flow.yaml (§18.1); a missing/malformed file
// is not a crash but an inert `error` state the strip renders (§22.3).

import { terminateOffered } from '../shared/terminateCount';
import { isIssueNumber } from '../shared/issueNumber';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import type { FlowLoopView, FlowPrompt, FlowRefs, FlowStateView, FlowStatus, ScreenWaiting, TodoItem } from '../shared/ipc';
import { hasFlowRefs } from '../shared/ipc';
import { normalizeTitle } from '../shared/statusBar';
import { createFlowStateStore, type FlowStateStore, type PersistedDecision } from './flowState';
import { clearDisposition, leftoverRecordRemedy, readDisposition, readRunBinding, recordDisposition } from './runDisposition';
import { worktreeStartedness } from './startedness';
import { heldRunOf, runRecordRead } from './runHoldRead';
import type { DispositionRead, ResolvedRunDefinition } from './resolveRunDefinition';
import { isRecord } from './yamlRecord';
import { FLOW_HOME_SUBDIR, flowHomeDir } from './flowHome';
import { errMsg, isErrno } from './errno';
import { readBoundedNoFollow } from './boundedRead';
import { createStepLibrary, runtimeStepTiers, type StepLibrary } from './stepLibrary';
import { displaySafeEcho, MAX_ECHOED_LOAD_ERROR_LENGTH, MAX_ECHOED_REASON_LENGTH } from '../shared/controlChars';
import { offersHeldRunRecovery, shownHeldStep, type HeldRunView } from '../shared/runHold';
import { APP_LOOP_NAMESPACE, DEFAULT_LOOP_NAMESPACE, MARKED_BINDING_REASON, bindsNoSurvivingEngine, isRecognizedLoopBinding, type LoopBinding } from '../shared/loopNamespace';
import { isSafePathSegment } from '../shared/pathSegment';
import { GATE_AUTHORITIES, isGateAuthority, type GateAuthority } from '../shared/gateAuthority';
import { resolveStepSpan, type StepSpan } from '../shared/flowStepSpan';
import type { BenchAppEnding } from '../shared/benchLaunch';
import { stepRuns, type FlowDecision, type StepRun } from '../shared/flowBranch';

/**
 * Fold the live derived status onto an `in_progress` view (§22.3 / §24.2.2 S5); any other status
 * passes through untouched. Pure — the input view is never mutated.
 */
export function deriveFlowView(view: FlowStateView, todos: TodoItem[], screen: ScreenWaiting): FlowStateView {
  if (view.status !== 'in_progress') return view;
  const todosTotal = todos.length;
  const todosDone = todos.filter((t) => t.status === 'done').length;
  const live = screen.agentState === 'active' ? { activity: screen.agentState, waiting: null } : { activity: screen.agentState, waiting: screen.waiting };
  return { ...view, derived: { ...live, todosDone, todosTotal, ready: todosDone === todosTotal } };
}

/** A step's declared typed input (§18.4 / §24.2.3 T3). A `required` input must be resolved on step
 *  entry — prompted for when unsatisfied — before the step's `bootstrap` can run. */
export interface FlowInputDef {
  name: string;
  type: string;
  required: boolean;
}

/** A §18.1 step. `manual`: a human produces an artifact. `loop` (§24.2.3 T2): runs an agent-loop,
 *  binding its LoopDef by name (`loop`). The `action` kind (§18.2) is a later phase. */
export interface FlowStepDef {
  id: string;
  kind: 'manual' | 'loop';
  skill?: string;
  todoTemplate?: string;
  /** The bound agent-loop LoopDef name; `loop` steps only. */
  loop?: string;
  /** Which def namespace the loop binding names (§27.15): the surviving `app` (§27) member, or the retired
   *  `legacy` marker the loader still recognizes. Present on every `loop` step, defaulting to the
   *  surviving engine when the flow file names none (AC 4) — so engine choice is a property of the reviewed
   *  flow file, not of what is installed on the machine. */
  loopNamespace?: LoopBinding;
  gateAuthority?: GateAuthority;
  /** Per-step entry bootstrap (§18.3): `pickup` runs `agent-loop pickup <input>` on entry. The only
   *  kind in scope (§24.2.3 T3); the loader rejects any other value. */
  bootstrap?: 'pickup';
  inputs?: FlowInputDef[];
  /** §28.4 loop-back (repeat) primitive: on advancing OFF this step, jump the flow back to `backTo` (an
   *  EARLIER step) instead of the next step, until it has looped back `count` times. `countInput` names the
   *  flow input holding that count — resolved at runtime (the plan decides the slice count), clamped to
   *  [1, MAX_SLICES]. The mechanism §28.2's slice-loop×N needs to run RED→GREEN→refactor once per impl-slice. */
  repeat?: { backTo: string; countInput: string };
  decides?: string[];
  haltOnDecision?: string[];
  when?: { step: string; value: string };
}

/** Upper bound on loop-back iterations (§28.4): an untrusted plan-supplied slice count is clamped to this,
 *  so it can neither disable the loop (fails to 1) nor drive it unbounded (CWE-20/770). */
export const MAX_SLICES = 50;

export interface FlowDefinition {
  name: string;
  steps: FlowStepDef[];
}

/** Result of reading <worktree>/.agent-terminal/flow.yaml. On success `flowDir` is the directory the
 *  flow.yaml came from — the anchor for resolving co-located templates (§18.6). */
export type FlowLoad =
  | { ok: true; definition: FlowDefinition; flowDir: string }
  | { ok: false; error: string };

export { FLOW_HOME_SUBDIR, flowHomeDir };

/** The definition's file name within a flow home — the reader's own, so the installer seeds the name that
 *  is read back (CLAUDE.md writer↔reader rule; the `flowHomeDir` half of the same pair is in flowHome.ts). */
export const FLOW_DEF_FILE = 'flow.yaml';
const FLOW_REL = path.join(FLOW_HOME_SUBDIR, FLOW_DEF_FILE);

/** Whether `root` holds a flow definition at its flow home — the single presence gate the local-first loader
 *  and the §18.7.6 catalog listing both read, so the "is a flow present here" boundary that decides which flow
 *  runs cannot desync between them (CLAUDE.md shared-semantics). */
export function hasFlowDefinition(root: string): boolean {
  return existsSync(flowDefinitionFile(root));
}

/** The flow-home definition file under `root` — the one location the local and global-fallback loaders, the
 *  presence gate, and a fallback-bound run all read (CLAUDE.md writer↔reader rule). */
export function flowDefinitionFile(root: string): string {
  return path.join(root, FLOW_REL);
}

/** §19.1 / §18.7.3 */
export function resumesAt(definition: FlowDefinition, step: string): boolean {
  return definition.steps.some((s) => s.id === step);
}

export const FLOWS_CATALOG_SUBDIR = 'flows';

/** The app-state catalog of selectable flows (§18.1/§18.7.1) — one per-flow-home entry per subdirectory. The
 *  install writes through this resolver and the catalog reader consumes it, so the seeded location and the
 *  enumerated location cannot drift (CLAUDE.md writer↔reader rule). */
export function flowCatalogDir(root: string): string {
  return path.join(flowHomeDir(root), FLOWS_CATALOG_SUBDIR);
}

/** A catalog entry's definition file `<root>/.agent-terminal/flows/<id>/flow.yaml` — the one location the
 *  A1 install seeds and A2's §18.7.6 resolver probes, so the write target and the read source derive from the
 *  same resolver and cannot drift (CLAUDE.md writer↔reader rule). `id` is a raw path segment; the caller gates
 *  it through the shared safe-catalog-id predicate before this is walked. */
export function catalogEntryDefFile(root: string, id: string): string {
  return path.join(flowCatalogDir(root), id, FLOW_DEF_FILE);
}

/** Validate a step's `inputs:` (§18.4); `required` defaults to false. Absent → []; a malformed entry
 *  → the sentinel 'invalid' so the loader can error rather than silently drop it. */
function parseInputs(raw: unknown): FlowInputDef[] | 'invalid' {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return 'invalid';
  const out: FlowInputDef[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== 'string' || typeof item.type !== 'string') return 'invalid';
    out.push({ name: item.name, type: item.type, required: item.required === true });
  }
  return out;
}

/** Read & validate <worktreeDir>/.agent-terminal/flow.yaml against the §18.1 minimal shape. */
export function loadFlowDefinition(worktreeDir: string, steps: StepLibrary | null): FlowLoad {
  return loadFlowDefinitionFromFile(flowDefinitionFile(worktreeDir), steps, FLOW_REL);
}

/** Read & validate the flow.yaml at `file` against §18.1 — the shared read+validate core the home-root loader
 *  (above) and A2's catalog-entry resolver (§18.7.6) both call, so the §18.1 shape has one validator. `relLabel`
 *  keeps the home loader's `.agent-terminal/flow.yaml`-relative read-error wording. */
export function loadFlowDefinitionFromFile(file: string, steps: StepLibrary | null, relLabel: string = file): FlowLoad {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    // AC 4 reason-accuracy: ENOENT is genuinely "no flow.yaml"; any other errno (EISDIR from a directory
    // planted at the path, EACCES on a shared machine, ENOTDIR/ELOOP from a bad symlink) names what actually
    // failed rather than reporting the flow absent while it sits on disk. Both questions answered through errno.ts.
    if (isErrno(e, 'ENOENT')) return { ok: false, error: `no flow.yaml found at ${relLabel}` };
    return { ok: false, error: `cannot read ${relLabel}: ${errMsg(e)}` };
  }
  return parseFlowDefinition(raw, file, steps);
}

export const MAX_FLOW_DEFINITION_BYTES = 256 * 1024;

/** §18.7.6 (CWE-59/400) — a catalog entry's flow.yaml is repo-controlled ground: read it bounded and without
 *  following a symlink, so a planted FIFO, link or oversized file refuses rather than blocks or redirects. */
export function loadUntrustedFlowDefinition(file: string, steps: StepLibrary | null): FlowLoad {
  return readUntrustedFlowDefinition(file, steps).load;
}

/** `loadUntrustedFlowDefinition`, with the exact text it validated (null when it read none), so a caller that
 *  copies the definition copies those bytes, never a second read of the file (CWE-367). */
export function readUntrustedFlowDefinition(file: string, steps: StepLibrary | null): { load: FlowLoad; text: string | null } {
  const read = readBoundedNoFollow(file, MAX_FLOW_DEFINITION_BYTES);
  if (read.ok) return { load: parseFlowDefinition(read.text, file, steps), text: read.text };
  switch (read.cause) {
    case 'absent':
      return { load: { ok: false, error: `no flow.yaml found at ${file}` }, text: null };
    case 'over-cap':
      return { load: { ok: false, error: `flow.yaml is larger than ${MAX_FLOW_DEFINITION_BYTES} bytes` }, text: null };
    case 'unreadable':
      return {
        load: { ok: false, error: `cannot read ${file}: ${read.error === undefined ? 'not a regular file' : errMsg(read.error)}` },
        text: null,
      };
    default:
      return read.cause satisfies never;
  }
}

interface StepLabels {
  step: string;
  loopStep: string;
}

const inlineLabels = (id: string): StepLabels => ({ step: `flow.yaml step "${id}"`, loopStep: `flow.yaml loop step "${id}"` });

/** The §18.2 rules every step obeys, whether written inline or expanded from a step definition. */
function parseStepBody(raw: Record<string, unknown>, id: string, earlier: FlowStepDef[], at: StepLabels): FlowStepDef | { error: string } {
  if (raw.kind !== 'manual' && raw.kind !== 'loop')
    return { error: `${at.step} has unsupported kind "${String(raw.kind)}" (supports: manual, loop)` };
  if (raw.kind === 'loop' && (typeof raw.loop !== 'string' || raw.loop.length === 0))
    return { error: `${at.loopStep} is missing its loop: LoopDef name` };
  // §27.9.1 N9b.1 — the field names who decides a loop gate; a non-loop step has none to decide.
  if (raw.kind !== 'loop' && raw.gate_authority !== undefined)
    return { error: `${at.step} declares gate_authority, which only a loop step may carry` };
  let gateAuthority: GateAuthority | undefined;
  let loopNamespace: LoopBinding = DEFAULT_LOOP_NAMESPACE;
  if (raw.kind === 'loop') {
    if (raw.gate_authority !== undefined) {
      if (!isGateAuthority(raw.gate_authority))
        return { error: `${at.loopStep} has unsupported gate_authority "${String(raw.gate_authority)}" (supports: ${GATE_AUTHORITIES.join(', ')})` };
      gateAuthority = raw.gate_authority;
    }
    if (raw.loop_namespace !== undefined) {
      if (!isRecognizedLoopBinding(raw.loop_namespace))
        return { error: `${at.loopStep} names an unrecognized def namespace "${String(raw.loop_namespace)}" (supports: app)` };
      loopNamespace = raw.loop_namespace;
    }
    // The whole-file safe-segment abort gates on the namespace the FILE names, not on the resolved binding
    //: an explicitly-`app` step keeps today's whole-file rejection, while a namespace-less or a
    // `legacy`-marked step with an unsafe name LOADS and fails per-step (AC 4's floor). The §27 engine
    // still holds the flow-supplied name to one safe segment before joining any tier root (§27.9), so the
    // per-step confinement is unchanged — only the file-level abort narrows.
    if (raw.loop_namespace === APP_LOOP_NAMESPACE && !isSafePathSegment(raw.loop as string))
      return { error: `${at.loopStep} binds an app def name that is not a single safe path segment: ${String(raw.loop)}` };
  }
  if (raw.skill !== undefined && typeof raw.skill !== 'string') return { error: `${at.step} has a non-string skill` };
  if (raw.todo_template !== undefined && typeof raw.todo_template !== 'string')
    return { error: `${at.step} has a non-string todo_template` };
  if (raw.bootstrap !== undefined && raw.bootstrap !== 'pickup')
    return { error: `${at.step} has unsupported bootstrap "${String(raw.bootstrap)}" (supports: pickup)` };
  const inputs = parseInputs(raw.inputs);
  if (inputs === 'invalid') return { error: `${at.step} has malformed inputs (each needs name + type)` };
  const branch = parseBranch(raw, earlier, at);
  if ('error' in branch) return branch;
  // §28.4 loop-back: `repeat: { back_to, count_input }`. `back_to` must name an EARLIER step (already in
  // `steps`) — a repeat is a loop-BACK, so a forward, unknown, or self target is a load error, not a skip.
  let repeat: { backTo: string; countInput: string } | undefined;
  if (raw.repeat !== undefined) {
    if (
      !isRecord(raw.repeat) ||
      typeof raw.repeat.back_to !== 'string' || raw.repeat.back_to.length === 0 ||
      typeof raw.repeat.count_input !== 'string' || raw.repeat.count_input.length === 0
    )
      return { error: `${at.step} has a malformed repeat (needs back_to + count_input)` };
    const backTo = raw.repeat.back_to;
    if (!earlier.some((s) => s.id === backTo)) return { error: `${at.step} repeat.back_to "${backTo}" is not an earlier step` };
    if (!sameWhen(earlier.find((s) => s.id === backTo)?.when, branch.when))
      return { error: `${at.step} repeat.back_to "${backTo}" does not share this step's when` };
    repeat = { backTo, countInput: raw.repeat.count_input };
  }
  return {
    id,
    kind: raw.kind,
    ...(typeof raw.skill === 'string' ? { skill: raw.skill } : {}),
    ...(typeof raw.todo_template === 'string' ? { todoTemplate: raw.todo_template } : {}),
    ...(raw.kind === 'loop' ? { loop: raw.loop as string, loopNamespace } : {}),
    ...(gateAuthority !== undefined ? { gateAuthority } : {}),
    ...(raw.bootstrap === 'pickup' ? { bootstrap: 'pickup' as const } : {}),
    ...(inputs.length > 0 ? { inputs } : {}),
    ...(repeat ? { repeat } : {}),
    ...branch,
  };
}

const REFERENCE_KEYS: ReadonlySet<string> = new Set(['step', 'id', 'gate_authority', 'repeat', 'halt_on_decision', 'when']);
const DEFINITION_KEYS: ReadonlySet<string> = new Set(['kind', 'loop', 'loop_namespace', 'skill', 'todo_template', 'bootstrap', 'inputs', 'decides']);

type StepDefinitionRead = { def: Record<string, unknown> } | { error: string };

/** §18.2. One read and one parse per name for the whole load, however often a flow references it (CWE-400). */
function stepDefinitionReader(library: StepLibrary): (name: string) => StepDefinitionRead {
  const cache = new Map<string, StepDefinitionRead>();
  return (name) => {
    const cached = cache.get(name);
    if (cached !== undefined) return cached;
    const read = readStepDefinition(library, name);
    cache.set(name, read);
    return read;
  };
}

function readStepDefinition(library: StepLibrary, name: string): StepDefinitionRead {
  const found = library(name);
  if (!found.ok) return { error: found.error };
  let def: unknown;
  try {
    def = yaml.load(found.raw);
  } catch (e) {
    return { error: `step definition "${name}" is not valid YAML: ${errMsg(e)}` };
  }
  if (!isRecord(def)) return { error: `step definition "${name}" must be a mapping` };
  for (const key of Object.keys(def)) {
    if (REFERENCE_KEYS.has(key)) return { error: `step definition "${name}" may not set ${key}` };
    if (!DEFINITION_KEYS.has(key)) return { error: `step definition "${name}" has unknown field "${key}"` };
  }
  return { def };
}

/** §18.2: a step reference becomes the step its definition describes, under the reference's id, gate, repeat and branch. */
function expandStepReference(
  ref: Record<string, unknown>,
  earlier: FlowStepDef[],
  definitionOf: ((name: string) => StepDefinitionRead) | null,
): FlowStepDef | { error: string } {
  if (typeof ref.step !== 'string' || ref.step.length === 0) return { error: 'flow.yaml step reference has no step name' };
  const name = ref.step;
  const id = ref.id === undefined ? name : ref.id;
  if (typeof id !== 'string' || id.length === 0) return { error: `flow.yaml reference to step definition "${name}" has an invalid id` };
  for (const key of Object.keys(ref)) {
    if (!REFERENCE_KEYS.has(key)) return { error: `flow.yaml step "${id}" sets ${key}, which belongs in step definition "${name}"` };
  }
  if (definitionOf === null)
    return { error: `flow.yaml step "${id}" references step definition "${name}", but no step library is available` };
  const read = definitionOf(name);
  if ('error' in read) return { error: `flow.yaml step "${id}": ${read.error}` };
  const label = `flow.yaml step "${id}" (step definition "${name}")`;
  const flowSet = { gate_authority: ref.gate_authority, repeat: ref.repeat, halt_on_decision: ref.halt_on_decision, when: ref.when };
  return parseStepBody({ ...read.def, ...flowSet }, id, earlier, { step: label, loopStep: label });
}

/** Bounds the steps one flow.yaml may declare, so references cannot multiply one load's work without limit (CWE-770). */
export const MAX_FLOW_STEPS = 100;

function flowNameOf(doc: Record<string, unknown>): string | null {
  return typeof doc.name === 'string' && doc.name.length > 0 ? doc.name : null;
}

/** The `name` a flow.yaml declares, read without loading its steps, or null when the file has none. */
export function readFlowDefinitionName(file: string): string | null {
  let doc: unknown;
  try {
    doc = yaml.load(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  return isRecord(doc) ? flowNameOf(doc) : null;
}

/** `library` is null for a caller that accepts no step references; a reference then fails to load with a reason. */
function parseFlowDefinition(raw: string, file: string, library: StepLibrary | null): FlowLoad {
  let doc: unknown;
  try {
    doc = yaml.load(raw);
  } catch (e) {
    return { ok: false, error: `flow.yaml is not valid YAML: ${errMsg(e)}` };
  }

  if (!isRecord(doc)) return { ok: false, error: 'flow.yaml must be a mapping with name + steps' };
  const name = flowNameOf(doc);
  if (name === null) return { ok: false, error: 'flow.yaml is missing a name' };
  if (!Array.isArray(doc.steps) || doc.steps.length === 0)
    return { ok: false, error: 'flow.yaml has no steps' };
  if (doc.steps.length > MAX_FLOW_STEPS)
    return { ok: false, error: `flow.yaml has more than ${MAX_FLOW_STEPS} steps` };
  const definitionOf = library === null ? null : stepDefinitionReader(library);

  // Only `manual` and `loop` kinds are in scope (§24.2.3 T1/T2); the `action` kind (§18.2) is rejected.
  const steps: FlowStepDef[] = [];
  for (const raw of doc.steps) {
    let parsed: FlowStepDef | { error: string };
    if (isRecord(raw) && raw.step !== undefined) parsed = expandStepReference(raw, steps, definitionOf);
    else if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id.length === 0)
      return { ok: false, error: 'flow.yaml step is missing an id' };
    else parsed = parseStepBody(raw, raw.id, steps, inlineLabels(raw.id));
    if ('error' in parsed) return { ok: false, error: parsed.error };
    const { id } = parsed;
    if (steps.some((s) => s.id === id)) return { ok: false, error: `flow.yaml has a duplicate step id "${id}"` };
    steps.push(parsed);
  }
  return { ok: true, definition: { name, steps }, flowDir: path.dirname(file) };
}

type BranchFields = Pick<FlowStepDef, 'decides' | 'haltOnDecision' | 'when'>;

function parseBranch(raw: Record<string, unknown>, earlier: readonly FlowStepDef[], at: StepLabels): BranchFields | { error: string } {
  const fields: BranchFields = {};
  if (raw.decides !== undefined) {
    if (raw.kind !== 'loop') return { error: `${at.step} "decides" is only valid on a loop step` };
    const decides = raw.decides;
    if (
      !Array.isArray(decides) || decides.length === 0 ||
      !decides.every((v): v is string => typeof v === 'string' && isSafePathSegment(v)) ||
      new Set(decides).size !== decides.length
    )
      return { error: `${at.step} decides must be a non-empty list of unique names` };
    fields.decides = decides;
  }
  if (raw.halt_on_decision !== undefined) {
    if (!Array.isArray(raw.halt_on_decision)) return { error: `${at.step} halt_on_decision must be a list of values from decides` };
    const halts: string[] = [];
    for (const v of raw.halt_on_decision) {
      if (typeof v !== 'string' || !(fields.decides ?? []).includes(v)) return { error: `${at.step} halt_on_decision value "${String(v)}" is not in decides` };
      halts.push(v);
    }
    fields.haltOnDecision = halts;
  }
  if (raw.when !== undefined) {
    const entries = isRecord(raw.when) ? Object.entries(raw.when) : [];
    const [step, value] = entries.length === 1 ? entries[0] : [];
    if (step === undefined || typeof value !== 'string') return { error: `${at.step} when must name exactly one earlier step` };
    const decider = earlier.find((s) => s.id === step);
    if (decider?.decides === undefined) return { error: `${at.step} when step "${step}" is not an earlier step that decides` };
    if (!decider.decides.includes(value)) return { error: `${at.step} when value "${value}" is not one "${step}" decides` };
    fields.when = { step, value };
  }
  return fields;
}

function sameWhen(a: FlowStepDef['when'], b: FlowStepDef['when']): boolean {
  return a?.step === b?.step && a?.value === b?.value;
}

/**
 * Resolve the flow DEFINITION local-first then global (§18.1): the global is used only when the repo
 * has no flow.yaml at all — a present-but-invalid local file surfaces its own error rather than being
 * masked by the global. (Flow STATE, by contrast, is always repo-local — see flowState.)
 */
export function loadFlowDefinitionLocalFirst(localDir: string, globalDir: string): FlowLoad {
  const repoSteps = createStepLibrary(runtimeStepTiers(localDir, globalDir, 'repo'));
  if (hasFlowDefinition(localDir)) return loadFlowDefinition(localDir, repoSteps);
  // No local file. A PRESENT global file's result stands — even a present-but-invalid one surfaces its own
  // reason (AC 4) rather than being masked behind the absent local's "no flow.yaml found". Only when neither
  // exists do we report the local (absent) error, so a bad value is never reported as a missing flow.
  if (hasFlowDefinition(globalDir)) return loadFlowDefinition(globalDir, createStepLibrary(runtimeStepTiers(localDir, globalDir, 'global')));
  return loadFlowDefinition(localDir, repoSteps); // neither exists: report the local (absent) error
}

/** §18.4 / §24.2.3 T7 — the step that declares a typed ref input, and that input's name: one source for both the
 *  ref value (the input's name) and its visibility gate (the step), so they cannot desync. */
export function flowTypedInput(definition: FlowDefinition, type: string): { step: FlowStepDef; name: string } | undefined {
  for (const step of definition.steps) {
    const input = (step.inputs ?? []).find((i) => i.type === type);
    if (input) return { step, name: input.name };
  }
  return undefined;
}

/** A run's identity: its Start instant (epoch ms) and the `name:` of the flow it started from (§27.9.1, §25). */
export interface RunIdentity {
  startedAt: number;
  flow: string;
}

/** A view as the state machine produces it — before the manager splices on the per-call run started-ness. */
export type MachineView = Omit<FlowStateView, 'runStarted' | 'runHold'>;

export type FlowInputValidation = { valid: true } | { valid: false; reason: string };

function validateEntryValues(declared: { name: string; type: string; required: boolean; value?: string }[], values: Record<string, string>): FlowInputValidation {
  for (const name of Object.keys(values)) {
    if (!declared.some(input => input.name === name)) return { valid: false, reason: `input ${JSON.stringify(name)} is not declared by the step being entered.` };
  }
  for (const input of declared) {
    const supplied = Object.hasOwn(values, input.name);
    if (!input.required && !supplied) continue;
    const value = supplied ? values[input.name] : input.value;
    if (!value?.trim()) return { valid: false, reason: `provide the required input ${JSON.stringify(input.name)}.` };
    if ((input.type === 'github-ticket' || input.type === 'pr') && !/^[1-9]\d*$/.test(value)) return { valid: false, reason: `input ${JSON.stringify(input.name)} must be a positive issue or pull request number.` };
  }
  return { valid: true };
}

export interface FlowMachine {
  validateEntryInputs(action: 'start' | 'approve', values: Record<string, string>, decision?: FlowDecision): FlowInputValidation;
  state(): MachineView;
  /** §28.4 D1 — the impl-slice the flow is on: 1 at first RED, +1 on each loop-back (the repeat step's
   *  `repeat_counts`, default 1). The orchestrator keys each slice's result artifact off this so a
   *  re-entered RED writes fresh instead of resuming the prior slice. 1 for a flow with no repeat step. */
  currentSlice(): number;
  /** §28.4.2 — the step a slice restarts at (the repeat step's `back_to`), or null when the flow declares none. */
  sliceStartStep(): string | null;
  /** not_started → in_progress; throws on any other current status (inert in the error state). The run's
   *  identity (§27.9.1) takes `startedAt` (default: now) and this definition's name, kept until a reset. */
  start(at?: { startedAt: number; inputs?: Record<string, string> }): MachineView;
  /** in_progress → done; throws on any other current status (inert in the error state). */
  advance(inputs?: Record<string, string>): MachineView;
  /** The step whose missing decision keeps advance() from moving, or null when it would move. */
  pendingDecision(): string | null;
  /** Records the value the current step decided, returning what the step held before; null, recording nothing,
   *  unless that step is current and declares the value. Recorded under `gateTurn`, it counts only while that
   *  gate turn reads as accepted, until advance() takes it. */
  recordDecision(stepId: string, decision: FlowDecision, gateTurn?: string): RecordedFlowDecision | null;
  /** Takes back a decision recordDecision recorded, putting back what the step held before it. True once the step
   *  no longer holds that decision, including when something else already cleared it; false while it still does. */
  withdrawDecision(stepId: string, recorded: RecordedFlowDecision): boolean;
  /** done → in_progress; resets to the first step, clears all resolved inputs (§18.4) so required
   *  ones are re-requested, clears every recorded decision, and re-runs entry actions. Throws on any
   *  other status (inert on error). */
  restart(): MachineView;
  /** done → in_progress; reverts a manual advance WITHOUT re-running the step's entry actions
   *  (the inverse of advance, not a restart), keeping the landing step's decision and clearing later
   *  ones (§18.2). Throws on any other status (inert on error). */
  undo(): MachineView;
  /** Roll a half-entered bootstrap step back when its async bootstrap failed (§27): in_progress at
   *  `fromStepId` → in_progress at the previous step the decisions did not skip, re-running NO entry
   *  actions, PRESERVING resolved inputs and that step's decision and clearing later decisions (§18.2), so
   *  the operator can fix the cause and re-advance. With no earlier step that runs, it reverts to
   *  not_started, a recoverable state (Start re-fires pickup). A NO-OP GUARD, never a
   *  throw: it fires from an async `.then()`, so a stale call (the flow already moved off `fromStepId`,
   *  or is not in_progress) returns the current view untouched rather than raising. */
  revertStep(fromStepId: string): MachineView;
  /** §28.4.2 in_progress → in_progress at the slice's RED step (the repeat step's `backTo`), re-running its
   *  entry actions and PRESERVING the slice count (`repeat_counts`) and resolved inputs — the human
   *  "back to RED" move that redoes the current impl-slice without consuming or adding one, clearing the
   *  RED step's decision and every later one (§18.2). A NO-OP GUARD, never a throw: inert unless in_progress
   *  with a repeat step whose target is at or before the current step and not skipped by the decisions, so
   *  a stale gate click cannot crash or jump the flow forward. */
  reopenSlice(): MachineView;
  /** in_progress|done → not_started (#26): abandons the flow and discards carried inputs and recorded
   *  decisions. Throws from not_started (inert on error). */
  terminate(): MachineView;
  /** Record the answer to a step-entry input prompt (§18.4 / §24.2.3 T3) and RE-ENTER the current
   *  step so the now-satisfied bootstrap runs. Legal only while a step is in_progress. */
  provideInput(values: Record<string, string>): MachineView;
  /** §28.4.1 — merge programmatically-sourced inputs and persist them WITHOUT re-entering the current step
   *  (unlike provideInput, which answers a step-entry prompt and re-enters). A planning approve gate uses it
   *  to resolve the `slices` count for the DOWNSTREAM refactor step, where re-entering the planning step would
   *  restart its loop. Legal only while a step is in_progress. */
  resolveInputs(values: Record<string, string>): MachineView;
  /** Name this worktree's work (§22.3.1), or clear the name with a blank. Legal from EVERY status,
   *  including the load-error state — the name describes the worktree, not the run, so a directory whose
   *  flow.yaml never loaded is nameable like any other (only the name is written; no progression). */
  setTitle(text: string): MachineView;
}

/** Run a step's entry actions, given the flow's resolved typed inputs (§18.4). Returns a one-shot
 *  `notice` (the §19.3 busy refusal, or AC 5's migration notice) and/or a `prompt` for an unsatisfied
 *  required input. One-shot: carried on a transition response (and, when an asynchronous producer has one
 *  pending, on a state response); the strip holds it across passive re-pulls and clears it on the next
 *  transition. */
export type FlowEnterStep = (step: FlowStepDef, inputs: Record<string, string>) => { notice?: string; prompt?: FlowPrompt } | void;

export interface RecordedFlowDecision {
  recorded: PersistedDecision;
  prior: PersistedDecision | undefined;
}

const sameDecision = (a: PersistedDecision | undefined, b: PersistedDecision): boolean =>
  a !== undefined && a.value === b.value && a.note === b.note && a.gateTurn === b.gateTurn;

export type FlowGateAccepted = (step: string, gateTurn: string) => boolean;

/** The §27 loop-view provider: resolve the bound app-def by name and produce its whole loop view — a
 *  run-less view or a def-failure view (see loopViewV2). Selected for every surviving loop binding (§27.15);
 *  omitted in tests, where a loop step then renders no loop view. */
export type FlowReadAppLoopView = (name: string) => FlowLoopView;

/** §18.7.8 */
export type FlowSpanEnding = Extract<BenchAppEnding, 'left span' | 'completed'>;

/** §18.7.8 */
export interface MachineSpan {
  span: StepSpan;
  ended(ending: FlowSpanEnding): void;
}

// Optional `store` (§19.1) persists every transition and restores on construction so a relaunch
// resumes; without it the machine is in-memory only. Optional `onEnter` (§18.6) runs entry actions.
function errorView(error: string, userTitle: string | null): MachineView {
  return {
    stepName: '',
    steps: [],
    stepRuns: [],
    decisions: {},
    position: 0,
    total: 0,
    status: 'error',
    // CWE-117/CWE-1007 (§16.3, §18.7.6): the message interpolates repo-authored content (a step id, a kind:, a
    // js-yaml snippet, a recorded decision value), so it is made display-safe and bounded ONCE over the whole
    // composed message at the single place MachineView.error is populated.
    error: displaySafeEcho(error, MAX_ECHOED_LOAD_ERROR_LENGTH),
    ...(userTitle !== null ? { userTitle } : {}),
  };
}

function strandedRunReason(decider: string, droppedValue: string | undefined): string {
  return droppedValue !== undefined
    ? `This run cannot resume: flow.yaml no longer lets step "${decider}" decide "${droppedValue}", the value this run recorded before it moved past that step. Put "${droppedValue}" back in the step's decides, or Terminate the run.`
    : `This run cannot resume: it is past step "${decider}", which has no recorded decision, and a step it has not finished waits on it. Terminate the run.`;
}

export function createFlowMachine(
  load: FlowLoad,
  store?: Omit<FlowStateStore, 'clearProgression'>,
  onEnter?: FlowEnterStep,
  readAppLoopView?: FlowReadAppLoopView,
  gateAccepted: FlowGateAccepted = () => false,
  span?: MachineSpan,
): FlowMachine {
  if (!load.ok) {
    const view = (): MachineView => errorView(load.error, store?.readTitle() ?? null);
    return {
      state: view,
      validateEntryInputs: (_action, values) => validateEntryValues([], values),
      currentSlice: () => 1, // an error-state flow (no definition) has no slices
      sliceStartStep: () => null,
      start: view,
      advance: view,
      restart: view,
      undo: view,
      revertStep: view,
      reopenSlice: view,
      recordDecision: () => null,
      withdrawDecision: (stepId, { recorded }) => {
        const held = store?.read()?.decisions;
        return held === undefined || !Object.prototype.hasOwnProperty.call(held, stepId) || !sameDecision(held[stepId], recorded);
      },
      pendingDecision: () => null,
      terminate: view,
      provideInput: view,
      resolveInputs: view,
      setTitle: (text) => {
        store?.writeTitle(normalizeTitle(text));
        return view();
      },
    };
  }

  const def = load.definition;
  const steps = def.steps;
  const names = steps.map((s) => s.id);
  const returnStep = steps.find((s) => s.repeat)?.repeat?.backTo ?? null;
  const ticketInput = flowTypedInput(def, 'github-ticket');
  const prInput = flowTypedInput(def, 'pr');
  // `done` means the last step's Advance completed the whole flow, not just one step (§24.2.3 T1).
  let index = 0;
  let status: FlowStatus = 'not_started';
  // The flow's resolved typed inputs (§18.4 / §24.2.3 T3), flow-wide so a value resolved at one step
  // threads to later steps.
  let inputs: Record<string, string> = {};
  // §28.4 loop-back state: how many times each repeat step has been reached (own-property map so a step id
  // like `__proto__` cannot poison the prototype). Persisted, so a relaunch resumes the right impl-slice.
  let repeatCounts: Record<string, number> = Object.create(null);
  let decisions: Record<string, PersistedDecision> = Object.create(null);
  // §22.3.1.
  let userTitle: string | null = null;
  let identity: RunIdentity | null = null;
  let stranded: string | null = null;

  const current = (): FlowStepDef => steps[index];

  const counted = (): Record<string, FlowDecision> => {
    const out: Record<string, FlowDecision> = Object.create(null);
    for (const [id, { value, note, gateTurn }] of Object.entries(decisions)) {
      if (gateTurn === undefined || gateAccepted(id, gateTurn)) out[id] = { value, ...(note !== undefined ? { note } : {}) };
    }
    return out;
  };
  const settleDecisions = (): void => {
    for (const [id, decision] of Object.entries(counted())) decisions[id] = decision;
  };

  const rootDecider = (runs: readonly StepRun[], at: number): number => {
    let step = steps[at];
    while (step.when !== undefined && runs[names.indexOf(step.when.step)] !== 'runs') step = steps[names.indexOf(step.when.step)];
    return names.indexOf(step.when?.step ?? step.id);
  };
  const strandedOn = (): string | null => {
    if (status !== 'in_progress') return null;
    const runs = stepRuns(steps, counted());
    for (let at = index; at < steps.length; at++) {
      if (runs[at] !== 'unresolved') continue;
      const decider = rootDecider(runs, at);
      if (decider < index) return names[decider];
    }
    return null;
  };

  // Re-read the persisted progression from the store (§19.1: flow-state.yaml is the source of truth).
  // Run at construction AND on every state() query, so an external advance — the agent-loop CLI moving
  // the flow, or a manual edit — is reflected live, not frozen at first read. Resume only a step still
  // in *this* definition: a changed flow.yaml whose persisted step is gone starts fresh.
  const hydrate = (): void => {
    if (!store) return; // no backing store (tests / transient): in-memory state is authoritative
    index = 0;
    status = 'not_started';
    inputs = {};
    repeatCounts = Object.create(null);
    decisions = Object.create(null);
    identity = null;
    stranded = null;
    const persisted = store.read();
    if (persisted) {
      if (resumesAt(def, persisted.step)) {
        index = names.indexOf(persisted.step);
        status = persisted.status;
        const dropped: Record<string, string> = Object.create(null);
        for (const [k, v] of Object.entries(persisted.decisions ?? {})) {
          if (steps.some((s) => s.id === k && (s.decides ?? []).includes(v.value))) decisions[k] = { ...v };
          else dropped[k] = v.value;
        }
        const decider = strandedOn();
        if (decider !== null) {
          stranded = strandedRunReason(decider, dropped[decider]);
          status = 'error';
        }
      }
      if (persisted.startedAt !== undefined && persisted.flow !== undefined) identity = { startedAt: persisted.startedAt, flow: persisted.flow };
      if (persisted.inputs) inputs = { ...persisted.inputs };
      if (persisted.repeatCounts) for (const [k, v] of Object.entries(persisted.repeatCounts)) repeatCounts[k] = v;
      userTitle = persisted.title ?? null;
    } else userTitle = store.readTitle();
  };
  hydrate();

  const clearDecisionsFrom = (first: number): void => {
    for (const id of names.slice(first)) delete decisions[id];
  };
  const enterAt = (target: number): void => {
    index = target;
    clearDecisionsFrom(target);
  };
  const returnTo = (target: number): void => {
    index = target;
    clearDecisionsFrom(target + 1);
  };

  // §18.7.8
  const spanRange = span ? resolveStepSpan(names, span.span) : undefined;
  const holds = (target: number): boolean =>
    spanRange === undefined || (spanRange.ok && spanRange.firstIndex <= target && target <= spanRange.lastIndex);
  const leaveSpan = (): MachineView => {
    if (spanRange?.ok) span?.ended('left span');
    return view();
  };

  // Own-property lookup only (§24.2.3 T7): an input named `__proto__` must not resolve a ref off the
  // prototype chain.
  const numericInput = (name: string | undefined): number | undefined => {
    if (!name || !Object.prototype.hasOwnProperty.call(inputs, name)) return undefined;
    const raw = inputs[name];
    return typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : undefined;
  };
  // §28.4 — the loop-back count from an UNTRUSTED plan-supplied input, made safe at the use site: an absent,
  // non-integer, or sub-1 value falls to a single pass (no loop-back — the safe direction against a runaway),
  // and an over-cap value clamps to MAX_SLICES rather than disabling the cap (CWE-20/770).
  const slicesFor = (countInput: string): number => {
    const n = numericInput(countInput);
    if (n === undefined || !Number.isInteger(n) || n < 1) return 1;
    return Math.min(n, MAX_SLICES);
  };
  const computeRefs = (gates: { ticketStepEntered: boolean; prStepEntered: boolean }): FlowRefs | undefined => {
    // Refs come only from the flow's typed inputs now — the fallback onto the retired engine's state-mirror
    // linkedIssues/pr went with the bridge.
    const ticketRaw = ticketInput && gates.ticketStepEntered && Object.prototype.hasOwnProperty.call(inputs, ticketInput.name) ? inputs[ticketInput.name] : undefined;
    const ticket = typeof ticketRaw === 'string' && isIssueNumber(ticketRaw.trim()) ? Number(ticketRaw.trim()) : undefined;
    const pr = gates.prStepEntered ? numericInput(prInput?.name) : undefined;
    const refs: FlowRefs = {};
    if (typeof ticket === 'number') refs.ticket = ticket;
    if (typeof pr === 'number') refs.pr = pr;
    return hasFlowRefs(refs) ? refs : undefined;
  };

  const view = (): MachineView => {
    if (stranded !== null) return errorView(stranded, userTitle);
    const step = current();
    const taken = counted();
    const runs = stepRuns(steps, taken);
    const base: MachineView = {
      stepName: step.id,
      steps: names,
      stepRuns: runs,
      decisions: { ...taken },
      position: index + 1,
      total: steps.length,
      status,
      ...(step.todoTemplate ? { templateRef: step.todoTemplate } : {}),
      ...(userTitle !== null ? { userTitle } : {}),
    };
    // §24.2.3 T7 (refs) / §27.15 (loop view).
    const entered = status === 'not_started' ? [] : steps.slice(0, index + 1).filter((_, i) => runs[i] !== 'skipped');
    const ticketStepEntered = ticketInput !== undefined && entered.includes(ticketInput.step);
    const prStepEntered = prInput !== undefined && entered.includes(prInput.step);
    const refs = computeRefs({ ticketStepEntered, prStepEntered });
    const withRefs = refs ? { ...base, refs } : base;
    // §27.15 — the loop-view provider is selected on the most-recent loop step's namespace binding. Every
    // binding names the surviving (§27) engine except an explicitly-`legacy` one, which names no surviving
    // engine (AC 4): that marked binding yields an error loop view here rather than reaching any provider.
    const mostRecentLoopStep = entered.reduce<FlowStepDef | undefined>((last, s) => (s.kind === 'loop' ? s : last), undefined);
    if (!mostRecentLoopStep) return withRefs;
    const binding = mostRecentLoopStep.loopNamespace ?? DEFAULT_LOOP_NAMESPACE;
    if (bindsNoSurvivingEngine(binding)) {
      // AC 4 marked-binding arm: a `legacy`-bound step names no surviving engine. Surface an error loop view
      // on the existing loop-error surface (human-needed so the cue/notifier fire, no round) with a reason
      // naming the real cause; the rest of the flow stays operable, and the gate-decision seam refuses a
      // marked binding at the operation. Replaces the deleted legacy deriveLoopView fall-through, stated
      // as an affirmative test on the marking rather than the residue of a deleted branch.
      return {
        ...withRefs,
        loop: {
          status: 'error',
          pr: null,
          branch: null,
          ready: false,
          actionable: false,
          humanNeeded: true,
          errorReason: MARKED_BINDING_REASON,
        },
      };
    }
    // A loop step always carries `loop` (loadFlowDefinition enforces it, §18.1); guard the optional type
    // and degrade to no loop view rather than crashing if a caller hands us a malformed loop step.
    const loopName = mostRecentLoopStep.loop;
    if (loopName === undefined) return withRefs;
    const appLoop = readAppLoopView?.(loopName);
    if (!appLoop) return withRefs;
    const offersReopen = returnStep !== null && runs[names.indexOf(returnStep)] !== 'skipped' && (appLoop.gateOptions ?? []).includes('back-to-red');
    return { ...withRefs, loop: offersReopen ? { ...appLoop, reopenStep: returnStep } : appLoop };
  };

  const persist = (): void => {
    // §27.9.1 — a run reset to not_started carries no run identity.
    if (status === 'not_started') identity = null;
    store?.write({
      step: current().id,
      status,
      ...(identity !== null ? { startedAt: identity.startedAt, flow: identity.flow } : {}),
      ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
      ...(Object.keys(repeatCounts).length > 0 ? { repeatCounts: { ...repeatCounts } } : {}),
      ...(Object.keys(decisions).length > 0 ? { decisions: { ...decisions } } : {}),
      ...(userTitle !== null ? { title: userTitle } : {}),
    });
  };

  const nextMove = (pendingDecision?: FlowDecision): { kind: 'loop-back' | 'enter'; to: number } | { kind: 'done' } | { kind: 'undecided'; awaits: string } => {
    const step = current();
    const taken = counted();
    if (pendingDecision !== undefined && step.decides?.includes(pendingDecision.value)) taken[step.id] = pendingDecision;
    if (step.decides !== undefined && !Object.prototype.hasOwnProperty.call(taken, step.id)) return { kind: 'undecided', awaits: step.id };
    // §28.4 loop-back: advancing OFF a repeat step jumps back to `backTo` until the slice count is reached.
    if (step.repeat) {
      const completed = repeatCounts[step.id] ?? 1; // first arrival at this step = one slice done
      const backIndex = names.indexOf(step.repeat.backTo);
      if (completed < slicesFor(step.repeat.countInput) && backIndex >= 0) return { kind: 'loop-back', to: backIndex };
    }
    const runs = stepRuns(steps, taken);
    const next = runs.findIndex((run, i) => i > index && run !== 'skipped');
    if (next < 0) return { kind: 'done' };
    if (runs[next] !== 'unresolved') return { kind: 'enter', to: next };
    return { kind: 'undecided', awaits: names[rootDecider(runs, next)] };
  };

  const requireStatus = (expected: FlowStatus, action: string): void => {
    if (status !== expected) {
      throw new Error(`illegal flow transition: cannot ${action} from ${status}`);
    }
  };

  // Entry actions fire AFTER state is committed, on EVERY entry into a step (§24.2.3 T3); the notice
  // merges onto the transition view only. Completing the flow (`done`) enters no step.
  const enter = (v: MachineView): MachineView => {
    const r = onEnter?.(current(), inputs);
    if (!r) return v;
    return {
      ...v,
      ...(r.notice ? { notice: r.notice } : {}),
      ...(r.prompt ? { prompt: r.prompt } : {}),
    };
  };

  return {
    validateEntryInputs: (action, values, decision) => {
      hydrate();
      const move = action === 'start' ? { kind: 'enter' as const, to: index } : nextMove(decision);
      if (move.kind === 'undecided') return { valid: false, reason: `The decision at ${move.awaits} is required before inputs for the next step can be validated.` };
      const step = move.kind === 'done' ? undefined : steps[move.to];
      return validateEntryValues((step?.inputs ?? []).map(input => ({
        name: input.name, type: input.type, required: input.required, value: Object.hasOwn(inputs, input.name) ? inputs[input.name] : undefined,
      })), values);
    },
    state: () => {
      hydrate(); // §19.1: reflect the on-disk progression, not the construction-time snapshot
      return view();
    },
    currentSlice: () => {
      hydrate(); // §19.1: reflect the on-disk progression, as state() does
      const repeatStep = steps.find((s) => s.repeat);
      return repeatStep ? (repeatCounts[repeatStep.id] ?? 1) : 1;
    },
    sliceStartStep: () => returnStep,
    start: (at) => {
      requireStatus('not_started', 'start');
      inputs = { ...inputs, ...at?.inputs };
      status = 'in_progress';
      identity = { startedAt: at?.startedAt ?? Date.now(), flow: def.name };
      persist();
      return enter(view());
    },
    advance: (values) => {
      requireStatus('in_progress', 'advance');
      const move = nextMove();
      if (move.kind === 'undecided') return view();
      if (!holds(move.kind === 'done' ? index : move.to)) return leaveSpan();
      inputs = { ...inputs, ...values };
      settleDecisions();
      if (move.kind === 'done') {
        status = 'done';
        persist();
        span?.ended('completed');
        return view();
      }
      if (move.kind === 'loop-back') repeatCounts[current().id] = (repeatCounts[current().id] ?? 1) + 1;
      enterAt(move.to);
      persist();
      return enter(view());
    },
    pendingDecision: () => {
      hydrate(); // §19.1
      if (status !== 'in_progress') return null;
      const move = nextMove();
      return move.kind === 'undecided' ? move.awaits : null;
    },
    recordDecision: (stepId, decision, gateTurn) => {
      hydrate(); // §19.1
      const step = current();
      if (status !== 'in_progress' || step.id !== stepId || !(step.decides ?? []).includes(decision.value)) return null;
      const prior = Object.prototype.hasOwnProperty.call(decisions, stepId) ? { ...decisions[stepId] } : undefined;
      const recorded: PersistedDecision = { value: decision.value, ...(decision.note !== undefined ? { note: decision.note } : {}), ...(gateTurn !== undefined ? { gateTurn } : {}) };
      decisions[stepId] = recorded;
      persist();
      return { recorded: { ...recorded }, prior };
    },
    withdrawDecision: (stepId, { recorded, prior }) => {
      hydrate();
      const held = Object.prototype.hasOwnProperty.call(decisions, stepId) ? decisions[stepId] : undefined;
      if (!sameDecision(held, recorded)) return true;
      if (status !== 'in_progress' || current().id !== stepId) return false;
      if (prior === undefined) delete decisions[stepId];
      else decisions[stepId] = { ...prior };
      persist();
      return true;
    },
    restart: () => {
      requireStatus('done', 'restart');
      if (!holds(0)) return leaveSpan();
      enterAt(0);
      status = 'in_progress';
      inputs = {}; // §18.4: a restart re-requests resolved inputs; undo() preserves them
      repeatCounts = Object.create(null); // §28.4: a fresh run loops its slices afresh
      persist();
      return enter(view());
    },
    undo: () => {
      requireStatus('done', 'undo');
      status = 'in_progress';
      returnTo(index);
      persist();
      return view();
    },
    revertStep: (fromStepId) => {
      // Guard, don't throw: an async bootstrap failure may arrive after the operator terminated or
      // navigated, so a mismatch is inert rather than an unhandled rejection (§27).
      if (status !== 'in_progress' || current().id !== fromStepId) return view();
      const runs = stepRuns(steps, counted());
      const previous = runs.slice(0, index).findLastIndex((run) => run !== 'skipped');
      if (!holds(previous)) return view();
      if (previous >= 0) returnTo(previous);
      else {
        // §18.7.4
        status = 'not_started';
        inputs = {};
        repeatCounts = Object.create(null);
        decisions = Object.create(null);
      }
      persist();
      return view(); // no enter(): a rollback restores the prior step, it does not re-run its entry actions
    },
    reopenSlice: () => {
      // §28.4.2 human back-to-RED: jump to the slice's RED step (the repeat step's backTo) and re-enter it,
      // leaving repeat_counts + inputs untouched so this redoes the current slice rather than counting one.
      // Guard, don't throw: a stale click after the flow moved is inert, and the target is never ahead of
      // the current step (a reopen is backward-or-self, never a skip).
      if (status !== 'in_progress') return view();
      const target = returnStep !== null ? names.indexOf(returnStep) : -1;
      if (target < 0 || target > index || stepRuns(steps, counted())[target] === 'skipped') return view();
      if (!holds(target)) return leaveSpan();
      enterAt(target);
      persist();
      return enter(view()); // re-enter RED so its work turn re-runs
    },
    terminate: () => {
      if (status !== 'in_progress' && status !== 'done') {
        throw new Error(`illegal flow transition: cannot terminate from ${status}`);
      }
      index = 0;
      decisions = Object.create(null);
      status = 'not_started';
      inputs = {};
      repeatCounts = Object.create(null); // §28.4: an abandoned flow carries no loop-back state forward
      persist();
      return view(); // not_started enters no step, so no onEnter (mirrors advance → done)
    },
    provideInput: (values) => {
      requireStatus('in_progress', 'provideInput');
      inputs = { ...inputs, ...values };
      persist();
      return enter(view());
    },
    resolveInputs: (values) => {
      requireStatus('in_progress', 'resolveInputs');
      inputs = { ...inputs, ...values };
      persist();
      return view(); // §28.4.1 — no re-enter: a programmatic input resolution must not restart the current step
    },
    setTitle: (text) => {
      hydrate(); // §19.1
      const prev = userTitle;
      userTitle = normalizeTitle(text);
      try {
        store?.writeTitle(userTitle);
      } catch (e) {
        userTitle = prev;
        throw e;
      }
      return view();
    },
  };
}

/**
 * The flow keyed by `repoKey` (§16.3), so progression follows the cwd and never leaks between repos;
 * each key lazily owns one machine. Visiting a repo (`state`) only *reads* — no `.agent-terminal` dir
 * is created until a transition writes.
 */
export interface FlowManager {
  validateEntryInputs(repoKey: string, action: 'start' | 'approve', values: Record<string, string>, decision?: FlowDecision): FlowInputValidation;
  state(repoKey: string): FlowStateView;
  start(repoKey: string, opts?: { startedAt: number; run?: StartRunDefinition; inputs?: Record<string, string> }): FlowStateView;
  advance(repoKey: string, inputs?: Record<string, string>): FlowStateView;
  /** The step whose missing decision keeps a repo's Advance from moving, or null when it would move. */
  pendingDecision(repoKey: string): string | null;
  recordDecision(repoKey: string, stepId: string, gateTurn: string, decision: FlowDecision): RecordedFlowDecision | null;
  withdrawDecision(repoKey: string, stepId: string, recorded: RecordedFlowDecision): boolean;
  restart(repoKey: string): FlowStateView;
  undo(repoKey: string): FlowStateView;
  /** §28.4.2 — the manual back-to-RED transition: re-enter the current slice's RED step (the repeat step's
   *  `back_to`), preserving the slice count. Delegates to the machine keyed by `repoKey`. */
  reopenSlice(repoKey: string): FlowStateView;
  /** §28.4 D1 — the impl-slice a repo's flow is on (default 1). The orchestrator keys each slice's result
   *  artifact off this so a re-entered RED writes fresh. Delegates to the machine keyed by `repoKey`. */
  currentSlice(repoKey: string): number;
  /** §28.4.2 — the step a repo's slice restarts at, or null. Delegates to the machine keyed by `repoKey`. */
  sliceStartStep(repoKey: string): string | null;
  /** Roll a repo's half-entered bootstrap step back one step after a failed bootstrap (§27); from the first step,
   *  reset the run to never-started as a Terminate does (§18.7.4), throwing when its run record cannot be removed. */
  revertStep(repoKey: string, fromStepId: string): FlowStateView;
  terminate(repoKey: string): TerminateResult;
  provideInput(repoKey: string, values: Record<string, string>): FlowStateView;
  /** §28.4.1 — merge programmatically-sourced inputs (e.g. the plan-bundle's `slices` count) WITHOUT
   *  re-entering the current step. Delegates to the machine keyed by `repoKey`. */
  resolveInputs(repoKey: string, values: Record<string, string>): FlowStateView;
  /** Name a repo's work, or clear the name with a blank (§22.3.1). */
  setTitle(repoKey: string, text: string): FlowStateView;
}

/** The one resolution a Start acts on (§27.9.1): the definition and the binding it recorded. */
export interface StartRunDefinition {
  definition: FlowDefinition;
  binding?: DispositionRead;
}

/** Whether a Terminate reset the run's progression, so the caller's abandon side effects run only when it did. */
export type TerminateResult =
  | { outcome: 'reset'; view: FlowStateView }
  | { outcome: 'refused'; cause: 'not-begun'; view: FlowStateView }
  | { outcome: 'refused'; cause: 'failed'; reason: string; view: FlowStateView };

/** What the definition seam returns (§18.1 load, §18.7.3 AC9 binding). */
export type ResolvedDefinition = ResolvedRunDefinition;

/** §18.7.8 */
export interface FlowSpanPort {
  spanFor(repoKey: string): StepSpan | null;
  ended(repoKey: string, ending: FlowSpanEnding): void;
}

export interface FlowManagerDeps {
  /** Global fallback dir for the DEFINITION only (§18.1); STATE is never global. */
  globalDir: string;
  loadDefinition?: (localDir: string, globalDir: string) => ResolvedDefinition;
  makeStore?: (repoKey: string) => FlowStateStore;
  /** Run a step's entry action (§18.6/§19.3). Todo templates instantiate on demand, not here. */
  onEnterStep?: FlowEnterStep;
  /** Resolve a repo's loop step's §27 def and produce its whole loop view (§27.15); omitted → a loop step
   *  renders no loop view. A `legacy`-marked step never reaches this — its marked-binding error view (AC 4)
   *  is produced in the machine. */
  readAppLoopView?: (repoKey: string, name: string) => FlowLoopView;
  span?: FlowSpanPort;
  /** Whether a repo's gate turn has its accept persisted; omitted, none has, so a decision recorded under a gate
   *  turn never counts. */
  gateAccepted?: (repoKey: string, step: string, gateTurn: string) => boolean;
}

function displaySafeHold(hold: HeldRunView): HeldRunView {
  return offersHeldRunRecovery(hold) ? { ...hold, step: shownHeldStep(hold.step) } : hold;
}

export function createFlowManager(deps: FlowManagerDeps): FlowManager {
  const loadDef: (localDir: string, globalDir: string) => ResolvedDefinition =
    deps.loadDefinition ??
    ((localDir, globalDir) => ({
      load: loadFlowDefinitionLocalFirst(localDir, globalDir),
      binding: { source: 'non-catalog' },
    }));
  const makeStore = deps.makeStore ?? createFlowStateStore;
  // Cache the machine AND a signature of the definition it was built from. The DEFINITION (flow.yaml)
  // is re-read on every access — like the §19.1 state re-read — and the machine is rebuilt only when
  // that definition changed, so a flow.yaml added/edited/removed while the app runs is picked up on
  // the next directory entry. A cached "no flow.yaml" error no longer sticks (the reported bug).
  const cache = new Map<string, { sig: string; machine: FlowMachine }>();
  const spanOf = (repoKey: string): MachineSpan | undefined => {
    const held = deps.span?.spanFor(repoKey) ?? null;
    return held === null ? undefined : { span: held, ended: (ending) => deps.span?.ended(repoKey, ending) };
  };
  const machineFor = (repoKey: string, run?: StartRunDefinition): { machine: FlowMachine; binding?: DispositionRead } => {
    const live = loadDef(repoKey, deps.globalDir);
    // §27.9.1 — a Start acts on the one resolution it was handed, never a second live read.
    const resolved: ResolvedDefinition = run
      ? { load: { ok: true, definition: run.definition, flowDir: live.load.ok ? live.load.flowDir : '' }, binding: run.binding ?? live.binding }
      : live;
    const sig = JSON.stringify(resolved.load);
    const cached = cache.get(repoKey);
    if (cached && cached.sig === sig) {
      return { machine: cached.machine, binding: resolved.binding };
    }
    // Definition changed (or first visit): rebuild. Progression survives in flow-state.yaml, which
    // the fresh machine re-hydrates at construction — a step no longer in the new definition starts fresh.
    const machine = createFlowMachine(
      resolved.load,
      makeStore(repoKey),
      deps.onEnterStep,
      deps.readAppLoopView ? (name) => deps.readAppLoopView!(repoKey, name) : undefined,
      deps.gateAccepted ? (step, gateTurn) => deps.gateAccepted!(repoKey, step, gateTurn) : undefined,
      spanOf(repoKey),
    );
    cache.set(repoKey, { sig, machine });
    return { machine, binding: resolved.binding };
  };
  const machineView = (k: string, op: (m: FlowMachine) => MachineView): MachineView => op(machineFor(k).machine);
  // §18.7.4 — read AFTER the operation's own marker write/clear, so the view reports the started-ness it left.
  const withRunStarted = (k: string, view: MachineView): FlowStateView => ({
    ...view,
    runStarted: worktreeStartedness(k),
    runHold: displaySafeHold(heldRunOf(k)),
  });
  const viewOf = (k: string, op: (m: FlowMachine) => MachineView): FlowStateView => withRunStarted(k, machineView(k, op));
  const stateWithNotice = (k: string, notice: string): FlowStateView =>
    withRunStarted(k, { ...machineView(k, (m) => m.state()), notice });
  return {
    state: (k) => viewOf(k, (m) => m.state()),
    validateEntryInputs: (k, action, values, decision) => machineFor(k).machine.validateEntryInputs(action, values, decision),
    start: (k, opts) => {
      // §18.7.3 AC9 / §18.7.4 AC7 — the begun marker and its source binding are committed BEFORE the transition to
      // in_progress, so no begun run can exist without a recorded source; a marker that cannot be written refuses
      // the start with a visible reason, leaving the run not_started.
      const { machine, binding } = machineFor(k, opts?.run);
      const begins = binding !== undefined && machine.state().status === 'not_started';
      // §18.7.2 — a record a reset could not remove would block the record write below, so it is retried here.
      if (begins && runRecordRead(k) === 'unreadable') {
        try {
          clearDisposition(k);
        } catch (e) {
          return stateWithNotice(k, leftoverRecordRemedy(k, e));
        }
      }
      const hadMarker = readDisposition(k) === 'present';
      if (begins) {
        try {
          recordDisposition(k, binding);
        } catch (e) {
          return stateWithNotice(k, `The run could not be started: ${errMsg(e)}`);
        }
      }
      const at = opts ? { startedAt: opts.startedAt, inputs: opts.inputs } : undefined;
      const view = opts?.run ? machine.start(at) : machineView(k, (m) => m.start(at));
      if (begins && !hadMarker && view.status !== 'in_progress') {
        try {
          clearDisposition(k);
        } catch {
          // Fail-closed: a surviving marker keeps the selection locked, never unlocked.
        }
      }
      return withRunStarted(k, view);
    },
    advance: (k, inputs) => viewOf(k, (m) => m.advance(inputs)),
    pendingDecision: (k) => machineFor(k).machine.pendingDecision(),
    recordDecision: (k, stepId, gateTurn, decision) => machineFor(k).machine.recordDecision(stepId, decision, gateTurn),
    withdrawDecision: (k, stepId, recorded) => machineFor(k).machine.withdrawDecision(stepId, recorded),
    restart: (k) => viewOf(k, (m) => m.restart()),
    undo: (k) => viewOf(k, (m) => m.undo()),
    reopenSlice: (k) => viewOf(k, (m) => m.reopenSlice()),
    currentSlice: (k) => machineFor(k).machine.currentSlice(),
    sliceStartStep: (k) => machineFor(k).machine.sliceStartStep(),
    revertStep: (k, fromStepId) => {
      // §18.7.4 — a first-step rollback resets the run to never-started, so its record goes too, and first:
      // a failed removal leaves the run in_progress, where Terminate is offered and retries it. `machine` is taken
      // before the removal: without its record a begun catalog run resolves as held, so re-resolving afterwards
      // would reset a different machine.
      const { machine } = machineFor(k);
      const at = machine.state();
      // A first-step rollback's target lies before the flow, outside every span, so under one the machine refuses it
      // and the record must stay.
      if (at.status !== 'in_progress' || at.position !== 1 || at.stepName !== fromStepId || spanOf(k) !== undefined) {
        return viewOf(k, (m) => m.revertStep(fromStepId));
      }
      const record = readRunBinding(k);
      try {
        clearDisposition(k);
      } catch (e) {
        throw new Error(`the run record could not be removed: ${errMsg(e)}`);
      }
      try {
        return withRunStarted(k, machine.revertStep(fromStepId));
      } catch (e) {
        cache.delete(k);
        if (record === null) throw e;
        try {
          recordDisposition(k, record);
        } catch (restore) {
          throw new Error(`${errMsg(e)}; the run record could not be restored: ${errMsg(restore)}`);
        }
        throw e;
      }
    },
    terminate: (k) => {
      // §18.7.2 AC6 — progression is reset BEFORE the begun marker is cleared: with the marker still present the
      // run resolves its recorded source, and a run held at the §18.1 error (its source unverifiable) is reset
      // through the store, so every begun run has a route back to not_started.
      const { machine } = machineFor(k);
      const status = machine.state().status;
      try {
        const runStarted = status === 'error' ? worktreeStartedness(k) : 'started';
        if (!terminateOffered({ status, runStarted })) return { outcome: 'refused', cause: 'not-begun', view: viewOf(k, (m) => m.state()) };
        if (status === 'error') makeStore(k).clearProgression();
        else machine.terminate();
      } catch (e) {
        const reason = displaySafeEcho(`The run could not be terminated: ${errMsg(e)}`, MAX_ECHOED_REASON_LENGTH);
        return { outcome: 'refused', cause: 'failed', reason, view: stateWithNotice(k, reason) };
      }
      let notice: string | undefined;
      try {
        clearDisposition(k);
      } catch (e) {
        notice = displaySafeEcho(
          `The run was reset, but a new flow cannot be selected until its run record is removed: ${errMsg(e)}`,
          MAX_ECHOED_REASON_LENGTH,
        );
      }
      const view = viewOf(k, (m) => m.state());
      return { outcome: 'reset', view: notice === undefined ? view : { ...view, notice } };
    },
    provideInput: (k, values) => viewOf(k, (m) => m.provideInput(values)),
    resolveInputs: (k, values) => viewOf(k, (m) => m.resolveInputs(values)),
    setTitle: (k, text) => viewOf(k, (m) => m.setTitle(text)),
  };
}
