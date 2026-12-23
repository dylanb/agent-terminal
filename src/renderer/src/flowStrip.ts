// Flow status strip (§22.3 / §24.2.2) — a placement-agnostic organism (UI-STANDARDS §1.2)
// rendering with 100% fidelity to the §24.1 mockup (design/shell/converged.html). A load failure
// has no mockup counterpart; by decision it renders as a single `--danger` text line, no station,
// no control (§18.1). It follows the terminal's cwd, mirroring the repo-scoped todo list (§16.3):
// before a repo key is known it renders nothing.

import { terminateOffered } from '../../shared/terminateCount';
import type { FlowViewArgs } from './flowView';
import type { FlowApi, FlowStateView, FlowStatus, FlowLoopView, FlowPrompt, FlowRefs, FlowTokensView } from '../../shared/ipc';
import { hasFlowRefs } from '../../shared/ipc';
import { railTotal, type RunTokens, type StepTokens } from '../../shared/tokenCounts';
import { deriveStatusBar, IDLE_STATUS_BAR, type StatusBarModel } from '../../shared/statusBar';
import { stepLabel } from '../../shared/stepLabel';
import { FLOW_CHANGED_EVENT } from './paneActions';
import { spillTone, toneLabel } from './loopStatus';
import { createPressGroup } from './pressable';
import { waitingLabel } from '../../shared/waiting';
import { createTokenCount, type TokenCount, type TokenCountValue } from './tokenCount';
import { abbreviatedTokens } from './tokenFormat';
import type { TokenTableView } from './tokenTable';

type StationState = 'todo' | 'active' | 'done';
type Act = 'start' | 'advance' | 'restart' | 'undo';

/** The control per status; null = no control (load failure). The Start control reappears
 *  in `done` relabeled "Restart" — re-running the step (§24.2.2). */
const CONTROL: Record<FlowStatus, { label: string; act: Act } | null> = {
  not_started: { label: 'Start', act: 'start' },
  in_progress: { label: 'Advance', act: 'advance' },
  done: { label: 'Restart', act: 'restart' },
  error: null,
};

const RETRIED_FROM: Record<NonNullable<FlowStateView['installationRetry']>, FlowStatus> = { start: 'not_started', restart: 'done' };

type RailItem = { name: string; st: StationState; step?: number; tag?: string; current?: true } | { marker: string };

const UNDECIDED_MARKER = 'next steps depend on the verdict';

/** The rail brackets the shown steps with two synthetic stations: "Not started" (active before the
 *  flow starts) and "Completed" (active once it finishes). A step the decisions skip is left out, and
 *  each run of undecided steps folds into one marker line, unless it is the current step (§24.2.3 T1). */
function railStations(state: FlowStateView): RailItem[] {
  const status = state.status as Exclude<FlowStatus, 'error'>;
  const currentIndex = state.position - 1;
  const notStarted: StationState = status === 'not_started' ? 'active' : 'done';
  const items: RailItem[] = [{ name: 'Not started', st: notStarted }];
  state.steps.forEach((id, i) => {
    const isCurrent = status === 'in_progress' && i === currentIndex;
    const run = state.stepRuns[i];
    if (run === 'skipped' && !isCurrent) return;
    if (run === 'unresolved' && !isCurrent) {
      if (!('marker' in items[items.length - 1])) items.push({ marker: UNDECIDED_MARKER });
      return;
    }
    const st: StationState =
      status === 'not_started'
        ? 'todo'
        : status === 'done'
          ? 'done'
          : i < currentIndex
            ? 'done'
            : isCurrent
              ? 'active'
              : 'todo';
    const decision = Object.hasOwn(state.decisions, id) ? state.decisions[id] : undefined;
    const tag = decision === undefined ? undefined : decision.note === undefined ? decision.value : `${decision.value} · ${decision.note}`;
    items.push({ name: stepLabel(id), st, step: i, ...(tag !== undefined ? { tag } : {}), ...(isCurrent ? { current: true as const } : {}) });
  });
  const completed: StationState = status === 'done' ? 'active' : 'todo';
  items.push({ name: 'Completed', st: completed });
  return items;
}

function headerText(rail: readonly RailItem[]): string {
  const activeAt = rail.findIndex((s) => 'st' in s && s.st === 'active');
  if (rail.slice(activeAt + 1).some((s) => 'marker' in s)) return 'Flow steps';
  const counted = rail.filter((s) => 'st' in s);
  const position = counted.findIndex((s) => s.st === 'active') + 1;
  return `Flow — step ${position} / ${counted.length}`;
}

export interface FlowStrip {
  /** (Re)pull the current repo's flow state and repaint (no-op until a repo key is known). */
  refresh(): Promise<void>;
  /** The terminal's repo changed (cd across a key boundary, §16.3): re-scope and re-pull. */
  onRepoChanged(repoKey: string | null): void;
  /** Starts `repoKey`'s selected flow exactly as a press of Start does; settles once that has finished, and never
   *  rejects. */
  start(repoKey: string): Promise<void>;
  /** Focus the loop read-out if one is shown, returning whether it did (so the root can fall back),
   *  so the root needn't reach into the strip's markup (WCAG 2.4.3). */
  focusLoopReadout(): boolean;
  /** Tear down: unsubscribe the flow:onStateChanged push and clear the host (UI-STANDARDS clean teardown). */
  dispose(): void;
}

/** The strip's deps: the flow IPC seam plus an optional hand-off of the current loop mirror to the
 *  composition root (§24.2.3 T2) — it routes the data to the sibling docked panel without the strip
 *  reaching across organisms. Fired on every render: `null` when the step has no loop mirror.
 *  `onRevealLoop` is omitted: the OS-notification reveal (§24.2.3 T4) is wired at the composition root
 *  on window.flow, not through the strip (interface segregation — the strip never reveals). So are
 *  `appRouteOut` (§27.12c) and `appGateDecision` (§27.9/N5): the loop panel owns those controls, not the strip. */
export type FlowStripDeps = Omit<
  FlowApi,
  | 'onRevealLoop'
  | 'onBootstrapError'
  | 'onAppBootstrapConflict'
  | 'resolveAppBootstrapConflict'
  | 'onAdoptTicketChoice'
  | 'resolveAdoptTicket'
  | 'onEpicPromotionPreview'
  | 'resolveEpicPromotion'
  | 'githubRef'
  | 'openExternal'
  | 'appRouteOut'
  | 'appGateDecision'
  | 'appRequestChanges'
  | 'appRedo'
  | 'appBackToRed'
  | 'armInterrupt'
  | 'setTitle'
  | 'setActiveFlow'
  | 'clearActiveFlow'
  | 'listCatalog'
  | 'rebindHeldRun'
  | 'confirmRunPickup'
> & {
  /** The docked loop panel's element id, injected by the composition root so the read-out's
   *  `aria-controls` is instance-scoped — the organism never bakes in a document-level id
   *  (UI-STANDARDS §2.2 rule 1). Omitted → no aria-controls (aria-expanded still conveys state). */
  loopPanelId?: string;
  onPanelState?: (loop: FlowLoopView | null, title: string, refs?: FlowRefs, tokens?: TokenTableView) => void;
  onView?: (...args: FlowViewArgs) => void;
  /** Required status-bar handoff on structural and passive state updates (§22.3.1 / §24.2.2 S5). */
  onStatusBar(model: StatusBarModel, repoKey: string | null): void;
  /** Visible transition failure seam (§19.1). */
  onError?(reason: string): void;
  /** Hand a step-entry input prompt (§24.2.3 T3) to the composition root, which opens its modal
   *  organism. `submit` records the typed values (provideInput) and re-renders. `null` closes the
   *  modal (no prompt on this view). The strip never reaches across to the modal directly. */
  onPrompt?: (prompt: FlowPrompt | null, stepName: string, submit: (values: Record<string, string>) => void | Promise<unknown>) => void;
  /** Open the destructive Terminate confirmation (#26 AC3/AC4). The composition root surfaces the
   *  repo's current todo count and gates the IPC call; it invokes `confirm` only when the user
   *  confirms. The strip's `confirm` closure then drives `terminate(repoKey)` and repaints. Omitted →
   *  no Terminate control is rendered (the strip never reaches across to the dialog directly). */
  onTerminate?: (repoKey: string, confirm: () => void) => void;
};

const RAIL_STEP_LIST_NAME = 'Flow steps';
const RAIL_RUN_TOTAL_TEST_ID = 'token-run-total';

const DASH: TokenCountValue = { shown: 'dash' };
function railCount(cell: StepTokens | RunTokens | null, counting: boolean): TokenCountValue {
  if (cell === null) return DASH;
  if (cell.state === 'unavailable') return { shown: 'unavailable', counting };
  const total = railTotal(cell.kinds);
  return { shown: 'count', text: abbreviatedTokens(total.n), counting, partly: total.partly, incomplete: 'someStepsUnavailable' in cell && cell.someStepsUnavailable };
}

interface RailCounts {
  steps: Map<number, TokenCount>;
  run: TokenCount;
}

const panelTokens = (state: FlowStateView): TokenTableView | undefined => (state.tokens ? { steps: state.steps, tokens: state.tokens } : undefined);

function showRailCounts(counts: RailCounts, tokens: FlowTokensView): void {
  counts.steps.forEach((count, i) => count.set(railCount(tokens.steps[i] ?? null, tokens.counting === i)));
  counts.run.set(railCount(tokens.run, false));
}

function header(doc: Document, text: string): HTMLElement {
  const sect = doc.createElement('div');
  sect.className = 'sect';
  sect.textContent = text;
  return sect;
}

/** The live-derived status line text, or null when this view shows no derived line (§24.2.2 S5):
 *  it appears only on an in_progress step that has derived counts and is not a loop step. */
function derivedText(state: FlowStateView): string | null {
  if (state.status === 'in_progress' && state.derived && !state.loop) {
    const d = state.derived;
    const activity = d.waiting ? `waiting · ${waitingLabel(d.waiting)}` : d.activity;
    return `${d.todosDone} / ${d.todosTotal} done · ${activity}`;
  }
  return null;
}

/** A signature of everything that fixes the strip's DOM STRUCTURE — deliberately NOT the live values
 *  a passive push patches in place (loop iteration/tone, derived counts/activity). Two views with an
 *  equal signature differ only in those live values, so the existing nodes can be updated without a
 *  teardown — and a teardown is exactly what detaches a focused control, an in-flight click target,
 *  or a confirm dialog's captured opener (§24.2.2 S5). */
function structuralSig(state: FlowStateView, effectiveNotices: string[]): string {
  return JSON.stringify([
    state.status,
    state.installationRetry,
    state.status === 'error' ? state.error ?? '' : '',
    state.steps,
    state.stepRuns,
    state.decisions,
    state.position,
    !!state.loop,
    // The iteration read-out's PRESENCE is structural — absent for a §27 run-less view — so a
    // run-less↔run transition forces a full render rather than a value-only patch of a missing node.
    state.loop ? state.loop.iteration !== undefined : false,
    state.loop?.cost !== undefined,
    // The refs read-out (§24.2.3 T7) renders the actual numbers with no patch handler, so any refs
    // change must force a full render rather than a value-only patch.
    state.refs ?? null,
    derivedText(state) !== null,
    state.tokens !== undefined,
    // Keyed on the EFFECTIVE notices the strip holds, NOT `state.notice`: a passive
    // re-pull whose only delta is the absent transport notice leaves the effective set unchanged, so the
    // signature is unchanged, the held `.flow-notice` node stays, and the notice is not re-announced
    // into the role=status region (WCAG 4.1.3).
    effectiveNotices,
  ]);
}

let costSeq = 0; // UI §2.2 rule 1

/** The compact read-only loop read-out (§24.2.3 T2) shown in the rail: a 3-tone status pill (the
 *  one-word tone, not the unbounded status) + the iteration, framed as a `role=button` that opens
 *  the docked panel (the shell wires the click). The full loop read-out lives in that panel. */
function loopReadout(doc: Document, loop: FlowLoopView, costId: string, controlsId?: string): HTMLElement {
  const stat = doc.createElement('span');
  stat.className = 'stat loopstat';
  stat.setAttribute('role', 'button');
  stat.tabIndex = 0;
  stat.setAttribute('aria-expanded', 'false');
  if (controlsId) stat.setAttribute('aria-controls', controlsId); // instance-scoped; never a baked-in id

  const k = doc.createElement('span');
  k.className = 'k';
  k.textContent = 'Loop';

  const v = doc.createElement('span');
  v.className = 'v';
  const pill = doc.createElement('span');
  pill.className = `spill ${spillTone(loop)}`;
  const dot = doc.createElement('span');
  dot.className = 'pdot';
  const label = doc.createElement('span');
  label.textContent = toneLabel(loop);
  pill.append(dot, label);
  const car = doc.createElement('span');
  car.className = 'car';
  car.setAttribute('aria-hidden', 'true');
  car.textContent = '▸';
  v.append(pill);
  // No iteration read-out when no round has run (a §27 run-less view); absent is not rendered as 0.
  if (loop.iteration !== undefined) {
    const iter = doc.createElement('span');
    iter.className = 'mono loop-iter';
    iter.textContent = `iter ${loop.iteration}`;
    v.append(iter);
  }
  // §27.11
  if (loop.cost !== undefined) {
    const cost = doc.createElement('span');
    cost.className = 'mono loop-cost';
    cost.title = 'Estimated Claude Code cost for this run';
    cost.id = costId;
    cost.textContent = loop.cost;
    // WCAG SC 1.3.1
    cost.setAttribute('aria-label', `cost ${loop.cost}`);
    // WCAG SC 4.1.3
    cost.setAttribute('aria-hidden', 'true');
    stat.setAttribute('aria-describedby', costId);
    v.append(cost);
  }
  v.append(car);

  stat.append(k, v);
  return stat;
}

/** The compact read-out shown on a non-loop step that still has a ticket/PR (§24.2.3 T7): a
 *  `loopstat`-classed `role=button` (so the shell's existing open wiring + aria apply) summarising the
 *  numbers. The full ticket/PR detail lives in the docked panel it opens. */
function refsReadout(doc: Document, refs: FlowRefs, controlsId?: string): HTMLElement {
  const stat = doc.createElement('span');
  stat.className = 'stat loopstat';
  stat.setAttribute('role', 'button');
  stat.tabIndex = 0;
  stat.setAttribute('aria-expanded', 'false');
  if (controlsId) stat.setAttribute('aria-controls', controlsId);

  const k = doc.createElement('span');
  k.className = 'k';
  k.textContent = 'Flow';

  const v = doc.createElement('span');
  v.className = 'v';
  const parts: string[] = [];
  if (refs.ticket !== undefined) parts.push(`#${refs.ticket}`);
  if (refs.pr !== undefined) parts.push(`PR #${refs.pr}`);
  const summary = doc.createElement('span');
  summary.className = 'mono';
  summary.textContent = parts.join(' · ');
  const car = doc.createElement('span');
  car.className = 'car';
  car.setAttribute('aria-hidden', 'true');
  car.textContent = '▸';
  v.append(summary, car);

  stat.append(k, v);
  return stat;
}

export function createFlowStrip(host: HTMLElement, deps: FlowStripDeps): FlowStrip {
  const doc = host.ownerDocument; // build from the host's document so the strip relocates (UI §2.2.1)
  const costId = `flow-loop-cost-${costSeq++}`;
  // WCAG SC 4.1.3: `role=status` is an implicitly atomic live region; the strip patches individual nodes
  // in place, so it must announce only the changed node, not re-read the whole strip on every update.
  host.setAttribute('aria-atomic', 'false');
  let repoKey: string | null = null;
  // The structure last painted; a passive push whose structure matches patches in place (§24.2.2 S5).
  let lastSig: string | null = null;
  let refreshGeneration = 0;
  // AC 5: a transition-supplied notice — and the coordinator's asynchronous §19.3 refusal
  // — is held here rather than in `state.notice`, because the ordinary success push drives a
  // passive `flow:state` re-pull whose view carries no `notice`, which would otherwise wipe the migration
  // line before the operator reads it. Held across passive re-pulls, cleared by the next TRANSITION (or a
  // repo change). A re-pull carrying its OWN notice JOINS it — the two arrive on different responses, so the
  // seam's single-field composition cannot reach them and this is the only place they can both render.
  let heldNotices: string[] = [];
  let railCounts: RailCounts | null = null;

  /** Fold a re-pull's own transport notice into the held set, de-duplicated (a repeated push must not
   *  grow the list or re-announce). */
  const absorbNotice = (notice: string | undefined): void => {
    if (notice && !heldNotices.includes(notice)) heldNotices = [...heldNotices, notice];
  };

  const onActFailed = (e: unknown): void => {
    deps.onError?.(e instanceof Error ? e.message : String(e));
    void refresh();
  };

  const runAct = (act: Act, key: string, step: string): Promise<FlowStateView> =>
    act === 'start'
      ? deps.start(key)
      : act === 'advance'
        ? deps.advance(key, step)
        : act === 'restart'
          ? deps.restart(key)
          : deps.undo(key);

  const controls = createPressGroup();

  const afterTransition = (key: string) => (view: FlowStateView): void => {
    // The cwd may have moved while the transition was in flight; the awaited view belongs to
    // `key`, so drop it rather than repaint the now-current repo (mirrors emitPrompt).
    if (repoKey !== key) return;
    applyTransition(view);
    // Signal the todo overlay to re-pull: its template picker is gated to the active step,
    // which this transition may have changed (decoupled contract, §4.1/§9.1).
    window.dispatchEvent(new CustomEvent(FLOW_CHANGED_EVENT));
  };

  function controlButton(label: string, act: Act, step: string): HTMLButtonElement {
    const button = doc.createElement('button');
    button.className = `flow-${act === 'undo' ? 'undo' : 'control'} pill`;
    button.textContent = label;
    controls.bind(button, () => {
      if (repoKey === null) return;
      const key = repoKey;
      return runAct(act, key, step).then(afterTransition(key)).catch(onActFailed);
    });
    return button;
  }

  function appendHeldNotices(): void {
    for (const text of heldNotices) {
      const notice = doc.createElement('div');
      notice.className = 'flow-notice';
      notice.textContent = text;
      host.append(notice);
    }
  }

  function terminateButton(): HTMLButtonElement {
    const button = doc.createElement('button');
    button.className = 'flow-terminate pill';
    button.textContent = 'Terminate';
    controls.bind(button, () => {
      if (repoKey === null) return;
      const key = repoKey;
      deps.onTerminate?.(key, () => {
        if (repoKey !== key) return;
        controls.run(button, () => deps.terminate(key).then(afterTransition(key)).catch(onActFailed));
      });
    });
    return button;
  }

  function emitView(state: FlowStateView | null): void {
    if (disposed) return;
    try {
      if (state === null || repoKey === null) deps.onView?.(null, null);
      else deps.onView?.(repoKey, state);
    } catch (e: unknown) {
      console.warn('flow strip: a view listener failed', e instanceof Error ? e.message : String(e));
    }
  }

  function render(state: FlowStateView): void {
    lastSig = structuralSig(state, heldNotices); // this paint defines the structure a later passive push compares to
    deps.onStatusBar(deriveStatusBar(state), repoKey);
    emitView(state);
    // Carry focus across the rebuild if the keyboard user was on the Loop read-out, rather than
    // dropping it to <body> (WCAG 2.4.3).
    const keepLoopFocus = doc.activeElement instanceof HTMLElement && doc.activeElement.classList.contains('loopstat') && host.contains(doc.activeElement);
    // WCAG 3.2.5
    const hadFocus = host.contains(doc.activeElement);
    host.replaceChildren();
    railCounts = null;

    if (state.status === 'error') {
      host.append(header(doc, 'Flow'));
      const err = doc.createElement('div');
      err.className = 'flow-error';
      err.textContent = state.error ?? 'flow failed to load';
      host.append(err);
      // §18.7.2 AC6 — a begun run held at the load error still has Terminate as its route back to not_started.
      if (deps.onTerminate && terminateOffered(state)) host.append(terminateButton());
      appendHeldNotices();
      deps.onPanelState?.(null, ''); // no step → the docked panel clears + closes
      return;
    }

    // The header position counts the shown stations, synthetic bookends included (e.g. 1/3 → 3/3 for one real step).
    const railStn = railStations(state);
    host.append(header(doc, headerText(railStn)));

    // The station rail (§24.1). Deliberately deviates from that section's fully-connected mockup to
    // keep the left rail tight.
    const rail = doc.createElement('div');
    rail.className = 'flow vert';
    rail.setAttribute('role', 'list');
    rail.setAttribute('aria-label', RAIL_STEP_LIST_NAME);
    const stepCounts = new Map<number, TokenCount>();
    railStn.forEach((s, i) => {
      const stn = doc.createElement('span');
      stn.setAttribute('role', 'listitem');
      const name = doc.createElement('span');
      name.className = 'nm';
      if ('marker' in s) {
        stn.className = 'stn marker';
        name.textContent = s.marker;
        stn.append(name);
      } else {
        stn.className = `stn ${s.st}`;
        if (s.current) stn.setAttribute('aria-current', 'step');
        const dot = doc.createElement('span');
        dot.className = 'o';
        name.textContent = s.name;
        stn.append(dot, name);
        if (s.tag !== undefined) {
          const tag = doc.createElement('span');
          tag.className = 'tag';
          tag.textContent = s.tag;
          stn.append(tag);
        }
        if (state.tokens && s.step !== undefined) stepCounts.set(s.step, createTokenCount(stn));
      }
      rail.append(stn);
      const next = railStn[i + 1];
      const st = 'st' in s ? s.st : null;
      if (next && (st === 'active' || ('st' in next && next.st === 'active'))) {
        const seg = doc.createElement('span');
        seg.className = st === 'done' ? 'seg' : 'seg future';
        seg.setAttribute('aria-hidden', 'true');
        rail.append(seg);
      }
    });
    host.append(rail);
    if (state.tokens) {
      const total = doc.createElement('div');
      total.className = 'flow-run-total';
      total.dataset.testid = RAIL_RUN_TOTAL_TEST_ID;
      total.setAttribute('aria-live', 'off');
      const label = doc.createElement('span');
      label.className = 'k';
      label.textContent = 'Run total';
      total.append(label, ' ');
      railCounts = { steps: stepCounts, run: createTokenCount(total) };
      showRailCounts(railCounts, state.tokens);
      host.append(total);
    }

    // §24.2.3 T2/T7: the loop read-out (loop steps) else the refs read-out (a ticket/PR on any step).
    if (state.loop) {
      host.append(loopReadout(doc, state.loop, costId, deps.loopPanelId));
    } else if (hasFlowRefs(state.refs)) {
      host.append(refsReadout(doc, state.refs, deps.loopPanelId));
    }
    if ((state.loop || hasFlowRefs(state.refs)) && keepLoopFocus) host.querySelector<HTMLElement>('.loopstat')?.focus();
    deps.onPanelState?.(state.loop ?? null, state.stepName, state.refs, panelTokens(state));

    // Live derived status (§24.2.2 S5): n/m todos done + the §8.3 agent activity, recomputed by main
    // and pushed via flow:onStateChanged.
    const dText = derivedText(state);
    if (dText !== null) {
      const line = doc.createElement('div');
      line.className = 'flow-derived';
      line.textContent = dText;
      host.append(line);
    }

    const control = state.installationRetry ? CONTROL[RETRIED_FROM[state.installationRetry]] : CONTROL[state.status];
    if (!control) return;

    // Undo takes the advance back to in-progress WITHOUT re-running the step's entry actions —
    // distinct from Restart, which re-runs them.
    if (state.status === 'done' && !state.installationRetry) host.append(controlButton('Undo', 'undo', state.stepName));
    host.append(controlButton(state.installationRetry ? `Retry ${control.label}` : control.label, control.act, state.stepName));
    if (state.installationRetry) {
      const cancel = doc.createElement('button');
      cancel.className = 'flow-terminate pill';
      cancel.textContent = 'Cancel';
      controls.bind(cancel, () => {
        if (repoKey === null) return;
        const key = repoKey;
        return deps.terminate(key).then(afterTransition(key)).catch(onActFailed);
      });
      host.append(cancel);
    }

    // Terminate is offered only from in_progress/done (AC1/AC2) and only when the confirmation seam
    // is wired — absent (not in the accessibility tree) otherwise.
    if (deps.onTerminate && terminateOffered(state)) {
      host.append(terminateButton());
    }

    // AC 5: a notice rides a transition response, OR a `state` response when an
    // asynchronous producer (the coordinator's §19.3 refusal) has one pending; the strip holds it across
    // passive re-pulls and clears it at the next transition. Each held notice renders its own line so a
    // migration notice and a later busy-refusal both show (neither drops the other).
    appendHeldNotices();

    // WCAG 2.4.3
    if (hadFocus && !host.contains(doc.activeElement)) {
      host.querySelector<HTMLElement>('.flow-control, .flow-undo, .flow-terminate')?.focus();
    }
  }

  /** Hand a step-entry input prompt (§24.2.3 T3) to the composition root's modal via the contract
   *  seam. The prompt is TRANSITION-driven: only `applyTransition` calls this, never a passive
   *  `state()` re-pull — a flow:onStateChanged refresh must NOT close an open modal. `submit` records
   *  the typed values (provideInput) and re-applies the response. */
  function emitPrompt(state: FlowStateView): void {
    const boundRepo = repoKey; // bind the submit to the repo the prompt was raised for
    const boundStep = state.stepName;
    deps.onPrompt?.(state.prompt ?? null, state.stepName, (values) => {
      // A stale submit (cwd moved while the modal was open) must not land on the now-current repo.
      if (boundRepo === null || repoKey !== boundRepo) return;
      return deps
        .provideInput(boundRepo, boundStep, values)
        .then((view) => {
          // The cwd may also move while provideInput is in flight (mirrors controlButton's guard).
          if (repoKey !== boundRepo) return;
          applyTransition(view);
        })
        .catch(onActFailed);
    });
  }

  /** Repaint from a TRANSITION response and route its one-shot prompt to the modal (open if present,
   *  close if absent). Distinct from a plain render: a `state()` re-pull repaints without touching
   *  the modal. */
  function applyTransition(view: FlowStateView): void {
    // A TRANSITION resets the held notice set to whatever it carries: the prior held
    // notices — a migration line, the coordinator's async refusal — clear here, never on a passive re-pull.
    heldNotices = view.notice ? [view.notice] : [];
    render(view);
    // WCAG 2.4.3
    if (!host.contains(doc.activeElement)) {
      host.querySelector<HTMLElement>('.flow-control, .flow-undo, .flow-terminate')?.focus();
    }
    emitPrompt(view);
  }

  /** Apply a passive push's live-derived change to the existing DOM, leaving every interactive node
   *  attached (§24.2.2 S5). The caller guarantees the structural signature is unchanged, so only the
   *  loop read-out's tone/iteration and the derived n/m line can differ. */
  function patchInPlace(state: FlowStateView): void {
    deps.onStatusBar(deriveStatusBar(state), repoKey);
    emitView(state);
    if (railCounts && state.tokens) showRailCounts(railCounts, state.tokens);
    const dText = derivedText(state);
    if (dText !== null) {
      const line = host.querySelector('.flow-derived');
      if (line) line.textContent = dText;
    }
    if (state.loop) {
      const pill = host.querySelector<HTMLElement>('.loopstat .spill');
      if (pill) {
        pill.className = `spill ${spillTone(state.loop)}`;
        if (pill.lastElementChild) pill.lastElementChild.textContent = toneLabel(state.loop);
      }
      const cost = host.querySelector('.loop-cost');
      if (cost && state.loop.cost !== undefined) {
        cost.textContent = state.loop.cost;
        cost.setAttribute('aria-label', `cost ${state.loop.cost}`);
      }
      const iter = host.querySelector('.loop-iter');
      if (iter && state.loop.iteration !== undefined) iter.textContent = `iter ${state.loop.iteration}`;
    }
    // Keep the docked loop panel live — the same hand-off render() makes (§24.2.3 T2/T7). The refs
    // ride along so a value-only patch never clears the panel's "Working on" section.
    deps.onPanelState?.(state.loop ?? null, state.stepName, state.refs, panelTokens(state));
  }

  async function refresh(): Promise<void> {
    const key = repoKey;
    const generation = ++refreshGeneration;
    if (key === null) {
      host.replaceChildren();
      lastSig = null;
      deps.onStatusBar(IDLE_STATUS_BAR, null);
      emitView(null);
      return;
    }
    // §18.1: keep the last rendered state on a failed pull.
    let view: FlowStateView;
    try {
      view = await deps.state(key);
    } catch {
      return; // keep the last rendered UI
    }
    if (disposed || repoKey !== key || generation !== refreshGeneration) return;
    // A passive re-pull carrying its OWN notice (the coordinator's async §19.3 refusal)
    // joins the held set before the signature is computed, so it forces a render and both lines show; a
    // re-pull with no notice leaves the set unchanged and self-clears nothing.
    absorbNotice(view.notice);
    // A passive push only ever changes live-derived values, so when the structure is unchanged patch
    // in place — a full teardown would detach a focused control, an in-flight click target, or a
    // confirm dialog's captured opener (§24.2.2 S5). Any structural change falls back to a render.
    if (lastSig !== null && host.childElementCount > 0 && structuralSig(view, heldNotices) === lastSig) {
      patchInPlace(view);
    } else {
      render(view);
    }
  }

  // The push path (§24.2.2 S5): main fires flow:onStateChanged when a flow-relevant input changed,
  // so the derived n/m + activity move with no user action.
  let disposed = false;
  // A push already dispatched (or held by a stale ref) must not repaint a disposed strip — guard
  // the handler as well as unsubscribing (UI-STANDARDS clean teardown).
  const unsubscribe = deps.onStateChanged(() => {
    if (disposed) return;
    void refresh();
  });

  return {
    refresh,
    onRepoChanged(key) {
      const changed = repoKey !== key;
      repoKey = key;
      lastSig = null; // force a full structural render for the new repo — never patch across repos
      heldNotices = []; // a notice never survives a repo change (it belongs to the prior repo's step)
      if (changed) {
        host.replaceChildren();
        deps.onStatusBar(IDLE_STATUS_BAR, null);
        deps.onPanelState?.(null, '');
        emitView(null);
      }
      void refresh();
    },
    start: (key) => runAct('start', key, '').then(afterTransition(key)).catch(onActFailed),
    focusLoopReadout() {
      const el = host.querySelector<HTMLElement>('.loopstat');
      el?.focus();
      return el !== null;
    },
    dispose() {
      disposed = true;
      unsubscribe();
      host.replaceChildren();
    },
  };
}
