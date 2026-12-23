import { ACTED_SIDE_EFFECT_KINDS, APPROVE_OPTION, REQUEST_CHANGES_OPTION } from '../shared/engineCapabilities/loop';
import { isOneOf } from '../shared/oneOf';
// The §27 human-gate decision executor (§27.9/§27.13 / N5): it writes app-owned loop state and resolves
// gate refs from the flow's typed inputs (AC8/§27.15).

import type { GateDecisionOption } from '../shared/ipc';
import { gateDecisionAuditCmd, type GateDecider, type GateDecisionAuditKind } from '../shared/audit';
import type { AutoHaltReason } from '../shared/gateAuthority';
import { validFeedback, validInstruction, type AppLoopRunState } from './appLoopState';
import type { RunPickup } from './trustedPickups';
import { isAdoptedPickup } from '../shared/appBootstrap';
import type {
  GateSideEffect,
  LoopDefV2,
  LoopDefV2Result,
} from './loopDefV2';
import type { EpicGateOutcome } from './epicPromotion';
import type { AppGateSideEffectCtx, RunAppGateSideEffect } from './appGateGithub';
import type { RunAppGateCommitSideEffect } from './appGateCommit';
import type { RunAppGatePush } from './appGatePush';
import { stripStatusControlChars } from '../shared/loopStatus';
import { errMsg } from './errno';
import { approveEndsSliceBrief } from './sliceBriefReader';
import type { SectionedReport } from './reportSections';
import { decisionProblemText, type DecisionProblem, type FlowDecision } from '../shared/flowBranch';
import type { FlowInputValidation } from './flow';
import type { StepDecisionRead } from './stepDecision';

/** The refs (§24.2.3 T7) an approve side-effect acts on, resolved from the flow view — a §27 step sources
 *  these only from the flow's typed inputs (§27.15). */
export interface AppGateRefs {
  pr: number | null;
  ticket: number | null;
  /** The run's trusted pickup: a ticket run's, or an adopting run's. */
  pickup: RunPickup | null;
}

/** The executor's injection seam — each member a domain concept, not a mechanism (CODE-STANDARDS seam rule),
 *  so the decision logic runs under fakes with no PTY while the composition root wires the real ports. */
export interface AppGateDecisionDeps {
  validateEntryInputs?(repoDir: string, decision?: FlowDecision): FlowInputValidation;
  readRunState(repoDir: string): AppLoopRunState | null;
  resolveDef(repoDir: string, loopName: string): LoopDefV2Result;
  refs(repoDir: string): AppGateRefs;
  runSideEffect: RunAppGateSideEffect;
  /** §28.3 — the `commit` side-effect port: a local `git commit` carrying the descriptor's phase label. */
  runCommitSideEffect: RunAppGateCommitSideEffect;
  /** §28.3 */
  runPushSideEffect: RunAppGatePush;
  /** §27.13 */
  failureHoldsGate(repoDir: string, step: string): boolean;
  persistAccept(repoDir: string, state: AppLoopRunState): void;
  /** §27.10 — rebuild a report from the section files its steps wrote; throws when it cannot. */
  assembleReport(repoDir: string, report: SectionedReport): void;
  advanceFlow(repoDir: string, step: string): void;
  /** The decision `step` wrote through `def`'s decision output, read when its gate is approved (§18.2). */
  readStepDecision(repoDir: string, step: string, def: LoopDefV2): StepDecisionRead;
  /** Record `step`'s decision on the flow, counted once the accept of gate turn `turnKey` persists; null when the
   *  flow does not now hold it. */
  recordDecision(repoDir: string, step: string, turnKey: string, decision: FlowDecision): RecordedDecision | null;
  /** §25.5 */
  auditDecision(repoDir: string, step: string, value: string): void;
  /** §28.4.1 — on an approve whose `def` declares the `plan` output, re-source the `slices` flow input from that
   *  plan WITHOUT re-entering the step; a later planning approve overwrites an earlier one (§28.8.1). Best-effort
   *  — the caller wraps it, never aborting the advance. */
  sourceSliceCount(repoDir: string, def: LoopDefV2): void;
  /** §28.4.2 — the human back-to-red control: re-enter the current slice's RED step, preserving the slice
   *  count (a domain port the composition root wires to flow.reopenSlice inside a §25 transition). Like the
   *  redo/polish family it is NOT approve — no accept, no advance — the flow jumps back and RED re-runs.
   *  Returns whether the flow is now back at its return step. `reopened` runs once it is and before the
   *  re-entry is recorded (§25), so the decision entry lands in the gate's step window, not RED's. */
  reopenSlice(repoDir: string, reopened: () => void): boolean;
  /** §28.4.2 — persist the operator's brief for the slice about to be reopened (the composition root keys it to
   *  the current slice). Throws when it cannot be written; the executor then does not reopen. */
  recordSliceBrief(repoDir: string, fromStep: string, text: string): void;
  /** §28.4.2 — drop the slice brief: on a failed reopen (rollback) and when its last reader is approved. */
  clearSliceBrief(repoDir: string): void;
  /** §28.4.2 — the step a back-to-red decision returns the repo's flow to, or null when its flow names none. */
  reopenStep(repoDir: string): string | null;
  /** §28.7 — classify an approve at the epic gate. The caller fires the §25 preview audit IFF the outcome is
   *  `preview-raised`; a `blocked` or `preview-raised` outcome holds the gate (neither accepted nor advanced). */
  maybeBeginEpicPromotion(repoDir: string, def: LoopDefV2, step: string, turnKey: string, decider?: GateDecider): EpicGateOutcome;
  /** §27.9/§19.4 (AC4) — request-changes re-enters the review-and-fix round carrying the operator's feedback
   *  (a domain port the composition root wires to the §27 engine). It is NOT approve: the flow does not
   *  advance and no gh side-effect runs — the loop returns to iterate on the step. Returns whether the round
   *  was actually started: `false` means the engine dropped it (runner mid-turn, or the gate raced out), which
   *  runAppGateDecision returns to its caller so the still-open composer keeps the feedback for a retry. */
  deliverFeedback(repoDir: string, step: string, turnKey: string, feedback: string): boolean;
  /** §27.9/AC5 — redo re-enters the WORK turn on a clean slate carrying the operator's instruction (a domain
   *  port the composition root wires to the §27 engine). Like deliverFeedback it is NOT approve: the flow does
   *  not advance and no gh side-effect runs. Returns whether the work turn re-entered — `false` means the engine
   *  dropped it (runner mid-turn, gate raced out, or a polish stand-down), which the two-way caller returns so
   *  the still-open redo composer keeps the instruction for a retry. */
  deliverRedo(repoDir: string, step: string, turnKey: string, instruction: string): boolean;
  /** §27.9/AC6 — enter the polish stand-down for `step`: the orchestrator stops injecting and the operator
   *  takes the keyboard. App-owned loop state only; persisted so it survives a relaunch.
   *  Throws only when the loop area is unresolvable (a planted symlink) — the caller keeps that off the flow. */
  enterPolish(repoDir: string, step: string): void;
  /** §27.9/AC6 — end the polish stand-down. Approve is the one lever that clears it (best-effort; an absent
   *  stand-down is already the cleared state). */
  clearPolish(repoDir: string): void;
  audit(repoDir: string, cmd: string, exit: number | null): void;
  emitError(reason: string): void;
  /** §28.3 — surface a benign completed no-op (nothing-to-commit) to the operator as a notice, framed so
   *  it never reads as a failure. Same operator channel as emitError, distinct severity (`kind: 'notice'`). */
  emitNotice(reason: string): void;
  /** §28.5.1 — record the phase-commit `sha` a `commit` side-effect returned, under the `branch` it landed on, as
   *  the baseline the next phase's frozen check diffs from. The BRANCH (not the flow step) is the key: §28.4's
   *  RED/GREEN/refactor phase-loops are DISTINCT flow steps sharing one branch, so a step key would mismatch every
   *  cross-phase read; the branch is their phase-stable slice identity (both sourced from the commit result, never
   *  re-derived). A domain seam (never `writeAppLoopState`). The raw store is fail-loud (throws on an FS/loop-area
   *  error); the executor wraps THIS call best-effort itself (as it does its `gh`/clear-polish side-effects). */
  recordBaseline(repoDir: string, branch: string, sha: string): void;
  onViewChanged(): void;
}

/** A decision the flow now holds; `undo` takes it back, false while the flow still holds it. */
export interface RecordedDecision {
  undo(): boolean;
}

interface DecisionFlow<Recorded> {
  recordDecision(repoDir: string, step: string, gateTurn: string, decision: FlowDecision): Recorded | null;
  withdrawDecision(repoDir: string, step: string, recorded: Recorded): boolean;
}

export function recordOnFlow<Recorded>(flow: DecisionFlow<Recorded>): AppGateDecisionDeps['recordDecision'] {
  return (repoDir, step, turnKey, decision) => {
    const recorded = flow.recordDecision(repoDir, step, turnKey, decision);
    if (recorded === null) return null;
    return { undo: () => flow.withdrawDecision(repoDir, step, recorded) };
  };
}

export function resolveGateSideEffectBodyFile(
  def: LoopDefV2,
  sideEffect: GateSideEffect,
): string | null {
  const artifact =
    typeof sideEffect.args.artifact === 'string'
      ? sideEffect.args.artifact
      : null;
  if (artifact === null) return null;
  return (
    [...def.inputs, ...def.outputs].find(
      (binding) => binding.id === artifact,
    )?.path ?? null
  );
}

export type GateApproveOutcome =
  | { kind: 'input-invalid'; reason: string }
  | { kind: 'advanced'; effectFailures: string[] }
  | { kind: 'held'; effectFailures: string[] }
  | { kind: 'preview-raised' }
  | { kind: 'blocked' }
  | { kind: 'refused'; reason: string }
  | { kind: 'accept-failed'; reason: string }
  | { kind: 'abandoned' }
  | { kind: 'run-ended' }
  | { kind: 'refused-late'; reasons: AutoHaltReason[] }
  | { kind: 'decision-held'; value: string }
  | { kind: 'decision-invalid'; problem: DecisionProblem }
  | { kind: 'stood-down' };

export type ApproveClaim = { ok: true } | { ok: false; abandoned: true } | { ok: false; runEnded: true } | { ok: false; reasons: AutoHaltReason[] };

export type ApproveDecider =
  | { kind: 'human' }
  | { kind: 'engine'; boundLoop: string; humanAttempted(): boolean; claimAccept(): ApproveClaim };

export const HUMAN_DECIDER: ApproveDecider = { kind: 'human' };

/** Execute a §27 human-gate decision for the step+turn identity it names. Inert (no state change, no advance)
 *  unless the persisted gate matches that identity, is AT the gate (a verdict reached), and the option is one
 *  the bound def declares. */
export type GateDecisionOutcome = { taken: true } | { taken: false; reason: string };

export async function runAppGateDecision(
  repoDir: string,
  step: string,
  turnKey: string,
  option: GateDecisionOption,
  deps: AppGateDecisionDeps,
  note?: string,
): Promise<boolean> {
  return (await runAppGateDecisionOutcome(repoDir, step, turnKey, option, deps, note)).taken;
}

export async function runAppGateDecisionOutcome(
  repoDir: string,
  step: string,
  turnKey: string,
  option: GateDecisionOption,
  deps: AppGateDecisionDeps,
  note?: string,
): Promise<GateDecisionOutcome> {
  if (option === APPROVE_OPTION) {
    const outcome = await runAppApprove(repoDir, step, turnKey, deps, HUMAN_DECIDER);
    return outcome.kind === 'advanced' ? { taken: true } : { taken: false, reason: `Approve was not taken: ${outcome.kind}` };
  }
  const humanAudit = (kind: GateDecisionAuditKind, exit: number, detail?: string): void =>
    deps.audit(repoDir, gateDecisionAuditCmd(kind, option, detail, 'human'), exit);
  const run = deps.readRunState(repoDir);
  // §6/AC7
  if (!run || run.step !== step || run.turnKey !== turnKey) return { taken: false, reason: 'The gate is no longer available for this decision.' };
  if (run.status !== 'complete' || run.verdict === undefined) return { taken: false, reason: 'The gate is no longer available for this decision.' };

  const r = deps.resolveDef(repoDir, run.loop);
  if (!r.ok) return { taken: false, reason: 'The gate is no longer available for this decision.' };
  // AC9
  const gateOpt = r.def.gate.find((g) => g.option === option);
  if (!gateOpt) return { taken: false, reason: 'The gate is no longer available for this decision.' };

  switch (option) {
    // §27.9/§19.4 (AC4) — request-changes is not approve: a blank note fires no round, and the delivered/dropped
    // result is RETURNED so the two-way caller (the feedback composer) holds open and keeps the human's feedback
    // on a drop rather than losing it. A drop is audited (never a false-success exit 0); the caller surfaces it.
    case REQUEST_CHANGES_OPTION: {
      const feedback = validFeedback(note);
      if (feedback === undefined) return { taken: false, reason: 'The gate is no longer available for this decision.' };
      if (deps.deliverFeedback(repoDir, step, turnKey, feedback)) {
        humanAudit('decision', 0);
        return { taken: true };
      }
      humanAudit('decision-dropped', 1, 'the loop was busy');
      return { taken: false, reason: 'The loop was busy; resend the feedback or instruction.' };
    }
    // §27.9/AC5 — redo is request-changes' clean-slate twin: the note carries the human's instruction, the
    // delivered/dropped result is RETURNED so the two-way caller (the redo composer) holds open and keeps the
    // instruction on a drop, and a blank note fires nothing.
    case 'redo': {
      const instruction = validInstruction(note);
      if (instruction === undefined) return { taken: false, reason: 'The gate is no longer available for this decision.' };
      if (deps.deliverRedo(repoDir, step, turnKey, instruction)) {
        humanAudit('decision', 0);
        return { taken: true };
      }
      humanAudit('decision-dropped', 1, 'the loop was busy');
      return { taken: false, reason: 'The loop was busy; resend the feedback or instruction.' };
    }
    // §27.9/AC6 — polish stands the orchestrator down: write app-owned loop state only.
    // Best-effort — an unresolvable loop area (a planted symlink) must not crash the decision path; it is surfaced
    // and the operator can retry (§27.9.1 N9b.5(d)).
    case 'polish': {
      let result: GateDecisionOutcome = { taken: true };
      try {
        deps.enterPolish(repoDir, step);
        humanAudit('decision', 0);

      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        deps.emitError(`could not enter polish: ${reason}`);
        result = { taken: false, reason: `Could not enter polish: ${reason}` };
      }
      deps.onViewChanged();
      return result;
    }
    // §28.4.2 — back-to-red is the human counterpart to §28.4.1's automatic loop-back: it re-enters the current
    // slice's RED step (reopenSlice) so the operator can redo missed work. Like polish it carries no note to lose:
    // it neither accepts nor advances — the flow jumps back and the loop re-runs from RED. Best-effort like polish
    // (CWE-703/755): a throwing reopen (the flow-state write cannot land) is surfaced and the operator can retry,
    // never rejecting the decision path.
    case 'back-to-red': {
      const brief = validInstruction(note?.trim());
      if (brief !== undefined) {
        try {
          deps.recordSliceBrief(repoDir, step, brief);
        } catch (e) {
          deps.emitError(`could not save the back-to-RED brief: ${e instanceof Error ? e.message : String(e)}`);
          deps.onViewChanged();
          return { taken: false, reason: 'The gate is no longer available for this decision.' };
        }
      }
      let reopened = false;
      let failure = 'the flow is not at a step that can return to RED';
      try {
        reopened = deps.reopenSlice(repoDir, () => humanAudit('decision', 0));
      } catch (e) {
        failure = e instanceof Error ? e.message : String(e);
      }
      if (!reopened) {
        if (brief !== undefined) deps.clearSliceBrief(repoDir);
        deps.emitError(`could not reopen the slice: ${failure}`);
      }
      deps.onViewChanged();
      return reopened ? { taken: true } : { taken: false, reason: failure };
    }
    case 'impasse':
      return { taken: false, reason: 'The gate is no longer available for this decision.' };
    default: {
      const unhandled: never = option;
      return unhandled;
    }
  }
}

/** The approve operation both deciders invoke (§27.9.1 N9b.5(c)): the same identity check, accept, effects,
 *  audit and advance, returning the outcome the engine branches on. Every entry carries its decider (N9b.9). */
export async function runAppApprove(repoDir: string, step: string, turnKey: string, deps: AppGateDecisionDeps, decider: ApproveDecider): Promise<GateApproveOutcome> {
  const option: GateDecisionOption = APPROVE_OPTION;
  const by: GateDecider = decider.kind;
  const effectFailures: string[] = [];
  const gateAudit = (kind: GateDecisionAuditKind, exit: number, detail?: string): void => {
    deps.audit(repoDir, gateDecisionAuditCmd(kind, option, detail, by), exit);
    if (exit !== 0) effectFailures.push(`${kind}: ${detail ?? ''}`);
  };

  if (decider.kind === 'engine' && decider.humanAttempted()) return { kind: 'stood-down' };
  const run = deps.readRunState(repoDir);
  // §6/AC7
  if (!run || run.step !== step || run.turnKey !== turnKey) return { kind: 'refused', reason: 'the run-state no longer matches the gate' };
  if (run.status !== 'complete' || run.verdict === undefined) return { kind: 'refused', reason: 'the run-state is not at a verdict gate' };
  // §27.9.1 N9b.5(b) — the run-state is never the authority for which loop is being approved.
  if (decider.kind === 'engine' && run.loop !== decider.boundLoop) return { kind: 'refused', reason: `the run-state names loop ${run.loop}, not the Start-bound ${decider.boundLoop}` };

  const r = deps.resolveDef(repoDir, run.loop);
  if (!r.ok) return { kind: 'refused', reason: r.reason };
  // AC9
  const gateOpt = r.def.gate.find((g) => g.option === option);
  if (!gateOpt) return { kind: 'refused', reason: 'the def declares no approve option' };
  const decisionRead = deps.readStepDecision(repoDir, run.step, r.def);
  if (decisionRead.kind === 'invalid') {
    if (decider.kind === 'engine') return { kind: 'decision-invalid', problem: decisionRead.problem };
    const reason = decisionProblemText(decisionRead.problem);
    deps.emitError(reason);
    return { kind: 'refused', reason };
  }
  const inputs = deps.validateEntryInputs?.(repoDir, decisionRead.kind === 'ok' ? decisionRead.decision : undefined);
  if (inputs && !inputs.valid) return { kind: 'input-invalid', reason: inputs.reason };
  // §27.9.1 N9b.6(m)
  if (decider.kind === 'engine' && decisionRead.kind === 'ok' && decisionRead.haltsAuto) return { kind: 'decision-held', value: decisionRead.decision.value };

  // §28.7 — an epic plan intercepts here: intercepted-and-held, not a reject. The `blocked` branch surfaces no
  // error of its own — the coordinator already surfaced it before returning.
  const epicOutcome = deps.maybeBeginEpicPromotion(repoDir, r.def, run.step, run.turnKey, by);
  switch (epicOutcome.kind) {
    case 'preview-raised':
      gateAudit('epic-promotion-preview', 0);
      deps.onViewChanged();
      return { kind: 'preview-raised' };
    case 'blocked':
      deps.onViewChanged();
      return { kind: 'blocked' };
    case 'not-epic':
      break;
    default: {
      const unhandled: never = epicOutcome;
      return unhandled;
    }
  }

  // §27.9.1 N9b.5(e) — the one atomic abandon-or-proceed decision, immediately before the accept persists.
  if (decider.kind === 'engine') {
    const claim = decider.claimAccept();
    if (!claim.ok) {
      if ('abandoned' in claim) return { kind: 'abandoned' };
      if ('runEnded' in claim) return { kind: 'run-ended' };
      return { kind: 'refused-late', reasons: claim.reasons };
    }
  }

  let recorded: RecordedDecision | null = null;
  if (decisionRead.kind === 'ok') {
    const value = decisionRead.decision.value;
    let reason: string | null = null;
    try {
      recorded = deps.recordDecision(repoDir, run.step, run.turnKey, decisionRead.decision);
      if (recorded === null) reason = `the flow did not record the decision "${value}"`;
    } catch (e) {
      reason = `could not record the decision "${value}": ${errMsg(e)}`;
    }
    if (reason !== null) {
      if (decider.kind === 'human') {
        deps.emitError(reason);
        deps.onViewChanged();
      }
      return { kind: 'refused', reason };
    }
  }
  const withdrawDecision = (): void => {
    if (recorded === null) return;
    try {
      if (!recorded.undo()) deps.emitError(`could not withdraw the decision this approve recorded at step ${run.step}; it does not count, since its gate was not accepted`);
    } catch (e) {
      deps.emitError(`could not withdraw the decision this approve recorded: ${errMsg(e)}`);
    }
  };

  let accepted = false;
  try {
    const refs = deps.refs(repoDir);
    /** False when the side-effect failed; an unknown kind is skipped. */
    const runEffect = async (se: GateSideEffect, notify: (notice: string) => void): Promise<boolean> => {
      if (!isOneOf(ACTED_SIDE_EFFECT_KINDS, se.kind)) return true;
      switch (se.kind) {
        case 'gh': {
          const action = typeof se.args.action === 'string' ? se.args.action : '';
          const ctx: AppGateSideEffectCtx = {
            pr: refs.pr,
            ticket: refs.ticket,
            bodyFile: resolveGateSideEffectBodyFile(r.def, se),
            pickup: refs.pickup,
          };
          try {
            const result = await deps.runSideEffect(action, ctx);
            if (result.outcome === 'no-target') {
              gateAudit('side-effect-skipped', 0, `${action}: ${result.reason}`);
              notify(`${action} skipped: ${result.reason}`);
            } else {
              gateAudit('side-effect', 0, action);
            }
            return true;
          } catch (e) {
            const reason = e instanceof Error ? e.message : String(e);
            gateAudit('side-effect-failed', 1, `${action}: ${reason}`);
            deps.emitError(`approve side-effect failed: ${reason}`);
            return false;
          }
        }
        case 'commit': {
          // §28.3 — the label is the descriptor's identity; the executor sources it from se.args and never
          // re-derives it from run-state/branch. An empty label is rejected by the port (surfaced as a failure).
          const label = typeof se.args.label === 'string' ? se.args.label : '';
          try {
            const result = await deps.runCommitSideEffect({ label, dirtyAtPhaseStart: [] });
            if (result.outcome === 'committed') {
              // The commit LANDED — audit its success first, so a later baseline failure can never re-attribute it.
              gateAudit('side-effect', 0, `commit: ${label}`);
              // §28.5.1 — record the phase-commit SHA as the next phase's frozen-tests baseline, under the branch it
              // landed on, from the value the side-effect returned (never a re-derived rev-parse). BEST-EFFORT in its OWN
              // try — the disjoint store's fail-loud contract must never abort the accept (§27.13/AC3) NOR be caught by
              // the commit `catch` below (that would falsely report the LANDED commit as a failed side-effect). A
              // failure is recorded distinctly + surfaced as a non-blocking notice (the accept succeeded). If NO
              // same-branch baseline is present the next phase's frozen check blocks (fail toward firing); a stale
              // same-branch baseline from a prior phase is NOT yet refused (tracked in #123), so recovery there is a phase re-run, not
              // an automatic block.
              try {
                deps.recordBaseline(repoDir, result.branch, result.sha);
              } catch (e) {
                const reason = e instanceof Error ? e.message : String(e);
                gateAudit('baseline-record-failed', 1, reason);
                deps.emitNotice(`the phase commit landed but its §28.5.1 baseline could not be recorded — re-run this phase to record it before the next phase's frozen check runs: ${reason}`);
              }
            } else {
              // §28.3 / AC3 — surface the benign no-op: a distinct audit outcome + a live notice. The notice
              // wording must never read as a failure.
              gateAudit('side-effect-skipped', 0, 'commit: nothing to commit');
              notify(`nothing to commit for the "${stripStatusControlChars(label).slice(0, 120)}" phase — no changes were staged; the step completed`);
            }
          } catch (e) {
            const reason = e instanceof Error ? e.message : String(e);
            gateAudit('side-effect-failed', 1, `commit: ${reason}`);
            deps.emitError(`approve side-effect failed: ${reason}`);
            return false;
          }
          // §28.3
          if (refs.pickup === null || isAdoptedPickup(refs.pickup)) return true;
          const branch = refs.pickup.branch;
          try {
            await deps.runPushSideEffect(branch);
            gateAudit('side-effect', 0, `push: ${branch}`);
            return true;
          } catch (e) {
            const reason = e instanceof Error ? e.message : String(e);
            gateAudit('side-effect-failed', 1, `push: ${branch}: ${reason}`);
            deps.emitError(`could not push ${branch} to the pull request: ${reason}`);
            return false;
          }
        }
        case 'promote':
          return true;
        default: {
          const unhandled: never = se.kind;
          return unhandled;
        }
      }
    };
    /** §27.10 — false when a report could not be rebuilt. */
    const assembleReports = (): boolean => {
      let ok = true;
      for (const o of r.def.outputs) {
        if (o.sectionsDir === undefined) continue;
        try {
          deps.assembleReport(repoDir, { path: o.path, sectionsDir: o.sectionsDir });
        } catch (e) {
          const reason = errMsg(e);
          deps.audit(repoDir, `§27 report ${o.id} could not be assembled: ${reason}`, 1);
          if (by === 'human') effectFailures.push(`report ${o.id}: ${reason}`);
          deps.emitError(`${o.id} could not be assembled from its step sections: ${reason}`);
          ok = false;
        }
      }
      return ok;
    };

    // §27.13
    const holds = decider.kind === 'human' && deps.failureHoldsGate(repoDir, step);
    const heldNotices: string[] = [];
    if (holds) {
      let ok = assembleReports();
      for (const se of gateOpt.sideEffects) {
        if (!ok) break;
        ok = await runEffect(se, (notice) => heldNotices.push(notice));
      }
      if (!ok) return { kind: 'held', effectFailures };
    }

    // D48 — a failed accept persist aborts the decision (a relaunch would otherwise reconstruct the gate and
    // re-run the outward side-effect); past a gate that does not hold, a failed side-effect does not (§27.13 / AC3).
    try {
      deps.persistAccept(repoDir, { loop: run.loop, step: run.step, turnKey: run.turnKey, status: 'accepted' });
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      gateAudit('accept-failed', 1, reason);
      deps.emitError(`could not persist gate accept: ${reason}`);
      return { kind: 'accept-failed', reason };
    }
    accepted = true;
    if (recorded !== null && decisionRead.kind === 'ok') deps.auditDecision(repoDir, run.step, decisionRead.decision.value);
    // §27.9/AC6 — approve ends any polish stand-down. Cleared ONLY after the accept persisted (above), so a failed
    // accept leaves the operator still in polish and able to retry rather than stranded out of it. Best-effort: the
    // accept has already persisted, so a throw here (e.g. the polish file swapped for a directory → EISDIR, which
    // rmSync's `force` does not swallow) must NOT abort the approve — the residual file is harmless once the gate is
    // accepted (post-accept the gate view never renders). Recorded, never swallowed; never surfaced as a blocking
    // dialog (the accept succeeded, so alarming the operator over cosmetic cleanup would be the wrong signal).
    try {
      deps.clearPolish(repoDir);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      gateAudit('clear-polish-failed', 1, reason);
    }
    deps.onViewChanged();

    if (holds) {
      for (const notice of heldNotices) deps.emitNotice(notice);
    } else {
      assembleReports();
      // §27.13/§28.3 / AC3
      for (const se of gateOpt.sideEffects) await runEffect(se, deps.emitNotice);
    }

    // §28.4.1 — source the impl-slice count into the `slices` input BEFORE advancing, so the downstream refactor
    // loop-back reads the plan-decided count. Best-effort: on a failure the previously sourced count (or the
    // count-1 default) stands, and the advance is never aborted.
    try {
      deps.sourceSliceCount(repoDir, r.def);
    } catch (e) {
      gateAudit('source-slices-failed', 1, e instanceof Error ? e.message : String(e));
    }
    // §28.4.2 — the brief goes when its last reader is approved. Best-effort after the accept persisted.
    if (approveEndsSliceBrief(r.def.work.completion, step, deps.reopenStep(repoDir))) {
      try {
        deps.clearSliceBrief(repoDir);
      } catch (e) {
        gateAudit('clear-brief-failed', 1, e instanceof Error ? e.message : String(e));
      }
    }
    gateAudit('decision', 0);
    deps.advanceFlow(repoDir, step);
    deps.onViewChanged();
    return { kind: 'advanced', effectFailures };
  } finally {
    if (!accepted) {
      withdrawDecision();
      deps.onViewChanged();
    }
  }
}

/** §27.9.1 — the approve's advance, scoped to the step it decided: a no-op once the flow has left `step`. */
export function stepScopedAdvance(currentStep: (repoDir: string) => string | null, advance: (repoDir: string) => void): AppGateDecisionDeps['advanceFlow'] {
  return (repoDir, step) => {
    if (currentStep(repoDir) === step) advance(repoDir);
  };
}
