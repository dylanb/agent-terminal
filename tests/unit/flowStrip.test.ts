// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFlowStrip } from '../../src/renderer/src/flowStrip';
import { assertRendersFromHostDocument } from './relocatable';
import { FLOW_CHANGED_EVENT } from '../../src/renderer/src/paneActions';
import type { AgentState, FlowAutoGateView, FlowDerived, FlowLoopView, FlowStateView, FlowStatus } from '../../src/shared/ipc';
import { IDLE_STATUS_BAR, type StatusBarModel } from '../../src/shared/statusBar';
import type { StepRun } from '../../src/shared/flowBranch';
import type { FlowTokensView } from '../../src/shared/ipc';
import { accessibleTextOf, railCountsIn, railRunTotalIn, railStationIn, railTotalIn } from '../helpers/tokenCountsUi';

// §24.2.2 / §24.2.3 T1 / §22.3 — the flow status strip. It follows the cwd: every window.flow call
// must carry the current repoKey, so a stale-repo response must never repaint the rail (§16.3).

function fakeFlow(initial: FlowStatus = 'not_started') {
  const byKey = new Map<string, FlowStatus>();
  const view = (repoKey: string): FlowStateView => {
    const status = byKey.get(repoKey) ?? initial;
    return { stepName: `${repoKey}-step`, runStarted: 'never-started' as const, steps: [`${repoKey}-step`], stepRuns: ['runs'], decisions: {}, position: 1, total: 1, status };
  };
  return {
    state: vi.fn(async (repoKey: string) => view(repoKey)),
    start: vi.fn(async (repoKey: string) => {
      byKey.set(repoKey, 'in_progress');
      return view(repoKey);
    }),
    advance: vi.fn(async (repoKey: string) => {
      byKey.set(repoKey, 'done');
      return view(repoKey);
    }),
    restart: vi.fn(async (repoKey: string) => {
      byKey.set(repoKey, 'in_progress');
      return view(repoKey);
    }),
    undo: vi.fn(async (repoKey: string) => {
      byKey.set(repoKey, 'in_progress');
      return view(repoKey);
    }),
    terminate: vi.fn(async (repoKey: string) => {
      byKey.set(repoKey, 'not_started');
      return view(repoKey);
    }),
    provideInput: vi.fn(async (repoKey: string) => view(repoKey)),
    onStateChanged: vi.fn((_cb: () => void) => () => {}),
    onStatusBar: vi.fn((_m: StatusBarModel, _k: string | null) => {}),
  };
}

const noopSub = vi.fn((_cb: () => void) => () => {});

let host: HTMLElement;
beforeEach(() => {
  document.body.innerHTML = '<div id="host"></div>';
  host = document.getElementById('host')!;
});
afterEach(() => {
  document.body.innerHTML = '';
});

const sect = () => host.querySelector('.sect')?.textContent ?? '';
const stations = () => [...host.querySelectorAll<HTMLElement>('.flow.vert .stn')];
const stepName = () => stations()[1]?.querySelector('.nm')?.textContent ?? ''; // station 0 is the bookend
const stateOf = (i: number) => {
  const cl = stations()[i].classList;
  return cl.contains('active') ? 'active' : cl.contains('done') ? 'done' : 'todo';
};
const control = () => host.querySelector<HTMLButtonElement>('.flow-control');
const buttonNamed = (name: string): HTMLElement | null =>
  [...host.querySelectorAll<HTMLElement>('button, [role="button"]')].find((b) => b.textContent?.trim() === name) ?? null;
const segs = () => [...host.querySelectorAll<HTMLElement>('.flow.vert .seg')];
// A connector bar touches the current step when the active station is one of its two neighbours in
// the interleaved station/seg column.
const segTouchesActive = (seg: HTMLElement): boolean =>
  [seg.previousElementSibling, seg.nextElementSibling].some(
    (n) => n instanceof HTMLElement && n.classList.contains('stn') && n.classList.contains('active'),
  );

describe('flow status strip (§22.3 / §24.2.2)', () => {
  it('renders nothing until a repo key is known (follows cwd)', async () => {
    const deps = fakeFlow();
    await createFlowStrip(host, deps).refresh();
    expect(host.childElementCount).toBe(0);
    expect(deps.state).not.toHaveBeenCalled();
  });

  it('on the current repo, brackets the step with Not-started / Completed stations + a Start control', async () => {
    const deps = fakeFlow();
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(stations()).toHaveLength(3));
    expect(deps.state).toHaveBeenCalledWith('/repo');
    expect(stepName()).toBe('/repo step');
    expect([stateOf(0), stateOf(1), stateOf(2)]).toEqual(['active', 'todo', 'todo']);
    expect(sect()).toBe('Flow — step 1 / 3'); // synthetic-inclusive: the bookends count toward the total
    expect(control()!.textContent).toBe('Start');
  });

  it('draws connector bars only on the current step (the active station), tightening the rail', async () => {
    const deps = fakeFlow();
    const strip = createFlowStrip(host, deps);
    strip.onRepoChanged('/repo');

    // not_started → active is the "Not started" bookend (first station): one connector below it, none
    // elsewhere in the [active, todo, todo] rail.
    await vi.waitFor(() => expect(stateOf(0)).toBe('active'));
    expect(segs()).toHaveLength(1);
    expect(segs().every(segTouchesActive)).toBe(true);

    // in_progress → the active station is the interior step: connectors above AND below it — both of
    // the rail's two inter-station gaps are drawn.
    (control() as HTMLButtonElement).click();
    await vi.waitFor(() => expect(stateOf(1)).toBe('active'));
    expect(segs()).toHaveLength(2);
    expect(segs().every(segTouchesActive)).toBe(true);

    // done → the active station is the "Completed" bookend (last station): one connector above it.
    (control() as HTMLButtonElement).click();
    await vi.waitFor(() => expect(stateOf(2)).toBe('active'));
    expect(segs()).toHaveLength(1);
    expect(segs().every(segTouchesActive)).toBe(true);
  });

  it('discards a late refresh from the prior repo after the new repo has rendered', async () => {
    let resolveA: (view: FlowStateView) => void = () => {};
    let resolveB: (view: FlowStateView) => void = () => {};
    const onStatusBar = vi.fn();
    const deps = {
      ...fakeFlow(),
      state: vi.fn((repoKey: string) => new Promise<FlowStateView>((resolve) => {
        if (repoKey === '/repoA') resolveA = resolve;
        else resolveB = resolve;
      })),
      onStatusBar,
    };
    const strip = createFlowStrip(host, deps);
    strip.onRepoChanged('/repoA');
    await vi.waitFor(() => expect(deps.state).toHaveBeenCalledWith('/repoA'));
    strip.onRepoChanged('/repoB');
    await vi.waitFor(() => expect(deps.state).toHaveBeenCalledWith('/repoB'));

    resolveB({ stepName: 'Repo B', runStarted: 'never-started' as const, steps: ['Repo B'], stepRuns: ['runs'], decisions: {}, position: 1, total: 1, status: 'not_started', userTitle: 'B' });
    await vi.waitFor(() => expect(stepName()).toBe('Repo B'));
    resolveA({ stepName: 'Repo A', runStarted: 'never-started' as const, steps: ['Repo A'], stepRuns: ['runs'], decisions: {}, position: 1, total: 1, status: 'not_started', userTitle: 'A' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(stepName()).toBe('Repo B');
    expect(onStatusBar.mock.calls.at(-1)?.[1]).toBe('/repoB');
    expect(onStatusBar.mock.calls.at(-1)?.[0].title).toEqual({ kind: 'user', text: 'B' });
  });

  it('does not repaint a disposed strip when an in-flight refresh resolves after teardown', async () => {
    let resolve: (view: FlowStateView) => void = () => {};
    const deps = { ...fakeFlow(), state: vi.fn(() => new Promise<FlowStateView>((r) => (resolve = r))) };
    const strip = createFlowStrip(host, deps);
    strip.onRepoChanged('/repo');
    await vi.waitFor(() => expect(deps.state).toHaveBeenCalledWith('/repo'));
    strip.dispose();
    resolve({ stepName: 'Late', runStarted: 'never-started' as const, steps: ['Late'], stepRuns: ['runs'], decisions: {}, position: 1, total: 1, status: 'not_started' });
    await new Promise((r) => setTimeout(r, 0));
    expect(host.childElementCount).toBe(0);
  });

  it('removes repo A controls while a repo B pull is pending and leaves them removed if it rejects', async () => {
    const onStatusBar = vi.fn();
    const onPanelState = vi.fn();
    const deps = {
      ...fakeFlow(),
      state: vi.fn((repoKey: string) =>
        repoKey === '/repoA'
          ? Promise.resolve({ stepName: 'Repo A', runStarted: 'never-started' as const, steps: ['Repo A'], stepRuns: ['runs' as const], decisions: {}, position: 1, total: 1, status: 'not_started' as FlowStatus })
          : Promise.reject(new Error('repo B unavailable')),
      ),
      onStatusBar,
      onPanelState,
    };
    const strip = createFlowStrip(host, deps);
    strip.onRepoChanged('/repoA');
    await vi.waitFor(() => expect(stepName()).toBe('Repo A'));

    strip.onRepoChanged('/repoB');
    expect(host.childElementCount).toBe(0);
    expect(onStatusBar).toHaveBeenLastCalledWith(IDLE_STATUS_BAR, null);
    expect(onPanelState).toHaveBeenLastCalledWith(null, '');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.childElementCount).toBe(0);
  });

  // §22.3.1 — what the engine is doing shows in the status bar, and ONLY there. The rail keeps the loop
  // read-out (tone pill, iteration, cost) and no busy signal of its own: one busy surface, one place.
  it('renders no activity line — the status bar is the only busy surface', async () => {
    const deps = {
      ...fakeFlow('in_progress'),
      state: vi.fn(async () => ({
        stepName: 'plan', runStarted: 'never-started' as const,
        steps: ['plan'],
        stepRuns: ['runs' as const],
        decisions: {},
        position: 1,
        total: 1,
        status: 'in_progress' as FlowStatus,
        loopActivity: { phrase: 'Bootstrapping #40' },
      })),
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()).not.toBeNull());
    expect(host.querySelector('.flow-activity')).toBeNull();
    expect(host.querySelector('.spin')).toBeNull();
    expect(host.textContent).not.toContain('Bootstrapping #40');
  });

  it('hands the status-bar model to the composition root, so the bar can show the engine activity', async () => {
    const onStatusBar = vi.fn();
    const deps = {
      ...fakeFlow('in_progress'),
      state: vi.fn(async () => ({
        stepName: 'plan', runStarted: 'never-started' as const,
        steps: ['plan'],
        stepRuns: ['runs' as const],
        decisions: {},
        position: 1,
        total: 1,
        status: 'in_progress' as FlowStatus,
        refs: { pr: 57 },
        loopActivity: { phrase: 'Bootstrapping #40' },
      })),
      onStatusBar,
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(onStatusBar).toHaveBeenCalled());
    expect(onStatusBar.mock.calls.at(-1)![0]).toEqual({
      title: { kind: 'pr', number: 57 },
      activity: { phrase: 'Bootstrapping #40' },
      alert: null,
    });
    expect(onStatusBar.mock.calls.at(-1)![1]).toBe('/repo'); // the bar acts on the repo the model came from
  });

  it('gives the bar back its empty state when the terminal leaves every repo', async () => {
    // Without this the bar would go on showing the title, activity and alert of a repo the user has left.
    const onStatusBar = vi.fn();
    const strip = createFlowStrip(host, { ...fakeFlow('in_progress'), onStatusBar });
    strip.onRepoChanged('/repo');
    await vi.waitFor(() => expect(onStatusBar).toHaveBeenCalled());
    onStatusBar.mockClear();
    strip.onRepoChanged(null);
    expect(onStatusBar).toHaveBeenCalledWith(IDLE_STATUS_BAR, null);
  });

  it('hands every view it receives to onView, tagged with the repo it came from (A3 T8b fan-out)', async () => {
    const onView = vi.fn();
    const strip = createFlowStrip(host, { ...fakeFlow('not_started'), onView });
    strip.onRepoChanged('/repo');
    await vi.waitFor(() => expect(onView).toHaveBeenCalledWith('/repo', expect.objectContaining({ stepName: '/repo-step' })));
  });

  it('a throwing onView listener never stops the strip painting or pushing the status bar', async () => {
    const onStatusBar = vi.fn();
    const onView = vi.fn(() => {
      throw new Error('picker broke');
    });
    const strip = createFlowStrip(host, { ...fakeFlow('not_started'), onView, onStatusBar });
    strip.onRepoChanged('/repo');
    await vi.waitFor(() => expect(onView).toHaveBeenCalled());
    await vi.waitFor(() => expect(host.textContent).toContain('/repo step'));
    expect(onStatusBar).toHaveBeenCalledWith(expect.anything(), '/repo');
    await strip.refresh();
    expect(host.textContent).toContain('/repo step');
  });

  it('tells onView (null, null) when it goes idle: leaving a repo, and a refresh with no repo', async () => {
    const onView = vi.fn();
    const strip = createFlowStrip(host, { ...fakeFlow('not_started'), onView });
    strip.onRepoChanged('/a');
    await vi.waitFor(() => expect(onView).toHaveBeenCalledWith('/a', expect.anything()));

    onView.mockClear();
    strip.onRepoChanged('/b');
    expect(onView.mock.calls[0]).toEqual([null, null]);
    await vi.waitFor(() => expect(onView).toHaveBeenLastCalledWith('/b', expect.anything()));

    onView.mockClear();
    strip.onRepoChanged(null);
    expect(onView).toHaveBeenCalledWith(null, null);

    onView.mockClear();
    await strip.refresh();
    expect(onView.mock.calls).toEqual([[null, null]]);
  });

  it('never hands onView a late view for a repo it has left, nor any view after dispose', async () => {
    // The picker trusts onView's repoKey as the worktree a pick writes to, so a stale view would aim the write
    // at the repo the terminal already left.
    const onView = vi.fn();
    const pending = new Map<string, (v: FlowStateView) => void>();
    const viewOf = (repoKey: string): FlowStateView => ({
      stepName: `${repoKey}-step`, steps: [`${repoKey}-step`], stepRuns: ['runs'], decisions: {}, position: 1, total: 1, status: 'not_started', runStarted: 'never-started',
    });
    const deps = {
      ...fakeFlow('not_started'),
      state: vi.fn((repoKey: string) => new Promise<FlowStateView>((res) => pending.set(repoKey, res))),
      onView,
    };
    const strip = createFlowStrip(host, deps);
    strip.onRepoChanged('/a');
    strip.onRepoChanged('/b');
    pending.get('/b')!(viewOf('/b'));
    await vi.waitFor(() => expect(onView).toHaveBeenLastCalledWith('/b', expect.objectContaining({ stepName: '/b-step' })));

    pending.get('/a')?.(viewOf('/a'));
    await new Promise((r) => setTimeout(r, 0));
    expect(onView.mock.calls.filter((c) => c[0] === '/a')).toEqual([]);
    expect(onView).toHaveBeenLastCalledWith('/b', expect.anything());

    onView.mockClear();
    void strip.refresh();
    strip.dispose();
    pending.get('/b')?.(viewOf('/b'));
    await new Promise((r) => setTimeout(r, 0));
    expect(onView.mock.calls.filter((c) => c[0] !== null)).toEqual([]);
  });

  it('hands a transition result to onView (Start)', async () => {
    const onView = vi.fn();
    createFlowStrip(host, { ...fakeFlow('not_started'), onView }).onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Start'));
    control()!.click();
    await vi.waitFor(() => expect(onView).toHaveBeenLastCalledWith('/repo', expect.objectContaining({ status: 'in_progress' })));
  });

  it('hands a transition result to onView (Terminate)', async () => {
    const onView = vi.fn();
    const onTerminate = vi.fn((_repoKey: string, confirm: () => void) => confirm());
    createFlowStrip(host, { ...fakeFlow('in_progress'), onView, onTerminate }).onRepoChanged('/repo');
    await vi.waitFor(() => expect(host.querySelector('.flow-terminate')).not.toBeNull());
    host.querySelector<HTMLButtonElement>('.flow-terminate')!.click();
    await vi.waitFor(() => expect(onView).toHaveBeenLastCalledWith('/repo', expect.objectContaining({ status: 'not_started' })));
  });

  it('hands a re-pulled view to onView when only its startedness changed', async () => {
    const onView = vi.fn();
    let runStarted: FlowStateView['runStarted'] = 'never-started';
    let fire: () => void = () => {};
    const deps = {
      ...fakeFlow('not_started'),
      state: vi.fn(async (): Promise<FlowStateView> => ({ stepName: 's', steps: ['s'], stepRuns: ['runs'], decisions: {}, position: 1, total: 1, status: 'not_started', runStarted })),
      onStateChanged: vi.fn((cb: () => void) => {
        fire = cb;
        return () => {};
      }),
      onView,
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(onView).toHaveBeenLastCalledWith('/repo', expect.objectContaining({ runStarted: 'never-started' })));

    runStarted = 'started';
    fire();

    await vi.waitFor(() => expect(onView).toHaveBeenLastCalledWith('/repo', expect.objectContaining({ runStarted: 'started' })));
  });

  // WCAG 2.1 SC 4.1.3. The host is `role=status`, which is an implicitly ATOMIC live region — a partial
  // text patch would still re-announce the WHOLE strip. The strip patches individual nodes (status,
  // iteration, cost, phrase), so it must mark its own host non-atomic or the patch buys nothing.
  it('marks its live-region host non-atomic so partial updates announce only what changed', () => {
    const strip = createFlowStrip(host, fakeFlow('in_progress'));
    strip.onRepoChanged('/repo');
    expect(host.getAttribute('aria-atomic')).toBe('false');
  });

  // A phrase moving 'Bootstrapping #12' -> 'Bootstrapping #13' arrives on a PASSIVE push, which the strip
  // answers by patching in place. The status bar must still be handed the new phrase — otherwise the one
  // surface that shows what the engine is doing freezes on the first phrase of the run.
  it('keeps the status bar live across a passive push that patches the strip in place', async () => {
    let phrase = 'Bootstrapping #12';
    let fire = (): void => {};
    const onStatusBar = vi.fn();
    const deps = {
      ...fakeFlow('in_progress'),
      state: vi.fn(async () => ({
        stepName: 'plan', runStarted: 'never-started' as const,
        steps: ['plan'],
        stepRuns: ['runs' as const],
        decisions: {},
        position: 1,
        total: 1,
        status: 'in_progress' as FlowStatus,
        loopActivity: { phrase },
      })),
      onStateChanged: vi.fn((cb: () => void) => {
        fire = cb;
        return () => {};
      }),
      onStatusBar,
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(onStatusBar).toHaveBeenCalled());
    const stationBefore = host.querySelector('.stn')!;

    phrase = 'Bootstrapping #13';
    fire();

    await vi.waitFor(() =>
      expect(onStatusBar.mock.calls.at(-1)![0].activity).toEqual({ phrase: 'Bootstrapping #13' }),
    );
    expect(host.querySelector('.stn')).toBe(stationBefore); // the strip itself was patched, not rebuilt
  });

  it('reports no activity to the status bar when the engine is idle', async () => {
    const onStatusBar = vi.fn();
    createFlowStrip(host, { ...fakeFlow('in_progress'), onStatusBar }).onRepoChanged('/repo');
    await vi.waitFor(() => expect(onStatusBar).toHaveBeenCalled());
    expect(onStatusBar.mock.calls.at(-1)![0].activity).toBeNull();
  });

  it('re-pulls and re-renders for the new repo when the cwd changes', async () => {
    const deps = fakeFlow();
    const strip = createFlowStrip(host, deps);
    strip.onRepoChanged('/a');
    await vi.waitFor(() => expect(stepName()).toBe('/a step'));
    strip.onRepoChanged('/b');
    await vi.waitFor(() => expect(stepName()).toBe('/b step'));
    expect(deps.state).toHaveBeenCalledWith('/b');
  });

  it('Start invokes start() for the current repo and moves the step to active', async () => {
    const deps = fakeFlow();
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Start'));
    control()!.click();
    await vi.waitFor(() => expect(stateOf(1)).toBe('active'));
    expect(deps.start).toHaveBeenCalledWith('/repo');
    expect(control()!.textContent).toBe('Advance');
  });

  it('surfaces a transition write-failure instead of silently swallowing it', async () => {
    // persist() now THROWS when the write cannot land (a symlinked .agent-terminal), so a transition
    // that used to silently no-op now rejects. The user must be told, not left clicking Start into the
    // void with no recovery (CLAUDE.md — never silently swallow an unrecoverable error).
    const onError = vi.fn();
    const deps = { ...fakeFlow(), start: vi.fn(async () => { throw new Error('cannot write .agent-terminal/flow-state.yaml'); }), onError };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Start'));
    control()!.click();
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(String(onError.mock.calls[0][0])).toContain('cannot write');
  });

  it('Advance completes the flow (Completed active) and shows Restart, scoped to the repo and the step it showed (#137 S2)', async () => {
    const deps = fakeFlow('in_progress');
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Advance'));
    control()!.click();
    await vi.waitFor(() => expect(stateOf(2)).toBe('active'));
    expect(deps.advance).toHaveBeenCalledWith('/repo', '/repo-step');
    expect(control()!.textContent).toBe('Restart');
  });

  it('Restart from done re-runs the step for the repo', async () => {
    const deps = fakeFlow('done');
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Restart'));
    control()!.click();
    await vi.waitFor(() => expect(stateOf(1)).toBe('active'));
    expect(deps.restart).toHaveBeenCalledWith('/repo');
    expect(control()!.textContent).toBe('Advance');
  });

  it('done offers an Undo (revert the advance) alongside Restart; Undo returns to in-progress', async () => {
    const deps = fakeFlow('done');
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Restart'));
    const undo = host.querySelector<HTMLButtonElement>('.flow-undo');
    expect(undo).not.toBeNull(); // every completed (manual-advanced) step can be undone
    expect(undo!.textContent).toBe('Undo');

    undo!.click();
    await vi.waitFor(() => expect(stateOf(1)).toBe('active'));
    expect(deps.undo).toHaveBeenCalledWith('/repo');
    expect(deps.restart).not.toHaveBeenCalled();
    expect(host.querySelector('.flow-undo')).toBeNull();
  });

  it('shows no Undo outside the done state', async () => {
    const deps = fakeFlow('in_progress');
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Advance'));
    expect(host.querySelector('.flow-undo')).toBeNull();
  });

  const inProgress = (notice?: string): FlowStateView => ({
    stepName: '/repo-step', runStarted: 'never-started' as const,
    steps: ['/repo-step'],
    stepRuns: ['runs'],
    decisions: {},
    position: 1,
    total: 1,
    status: 'in_progress',
    ...(notice ? { notice } : {}),
  });

  it('holds a transition notice across a passive re-pull, clearing it only on the NEXT transition (AC5)', async () => {
    // AC 5's migration notice arrives on the transition that enters the step; the ordinary success push
    // then drives a passive state re-pull carrying NO notice. Under the pre-sweep one-shot rule that
    // re-pull erased it before the operator could read it . The strip
    // now holds it across passive re-pulls and drops it only on the next transition.
    const deps = {
      state: vi.fn(async (): Promise<FlowStateView> => inProgress()), // passive pulls carry no notice
      start: vi.fn(),
      advance: vi.fn(async (): Promise<FlowStateView> => inProgress()), // the clearing transition
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: noopSub,
    };
    deps.advance.mockResolvedValueOnce(inProgress('migrated: retired-schema customizations were not carried across'));
    const strip = createFlowStrip(host, deps);
    strip.onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Advance'));

    control()!.click(); // transition #1 raises the migration notice
    await vi.waitFor(() => expect(host.querySelector('.flow-notice')?.textContent).toContain('migrated'));
    const noticeNode = host.querySelector('.flow-notice'); // the node the transition created

    await strip.refresh(); // passive re-pull, state() carries no notice → HELD, not erased
    // WCAG 4.1.3: HELD means the SAME node survives — a re-created node in the
    // role=status region would re-announce the unchanged notice to assistive tech. Identity, not presence.
    expect(host.querySelector('.flow-notice')).toBe(noticeNode);

    control()!.click(); // transition #2 carries no notice → clears the held line
    await vi.waitFor(() => expect(host.querySelector('.flow-notice')).toBeNull());
  });

  it('joins a passive re-pull\'s own notice to the held transition notice — both render (AC5+AC10)', async () => {
    // The migration notice rides the transition; the coordinator's asynchronous §19.3 refusal
    // arrives on a LATER passive state push. They are on different responses, so the seam cannot join
    // them — the strip must, and neither may drop the other.
    const deps = {
      state: vi.fn(async (): Promise<FlowStateView> => inProgress()),
      start: vi.fn(),
      advance: vi.fn(async (): Promise<FlowStateView> => inProgress('migrated: retired-schema customizations were not carried across')),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: noopSub,
    };
    const strip = createFlowStrip(host, deps);
    strip.onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Advance'));
    control()!.click(); // transition raises the migration notice
    await vi.waitFor(() => expect(host.querySelector('.flow-notice')?.textContent).toContain('migrated'));

    // A later passive push carries the coordinator's own busy-shell refusal.
    deps.state.mockResolvedValueOnce(inProgress('agent is busy — wait or interrupt, then retry'));
    await strip.refresh();

    const notices = [...host.querySelectorAll('.flow-notice')].map((n) => n.textContent).join(' | ');
    expect(notices).toContain('migrated');
    expect(notices).toContain('agent is busy');
  });

  it('clears the held notice on a repo change — it belongs to the prior repo\'s step', async () => {
    const deps = {
      state: vi.fn(async (): Promise<FlowStateView> => inProgress()),
      start: vi.fn(),
      advance: vi.fn(async (): Promise<FlowStateView> => inProgress('migrated: retired-schema customizations were not carried across')),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: noopSub,
    };
    const strip = createFlowStrip(host, deps);
    strip.onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Advance'));
    control()!.click();
    await vi.waitFor(() => expect(host.querySelector('.flow-notice')).not.toBeNull());

    strip.onRepoChanged('/other-repo');
    await vi.waitFor(() => expect(host.querySelector('.flow-notice')).toBeNull());
  });

  it('carries no template picker — that moved to the todo overlay (§4.1/§9.1)', async () => {
    const deps = fakeFlow('in_progress');
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Advance'));
    expect(host.querySelector('.flow-template-pick')).toBeNull();
    expect(host.querySelector('.flow-template-add')).toBeNull();
  });

  it('signals flow-changed after a transition so the todo overlay re-pulls its picker (§4.1)', async () => {
    const fired = vi.fn();
    window.addEventListener(FLOW_CHANGED_EVENT, fired);
    createFlowStrip(host, fakeFlow()).onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Start'));
    control()!.click(); // Start → in_progress
    await vi.waitFor(() => expect(control()!.textContent).toBe('Advance'));
    await vi.waitFor(() => expect(fired).toHaveBeenCalled());
    window.removeEventListener(FLOW_CHANGED_EVENT, fired);
  });

  it('renders the derived n/m done + agent activity while in_progress (§24.2.2 S5)', async () => {
    const deps = {
      state: vi.fn(
        async (): Promise<FlowStateView> => ({
          stepName: '/repo-step', runStarted: 'never-started' as const,
          steps: ['/repo-step'],
          stepRuns: ['runs'],
          decisions: {},
          position: 1,
          total: 1,
          status: 'in_progress',
          derived: { activity: 'active', waiting: null, todosDone: 2, todosTotal: 5, ready: false },
        }),
      ),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: noopSub,
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(host.querySelector('.flow-derived')).not.toBeNull());
    const text = host.querySelector<HTMLElement>('.flow-derived')!.textContent ?? '';
    expect(text).toContain('2 / 5');
    expect(text.toLowerCase()).toContain('active');
  });

  describe('the derived line while Waiting (#319 AC11)', () => {
    const waitingView = (derived: FlowDerived): FlowStateView => ({
      stepName: '/repo-step', runStarted: 'never-started' as const, steps: ['/repo-step'], stepRuns: ['runs'], decisions: {}, position: 1, total: 1, status: 'in_progress', derived,
    });
    const stripOver = (read: () => FlowStateView, at: HTMLElement) => {
      let fire = (): void => {};
      const deps = {
        state: vi.fn(async () => read()), start: vi.fn(), advance: vi.fn(), restart: vi.fn(), undo: vi.fn(), terminate: vi.fn(),
        provideInput: vi.fn(), onStatusBar: vi.fn(),
        onStateChanged: vi.fn((cb: () => void) => {
          fire = cb;
          return () => {};
        }),
      };
      createFlowStrip(at, deps).onRepoChanged('/repo');
      return () => fire();
    };
    const derivedLine = (at: HTMLElement): string | null => at.querySelector<HTMLElement>('.flow-derived')?.textContent ?? null;
    const shownAlone = async (derived: FlowDerived): Promise<string | null> => {
      const fresh = document.createElement('div');
      document.body.append(fresh);
      stripOver(() => waitingView(derived), fresh);
      await vi.waitFor(() => expect(derivedLine(fresh)).toContain(`${derived.todosDone} / ${derived.todosTotal}`));
      return derivedLine(fresh);
    };
    const WAITING = { program: 'MainThread', others: 1 };

    it('reads Waiting with the label in its own case when the first view is already Waiting', async () => {
      stripOver(() => waitingView({ activity: 'quiet', waiting: WAITING, todosDone: 2, todosTotal: 5, ready: false }), host);
      await vi.waitFor(() => expect(derivedLine(host)).toContain('2 / 5'));
      expect(derivedLine(host)).toMatch(/\b(?:waiting|Waiting|WAITING)\b.*\bMainThread \+1\b/);
    });

    it('reads Waiting when a push brings it, then shows the quiet display it showed before #319 once Waiting ends', async () => {
      let derived: FlowDerived = { activity: 'quiet', waiting: null, todosDone: 0, todosTotal: 4, ready: false };
      const push = stripOver(() => waitingView(derived), host);
      await vi.waitFor(() => expect(derivedLine(host)).toContain('0 / 4'));

      derived = { activity: 'quiet', waiting: WAITING, todosDone: 1, todosTotal: 4, ready: false };
      push();
      await vi.waitFor(() => expect(derivedLine(host)).toContain('1 / 4'));
      const whileWaiting = derivedLine(host);

      derived = { activity: 'quiet', waiting: null, todosDone: 3, todosTotal: 4, ready: false };
      push();
      await vi.waitFor(() => expect(derivedLine(host)).toContain('3 / 4'));
      const afterWaiting = derivedLine(host);

      expect({ whileWaiting, afterWaiting }).toEqual({
        whileWaiting: expect.stringMatching(/\b(?:waiting|Waiting|WAITING)\b.*\bMainThread \+1\b/),
        afterWaiting: await shownAlone(derived),
      });
    });
  });

  it('re-pulls flow:state when main emits flow:onStateChanged — the push path (§24.2.2 S5)', async () => {
    let fire = (): void => {};
    let done = 0;
    const deps = {
      state: vi.fn(
        async (): Promise<FlowStateView> => ({
          stepName: '/repo-step', runStarted: 'never-started' as const,
          steps: ['/repo-step'],
          stepRuns: ['runs'],
          decisions: {},
          position: 1,
          total: 1,
          status: 'in_progress',
          derived: { activity: 'quiet', waiting: null, todosDone: done, todosTotal: 3, ready: false },
        }),
      ),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: vi.fn((cb: () => void) => {
        fire = cb;
        return () => {};
      }),
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(host.querySelector('.flow-derived')!.textContent).toContain('0 / 3'));

    done = 2;
    fire(); // main pushed a change — the strip re-pulls with NO user action and NO manual refresh
    await vi.waitFor(() => expect(host.querySelector('.flow-derived')!.textContent).toContain('2 / 3'));
    expect(deps.state.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('brackets N real steps with the Not-started / Completed bookends, lit by position/status (§24.2.3 T1)', async () => {
    const deps = {
      state: vi.fn(
        async (): Promise<FlowStateView> => ({
          stepName: 'plan', runStarted: 'never-started' as const,
          steps: ['groom', 'plan', 'implement'],
          stepRuns: ['runs', 'runs', 'runs'],
          decisions: {},
          position: 2,
          total: 3,
          status: 'in_progress',
        }),
      ),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: noopSub,
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(stations()).toHaveLength(5));
    expect(stations().map((s) => s.querySelector('.nm')?.textContent)).toEqual([
      'Not started',
      'Groom',
      'Plan',
      'Implement',
      'Completed',
    ]);
    expect([stateOf(0), stateOf(1), stateOf(2), stateOf(3), stateOf(4)]).toEqual([
      'done',
      'done',
      'active',
      'todo',
      'todo',
    ]);
    expect(sect()).toBe('Flow — step 3 / 5'); // synthetic-inclusive: the bookends count toward the total
    expect(control()!.textContent).toBe('Advance');
  });

  it('renders the compact Loop read-out (tone label + iteration) that opens the docked panel (§24.2.3 T2)', async () => {
    const deps = {
      state: vi.fn(
        async (): Promise<FlowStateView> => ({
          stepName: 'build', runStarted: 'never-started' as const,
          steps: ['groom', 'build'],
          stepRuns: ['runs', 'runs'],
          decisions: {},
          position: 2,
          total: 2,
          status: 'in_progress',
          loop: { status: 'awaiting-human-pr-approval', iteration: 9, pr: 179, branch: 'agent-loop/issue-176', ready: false },
        }),
      ),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: noopSub,
      loopPanelId: 'loop-panel',
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(host.querySelector('.loopstat')).not.toBeNull());
    const readout = host.querySelector<HTMLElement>('.loopstat')!;
    expect(readout.getAttribute('role')).toBe('button');
    expect(readout.getAttribute('aria-controls')).toBe('loop-panel'); // the injected id, never hard-coded (UI-STANDARDS §2.2 rule 1)
    const pill = readout.querySelector<HTMLElement>('.spill')!;
    expect(pill.classList.contains('await')).toBe(true);
    expect(pill.textContent).toContain('awaiting');
    expect(readout.textContent).toContain('iter 9');
    // The exact status/pr/branch live in the docked panel, not the compact read-out.
    expect(readout.textContent).not.toContain('#179');
  });

  it('omits the iteration read-out when no round has run (a §27 run-less view, absent iteration)', async () => {
    const runLess: FlowStateView = {
      stepName: 'plan', runStarted: 'never-started' as const,
      steps: ['plan'],
      stepRuns: ['runs'],
      decisions: {},
      position: 1,
      total: 1,
      status: 'in_progress',
      loop: { status: 'not-started', pr: null, branch: null, ready: false, actionable: false, gateOptions: ['approve'] },
    };
    const deps = {
      state: vi.fn(async (): Promise<FlowStateView> => runLess),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: noopSub,
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(host.querySelector('.loopstat')).not.toBeNull());
    const readout = host.querySelector<HTMLElement>('.loopstat')!;
    expect(readout.textContent).not.toContain('iter');
    expect(host.querySelector('.loop-iter')).toBeNull();
  });

  it('omits the cost before the first sample', async () => {
    const deps = {
      state: vi.fn(
        async (): Promise<FlowStateView> => ({
          stepName: 'build', runStarted: 'never-started' as const,
          steps: ['build'],
          stepRuns: ['runs'],
          decisions: {},
          position: 1,
          total: 1,
          status: 'in_progress' as FlowStatus,
          loop: { status: 'impl-review', iteration: 3, pr: 12, branch: 'agent-loop/x', ready: false },
        }),
      ),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: noopSub,
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(host.querySelector('.loopstat')).not.toBeNull());
    expect(host.querySelector('.loop-cost')).toBeNull();
    expect(host.querySelector<HTMLElement>('.loopstat')!.textContent).not.toMatch(/\$\s*\d/);
  });

  it('renders a §27 whole-run total with its accessible name and never NaN, with no round on the view', async () => {
    const appView: FlowStateView = {
      stepName: 'plan',
      steps: ['plan'],
      stepRuns: ['runs'], decisions: {}, runStarted: 'started',
      position: 1,
      total: 1,
      status: 'in_progress',
      loop: { status: 'working', pr: null, branch: null, ready: false, humanNeeded: false, cost: '$4.50 +unknown' },
    };
    const deps = {
      state: vi.fn(async (): Promise<FlowStateView> => appView),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: noopSub,
    };
    createFlowStrip(host, deps).onRepoChanged('/repo-v2');
    await vi.waitFor(() => expect(host.querySelector('.loop-cost')).not.toBeNull());
    const cost = host.querySelector<HTMLElement>('.loop-cost')!;
    expect(cost.textContent).toBe('$4.50 +unknown');
    expect(cost.textContent).not.toContain('NaN');
    expect(cost.getAttribute('aria-label')).toBe('cost $4.50 +unknown');
    expect(host.querySelector('.loop-iter')).toBeNull();
  });

  // WCAG SC 4.1.3 / SC 1.3.1 — a §27 run's total is re-metered on a timer for the whole run and the strip
  // host is a polite live region, so leaving the figure inside it narrates a new dollar amount every couple
  // of seconds. Silencing the figure node alone does not stop it: the figure is also part of the enclosing
  // read-out's name-from-content, and a live change resolves against the nearest live region of the node
  // that CHANGED. The figure leaves the tree and rides the read-out's DESCRIPTION instead, so it is still
  // conveyed on focus and on demand with nothing announced on a tick.
  it("keeps the §27 cost figure out of the read-out's name, carrying it as the read-out's description", async () => {
    let view: FlowStateView = {
      stepName: 'plan',
      steps: ['plan'],
      stepRuns: ['runs'], decisions: {}, runStarted: 'started',
      position: 1,
      total: 1,
      status: 'in_progress',
      loop: { status: 'working', pr: null, branch: null, ready: false, humanNeeded: false, cost: '$4.50' },
    };
    let fire = (): void => {};
    const deps = {
      state: vi.fn(async (): Promise<FlowStateView> => view),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: (cb: () => void) => {
        fire = cb;
        return () => {};
      },
    };
    createFlowStrip(host, deps).onRepoChanged('/repo-live');
    await vi.waitFor(() => expect(host.querySelector('.loop-cost')).not.toBeNull());
    const cost = (): HTMLElement => host.querySelector<HTMLElement>('.loop-cost')!;
    const readout = (): HTMLElement => host.querySelector<HTMLElement>('.loopstat')!;
    expect(cost().getAttribute('aria-hidden')).toBe('true');
    expect(cost().id).not.toBe('');
    expect(readout().getAttribute('aria-describedby')).toBe(cost().id);
    expect(readout().textContent).toContain('$4.50');
    const focused = readout();
    focused.focus();

    view = { ...view, loop: { ...view.loop!, cost: '$6.00' } };
    fire();
    await vi.waitFor(() => expect(cost().textContent).toBe('$6.00'));
    expect(cost().getAttribute('aria-hidden')).toBe('true');
    expect(cost().getAttribute('aria-label')).toBe('cost $6.00');
    expect(readout().getAttribute('aria-describedby')).toBe(cost().id);
    expect(document.activeElement).toBe(focused);

    view = { ...view, loop: { ...view.loop!, cost: undefined } };
    fire();
    await vi.waitFor(() => expect(host.querySelector('.loop-cost')).toBeNull());
    expect(readout().hasAttribute('aria-describedby')).toBe(false);
    expect(document.activeElement).toBe(readout());
  });

  // UI-STANDARDS §2.2 rule 1 — the id the read-out points `aria-describedby` at is minted per instance, so
  // two strips in one document never share it. A baked-in id makes strip B's read-out describe strip A's
  // cost node, reporting the wrong repo's dollars to anyone who focuses it.
  it("two strips in one document get DIFFERENT cost ids, each read-out described by its own host's figure", async () => {
    const viewOf = (cost: string): FlowStateView => ({
      stepName: 'plan',
      steps: ['plan'],
      stepRuns: ['runs'], decisions: {}, runStarted: 'started',
      position: 1,
      total: 1,
      status: 'in_progress',
      loop: { status: 'working', pr: null, branch: null, ready: false, humanNeeded: false, cost },
    });
    const mount = (id: string, cost: string): HTMLElement => {
      const el = document.createElement('div');
      el.id = id;
      document.body.append(el);
      createFlowStrip(el, {
        state: vi.fn(async (): Promise<FlowStateView> => viewOf(cost)),
        start: vi.fn(),
        advance: vi.fn(),
        restart: vi.fn(),
        undo: vi.fn(),
        terminate: vi.fn(),
        provideInput: vi.fn(),
        onStatusBar: vi.fn(),
        onStateChanged: noopSub,
      }).onRepoChanged(`/${id}`);
      return el;
    };
    const a = mount('strip-a', '$1.00');
    const b = mount('strip-b', '$2.00');
    await vi.waitFor(() => {
      expect(a.querySelector('.loop-cost')).not.toBeNull();
      expect(b.querySelector('.loop-cost')).not.toBeNull();
    });

    const costOf = (h: HTMLElement): HTMLElement => h.querySelector<HTMLElement>('.loop-cost')!;
    const readoutOf = (h: HTMLElement): HTMLElement => h.querySelector<HTMLElement>('.loopstat')!;
    expect(costOf(a).id).toBeTruthy();
    expect(costOf(a).id).not.toBe(costOf(b).id);
    expect(document.getElementById(readoutOf(a).getAttribute('aria-describedby')!)).toBe(costOf(a));
    expect(document.getElementById(readoutOf(b).getAttribute('aria-describedby')!)).toBe(costOf(b));
    expect(costOf(a).textContent).toBe('$1.00');
    expect(costOf(b).textContent).toBe('$2.00');
  });

  it('omits aria-controls on the loop read-out when no panel id is injected (no hard-coded global id)', async () => {
    const deps = {
      state: vi.fn(
        async (): Promise<FlowStateView> => ({
          stepName: 'build', runStarted: 'never-started' as const,
          steps: ['build'],
          stepRuns: ['runs'],
          decisions: {},
          position: 1,
          total: 1,
          status: 'in_progress' as FlowStatus,
          loop: { status: 'impl-review', iteration: 3, pr: 12, branch: 'agent-loop/x', ready: false },
        }),
      ),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: noopSub,
      // no loopPanelId → the strip must not bake in a document-level id (UI-STANDARDS §2.2 rule 1)
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(host.querySelector('.loopstat')).not.toBeNull());
    expect(host.querySelector<HTMLElement>('.loopstat')!.hasAttribute('aria-controls')).toBe(false);
  });

  it('hands the flow refs to the docked panel via onPanelState, even on a non-loop step (§24.2.3 T7)', async () => {
    const onPanelState = vi.fn();
    const deps = {
      state: vi.fn(
        async (): Promise<FlowStateView> => ({
          stepName: 'groom', runStarted: 'never-started' as const,
          steps: ['groom', 'plan'],
          stepRuns: ['runs', 'runs'],
          decisions: {},
          position: 1,
          total: 2,
          status: 'in_progress' as FlowStatus,
          refs: { ticket: 25, pr: 29 },
        }),
      ),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      terminate: vi.fn(),
      onStateChanged: noopSub,
      onPanelState,
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(onPanelState).toHaveBeenCalled());
    const last = onPanelState.mock.calls.at(-1)!;
    expect(last[2]).toEqual({ ticket: 25, pr: 29 }); // (loop, title, refs)
  });

  it('renders a Loop read-out opener on a NON-loop step that carries refs (§24.2.3 T7)', async () => {
    const deps = {
      state: vi.fn(
        async (): Promise<FlowStateView> => ({
          stepName: 'groom', runStarted: 'never-started' as const,
          steps: ['groom', 'plan'],
          stepRuns: ['runs', 'runs'],
          decisions: {},
          position: 1,
          total: 2,
          status: 'in_progress' as FlowStatus,
          refs: { ticket: 25, pr: 29 },
        }),
      ),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      terminate: vi.fn(),
      onStateChanged: noopSub,
      loopPanelId: 'loop-panel',
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(host.querySelector('.loopstat')).not.toBeNull());
    const readout = host.querySelector<HTMLElement>('.loopstat')!;
    expect(readout.getAttribute('role')).toBe('button');
    expect(readout.getAttribute('aria-controls')).toBe('loop-panel');
    expect(readout.textContent).toContain('#25');
    expect(readout.textContent).toContain('#29');
  });

  it('keeps the refs on the docked panel across a same-signature background push (§24.2.3 T7 / S5)', async () => {
    // A passive flow:onStateChanged push that changes only a live value (loop iteration) keeps the
    // structural signature equal and takes the patch-in-place path. That path must still hand the refs
    // to the panel, or a routine background tick wipes the "Working on" ticket/PR section.
    let fire = (): void => {};
    let iteration = 1;
    const onPanelState = vi.fn();
    const deps = {
      state: vi.fn(
        async (): Promise<FlowStateView> => ({
          stepName: 'build', runStarted: 'never-started' as const,
          steps: ['build'],
          stepRuns: ['runs'],
          decisions: {},
          position: 1,
          total: 1,
          status: 'in_progress' as FlowStatus,
          loop: { status: 'impl-draft', iteration, pr: 29, branch: 'b', ready: false },
          refs: { ticket: 25, pr: 29 },
        }),
      ),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: vi.fn((cb: () => void) => {
        fire = cb;
        return () => {};
      }),
      onPanelState,
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(onPanelState).toHaveBeenCalled());
    expect(onPanelState.mock.calls.at(-1)![2]).toEqual({ ticket: 25, pr: 29 });

    iteration = 2; // only a live value changed → same structural signature → patch-in-place path
    fire();
    await vi.waitFor(() => expect(deps.state.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(onPanelState.mock.calls.at(-1)![2]).toEqual({ ticket: 25, pr: 29 });
  });

  it('re-renders the rail refs read-out when a background push changes only the refs (§24.2.3 T7)', async () => {
    // refs are part of structuralSig, so a refs-only change forces a full render — the compact rail
    // summary (which has no patch handler) must reflect the new number, not stay stale.
    let fire = (): void => {};
    let ticket = 25;
    const deps = {
      state: vi.fn(
        async (): Promise<FlowStateView> => ({
          stepName: 'groom', runStarted: 'never-started' as const,
          steps: ['groom', 'plan'],
          stepRuns: ['runs', 'runs'],
          decisions: {},
          position: 1,
          total: 2,
          status: 'in_progress' as FlowStatus,
          refs: { ticket },
        }),
      ),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: vi.fn((cb: () => void) => {
        fire = cb;
        return () => {};
      }),
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(host.querySelector('.loopstat')?.textContent).toContain('#25'));

    ticket = 26;
    fire();
    await vi.waitFor(() => expect(host.querySelector('.loopstat')?.textContent).toContain('#26'));
  });

  // A focus-landing seam for the composition root (WCAG 2.4.3): the root lands focus via this contract
  // rather than reaching into the strip's private `.loopstat`. The boolean return lets it fall back
  // when no loop is shown.
  describe('focusLoopReadout (focus-landing seam, §24.2.3 T4 / WCAG 2.4.3)', () => {
    const loopDeps = () => ({
      state: vi.fn(
        async (): Promise<FlowStateView> => ({
          stepName: 'build', runStarted: 'never-started' as const,
          steps: ['build'],
          stepRuns: ['runs'],
          decisions: {},
          position: 1,
          total: 1,
          status: 'in_progress' as FlowStatus,
          loop: { status: 'awaiting-human-pr-approval', iteration: 9, pr: 179, branch: 'b', ready: false },
        }),
      ),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: noopSub,
    });

    it('focuses the loop read-out and reports it did when a loop is shown', async () => {
      const strip = createFlowStrip(host, loopDeps());
      strip.onRepoChanged('/repo');
      await vi.waitFor(() => expect(host.querySelector('.loopstat')).not.toBeNull());
      expect(strip.focusLoopReadout()).toBe(true);
      expect(document.activeElement).toBe(host.querySelector('.loopstat'));
    });

    it('reports it did not, and moves no focus, when no loop is shown', async () => {
      const strip = createFlowStrip(host, fakeFlow('in_progress'));
      strip.onRepoChanged('/repo');
      await vi.waitFor(() => expect(host.querySelector('.flow.vert')).not.toBeNull());
      const before = document.activeElement;
      expect(strip.focusLoopReadout()).toBe(false);
      expect(document.activeElement).toBe(before);
    });
  });

  // The other half of the same rule: a PASSIVE repaint must not pull focus away from wherever the
  // operator actually is. `render()` runs for onStateChanged pushes and onRepoChanged too, where focus
  // legitimately lives outside the strip (the terminal, the monitor pane) — WCAG 2.1 SC 3.2.5.
  it('leaves focus alone when a repaint finds the operator outside the strip', async () => {
    let fire: () => void = () => {};
    const flow = fakeFlow('in_progress');
    const deps = {
      ...flow,
      onStateChanged: vi.fn((cb: () => void) => {
        fire = cb;
        return () => {};
      }),
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(host.querySelector('.flow-control')).not.toBeNull());

    const outside = host.ownerDocument.createElement('button');
    outside.textContent = 'terminal';
    host.ownerDocument.body.append(outside);
    outside.focus();
    expect(document.activeElement).toBe(outside);

    await flow.terminate('/repo'); // a background change repaints the strip under the operator
    fire();
    // Wait on the REPAINT, not on the state() call: refresh() invokes state synchronously, so a
    // call-count predicate is satisfied before render() has run and the assertion below would be
    // trivially true. The control's label only flips once the children have been replaced.
    await vi.waitFor(() => expect(control()!.textContent).toBe('Start'));

    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  // WCAG 2.4.3. A repaint that detaches the focused control must re-anchor focus, whatever path the
  // repaint arrives by — declining the §27.10 wipe rolls the step back through a plain state push, not
  // through a transition response, and left the keyboard user on <body>.
  it('re-anchors focus when a repaint detaches a control the operator was on', async () => {
    let fire: () => void = () => {};
    const flow = fakeFlow('in_progress');
    const deps = {
      ...flow,
      onStateChanged: vi.fn((cb: () => void) => {
        fire = cb;
        return () => {};
      }),
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(host.querySelector('.flow-control')).not.toBeNull());
    host.querySelector<HTMLElement>('.flow-control')!.focus();
    expect(host.contains(document.activeElement)).toBe(true);

    await flow.terminate('/repo'); // the step rolls back underneath the operator
    fire();
    await vi.waitFor(() => expect(control()!.textContent).toBe('Start'));

    expect(document.activeElement).toBe(control());
  });

  it('maps an arbitrary per-LoopDef status onto one of three tones (await/work/settle)', async () => {
    const make = (status: string) => ({
      state: vi.fn(
        async (): Promise<FlowStateView> => ({
          stepName: 'build', runStarted: 'never-started' as const,
          steps: ['build'],
          stepRuns: ['runs'],
          decisions: {},
          position: 1,
          total: 1,
          status: 'in_progress' as FlowStatus,
          loop: { status, iteration: 1, pr: null, branch: null, ready: true },
        }),
      ),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: noopSub,
    });
    const toneFor = async (status: string): Promise<string> => {
      host.replaceChildren();
      createFlowStrip(host, make(status)).onRepoChanged('/repo');
      await vi.waitFor(() => expect(host.querySelector('.loopstat .spill')).not.toBeNull());
      const cl = host.querySelector<HTMLElement>('.loopstat .spill')!.classList;
      return cl.contains('await') ? 'await' : cl.contains('settle') ? 'settle' : 'work';
    };
    expect(await toneFor('awaiting-human-pr-approval')).toBe('await');
    expect(await toneFor('impasse')).toBe('await');
    expect(await toneFor('impl-draft')).toBe('work');
    expect(await toneFor('merged')).toBe('settle');
  });

  it('shows no Loop read-out on a non-loop step', async () => {
    const deps = fakeFlow('in_progress');
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Advance'));
    expect(host.querySelector('.loopstat')).toBeNull();
  });

  it('hands the loop mirror to the composition root via onPanelState, for the docked panel (§24.2.3 T2)', async () => {
    const seen: Array<{ status?: string; title: string }> = [];
    const loopView: FlowStateView = {
      stepName: 'build', runStarted: 'never-started' as const,
      steps: ['groom', 'build'],
      stepRuns: ['runs', 'runs'],
      decisions: {},
      position: 2,
      total: 2,
      status: 'in_progress',
      loop: { status: 'awaiting-human-pr-approval', iteration: 9, pr: 179, branch: 'b', ready: false },
    };
    const deps = {
      state: vi.fn(async (): Promise<FlowStateView> => loopView),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: noopSub,
      onPanelState: (loop: FlowStateView['loop'] | null, title: string) => seen.push({ status: loop?.status, title }),
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(seen.some((s) => s.status === 'awaiting-human-pr-approval')).toBe(true));
    expect(seen.at(-1)!.title).toBe('build');
  });

  it('signals onPanelState(null) for a non-loop step so the panel clears and closes', async () => {
    const seen: Array<FlowStateView['loop'] | null> = [];
    const deps = { ...fakeFlow('in_progress'), onPanelState: (loop: FlowStateView['loop'] | null) => seen.push(loop) };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Advance'));
    expect(seen.at(-1)).toBeNull();
  });

  // §24.2.3 T3 — the prompt is transition-driven: a passive `state()` re-pull must NOT pop it, else a
  // background flow:onStateChanged refresh reopens the modal under the user.
  it('hands a step-entry input prompt to the composition root on a transition, and submit calls provideInput (§24.2.3 T3)', async () => {
    const seen: Array<{ names: string[]; stepName: string }> = [];
    let lastSubmit: ((v: Record<string, string>) => void) | undefined;
    const promptView: FlowStateView = {
      stepName: 'plan', runStarted: 'never-started' as const,
      steps: ['plan'],
      stepRuns: ['runs'],
      decisions: {},
      position: 1,
      total: 1,
      status: 'in_progress',
      prompt: { inputs: [{ name: 'ticket', type: 'github-ticket' }], bootstrap: 'agent-loop pickup' },
    };
    const provideInput = vi.fn(async (): Promise<FlowStateView> => ({ ...promptView, prompt: undefined, notice: 'booted' }));
    const deps = {
      state: vi.fn(async (): Promise<FlowStateView> => ({ ...promptView, status: 'not_started', prompt: undefined })),
      start: vi.fn(async (): Promise<FlowStateView> => promptView),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput,
      onStateChanged: noopSub,
      onStatusBar: vi.fn(),
      onPrompt: (prompt: FlowStateView['prompt'] | null, stepName: string, submit: (v: Record<string, string>) => void) => {
        if (prompt) {
          seen.push({ names: prompt.inputs.map((i) => i.name), stepName });
          lastSubmit = submit;
        }
      },
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Start'));
    expect(seen).toHaveLength(0); // a passive state() pull does NOT pop the prompt

    control()!.click();
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0));
    expect(seen.at(-1)).toEqual({ names: ['ticket'], stepName: 'plan' });

    lastSubmit!({ ticket: '176' });
    expect(provideInput).toHaveBeenCalledWith('/repo', 'plan', { ticket: '176' });
  });

  it('a prompt submit stays pending until provideInput is answered, so the modal can hold its Confirm (§24.2.3 T3)', async () => {
    let submit: ((v: Record<string, string>) => unknown) | undefined;
    let answer!: (v: FlowStateView) => void;
    const promptView: FlowStateView = {
      stepName: 'plan', runStarted: 'never-started' as const,
      steps: ['plan'],
      stepRuns: ['runs'],
      decisions: {},
      position: 1,
      total: 1,
      status: 'in_progress',
      prompt: { inputs: [{ name: 'ticket', type: 'github-ticket' }], bootstrap: 'agent-loop pickup' },
    };
    const deps = {
      ...fakeFlow(),
      state: vi.fn(async (): Promise<FlowStateView> => ({ ...promptView, status: 'not_started', prompt: undefined })),
      start: vi.fn(async (): Promise<FlowStateView> => promptView),
      provideInput: vi.fn(() => new Promise<FlowStateView>((res) => (answer = res))),
      onPrompt: (prompt: FlowStateView['prompt'] | null, _stepName: string, s: (v: Record<string, string>) => unknown) => {
        if (prompt) submit = s;
      },
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Start'));
    control()!.click();
    await vi.waitFor(() => expect(submit).toBeDefined());

    let settled = false;
    const pending = submit!({ ticket: '176' });
    expect(pending).toBeInstanceOf(Promise);
    void (pending as Promise<unknown>).then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);

    answer({ ...promptView, prompt: undefined });
    await vi.waitFor(() => expect(settled).toBe(true));
  });

  it('surfaces a provideInput write-failure from a prompt submit instead of swallowing it', async () => {
    const onError = vi.fn();
    let submit: ((v: Record<string, string>) => void) | undefined;
    const promptView: FlowStateView = {
      stepName: 'plan', runStarted: 'never-started' as const,
      steps: ['plan'],
      stepRuns: ['runs'],
      decisions: {},
      position: 1,
      total: 1,
      status: 'in_progress',
      prompt: { inputs: [{ name: 'ticket', type: 'github-ticket' }], bootstrap: 'agent-loop pickup' },
    };
    const deps = {
      ...fakeFlow(),
      state: vi.fn(async (): Promise<FlowStateView> => ({ ...promptView, status: 'not_started', prompt: undefined })),
      start: vi.fn(async (): Promise<FlowStateView> => promptView),
      provideInput: vi.fn(async () => { throw new Error('cannot write .agent-terminal/flow-state.yaml'); }),
      onError,
      onPrompt: (prompt: FlowStateView['prompt'] | null, _stepName: string, s: (v: Record<string, string>) => void) => {
        if (prompt) submit = s;
      },
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Start'));
    control()!.click();
    await vi.waitFor(() => expect(submit).toBeDefined());
    submit!({ ticket: '176' });
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(String(onError.mock.calls[0][0])).toContain('cannot write');
  });

  it('focuses a real flow control before opening the prompt, so the modal does not capture <body> as opener (WCAG 2.4.3)', async () => {
    // Coupling with flowInputModal: it captures its opener from activeElement on open. The rail rebuild
    // detaches the clicked control (focus → <body>), so the strip must re-anchor focus on a real control
    // BEFORE emitting the prompt, or focus restores to <body> on close.
    let openerAtPrompt: Element | null = null;
    const promptView: FlowStateView = {
      stepName: 'plan', runStarted: 'never-started' as const,
      steps: ['plan'],
      stepRuns: ['runs'],
      decisions: {},
      position: 1,
      total: 1,
      status: 'in_progress',
      prompt: { inputs: [{ name: 'ticket', type: 'github-ticket' }], bootstrap: 'agent-loop pickup' },
    };
    const deps = {
      state: vi.fn(async (): Promise<FlowStateView> => ({ ...promptView, status: 'not_started' as FlowStatus, prompt: undefined })),
      start: vi.fn(async (): Promise<FlowStateView> => promptView),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: noopSub,
      onPrompt: (prompt: FlowStateView['prompt'] | null) => {
        if (prompt) openerAtPrompt = host.ownerDocument.activeElement;
      },
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Start'));
    control()!.click();
    await vi.waitFor(() => expect(openerAtPrompt).toBeTruthy());
    expect(host.contains(openerAtPrompt)).toBe(true);
    expect(openerAtPrompt!.className).toMatch(/flow-control|flow-undo/);
  });

  it('drops a modal submit if the cwd moved to another repo while it was open (§24.2.3 T3)', async () => {
    // The submit binds to the repo the prompt was raised for: a cd away before Confirm must not land
    // the value on the now-current (wrong) repo (§16.3).
    let lastSubmit: ((v: Record<string, string>) => void) | undefined;
    const promptView: FlowStateView = {
      stepName: 'plan', runStarted: 'never-started' as const,
      steps: ['plan'],
      stepRuns: ['runs'],
      decisions: {},
      position: 1,
      total: 1,
      status: 'in_progress',
      prompt: { inputs: [{ name: 'ticket', type: 'github-ticket' }], bootstrap: 'agent-loop pickup' },
    };
    const provideInput = vi.fn(async (): Promise<FlowStateView> => ({ ...promptView, prompt: undefined }));
    const deps = {
      state: vi.fn(async (): Promise<FlowStateView> => ({ ...promptView, status: 'not_started' as FlowStatus, prompt: undefined })),
      start: vi.fn(async (): Promise<FlowStateView> => promptView),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput,
      onStateChanged: noopSub,
      onStatusBar: vi.fn(),
      onPrompt: (prompt: FlowStateView['prompt'] | null, _stepName: string, submit: (v: Record<string, string>) => void) => {
        if (prompt) lastSubmit = submit;
      },
    };
    const strip = createFlowStrip(host, deps);
    strip.onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Start'));
    control()!.click();
    await vi.waitFor(() => expect(lastSubmit).toBeTruthy());

    strip.onRepoChanged('/other');
    await vi.waitFor(() => expect(deps.state).toHaveBeenCalledWith('/other'));
    lastSubmit!({ ticket: '176' });
    expect(provideInput).not.toHaveBeenCalled();
  });

  it('does not open a prompt for the prior repo if the cwd moved during a slow transition', async () => {
    // The handler awaits the transition before opening the prompt: if the cwd moved while start()/advance()
    // was in flight, the awaited view belongs to the old repo and must be dropped (§16.3).
    let resolveStart: (v: FlowStateView) => void = () => {};
    const promptView: FlowStateView = {
      stepName: 'plan', runStarted: 'never-started' as const,
      steps: ['plan'],
      stepRuns: ['runs'],
      decisions: {},
      position: 1,
      total: 1,
      status: 'in_progress',
      prompt: { inputs: [{ name: 'ticket', type: 'github-ticket' }], bootstrap: 'agent-loop pickup' },
    };
    const seen: Array<FlowStateView['prompt'] | null> = [];
    const deps = {
      state: vi.fn(async (): Promise<FlowStateView> => ({ ...promptView, status: 'not_started' as FlowStatus, prompt: undefined })),
      start: vi.fn((): Promise<FlowStateView> => new Promise((r) => { resolveStart = r; })),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: noopSub,
      onPrompt: (prompt: FlowStateView['prompt'] | null) => seen.push(prompt),
    };
    const strip = createFlowStrip(host, deps);
    strip.onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Start'));
    control()!.click(); // start() is now pending
    strip.onRepoChanged('/other'); // cwd moves before start resolves
    await vi.waitFor(() => expect(deps.state).toHaveBeenCalledWith('/other'));

    resolveStart(promptView); // the stale /repo transition finally resolves
    await new Promise((r) => setTimeout(r, 0));
    expect(seen.filter(Boolean)).toHaveLength(0);
  });

  it('drops the modal-submit transition if the cwd moved while provideInput was in-flight', async () => {
    // The post-await guard: even after the pre-call repoKey check, the awaited provideInput response
    // must be dropped if the cwd moved in flight, else a stale transition repaints the wrong repo (§16.3).
    let resolveProvide: (v: FlowStateView) => void = () => {};
    let lastSubmit: ((v: Record<string, string>) => void) | undefined;
    const promptView: FlowStateView = {
      stepName: 'plan', runStarted: 'never-started' as const,
      steps: ['plan'],
      stepRuns: ['runs'],
      decisions: {},
      position: 1,
      total: 1,
      status: 'in_progress',
      prompt: { inputs: [{ name: 'ticket', type: 'github-ticket' }], bootstrap: 'agent-loop pickup' },
    };
    const seen: Array<FlowStateView['prompt'] | null> = [];
    const deps = {
      state: vi.fn(async (): Promise<FlowStateView> => ({ ...promptView, status: 'not_started' as FlowStatus, prompt: undefined })),
      start: vi.fn(async (): Promise<FlowStateView> => promptView),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn((): Promise<FlowStateView> => new Promise((r) => { resolveProvide = r; })),
      onStateChanged: noopSub,
      onStatusBar: vi.fn(),
      onPrompt: (prompt: FlowStateView['prompt'] | null, _s: string, submit: (v: Record<string, string>) => void) => {
        seen.push(prompt);
        if (prompt) lastSubmit = submit;
      },
    };
    const strip = createFlowStrip(host, deps);
    strip.onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Start'));
    control()!.click();
    await vi.waitFor(() => expect(lastSubmit).toBeTruthy());
    const seenBefore = seen.filter(Boolean).length;

    lastSubmit!({ ticket: '176' }); // provideInput now pending for /repo
    expect(deps.provideInput).toHaveBeenCalledWith('/repo', 'plan', { ticket: '176' });
    strip.onRepoChanged('/other'); // cwd moves while provideInput is in flight
    await vi.waitFor(() => expect(deps.state).toHaveBeenCalledWith('/other'));

    resolveProvide({ ...promptView, stepName: 'STALE' });
    await new Promise((r) => setTimeout(r, 0));
    expect(host.textContent).not.toContain('STALE');
    expect(seen.filter(Boolean).length).toBe(seenBefore);
  });

  it('keeps keyboard focus on the rail Loop read-out across a background state push (WCAG 2.4.3)', async () => {
    let fire = (): void => {};
    const loopView: FlowStateView = {
      stepName: 'build', runStarted: 'never-started' as const,
      steps: ['build'],
      stepRuns: ['runs'],
      decisions: {},
      position: 1,
      total: 1,
      status: 'in_progress',
      loop: { status: 'awaiting-human-pr-approval', iteration: 9, pr: 179, branch: 'b', ready: false },
    };
    const deps = {
      state: vi.fn(async (): Promise<FlowStateView> => loopView),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: vi.fn((cb: () => void) => {
        fire = cb;
        return () => {};
      }),
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(host.querySelector('.loopstat')).not.toBeNull());
    const oldReadout = host.querySelector<HTMLElement>('.loopstat')!;
    oldReadout.focus();
    expect(document.activeElement).toBe(oldReadout);

    fire(); // main pushes flow:onStateChanged → the read-out updates live, with no user action
    await vi.waitFor(() => expect(deps.state.mock.calls.length).toBeGreaterThanOrEqual(2)); // push handled
    expect(document.activeElement).toBe(host.querySelector('.loopstat')); // focus stayed on the read-out (WCAG 2.4.3)
  });

  it('signals onPrompt(null) on a transition with no input prompt, closing the modal (§24.2.3 T3)', async () => {
    const seen: Array<FlowStateView['prompt'] | null> = [];
    const deps = {
      ...fakeFlow('not_started'),
      onPrompt: (prompt: FlowStateView['prompt'] | null) => seen.push(prompt),
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Start'));
    control()!.click(); // a prompt-less transition
    await vi.waitFor(() => expect(control()!.textContent).toBe('Advance'));
    expect(seen.at(-1)).toBeNull();
  });

  it('renders a clear --danger error line (no stations, no control) on load failure', async () => {
    const deps = {
      state: vi.fn(
        async (): Promise<FlowStateView> => ({
          stepName: '', runStarted: 'never-started' as const,
          steps: [],
          stepRuns: [],
          decisions: {},
          position: 0,
          total: 0,
          status: 'error' as FlowStatus,
          error: 'flow.yaml not found',
        }),
      ),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: noopSub,
    };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(host.querySelector('.flow-error')).not.toBeNull());
    expect(host.querySelector<HTMLElement>('.flow-error')!.textContent).toContain('flow.yaml not found');
    expect(stations()).toHaveLength(0);
    expect(control()).toBeNull();
  });

  it('survives a state() IPC rejection on refresh: resolves and keeps the last rendered rail (§18.1)', async () => {
    const deps = fakeFlow('in_progress');
    const strip = createFlowStrip(host, deps);
    strip.onRepoChanged('/repo');
    await vi.waitFor(() => expect(stepName()).toBe('/repo step'));

    deps.state.mockRejectedValueOnce(new Error('ipc down'));
    await expect(strip.refresh()).resolves.toBeUndefined(); // swallowed, not propagated (§18.1)
    expect(stepName()).toBe('/repo step'); // prior UI preserved, host not cleared
  });

  it('a control can be used again when BOTH the action and the refresh() repaint reject (§18.1)', async () => {
    const deps = fakeFlow('in_progress');
    const strip = createFlowStrip(host, deps);
    strip.onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()!.textContent).toBe('Advance'));
    const button = control()!;

    deps.advance.mockRejectedValueOnce(new Error('advance failed'));
    deps.state.mockRejectedValueOnce(new Error('ipc down'));
    button.click();
    await vi.waitFor(() => expect(button.getAttribute('aria-busy')).toBeNull());

    button.click();
    expect(deps.advance).toHaveBeenCalledTimes(2);
  });

  it('ignores its controls while a transition is still being answered, and shows the pressed one busy', async () => {
    let answer!: (v: FlowStateView) => void;
    const onTerminate = vi.fn();
    const deps = { ...fakeFlow('in_progress'), onTerminate };
    createFlowStrip(host, deps).onRepoChanged('/repo');
    await vi.waitFor(() => expect(buttonNamed('Advance')).not.toBeNull());
    const inProgressView = await deps.state('/repo');
    deps.advance.mockImplementationOnce(() => new Promise((res) => (answer = res)));

    buttonNamed('Advance')!.click();
    buttonNamed('Advance')!.click();
    buttonNamed('Terminate')!.click();
    expect(deps.advance).toHaveBeenCalledTimes(1);
    expect(onTerminate).not.toHaveBeenCalled();
    expect(buttonNamed('Advance')!.getAttribute('aria-busy')).toBe('true');

    answer(inProgressView);
    await vi.waitFor(() => expect(buttonNamed('Advance')!.getAttribute('aria-busy')).toBeNull());
    buttonNamed('Advance')!.click();
    expect(deps.advance).toHaveBeenCalledTimes(2);
  });

  it('dispose() unsubscribes the push handler and clears the host (UI-STANDARDS clean teardown)', async () => {
    let fire = (): void => {};
    const unsubscribe = vi.fn();
    const deps = {
      ...fakeFlow('in_progress'),
      onStateChanged: vi.fn((cb: () => void) => {
        fire = cb;
        return unsubscribe;
      }),
    };
    const strip = createFlowStrip(host, deps);
    strip.onRepoChanged('/repo');
    await vi.waitFor(() => expect(stepName()).toBe('/repo step'));

    const callsBeforeDispose = deps.state.mock.calls.length;
    strip.dispose();

    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(host.childElementCount).toBe(0);

    fire(); // a post-dispose push must NOT re-pull or repaint
    await new Promise((r) => setTimeout(r, 0));
    expect(deps.state.mock.calls.length).toBe(callsBeforeDispose);
    expect(host.childElementCount).toBe(0);
  });

  it('builds from host.ownerDocument, not the global document (UI-STANDARDS §3.3)', async () => {
    await assertRendersFromHostDocument(async (h) => {
      const strip = createFlowStrip(h, fakeFlow('in_progress'));
      strip.onRepoChanged('/repo');
      await strip.refresh();
    });
  });

  // Terminate control (#26 AC1/AC2/AC4) — a destructive control wired confirm-then-terminate. It is
  // rendered only when the composition root supplies the onTerminate confirmation seam.
  describe('Terminate control (#26 AC1/AC2/AC4)', () => {
    const terminate = () => host.querySelector<HTMLButtonElement>('.flow-terminate');

    it('is visible while in_progress', async () => {
      const deps = { ...fakeFlow('in_progress'), onTerminate: vi.fn() };
      createFlowStrip(host, deps).onRepoChanged('/repo');
      await vi.waitFor(() => expect(control()!.textContent).toBe('Advance'));
      expect(terminate()).not.toBeNull();
      expect(terminate()!.textContent).toBe('Terminate');
    });

    it('is visible while done', async () => {
      const deps = { ...fakeFlow('done'), onTerminate: vi.fn() };
      createFlowStrip(host, deps).onRepoChanged('/repo');
      await vi.waitFor(() => expect(control()!.textContent).toBe('Restart'));
      expect(terminate()).not.toBeNull();
    });

    it('is absent when the confirmation seam is not wired, even while in_progress (AC2)', async () => {
      createFlowStrip(host, fakeFlow('in_progress')).onRepoChanged('/repo');
      await vi.waitFor(() => expect(control()!.textContent).toBe('Advance'));
      expect(terminate()).toBeNull();
    });

    it('is absent (not in the DOM/accessibility tree) while not_started (AC2)', async () => {
      const deps = { ...fakeFlow('not_started'), onTerminate: vi.fn() };
      createFlowStrip(host, deps).onRepoChanged('/repo');
      await vi.waitFor(() => expect(control()!.textContent).toBe('Start'));
      expect(terminate()).toBeNull();
    });

    it('is absent in the load-error state of a never-started worktree (AC2)', async () => {
      const deps = {
        state: vi.fn(
          async (): Promise<FlowStateView> => ({
            stepName: '', runStarted: 'never-started' as const,
            steps: [],
            stepRuns: [],
            decisions: {},
            position: 0,
            total: 0,
            status: 'error' as FlowStatus,
            error: 'flow.yaml not found',
          }),
        ),
        start: vi.fn(),
        advance: vi.fn(),
        restart: vi.fn(),
        undo: vi.fn(),
        terminate: vi.fn(),
        provideInput: vi.fn(),
        onStatusBar: vi.fn(),
        onStateChanged: noopSub,
        onTerminate: vi.fn(),
      };
      createFlowStrip(host, deps).onRepoChanged('/repo');
      await vi.waitFor(() => expect(host.querySelector('.flow-error')).not.toBeNull());
      expect(terminate()).toBeNull();
    });

    const heldRun = (runStarted: 'started' | 'indeterminate') => {
      let held = true;
      const view = (): FlowStateView =>
        held
          ? { stepName: '', runStarted, steps: [], stepRuns: [], decisions: {}, position: 0, total: 0, status: 'error', error: "the run's progression state could not be verified" }
          : { stepName: 'red', runStarted: 'never-started', steps: ['red'], stepRuns: ['runs'], decisions: {}, position: 1, total: 1, status: 'not_started' };
      return {
        state: vi.fn(async () => view()),
        start: vi.fn(),
        advance: vi.fn(),
        restart: vi.fn(),
        undo: vi.fn(),
        terminate: vi.fn(async () => {
          held = false;
          return view();
        }),
        provideInput: vi.fn(),
        onStatusBar: vi.fn(),
        onStateChanged: noopSub,
        onTerminate: vi.fn((_repoKey: string, confirm: () => void) => confirm()),
      };
    };

    it.each(['started', 'indeterminate'] as const)(
      'is offered on the load-error view of a begun run (runStarted %s), and confirming repaints to not_started',
      async (runStarted) => {
        const deps = heldRun(runStarted);
        createFlowStrip(host, deps).onRepoChanged('/repo');
        await vi.waitFor(() => expect(host.querySelector('.flow-error')).not.toBeNull());
        expect(terminate()).not.toBeNull();

        terminate()!.click();

        await vi.waitFor(() => expect(deps.terminate).toHaveBeenCalledWith('/repo'));
        await vi.waitFor(() => expect(control()!.textContent).toBe('Start'));
      },
    );

    it('a refused Terminate on the load-error view shows its reason and keeps Terminate offered', async () => {
      const deps = heldRun('started');
      deps.terminate = vi.fn(async () => ({
        ...(await deps.state()),
        notice: 'The run could not be terminated: EACCES',
      }));
      createFlowStrip(host, deps).onRepoChanged('/repo');
      await vi.waitFor(() => expect(terminate()).not.toBeNull());

      terminate()!.click();

      await vi.waitFor(() => expect(host.querySelector('.flow-notice')?.textContent).toBe('The run could not be terminated: EACCES'));
      expect(terminate()).not.toBeNull();
    });

    it('routes activation to the confirmation seam with the current repo, before any terminate (AC3 staging)', async () => {
      const onTerminate = vi.fn();
      const deps = { ...fakeFlow('in_progress'), onTerminate };
      createFlowStrip(host, deps).onRepoChanged('/repo');
      await vi.waitFor(() => expect(terminate()).not.toBeNull());
      terminate()!.click();
      expect(onTerminate).toHaveBeenCalledWith('/repo', expect.any(Function));
      expect(deps.terminate).not.toHaveBeenCalled(); // nothing happens until confirm fires
    });

    it('cancel (confirmation never fires confirm) makes no terminate call (AC4)', async () => {
      const onTerminate = vi.fn(); // models a cancelled confirmation: confirm is never invoked
      const deps = { ...fakeFlow('in_progress'), onTerminate };
      createFlowStrip(host, deps).onRepoChanged('/repo');
      await vi.waitFor(() => expect(terminate()).not.toBeNull());
      terminate()!.click();
      await new Promise((r) => setTimeout(r, 0));
      expect(deps.terminate).not.toHaveBeenCalled();
    });

    it('confirming invokes terminate for the repo and repaints to not_started (AC5)', async () => {
      const onTerminate = vi.fn((_repoKey: string, confirm: () => void) => confirm());
      const deps = { ...fakeFlow('in_progress'), onTerminate };
      createFlowStrip(host, deps).onRepoChanged('/repo');
      await vi.waitFor(() => expect(terminate()).not.toBeNull());
      terminate()!.click();
      await vi.waitFor(() => expect(deps.terminate).toHaveBeenCalledWith('/repo'));
      await vi.waitFor(() => expect(control()!.textContent).toBe('Start'));
      expect(terminate()).toBeNull(); // gone in not_started
    });

    it('surfaces a terminate write-failure instead of swallowing it', async () => {
      const onError = vi.fn();
      const onTerminate = vi.fn((_repoKey: string, confirm: () => void) => confirm());
      const deps = {
        ...fakeFlow('in_progress'),
        terminate: vi.fn(async () => { throw new Error('cannot write .agent-terminal/flow-state.yaml'); }),
        onTerminate,
        onError,
      };
      createFlowStrip(host, deps).onRepoChanged('/repo');
      await vi.waitFor(() => expect(terminate()).not.toBeNull());
      terminate()!.click();
      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
      expect(String(onError.mock.calls[0][0])).toContain('cannot write');
    });

    it('drops a stale confirm if the cwd moved to another repo before confirming (AC11)', async () => {
      let captured: (() => void) | undefined;
      const onTerminate = vi.fn((_repoKey: string, confirm: () => void) => {
        captured = confirm;
      });
      const deps = { ...fakeFlow('in_progress'), onTerminate };
      const strip = createFlowStrip(host, deps);
      strip.onRepoChanged('/repo');
      await vi.waitFor(() => expect(terminate()).not.toBeNull());
      terminate()!.click();
      await vi.waitFor(() => expect(captured).toBeTruthy());

      strip.onRepoChanged('/other');
      await vi.waitFor(() => expect(deps.state).toHaveBeenCalledWith('/other'));
      captured!(); // a late confirm after the cwd moved must not terminate the now-current repo
      expect(deps.terminate).not.toHaveBeenCalled();
    });

    it('after confirming, lands focus on a real control instead of dropping it to <body> (WCAG 2.4.3)', async () => {
      // The repaint to not_started detaches the Terminate button the confirm dialog restored focus to,
      // and not_started carries no prompt, so without a re-anchor focus falls to <body>.
      const onTerminate = vi.fn((_repoKey: string, confirm: () => void) => {
        // Model createModalShell.close() restoring focus to its opener (the Terminate button) before
        // the strip's confirm closure runs.
        host.querySelector<HTMLButtonElement>('.flow-terminate')!.focus();
        confirm();
      });
      const deps = { ...fakeFlow('in_progress'), onTerminate };
      createFlowStrip(host, deps).onRepoChanged('/repo');
      await vi.waitFor(() => expect(terminate()).not.toBeNull());
      terminate()!.click();
      await vi.waitFor(() => expect(control()!.textContent).toBe('Start'));
      expect(document.activeElement).toBe(control());
    });

    it('Terminate can be used again if both terminate() and the recovery state() reject (failure recovery)', async () => {
      const onTerminate = vi.fn((_repoKey: string, confirm: () => void) => confirm());
      const deps = { ...fakeFlow('in_progress'), onTerminate };
      createFlowStrip(host, deps).onRepoChanged('/repo');
      await vi.waitFor(() => expect(terminate()).not.toBeNull());
      const button = terminate()!;
      deps.terminate.mockRejectedValueOnce(new Error('terminate failed'));
      deps.state.mockRejectedValueOnce(new Error('state failed'));
      button.click();
      await vi.waitFor(() => expect(deps.terminate).toHaveBeenCalledWith('/repo'));
      await vi.waitFor(() => expect(button.getAttribute('aria-busy')).toBeNull());
      expect(host.querySelector('.flow-terminate')).toBe(button);
      button.click();
      await vi.waitFor(() => expect(deps.terminate).toHaveBeenCalledTimes(2));
    });

    it('ignores the strip’s controls while a confirmed terminate is still being answered, and shows Terminate busy', async () => {
      let answer!: (v: FlowStateView) => void;
      const onTerminate = vi.fn((_repoKey: string, confirm: () => void) => confirm());
      const deps = { ...fakeFlow('in_progress'), onTerminate };
      createFlowStrip(host, deps).onRepoChanged('/repo');
      await vi.waitFor(() => expect(buttonNamed('Terminate')).not.toBeNull());
      const inProgressView = await deps.state('/repo');
      deps.terminate.mockImplementationOnce(() => new Promise((res) => (answer = res)));

      buttonNamed('Terminate')!.click();
      buttonNamed('Terminate')!.click();
      buttonNamed('Advance')!.click();
      expect(deps.terminate).toHaveBeenCalledTimes(1);
      expect(onTerminate).toHaveBeenCalledTimes(1);
      expect(deps.advance).not.toHaveBeenCalled();
      expect(buttonNamed('Terminate')!.getAttribute('aria-busy')).toBe('true');

      answer(inProgressView);
      await vi.waitFor(() => expect(buttonNamed('Terminate')!.getAttribute('aria-busy')).toBeNull());
      buttonNamed('Terminate')!.click();
      expect(deps.terminate).toHaveBeenCalledTimes(2);
    });
  });

  // A passive flow:onStateChanged push (§24.2.2 S5) carries only LIVE-DERIVED change — todo counts,
  // agent activity, the loop's live view — never a structural change (status/steps/controls
  // move only via a user transition). Repainting it by tearing the whole subtree down detaches any
  // node the user (or an open modal) is mid-interaction with: the focused control loses focus to
  // <body>, an in-flight click target keeps detaching so the click never lands, and a confirm
  // dialog's captured opener becomes stale so focus is not restored on close. The push must patch
  // the derived values in place and leave the interactive nodes attached.
  describe('passive push patches in place without tearing down interactive nodes (§24.2.2 S5)', () => {
    const passiveDeps = (read: () => FlowStateView) => {
      let fire = (): void => {};
      const deps = {
        state: vi.fn(async () => read()),
        start: vi.fn(),
        advance: vi.fn(),
        restart: vi.fn(),
        undo: vi.fn(),
        terminate: vi.fn(),
        provideInput: vi.fn(),
        onStatusBar: vi.fn(),
        onStateChanged: vi.fn((cb: () => void) => {
          fire = cb;
          return () => {};
        }),
      };
      return { deps, push: () => fire() };
    };

    it('redraws the rail when a push only changes which steps run', async () => {
      let stepRuns: StepRun[] = ['runs', 'unresolved', 'runs'];
      const { deps, push } = passiveDeps(() => ({
        stepName: 'd', runStarted: 'started' as const,
        steps: ['d', 'x', 'z'],
        stepRuns,
        decisions: {},
        position: 1,
        total: 3,
        status: 'in_progress',
      }));
      createFlowStrip(host, deps).onRepoChanged('/repo');
      await vi.waitFor(() => expect(stations().length).toBeGreaterThan(0));
      expect(sect()).not.toMatch(/\d+ \/ \d+/);

      stepRuns = ['runs', 'skipped', 'runs'];
      push();
      await vi.waitFor(() => expect(sect()).toBe('Flow — step 2 / 4'));
      expect(stations().map((s) => s.querySelector('.nm')?.textContent)).toEqual(['Not started', 'D', 'Z', 'Completed']);
    });

    it('redraws the rail when a push only changes a recorded decision', async () => {
      let decisions: FlowStateView['decisions'] = { d: { value: 'b' } };
      const { deps, push } = passiveDeps(() => ({
        stepName: 'y', runStarted: 'started' as const,
        steps: ['d', 'y'],
        stepRuns: ['runs', 'runs'],
        decisions,
        position: 2,
        total: 2,
        status: 'in_progress',
      }));
      createFlowStrip(host, deps).onRepoChanged('/repo');
      await vi.waitFor(() => expect(stations()[1]?.textContent).toBe('Db'));

      decisions = { d: { value: 'b', note: 'later note' } };
      push();
      await vi.waitFor(() => expect(stations()[1].textContent).toBe('Db · later note'));
    });

    it('keeps keyboard focus on the focused control across a derived-only push (1918/WCAG 2.4.3)', async () => {
      let activity: AgentState = 'active';
      const { deps, push } = passiveDeps(() => ({
        stepName: 'build', runStarted: 'never-started' as const,
        steps: ['build'],
        stepRuns: ['runs'],
        decisions: {},
        position: 1,
        total: 1,
        status: 'in_progress',
        derived: { activity, waiting: null, todosDone: 1, todosTotal: 3, ready: false },
      }));
      createFlowStrip(host, deps).onRepoChanged('/repo');
      await vi.waitFor(() => expect(control()).not.toBeNull());
      control()!.focus();
      expect(document.activeElement).toBe(control());

      activity = 'quiet';
      push();
      await vi.waitFor(() =>
        expect(host.querySelector<HTMLElement>('.flow-derived')!.textContent!.toLowerCase()).toContain('quiet'),
      );
      expect(document.activeElement).toBe(control()); // never dropped to <body> by a teardown
    });

    it('does not tear down the Terminate control on a derived-only push, so a captured opener stays valid (2475 AC13)', async () => {
      let done = 1;
      const { deps, push } = passiveDeps(() => ({
        stepName: 'build', runStarted: 'never-started' as const,
        steps: ['build'],
        stepRuns: ['runs'],
        decisions: {},
        position: 1,
        total: 1,
        status: 'in_progress',
        derived: { activity: 'active', waiting: null, todosDone: done, todosTotal: 3, ready: false },
      }));
      createFlowStrip(host, { ...deps, onTerminate: vi.fn() }).onRepoChanged('/repo');
      await vi.waitFor(() => expect(host.querySelector('.flow-terminate')).not.toBeNull());
      const opener = host.querySelector('.flow-terminate');

      done = 2;
      push();
      await vi.waitFor(() => expect(host.querySelector<HTMLElement>('.flow-derived')!.textContent).toContain('2 / 3'));
      // Same node — a modal that captured this button as its focus-restore opener still resolves it.
      expect(host.querySelector('.flow-terminate')).toBe(opener);
    });

    it('updates the loop read-out iteration in place and keeps the same node across a live re-pull (§24.2.3 T2)', async () => {
      let iteration = 9;
      const { deps, push } = passiveDeps(() => ({
        stepName: 'build', runStarted: 'never-started' as const,
        steps: ['build'],
        stepRuns: ['runs'],
        decisions: {},
        position: 1,
        total: 1,
        status: 'in_progress',
        loop: { status: 'awaiting-human-pr-approval', iteration, pr: 179, branch: 'b', ready: false },
      }));
      createFlowStrip(host, { ...deps, loopPanelId: 'loop-panel' }).onRepoChanged('/repo');
      await vi.waitFor(() => expect(host.querySelector('.loopstat')).not.toBeNull());
      const readout = host.querySelector('.loopstat');
      expect(readout!.textContent).toContain('iter 9');

      iteration = 11;
      push();
      await vi.waitFor(() => expect(host.querySelector('.loopstat')!.textContent).toContain('iter 11'));
      // Same node — the click/focus target survives the live re-pull rather than detaching mid-action.
      expect(host.querySelector('.loopstat')).toBe(readout);
    });

    it('still does a full structural render when the push changes structure (loop appears)', async () => {
      let withLoop = false;
      const { deps, push } = passiveDeps(() =>
        withLoop
          ? {
              stepName: 'build', runStarted: 'never-started' as const,
              steps: ['build'],
              stepRuns: ['runs' as const],
              decisions: {},
              position: 1,
              total: 1,
              status: 'in_progress',
              loop: { status: 'impl-review', iteration: 1, pr: 1, branch: 'b', ready: false },
            }
          : {
              stepName: 'build', runStarted: 'never-started' as const,
              steps: ['build'],
              stepRuns: ['runs' as const],
              decisions: {},
              position: 1,
              total: 1,
              status: 'in_progress',
              derived: { activity: 'active', waiting: null, todosDone: 1, todosTotal: 3, ready: false },
            },
      );
      createFlowStrip(host, deps).onRepoChanged('/repo');
      await vi.waitFor(() => expect(host.querySelector('.flow-derived')).not.toBeNull());
      expect(host.querySelector('.loopstat')).toBeNull();

      withLoop = true;
      push();
      await vi.waitFor(() => expect(host.querySelector('.loopstat')).not.toBeNull());
      expect(host.querySelector('.flow-derived')).toBeNull(); // the derived line gave way to the loop read-out
    });
  });

  it('builds the loop read-out from host.ownerDocument too (covers the loopReadout branch, §3.3)', async () => {
    const loopDeps = {
      ...fakeFlow('in_progress'),
      state: vi.fn(
        async (): Promise<FlowStateView> => ({
          stepName: 'build', runStarted: 'never-started' as const,
          steps: ['build'],
          stepRuns: ['runs'],
          decisions: {},
          position: 1,
          total: 1,
          status: 'in_progress' as FlowStatus,
          loop: { status: 'impl-review', iteration: 3, pr: 12, branch: 'agent-loop/x', ready: false },
        }),
      ),
    };
    await assertRendersFromHostDocument(async (h) => {
      const strip = createFlowStrip(h, loopDeps);
      strip.onRepoChanged('/repo');
      await strip.refresh();
    });
  });
});

// §27.9.1 N9b.5(e) — the pill's tone reads `humanNeeded` when the view carries `autoGate`; a view with no
// `autoGate` keeps today's status-only tone (AC7).
describe('flow status strip — the loop tone under per-step gate authority (§27.9.1)', () => {
  const idle: FlowAutoGateView = { deciding: false, hung: false, haltReasons: [] };
  const pillFor = async (loop: FlowLoopView): Promise<{ tone: string; label: string }> => {
    host.replaceChildren();
    createFlowStrip(host, {
      state: vi.fn(
        async (): Promise<FlowStateView> => ({
          stepName: 'build', runStarted: 'never-started' as const,
          steps: ['build'],
          stepRuns: ['runs'],
          decisions: {},
          position: 1,
          total: 1,
          status: 'in_progress' as FlowStatus,
          loop,
        }),
      ),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: noopSub,
    }).onRepoChanged('/repo');
    await vi.waitFor(() => expect(host.querySelector('.loopstat .spill')).not.toBeNull());
    const pill = host.querySelector<HTMLElement>('.loopstat .spill')!;
    const cl = pill.classList;
    return { tone: cl.contains('await') ? 'await' : cl.contains('settle') ? 'settle' : 'work', label: pill.textContent ?? '' };
  };
  const base = { iteration: 1, pr: null, branch: null, ready: false };

  it('a halted gate (complete, humanNeeded, a halt reason) shows the await tone and the awaiting label', async () => {
    const pill = await pillFor({
      ...base,
      status: 'complete',
      humanNeeded: true,
      autoGate: { ...idle, haltReasons: [{ reason: 'stop-for-a-human' }] },
    });
    expect(pill.tone).toBe('await');
    expect(pill.label).toContain('awaiting');
  });

  it('a gate the engine is deciding (complete, not humanNeeded) does not show the await tone (negative pair)', async () => {
    const pill = await pillFor({ ...base, status: 'complete', humanNeeded: false, autoGate: { ...idle, deciding: true } });
    expect(pill.tone).not.toBe('await');
  });

  it('an accepted approve that hung (accepted, humanNeeded, hung) shows the await tone', async () => {
    const pill = await pillFor({ ...base, status: 'accepted', humanNeeded: true, autoGate: { ...idle, hung: true } });
    expect(pill.tone).toBe('await');
    expect(pill.label).toContain('awaiting');
  });

  it('a gate whose view carries no autoGate keeps today\'s settle tone even when humanNeeded (AC7 pin)', async () => {
    const pill = await pillFor({ ...base, status: 'complete', humanNeeded: true });
    expect(pill.tone).toBe('settle');
    expect(pill.label).toContain('settled');
  });

  const pillAfterPush = async (first: FlowLoopView, second: FlowLoopView): Promise<{ tone: string; label: string }> => {
    host.replaceChildren();
    let fire = (): void => {};
    let current = first;
    const state = vi.fn(
      async (): Promise<FlowStateView> => ({
        stepName: 'build', runStarted: 'never-started' as const,
        steps: ['build'],
        stepRuns: ['runs'],
        decisions: {},
        position: 1,
        total: 1,
        status: 'in_progress' as FlowStatus,
        loop: current,
      }),
    );
    createFlowStrip(host, {
      state,
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: vi.fn((cb: () => void) => {
        fire = cb;
        return () => {};
      }),
    }).onRepoChanged('/repo');
    await vi.waitFor(() => expect(host.querySelector('.loopstat .spill')).not.toBeNull());
    current = second;
    fire();
    await vi.waitFor(() => expect(state.mock.calls.length).toBeGreaterThanOrEqual(2));
    await new Promise((r) => setTimeout(r, 0));
    const pill = host.querySelector<HTMLElement>('.loopstat .spill')!;
    const cl = pill.classList;
    return { tone: cl.contains('await') ? 'await' : cl.contains('settle') ? 'settle' : 'work', label: pill.textContent ?? '' };
  };

  it('a deciding gate that halts on a background push shows the await tone and the awaiting label', async () => {
    const pill = await pillAfterPush(
      { ...base, status: 'complete', humanNeeded: false, autoGate: { ...idle, deciding: true } },
      { ...base, status: 'complete', humanNeeded: true, autoGate: { ...idle, haltReasons: [{ reason: 'stop-for-a-human' }] } },
    );
    expect(pill.tone).toBe('await');
    expect(pill.label).toContain('awaiting');
  });

  it('an accepted approve that hangs on a background push shows the await tone', async () => {
    const pill = await pillAfterPush(
      { ...base, status: 'accepted', humanNeeded: false, autoGate: idle },
      { ...base, status: 'accepted', humanNeeded: true, autoGate: { ...idle, hung: true } },
    );
    expect(pill.tone).toBe('await');
  });

  it('a halted gate the engine goes back to deciding on a background push drops the await tone (negative pair)', async () => {
    const pill = await pillAfterPush(
      { ...base, status: 'complete', humanNeeded: true, autoGate: { ...idle, haltReasons: [{ reason: 'stop-for-a-human' }] } },
      { ...base, status: 'complete', humanNeeded: false, autoGate: { ...idle, deciding: true } },
    );
    expect(pill.tone).not.toBe('await');
  });
});

describe('start(repoKey) runs what a press of Start runs', () => {
  const started = (extra: Partial<FlowStateView> = {}): FlowStateView => ({
    stepName: '/repo-step',
    runStarted: 'started',
    steps: ['/repo-step'],
    stepRuns: ['runs'],
    decisions: {},
    position: 1,
    total: 1,
    status: 'in_progress',
    ...extra,
  });

  it("shows the start view's notice inline once it settles", async () => {
    const deps = { ...fakeFlow(), start: vi.fn(async () => started({ notice: 'scripted start notice' })) };
    const strip = createFlowStrip(host, deps);
    strip.onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()?.textContent).toBe('Start'));

    await strip.start('/repo');

    expect(host.textContent).toContain('scripted start notice');
  });

  it('hands a start view carrying a step-entry prompt to the input modal once it settles', async () => {
    const prompt = { inputs: [{ name: 'note', type: 'text' }], bootstrap: '' };
    const prompts: Array<FlowStateView['prompt'] | null> = [];
    const deps = {
      ...fakeFlow(),
      start: vi.fn(async () => started({ prompt })),
      onPrompt: (p: FlowStateView['prompt'] | null) => void prompts.push(p),
    };
    const strip = createFlowStrip(host, deps);
    strip.onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()?.textContent).toBe('Start'));

    await strip.start('/repo');

    expect(prompts).toEqual([prompt]);
  });

  it('signals FLOW_CHANGED_EVENT once it settles, so the todo overlay re-pulls', async () => {
    const strip = createFlowStrip(host, fakeFlow());
    strip.onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()?.textContent).toBe('Start'));
    let fired = 0;
    const onChanged = (): void => void (fired += 1);
    window.addEventListener(FLOW_CHANGED_EVENT, onChanged);

    try {
      await strip.start('/repo');
    } finally {
      window.removeEventListener(FLOW_CHANGED_EVENT, onChanged);
    }

    expect(fired).toBe(1);
  });

  it('starts the repository it is given, not the one the strip shows, and leaves the shown one unstarted', async () => {
    const strip = createFlowStrip(host, fakeFlow());
    strip.onRepoChanged('/repo-b');
    await vi.waitFor(() => expect(control()?.textContent).toBe('Start'));

    await strip.start('/repo-a');
    const shownAfterStart = control()?.textContent;
    strip.onRepoChanged('/repo-a');
    await vi.waitFor(() => expect(stepName()).toBe('/repo a step'));

    expect({ shownAfterStart, repoA: control()?.textContent }).toEqual({ shownAfterStart: 'Start', repoA: 'Advance' });
  });

  it('reports a failed start as a failed Start press does, and settles without rejecting', async () => {
    const errors: string[] = [];
    const deps = {
      ...fakeFlow(),
      start: vi.fn(async (): Promise<FlowStateView> => {
        throw new Error('scripted start failure');
      }),
      onError: (reason: string) => void errors.push(reason),
    };
    const strip = createFlowStrip(host, deps);
    strip.onRepoChanged('/repo');
    await vi.waitFor(() => expect(control()?.textContent).toBe('Start'));

    const outcome = await strip.start('/repo').then(
      () => 'settled',
      () => 'rejected',
    );

    expect({ outcome, errors }).toEqual({ outcome: 'settled', errors: ['scripted start failure'] });
  });
});

describe('flow status strip — a branched flow (§24.2.3)', () => {
  const render = async (view: Omit<FlowStateView, 'stepName' | 'runStarted' | 'total' | 'decisions'> & { decisions?: FlowStateView['decisions'] }): Promise<void> => {
    createFlowStrip(host, {
      state: vi.fn(
        async (): Promise<FlowStateView> => ({
          ...view,
          stepName: view.steps[view.position - 1],
          runStarted: 'started',
          total: view.steps.length,
          decisions: view.decisions ?? {},
        }),
      ),
      start: vi.fn(),
      advance: vi.fn(),
      restart: vi.fn(),
      undo: vi.fn(),
      terminate: vi.fn(),
      provideInput: vi.fn(),
      onStatusBar: vi.fn(),
      onStateChanged: noopSub,
    }).onRepoChanged('/repo');
    await vi.waitFor(() => expect(stations().length).toBeGreaterThan(0));
  };
  const names = (): Array<string | null | undefined> => stations().map((s) => s.querySelector('.nm')?.textContent);
  const undecided = { steps: ['d', 'x', 'y', 'z'], stepRuns: ['runs', 'unresolved', 'unresolved', 'runs'] satisfies StepRun[], position: 1, status: 'in_progress' as const };

  it('an unresolved branch hides its steps behind one marker line', async () => {
    await render(undecided);
    expect(names()).toEqual(['Not started', 'D', 'next steps depend on the verdict', 'Z', 'Completed']);
  });

  it('the header shows no count while a later step is unresolved', async () => {
    await render(undecided);
    expect(sect()).not.toMatch(/\d+ \/ \d+/);
  });

  it('marks the current step for assistive technology while the header shows no count', async () => {
    await render({ ...undecided, position: 1 });
    const current = stations().filter((s) => s.getAttribute('aria-current') === 'step');
    expect(current.map((s) => s.querySelector('.nm')?.textContent)).toEqual(['D']);
  });

  it('marks no step current before the run starts or after it ends', async () => {
    await render({ ...undecided, status: 'not_started' });
    expect(stations().filter((s) => s.hasAttribute('aria-current'))).toEqual([]);
  });

  it('skipped steps are not shown and the count covers only shown stations', async () => {
    await render({ steps: ['d', 'x', 'y', 'z'], stepRuns: ['runs', 'skipped', 'runs', 'runs'], position: 3, status: 'in_progress' });
    expect(sect()).toBe('Flow — step 3 / 5');
    expect(names()).not.toContain('X');
  });

  it('an unbranched flow keeps today\'s header', async () => {
    await render({ steps: ['p', 'q'], stepRuns: ['runs', 'runs'], position: 1, status: 'in_progress' });
    expect(sect()).toBe('Flow — step 2 / 4');
  });

  it('the current step stays on the rail while its own condition is unsettled', async () => {
    await render({ steps: ['d', 'x', 'y', 'z'], stepRuns: ['runs', 'unresolved', 'unresolved', 'runs'], position: 2, status: 'in_progress' });
    expect(names()).toEqual(['Not started', 'D', 'X', 'next steps depend on the verdict', 'Z', 'Completed']);
    expect(stateOf(2)).toBe('active');
  });

  it('the deciding station shows its decision as a tag', async () => {
    const decided = { steps: ['d', 'x', 'y', 'z'], stepRuns: ['runs', 'skipped', 'runs', 'runs'] satisfies StepRun[], position: 3, status: 'in_progress' as const };
    await render({ ...decided, decisions: { d: { value: 'b', note: 'feature request' } } });
    expect(stations()[1].textContent).toContain('b · feature request');
    expect(names()).toEqual(['Not started', 'D', 'Y', 'Z', 'Completed']);
    host.replaceChildren();
    await render({ ...decided, decisions: { d: { value: 'b' } } });
    expect(stations()[1].textContent).toBe('Db');
  });
});

// #29 — each flow step's station carries its token total, and the run total sits under the step list.
describe('flow strip token counts', () => {
  type StepCounts = Extract<NonNullable<FlowTokensView['steps'][number]>, { state: 'counted' }>;
  // Each step's 4 kinds add up to a total chosen so no two totals share their rail abbreviation.
  const step = (cacheRead: number, cacheWrite: number, input: number, output: number, billed = true): StepCounts => ({
    state: 'counted',
    billed,
    kinds: {
      cacheRead: { reported: 'all', n: cacheRead },
      cacheWrite: { reported: 'all', n: cacheWrite },
      input: { reported: 'all', n: input },
      output: { reported: 'all', n: output },
    },
  });
  const PLAN_812K = step(800_000, 12_000, 300, 45);
  const BUILD_4M5 = step(4_000_000, 450_000, 40_000, 10_000);
  const IDLE = step(0, 0, 0, 0, false);
  const run = (cacheRead: number, cacheWrite: number, input: number, output: number): FlowTokensView['run'] => ({
    state: 'counted',
    someStepsUnavailable: false,
    kinds: step(cacheRead, cacheWrite, input, output).kinds,
  });
  const text = (el: Element): string => (el.textContent ?? '').replace(/\s+/g, ' ').trim();

  const view = (status: FlowStatus, position: number, tokens?: FlowTokensView): FlowStateView => ({
    stepName: ['plan', 'build', 'ship'][position - 1],
    runStarted: 'started',
    steps: ['plan', 'build', 'ship'],
    stepRuns: ['runs', 'runs', 'runs'],
    decisions: {},
    position,
    total: 3,
    status,
    ...(tokens === undefined ? {} : { tokens }),
  });

  function mount(first: FlowStateView) {
    let current = first;
    let fire: () => void = () => {};
    const state = vi.fn(async () => current);
    createFlowStrip(host, {
      ...fakeFlow(),
      state,
      onStateChanged: vi.fn((cb: () => void) => {
        fire = cb;
        return () => {};
      }),
    }).onRepoChanged('/repo');
    return {
      push: async (next: FlowStateView) => {
        const pulls = state.mock.calls.length;
        current = next;
        fire();
        await vi.waitFor(() => expect(state.mock.calls.length).toBeGreaterThan(pulls));
      },
    };
  }

  it('shows each entered step\'s abbreviated total, a dash for a step not entered, the run total, and marks the open step counting', async () => {
    mount(view('in_progress', 2, { steps: [PLAN_812K, BUILD_4M5, null], counting: 1, run: run(4_800_000, 462_000, 40_300, 10_045) }));
    await vi.waitFor(() => railRunTotalIn(host));

    expect({
      plan: text(railTotalIn(host, 'Plan')),
      build: text(railTotalIn(host, 'Build')),
      ship: text(railTotalIn(host, 'Ship')),
      run: text(railRunTotalIn(host)),
    }).toEqual({ plan: '812.3k', build: '4.5M counting', ship: '—', run: '5.3M' });
  });

  it('marks a total partly reported, after its figure, when a kind behind it was not or only partly reported, in its accessible text', async () => {
    const notReported: StepCounts = { ...step(9_000, 0, 140, 260), kinds: { ...step(9_000, 0, 140, 260).kinds, cacheWrite: { reported: 'none' } } };
    const partly: StepCounts = { ...step(8_000, 0, 85, 150), kinds: { ...step(8_000, 0, 85, 150).kinds, cacheWrite: { reported: 'some', n: 400 } } };
    const total: FlowTokensView['run'] = { state: 'counted', someStepsUnavailable: false, kinds: { ...step(17_000, 0, 225, 410).kinds, cacheWrite: { reported: 'some', n: 400 } } };
    mount(view('in_progress', 2, { steps: [notReported, partly, null], counting: 1, run: total }));
    await vi.waitFor(() => railRunTotalIn(host));

    expect({
      plan: accessibleTextOf(railTotalIn(host, 'Plan')),
      build: accessibleTextOf(railTotalIn(host, 'Build')),
      run: accessibleTextOf(railRunTotalIn(host)),
      visibleBuild: text(railTotalIn(host, 'Build')),
    }).toEqual({ plan: '9.4k partly reported', build: '8.6k partly reported counting', run: '18.0k partly reported', visibleBuild: '8.6k partly reported counting' });
  });

  it('shows unavailable on an unavailable step\'s station, and the run total of the counted steps marked incomplete, in their accessible text', async () => {
    const total: FlowTokensView['run'] = { state: 'counted', someStepsUnavailable: true, kinds: PLAN_812K.kinds };
    mount(view('in_progress', 2, { steps: [PLAN_812K, { state: 'unavailable' }, null], counting: 1, run: total }));
    await vi.waitFor(() => railRunTotalIn(host));

    expect({
      build: accessibleTextOf(railTotalIn(host, 'Build')),
      ship: text(railTotalIn(host, 'Ship')),
      run: accessibleTextOf(railRunTotalIn(host)),
      visibleRun: text(railRunTotalIn(host)),
    }).toEqual({ build: 'unavailable counting', ship: '—', run: '812.3k incomplete', visibleRun: '812.3k incomplete' });
  });

  it('marks a run total both partly reported and incomplete, and shows it unavailable when no entered step can be counted', async () => {
    const both: FlowTokensView['run'] = { state: 'counted', someStepsUnavailable: true, kinds: { ...step(9_000, 0, 140, 260).kinds, cacheWrite: { reported: 'none' } } };
    const r = mount(view('in_progress', 2, { steps: [step(9_000, 0, 140, 260), { state: 'unavailable' }, null], counting: 1, run: both }));
    await vi.waitFor(() => railRunTotalIn(host));
    const partlyAndIncomplete = accessibleTextOf(railRunTotalIn(host));

    await r.push(view('in_progress', 2, { steps: [{ state: 'unavailable' }, { state: 'unavailable' }, null], counting: 1, run: { state: 'unavailable' } }));
    await vi.waitFor(() => expect(text(railRunTotalIn(host))).toBe('unavailable'));

    expect({ partlyAndIncomplete, plan: text(railTotalIn(host, 'Plan')) }).toEqual({ partlyAndIncomplete: '9.4k partly reported incomplete', plan: 'unavailable' });
  });

  it('shows 0 for an entered step that billed nothing', async () => {
    mount(view('in_progress', 2, { steps: [PLAN_812K, IDLE, null], counting: 1, run: run(800_000, 12_000, 300, 45) }));
    await vi.waitFor(() => railRunTotalIn(host));
    expect(text(railTotalIn(host, 'Build'))).toBe('0 counting');
  });

  it('keeps each count on its own step when a skipped step is left off the rail', async () => {
    mount({ ...view('in_progress', 3, { steps: [PLAN_812K, null, BUILD_4M5], counting: 2, run: run(4_800_000, 462_000, 40_300, 10_045) }), stepRuns: ['runs', 'skipped', 'runs'] });
    await vi.waitFor(() => railRunTotalIn(host));
    expect({ plan: text(railTotalIn(host, 'Plan')), ship: text(railTotalIn(host, 'Ship')) }).toEqual({ plan: '812.3k', ship: '4.5M counting' });
  });

  it('marks no step counting once the flow is complete, and keeps every count', async () => {
    mount(view('done', 3, { steps: [PLAN_812K, BUILD_4M5, IDLE], counting: null, run: run(4_800_000, 462_000, 40_300, 10_045) }));
    await vi.waitFor(() => railRunTotalIn(host));
    expect([...['Plan', 'Build', 'Ship'].map((s) => text(railTotalIn(host, s))), text(railRunTotalIn(host))]).toEqual(['812.3k', '4.5M', '0', '5.3M']);
  });

  it('shows dashes on every station and the run total while the flow has not started', async () => {
    mount(view('not_started', 1, { steps: [null, null, null], counting: null, run: null }));
    await vi.waitFor(() => railRunTotalIn(host));
    expect([...['Plan', 'Build', 'Ship'].map((s) => text(railTotalIn(host, s))), text(railRunTotalIn(host))]).toEqual(['—', '—', '—', '—']);
  });

  it('shows no count on any station and no run total when the view carries no counts', async () => {
    mount(view('in_progress', 2));
    await vi.waitFor(() => railStationIn(host, 'Ship'));
    expect(railCountsIn(host, ['Plan', 'Build', 'Ship'])).toHaveLength(0);
  });

  it('a push that changes only the counts updates them in place, keeping focus on the control the user is on', async () => {
    const { push } = mount(view('in_progress', 2, { steps: [PLAN_812K, IDLE, null], counting: 1, run: run(800_000, 12_000, 300, 45) }));
    await vi.waitFor(() => expect(control()).not.toBeNull());
    const advance = control()!;
    advance.focus();

    await push(view('in_progress', 2, { steps: [PLAN_812K, BUILD_4M5, null], counting: 1, run: run(4_800_000, 462_000, 40_300, 10_045) }));

    await vi.waitFor(() => expect(text(railTotalIn(host, 'Build'))).toBe('4.5M counting'));
    expect({ run: text(railRunTotalIn(host)), focusKept: document.activeElement === advance && advance.isConnected }).toEqual({ run: '5.3M', focusKept: true });
  });

  it('hands the step names and counts to the docked panel, on a render and on a push that changes only the counts', async () => {
    const onPanelState = vi.fn();
    let current = view('in_progress', 2, { steps: [PLAN_812K, IDLE, null], counting: 1, run: run(800_000, 12_000, 300, 45) });
    let fire: () => void = () => {};
    createFlowStrip(host, {
      ...fakeFlow(),
      state: vi.fn(async () => current),
      onStateChanged: vi.fn((cb: () => void) => {
        fire = cb;
        return () => {};
      }),
      onPanelState,
    }).onRepoChanged('/repo');
    await vi.waitFor(() => expect(onPanelState).toHaveBeenCalled());
    const rendered = onPanelState.mock.calls.at(-1)![3];

    const later = { steps: [PLAN_812K, BUILD_4M5, null], counting: 1, run: run(4_800_000, 462_000, 40_300, 10_045) };
    const calls = onPanelState.mock.calls.length;
    current = view('in_progress', 2, later);
    fire();
    await vi.waitFor(() => expect(onPanelState.mock.calls.length).toBeGreaterThan(calls));

    expect({ rendered, pushed: onPanelState.mock.calls.at(-1)![3] }).toEqual({
      rendered: { steps: ['plan', 'build', 'ship'], tokens: { steps: [PLAN_812K, IDLE, null], counting: 1, run: run(800_000, 12_000, 300, 45) } },
      pushed: { steps: ['plan', 'build', 'ship'], tokens: later },
    });
  });

  it('hands the docked panel no counts when the view carries none', async () => {
    const onPanelState = vi.fn();
    createFlowStrip(host, { ...fakeFlow(), state: vi.fn(async () => view('in_progress', 2)), onPanelState }).onRepoChanged('/repo');
    await vi.waitFor(() => expect(onPanelState).toHaveBeenCalled());
    expect(onPanelState.mock.calls.at(-1)![3]).toBeUndefined();
  });

  it('keeps every count out of the strip\'s announcing live region', async () => {
    mount(view('in_progress', 2, { steps: [PLAN_812K, IDLE, null], counting: 1, run: run(800_000, 12_000, 300, 45) }));
    await vi.waitFor(() => railRunTotalIn(host));
    host.setAttribute('aria-live', 'polite');
    const counts = railCountsIn(host, ['Plan', 'Build', 'Ship']);
    expect(counts.map((c) => c.closest('[aria-live]')?.getAttribute('aria-live'))).toEqual(['off', 'off', 'off', 'off']);
  });
});
