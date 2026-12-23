import { describe, expect, it } from 'vitest';
import { constants } from 'node:buffer';
import { resolveRuntimeConfig } from '../../src/main/runtimeConfig';

describe('resolveRuntimeConfig (§15.7 — env-overridable per-agent profile seam, no magic numbers)', () => {
  it('defaults quietMs to 1000 and parses a valid override, falling back on garbage', () => {
    expect(resolveRuntimeConfig({}).quietMs).toBe(1000);
    expect(resolveRuntimeConfig({ APP_QUIET_MS: '250' }).quietMs).toBe(250);
    expect(resolveRuntimeConfig({ APP_QUIET_MS: 'nope' }).quietMs).toBe(1000);
    expect(resolveRuntimeConfig({ APP_QUIET_MS: '-5' }).quietMs).toBe(1000);
  });

  it('defaults the loop stall watchdog to forty-five minutes and parses an override (§27.12/D48)', () => {
    expect(resolveRuntimeConfig({}).stallTimeoutMs).toBe(2_700_000);
    expect(resolveRuntimeConfig({ APP_TURN_TIMEOUT_MS: '4000' }).stallTimeoutMs).toBe(4000);
    expect(resolveRuntimeConfig({ APP_TURN_TIMEOUT_MS: 'nope' }).stallTimeoutMs).toBe(
      resolveRuntimeConfig({}).stallTimeoutMs,
    );
  });

  it('defaults the startup-exit grace to 1000ms and parses a valid override, falling back on garbage', () => {
    expect(resolveRuntimeConfig({}).startupExitGraceMs).toBe(1000);
    expect(resolveRuntimeConfig({ APP_STARTUP_EXIT_GRACE_MS: '500' }).startupExitGraceMs).toBe(500);
    expect(resolveRuntimeConfig({ APP_STARTUP_EXIT_GRACE_MS: 'nope' }).startupExitGraceMs).toBe(1000);
  });

  it('defaults the shell quit grace to 2000ms and parses a valid override, falling back on garbage', () => {
    expect(resolveRuntimeConfig({}).shellQuitGraceMs).toBe(2000);
    expect(resolveRuntimeConfig({ APP_SHELL_QUIT_GRACE_MS: '600000' }).shellQuitGraceMs).toBe(600_000);
    expect(resolveRuntimeConfig({ APP_SHELL_QUIT_GRACE_MS: 'nope' }).shellQuitGraceMs).toBe(2000);
  });

  it('defaults the controller branch re-read to five minutes and parses a valid override, falling back on garbage', () => {
    expect(resolveRuntimeConfig({}).branchRefreshMs).toBe(300_000);
    expect(resolveRuntimeConfig({ APP_BRANCH_REFRESH_MS: '1000' }).branchRefreshMs).toBe(1000);
    expect(resolveRuntimeConfig({ APP_BRANCH_REFRESH_MS: 'nope' }).branchRefreshMs).toBe(300_000);
    expect(resolveRuntimeConfig({ APP_BRANCH_REFRESH_MS: '0' }).branchRefreshMs).toBe(300_000);
  });

  it('defaults the wait for an agent to reach the prompt to sixty seconds and parses a valid override', () => {
    expect(resolveRuntimeConfig({}).agentWaitMs).toBe(60_000);
    expect(resolveRuntimeConfig({ APP_AGENT_WAIT_MS: '5000' }).agentWaitMs).toBe(5000);
    expect(resolveRuntimeConfig({ APP_AGENT_WAIT_MS: 'nope' }).agentWaitMs).toBe(60_000);
    expect(resolveRuntimeConfig({ APP_AGENT_WAIT_MS: '0' }).agentWaitMs).toBe(60_000);
  });

  it('lists claude and codex as agent commands by default and parses a comma-separated override', () => {
    expect(resolveRuntimeConfig({}).agentCommands).toEqual(['claude', 'codex']);
    expect(resolveRuntimeConfig({ APP_AGENT_COMMANDS: ' claude, gemini ,,aider ' }).agentCommands).toEqual(['claude', 'gemini', 'aider']);
    expect(resolveRuntimeConfig({ APP_AGENT_COMMANDS: ' , ' }).agentCommands).toEqual(['claude', 'codex']);
  });

  // §27.9.1 N9b.5(e), #137 AC14 — the engine's gate-decision bound.
  it('defaults the auto-gate decision bound to 300 000 ms and parses an override', () => {
    expect(resolveRuntimeConfig({}).autoGateDecisionMs).toBe(300_000);
    expect(resolveRuntimeConfig({ APP_AUTO_GATE_DECISION_MS: '1500' }).autoGateDecisionMs).toBe(1500);
  });

  it.each(['NaN', 'Infinity', '-Infinity', '0', '-5', 'abc', '', '  '])('falls back to the default bound on the non-finite or non-positive value %j', (raw) => {
    expect(resolveRuntimeConfig({ APP_AUTO_GATE_DECISION_MS: raw }).autoGateDecisionMs).toBe(300_000);
  });

  it('rounds a fractional bound up and clamps an oversized one to the timer maximum', () => {
    expect(resolveRuntimeConfig({ APP_AUTO_GATE_DECISION_MS: '1.5' }).autoGateDecisionMs).toBe(2);
    expect(resolveRuntimeConfig({ APP_AUTO_GATE_DECISION_MS: '0.1' }).autoGateDecisionMs).toBe(1);
    expect(resolveRuntimeConfig({ APP_AUTO_GATE_DECISION_MS: '1e12' }).autoGateDecisionMs).toBe(2_147_483_647);
    expect(resolveRuntimeConfig({ APP_AUTO_GATE_DECISION_MS: '2147483648' }).autoGateDecisionMs).toBe(2_147_483_647);
  });

  it('reads the Waiting lookup bound from APP_WAITING_LOOKUP_TIMEOUT_MS, with a positive default it falls back to on garbage', () => {
    const fallback = resolveRuntimeConfig({}).waitingLookupTimeoutMs;
    expect({
      defaultIsPositive: Number.isInteger(fallback) && fallback > 0,
      override: resolveRuntimeConfig({ APP_WAITING_LOOKUP_TIMEOUT_MS: '2500' }).waitingLookupTimeoutMs,
      garbage: ['nope', '0', '-5', ''].map((raw) => resolveRuntimeConfig({ APP_WAITING_LOOKUP_TIMEOUT_MS: raw }).waitingLookupTimeoutMs),
    }).toEqual({ defaultIsPositive: true, override: 2500, garbage: [fallback, fallback, fallback, fallback] });
  });

  it('enables shell integration by default and opts out only on exactly "0"', () => {
    expect(resolveRuntimeConfig({}).shellIntegration).toBe(true);
    expect(resolveRuntimeConfig({ APP_SHELL_INTEGRATION: '0' }).shellIntegration).toBe(false);
    expect(resolveRuntimeConfig({ APP_SHELL_INTEGRATION: '1' }).shellIntegration).toBe(true);
  });

  it('enables the Claude Code adapter unless APP_ADAPTER_CLAUDE_CODE=0', () => {
    expect(resolveRuntimeConfig({}).adapterEnabled('claude-code')).toBe(true);
    expect(resolveRuntimeConfig({ APP_ADAPTER_CLAUDE_CODE: '0' }).adapterEnabled('claude-code')).toBe(
      false,
    );
    // Unknown adapters default to enabled (degrade to generic, never to silence — §15.3).
    expect(resolveRuntimeConfig({}).adapterEnabled('unknown')).toBe(true);
  });

  it('resolves every named cap with a default, an override, and garbage→default', () => {
    const def = resolveRuntimeConfig({});
    expect(def.dedupRetention).toBeGreaterThan(0);
    expect(def.maxCommandSummaries).toBeGreaterThan(0);
    expect(def.maxOpenSpans).toBeGreaterThan(0);
    expect(def.maxExtractedRows).toBeGreaterThan(0);
    expect(def.reportMinChars).toBeGreaterThan(0);
    expect(def.selfInjectWindowMs).toBeGreaterThan(0);
    expect(def.maxDoneTodos).toBeGreaterThan(0);
    expect(def.costSampleMs).toBeGreaterThan(0);
    expect(def.sessionLogChunkBytes).toBeGreaterThan(0);

    const over = resolveRuntimeConfig({
      APP_DEDUP_RETENTION: '7',
      APP_MAX_COMMAND_SUMMARIES: '11',
      APP_MAX_OPEN_SPANS: '3',
      APP_MAX_EXTRACTED_ROWS: '99',
      APP_REPORT_MIN_CHARS: '42',
      APP_SELF_INJECT_WINDOW_MS: '5000',
      APP_MAX_DONE_TODOS: '8',
      APP_COST_SAMPLE_MS: '250',
      APP_SESSION_LOG_CHUNK_BYTES: '4096',
    });
    expect(over.dedupRetention).toBe(7);
    expect(over.maxCommandSummaries).toBe(11);
    expect(over.maxOpenSpans).toBe(3);
    expect(over.maxExtractedRows).toBe(99);
    expect(over.reportMinChars).toBe(42);
    expect(over.selfInjectWindowMs).toBe(5000);
    expect(over.maxDoneTodos).toBe(8);
    expect(over.costSampleMs).toBe(250);
    expect(over.sessionLogChunkBytes).toBe(4096);

    const garbage = resolveRuntimeConfig({
      APP_DEDUP_RETENTION: 'x',
      APP_MAX_COMMAND_SUMMARIES: '0',
      APP_MAX_OPEN_SPANS: '-1',
      APP_MAX_EXTRACTED_ROWS: '1.5',
      APP_REPORT_MIN_CHARS: 'nope',
      APP_SELF_INJECT_WINDOW_MS: 'bad',
      APP_MAX_DONE_TODOS: 'x',
      APP_COST_SAMPLE_MS: '-5',
      APP_SESSION_LOG_CHUNK_BYTES: '0',
    });
    expect(garbage.dedupRetention).toBe(def.dedupRetention);
    expect(garbage.maxCommandSummaries).toBe(def.maxCommandSummaries);
    expect(garbage.maxOpenSpans).toBe(def.maxOpenSpans);
    expect(garbage.maxExtractedRows).toBe(def.maxExtractedRows);
    expect(garbage.reportMinChars).toBe(def.reportMinChars);
    expect(garbage.selfInjectWindowMs).toBe(def.selfInjectWindowMs);
    expect(garbage.maxDoneTodos).toBe(def.maxDoneTodos);
    expect(garbage.costSampleMs).toBe(def.costSampleMs);
    // A chunk size of 0 makes every read return zero bytes, so every log reads as empty and the strip
    // shows a confident $0.00 for a run that spent money — the silent zero §27.11 rejects.
    expect(garbage.sessionLogChunkBytes).toBe(def.sessionLogChunkBytes);
  });

  // The chunk size is the only key that reaches a Buffer allocation. `1e15` is a positive integer, so every
  // field-local check passes it through to a RangeError the sweep's per-file degradation cannot be told
  // apart from an unreadable log — every log then yields nothing and the run prices at a confident $0.00.
  // Out of range clamps to the ceiling rather than to the default: the sweep keeps working either way, and
  // an operator who asked for more gets as much as the process can actually allocate.
  it('caps the session-log chunk size at a size the process can allocate', () => {
    for (const raw of ['1e15', String(Number.MAX_SAFE_INTEGER), String(constants.MAX_LENGTH + 1)]) {
      const capped = resolveRuntimeConfig({ APP_SESSION_LOG_CHUNK_BYTES: raw }).sessionLogChunkBytes;
      expect(capped, raw).toBeGreaterThan(0);
      expect(capped, raw).toBeLessThanOrEqual(constants.MAX_LENGTH);
      expect(() => Buffer.allocUnsafe(capped), raw).not.toThrow();
    }
  });

  it('passes an in-range chunk-size override through unchanged', () => {
    expect(resolveRuntimeConfig({ APP_SESSION_LOG_CHUNK_BYTES: '4096' }).sessionLogChunkBytes).toBe(4096);
  });

  // The cadence reaches `setTimeout` directly on the run's first sample, and Node does not raise on a delay
  // past the 32-bit signed range — it warns and fires in 1 ms. An operator who set the knob to "sample
  // essentially never" would get the tightest self-rearming loop the code can produce, each rung a
  // whole-tree sweep on the process that also drains the PTY (CWE-400).
  it('caps the cost-sample cadence at a delay a timer can hold', () => {
    for (const raw of ['99999999999', String(Number.MAX_SAFE_INTEGER), '2147483647']) {
      const capped = resolveRuntimeConfig({ APP_COST_SAMPLE_MS: raw }).costSampleMs;
      expect(capped, raw).toBeGreaterThan(0);
      expect(capped, raw).toBeLessThanOrEqual(2 ** 31 - 1);
    }
  });

  it('passes an in-range cost-sample cadence through unchanged', () => {
    expect(resolveRuntimeConfig({ APP_COST_SAMPLE_MS: '200' }).costSampleMs).toBe(200);
  });
});
