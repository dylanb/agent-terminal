import { encodeProjectDir } from '../../src/main/agentUsage/logRoots';
import { sessionLogDir } from '../../src/main/sessionLogSweep';
import { formatCost } from '../../src/shared/pricing';
import { installedReviewerPath } from '../../src/main/runReviewers';
import { resolveLoopDefV2 } from '../../src/main/loopDefV2';
import { reviewRoster } from '../../src/main/reviewTurn';
import { controllerOf, electron } from './registeredElectron';
/// <reference lib="dom" />
// page.evaluate callbacks run in the renderer; DOM lib gives them window.monitor's type.
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { chmodSync, cpSync, mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, existsSync, statSync, readFileSync, readdirSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { STEP_DEF_EXT, stepLibraryDir } from '../../src/main/stepLibrary';
import { shellQuote } from '../../src/shared/shellQuote';
import { join, basename, dirname } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { WINDOW_TIMEOUT_MS } from '../helpers/e2eBudget';
import { dump, load } from 'js-yaml';
import { CH, SESSION_ID } from '../../src/shared/ipc';
import { CLI_COMMAND_NAME } from '../../src/main/cliShim';
import { PS_ARGS } from '../../src/main/waitingLookup';
import { parseAuditStream, gateDecisionAuditCmd, gateDecisionDecider, gateDecisionKind, stepWindowEvents, type AuditEvent } from '../../src/shared/audit';
import { TURN_DONE_FILENAME } from '../../src/shared/loopTurn';
import { completionMarker } from '../../src/main/appWorkTurn';
import { REVIEWER_HANDOFF_BEGIN, REVIEWER_HANDOFF_END } from '../../src/main/reviewTurn';
import { exampleEpicPlan } from '../../src/shared/epicPlan';
import { exampleSlicePlan } from '../../src/shared/slicePlan';
import { readBaselineCommit, recordBaselineCommit, readChangedTests, APP_LOOP_STATE_SCHEMA } from '../../src/main/appLoopState';
import { phaseOutputRel } from '../../src/shared/phaseResult';
import { CODEX_REVIEWER_AGENT, planReviewerAgents } from '../../src/main/reviewerAgents';
import { flowCatalogDir, flowHomeDir, FLOW_DEF_FILE } from '../../src/main/flow';
import { writeActiveFlow, readActiveFlow } from '../../src/main/activeFlowPointer';
import { readRunBinding, recordDisposition, runDispositionFile } from '../../src/main/runDisposition';
import { createCatalogFixture, type CatalogFixture } from '../helpers/catalogFixture';
import {
  b64,
  chainBudget,
  exampleConfigDir,
  GOAL_CHECK_CMD,
  GOAL_LEG_CMD,
  goalProgressCmd,
  PLAN_V2_ROSTER,
  seedCommitGateConfig,
  seedCompletionGateConfig,
  seedFakeAgentV2,
  seedFakeGhGit,
  seedV3GoalAgent,
  V3_ART,
  V3_GROOM_INTENT,
  v3ImplGoals,
  v3PlanApproveWork,
  v3PlanGoal,
  v3Section,
  seedBundledStepLibrary,
  writeCatalogEntry,
  writePromptedArtifact,
  writeV3,
} from './fakeTools';
import { installBundledRunReviewers, ROUND_PHASE_LOOPS } from '../helpers/e2eExampleConfig';
import { currentLockHolder, serializeLockHolder, worktreeLockFile, worktreeLockRoot } from '../../src/main/worktreeLock';
import { verdictOutput } from '../helpers/consolidatorOutputs';


// Full-loop e2e (§12 acceptance): real Electron, real node-pty, real bash.
// Every launch pins APP_SHELL=bash so the bash-only shell-integration path (OSC 7/133, §15.5)
// is exercised regardless of the host's $SHELL — host shell must not change e2e outcomes.

let app: ElectronApplication;
let page: Page;

/** The terminal's latest loop message reaches its controller as `kind`, its reason holding each of `texts`, with no
 *  popup in the terminal window; the controller then dismisses it, so a later identical message is a new one. */
async function expectLoopMessage(kind: 'error' | 'notice', ...texts: (string | RegExp)[]): Promise<void> {
  const controller = controllerOf(app);
  const matches = () => {
    const message = controller.loopMessage();
    const shown = message?.kind === kind && texts.every((text) => (typeof text === 'string' ? message.reason.includes(text) : text.test(message.reason)));
    return shown ? 'shown' : message ?? null;
  };
  await expect.poll(matches, { timeout: 15_000 }).toBe('shown');
  await expect(page.locator('#flow-error-host .flow-modal')).toHaveCount(0);
  controller.dismissLoopMessage(controller.loopMessage()!.id);
  await expect.poll(() => controller.loopMessage(), { timeout: 15_000 }).toBeNull();
}
// Per-test userData so persisted UI state (§20.2) never bleeds across runs or touches the dev's real
// ~/.config/Electron. HOME=temp tests instead get userData under their HOME.
let userDataDir: string;
const launchArgs = (): string[] => ['out/main/index.js', `--user-data-dir=${userDataDir}`];

const termRows = () => page.locator('.xterm-rows');
const outputLine = (text: string) => page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${text}\\s*$`) });

// xterm routes keystrokes through a hidden textarea; under parallel-CI load, characters typed before
// that textarea takes focus are dropped, mistyping the command (e.g. "exit" → "ex"). Click, then wait
// for focus to land on it before typing — and always type with a per-key delay so each char registers.
async function focusTerminal(target: Page = page): Promise<void> {
  await target.locator('.xterm-screen').click();
  await expect.poll(() => target.evaluate(() => document.activeElement?.tagName)).toBe('TEXTAREA');
}

async function typeCommand(cmd: string): Promise<void> {
  await focusTerminal();
  await page.keyboard.type(cmd, { delay: 20 });
  await page.keyboard.press('Enter');
}

// Snapshot all row texts in ONE call: a resize reflow changes the row count, so a
// count()-then-nth(i) loop can target a row that detached mid-iteration (a 30s nth timeout).
async function findRowIndex(needle: string): Promise<number> {
  const texts = await page.locator('.xterm-rows > div').allTextContents();
  return texts.findIndex((t) => t.trim() === needle);
}

/** First visible row whose text contains `needle`. */
async function findRowIndexContaining(needle: string): Promise<number> {
  const texts = await page.locator('.xterm-rows > div').allTextContents();
  return texts.findIndex((t) => t.includes(needle));
}

/** Drag-select the visible row whose exact text is `needle`; returns its bounding box. */
async function selectRowContaining(needle: string): Promise<{ x: number; y: number; width: number; height: number }> {
  // A toContainText can match the echoed command line before its output row renders; the exact-row
  // poll waits for the output row so the drag does not race it.
  await expect.poll(() => findRowIndex(needle)).toBeGreaterThanOrEqual(0);
  const row = page.locator('.xterm-rows > div').nth(await findRowIndex(needle));
  const box = (await row.boundingBox())!;
  const cy = box.y + box.height / 2;
  await page.mouse.move(box.x + 2, cy);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, cy, { steps: 10 });
  await page.mouse.up();
  return box;
}

/** Capture is manual + single-slot (§21.1): nothing auto-emits, so a findings assertion must follow
 *  an on-demand capture. */
async function clickCaptureLast(): Promise<void> {
  await page.locator('#capture-last').click();
}

function inject(text: string, submit: boolean): Promise<void> {
  return page.evaluate(
    ([t, s]) => window.monitor.inject({ text: t as string, submit: s as boolean }),
    [text, submit] as const,
  );
}

/** Whether `sel` can take keyboard focus — the observable test for "inert when hidden" (§22.2):
 *  display:none / visibility:hidden elements refuse focus, so this is false for hidden content. */
function canFocus(sel: string): Promise<boolean> {
  return page.locator(sel).evaluate((e) => {
    (e as HTMLElement).focus();
    return document.activeElement === e;
  });
}

/** Open the quick-send drawer (closed on startup and reset to closed by relaunch/reload, §22.2). */
async function openQuickSend(tab: 'capture' | 'todo' = 'capture'): Promise<void> {
  await page.locator('#qs').click();
  await page.locator(`#tab-${tab}`).click();
}

/**
 * cd into a throwaway dir so repo-scoped todos (§16.3) land there, not in the project/HOME tree.
 * Resolves once the new prompt's OSC 7 has propagated the repo key to the renderer. `marker` keys
 * distinct temp dirs; each dir is wiped at most once per test so a within-test relaunch keeps its
 * todos.json while a fresh test starts clean from the fixed /tmp path.
 */
let freshenedDirs: Set<string>;
async function cdToTempDir(marker: string): Promise<void> {
  const dir = `/tmp/agent-term-e2e-${marker}`;
  const wipe = freshenedDirs.has(marker) ? '' : `rm -rf "${dir}" && `;
  freshenedDirs.add(marker);
  await typeCommand(`${wipe}mkdir -p "${dir}" && cd "${dir}" && pwd`);
  // Quiescence guarantees the next prompt's OSC 7 was parsed → repo key live before return.
  await expect(
    page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${dir}\\s*$`) }),
  ).not.toHaveCount(0);
  await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });
}


test.beforeEach(async ({}, testInfo) => {
  freshenedDirs = new Set();
  userDataDir = mkdtempSync(join(tmpdir(), 'agent-term-e2e-ud-'));
  // An @ownapp test launches its own Electron with a bespoke env and never touches this one, so booting
  // it would spend a full startup — and the wait on its first paint — to be discarded (CODE-STANDARDS).
  if (testInfo.tags.includes('@ownapp')) return;
  app = await electron.launch({
    args: launchArgs(),
    env: { ...process.env, APP_SHELL: 'bash', APP_SUBMIT_DELAY_MS: '100' },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  // The drawer starts closed (§22.2); drawer-driven tests below assume it open on Capture. The
  // closed-on-startup default is asserted by its own fresh-relaunch test.
  await openQuickSend('capture');
});

test.afterEach(async () => {
  // An @ownapp test that threw before launching leaves `app` as the previous test's, already closed —
  // close() is then a no-op. Never leave an instance running: a stranded one is what kills a worker.
  await app?.close(); // stop writes before removing the userData dir
  rmSync(userDataDir, { recursive: true, force: true });
});

test('runs commands in an interactive bash with the right terminal identity', async () => {
  await typeCommand('echo "term=$TERM colors=$COLORTERM"');
  await expect(termRows()).toContainText('term=xterm-256color colors=truecolor');
});

test('resizing the window resizes the PTY (tput cols follows)', async () => {
  await typeCommand('echo cols-before=$(tput cols)');
  await expect(termRows()).toContainText(/cols-before=\d+/);
  const before = Number((await termRows().innerText()).match(/cols-before=(\d+)/)![1]);

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(820, 600));
  // 80ms renderer debounce (§7.1) + IPC; poll until the PTY answers differently.
  await expect
    .poll(async () => {
      await typeCommand('echo cols-now=$(tput cols)');
      const m = (await termRows().innerText()).match(/cols-now=(\d+)/g)?.at(-1);
      return m ? Number(m.match(/\d+/)![0]) : before;
    })
    .not.toBe(before);
});

test('selection survives focus changes on the native highlight, with no app-owned decoration (§7.0/§7.1)', async () => {
  await typeCommand('seq 1 100; echo select-me-marker');
  await expect(termRows()).toContainText('select-me-marker');

  const rowBox = await selectRowContaining('select-me-marker');

  // Absolute-coordinate check: with 100 lines scrolled, viewport-relative math would mis-place this.
  const rect = page.locator('.xterm-selection div').first();
  await expect(rect).toBeVisible();
  const rectBox = (await rect.boundingBox())!;
  expect(Math.abs(rectBox.y + rectBox.height / 2 - (rowBox.y + rowBox.height / 2))).toBeLessThan(rowBox.height);
  await expect(page.locator('.xterm-decoration')).toHaveCount(0);

  // Focus independence (§7.0): clicking into the docked action window must not clear it, and the
  // blurred selection still paints visibly blue — not the transparent inactive colour.
  await page.locator('#drawer').click();
  await expect(rect).toBeVisible();
  const [r, , b, a = 1] = (await rect.evaluate((el) => getComputedStyle(el).backgroundColor))
    .match(/[\d.]+/g)!
    .map(Number);
  expect(a).toBeGreaterThan(0.3);
  expect(b).toBeGreaterThan(r + 60);

  // Explicit clear (Escape while a selection is active) is the only way it goes away (§7.5.1).
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.press('Escape');
  await expect(page.locator('.xterm-selection div')).toHaveCount(0);
});

test('the native selection highlight is visible live mid-drag, before mouseup (§7.1)', async () => {
  await typeCommand('echo drag-highlight-marker');
  await expect(termRows()).toContainText('drag-highlight-marker');
  await expect.poll(() => findRowIndex('drag-highlight-marker')).toBeGreaterThanOrEqual(0);
  const row = page.locator('.xterm-rows > div').nth(await findRowIndex('drag-highlight-marker'));
  const box = (await row.boundingBox())!;
  const cy = box.y + box.height / 2;

  // The button is still DOWN (no mouse.up): the user must SEE the highlight as they drag,
  // which the app-owned decoration cannot provide mid-gesture (it churns faster than it paints).
  await page.mouse.move(box.x + 2, cy);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, cy, { steps: 10 });

  // xterm's DOM renderer paints the live selection as .xterm-selection rectangles, coloured from
  // the now non-transparent selectionBackground — a visibly blue fill, not the black it blended
  // to while transparent (rgba(0,0,0,0) over the black bg → rgb(0,0,0), i.e. invisible).
  const rect = page.locator('.xterm-selection div').first();
  await expect(rect).toBeVisible();
  const [r, , b] = (await rect.evaluate((el) => getComputedStyle(el).backgroundColor))
    .match(/\d+/g)!
    .map(Number);
  expect(b).toBeGreaterThan(120); // visibly blue…
  expect(b).toBeGreaterThan(r + 60); // …not the black it was when transparent

  await page.mouse.up();
});

test('Send from a todo pastes an editable command line at the prompt without submitting (§24.2.1)', async () => {
  await cdToTempDir('inject');
  await page.locator('#tab-todo').click();
  await page.locator('#todo-new').fill('echo injected-ok-123');
  await page.locator('#todo-add-btn').click();
  const item = page.locator('.todo').filter({ hasText: 'echo injected-ok-123' });
  await expect(item).toHaveCount(1);

  // Send pastes the todo at the prompt WITHOUT submitting, so the user can edit it (§24.2.1).
  const outputRow = page.locator('.xterm-rows > div').filter({ hasText: /^\s*injected-ok-123\s*$/ });
  await item.getByRole('button', { name: 'Send todo to agent' }).click();
  await expect(page.locator('.xterm-rows')).toContainText('echo injected-ok-123');
  await expect(outputRow).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(outputRow).toHaveCount(1);
});

test('injection honors bracketed-paste mode read live from the shadow (§9.3)', async () => {
  await typeCommand("PS1='PASTE-MODE-PROMPT> '");
  // Mode OFF (?2004l): an unfenced paste arrives with no bracket markers (§9.3). cat -v renders bytes.
  await typeCommand('printf "\\x1b[?2004l"; echo PASTE-OFF-SET; cat -v');
  await expect(outputLine('PASTE-OFF-SET')).toHaveCount(1);
  await inject('plain-text-in', true);
  await expect(termRows()).toContainText('plain-text-in');
  // Wait for cat's output as well as tty echo: the delayed submit CR must not split the next shell command.
  await expect(page.locator('.xterm-rows > div').filter({ hasText: /^\s*plain-text-in\s*$/ })).toHaveCount(2);
  expect(await termRows().innerText()).not.toContain('200~');

  // Mode ON (?2004h): the paste must be fenced by ESC[200~ … ESC[201~.
  await typeCommand('');
  await page.keyboard.press('Control+D');
  await expect.poll(async () => (await page.locator('.xterm-rows > div').allTextContents()).map((line) => line.trim()).filter(Boolean).at(-1)).toBe('PASTE-MODE-PROMPT>');
  await typeCommand('printf "\\x1b[?2004h"; echo PASTE-ON-SET; cat -v');
  await expect(outputLine('PASTE-ON-SET')).toHaveCount(1);
  await inject('fenced-in', true);
  await expect(termRows()).toContainText(/\[200~fenced-in.*\[201~/);
});

test('embedded ESC[201~ in injected content cannot break out of paste mode', async () => {
  await typeCommand('printf "\\x1b[?2004h"; echo BREAKOUT-ON-SET; cat -v');
  await expect(outputLine('BREAKOUT-ON-SET')).toHaveCount(1);
  await inject('bad\x1b[201~rm', true);
  // The embedded ESC[201~ is stripped (§7.5/§9.3 breakout guard): payload arrives contiguous.
  await expect(termRows()).toContainText(/\[200~badrm.*\[201~/);
});

test('the terminal exposes an accessibility tree for screen readers', async () => {
  await expect(page.locator('.xterm-accessibility')).toHaveCount(1);
});

test('Escape clears an active selection but passes through to the agent otherwise (§7.5.1)', async () => {
  await typeCommand("echo 'esc-target-row'");
  await expect(termRows()).toContainText('esc-target-row');

  // Selection active → Escape clears it and is NOT sent to the shell (§7.5.1).
  await selectRowContaining('esc-target-row');
  await expect(page.locator('.xterm-selection div')).not.toHaveCount(0);
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.press('Escape');
  await expect(page.locator('.xterm-selection div')).toHaveCount(0);

  // No selection → Escape passes through to the shell; cat -v renders the ESC byte as ^[.
  await typeCommand('cat -v');
  await page.keyboard.press('Escape');
  await expect(termRows()).toContainText('^[');
  await page.keyboard.press('Control+D');
});

test('Shift+Enter inserts a newline (ESC+CR) instead of submitting (§7.5.2)', async () => {
  // xterm's default Shift+Enter is a bare CR (no ESC); the rendered ^[ (cat -v) proves our ESC+CR ran.
  await typeCommand('cat -v');
  await page.locator('.xterm-screen').click();
  await page.keyboard.press('Shift+Enter');
  await expect(termRows()).toContainText('^[');
  await page.keyboard.press('Control+C');
});

test('Option/Alt+Backspace deletes the whole previous word at the prompt (§7.5.2)', async () => {
  // Word-delete leaves `echo `, so `done` runs as `echo done`; a char-delete or no-op would run
  // `echo foobadone` / `echo foobardone` — distinguishing the discriminating output below.
  await focusTerminal();
  await page.keyboard.type('echo foobar', { delay: 20 });
  await page.keyboard.press('Alt+Backspace');
  await page.keyboard.type('done', { delay: 20 });
  await page.keyboard.press('Enter');
  await expect(
    page.locator('.xterm-rows > div').filter({ hasText: /^\s*done\s*$/ }),
  ).toHaveCount(1);
});

// Every worker drives the same Xvfb display, so they share one OS clipboard: a clipboard test in one
// worker overwrites the value another is polling for. Serial mode pins these to a single worker.
test.describe.serial('OS clipboard', () => {
  test('the copy chord writes the terminal selection to the OS clipboard (§7.7)', async () => {
    // On Linux the resolved profile is PC-style → copy is Ctrl+Shift+C (the suite runs on Linux,
    // like the Control+1/2/3 tests). The selection is the app-owned one (§7), set by the drag.
    await typeCommand('echo copyme-12345');
    // Wait for quiescence so the OUTPUT row (not just the echoed command line) has rendered before
    // the exact-row drag-select runs.
    await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });
    await selectRowContaining('copyme-12345');
    // Focus the terminal (not a click — that would clear the app-owned selection) so the chord's
    // keydown reaches xterm's handler. The selection survives focus changes (§7.0).
    await page.locator('.xterm-helper-textarea').focus();
    await page.keyboard.press('Control+Shift+C');
    await expect
      .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()), { timeout: 5_000 })
      .toContain('copyme-12345');
  });

  test('Ctrl+C still interrupts the foreground process — copy never hijacks it (§7.7)', async () => {
    // If Ctrl+C were intercepted as copy, `sleep 30` would keep running and the echo below could
    // not produce its own output row within the assertion timeout. Real SIGINT, end-to-end.
    await focusTerminal();
    await page.keyboard.type('sleep 30', { delay: 20 });
    await page.keyboard.press('Enter');
    await page.keyboard.press('Control+C');
    await typeCommand('echo aftersigint');
    await expect(page.locator('.xterm-rows > div').filter({ hasText: /^\s*aftersigint\s*$/ })).toHaveCount(1);
  });

  test('the paste chord routes through our sanitized path, not the unsanitized native paste (§7.7/§9.3)', async () => {
    // The browser's native paste would leak an embedded bracketed-paste END marker straight to the PTY;
    // our handler runs stripPasteBreakout first. `cat -v` visualizes received control bytes (ESC -> ^[),
    // so a leaked marker would render as ^[[201~. The discriminator: our path joins the halves cleanly.
    await typeCommand('cat -v');
    await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });
    await app.evaluate(({ clipboard }) => clipboard.writeText('AAA\x1b[201~BBB'));
    await page.locator('.xterm-screen').click();
    await page.keyboard.press('Control+Shift+V');
    await expect(termRows()).toContainText('AAABBB'); // marker stripped, halves joined
    await expect(termRows()).not.toContainText('201~'); // the breakout never reached the PTY
    await page.keyboard.press('Control+C'); // leave cat
  });

  test('the select-all chord selects the whole buffer, which is then copyable (§7.7)', async () => {
    await typeCommand('echo selA-marker-one');
    await typeCommand('echo selB-marker-two');
    await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });
    await page.locator('.xterm-screen').click();
    await page.keyboard.press('Control+Shift+A'); // select all (PC profile)
    await page.keyboard.press('Control+Shift+C'); // copy the selection
    const clip = await (async () => {
      let text = '';
      await expect.poll(async () => (text = await app.evaluate(({ clipboard }) => clipboard.readText()))).toContain('selA-marker-one');
      return text;
    })();
    expect(clip).toContain('selB-marker-two'); // both rows are in the whole-buffer selection
  });

  test('switching the keyboard profile to macOS-style makes Cmd+C copy on Linux (§7.7)', async () => {
    await app.evaluate(({ clipboard }) => clipboard.writeText('sentinel-unchanged'));
    await typeCommand('echo macprofile-7');
    await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });
    await selectRowContaining('macprofile-7');
    // The default profile on Linux is PC-style, where Meta+C (⌘C) is unbound. Forcing macOS-style via
    // the setting is the only reason ⌘C copies here — so a passing copy proves the switch took effect.
    await page.locator('[data-viewbtn="4"]').click(); // open the Keyboard settings view
    await page.locator('.seg').getByRole('button', { name: 'macOS' }).click();
    await page.locator('[data-viewbtn="1"]').click(); // back to the terminal (selection survives, §7.0)
    await page.locator('.xterm-helper-textarea').focus();
    await page.keyboard.press('Meta+c');
    await expect
      .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()), { timeout: 5_000 })
      .toContain('macprofile-7');
  });

  test('rebinding the copy action to a custom chord takes effect (§7.7)', async () => {
    await app.evaluate(({ clipboard }) => clipboard.writeText('sentinel-rebind'));
    await typeCommand('echo rebindme-5');
    await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });
    await selectRowContaining('rebindme-5');
    // Record a custom copy chord (no profile binds Ctrl+Shift+Y by default). The settings view captures
    // the keypress at the document level, so it never reaches the terminal while recording.
    await page.locator('[data-viewbtn="4"]').click(); // open the Keyboard settings view
    await page.locator('[data-action="copy"] button').click();
    await page.keyboard.press('Control+Shift+Y');
    // The recorded chord now copies the (still-active) selection from the terminal.
    await page.locator('[data-viewbtn="1"]').click(); // back to the terminal (selection survives, §7.0)
    await page.locator('.xterm-helper-textarea').focus();
    await page.keyboard.press('Control+Shift+Y');
    await expect
      .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()), { timeout: 5_000 })
      .toContain('rebindme-5');
  });

  test('native selection + copy work on the alternate screen buffer (§7.4)', async () => {
    // On the alt buffer registerMarker/registerDecoration return undefined, so the cross-highlight
    // reveal is unavailable (§14, accepted). But the drag
    // gesture, text extraction, and copy all ride xterm's native selection, which is buffer-agnostic
    // — so "select and capture" still works. If getSelection() threw on the alt buffer (the §7.3
    // risk), onSelectionChange would bail and the app-owned model would stay empty, so copy would
    // write nothing and this poll would time out.
    await typeCommand('printf "\\x1b[?1049h"; echo altcopy-98765');
    await expect(page.locator('.status-chip[data-status="full-screen"]')).toContainText('yes');
    await expect(termRows()).toContainText('altcopy-98765');
    await selectRowContaining('altcopy-98765');
    // Focus the terminal (not a click — that would clear the app-owned selection) so the copy chord
    // reaches xterm's handler. The auto profile resolves from the running platform: ⌘C on macOS,
    // Ctrl+Shift+C on the Linux CI (§7.7).
    await page.locator('.xterm-helper-textarea').focus();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+C' : 'Control+Shift+C');
    await expect
      .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()), { timeout: 5_000 })
      .toContain('altcopy-98765');
  });
});

test('the drawer toggles on Ctrl+9 (Quick-send); bare Ctrl+K is left to the terminal as kill-line (§7.7)', async () => {
  const appEl = page.locator('#app');
  const isOpen = () => appEl.evaluate((el) => el.classList.contains('drawer-open'));
  await page.locator('.xterm-screen').click();
  const before = await isOpen();
  await page.keyboard.press('Control+K'); // readline kill-line — must NOT toggle the drawer
  expect(await isOpen()).toBe(before);
  await page.keyboard.press('Control+9'); // the Quick-send drawer chord
  expect(await isOpen()).toBe(!before);
});

test('the Keyboard settings view opens from the gear and Ctrl+0, rebinds live, and blocks conflicts (§7.7)', async () => {
  // Opens from the rail gear → view 4.
  await page.locator('[data-viewbtn="4"]').click();
  await expect(page.locator('[data-viewpane="4"]')).toBeVisible();
  await expect(page.locator('#kb-settings-view')).toContainText('Keyboard');
  await expect(page.locator('#kb-settings-view')).toContainText('Clipboard');

  // Return to the terminal, then reopen via the keyboard chord (Linux → PC profile → Ctrl+0).
  await page.locator('[data-viewbtn="1"]').click();
  await expect(page.locator('[data-viewpane="4"]')).toBeHidden();
  await page.keyboard.press('Control+0');
  await expect(page.locator('[data-viewpane="4"]')).toBeVisible();

  // Rebind "Word left" to Ctrl+Shift+B — its keycaps update live.
  const wordBack = page.locator('[data-action="wordBack"]');
  await wordBack.getByRole('button', { name: /record a new shortcut/i }).click();
  await expect(wordBack.locator('.kcapture')).toBeVisible();
  await page.keyboard.press('Control+Shift+B');
  await expect(wordBack.locator('.kc')).toHaveText(['Ctrl', 'Shift', 'B']);

  // Recording Copy's chord (Ctrl+Shift+C) for Paste is blocked and named — no rebind happens.
  const paste = page.locator('[data-action="paste"]');
  await paste.getByRole('button', { name: /record a new shortcut/i }).click();
  await page.keyboard.press('Control+Shift+C');
  await expect(paste.locator('.kcapture.bad')).toContainText('already maps to Copy');
});

test('a todo persists in-repo across an app restart (§16.3)', async () => {
  await cdToTempDir('persist');
  await page.locator('#tab-todo').click();
  await page.locator('#todo-new').fill('persist-this-todo');
  await page.locator('#todo-add-btn').click();
  await expect(page.locator('.todo').filter({ hasText: 'persist-this-todo' })).toHaveCount(1);

  // Across a full restart, the in-repo todos.json is reread when the agent cd's back (§16.3).
  await app.close();
  app = await electron.launch({ args: launchArgs(), env: { ...process.env, APP_SHELL: 'bash', APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await cdToTempDir('persist');
  await openQuickSend('todo'); // the drawer starts closed after a restart (§22.2)
  await expect(page.locator('.todo').filter({ hasText: 'persist-this-todo' })).toHaveCount(1);
});

test('monitor status strip tracks quiescence and alt-screen', async () => {
  const agentChip = page.locator('.status-chip[data-status="agent"]');
  const fsChip = page.locator('.status-chip[data-status="full-screen"]');

  // A single echo can flip working→quiet inside one poll cycle. Burst over ~1s at 0.2s cadence (under
  // QUIET_MS 1000) so "working" is reliably observable before it quiesces.
  await typeCommand('for i in 1 2 3 4 5; do echo burst; sleep 0.2; done');
  await expect(agentChip).toContainText('working');
  await expect(agentChip).toContainText('quiet', { timeout: 5_000 });

  await typeCommand('printf "\\x1b[?1049h"');
  await expect(fsChip).toContainText('yes');
  await typeCommand('printf "\\x1b[?1049l"');
  await expect(fsChip).toContainText('no');
});

test('the app terminates when the hosted shell exits', { tag: '@ownapp' }, async () => {
  test.setTimeout(WINDOW_TIMEOUT_MS + 60_000);
  // When the PTY's shell exits the whole app must terminate — the hosted shell IS the session. Use a
  // tiny startup-exit grace so the post-grace path is deterministic: in a fast environment the shell
  // can exit only a few hundred ms after spawn, which under the default 1s grace would be treated as
  // a startup failure (window kept open) and never terminate. A 1 ms grace exercises a normal exit.
  app = await electron.launch({
    args: launchArgs(),
    env: { ...process.env, APP_SHELL: 'bash', APP_SUBMIT_DELAY_MS: '100', APP_STARTUP_EXIT_GRACE_MS: '1' },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  // Shell teardown → PTY exit → app quit can take a moment under CI load; wait past the default budget.
  const closed = app.waitForEvent('close', { timeout: 20_000 });
  await focusTerminal();
  await page.keyboard.type('exit', { delay: 20 });
  try {
    await page.keyboard.press('Enter');
  } catch (error) {
    if (!page.isClosed()) throw error;
  }
  await closed;
  expect(app.windows()).toHaveLength(0);
});

test('quitting while the shell runs waits for the shell to finish exiting, and the app exits cleanly (§5)', { tag: '@ownapp' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-term-e2e-quit-'));
  const marker = join(dir, 'shell-exited');
  app = await electron.launch({
    args: launchArgs(),
    env: { ...process.env, APP_SHELL: 'bash', APP_SUBMIT_DELAY_MS: '100', APP_SHELL_QUIT_GRACE_MS: '600000' },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await typeCommand(`trap 'sleep 2; : > "${marker}"' EXIT; echo "trap-""armed"`);
  await expect(termRows()).toContainText('trap-armed');
  const proc = app.process();
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
    proc.once('exit', (code, signal) => done({ code, signal }));
  });
  await app.close();
  expect.soft(existsSync(marker)).toBe(true);
  expect.soft(await exited).toEqual({ code: 0, signal: null });
  rmSync(dir, { recursive: true, force: true });
});

test('quitting kills a shell that ignores the hang-up once the quit grace runs out, and the app exits cleanly (§5)', { tag: '@ownapp' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-term-e2e-quit-kill-'));
  const pidFile = join(dir, 'shell-pid');
  app = await electron.launch({
    args: launchArgs(),
    env: { ...process.env, APP_SHELL: 'bash', APP_SUBMIT_DELAY_MS: '100', APP_SHELL_QUIT_GRACE_MS: '200' },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await typeCommand(`echo $$ > "${pidFile}"; trap '' HUP; exec sleep 600`);
  await expect.poll(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '').toBe(true);
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  const proc = app.process();
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
    proc.once('exit', (code, signal) => done({ code, signal }));
  });
  const shellAlive = (): boolean => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  // A shell that survives the quit keeps the app from exiting and close() from resolving, so the shell's end
  // is checked first and close() is settled after it.
  const closed = app.close();
  try {
    await expect.poll(shellAlive, { timeout: 30_000 }).toBe(false);
    expect.soft(await exited).toEqual({ code: 0, signal: null });
  } finally {
    if (shellAlive()) process.kill(pid, 'SIGKILL');
    await closed;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an immediate shell startup failure keeps the app open (§5 grace exception)', { tag: '@ownapp' }, async () => {
  // A shell that dies the instant it spawns (broken rc / bad APP_SHELL) is a startup failure: the
  // app must NOT vanish. `false` exits immediately, well within the startup grace, so the app stays
  // open rather than quitting. (The exit is too fast to assert the renderer diagnostic here — that
  // is covered by the within-grace test below, where the exit lands after the renderer has mounted.)
  // Pin a large grace so the assertion is deterministic: §5 measures uptime when the onExit callback
  // runs, which on a CPU-starved CI runner can be observed seconds after the spawn; a 60s grace makes
  // `false`'s instant exit unambiguously sub-grace regardless of that lag (the default 1s grace is
  // comparable to CI startup jitter, so it would intermittently misclassify the exit as a normal one).
  app = await electron.launch({
    args: launchArgs(),
    env: { ...process.env, APP_SHELL: 'false', APP_SUBMIT_DELAY_MS: '100', APP_STARTUP_EXIT_GRACE_MS: '60000' },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  // The decision is in main and independent of the renderer: assert the app does NOT close within a
  // window comfortably under the grace. A close event here would mean it wrongly terminated.
  const closed = app
    .waitForEvent('close', { timeout: 4000 })
    .then(() => true)
    .catch(() => false);
  expect(await closed).toBe(false);
  expect(app.windows().length).toBeGreaterThan(0);
});

test('a within-grace shell exit keeps the app open AND shows the exit diagnostic (§5)', { tag: '@ownapp' }, async () => {
  // The point of staying open is that the user can READ the diagnostic. With a large grace, a normal
  // shell exit (typed after the renderer has mounted) stays open and the `[process exited]` line is
  // visible — proving the diagnostic the grace exists to preserve actually renders.
  app = await electron.launch({
    args: launchArgs(),
    env: { ...process.env, APP_SHELL: 'bash', APP_SUBMIT_DELAY_MS: '100', APP_STARTUP_EXIT_GRACE_MS: '60000' },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 }); // renderer mounted → pty:exit listener live
  await typeCommand('exit');
  await expect(termRows()).toContainText('[process exited: 0]', { timeout: 20_000 });
  // The monitor pane's session chip is the other half of the §9.2 exit signal: pty:exit flips it to
  // "exited". Asserted here (the only test where the window stays open after exit) so the chip's
  // exit-tracking has live coverage.
  await expect(page.locator('.status-chip[data-status="session"]')).toContainText('exited', {
    timeout: 20_000,
  });
  // Uptime at exit (a few seconds) is far under the 60s grace, so the app must NOT close.
  const closed = app.waitForEvent('close', { timeout: 3000 }).then(() => true).catch(() => false);
  expect(await closed).toBe(false);
  // The kept-open window still drives the renderer: a window resize sends a pty:resize to the now-dead
  // shell. Driving its closed master fd throws ioctl EBADF; uncaught in main that pops Electron's modal
  // error dialog, blocking the event loop so the app can no longer quit (§5). After the resize the main
  // process must stay responsive — a wedged app makes this evaluate hang until the test times out.
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    const [width, height] = w.getSize();
    w.setSize(width + 120, height + 80);
  });
  await expect.poll(() => app.evaluate(({ app: a }) => a.isReady()), { timeout: 8000 }).toBe(true);
});

test('a kept-open window stops reading the process table once its shell exits (#319)', { tag: '@ownapp' }, async () => {
  const shimDir = mkdtempSync(join(tmpdir(), 'waiting-ps-'));
  const log = join(shimDir, 'lookups');
  const realPs = execFileSync('sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).trim();
  writeFileSync(join(shimDir, 'ps'), `#!/bin/sh\n[ "$*" = ${shellQuote(PS_ARGS.join(' '))} ] && echo lookup >> ${shellQuote(log)}\nexec ${shellQuote(realPs)} "$@"\n`);
  chmodSync(join(shimDir, 'ps'), 0o755);
  const lookups = (): number => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0);
  try {
    app = await electron.launch({
      args: launchArgs(),
      env: { ...process.env, PATH: `${shimDir}:${process.env.PATH}`, APP_SHELL: 'bash', APP_SUBMIT_DELAY_MS: '100', APP_STARTUP_EXIT_GRACE_MS: '60000' },
    });
    page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
    await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
    await expect.poll(lookups, { timeout: 20_000 }).toBeGreaterThan(0);
    await typeCommand('exit');
    await expect(termRows()).toContainText('[process exited: 0]', { timeout: 20_000 });
    const atExit = lookups();
    const closed = await app.waitForEvent('close', { timeout: 5000 }).then(() => true, () => false);
    expect({ closed, lookupsAfterExit: lookups() - atExit }).toEqual({ closed: false, lookupsAfterExit: 0 });
  } finally {
    rmSync(shimDir, { recursive: true, force: true });
  }
});

// ---- §15: semantic capture & detection (rendered as mockup-exact .finding cards) ----

test('a printed Claude-style permission box produces no semantic capture card', async () => {
  await typeCommand(
    "printf '%s\\n' '╭──────────────────────────────╮' '│ Do you want to proceed?      │' '│ ❯ 1. Yes                     │' '│   2. No                      │' '╰──────────────────────────────╯'",
  );
  await expect(termRows()).toContainText('Do you want to proceed?');
  // Permission/question detection was removed: a box is chrome, so capture surfaces no finding.
  await clickCaptureLast();
  await expect(page.locator('#monitor-blocks .finding')).toHaveCount(0);
});

test('boring commands produce zero agent-semantic captures (§15.8 budget)', async () => {
  await typeCommand('ls /');
  await typeCommand('echo boring-done');
  await expect(termRows()).toContainText('boring-done');
  await clickCaptureLast();
  await expect(page.locator('#monitor-blocks .finding')).toHaveCount(0);
});

test('a captured report (with findings) survives a monitor reload (capture:last→store→replay)', { tag: '@ownapp' }, async () => {
  // APP_SHELL_INTEGRATION=0: no command spans, so the report surfaces deterministically (no
  // span-gating race) and the capture:last→store→replay path runs end-to-end.
  app = await electron.launch({
    args: launchArgs(),
    env: { ...process.env, APP_SHELL: 'bash', APP_SUBMIT_DELAY_MS: '100', APP_SHELL_INTEGRATION: '0' },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await openQuickSend('capture'); // the drawer starts closed after a relaunch (§22.2)

  await typeCommand(
    "printf '%s\\n' 'Here is the summary of findings from this code review:' '- one important finding worth acting on' '- another finding to address before merge'",
  );
  await expect(termRows()).toContainText('another finding to address before merge');
  await clickCaptureLast();
  const findings = page.locator('#monitor-blocks .finding');
  await expect(findings.first()).toBeVisible({ timeout: 10_000 });
  expect(await findings.count()).toBeGreaterThan(0);

  // The single captured report is stored, so a reloaded pane replays it without a re-click (§21.1).
  await page.reload();
  await openQuickSend('capture'); // reload resets the drawer to closed (§22.2)
  await expect(page.locator('#monitor-blocks .finding').first()).toBeVisible();
});

test('captured monitor events restore on relaunch in the same directory (persist→terminate→restore)', { tag: '@ownapp' }, async () => {
  // Unlike the reload test above (same main process, in-memory store survives), this terminates the
  // whole app — the in-memory store dies with the process — then relaunches in the SAME launch
  // directory and asserts the persisted events rebuilt the store. APP_LAUNCH_DIR pins the directory
  // the monitor-events file lives under; APP_SHELL_INTEGRATION=0 surfaces the report deterministically
  // (no span-gating race), as in the replay test.
  const launchDir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-term-e2e-launch-')));
  const dirEnv = {
    ...process.env,
    APP_SHELL: 'bash',
    APP_SUBMIT_DELAY_MS: '100',
    APP_SHELL_INTEGRATION: '0',
    APP_LAUNCH_DIR: launchDir,
    // The terminate step below is via the real shell exit; pin a tiny grace so bash's exit (uptime
    // far above 1ms) deterministically terminates the app, with no default-1s-grace window for a
    // CPU-starved CI runner to misclassify (§5; cf. the 479 normal-exit test).
    APP_STARTUP_EXIT_GRACE_MS: '1',
  };
  try {
    app = await electron.launch({ args: launchArgs(), env: dirEnv });
    page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
    await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
    await openQuickSend('capture');

    await typeCommand(
      "printf '%s\\n' 'Here is the summary of findings from this code review:' '- one important finding worth acting on' '- another finding to address before merge'",
    );
    await expect(termRows()).toContainText('another finding to address before merge');
    await clickCaptureLast();
    await expect(page.locator('#monitor-blocks .finding').first()).toBeVisible({ timeout: 10_000 });

    // Terminate via the real shell-exit path (the app quits when the shell exits), then relaunch in
    // the same directory — proving restore survives the actual teardown, not just a graceful close.
    // Under heavy CI contention the first instance can already be tearing down by now; drive `exit`
    // only while the page is live (the assertion is restore-after-terminate, not the exact trigger),
    // and tolerate the close having already happened so a stale `app` never strands the afterEach.
    if (!page.isClosed()) await typeCommand('exit').catch(() => {});
    // The app terminates on the shell exit (grace=1ms): poll until it has no windows, resolving as
    // soon as it is gone and tolerating it having already terminated (a stale waitForEvent('close')
    // would otherwise hang on an already-emitted event).
    await expect.poll(() => app.windows().length, { timeout: 20_000 }).toBe(0).catch(() => {});
    app = await electron.launch({ args: launchArgs(), env: dirEnv });
    page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
    await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
    await openQuickSend('capture'); // the drawer starts closed after a relaunch (§22.2)

    // No re-capture: the events were rebuilt from disk and replayed into the fresh pane.
    await expect(page.locator('#monitor-blocks .finding').first()).toBeVisible({ timeout: 10_000 });
  } finally {
    rmSync(launchDir, { recursive: true, force: true });
  }
});

test('captures the visible report on the alternate screen buffer (full-screen agent, §13.4)', { tag: '@ownapp' }, async () => {
  // Claude Code 2.x draws full-screen on the alternate screen buffer, where capture was previously
  // inert (§15.9). On-demand "Capture last report" must read the visible alt frame. INTEGRATION=0 so
  // the printed report surfaces deterministically (no span-gating race), as in the replay test.
  app = await electron.launch({
    args: launchArgs(),
    env: { ...process.env, APP_SHELL: 'bash', APP_SUBMIT_DELAY_MS: '100', APP_SHELL_INTEGRATION: '0' },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await openQuickSend('capture'); // the drawer starts closed after a relaunch (§22.2)

  // Enter the alternate screen, then print the report onto it. The status strip confirms the
  // full-screen regime — the one where capture used to return nothing.
  await typeCommand('printf "\\x1b[?1049h"');
  await expect(page.locator('.status-chip[data-status="full-screen"]')).toContainText('yes');
  await typeCommand(
    "printf '%s\\n' 'Here is the summary of findings from this code review:' '- one important finding worth acting on' '- another finding to address before merge'",
  );
  await expect(termRows()).toContainText('another finding to address before merge');

  await clickCaptureLast();
  const findings = page.locator('#monitor-blocks .finding');
  await expect(findings.first()).toBeVisible({ timeout: 10_000 });
  expect(await findings.count()).toBeGreaterThan(0);
});

test('the terminal scrollbar gutter matches the terminal background — no contrasting strip (§7.1)', async () => {
  // xterm paints the viewport (scrollbar gutter included) with its inline theme background; left at
  // xterm's #000 default it shows as a black strip a full-screen agent (alt buffer, no scrollback) can't
  // cover, against the themed --term-bg pane. terminal.ts seeds the theme background from --term-bg so
  // the gutter is the same colour as the terminal. Asserted via computed style (no PTY input needed) so
  // the fix itself is under test, not the shell.
  const viewportBg = await page
    .locator('#terminal .xterm-viewport')
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  const paneBg = await page
    .locator('#terminal-view')
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(viewportBg).toBe(paneBg);
  expect(viewportBg).not.toBe('rgb(0, 0, 0)'); // not xterm's hardcoded-black default
});

test('the scrollbar gutter re-matches the terminal background after a live theme toggle (§7.1/§7.4)', async () => {
  // The gutter fill is xterm's inline theme background, seeded once at construction; --term-bg differs
  // per theme, so without re-seeding on the #tg toggle the strip would reappear one theme behind. Drives
  // the real renderer theme toggle (no PTY input) and re-asserts the gutter tracks the pane in the new
  // theme. Keyed off data-theme (the toggle's direct effect), not a pre-click bg snapshot, so the startup
  // persisted-theme load can't race the assertion.
  const viewportBg = () =>
    page.locator('#terminal .xterm-viewport').evaluate((el) => getComputedStyle(el).backgroundColor);
  const paneBg = () =>
    page.locator('#terminal-view').evaluate((el) => getComputedStyle(el).backgroundColor);
  const themeAttr = () => page.evaluate(() => document.documentElement.getAttribute('data-theme'));

  const start = await themeAttr();
  await page.locator('#tg').click();
  await expect.poll(themeAttr).not.toBe(start); // the toggle landed (theme genuinely changed)
  expect(await viewportBg()).toBe(await paneBg()); // gutter re-matched the pane in the new theme
  await page.locator('#tg').click(); // restore the starting theme for later tests
});

test('dragging a file over the terminal shows a drop-target affordance (§7.8)', async () => {
  // Slice 3: the drag affordance drives the real renderer wiring with no PTY input. Without the §7.8
  // handler the class never appears.
  const terminal = page.locator('#terminal');
  await expect(terminal).not.toHaveClass(/drag-over/);
  await terminal.dispatchEvent('dragenter');
  await expect(terminal).toHaveClass(/drag-over/);
  await terminal.dispatchEvent('dragleave');
  await expect(terminal).not.toHaveClass(/drag-over/);
});

test('dropping a file pastes its single-quoted path at the prompt, no submit (§7.8)', async () => {
  // Slices 1–2: a real File carrying an OS path (so the preload webUtils bridge resolves it) is obtained
  // via a hidden <input>, then dispatched as a native drop onto #terminal. The §7.8 handler pastes the
  // single-quoted path through term.paste(), which the shell echoes at the prompt (no Enter → not run).
  const tmpDir = mkdtempSync(join(tmpdir(), 'agent-term-drop-'));
  const dropped = join(tmpDir, 'shot.png');
  writeFileSync(dropped, 'x');

  await page.evaluate(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.id = 'e2e-drop-input';
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    document.body.appendChild(input);
  });
  await page.locator('#e2e-drop-input').setInputFiles(dropped);
  await page.locator('#terminal .xterm-screen').click(); // prompt focus, so the pasted path lands there

  await page.evaluate(() => {
    const input = document.getElementById('e2e-drop-input') as HTMLInputElement;
    const dt = new DataTransfer();
    for (const f of Array.from(input.files ?? [])) dt.items.add(f);
    document
      .getElementById('terminal')!
      .dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  });

  await expect(termRows()).toContainText(`'${dropped}'`);
  rmSync(tmpDir, { recursive: true, force: true });
});

test('capture ↔ terminal cross-highlight: double-click reveals each side (§16.8)', { tag: '@ownapp' }, async () => {
  // APP_SHELL_INTEGRATION=0 so the printed report surfaces deterministically (as in the replay test).
  app = await electron.launch({
    args: launchArgs(),
    env: { ...process.env, APP_SHELL: 'bash', APP_SUBMIT_DELAY_MS: '100', APP_SHELL_INTEGRATION: '0' },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await openQuickSend('capture'); // the drawer starts closed after a relaunch (§22.2)

  // Feed the report through base64 so the finding phrases appear ONLY in the command's OUTPUT, not
  // its echoed input: with integration off the scanner captures the echo region too, so a literal
  // phrase would match twice (echo + output) and a terminal double-click could land on the echo.
  const reportB64 =
    'SGVyZSBpcyB0aGUgY3Jvc3MtaGlnaGxpZ2h0IHN1bW1hcnkgb2YgZmluZGluZ3MgYmVsb3c6Ci0gY3Jvc3MtaGlnaGxpZ2h0IGZpbmRpbmcgb25lIHdvcnRoIGFjdGluZyBvbiBub3cKLSBjcm9zcy1oaWdobGlnaHQgZmluZGluZyB0d28gdG8gYWRkcmVzcyBiZWZvcmUgbWVyZ2UK';
  await typeCommand(`echo '${reportB64}' | base64 -d`);
  await expect(termRows()).toContainText('finding two to address before merge');
  await clickCaptureLast();

  // Each list item splits into an individually-actionable .finding card; the report blob itself is
  // never a card (§24.1).
  const findingOne = page.locator('#monitor-blocks .finding', { hasText: 'finding one worth acting on now' });
  const findingTwo = page.locator('#monitor-blocks .finding', { hasText: 'finding two to address before merge' });
  await expect(findingOne).toHaveCount(1, { timeout: 10_000 });
  await expect(findingTwo).toHaveCount(1);

  // Capture → terminal: revealing a single finding decorates only that chunk's rows — a class
  // distinct from the selection decoration (§16.8).
  await findingOne.dblclick();
  await expect(page.locator('.xterm-decoration.reveal-highlight').first()).toBeVisible();

  // Terminal → capture: a word on that finding's row reveals the specific chunk, not the whole report.
  const rowIdx = await findRowIndex('- cross-highlight finding one worth acting on now');
  expect(rowIdx).toBeGreaterThanOrEqual(0);
  await page.locator('.xterm-rows > div').nth(rowIdx).dblclick();
  await expect(findingOne).toHaveClass(/revealed/);

  // Regression guard (§16.8): capture spans are anchored to xterm markers, which move with their
  // lines through reflow, so scan-time absolute rows can't go stale and mis-target. Narrowing the
  // window re-wraps the echoed input and pushes output findings to new absolute rows; re-running
  // terminal → capture against finding TWO would hit the wrong chunk under a stale-row mapping.
  await expect(findingOne).not.toHaveClass(/revealed/, { timeout: 12_000 }); // let the prior reveal self-clear
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(480, 600));
  // Reflow keeps shifting rows over the 80 ms debounce and one dblclick can land between rows
  // mid-reflow — so retry find→dblclick→reveal as a unit until finding TWO's chunk resolves.
  await expect
    .poll(
      async () => {
        const r = await findRowIndexContaining('finding two');
        if (r < 0) return false;
        await page.locator('.xterm-rows > div').nth(r).dblclick();
        return ((await findingTwo.getAttribute('class')) ?? '').includes('revealed');
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  await expect(findingOne).not.toHaveClass(/revealed/); // mapped to TWO's chunk, not the whole report
});

// ---- §16: action window — todo lists, focus rule, layout ----

test('only the active tab’s panel is visible (§16.1)', async () => {
  const capture = page.locator('#panel-capture');
  const todo = page.locator('#panel-todo');

  await expect(capture).toBeVisible();
  await expect(todo).toBeHidden();

  await page.locator('#tab-todo').click();
  await expect(todo).toBeVisible();
  await expect(capture).toBeHidden();

  await page.locator('#tab-capture').click();
  await expect(capture).toBeVisible();
  await expect(todo).toBeHidden();
});

test('cd between directories swaps the repo-scoped todo list (§16.3)', async () => {
  const todo = (text: string) => page.locator('.todo').filter({ hasText: text });

  await cdToTempDir('repoA');
  await page.locator('#tab-todo').click();
  await page.locator('#todo-new').fill('A-side todo');
  await page.locator('#todo-add-btn').click();
  await expect(todo('A-side todo')).toHaveCount(1);

  // cd elsewhere → the list swaps to that dir's (empty) list (§16.3).
  await cdToTempDir('repoB');
  await expect(todo('A-side todo')).toHaveCount(0);

  // cd back → A's todo returns, reread from its repo-local store (§16.3).
  await typeCommand('cd "/tmp/agent-term-e2e-repoA"');
  await expect(todo('A-side todo')).toHaveCount(1);
});

// ---- §24.2.1: restored todo-panel functionality (manual add, reorder, two-step delete) ----

test('a manually-added todo persists across a reload (§24.2.1 manual add)', async () => {
  await cdToTempDir('manualadd');
  await page.locator('#tab-todo').click();
  await page.locator('#todo-new').fill('hand-written e2e todo');
  await page.locator('#todo-add-btn').click();
  const row = page.locator('.todo').filter({ hasText: 'hand-written e2e todo' });
  await expect(row).toHaveCount(1);

  // Persisted to the repo's todos.json, so a reloaded pane re-pulls it (§24.2.1).
  await page.reload();
  await openQuickSend('todo');
  await expect(page.locator('.todo').filter({ hasText: 'hand-written e2e todo' })).toHaveCount(1);
});

test('two-step delete: Confirm then Undo keeps the todo, no server delete (§24.2.1)', async () => {
  await cdToTempDir('deltodo');
  await page.locator('#tab-todo').click();
  await page.locator('#todo-new').fill('delete-me-e2e');
  await page.locator('#todo-add-btn').click();
  const row = page.locator('.todo').filter({ hasText: 'delete-me-e2e' });
  await expect(row).toHaveCount(1);

  await row.getByRole('button', { name: 'Delete todo' }).click();
  await page.getByRole('button', { name: 'Confirm delete' }).click();
  await expect(page.locator('.todo-undo')).toBeVisible();
  await page.locator('.todo-undo').click();
  await expect(page.locator('.todo').filter({ hasText: 'delete-me-e2e' })).toHaveCount(1);

  // The reverted delete never reached the store, so a reload still shows it (§24.2.1).
  await page.reload();
  await openQuickSend('todo');
  await expect(page.locator('.todo').filter({ hasText: 'delete-me-e2e' })).toHaveCount(1);
});

test('reorder: Move down swaps two todos and the new order persists (§24.2.1)', async () => {
  await cdToTempDir('reorder');
  await page.locator('#tab-todo').click();
  const add = async (t: string) => {
    await page.locator('#todo-new').fill(t);
    await page.locator('#todo-add-btn').click();
    await expect(page.locator('.todo').filter({ hasText: t })).toHaveCount(1);
  };
  await add('reorder-first-e2e');
  await add('reorder-second-e2e');

  const texts = () => page.locator('#panel-todo .todos .todo .tx').allInnerTexts();
  expect(await texts()).toEqual(['reorder-first-e2e', 'reorder-second-e2e']);

  await page.locator('.todo').filter({ hasText: 'reorder-first-e2e' }).getByRole('button', { name: 'Move down' }).click();
  await expect.poll(texts).toEqual(['reorder-second-e2e', 'reorder-first-e2e']);

  // Persisted to todos.json, so the swapped order survives a reload (§24.2.1).
  await page.reload();
  await openQuickSend('todo');
  await expect.poll(texts).toEqual(['reorder-second-e2e', 'reorder-first-e2e']);
});

test('tri-state: Send marks a todo in-progress (mixed), then the checkbox cycles it to done (§16.3)', async () => {
  await cdToTempDir('tristate');
  await page.locator('#tab-todo').click();
  await page.locator('#todo-new').fill('tri-state-e2e');
  await page.locator('#todo-add-btn').click();
  const row = page.locator('.todo').filter({ hasText: 'tri-state-e2e' });
  const chk = row.locator('.chk');
  await expect(chk).toHaveAttribute('aria-checked', 'false'); // not started

  // Send marks the todo in_progress → the checkbox renders mixed (§16.3).
  await row.getByRole('button', { name: 'Send todo to agent' }).click();
  await page.locator('#tab-todo').click(); // Send revealed the terminal view — return to the list
  await expect(chk).toHaveAttribute('aria-checked', 'mixed');

  // A checkbox click on an in-progress todo completes it, persisted (§16.3).
  await chk.click();
  await expect(chk).toHaveAttribute('aria-checked', 'true');
  await page.reload();
  await openQuickSend('todo');
  await expect(page.locator('.todo').filter({ hasText: 'tri-state-e2e' }).locator('.chk')).toHaveAttribute('aria-checked', 'true');
});

// ---- §24.1C: the converged three-view shell (views, docked drawer, theme) ----

test('switches views via hotkey and nav button, showing one pane at a time (§22.4)', async () => {
  const v1 = page.locator('[data-viewpane="1"]');
  const v2 = page.locator('[data-viewpane="2"]');
  await expect(v1).toBeVisible();
  await expect(v2).toBeHidden();

  await page.keyboard.press('Control+2');
  await expect(v2).toBeVisible();
  await expect(v1).toBeHidden();
  await expect(page.locator('[data-viewbtn="2"]')).toHaveClass(/on/);

  await page.locator('[data-viewbtn="1"]').click();
  await expect(v1).toBeVisible();
  await expect(v2).toBeHidden();
});

test('switching to the terminal view focuses it, so the keyboard lands there to keep typing (§22.4)', async () => {
  await page.keyboard.press('Control+2');
  await expect(page.locator('[data-viewpane="2"]')).toBeVisible();
  await expect(page.locator('.xterm-helper-textarea')).not.toBeFocused();

  await page.keyboard.press('Control+1');
  await expect(page.locator('[data-viewpane="1"]')).toBeVisible();
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused();
});

test('Send from a todo reveals + focuses the terminal so you can finish typing there (§16.2/§22.4)', async () => {
  await cdToTempDir('sendfocus');
  await page.locator('#tab-todo').click();
  await page.locator('#todo-new').fill('send-focus-e2e');
  await page.locator('#todo-add-btn').click();
  const row = page.locator('.todo').filter({ hasText: 'send-focus-e2e' });
  await expect(row).toHaveCount(1);

  // Park on another view so a naive focus() would land on the hidden terminal (§22.4 guard).
  await page.keyboard.press('Control+2');
  await expect(page.locator('[data-viewpane="2"]')).toBeVisible();
  await expect(page.locator('.xterm-helper-textarea')).not.toBeFocused();

  // Send injects without submitting (§16.2), reveals the terminal view, and focuses it (§22.4).
  await row.getByRole('button', { name: 'Send todo to agent' }).click();
  await expect(page.locator('[data-viewpane="1"]')).toBeVisible();
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused();
  await expect(termRows()).toContainText('send-focus-e2e'); // injected at the prompt, not run
});

test('switching to the Artifacts view focuses the file tree for immediate keyboard nav (§22.4)', async () => {
  const dir = '/tmp/agent-term-e2e-artfocus';
  await typeCommand(
    `rm -rf "${dir}" && mkdir -p "${dir}" && cd "${dir}" && git init -q && ` +
      `git config user.email t@t && git config user.name T && printf 'x\\n' > a.md && ` +
      `git add -A && git commit -qm init && printf 'more\\n' >> a.md && pwd`,
  );
  await expect(page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${dir}\\s*$`) })).not.toHaveCount(0);
  await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });

  // Discovery is async, so the first visit has nothing for focus to land on yet.
  await page.keyboard.press('Control+2');
  await expect(page.locator('#artifacts .tree .f').filter({ hasText: 'a.md' })).toHaveCount(1);

  // Returning once the tree is loaded must land focus on it, not nowhere (§22.4).
  await page.keyboard.press('Control+1');
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused();
  await page.keyboard.press('Control+2');
  await expect(page.locator('#artifacts [role="treeitem"]').first()).toBeFocused();
});

test('the artifact viewer discovers real repo files and sends a selection to a todo (§20.1/§20.2)', async () => {
  // doc.md is edited after commit (curated/changed); src/app.ts is committed-unchanged (whole-repo
  // only) — the two cases the curated-vs-all discovery distinction turns on (§20.1).
  const dir = '/tmp/agent-term-e2e-artrepo';
  await typeCommand(
    `rm -rf "${dir}" && mkdir -p "${dir}/src" && cd "${dir}" && git init -q && ` +
      `git config user.email t@t && git config user.name T && ` +
      `printf '# Doc\\n\\nThe scanner carves tool calls.\\n' > doc.md && ` +
      `printf 'export const QUIET = 1;\\n' > src/app.ts && ` +
      `git add -A && git commit -qm init && printf 'more\\n' >> doc.md && pwd`,
  );
  await expect(page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${dir}\\s*$`) })).not.toHaveCount(0);
  await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });

  await page.keyboard.press('Control+2');
  await expect(page.locator('[data-viewpane="2"]')).toBeVisible();

  // Curated discovery (§20.1): the working-tree change is listed; the committed-unchanged file is not.
  const tree = page.locator('#artifacts .tree');
  await expect(tree.locator('.f').filter({ hasText: 'doc.md' })).toHaveCount(1);
  await expect(tree.locator('.f').filter({ hasText: 'app.ts' })).toHaveCount(0);
  await expect(tree.locator('.f').filter({ hasText: 'doc.md' })).toContainText('changed');

  // A passage selected in the rendered markdown routes to the todo list (§16.2 sink).
  const body = page.locator('#artifacts .vbody');
  await tree.locator('.f').filter({ hasText: 'doc.md' }).click();
  await expect(body.locator('h1')).toContainText('Doc');
  await body.locator('p').filter({ hasText: 'carves tool calls' }).selectText();
  await page.locator('#artifacts .art-todo').click();
  await page.locator('#tab-todo').click();
  await expect(page.locator('.todo').filter({ hasText: 'The scanner carves tool calls' })).toHaveCount(1);

  // The whole-repo scope reveals the committed file; code renders in CodeMirror (§20.1/§20.2).
  await page.locator('#artifacts .scope-toggle input').check();
  const appRow = tree.locator('.f').filter({ hasText: 'app.ts' });
  await expect(appRow).toHaveCount(1);
  await appRow.click();
  await expect(body.locator('.cm-editor')).toBeVisible();
  await expect(body.locator('.cm-editor')).toContainText('QUIET');
});

test('the viewer live-reloads an open artifact when it changes on disk, with no cd (§20.1)', async () => {
  // The bug: the viewer only re-pulls on a cwd change, so an on-disk edit to the open file is unseen.
  // A file changing under the tree root must reflect in the viewer with no cd and no manual refresh.
  const dir = '/tmp/agent-term-e2e-artlive';
  await typeCommand(
    `rm -rf "${dir}" && mkdir -p "${dir}" && cd "${dir}" && git init -q && ` +
      `git config user.email t@t && git config user.name T && ` +
      `printf '# Live\\n\\nfirst paragraph.\\n' > doc.md && ` +
      `git add -A && git commit -qm init && printf 'edited\\n' >> doc.md && pwd`,
  );
  await expect(page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${dir}\\s*$`) })).not.toHaveCount(0);
  await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });

  await page.locator('[data-viewbtn="2"]').click();
  await expect(page.locator('[data-viewpane="2"]')).toBeVisible();
  const tree = page.locator('#artifacts .tree');
  await expect(tree.locator('.f').filter({ hasText: 'doc.md' })).toHaveCount(1);
  await tree.locator('.f').filter({ hasText: 'doc.md' }).click();
  const body = page.locator('#artifacts .vbody');
  await expect(body).toContainText('first paragraph');

  // Edit the open file on disk — no cd, no manual refresh. The live watcher must re-render it.
  appendFileSync(join(dir, 'doc.md'), '\nLIVERELOADMARKER\n');
  await expect(body).toContainText('LIVERELOADMARKER', { timeout: 6_000 });
});

test('surfaces the .agent-terminal/loop/ tree in the viewer, hides the app-state siblings, and live-reloads an edited loop file (#126 AC1/AC2/AC4/AC5)', async () => {
  // #126's tracer bullet, RED-first top of the slice ladder (plan §Slice): the §28 in-terminal loop's
  // working tree under .agent-terminal/loop/ must surface in the viewer tagged `loop` (at any depth — the
  // depth-0 run-state file and the nested artifacts/reports/consolidate files), while the app's OWN state
  // files directly under .agent-terminal/ stay hidden (AC4), and an on-disk edit to an OPEN loop file must
  // re-render with no cd / no manual refresh (AC5, the §20.1 live-reload path). flow-state.yaml is COMMITTED
  // so "state absent" is can-fail in whole-repo scope (a tracked sibling only the isUnderAppStateDir filter
  // keeps out), not vacuously green against the untracked-.agent-terminal git collapse.
  const dir = '/tmp/agent-term-e2e-artloop';
  await typeCommand(
    `rm -rf "${dir}" && mkdir -p "${dir}/.agent-terminal/loop/artifacts" "${dir}/.agent-terminal/loop/reports" "${dir}/.agent-terminal/loop/consolidate" && ` +
      `cd "${dir}" && git init -q && git config user.email t@t && git config user.name T && ` +
      `printf '# Base\\n' > README.md && git add -A && git commit -qm init && ` +
      `printf '# Loop plan\\n\\nThe sliced plan for this run.\\n' > .agent-terminal/loop/artifacts/plan.md && ` +
      `printf '# Round 1 report\\n' > .agent-terminal/loop/reports/1.md && ` +
      `printf '# Round 1 consolidation\\n' > .agent-terminal/loop/consolidate/1.md && ` +
      `printf 'schema_version: 1\\nloop: work\\nstep: work\\nstatus: working\\n' > .agent-terminal/loop/run-state.yaml && ` +
      `printf 'schema_version: 1\\nstatus: idle\\n' > .agent-terminal/flow-state.yaml && ` +
      `printf '[]\\n' > .agent-terminal/todos.json && ` +
      `git add -f .agent-terminal/flow-state.yaml && git commit -qm state && pwd`,
  );
  await expect(page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${dir}\\s*$`) })).not.toHaveCount(0);
  await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });

  await page.locator('[data-viewbtn="2"]').click();
  await expect(page.locator('[data-viewpane="2"]')).toBeVisible();
  const tree = page.locator('#artifacts .tree');
  const body = page.locator('#artifacts .vbody');

  // AC1/AC2 — the loop tree surfaces (depth-0 run-state.yaml + the three nested files), each row carrying
  // the `loop` provenance tag.
  const planRow = tree.locator('.f').filter({ hasText: 'plan.md' });
  await expect(planRow).toHaveCount(1);
  await expect(planRow).toContainText('loop');
  await expect(tree.locator('.f').filter({ hasText: 'run-state.yaml' })).toHaveCount(1);
  await expect(tree.locator('.f').filter({ hasText: '1.md' })).toHaveCount(2); // reports/1.md + consolidate/1.md

  // AC1 — a loop file opens in the viewer body.
  await planRow.click();
  await expect(body).toContainText('The sliced plan for this run');

  // AC5 — an on-disk edit to the OPEN loop file re-renders with no cd, even though it lives under
  // .agent-terminal/ (gitignore-excluded in a real run; the live-reload watch surface still covers it).
  appendFileSync(join(dir, '.agent-terminal/loop/artifacts/plan.md'), '\nAC5LOOPRELOADMARKER\n');
  await expect(body).toContainText('AC5LOOPRELOADMARKER', { timeout: 6_000 });

  // AC4 — the app's own state files never surface, even in whole-repo scope where the committed
  // flow-state.yaml is a TRACKED file discovery would otherwise list (the can-fail half — an untracked
  // sibling would collapse and be vacuously absent). The loop tree is re-admitted in curated scope only
  // (§20.1, artifactTree.ts): switching to whole-repo scope drops it too, since it is untracked working
  // state under .agent-terminal/, not a tracked file — so its disappearance here pins that curated-only rule.
  await page.locator('#artifacts .scope-toggle input').check();
  await expect(planRow).toHaveCount(0); // loop tree is curated-only; whole-repo scope shows tracked files
  await expect(tree.locator('.f').filter({ hasText: 'flow-state.yaml' })).toHaveCount(0);
  await expect(tree.locator('.f').filter({ hasText: 'todos.json' })).toHaveCount(0);
});

test('the viewer starts in sync with the terminal cwd, before any cd (§20.1)', { tag: '@ownapp' }, async () => {
  // bash spawns in $HOME (§5/§20.1): the viewer must discover there from the first paint, not in the
  // Electron process dir — so a marker placed in a controlled HOME must show with no cd.
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-home-'));
  writeFileSync(join(home, 'home-marker.md'), '# Home marker\n');
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await page.keyboard.press('Control+2');
  await expect(page.locator('[data-viewpane="2"]')).toBeVisible();
  const tree = page.locator('#artifacts .tree');
  await expect(tree.locator('.f').filter({ hasText: 'home-marker.md' })).toHaveCount(1);
  await app.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
  rmSync(home, { recursive: true, force: true });
});

test('outside a git repo the viewer shows the whole cwd tree (§20.1)', async () => {
  const dir = '/tmp/agent-term-e2e-plaindir';
  await typeCommand(`rm -rf "${dir}" && mkdir -p "${dir}" && cd "${dir}" && printf 'hello\\n' > scratch.md && pwd`);
  await expect(page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${dir}\\s*$`) })).not.toHaveCount(0);
  await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });

  await page.keyboard.press('Control+2');
  const tree = page.locator('#artifacts .tree');
  await expect(tree.locator('.f').filter({ hasText: 'scratch.md' })).toHaveCount(1);
  // No curated/whole-repo distinction outside a repo — the scope toggle is hidden.
  await expect(page.locator('#artifacts .scope-toggle')).toBeHidden();
});

test('the artifact tree lists a long file name by its whole name (§20.2)', async () => {
  const dir = '/tmp/agent-term-e2e-longname';
  const longName = 'a-really-extremely-long-artifact-file-name-that-exceeds-the-tree-pane-width.md';
  await typeCommand(`rm -rf "${dir}" && mkdir -p "${dir}" && cd "${dir}" && git init -q && printf 'x\\n' > "${longName}" && pwd`);
  await expect(page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${dir}\\s*$`) })).not.toHaveCount(0);
  await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });

  await page.keyboard.press('Control+2');
  const fn = page.locator('#artifacts .treelist .f .fn').first();
  await expect(fn).toHaveText(longName);
});

test('the code viewer marks changed lines with a gutter stripe and a line tint (§20.2)', async () => {
  // Only line 2 is modified post-commit: the viewer must mark it at its current-file position, not
  // as a diff (§20.2).
  const dir = '/tmp/agent-term-e2e-changedlines';
  await typeCommand(
    `rm -rf "${dir}" && mkdir -p "${dir}/src" && cd "${dir}" && git init -q && ` +
      `git config user.email t@t && git config user.name T && ` +
      `printf 'const a = 1;\\nconst b = 2;\\nconst c = 3;\\n' > src/app.ts && ` +
      `git add -A && git commit -qm init && ` +
      `printf 'const a = 1;\\nconst b = 99;\\nconst c = 3;\\n' > src/app.ts && pwd`,
  );
  await expect(page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${dir}\\s*$`) })).not.toHaveCount(0);
  await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });

  await page.keyboard.press('Control+2');
  const row = page.locator('#artifacts .tree .f').filter({ hasText: 'app.ts' });
  await expect(row).toHaveCount(1);
  await row.click();
  const body = page.locator('#artifacts .vbody');
  await expect(body.locator('.cm-editor')).toBeVisible();
  await expect(body.locator('.cm-editor')).toContainText('99');
  // Only line 2 changed → exactly one tinted line and one gutter stripe.
  await expect(body.locator('.cm-changedLine')).toHaveCount(1);
  await expect(body.locator('.cm-changedGutter')).toHaveCount(1);
});

test('curated tree is the superset: committed-in-PR files show tagged PR with base-relative changed lines (§20.1/§20.2)', async () => {
  // On a feature branch off main: feature.ts is COMMITTED (nothing uncommitted) yet must appear in the
  // curated tree tagged PR, and its lines must mark as changed relative to the PR base — not vs HEAD,
  // where a committed file reads as clean. The base resolves via the local-main fallback (no gh/PR).
  const dir = '/tmp/agent-term-e2e-prtree';
  await typeCommand(
    `rm -rf "${dir}" && mkdir -p "${dir}/src" && cd "${dir}" && git init -q && git branch -M main && ` +
      `git config user.email t@t && git config user.name T && ` +
      `printf 'export const BASE = 1;\\n' > src/app.ts && ` +
      `git add -A && git commit -qm init && ` +
      `git checkout -q -b feature && ` +
      `printf 'export const FEATURE = 1;\\nexport const MORE = 2;\\n' > src/feature.ts && ` +
      `git add src/feature.ts && git commit -qm feat && ` +
      `printf 'export const WORKING = 9;\\n' >> src/app.ts && pwd`,
  );
  await expect(page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${dir}\\s*$`) })).not.toHaveCount(0);
  await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });

  await page.keyboard.press('Control+2');
  await expect(page.locator('[data-viewpane="2"]')).toBeVisible();
  const tree = page.locator('#artifacts .tree');

  // feature.ts is committed on the branch (clean working tree) but present + tagged PR (§20.1).
  const featureRow = tree.locator('.f').filter({ hasText: 'feature.ts' });
  await expect(featureRow).toHaveCount(1);
  await expect(featureRow).toContainText('PR');
  // app.ts is committed on the base and only edited in the working tree → changed, not PR.
  await expect(tree.locator('.f').filter({ hasText: 'app.ts' })).toContainText('changed');

  // The committed-in-PR file's lines mark as changed vs the base — both lines of the new file (§20.2).
  await featureRow.click();
  const body = page.locator('#artifacts .vbody');
  await expect(body.locator('.cm-editor')).toContainText('FEATURE');
  await expect(body.locator('.cm-changedLine')).toHaveCount(2);
});

test('the viewer gates the sinks on a selection and steps through changed sections (§20.2)', async () => {
  // Two far-apart edits (lines 2 and 180) in a 200-line file: change 2 is off-screen at open, so the
  // readout/controls must follow the viewport, not a static index (§20.2).
  const dir = '/tmp/agent-term-e2e-changenav';
  await typeCommand(
    `rm -rf "${dir}" && mkdir -p "${dir}/src" && cd "${dir}" && git init -q && ` +
      `git config user.email t@t && git config user.name T && ` +
      `seq 1 200 | sed 's|.*|// line &|' > src/app.ts && ` +
      `git add -A && git commit -qm init && ` +
      `sed -i '2s/$/ EDIT2/; 180s/$/ EDIT180/' src/app.ts && pwd`,
  );
  await expect(page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${dir}\\s*$`) })).not.toHaveCount(0);
  await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });

  await page.keyboard.press('Control+2');
  const row = page.locator('#artifacts .tree .f').filter({ hasText: 'app.ts' });
  await expect(row).toHaveCount(1);
  await row.click();
  const body = page.locator('#artifacts .vbody');
  await expect(body.locator('.cm-editor')).toBeVisible();

  // The sinks gate on a selection: disabled with nothing highlighted, enabled once a passage is selected.
  const send = page.locator('#artifacts .art-send');
  const todo = page.locator('#artifacts .art-todo');
  await expect(send).toBeDisabled();
  await expect(todo).toBeDisabled();

  // Open at the top → only change 1 on screen; change 2 (line 180) is below the fold.
  const count = page.locator('#artifacts .art-navcount');
  const prev = page.locator('#artifacts .art-prev');
  const next = page.locator('#artifacts .art-next');
  await expect(count).toHaveText('1 / 2');
  await expect(prev).toBeDisabled();
  await expect(next).toBeEnabled();

  await body.locator('.cm-line').filter({ hasText: 'EDIT2' }).selectText();
  await expect(send).toBeEnabled();
  await expect(todo).toBeEnabled();

  // Next jumps to the off-screen change → readout follows the viewport, boundaries flip (§20.2).
  await next.click();
  await expect(count).toHaveText('2 / 2');
  await expect(next).toBeDisabled();
  await expect(prev).toBeEnabled();
  await prev.click();
  await expect(count).toHaveText('1 / 2');
});

test('the viewer has a keyboard-accessible full-screen mode (§20.2)', async () => {
  const dir = '/tmp/agent-term-e2e-fullscreen';
  await typeCommand(
    `rm -rf "${dir}" && mkdir -p "${dir}" && cd "${dir}" && git init -q && ` +
      `printf '# Doc\\n\\nbody\\n' > doc.md && pwd`,
  );
  await expect(page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${dir}\\s*$`) })).not.toHaveCount(0);
  await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });

  await page.keyboard.press('Control+2');
  const appEl = page.locator('#app');
  const rail = page.locator('#app .rail');
  const drawer = page.locator('#app #drawer');
  await expect(rail).toBeVisible();

  // Full screen hides all app chrome and collapses (inert) the header + tree (§20.2).
  const vbar = page.locator('#artifacts .vbar');
  const treePanel = page.locator('#artifacts .tree');
  await page.locator('#artifacts .art-fs').click();
  await expect(appEl).toHaveClass(/viewer-fullscreen/);
  await expect(rail).toBeHidden();
  await expect(drawer).toBeHidden();
  await expect(vbar).toHaveClass(/is-collapsed/);
  await expect(treePanel).toHaveClass(/is-collapsed/);

  // The edge strips pop the collapsed header and tree open.
  await page.locator('#artifacts .fs-strip-top').click();
  await expect(vbar).not.toHaveClass(/is-collapsed/);
  await page.locator('#artifacts .fs-strip-left').click();
  await expect(treePanel).not.toHaveClass(/is-collapsed/);

  await page.keyboard.press('Escape');
  await expect(appEl).not.toHaveClass(/viewer-fullscreen/);
  await expect(rail).toBeVisible();

  // Keyboard path (§20.2 a11y): on entering, focus lands on the top strip, so Enter there must pop
  // the header open — the whole flow must be reachable with no pointer.
  await page.locator('#artifacts .art-fs').focus();
  await page.keyboard.press('Enter');
  await expect(appEl).toHaveClass(/viewer-fullscreen/);
  await page.keyboard.press('Enter'); // top strip is focused → opens the header
  await expect(vbar).not.toHaveClass(/is-collapsed/);
  await page.locator('#artifacts .art-fs').click(); // the in-header exit control
  await expect(appEl).not.toHaveClass(/viewer-fullscreen/);
});

test('the viewer is keyboard-focusable and scrollable (§20.2 a11y)', async () => {
  // Tall markdown + tall code files so both scroll containers actually overflow.
  const dir = '/tmp/agent-term-e2e-a11yscroll';
  await typeCommand(
    `rm -rf "${dir}" && mkdir -p "${dir}/src" && cd "${dir}" && git init -q && ` +
      `{ echo '# Doc'; for i in $(seq 1 300); do echo "para line $i"; done; } > doc.md && ` +
      `seq 1 300 | sed 's|.*|// line &|' > src/app.ts && pwd`,
  );
  await expect(page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${dir}\\s*$`) })).not.toHaveCount(0);
  await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });

  await page.keyboard.press('Control+2');
  const tree = page.locator('#artifacts .tree');
  const body = page.locator('#artifacts .vbody');

  // Markdown: the body itself is the focusable scroll region (§20.2 a11y).
  await tree.locator('.f').filter({ hasText: 'doc.md' }).click();
  await expect(body.locator('p').first()).toBeVisible();
  expect(await body.evaluate((e) => (e as HTMLElement).tabIndex)).toBe(0);
  await body.focus();
  expect(await body.evaluate((e) => document.activeElement === e)).toBe(true);
  await page.keyboard.press('End');
  await expect.poll(() => body.evaluate((e) => e.scrollTop)).toBeGreaterThan(0);

  // Code: the editor's scroller is the focusable scroll region (§20.2 a11y).
  await page.locator('#artifacts .scope-toggle input').check();
  await tree.locator('.f').filter({ hasText: 'app.ts' }).click();
  const scroller = page.locator('#artifacts .cm-scroller');
  await expect(scroller).toBeVisible();
  expect(await scroller.evaluate((e) => (e as HTMLElement).tabIndex)).toBe(0);
  await scroller.focus();
  await page.keyboard.press('End');
  await expect.poll(() => scroller.evaluate((e) => e.scrollTop)).toBeGreaterThan(0);
});

test('the full-screen tree popout is resizable and remembers its width (§20.2)', async () => {
  const dir = '/tmp/agent-term-e2e-fspopout';
  await typeCommand(
    `rm -rf "${dir}" && mkdir -p "${dir}" && cd "${dir}" && git init -q && printf '# Doc\\n' > doc.md && pwd`,
  );
  await expect(page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${dir}\\s*$`) })).not.toHaveCount(0);
  await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });

  const split = page.locator('#artifacts .artsplit');
  const fsW = () => split.evaluate((e) => parseFloat((e as HTMLElement).style.getPropertyValue('--tree-w-fs')));
  const enterAndOpenTree = async (): Promise<void> => {
    await page.keyboard.press('Control+2');
    await page.locator('#artifacts .art-fs').click();
    await expect(page.locator('#app')).toHaveClass(/viewer-fullscreen/);
    await page.locator('#artifacts .fs-strip-left').click();
    await expect(page.locator('#artifacts .tree')).not.toHaveClass(/is-collapsed/);
  };

  await enterAndOpenTree();
  const before = await fsW();
  expect(before).toBeGreaterThanOrEqual(0.3 * (await page.evaluate(() => window.innerWidth))); // ≥30% default

  // Re-read the handle box per drag — it moves with the width it sets.
  const handle = page.locator('#artifacts .fs-tree-resize');
  const dragHandleBy = async (dx: number): Promise<void> => {
    const box = (await handle.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
  };

  // The start width may sit at the viewport-dependent ceiling (clamped to FS_MAX_VIEWPORT_FRAC ×
  // innerWidth), leaving a rightward drag no room to grow — so shrink to a known-narrower baseline
  // first, then assert the rightward drag widens it from there.
  await dragHandleBy(-200);
  await expect.poll(fsW).toBeLessThan(before);
  const narrow = await fsW();

  await dragHandleBy(120);
  await expect.poll(fsW).toBeGreaterThan(narrow + 50);
  const resized = await fsW();

  // The width survives a renderer reload (persisted, §20.2).
  await page.keyboard.press('Escape');
  await page.reload();
  await enterAndOpenTree();
  await expect.poll(fsW).toBeGreaterThan(resized - 8);
});

test('full-screen collapse keeps the header and tree out of the tab order (§22.2)', async () => {
  const dir = '/tmp/agent-term-e2e-fsinert';
  await typeCommand(`rm -rf "${dir}" && mkdir -p "${dir}" && cd "${dir}" && git init -q && printf '# Doc\\n' > doc.md && pwd`);
  await expect(page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${dir}\\s*$`) })).not.toHaveCount(0);
  await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });

  await page.keyboard.press('Control+2');
  await page.locator('#artifacts .art-fs').click();
  // Collapsed (slid-off) chrome is inert — its controls can't be tab-focused (§22.2).
  await expect.poll(() => canFocus('#artifacts .art-fs')).toBe(false);
  await expect.poll(() => canFocus('#artifacts .treesearch')).toBe(false);
  // Popping a panel open makes its controls reachable again.
  await page.locator('#artifacts .fs-strip-top').click();
  expect(await canFocus('#artifacts .art-fs')).toBe(true);
  await page.locator('#artifacts .fs-strip-left').click();
  expect(await canFocus('#artifacts .treesearch')).toBe(true);
});

test('the quick-send drawer is closed on startup and inert while closed (§22.2)', { tag: '@ownapp' }, async () => {
  // beforeEach opens the drawer, so relaunch a fresh app to observe the real startup default (§22.2).
  app = await electron.launch({ args: launchArgs(), env: { ...process.env, APP_SHELL: 'bash', APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  const appEl = page.locator('#app');
  await expect(appEl).not.toHaveClass(/drawer-open/);
  await expect(page.locator('#drawer')).toBeHidden();
  expect(await canFocus('#tab-capture')).toBe(false);     // closed → controls out of the tab order (§22.2)
  await page.locator('#qs').click();
  await expect(appEl).toHaveClass(/drawer-open/);
  expect(await canFocus('#tab-capture')).toBe(true);
});

test('the changed-section controls leave the tab order when the file has no changes (§22.2)', async () => {
  const dir = '/tmp/agent-term-e2e-navinert';
  await typeCommand(
    `rm -rf "${dir}" && mkdir -p "${dir}/src" && cd "${dir}" && git init -q && ` +
      `git config user.email t@t && git config user.name T && ` +
      `printf 'const a=1;\\nconst b=2;\\nconst c=3;\\n' > src/app.ts && git add -A && git commit -qm init && ` +
      `printf 'const a=1;\\nconst b=99;\\nconst c=3;\\n' > src/app.ts && printf '# Doc\\n' > doc.md && pwd`,
  );
  await expect(page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${dir}\\s*$`) })).not.toHaveCount(0);
  await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });

  await page.keyboard.press('Control+2');
  const tree = page.locator('#artifacts .tree');
  // Markdown has no changed sections → the nav controls hide and leave the tab order (§22.2).
  await tree.locator('.f').filter({ hasText: 'doc.md' }).click();
  await expect(page.locator('#artifacts .vnav')).toBeHidden();
  expect(await canFocus('#artifacts .art-prev')).toBe(false);
  // A changed code file shows the controls again.
  await tree.locator('.f').filter({ hasText: 'app.ts' }).click();
  await expect(page.locator('#artifacts .vnav')).toBeVisible();
});

test('the artifact tree pane is resizable by dragging its edge, and the width persists (§20.2)', async () => {
  await page.keyboard.press('Control+2');
  await expect(page.locator('[data-viewpane="2"]')).toBeVisible();
  const treeW = () => page.locator('#artifacts .artsplit').evaluate((el) => (el as HTMLElement).style.getPropertyValue('--tree-w'));

  const div = page.locator('#artifacts .artsplit-divider');
  const box = (await div.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 70, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => treeW()).toBe('318px'); // 248 default + 70

  // Persisted — survives a renderer reload (§20.2). A chord pressed before the reloaded renderer installs its
  // key handler is dropped, so the press repeats until the view it selects is showing.
  await page.reload();
  await expect(async () => {
    await page.keyboard.press('Control+2');
    await expect(page.locator('[data-viewpane="2"]')).toBeVisible({ timeout: 1_000 });
  }).toPass();
  await expect.poll(() => treeW()).toBe('318px');

  // Reset to default so the persisted width doesn't leak into later runs.
  await page.locator('#artifacts .artsplit-divider').dblclick();
  await expect.poll(() => treeW()).toBe('248px');
});

test('the quick-send drawer docks and undocks without a scrim, keeping the terminal visible (§16.8/§22.2)', async () => {
  const appEl = page.locator('#app');
  await expect(appEl).toHaveClass(/drawer-open/); // docked in setup (it starts closed, §22.2)

  // Ctrl+9 undocks it (the Quick-send drawer chord, §7.7); the terminal pane stays on screen (no scrim).
  await page.keyboard.press('Control+9');
  await expect(appEl).not.toHaveClass(/drawer-open/);
  await expect(page.locator('.scrim, .backdrop')).toHaveCount(0);
  await expect(page.locator('#terminal')).toBeVisible();

  await page.locator('#qs').click();
  await expect(appEl).toHaveClass(/drawer-open/);
  await expect(page.locator('#panel-capture')).toBeVisible();
  await page.locator('#dclose').click();
  await expect(appEl).not.toHaveClass(/drawer-open/);
});

test('Ctrl+9 toggles the drawer even while the terminal is focused (§22.4 / §7.7)', async () => {
  const appEl = page.locator('#app');
  await page.locator('.xterm-screen').click();
  await expect(appEl).toHaveClass(/drawer-open/);

  // The shell intercepts the chord (capture phase) ahead of xterm, so the hotkey still reaches it.
  await page.keyboard.press('Control+9');
  await expect(appEl).not.toHaveClass(/drawer-open/);
  await page.keyboard.press('Control+9');
  await expect(appEl).toHaveClass(/drawer-open/);
});

test('the terminal refits its PTY when the drawer docks/undocks (§7.1)', async () => {
  await typeCommand('echo cols-docked=$(tput cols)');
  await expect(termRows()).toContainText(/cols-docked=\d+/);
  const docked = Number((await termRows().innerText()).match(/cols-docked=(\d+)/)![1]);

  // Use the close button, not ⌘9: the terminal has focus, so xterm would consume the chord. Undocking
  // widens the terminal column and the PTY must follow (§7.1).
  await page.locator('#dclose').click();
  await expect
    .poll(
      async () => {
        await typeCommand('echo cols-wide=$(tput cols)');
        const m = (await termRows().innerText()).match(/cols-wide=(\d+)/g)?.at(-1);
        return m ? Number(m.match(/\d+/)![0]) : docked;
      },
      // The undock resize is debounced (§7.1) and each poll iteration re-types a command, so give the
      // PTY resize generous wall-clock room to settle under CI load before it is treated as failed.
      { timeout: 30_000 },
    )
    .toBeGreaterThan(docked);
});

function seedFlowRepo(prefix: string, stepId: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, '.git'), { recursive: true }); // a git root ⇒ its own repo key (§16.3)
  mkdirSync(join(dir, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(dir, '.agent-terminal', 'flow.yaml'),
    `name: ${stepId}-flow\nsteps:\n  - id: ${stepId}\n    kind: manual\n`,
  );
  return dir;
}

// Multiple co-located templates under .agent-terminal/todo-templates/ (§18.6); each template's H1
// supplies the picker's display name.
function seedFlowRepoMultiTemplate(
  prefix: string,
  stepId: string,
  opts: { skill?: string; defaultRef?: string; templates: { ref: string; title: string; items: string[] }[] },
): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, '.git'), { recursive: true });
  const td = join(dir, '.agent-terminal', 'todo-templates');
  mkdirSync(td, { recursive: true });
  for (const t of opts.templates) {
    writeFileSync(join(td, `${t.ref}.md`), `# ${t.title}\n\n` + t.items.map((i) => `- ${i}`).join('\n') + '\n');
  }
  let step = `  - id: ${stepId}\n    kind: manual\n`;
  if (opts.skill) step += `    skill: ${opts.skill}\n`;
  if (opts.defaultRef) step += `    todo_template: ${opts.defaultRef}\n`;
  writeFileSync(join(dir, '.agent-terminal', 'flow.yaml'), `name: ${stepId}-flow\nsteps:\n${step}`);
  return dir;
}

const flowStation = (i: number) => page.locator('#flow-strip .flow.vert .stn').nth(i);
const flowStepName = () => flowStation(1).locator('.nm'); // station 1 = the first real step (Not-started bookend at 0)
const flowControl = () => page.locator('#flow-strip .flow-control');
const flowPicker = () => page.locator('#app .rail:has(#flow-strip) #flow-picker');

// Multi-step manual flow named by `stepIds` (§24.2.3 T1).
function seedMultiStepFlowRepo(prefix: string, stepIds: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, '.git'), { recursive: true });
  mkdirSync(join(dir, '.agent-terminal'), { recursive: true });
  const steps = stepIds.map((id) => `  - id: ${id}\n    kind: manual\n`).join('');
  writeFileSync(join(dir, '.agent-terminal', 'flow.yaml'), `name: multi-flow\nsteps:\n${steps}`);
  return dir;
}

// §24.2.3 T3 — a 2-step manual flow whose SECOND step declares a `skill`, so Advance into it fires
// entry-on-advance (the converse of T1's "advance does not fire onEnter"). Step 1 has no skill.
function seedSkillOnSecondStepFlowRepo(prefix: string, skill: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, '.git'), { recursive: true });
  mkdirSync(join(dir, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(dir, '.agent-terminal', 'flow.yaml'),
    `name: entry-flow\nsteps:\n  - id: groom\n    kind: manual\n  - id: build\n    kind: manual\n    skill: ${skill}\n`,
  );
  return dir;
}

// §24.2.3 T3 — second step is a loop with `bootstrap: pickup` and a required typed input
// (§18.3/§18.4): entering prompts via the modal, Confirm injects `agent-loop pickup <input>`
// (subject to the §19.3 busy refusal) and persists the value.
// A §27 loop step (explicit `loop_namespace: app`) with a REQUIRED github-ticket input, so entering it
// opens the typed-input modal (§18.4). Bound to `infra-loop`, which declares NO `pickup:` block, so entry
// runs only a work turn (no git/gh bootstrap ports) — the input-resolution and input-clearing behaviours
// under test are engine-neutral and unaffected by that turn.
function seedBootstrapFlowRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, '.git'), { recursive: true });
  mkdirSync(join(dir, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(dir, '.agent-terminal', 'flow.yaml'),
    'name: dev-flow\nsteps:\n' +
      '  - id: groom\n    kind: manual\n' +
      '  - id: plan\n    kind: loop\n    loop: infra-loop\n    loop_namespace: app\n' +
      '    inputs:\n      - name: ticket\n        type: github-ticket\n        required: true\n',
  );
  return dir;
}

const inputModal = () => page.locator('#flow-modal-host .flow-modal');

const SERVED_TICKET_FILES = { json: 'issue.json', body: 'issue.body', labels: 'issue.labels' } as const;

interface ServedTicket {
  number: string;
  title: string;
  url: string;
  body: string;
  labels: string[];
}

const FLOW_Y_ID = 'flow-y-from-ticket';

const TICKET_NAMING_Y: ServedTicket = {
  number: '167',
  title: 'A ticket that names another flow',
  url: 'https://github.com/fake/repo/issues/167',
  body: `Run this with ${FLOW_Y_ID}, please.\n\nflow: ${FLOW_Y_ID}\n`,
  labels: [`flow/${FLOW_Y_ID}`],
};

// The launch env that makes seedFakeGhGit's gh answer `issue view <ticket.number>` from `ticket`. Spread `env` into
// the app's env alongside FAKE_GHGIT_LOG; the caller removes `dir`.
function seedServedTicket(ticket: ServedTicket): { dir: string; env: Record<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), 'agent-term-e2e-ticket-'));
  const file = (name: keyof typeof SERVED_TICKET_FILES): string => join(dir, SERVED_TICKET_FILES[name]);
  const labels = ticket.labels.map((name) => ({ name }));
  writeFileSync(file('json'), JSON.stringify({ title: ticket.title, url: ticket.url, body: ticket.body, labels }) + '\n');
  writeFileSync(file('body'), ticket.body);
  writeFileSync(file('labels'), ticket.labels.map((name) => `${name}\n`).join(''));
  return {
    dir,
    env: {
      FAKE_GH_ISSUE_NUM: ticket.number,
      FAKE_GH_ISSUE_JSON: file('json'),
      FAKE_GH_ISSUE_BODY: file('body'),
      FAKE_GH_ISSUE_LABELS: file('labels'),
    },
  };
}

// §24.2.3 T7 — refs come from the flow's TYPED INPUTS now (§18.4); the retired engine's state-mirror
// source (linked_issues/pr) went with the bridge. A pre-loop MANUAL `groom` step then a
// `work` step declaring the ticket/PR typed inputs, whose values are pre-resolved in flow-state.yaml, so
// the refs are progress-gated on entering `work` (they render as the §24.2.3 T7 "Flow" refs read-out). A
// residual `.agent-terminal/loop/run-state.yaml` sits on disk that the app never writes — a test proves the
// display clears without that run-state being touched. Returns its path for that assertion.
function seedRefsFlowRepo(prefix: string, ticket = '25', pr = '179'): { dir: string; runStateFile: string } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, '.git'), { recursive: true });
  mkdirSync(join(dir, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(dir, '.agent-terminal', 'flow.yaml'),
    'name: refs-flow\nsteps:\n  - id: groom\n    kind: manual\n' +
      '  - id: work\n    kind: manual\n    inputs:\n' +
      '      - name: ticket\n        type: github-ticket\n      - name: pr\n        type: pr\n',
  );
  writeFileSync(
    join(dir, '.agent-terminal', 'flow-state.yaml'),
    `step: groom\nstatus: not_started\ninputs:\n  ticket: "${ticket}"\n  pr: "${pr}"\n`,
  );
  const loopDir = join(dir, '.agent-terminal', 'loop');
  mkdirSync(loopDir, { recursive: true });
  const runStateFile = join(loopDir, 'run-state.yaml');
  writeFileSync(runStateFile, 'schema_version: 1\nloop: work-loop\nstep: work\nturn_key: t1\nstatus: complete\nround: 9\n');
  return { dir, runStateFile };
}

const loopReadout = () => page.locator('#flow-strip .loopstat'); // compact rail read-out; click opens the panel
const loopPanel = () => page.locator('#loop-panel');
const statusAlert = () => page.locator('#status-bar [data-status-alert]');

// Fire main's flow:revealLoop push directly (§24.2.3 T4) so the real renderer reveal path runs. The
// OS-notification CLICK that emits this in production is untestable Electron glue (its decision +
// activation are covered at the main integration layer in loopNotifier); this covers everything
// downstream of it.
const fireRevealLoop = (): Promise<void> =>
  app.evaluate(
    ({ BrowserWindow }, { ch, sid }) =>
      BrowserWindow.getAllWindows()[0].webContents.send(ch, { sessionId: sid }),
    { ch: CH.flowRevealLoop, sid: SESSION_ID },
  );

// Manual step with entry actions (§18.6): an optional `skill` and an optional `todo_template` whose
// markdown-list items are written to a repo-local file.
function seedFlowRepoWithEntry(
  prefix: string,
  stepId: string,
  opts: { skill?: string; templateItems?: string[] },
): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, '.git'), { recursive: true });
  mkdirSync(join(dir, '.agent-terminal'), { recursive: true });
  let step = `  - id: ${stepId}\n    kind: manual\n`;
  if (opts.skill) step += `    skill: ${opts.skill}\n`;
  if (opts.templateItems) {
    // Templates co-located with flow.yaml under todo-templates/ (§18.6); a bare ref resolves to `.md`.
    mkdirSync(join(dir, '.agent-terminal', 'todo-templates'), { recursive: true });
    writeFileSync(
      join(dir, '.agent-terminal', 'todo-templates', 'tmpl.md'),
      opts.templateItems.map((t) => `- ${t}`).join('\n') + '\n',
    );
    step += '    todo_template: tmpl\n';
  }
  writeFileSync(join(dir, '.agent-terminal', 'flow.yaml'), `name: ${stepId}-flow\nsteps:\n${step}`);
  return dir;
}

// A2 (#133) §18.7.3/§18.7.6 — the per-worktree active-flow pointer resolved END-TO-END on a real PTY: the
// pointer (set through A2's own write primitive `writeActiveFlow`) selects which catalog flow a worktree runs,
// even over a present local flow.yaml; and a pointer that fails selection refuses to run, showing the §18.1
// error with a display-sanitized reason, never running the local or global flow and never opening a
// tier-escaping redirect target (CWE-59, the sentinel step never surfaces). @ownapp: launches its own Electron
// with APP_HOME_DIR at a seeded global fallback, so a wrong fall-through to it would be observable.
test("the active-flow pointer selects the catalog flow over a local flow.yaml, and a bad pointer refuses to run with a reason (§18.7.3/§18.7.6)", { tag: '@ownapp' }, async () => {
  const a2Dirs: string[] = [];
  const flowYaml = (name: string, ...steps: string[]): string =>
    `name: ${name}\nsteps:\n` + steps.map((s) => `  - id: ${s}\n    kind: manual\n`).join('');
  const seedRepo = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    a2Dirs.push(dir);
    mkdirSync(join(dir, '.git'), { recursive: true }); // a git root ⇒ its own repo key (§16.3)
    return dir;
  };
  const seedCatalogEntry = (root: string, id: string, name: string, ...steps: string[]): string => {
    const dir = join(flowCatalogDir(root), id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, FLOW_DEF_FILE), flowYaml(name, ...steps));
    return dir;
  };
  const flowError = () => page.locator('#flow-strip .flow-error');

  // A real GLOBAL fallback (§18.1) so a wrong fall-through to it would run — APP_HOME_DIR relocates it.
  const home = seedRepo('agent-term-e2e-a2-home-');
  mkdirSync(flowHomeDir(home), { recursive: true });
  writeFileSync(join(flowHomeDir(home), FLOW_DEF_FILE), flowYaml('global-fallback', 'global-fallback-step'));

  // AC1: a repo-local catalog entry the pointer selects, NO local flow.yaml → the catalog flow runs.
  const repoCat = seedRepo('agent-term-e2e-a2-cat-');
  seedCatalogEntry(repoCat, 'cat-flow', 'cat-flow', 'cat-groom', 'cat-plan');
  writeActiveFlow(repoCat, 'cat-flow');

  // AC2: the same pointer with a present local flow.yaml → the pick still wins.
  const repoLocal = seedRepo('agent-term-e2e-a2-local-');
  seedCatalogEntry(repoLocal, 'cat-flow', 'cat-flow', 'cat-groom', 'cat-plan');
  mkdirSync(flowHomeDir(repoLocal), { recursive: true });
  writeFileSync(join(flowHomeDir(repoLocal), FLOW_DEF_FILE), flowYaml('local-only', 'local-step'));
  writeActiveFlow(repoLocal, 'cat-flow');

  // AC4: a pointer naming a catalog id absent from every tier → refuses to run, even with a local flow.yaml.
  const repoBad = seedRepo('agent-term-e2e-a2-bad-');
  mkdirSync(flowHomeDir(repoBad), { recursive: true });
  writeFileSync(join(flowHomeDir(repoBad), FLOW_DEF_FILE), flowYaml('local-only', 'bad-local-step'));
  writeActiveFlow(repoBad, 'missing-flow');

  // AC5: a catalog entry whose flow.yaml is a symlink escaping the tier jail → refuses to run, and the redirected
  // sentinel flow's step NEVER surfaces in the resolved definition (CWE-59).
  const outside = seedRepo('agent-term-e2e-a2-outside-');
  writeFileSync(join(outside, 'sentinel.yaml'), flowYaml('sentinel', 'SENTINEL-LEAK-STEP'));
  const repoEscape = seedRepo('agent-term-e2e-a2-escape-');
  mkdirSync(join(flowCatalogDir(repoEscape), 'evil'), { recursive: true });
  symlinkSync(join(outside, 'sentinel.yaml'), join(flowCatalogDir(repoEscape), 'evil', FLOW_DEF_FILE));
  writeActiveFlow(repoEscape, 'evil');

  // AC7/§18.7.4 — an indeterminate (unparseable) flow-state progression WITH a present local flow.yaml: the
  // started-ness gate holds the run at the §18.1 error before any source is consulted, so the local flow is never run and a
  // begun/corrupt run's source cannot be swapped mid-run (CWE-841). This is the observable consequence of the
  // index.ts runBinding wiring; drop that wiring and the local flow runs corrupt-local-step instead of holding.
  const repoCorrupt = seedRepo('agent-term-e2e-a2-corrupt-');
  mkdirSync(flowHomeDir(repoCorrupt), { recursive: true });
  writeFileSync(join(flowHomeDir(repoCorrupt), FLOW_DEF_FILE), flowYaml('local-only', 'corrupt-local-step'));
  writeFileSync(join(flowHomeDir(repoCorrupt), 'flow-state.yaml'), '[unterminated flow sequence');

  app = await electron.launch({
    args: launchArgs(),
    env: { ...process.env, APP_SHELL: 'bash', APP_SUBMIT_DELAY_MS: '100', APP_HOME_DIR: home },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  // AC1 — the pointer selects the catalog flow.
  await typeCommand(`cd "${repoCat}"`);
  await expect(flowStepName()).toHaveText('Cat groom', { timeout: 10_000 });
  await expect(flowStation(2).locator('.nm')).toHaveText('Cat plan');
  await expect(flowError()).toHaveCount(0);

  // AC2 — the pick wins over a present local flow.yaml.
  await typeCommand(`cd "${repoLocal}"`);
  await expect(flowStepName()).toHaveText('Cat groom', { timeout: 10_000 });
  expect(await page.locator('#flow-strip').innerText()).not.toContain('local-step');

  // AC4 — an unknown pointer refuses to run: the §18.1 error names the pick; neither the local nor the global flow runs.
  await typeCommand(`cd "${repoBad}"`);
  await expect(flowError()).toBeVisible({ timeout: 10_000 });
  await expect(flowError()).toContainText('missing-flow');
  const badStrip = await page.locator('#flow-strip').innerText();
  expect(badStrip).not.toContain('bad-local-step');
  expect(badStrip).not.toContain('global-fallback-step');

  // AC5 — a tier-escaping symlinked entry refuses to run, and the redirect target's step never surfaces.
  await typeCommand(`cd "${repoEscape}"`);
  await expect(flowError()).toBeVisible({ timeout: 10_000 });
  await expect(flowError()).toContainText('evil');
  expect(await page.locator('#flow-strip').innerText()).not.toContain('SENTINEL-LEAK-STEP');

  // AC7 — the indeterminate progression HOLDS at the §18.1 error; the present local flow.yaml is not run.
  await typeCommand(`cd "${repoCorrupt}"`);
  await expect(flowError()).toBeVisible({ timeout: 10_000 });
  await expect(flowError()).toContainText('could not be verified');
  expect(await page.locator('#flow-strip').innerText()).not.toContain('corrupt-local-step');

  // AC7 write gate (§18.7.4) — the operator's selection over the REAL flow:setActiveFlow seam (A2's fireable
  // boundary; the picker is A3): permitted while never-started (pointer written, strip re-renders the picked
  // flow), then REFUSED once the run has begun, with the pointer left byte-for-byte unchanged (AC8).
  const repoWrite = seedRepo('agent-term-e2e-a2-write-');
  seedCatalogEntry(repoWrite, 'flow-a', 'flow-a', 'a-step');
  seedCatalogEntry(repoWrite, 'flow-b', 'flow-b', 'b-groom', 'b-plan');
  await typeCommand(`cd "${repoWrite}"`);
  await expect(flowStepName()).toHaveText('Global fallback step', { timeout: 10_000 }); // pointer unset, no local → global fallback
  const permit = await page.evaluate((rk) => window.flow.setActiveFlow(rk, 'flow-b'), repoWrite);
  expect(permit).toEqual({ ok: true });
  await expect(flowStepName()).toHaveText('B groom', { timeout: 10_000 }); // the write re-rendered the strip
  expect(readActiveFlow(repoWrite)).toEqual({ kind: 'value', id: 'flow-b' });

  await flowControl().click(); // Start → in_progress: the run has begun
  await expect(flowControl()).toHaveText('Advance', { timeout: 10_000 });
  const refuse = await page.evaluate((rk) => window.flow.setActiveFlow(rk, 'flow-a'), repoWrite);
  expect(refuse.ok).toBe(false);
  expect(readActiveFlow(repoWrite)).toEqual({ kind: 'value', id: 'flow-b' }); // unchanged — the write was refused
  // §18.7.4 — the raw durable started-ness rides the flow view (what A3's picker-enable classifies).
  expect((await page.evaluate((rk) => window.flow.state(rk), repoWrite)).runStarted).toBe('started');

  // AC6 — Terminate preserves the pointer (the same catalog flow still resolves) and re-enables a new selection.
  await flowTerminate().click();
  await expect(confirmModal()).toBeVisible();
  await confirmModal().locator('.confirm').click();
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  expect(readActiveFlow(repoWrite)).toEqual({ kind: 'value', id: 'flow-b' });
  await expect(flowStepName()).toHaveText('B groom');
  expect((await page.evaluate((rk) => window.flow.state(rk), repoWrite)).runStarted).toBe('never-started');
  expect(await page.evaluate((rk) => window.flow.setActiveFlow(rk, 'flow-a'), repoWrite)).toEqual({ ok: true });
  await expect(flowStepName()).toHaveText('A step', { timeout: 10_000 });

  // AC8 — clearing the selection returns the worktree to the silent global fallback.
  expect(await page.evaluate((rk) => window.flow.clearActiveFlow(rk), repoWrite)).toEqual({ ok: true });
  await expect(flowStepName()).toHaveText('Global fallback step', { timeout: 10_000 });
  expect(readActiveFlow(repoWrite)).toEqual({ kind: 'unset' });
  await expect(flowError()).toHaveCount(0);

  // AC11 — a live peer (this test runner: alive, identity matching) holds the worktree lock: the pointer write
  // and flow:start are both refused with a visible reason, and the pointer file is left untouched.
  const lockFile = worktreeLockFile(worktreeLockRoot(home), repoWrite);
  mkdirSync(dirname(lockFile), { recursive: true });
  writeFileSync(lockFile, serializeLockHolder(currentLockHolder()));
  const held = await page.evaluate((rk) => window.flow.setActiveFlow(rk, 'flow-b'), repoWrite);
  expect(held.ok).toBe(false);
  if (!held.ok) expect(held.reason).toContain('Another Agent Terminal window');
  expect(readActiveFlow(repoWrite)).toEqual({ kind: 'unset' });
  await flowControl().click(); // Start, while the peer holds the lock
  await expect(page.locator('#flow-strip .flow-notice')).toContainText('Another Agent Terminal window', { timeout: 10_000 });
  await expect(flowControl()).toHaveText('Start');

  // …and a lock left behind by a DEAD holder is reclaimed, so the worktree is never bricked.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const deadPid = child.pid!;
  child.kill('SIGKILL');
  await once(child, 'exit');
  writeFileSync(lockFile, serializeLockHolder({ pid: deadPid, startTime: 'long-gone' }));
  expect(await page.evaluate((rk) => window.flow.setActiveFlow(rk, 'flow-b'), repoWrite)).toEqual({ ok: true });
  await expect(flowStepName()).toHaveText('B groom', { timeout: 10_000 });

  for (const d of a2Dirs) rmSync(d, { recursive: true, force: true });
});

// A2 (#133) §18.7.3 AC9 — a begun catalog run is source-sticky across an app restart: after a relaunch it still
// resolves the catalog entry it began on (a pointer tampered on disk mid-run is ignored), and when that entry is
// later removed the run surfaces the §18.1 error state rather than swapping to the fallback. @ownapp: it
// relaunches its own Electron to re-read the on-disk run state.
test('a begun catalog run keeps its source across a relaunch, and a lost source is the §18.1 error (§18.7.3 AC9)', { tag: '@ownapp' }, async () => {
  const dirs: string[] = [];
  const mk = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  };
  const flowYaml = (name: string, ...steps: string[]): string =>
    `name: ${name}\nsteps:\n` + steps.map((st) => `  - id: ${st}\n    kind: manual\n`).join('');
  const seedEntry = (root: string, id: string, ...steps: string[]): void => {
    mkdirSync(join(flowCatalogDir(root), id), { recursive: true });
    writeFileSync(join(flowCatalogDir(root), id, FLOW_DEF_FILE), flowYaml(id, ...steps));
  };
  const home = mk('agent-term-e2e-a2-sticky-home-');
  mkdirSync(flowHomeDir(home), { recursive: true });
  writeFileSync(join(flowHomeDir(home), FLOW_DEF_FILE), flowYaml('global-fallback', 'global-fallback-step'));
  const repo = mk('agent-term-e2e-a2-sticky-');
  mkdirSync(join(repo, '.git'), { recursive: true });
  seedEntry(repo, 'sticky', 'sticky-one', 'sticky-two');
  seedEntry(repo, 'other', 'other-step');
  writeActiveFlow(repo, 'sticky');
  const launch = async (): Promise<void> => {
    app = await electron.launch({
      args: launchArgs(),
      env: { ...process.env, APP_SHELL: 'bash', APP_SUBMIT_DELAY_MS: '100', APP_HOME_DIR: home },
    });
    page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
    await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
    await typeCommand(`cd "${repo}"`);
  };

  await launch();
  await expect(flowStepName()).toHaveText('Sticky one', { timeout: 10_000 });
  await flowControl().click(); // Start → the run begins on the catalog entry
  await expect(flowControl()).toHaveText('Advance', { timeout: 10_000 });
  await app.close();

  writeActiveFlow(repo, 'other'); // the pointer changes on disk while the run is begun
  await launch();
  await expect(flowStepName()).toHaveText('Sticky one', { timeout: 10_000 });
  await expect(flowControl()).toHaveText('Advance');
  expect(await page.locator('#flow-strip').innerText()).not.toContain('other-step');
  await app.close();

  rmSync(join(flowCatalogDir(repo), 'sticky'), { recursive: true, force: true }); // the bound source is lost
  await launch();
  await expect(page.locator('#flow-strip .flow-error')).toBeVisible({ timeout: 10_000 });
  const strip = await page.locator('#flow-strip').innerText();
  expect(strip).not.toContain('global-fallback-step');
  expect(strip).not.toContain('other-step');

  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test('the flow strip follows the cwd: cd into a repo shows its flow and drives it (§24.2.2)', { tag: '@ownapp' }, async () => {
  // bash spawns in $HOME (§5); the flow follows the terminal cwd like todos (§16.3).
  const repo = seedFlowRepo('agent-term-e2e-flow-a-', 'groom-ticket');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-flow-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowStepName()).toHaveText('Groom ticket', { timeout: 10_000 });
  await expect(flowStation(0)).toHaveClass(/\bactive\b/); // synthetic "Not started" bookend
  await expect(flowControl()).toHaveText('Start');

  await flowControl().click();
  await expect(flowStation(1)).toHaveClass(/\bactive\b/);
  await expect(flowControl()).toHaveText('Advance');

  await flowControl().click();
  await expect(flowStation(2)).toHaveClass(/\bactive\b/); // synthetic "Completed" bookend
  await expect(flowControl()).toHaveText('Restart');

  await flowControl().click(); // Restart → back to the first step
  await expect(flowStation(1)).toHaveClass(/\bactive\b/);
  await expect(flowControl()).toHaveText('Advance');
  await app.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

// Flow audit record (§25): the run's YAML lands under HOME/.agent-terminal/audit/<repo-basename>/.
const auditDir = (home: string, repo: string): string => join(home, '.agent-terminal', 'audit', basename(repo));
const auditRunFiles = (home: string, repo: string): string[] => {
  const dir = auditDir(home, repo);
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.yaml')) : [];
};
const readAuditRun = (home: string, repo: string, file: string): { header: unknown; events: AuditEvent[] } =>
  parseAuditStream(readFileSync(join(auditDir(home, repo), file), 'utf8'));

// §28.7/§25 — the confirm-first preview's §25 `command` event, derived from its single producer so a rename of the
// cmd re-flows here rather than leaving a stale literal (shared-semantics). Its count in the reconstructed timeline
// is the "a preview was raised" pin: >0 on the clean path (§25 iff, epicE2E), 0 when the gate blocked (#124).
const EPIC_PREVIEW_AUDIT_CMD = gateDecisionAuditCmd('epic-promotion-preview', 'approve', undefined, 'human');
const epicPreviewAuditCount = (home: string, repo: string): number =>
  auditRunFiles(home, repo).reduce(
    (n, f) => n + readAuditRun(home, repo, f).events.filter((e) => e.type === 'command' && e.cmd.includes(EPIC_PREVIEW_AUDIT_CMD)).length,
    0,
  );

test('flow Start opens an audit run file with a flow.started event (§25.4)', { tag: '@ownapp' }, async () => {
  const repo = seedFlowRepo('agent-term-e2e-audit-', 'groom');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-audit-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await flowControl().click();
  await expect(flowControl()).toHaveText('Advance');

  await expect.poll(() => auditRunFiles(home, repo).length).toBe(1);
  const run = readAuditRun(home, repo, auditRunFiles(home, repo)[0]);
  expect(run.header).toMatchObject({ flow: 'groom-flow', repo: basename(repo) });
  expect(run.events.map((e) => e.type)).toContain('flow.started');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

// APP_HOME_DIR (§23.4) relocates the app-state home — the global flow.yaml (§18.1) AND the audit tree
// (§25) — independently of $HOME and the launch cwd. A repo with no local flow reads the GLOBAL flow from
// the overridden home, and its run's audit lands there, never under the real $HOME (which has no flow at all).
test('APP_HOME_DIR relocates the global flow.yaml and the audit tree off the real home (§23.4)', { tag: '@ownapp' }, async () => {
  const appHome = mkdtempSync(join(tmpdir(), 'agent-term-e2e-apphome-'));
  mkdirSync(join(appHome, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(appHome, '.agent-terminal', 'flow.yaml'),
    'name: relocated-flow\nsteps:\n  - id: relocated-step\n    kind: manual\n',
  );
  const realHome = mkdtempSync(join(tmpdir(), 'agent-term-e2e-realhome-')); // no flow.yaml lives here
  const workdir = mkdtempSync(join(tmpdir(), 'agent-term-e2e-apphome-work-'));
  mkdirSync(join(workdir, '.git'), { recursive: true }); // its own repo key, with NO local flow → the global wins
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: realHome, APP_HOME_DIR: appHome, APP_SUBMIT_DELAY_MS: '100' },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${workdir}"`);
  // The global flow resolved from APP_HOME_DIR, not $HOME (which has none) — the step id proves the source.
  await expect(flowStepName()).toHaveText('Relocated step', { timeout: 10_000 });

  await expect(flowControl()).toHaveText('Start');
  await flowControl().click();
  await expect(flowControl()).toHaveText('Advance');

  // The run's audit file lands under APP_HOME_DIR, and NOT under the real $HOME.
  await expect.poll(() => auditRunFiles(appHome, workdir).length).toBe(1);
  expect(readAuditRun(appHome, workdir, auditRunFiles(appHome, workdir)[0]).header).toMatchObject({ flow: 'relocated-flow' });
  expect(auditRunFiles(realHome, workdir)).toHaveLength(0);

  await app.close();
  rmSync(appHome, { recursive: true, force: true });
  rmSync(realHome, { recursive: true, force: true });
  rmSync(workdir, { recursive: true, force: true });
});

// A run file accrues lifecycle events and go-back-after-done appends to the SAME file. (The
// new-file-per-flow:start case is integration-covered in auditRecorder.test: the UI never returns to
// not_started, so a second flow:start is not reachable from the strip.)
test('the audit run accrues lifecycle events and go-back appends to the same file (§25.4)', { tag: '@ownapp' }, async () => {
  const repo = seedFlowRepo('agent-term-e2e-audit2-', 'groom');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-audit2-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await flowControl().click(); // Start
  await expect(flowControl()).toHaveText('Advance');
  await flowControl().click(); // Advance → done (single step)
  await expect(flowControl()).toHaveText('Restart');

  await expect.poll(() => auditRunFiles(home, repo).length).toBe(1);
  await expect
    .poll(() => readAuditRun(home, repo, auditRunFiles(home, repo)[0]).events.map((e) => e.type))
    .toEqual(expect.arrayContaining(['flow.started', 'flow.status', 'flow.completed']));

  // Go back after done (Undo) appends to the SAME file — still one file, with the undo's status event.
  await page.locator('#flow-strip .flow-undo').click();
  await expect(flowControl()).toHaveText('Advance');
  expect(auditRunFiles(home, repo)).toHaveLength(1);
  await expect
    .poll(() => readAuditRun(home, repo, auditRunFiles(home, repo)[0]).events.filter((e) => e.type === 'flow.status').length)
    .toBe(2); // in_progress→done, then done→in_progress

  // Restart from done also appends to the same file (records its own done→in_progress).
  await flowControl().click(); // Advance → done
  await expect(flowControl()).toHaveText('Restart');
  await flowControl().click(); // Restart → in_progress
  await expect(flowControl()).toHaveText('Advance');
  await expect
    .poll(() => readAuditRun(home, repo, auditRunFiles(home, repo)[0]).events.filter((e) => e.type === 'flow.status').length)
    .toBe(4); // + in_progress→done (advance), + done→in_progress (restart)
  expect(auditRunFiles(home, repo)).toHaveLength(1);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('todo edits during an active flow are recorded; none when no flow is active (§25.5)', { tag: '@ownapp' }, async () => {
  const repo = seedFlowRepo('agent-term-e2e-audit3-', 'groom');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-audit3-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  // No flow active yet: a todo edit records nothing (no audit dir for the repo).
  await typeCommand(`cd "${repo}"`);
  await openQuickSend('todo');
  await page.locator('#todo-new').fill('before the flow');
  await page.locator('#todo-add-btn').click();
  await expect(page.locator('.todo').filter({ hasText: 'before the flow' })).toHaveCount(1);
  expect(auditRunFiles(home, repo)).toHaveLength(0);

  // Start the flow → a run opens. Now todo edits accrue todo.* events.
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await flowControl().click();
  await expect(flowControl()).toHaveText('Advance');
  await expect.poll(() => auditRunFiles(home, repo).length).toBe(1);

  await page.locator('#todo-new').fill('during the flow');
  await page.locator('#todo-add-btn').click();
  const row = page.locator('.todo').filter({ hasText: 'during the flow' });
  await expect(row).toHaveCount(1);
  await row.locator('.chk').click(); // mark done → todo.status

  await expect
    .poll(() => readAuditRun(home, repo, auditRunFiles(home, repo)[0]).events.map((e) => e.type))
    .toEqual(expect.arrayContaining(['todo.created', 'todo.status']));
  // The pre-flow todo was NOT recorded (no created event for it).
  const created = readAuditRun(home, repo, auditRunFiles(home, repo)[0])
    .events.filter((e): e is Extract<AuditEvent, { type: 'todo.created' }> => e.type === 'todo.created')
    .map((e) => e.text);
  expect(created).toContain('during the flow');
  expect(created).not.toContain('before the flow');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

// Phase 2 (§25.5): the §27 engine's run-state feeds the audit. Entering a loop step records the run
// state; its status changes append live.
test('a §27 loop step records its run-state and its status changes append loop.status + an empty outputs.snapshot (§25.5)', { tag: '@ownapp' }, async () => {
  // The §27 engine's OWN run-state changes (through `working` to the `complete` gate) are what the §25
  // recorder observes now — the retired external state-mirror source is gone. Driven by a real turn.
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-audit-loop-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-audit-loop-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-audit-loop-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent'); // a hosted agent is at the prompt for the work turn
  await flowControl().click(); // Start → enter the app plan-loop step → run opens, the §27 work turn starts
  await expect.poll(() => auditRunFiles(home, repo).length).toBe(1);
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: complete');

  const file = (): string => auditRunFiles(home, repo)[0];
  // loop.status appends on each run-state status change; the round the consolidator judged appends
  // loop.iteration. pr.assoc CANNOT fire — the §27 run-state carries no PR number.
  await expect
    .poll(() => readAuditRun(home, repo, file()).events.map((e) => e.type))
    .toEqual(expect.arrayContaining(['loop.status', 'loop.iteration']));
  expect(readAuditRun(home, repo, file()).events.some((e) => e.type === 'pr.assoc')).toBe(false);
  // The turn passes through `working` then `complete`, so at least two distinct loop.status events append.
  await expect
    .poll(() => readAuditRun(home, repo, file()).events.filter((e) => e.type === 'loop.status').length)
    .toBeGreaterThanOrEqual(2);
  // Each status change still snapshots the retired .agent-loop/ area read-only (§25.5); a §27 repo has no
  // such directory, so the snapshot is empty — a documented residue of the retired engine.
  const snap = readAuditRun(home, repo, file()).events.find(
    (e): e is Extract<AuditEvent, { type: 'outputs.snapshot' }> => e.type === 'outputs.snapshot',
  );
  expect(snap?.files).toEqual([]);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('resolving a github-ticket input records input.resolved and ticket.assoc (§25.5)', { tag: '@ownapp' }, async () => {
  const repo = seedBootstrapFlowRepo('agent-term-e2e-audit-input-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-audit-input-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, CLAUDE_CONFIG_DIR: exampleConfigDir, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowStepName()).toHaveText('Groom', { timeout: 10_000 });
  await flowControl().click(); // Start → groom: run opens
  await expect.poll(() => auditRunFiles(home, repo).length).toBe(1);
  await flowControl().click(); // Advance → plan (bootstrap): the typed-input modal opens
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  await inputModal().locator('.field input').fill('176');
  await inputModal().locator('.confirm').click();

  const file = (): string => auditRunFiles(home, repo)[0];
  await expect
    .poll(() => readAuditRun(home, repo, file()).events.map((e) => e.type))
    .toEqual(expect.arrayContaining(['input.resolved', 'ticket.assoc']));
  const resolved = readAuditRun(home, repo, file()).events.find(
    (e): e is Extract<AuditEvent, { type: 'input.resolved' }> => e.type === 'input.resolved',
  );
  expect(resolved).toMatchObject({ name: 'ticket', value: '176' });
  const ticket = readAuditRun(home, repo, file()).events.find(
    (e): e is Extract<AuditEvent, { type: 'ticket.assoc' }> => e.type === 'ticket.assoc',
  );
  expect(ticket?.ticket).toBe(176);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('a refused github-ticket keeps the input dialog open, and a corrected number is saved', { tag: '@ownapp' }, async () => {
  const repo = seedBootstrapFlowRepo('agent-term-e2e-ticket-refuse-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-ticket-refuse-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, CLAUDE_CONFIG_DIR: exampleConfigDir, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowStepName()).toHaveText('Groom', { timeout: 10_000 });
  await flowControl().click();
  await flowControl().click();
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  await inputModal().locator('.field input').fill('#43');
  await inputModal().locator('.confirm').click();

  const ticketField = inputModal().getByRole('textbox', { name: 'ticket' });
  await expect(ticketField).toHaveAccessibleDescription(/"#43" is not an issue number/, { timeout: 10_000 });
  await expect(inputModal().getByText('"#43" is not an issue number', { exact: false })).toBeVisible();
  await expect(ticketField).toHaveValue('#43');
  const stateFile = join(repo, '.agent-terminal', 'flow-state.yaml');
  expect(existsSync(stateFile) ? readFileSync(stateFile, 'utf8') : '').not.toContain('#43');

  await inputModal().locator('.field input').fill('43');
  await inputModal().locator('.confirm').click();
  await expect(inputModal()).toBeHidden({ timeout: 10_000 });
  await expect.poll(() => readFileSync(stateFile, 'utf8')).toMatch(/ticket: ['"]?43['"]?/);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('a multi-step flow walks the bookended rail: Start → Advance ×3 reaches done (§24.2.3 T1)', { tag: '@ownapp' }, async () => {
  // A 3-step flow's rail brackets the real steps with Not-started / Completed bookends → FIVE stations.
  const repo = seedMultiStepFlowRepo('agent-term-e2e-flow-multi-', ['groom', 'plan', 'implement']);
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-flow-multi-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  // Rail: [Not started] · groom · plan · implement · [Completed].
  await expect(page.locator('#flow-strip .flow.vert .stn')).toHaveCount(5, { timeout: 10_000 });
  await expect(flowStation(1).locator('.nm')).toHaveText('Groom');
  await expect(flowStation(3).locator('.nm')).toHaveText('Implement');
  await expect(flowStation(0)).toHaveClass(/\bactive\b/); // Not started
  await expect(page.locator('#flow-strip .sect')).toHaveText('Flow — step 1 / 5');
  await expect(flowControl()).toHaveText('Start');

  await flowControl().click();
  await expect(flowStation(1)).toHaveClass(/\bactive\b/);
  await expect(page.locator('#flow-strip .sect')).toHaveText('Flow — step 2 / 5');
  await expect(flowControl()).toHaveText('Advance');

  await flowControl().click();
  await expect(flowStation(1)).toHaveClass(/\bdone\b/);
  await expect(flowStation(2)).toHaveClass(/\bactive\b/);
  await expect(page.locator('#flow-strip .sect')).toHaveText('Flow — step 3 / 5');

  await flowControl().click();
  await expect(flowStation(2)).toHaveClass(/\bdone\b/);
  await expect(flowStation(3)).toHaveClass(/\bactive\b/);
  await expect(page.locator('#flow-strip .sect')).toHaveText('Flow — step 4 / 5');
  await expect(flowControl()).toHaveText('Advance'); // still Advance — not yet past the last step

  await flowControl().click();
  await expect(flowStation(1)).toHaveClass(/\bdone\b/);
  await expect(flowStation(2)).toHaveClass(/\bdone\b/);
  await expect(flowStation(3)).toHaveClass(/\bdone\b/);
  await expect(flowStation(4)).toHaveClass(/\bactive\b/); // Completed
  await expect(page.locator('#flow-strip .sect')).toHaveText('Flow — step 5 / 5');
  await expect(flowControl()).toHaveText('Restart');
  await app.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

// recorded gap: the install-examples cases below landed green-first (#40) so their RED can't be reconstructed
// (every #41 assertion was added RED-first, observed failing in Podman) — tracked in #153.
const installExamplesBtn = () => page.locator('#install-examples-view .kprofile button');
const installExamplesStatus = () => page.locator('#install-examples-view [role="status"]');
const installExamplesPrompt = () => page.locator('#install-examples-view .flow-modal');
const installExamplesConfirm = () => page.locator('#install-examples-view .flow-modal button.confirm');
const installReportGroup = (dest: string) =>
  page.locator(`#install-examples-view .install-report [data-destination="${dest}"]`);
const consentBox = (dest: string) =>
  page.locator(`#install-examples-view .flow-modal input[type="checkbox"][data-destination="${dest}"]`);

/** A temp HOME plus a temp Claude config root and Codex home, so a green run can never write into the
 *  developer's own ~/.claude or ~/.codex (§24.2.3; CLAUDE_CONFIG_DIR and CODEX_HOME are the tools' own
 *  redirects). The Codex home defaults to one that does not exist, so Codex counts as not installed. */
function installEnv(home: string, configDir: string, codexHome: string = join(home, '.codex')): Record<string, string> {
  return {
    ...(process.env as Record<string, string>),
    APP_SHELL: 'bash',
    HOME: home,
    CLAUDE_CONFIG_DIR: configDir,
    CODEX_HOME: codexHome,
    APP_SUBMIT_DELAY_MS: '100',
  };
}

test('installing the examples installs every bundled step definition where a repository flow can use it', { tag: '@ownapp' }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agent-term-e2e-steps-ex-home-')));
  const configDir = mkdtempSync(join(tmpdir(), 'agent-term-e2e-steps-ex-cfg-'));
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'agent-term-e2e-steps-ex-repo-')));
  mkdirSync(join(repo, '.git'), { recursive: true });
  const bundled = readdirSync(join('example', 'steps')).filter((f) => f.endsWith(STEP_DEF_EXT)).sort();
  expect(bundled.length).toBeGreaterThan(0);
  const names = bundled.map((f) => f.slice(0, -STEP_DEF_EXT.length));
  const reuse = join(flowCatalogDir(repo), 'reuse');
  mkdirSync(reuse, { recursive: true });
  writeFileSync(join(reuse, FLOW_DEF_FILE), `name: reuse\nsteps:\n${names.map((n) => `  - step: ${n}\n`).join('')}`);
  app = await electron.launch({ args: ['out/main/index.js'], env: installEnv(home, configDir) });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await page.locator('[data-viewbtn="4"]').click();
  await expect(page.locator('#install-examples-view')).toBeVisible();
  await installExamplesBtn().click();
  await expect(installExamplesStatus()).toContainText('created', { timeout: 15_000 });
  for (const file of bundled) {
    await expect(installReportGroup('stepLibrary')).toContainText(file);
    expect(existsSync(join(stepLibraryDir(home), file))).toBe(true);
  }

  await page.locator('[data-viewbtn="1"]').click();
  await typeCommand(`cd ${shellQuote(repo)} && pwd`);
  await expect(page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) })).not.toHaveCount(0);
  await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('quiet', { timeout: 6_000 });
  const pickerHost = page.locator('#app .rail:has(#flow-strip) #flow-picker');
  await expect(pickerHost.getByRole('button', { name: /flow/i })).toBeEnabled({ timeout: 10_000 });
  await pickerHost.getByRole('button', { name: /flow/i }).click();
  await pickerHost.getByRole('option', { name: /reuse/ }).click();
  const stationName = (i: number) => page.locator('#flow-strip .flow.vert .stn').nth(i).locator('.nm');
  const shownAs = (id: string): string => id.charAt(0).toUpperCase() + id.slice(1).replaceAll('-', ' ');
  for (const [i, name] of names.entries()) await expect(stationName(i + 1)).toHaveText(shownAs(name), { timeout: 10_000 });

  await app.close();
  for (const dir of [home, configDir, repo]) rmSync(dir, { recursive: true, force: true });
});

test('installing the bundled examples seeds the flow, app and commands (§18.1/§23.4 #41/#78)', { tag: '@ownapp' }, async () => {
  // The tracer bullet: click the settings control against a temp HOME + temp config root, then prove
  // every destination was seeded and reported under its own group.
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-install-ex-home-'));
  const configDir = mkdtempSync(join(tmpdir(), 'agent-term-e2e-install-ex-cfg-'));
  const codexHome = mkdtempSync(join(tmpdir(), 'agent-term-e2e-install-ex-codex-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: installEnv(home, configDir, codexHome) });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await page.locator('[data-viewbtn="4"]').click(); // open the settings view
  await expect(page.locator('#install-examples-view')).toBeVisible();
  await installExamplesBtn().focus();
  await installExamplesBtn().click();
  await expect(installExamplesStatus()).toContainText('created', { timeout: 15_000 });
  // Keyboard focus returns to the control after the install resolves (WCAG 2.4.3) — not stranded on <body>.
  await expect(installExamplesBtn()).toBeFocused();

  // Every destination is reported under its own group in the result panel.
  for (const dest of ['flow', 'appLoops', 'commands']) {
    await expect(installReportGroup(dest)).toBeVisible();
  }
  await expect(installReportGroup('appLoops')).toContainText('plan-loop.yaml');
  await expect(installReportGroup('commands')).toContainText('groom-ticket.md');

  // The bundled flow definition + its todo templates now exist in the global flow home.
  expect(existsSync(join(home, '.agent-terminal', 'flow.yaml'))).toBe(true);
  expect(existsSync(join(home, '.agent-terminal', 'todo-templates', 'plan-loop-review.md'))).toBe(true);
  expect(existsSync(join(configDir, 'loops-v2', 'feature-dev-v3', 'groom-goal-loop', 'groom-goal-loop.yaml'))).toBe(true);
  expect(existsSync(join(configDir, 'loops-v2', 'feature-dev-v3', 'plan-goal-loop', 'plan-goal-loop.yaml'))).toBe(true);
  expect(existsSync(join(configDir, 'loops-v2', 'plan-only', 'plan-loop', 'plan-loop.yaml'))).toBe(true);
  // The shared loop folder an older app reads is left alone (§27.8).
  expect(existsSync(join(configDir, 'loops-v2', 'plan-loop'))).toBe(false);
  // The bundled commands landed where Claude Code discovers a slash command.
  expect(existsSync(join(configDir, 'commands', 'groom-ticket.md'))).toBe(true);
  // §27.4 — each run installs its own Claude reviewers, so none land in the config folder every session loads.
  expect(existsSync(join(configDir, 'agents', 'green-loop--impl-review-principal.md'))).toBe(false);
  // §18.1 — Codex is installed here, so the bundled loops landed in its home too, byte for byte.
  const codexLoopRel = join('loops-v2', 'feature-dev-v3', 'integration-slice-loop', 'integration-slice-loop.yaml');
  expect(readIf(join(codexHome, codexLoopRel))).toBe(readFileSync(join('example', codexLoopRel), 'utf8'));
  await expect(installReportGroup('codexLoops')).toContainText('integration-slice-loop.yaml');
  // Each bundled reviewer landed as a Codex custom agent, its charter as its instructions.
  const codexAgent = readIf(join(codexHome, 'agents', 'green_loop__impl_review_principal.toml'));
  expect(codexAgent).toContain('name = "green_loop__impl_review_principal"');
  expect(codexAgent).toContain(readFileSync(join('example', 'loops-v2', 'feature-dev-v3', 'green-loop', 'charter', 'principal.md'), 'utf8'));
  await expect(installReportGroup('codexAgents')).toContainText('green_loop__impl_review_principal.toml');
  // The skill telling Codex where the loops are and how to run their reviewers landed too.
  const skillRel = join('agent-terminal-loops', 'SKILL.md');
  expect(readIf(join(codexHome, 'skills', skillRel))).toBe(readFileSync(join('example', 'codex-skills', skillRel), 'utf8'));
  await expect(installReportGroup('codexSkills')).toContainText('SKILL.md');

  // A second click reports every file SKIPPED — not silently re-written — and never asks the user to decide
  // a replacement. The counts are what distinguish the two: a regression that overwrites byte-identical
  // files still says "created 0" and still contains the word "skipped".
  await installExamplesBtn().click();
  await expect(installExamplesStatus()).toContainText(/created 0, overwrote 0, skipped [1-9]\d*\./, {
    timeout: 15_000,
  });
  await expect(installExamplesPrompt()).toBeHidden();

  await app.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
  rmSync(codexHome, { recursive: true, force: true });
});

test('with no Codex home, installing the examples creates nothing for Codex and says why (§18.1)', { tag: '@ownapp' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-install-nocodex-home-'));
  const configDir = mkdtempSync(join(tmpdir(), 'agent-term-e2e-install-nocodex-cfg-'));
  const codexHome = join(home, '.codex');
  app = await electron.launch({ args: ['out/main/index.js'], env: installEnv(home, configDir, codexHome) });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await page.locator('[data-viewbtn="4"]').click();
  await installExamplesBtn().click();
  await expect(installExamplesStatus()).toContainText('created', { timeout: 15_000 });

  await expect(installReportGroup('codexLoops')).toContainText(`not installed: ${codexHome} does not exist`);
  await expect(installReportGroup('codexAgents')).toContainText(`not installed: ${codexHome} does not exist`);
  await expect(installReportGroup('codexSkills')).toContainText(`not installed: ${codexHome} does not exist`);
  expect(existsSync(codexHome)).toBe(false);
  expect(existsSync(join(configDir, 'loops-v2', 'feature-dev-v3', 'groom-goal-loop', 'groom-goal-loop.yaml'))).toBe(true);

  await app.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

test('installing the bundled examples seeds a catalog of >1 flow at the resolver read location (§18.1/§18.7.1 #132)', { tag: '@ownapp' }, async () => {
  // A1 tracer bullet (§24.2/§18.7.1): clicking the pre-existing Install-examples control must seed the
  // location the flow resolver reads — <home>/.agent-terminal/flows/ (§18.1) — with MORE THAN ONE runnable
  // flow home (a flow.yaml at each root), reported under its own group like every other destination.
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-flowcat-home-'));
  const configDir = mkdtempSync(join(tmpdir(), 'agent-term-e2e-flowcat-cfg-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: installEnv(home, configDir) });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await page.locator('[data-viewbtn="4"]').click(); // open the settings view
  await expect(page.locator('#install-examples-view')).toBeVisible();
  await installExamplesBtn().click();
  await expect(installExamplesStatus()).toContainText('created', { timeout: 15_000 });

  // The install's result at the resolver's read location: >1 flow home, enumerated off disk (never
  // hard-coded, so it tracks the shipped bundle), feature-dev among them, each with flow.yaml at its root.
  const catalog = join(home, '.agent-terminal', 'flows');
  const entries = existsSync(catalog)
    ? readdirSync(catalog, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort()
    : [];
  expect(entries.length).toBeGreaterThanOrEqual(2);
  expect(entries).toContain('feature-dev-v3');
  for (const id of entries) {
    expect(existsSync(join(catalog, id, 'flow.yaml'))).toBe(true);
  }

  // The grouped result panel then reports the new destination under its own group (§23.4), as every other is.
  await expect(installReportGroup('flowCatalog')).toBeVisible();

  await app.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

test('the shipped-flow migration is confirm-first and a decline preserves the existing flow (§18.1/§27.10 #41/#78)', { tag: '@ownapp' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-install-ex2-home-'));
  const configDir = mkdtempSync(join(tmpdir(), 'agent-term-e2e-install-ex2-cfg-'));
  const customFlow = 'name: my-custom-flow\nsteps:\n  - id: mine\n    kind: manual\n';
  const customCommand = '# my own groom-ticket\n';
  mkdirSync(join(home, '.agent-terminal'), { recursive: true });
  writeFileSync(join(home, '.agent-terminal', 'flow.yaml'), customFlow); // present + differs from the bundle
  mkdirSync(join(configDir, 'commands'), { recursive: true });
  writeFileSync(join(configDir, 'commands', 'groom-ticket.md'), customCommand); // conflicts in a second destination
  app = await electron.launch({ args: ['out/main/index.js'], env: installEnv(home, configDir) });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await page.locator('[data-viewbtn="4"]').click();
  await installExamplesBtn().click();
  await expect(installExamplesPrompt()).toBeVisible({ timeout: 10_000 });

  // One decision per CONFLICTING destination; the clean ones offer none.
  await expect(consentBox('flow')).toBeVisible();
  await expect(consentBox('commands')).toBeVisible();
  await expect(consentBox('appLoops')).toHaveCount(0);
  await expect(consentBox('loops')).toHaveCount(0);

  await page.locator('#install-examples-view .flow-modal button.cancel').click();
  await expect(installExamplesPrompt()).toBeHidden();
  expect(readFileSync(join(home, '.agent-terminal', 'flow.yaml'), 'utf8')).toBe(customFlow);
  expect(readFileSync(join(configDir, 'commands', 'groom-ticket.md'), 'utf8')).toBe(customCommand);

  await installExamplesBtn().click();
  await expect(installExamplesPrompt()).toBeVisible({ timeout: 10_000 });
  await consentBox('flow').check(); // replace the flow; leave the command alone
  await installExamplesConfirm().click();
  await expect(installExamplesStatus()).toContainText('skipped', { timeout: 10_000 });

  // Consenting in one destination never replaced the other: the custom command survives byte-for-byte,
  // while the customized flow was replaced by the bundled one.
  expect(readFileSync(join(configDir, 'commands', 'groom-ticket.md'), 'utf8')).toBe(customCommand);
  const installedFlow = readFileSync(join(home, '.agent-terminal', 'flow.yaml'), 'utf8');
  expect(installedFlow).not.toBe(customFlow);
  expect(existsSync(join(home, '.agent-terminal', 'todo-templates', 'plan-loop-review.md'))).toBe(true);

  await app.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

test('the REAL consent checkbox takes initial focus and regains it by keyboard (WCAG 2.1.1 #41)', { tag: '@ownapp' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-install-ring-home-'));
  const configDir = mkdtempSync(join(tmpdir(), 'agent-term-e2e-install-ring-cfg-'));
  const seedConflicts = (src: string, dest: string): void => {
    mkdirSync(dest, { recursive: true });
    for (const e of readdirSync(src, { withFileTypes: true })) {
      if (e.isDirectory()) seedConflicts(join(src, e.name), join(dest, e.name));
      else if (e.isFile()) writeFileSync(join(dest, e.name), `# mine — differs from the bundle\n${readFileSync(join(src, e.name), 'utf8')}`);
    }
  };
  const ex = join(process.cwd(), 'example');
  seedConflicts(join(ex, 'flows', 'feature-dev-v3'), join(home, '.agent-terminal'));
  seedConflicts(join(ex, 'loops-v2'), join(configDir, 'loops-v2'));
  seedConflicts(join(ex, 'commands'), join(configDir, 'commands'));
  app = await electron.launch({ args: ['out/main/index.js'], env: installEnv(home, configDir) });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await page.locator('[data-viewbtn="4"]').click();
  await installExamplesBtn().click();
  await expect(installExamplesPrompt()).toBeVisible({ timeout: 10_000 });

  // Destinations render in the contract's order (flow is first), and this fixture conflicts
  // flow/appLoops/commands, so the first consent box the dialog focuses is `flow`.
  const box = consentBox('flow');
  await expect(box).toBeVisible();
  const el = box.first();
  await expect(el).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(el).not.toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(el).toBeFocused();

  await app.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

test('dismissing the consent step without a choice returns focus to the install button (WCAG 2.4.3 #40)', { tag: '@ownapp' }, async () => {
  // Focus the button, then trigger the preview before the prompt opens. Dismissing the prompt via
  // Escape must restore focus to the button, not strand it on <body> (WCAG 2.4.3).
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-install-ex-focus-home-'));
  const configDir = mkdtempSync(join(tmpdir(), 'agent-term-e2e-install-ex-focus-cfg-'));
  mkdirSync(join(home, '.agent-terminal'), { recursive: true });
  writeFileSync(join(home, '.agent-terminal', 'flow.yaml'), 'name: my-custom-flow\nsteps:\n  - id: mine\n    kind: manual\n'); // present + differs
  app = await electron.launch({ args: ['out/main/index.js'], env: installEnv(home, configDir) });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await page.locator('[data-viewbtn="4"]').click();
  await installExamplesBtn().focus();
  await installExamplesBtn().click();
  await expect(installExamplesPrompt()).toBeVisible({ timeout: 10_000 });
  await page.keyboard.press('Escape');
  await expect(installExamplesPrompt()).toBeHidden();
  await expect(installExamplesBtn()).toBeFocused();

  await app.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

test('the install button marks itself busy and disabled while a keyboard-fired install runs (#41)', { tag: '@ownapp' }, async () => {
  // It fires the REAL install to reach the busy state, so it relaunches into a temp HOME + config root like
  // every other install test: on the shared app it would seed the developer's own ~/.claude (installEnv).
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-install-busy-home-'));
  const configDir = mkdtempSync(join(tmpdir(), 'agent-term-e2e-install-busy-cfg-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: installEnv(home, configDir) });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await page.locator('[data-viewbtn="4"]').click();
  await expect(page.locator('#install-examples-view')).toBeVisible();

  const btn = installExamplesBtn();
  for (let i = 0; i < 40 && !(await btn.evaluate((el) => el === document.activeElement)); i++) {
    await page.keyboard.press('Tab');
  }
  await expect(btn).toBeFocused();

  // Snapshot the attributes the INSTANT the app itself sets aria-busy: the busy state is transient, and
  // setting the attributes here instead would grade a state the test invented.
  await btn.evaluate((el) => {
    const w = window as unknown as { __busyState?: unknown };
    new MutationObserver(() => {
      if (el.getAttribute('aria-busy') === 'true' && !w.__busyState) {
        w.__busyState = { ariaBusy: el.getAttribute('aria-busy'), ariaDisabled: el.getAttribute('aria-disabled') };
      }
    }).observe(el, { attributes: true, attributeFilter: ['aria-busy'] });
  });

  await page.keyboard.press('Enter');
  await expect
    .poll(() => btn.evaluate(() => (window as unknown as { __busyState?: unknown }).__busyState !== undefined))
    .toBe(true);

  const state = await btn.evaluate(() => (window as unknown as { __busyState: { ariaBusy: string | null; ariaDisabled: string | null } }).__busyState);
  expect(state.ariaBusy).toBe('true');
  expect(state.ariaDisabled).toBe('true');

  await app.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

test('after install, the active step offers its bundled todo template as the picker default (§18.6 #40)', { tag: '@ownapp' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-install-ex3-home-'));
  const configDir = mkdtempSync(join(tmpdir(), 'agent-term-e2e-install-ex3-cfg-'));
  const repo = mkdtempSync(join(tmpdir(), 'agent-term-e2e-install-ex3-repo-'));
  mkdirSync(join(repo, '.git'), { recursive: true });
  app = await electron.launch({ args: ['out/main/index.js'], env: installEnv(home, configDir) });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await page.locator('[data-viewbtn="4"]').click();
  await installExamplesBtn().click();
  await expect(installExamplesStatus()).toContainText('created', { timeout: 15_000 });

  writeFileSync(
    join(home, '.agent-terminal', 'flow.yaml'),
    'name: todo-template-compat\nsteps:\n  - id: groom-ticket\n    kind: manual\n    todo_template: polish\n',
  );
  await page.locator('[data-viewbtn="1"]').click();

  await typeCommand(`cd "${repo}"`);
  await expect(flowStepName()).toHaveText('Groom ticket', { timeout: 10_000 });
  await flowControl().click(); // Start → groom-ticket active (todo_template: polish)

  await openQuickSend('todo');
  const toggle = page.locator('#todo-list .tmpl-toggle');
  await expect(toggle).toBeVisible({ timeout: 10_000 });
  await toggle.click();
  await expect(page.locator('#todo-list .tmpl-pick')).toHaveValue('polish'); // the step's bundled default
  await expect(page.locator('#todo-list .todo')).toHaveCount(0);
  await page.locator('#todo-list .tmpl-add').click();
  // Instantiating the bundled template resolves (§18.6) and yields todos from its content.
  await expect(page.locator('#todo-list .todo')).not.toHaveCount(0, { timeout: 10_000 });

  await app.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

test('advancing INTO a later step fires its entry action: the skill injects on Advance (§24.2.3 T3)', { tag: '@ownapp' }, async () => {
  // Entry-on-advance (the converse of T1's "advance does not fire onEnter"): advancing into step 2
  // injects its skill into the real PTY.
  const repo = seedSkillOnSecondStepFlowRepo('agent-term-e2e-flow-t3adv-', 'buildctl');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-flow-t3adv-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowStepName()).toHaveText('Groom', { timeout: 10_000 });

  await flowControl().click(); // Start → groom: no skill, nothing injected
  await expect(flowStation(1)).toHaveClass(/\bactive\b/);
  await expect(termRows()).not.toContainText('/buildctl');

  await flowControl().click(); // Advance → build: entry-on-advance injects its skill
  await expect(flowStation(2)).toHaveClass(/\bactive\b/);
  await expect(termRows()).toContainText('/buildctl', { timeout: 10_000 });

  await app.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function seedCompletedAppBootstrap(dir: string, issue = 176): void {
  mkdirSync(join(dir, '.agent-terminal', 'loop'), { recursive: true });
  writeFileSync(
    join(dir, '.agent-terminal', 'loop', 'bootstrap.yaml'),
    `schema_version: 1\nstatus: complete\npr: 4242\nbranch: plan-loop/issue-${issue}\nissue: ${issue}\ninitial_status: planning\nupdated_at: 2026-07-23T00:00:00.000Z\n`,
  );
  writeFileSync(join(dir, '.git', 'HEAD'), `ref: refs/heads/plan-loop/issue-${issue}\n`);
}

function seedPrebootstrappedAppLoopFlowRepo(prefix: string, loopName = 'plan-loop'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, '.git'), { recursive: true });
  mkdirSync(join(dir, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(dir, '.agent-terminal', 'flow.yaml'),
    `name: v2-work\nsteps:\n  - id: plan\n    kind: loop\n    loop: ${loopName}\n    loop_namespace: app\n    inputs:\n      - name: ticket\n        type: github-ticket\n`,
  );
  writeFileSync(
    join(dir, '.agent-terminal', 'flow-state.yaml'),
    'step: plan\nstatus: not_started\ninputs:\n  ticket: "176"\n',
  );
  seedCompletedAppBootstrap(dir);
  installBundledRunReviewers(dir, exampleConfigDir);
  return dir;
}

// A pre-loop MANUAL `groom` step then a pre-bootstrapped §27 `build` loop step — so a test can watch the
// loop read-out appear only once the flow ENTERS the loop step (progress-gating, §24.2.3 T2), driven by a
// real §27 turn. The bound loop's ticket input is pre-resolved so entry drives the turn without a modal.
function seedManualThenAppLoopFlowRepo(prefix: string, loopName = 'plan-loop'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, '.git'), { recursive: true });
  mkdirSync(join(dir, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(dir, '.agent-terminal', 'flow.yaml'),
    `name: dev-flow\nsteps:\n  - id: groom\n    kind: manual\n  - id: build\n    kind: loop\n    loop: ${loopName}\n    loop_namespace: app\n    inputs:\n      - name: ticket\n        type: github-ticket\n`,
  );
  writeFileSync(
    join(dir, '.agent-terminal', 'flow-state.yaml'),
    'step: groom\nstatus: not_started\ninputs:\n  ticket: "176"\n',
  );
  seedCompletedAppBootstrap(dir);
  installBundledRunReviewers(dir, exampleConfigDir);
  return dir;
}

const APP_ARTIFACT_REL = '.agent-terminal/loop/artifacts/plan.md';
const appReport1 = (repo: string): string => join(repo, '.agent-terminal', 'loop', 'reports', '1.json');
const appRunState = (repo: string): string => join(repo, '.agent-terminal', 'loop', 'run-state.yaml');
const readIf = (p: string): string => (existsSync(p) ? readFileSync(p, 'utf8') : '');

const jsonlTurn = (ts: string, id: string, model: string, usage: string): string =>
  `{"type":"assistant","timestamp":"${ts}","requestId":"req-${id}","message":{"id":"msg-${id}","model":"${model}","usage":{${usage}}}}`;
const emitJsonl = (obj: string, file: string, redirect = '>'): string =>
  `printf '%s\\n' '${obj.replace(/NOW/g, "'\"$NOW\"'").replace(/RND/g, "'\"$r\"'")}' ${redirect} "${file}"; `;
/** The current second at .999 — at or after the instant the flow started, whatever the sub-second offset. */
const FIXTURE_NOW = 'NOW=$(date -u +%Y-%m-%dT%H:%M:%S.999Z); ';

// §27.11 tracer bullet — the whole-run cost meter. A multi-round `app`-bound run is driven on a real PTY
// with the scriptable fake-agent writing session-JSONL token fixtures per turn, at that turn's own instant,
// into the repo's own project dir under a test-controlled CLAUDE_CONFIG_DIR. The strip's loop readout
// carries the run's running total and the run's §25 audit record carries the same figure.
//
// The fixture's arithmetic against the checked-in pricing table:
//   work        1M sonnet-5 input, logged TWICE under one billing identity (a resumed session replays it)  $3.00
//   review ×2   100k sonnet-5 output in a NESTED subagent log per round                                    $1.50 each
//   consolidate ×2  200k sonnet-5 output per round                                                         $3.00 each
//   stale       1M opus input timestamped in 2020 — before the run's floor                                 excluded
//   <synthetic> Claude Code's zero-token API-error turn — bills nothing, so never a pricing gap            $0.00
//   claude-made-up-9  1M input on a model absent from the table                                            unpriced
// → $12.00 with the unknown marker.
const V2_COST_TOTAL = '$12.00 +unknown';
/** The same run after one further billed turn is logged while it awaits the human at its gate: +$3.00. */
const V2_COST_AFTER_GATE = '$15.00 +unknown';

/** The loop read-out's accessible name and description, as CHROMIUM computes them. */
async function readoutAx(): Promise<{ name: string; description: string }> {
  const cdp = await app.context().newCDPSession(page);
  try {
    await cdp.send('Accessibility.enable');
    const doc = (await cdp.send('DOM.getDocument', { depth: 0 })) as { root: { nodeId: number } };
    const hit = (await cdp.send('DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector: '#flow-strip .loopstat',
    })) as { nodeId: number };
    expect(hit.nodeId).toBeGreaterThan(0);
    const tree = (await cdp.send('Accessibility.getPartialAXTree', {
      nodeId: hit.nodeId,
      fetchRelatives: false,
    })) as { nodes: { name?: { value?: string }; description?: { value?: string } }[] };
    const node = tree.nodes[0];
    return { name: node?.name?.value ?? '', description: node?.description?.value ?? '' };
  } finally {
    await cdp.detach();
  }
}

test('a §27 run meters its WHOLE cost onto the strip and into the §25 audit, leaving §26 unpriced (§27.11 / AC1,2,3,4,5,7,8a,10)', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-cost-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-cost-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-cost-bin-');
  // The log root is the per-repo project dir under the config root, not the exact-directory seam: this boot
  // drives TWO repos in one instance, and the exact-directory seam is shared by every repo, so under it the
  // second repo would read the first's logs.
  const cfgDir = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-cost-cfg-'));
  cpSync(exampleConfigDir, cfgDir, { recursive: true });
  installBundledRunReviewers(repo, cfgDir);
  // The seeder writes where the production reader will look, derived through the reader's own resolver
  // rather than re-spelling its layout (CLAUDE.md § Architecture, writer↔reader).
  const projectDir = (dir: string): string =>
    sessionLogDir(dir, { CLAUDE_CONFIG_DIR: cfgDir } as NodeJS.ProcessEnv, home)!;
  expect(projectDir(repo)).toBe(join(cfgDir, 'projects', encodeProjectDir(repo)));

  const logDir = projectDir(repo);
  const costPrelude = `mkdir -p "${logDir}/session-uuid/subagents"; ${FIXTURE_NOW}`;
  const workCost =
    `${costPrelude}` +
      emitJsonl(jsonlTurn('2020-01-01T00:00:00.000Z', 'stale', 'claude-opus-4-8', '"input_tokens":1000000'), `${logDir}/stale.jsonl`) +
      emitJsonl(jsonlTurn('NOW', 'work', 'claude-sonnet-5', '"input_tokens":1000000'), `${logDir}/session.jsonl`) +
      emitJsonl(jsonlTurn('NOW', 'work', 'claude-sonnet-5', '"input_tokens":1000000'), `${logDir}/resumed.jsonl`) +
      emitJsonl(jsonlTurn('NOW', 'err', '<synthetic>', '"input_tokens":0,"output_tokens":0'), `${logDir}/session.jsonl`, '>>');
  const reviewCost =
    `${costPrelude}` +
      emitJsonl(jsonlTurn('NOW', 'revRND', 'claude-sonnet-5', '"output_tokens":100000'), `${logDir}/session-uuid/subagents/agent-$r.jsonl`);
  const consolidateCost =
    `${costPrelude}` +
      emitJsonl(jsonlTurn('NOW', 'conRND', 'claude-sonnet-5', '"output_tokens":200000'), `${logDir}/session.jsonl`, '>>') +
      `case "$r" in 1) ` +
      emitJsonl(jsonlTurn('NOW', 'gap', 'claude-made-up-9', '"input_tokens":1000000'), `${logDir}/session.jsonl`, '>>') +
      `;; esac; `;
  seedFakeAgentV2(binDir, {
    stepId: 'plan',
    artifactRel: APP_ARTIFACT_REL,
    work: 'complete',
    verdicts: [verdictOutput('another round', { roster: [PLAN_V2_ROSTER[0]] }), verdictOutput('clean')],
    extraShell: {
      work: [workCost + ':'],
      review: [reviewCost + ':', reviewCost + ':'],
      consolidate: [consolidateCost + ':', consolidateCost + ':'],
    },
  });

  // (b), second half — AC2's no-recorded-start branch needs a SECOND repo: a run driven from Start has a
  // recorded start by construction, and every in-app route to no-recorded-start clears the window and
  // retires the very figure this boot asserts against. `done` with NO started_at is the observable shape —
  // the step is entered so the loop view is built, and the document stays valid.
  const bare = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-cost-bare-'));
  mkdirSync(join(bare, '.git'), { recursive: true });
  mkdirSync(join(bare, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(bare, '.agent-terminal', 'flow.yaml'),
    'name: v2-work\nsteps:\n  - id: plan\n    kind: loop\n    loop: plan-loop\n    loop_namespace: app\n',
  );
  writeFileSync(join(bare, '.agent-terminal', 'flow-state.yaml'), 'step: plan\nstatus: done\n');
  recordDisposition(bare, { source: 'non-catalog' });
  mkdirSync(projectDir(bare), { recursive: true });
  writeFileSync(
    join(projectDir(bare), 'ancient.jsonl'),
    `${JSON.stringify({
      type: 'assistant',
      timestamp: '2020-01-01T00:00:00.000Z',
      requestId: 'req-old',
      message: { id: 'msg-old', model: 'claude-sonnet-5', usage: { input_tokens: 1000000 } },
    })}\n`,
  );

  // AC10 — a prior §26 run sits on disk. The §27 meter must not touch it, and must record no §26 cost event.
  const legacyState = join(repo, '.agent-loop', 'state.yaml');
  const priorState = 'schema_version: 4\nstatus: planning\niteration: 3\npr: 42\nbranch: feat/prior\nbound_loop: plan-loop\nlinked_issues:\n  - 7\n';
  mkdirSync(join(repo, '.agent-loop'), { recursive: true });
  writeFileSync(legacyState, priorState);

  app = await electron.launch({
    args: ['out/main/index.js'],
    env: {
      ...process.env,
      APP_SHELL: 'bash',
      HOME: home,
      APP_SUBMIT_DELAY_MS: '100',
      CLAUDE_CONFIG_DIR: cfgDir,
      APP_COST_SAMPLE_MS: '200',
      PATH: `${binDir}:${process.env.PATH}`,
      FAKE_GHGIT_LOG: logFile,
    },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  // Take the second repo's leg FIRST: the fake-agent below owns the shell's stdin for the rest of the boot,
  // so a later `cd` would be typed into the agent rather than into bash. Never `$0.00` — with no recorded
  // start the sweep is unbounded, so that repo's whole history prices.
  await typeCommand(`cd "${bare}"`);
  await expect(loopReadout().locator('.loop-cost')).toHaveText('$3.00', { timeout: 30_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click(); // work → review round 1 → `another round` → review round 2 → clean → the gate

  // The run reaches its gate: an unpriced model never blocks (AC4/AC7).
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 60_000 }).toContain('verdict: clean');

  // (a)/(b)/(c)/(d) — the strip total covers the work turn, the NESTED reviewer-subagent logs and the
  // consolidator; the pre-floor opus session is excluded; the replayed billing identity does not raise it;
  // the unpriced model reads the marker and never `$NaN`.
  const cost = loopReadout().locator('.loop-cost');
  await expect(cost).toHaveText(V2_COST_TOTAL, { timeout: 30_000 });
  expect(await cost.getAttribute('aria-label')).toBe(`cost ${V2_COST_TOTAL}`);

  // WCAG SC 4.1.3 / SC 1.3.1 — the name is what a live change is announced from and the description is
  // what a focused read-out still reports, both read from the browser's own accessibility tree rather than
  // from a re-implementation of the accname algorithm (CLAUDE.md: ask the engine what it painted).
  let ax = await readoutAx();
  // The negative needs a positive on the SAME value: with no anchor it reads identically whether the figure
  // is out of the name or the read-out has no accessible name at all, which is an SC 4.1.2 regression on a
  // `role=button`. Name-from-content reads the RENDERED text, which `text-transform` upper-cases.
  expect(ax.name.trim()).not.toBe('');
  expect(ax.name.toLowerCase()).toContain('loop');
  expect(ax.name).not.toContain(V2_COST_TOTAL);
  expect(ax.description).toBe(`cost ${V2_COST_TOTAL}`);

  // AC7 — the gate is reached with its full declared option set even though a model priced to nothing.
  await loopReadout().click();
  await expect(loopPanel().locator('[data-gate-option="approve"]')).toBeVisible({ timeout: 15_000 });

  // AC1 — every token the run spends is the run's, including spend while it awaits the human at the gate
  // (the operator's polish conversation, an inspection, a retry). Adding a turn raises the displayed total.
  appendFileSync(
    join(projectDir(repo), 'session.jsonl'),
    `${JSON.stringify({
      type: 'assistant',
      timestamp: new Date().toISOString(),
      requestId: 'req-polish',
      message: { id: 'msg-polish', model: 'claude-sonnet-5', usage: { output_tokens: 200000 } },
    })}\n`,
  );
  await expect(cost).toHaveText(V2_COST_AFTER_GATE, { timeout: 30_000 });
  ax = await readoutAx();
  expect(ax.name.toLowerCase()).toContain('loop');
  expect(ax.name).not.toContain(V2_COST_AFTER_GATE);
  expect(ax.description).toBe(`cost ${V2_COST_AFTER_GATE}`);

  // (f) — the run's §25 audit carries the §27 cost record, asserted BY VALUE. The two sides are different
  // types and one is composite (the strip shows `$X.XX +unknown`), so the comparison runs the record's
  // dollars and unpriced ids through the same shared formatter the strip uses.
  const events = readAuditRun(home, repo, auditRunFiles(home, repo)[0]).events;
  const appCosts = events.filter((e): e is Extract<AuditEvent, { type: 'app.cost' }> => e.type === 'app.cost');
  expect(appCosts.length).toBeGreaterThan(0);
  const last = appCosts[appCosts.length - 1];
  expect(formatCost({ usd: last.usd, unpricedModels: last.unpriced })).toBe(await cost.textContent());
  // The formatter reads the unpriced list only through whether it is empty, so WHICH ids were unpriced gets
  // its own assertion — which is also where the record's use of the shared strip-and-bound becomes visible.
  expect(last.unpriced).toEqual(['claude-made-up-9']);

  // AC10 — the §26 engine is untouched: its state.yaml is byte-for-byte unchanged and no §26 per-iteration
  // cost event was recorded for this §27 action.
  expect(readFileSync(legacyState, 'utf8')).toBe(priorState);
  expect(events.filter((e) => e.type === 'loop.cost')).toEqual([]);

  await app.close();
  for (const d of [repo, home, binDir, cfgDir, bare]) rmSync(d, { recursive: true, force: true });
});


test('a §27 app step runs work → review-and-fix → CONSOLIDATE → the clean gate, leaving a pre-existing .agent-loop/state.yaml untouched (§27.3/§27.6 / AC1,2,3,5,6,10)', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-work-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-work-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-work-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  // A pre-existing legacy .agent-loop/state.yaml sits on disk: the §27 engine must never touch it (AC10 — the app never writes that file).
  const stateFile = join(repo, '.agent-loop', 'state.yaml');
  const priorState = 'schema_version: 4\nstatus: planning\niteration: 3\npr: 42\nbranch: feat/prior\nbound_loop: plan-loop\nlinked_issues:\n  - 7\n';
  mkdirSync(join(repo, '.agent-loop'), { recursive: true });
  writeFileSync(stateFile, priorState);
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent'); // a hosted agent IS at the prompt; the §27 work prompt reaches it

  await flowControl().click(); // Start → enter the app plan-loop step → the §27 work turn starts

  // The pre-work boundary (/clear) is issued, the work turn completes on its artifact, the engine crosses the
  // def-declared pre-review boundary (/compact) on its own, the review-and-fix turn writes the round report,
  // then the consolidator turn runs on its own (AC1) and — on a no-change round — emits `clean`, routing to
  // the gate with the verdict (AC5/AC6). status:complete first appears at that gate.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: complete');
  expect(readIf(appRunState(repo))).toContain('verdict: clean'); // the consolidator judged the round and gated it
  expect(readIf(appRunState(repo))).toContain('turn_key: consolidate-plan'); // stopped at the consolidator's gate
  expect(existsSync(join(repo, '.agent-terminal', 'consolidate-runs'))).toBe(true); // the consolidator turn ran (AC1)
  expect(existsSync(join(repo, '.agent-terminal', 'clear-seen'))).toBe(true); // pre-work boundary issued
  expect(existsSync(join(repo, '.agent-terminal', 'compact-seen'))).toBe(true); // pre-review boundary issued (AC1)
  expect(readFileSync(join(repo, APP_ARTIFACT_REL), 'utf8')).toContain(completionMarker('plan'));
  // AC2/AC3 — the round report is written to the round-keyed, app-owned location, accounting for the full roster.
  expect(existsSync(appReport1(repo))).toBe(true);
  const report = readFileSync(appReport1(repo), 'utf8');
  for (const persona of PLAN_V2_ROSTER) expect(report).toContain(persona); // AC5 — every roster persona accounted for
  // The persisted run-state records the round number the consolidator judged.
  expect(readIf(appRunState(repo))).toContain('round: 1');

  // AC10 — the legacy .agent-loop/state.yaml is byte-for-byte unchanged, and no legacy artifact was written.
  expect(readFileSync(stateFile, 'utf8')).toBe(priorState);
  expect(existsSync(join(repo, '.agent-loop', 'plan.md'))).toBe(false);

  // The loop panel reflects the completed review-and-fix round.
  await loopReadout().click();
  await expect(loopPanel()).toContainText('complete', { timeout: 10_000 });

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('a §27 review-and-fix report omitting a roster persona drives one retry then error; Accept keeps the malformed report without re-running (§27.5/§27.12 / AC4,8)', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-review-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-review-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-review-bin-');
  // Work completes, but the review turn writes a report that DROPS a roster persona → malformed.
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'omit-persona' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');

  await flowControl().click(); // enter the app step → work turn → chains review-and-fix

  // The review report omits a persona → malformed → one re-injection → a SECOND malformed report → error.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: error');
  expect(readIf(appRunState(repo))).toContain('turn_key: review-plan'); // the ERRORED turn is the review turn
  expect(readIf(appRunState(repo))).toContain('round: 1');
  expect(readIf(join(repo, '.agent-terminal', 'review-runs')).length).toBe(2); // initial + one retry, then stop (AC4)

  // The turn failure is never silent: dismiss the blocking error dialog so it does not intercept the panel.
  await expectLoopMessage('error');

  // The panel offers all three route-out affordances on the review error (§27.12c) — the same surface N2 built.
  await loopReadout().click();
  await expect(loopPanel().locator('[data-app-route-out="accept"]')).toBeVisible({ timeout: 10_000 });
  await expect(loopPanel().locator('[data-app-route-out="retry"]')).toBeVisible();
  await expect(loopPanel().locator('[data-app-route-out="terminate"]')).toBeVisible();

  const malformed = readFileSync(appReport1(repo), 'utf8'); // the malformed report on disk
  await loopPanel().locator('[data-app-route-out="accept"]').click();

  // AC8 — accept is the OVERRIDE: it advances the review turn keeping the malformed report, without re-running.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 15_000 }).toContain('status: complete');
  expect(readIf(join(repo, '.agent-terminal', 'review-runs')).length).toBe(2); // Accept never re-injected the review turn
  expect(readFileSync(appReport1(repo), 'utf8')).toBe(malformed); // the malformed report is kept, malformation included

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

// §27.12 — a report that is on disk but malformed is repaired, not re-reviewed: the retry names the missing
// record and hands the agent the loop's own checker, which the agent runs (the real bundled script, under this
// app binary) and sees pass before signalling; the round then completes and the loop moves on.
test('§27.4 — failed reviewer installation stops Start with named recovery before any work or reviewer runs', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-noagent-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-noagent-home-'));
  const cfg = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-noagent-cfg-'));
  cpSync(exampleConfigDir, cfg, { recursive: true });
  const blocked = join(repo, '.claude', 'agents');
  rmSync(blocked, { recursive: true, force: true });
  writeFileSync(blocked, 'not a folder\n');
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-noagent-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full', logInjected: true });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  await expect(page.locator('#flow-strip')).toContainText(blocked);
  await expect(flowControl()).toHaveText('Retry Start');
  expect(existsSync(appRunState(repo))).toBe(false);
  expect(readIf(join(repo, '.agent-terminal', 'injected-log'))).not.toContain('turn-done:');
  expect(readIf(join(repo, '.agent-terminal', 'injected-log'))).not.toContain('Spawn each reviewer');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
});

function installedLoopFiles(repo: string, loop: string): string[] {
  const resolved = resolveLoopDefV2(loop, { repoDir: repo, tiers: { operator: join(exampleConfigDir, 'loops-v2'), appBundled: join(process.cwd(), 'example/loops-v2'), retired: null } });
  if (!resolved.ok) throw new Error(resolved.reason);
  return reviewRoster(resolved.def).map((r) => installedReviewerPath(repo, r));
}

async function restartsAfterLateReviewerInstall(prefix: string, shellIntegration: boolean): Promise<void> {
  const repo = seedPrebootstrappedAppLoopFlowRepo(`${prefix}-`);
  rmSync(join(repo, '.claude'), { recursive: true, force: true });
  const home = mkdtempSync(join(tmpdir(), `${prefix}-home-`));
  const { binDir, logFile } = seedFakeGhGit(`${prefix}-bin-`);
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full', logInjected: true });
  // Launched as `claude`, so with shell integration the app identifies it as Claude Code, as it would the real one.
  cpSync(join(binDir, 'fake-agent'), join(binDir, 'claude'));
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', ...(shellIntegration ? {} : { APP_SHELL_INTEGRATION: '0', APP_LAUNCH_DIR: repo }), HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('claude');
  await flowControl().click();
  // Without shell integration the app cannot tell this script is Claude Code, so Start asks for no restart; the
  // check before the review still does.
  if (shellIntegration) await expect(page.locator('#flow-strip .flow-notice')).toContainText(/restart/i, { timeout: 10_000 });
  else await expect(page.locator('#flow-strip .flow-notice', { hasText: /restart/i })).toHaveCount(0);

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: error');
  await expectLoopMessage('error', 'after your agent session started', /restart/i);
  const log = (): string => readIf(join(repo, '.agent-terminal', 'injected-log'));
  expect(log()).not.toContain('Spawn each reviewer');
  for (const file of installedLoopFiles(repo, 'plan-loop')) expect(existsSync(file)).toBe(true);

  await focusTerminal();
  await page.keyboard.press('Control+C');
  await typeCommand('claude');
  await loopReadout().click();
  await expect(loopPanel().locator('[data-app-route-out="retry"]')).toBeVisible({ timeout: 15_000 });
  await loopPanel().locator('[data-app-route-out="retry"]').click();

  await expect.poll(() => log().includes('Spawn each reviewer'), { timeout: 40_000 }).toBe(true);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
}

test('§27.4 — a run whose reviewers were installed after its agent session started stops before the review, and runs it once the session is restarted', { tag: '@ownapp' }, async () => {
  test.setTimeout(2 * WINDOW_TIMEOUT_MS + 120_000);
  await restartsAfterLateReviewerInstall('agent-term-e2e-v2-restart', true);
});

test('§27.4 — without shell integration (as under zsh), restarting the agent session still lets the review run', { tag: '@ownapp' }, async () => {
  test.setTimeout(2 * WINDOW_TIMEOUT_MS + 120_000);
  await restartsAfterLateReviewerInstall('agent-term-e2e-v2-restart-noint', false);
});

test('§27.3 — the bundled loop brief reaches both the work prompt and the review-and-fix prompt', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-brief-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-brief-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-brief-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full', logInjected: true });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  const rule = 'No acceptance criterion may be deferred';
  const log = (): string => readIf(join(repo, '.agent-terminal', 'injected-log'));
  await expect.poll(() => log().includes('Spawn each reviewer'), { timeout: 40_000 }).toBe(true);
  // §27.4 — the reviewers were already in place before the agent started, so Start asked for no restart.
  await expect(page.locator('#flow-strip .flow-notice', { hasText: /restart/i })).toHaveCount(0);
  // §27.4 — the reviewers ran from the run folder; the operator's agents folder holds none.
  for (const file of installedLoopFiles(repo, 'plan-loop')) expect(existsSync(file)).toBe(true);
  expect(existsSync(join(exampleConfigDir, 'agents'))).toBe(false);
  await expect.poll(() => log().lastIndexOf(rule) > log().indexOf('Spawn each reviewer'), { timeout: 15_000 }).toBe(true);
  const workPart = log().slice(0, log().indexOf('Spawn each reviewer'));
  expect(workPart).toContain(rule);

  await app.close();
  for (const dir of [repo, home, binDir]) rmSync(dir, { recursive: true, force: true });
});

test('§27.4 — the review-and-fix prompt carries the engine-written hand-off each reviewer gets word for word', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-handoff-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-handoff-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-handoff-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full', logInjected: true });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  const log = (): string => readIf(join(repo, '.agent-terminal', 'injected-log'));
  await expect.poll(() => log().includes(REVIEWER_HANDOFF_END), { timeout: 40_000 }).toBe(true);
  const handoff = log().slice(log().indexOf(REVIEWER_HANDOFF_BEGIN), log().indexOf(REVIEWER_HANDOFF_END));
  expect(handoff).toContain('gh issue view 176 --comments');
  expect(handoff).toContain(`Grade ${APP_ARTIFACT_REL}`);
  expect(handoff).toMatch(/Do not rate severity/);

  await app.close();
  for (const dir of [repo, home, binDir]) rmSync(dir, { recursive: true, force: true });
});

test('§27.4 — a reviewer this agent session cannot spawn stops the round at once on the loop-error dialog asking for a restart, never re-running the round', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-notloaded-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-notloaded-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-notloaded-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'not-loaded', logInjected: true });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: error');
  await expectLoopMessage('error', PLAN_V2_ROSTER[0], /restart your agent session/i);
  expect(readIf(join(repo, '.agent-terminal', 'injected-log')).split('Spawn each reviewer').length - 1).toBe(1);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('a §27 malformed round report is retried as a repair naming the problem; the bundled checker passes the fix and the round completes (§27.12)', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-repair-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-repair-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-repair-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'omit-then-repair', logInjected: true });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  // The round completes on the repaired report and the loop chains the consolidator — never an error.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('turn_key: consolidate-plan');
  expect(readIf(appRunState(repo))).not.toContain('status: error');

  const injectedLog = readIf(join(repo, '.agent-terminal', 'injected-log'));
  expect(injectedLog).toContain('This is a REPAIR of the round-1 report');
  expect(injectedLog).toContain(`no record for ${PLAN_V2_ROSTER[PLAN_V2_ROSTER.length - 1]}`); // the missing record, named
  expect(injectedLog.split('Spawn each reviewer').length - 1).toBe(1); // the reviewers were asked to run once
  // §27.4 — each reviewer is spawned as the sub-agent installed for it, never told to go and read a charter.
  for (const persona of PLAN_V2_ROSTER) {
    const name = new RegExp(`${persona} — subagent_type: ([a-z0-9-]+)`).exec(injectedLog)?.[1];
    expect(name).toBeDefined();
    expect(readIf(join(repo, '.claude/agents', `${name}.md`))).toContain(`name: ${name}\n`);
  }
  expect(injectedLog).not.toMatch(/charter\/[\w-]+\.md/);

  // The agent ran the checker the prompt handed it: it passed the repaired report.
  const checkerLog = readIf(join(repo, '.agent-terminal', 'checker-log'));
  expect(checkerLog, injectedLog.split('\n').filter((l) => l.includes('ELECTRON_RUN_AS_NODE')).join('\n')).toContain('OK: .agent-terminal/loop/reports/1.json');
  expect(checkerLog).toContain('exit=0');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

// §27.9/§27.13 / N5 — a two-step flow whose first step is an app-namespace plan-loop declaring a `pr` typed
// input, plus a trailing manual step so "the flow advances off the loop step" is observable. The flow-state is
// pre-seeded with the PR and ticket resolved (not_started, so Start still drives the loop) and a completed
// bootstrap identity so plan-loop's approve side-effect (`gh pr ready <pr>`, §27.13) has a PR to flip.
function seedAppGateFlowRepo(prefix: string, pr: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, '.git'), { recursive: true });
  mkdirSync(join(dir, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(dir, '.agent-terminal', 'flow.yaml'),
    'name: v2-gate\nsteps:\n  - id: plan\n    kind: loop\n    loop: plan-loop\n    loop_namespace: app\n    inputs:\n      - name: ticket\n        type: github-ticket\n      - name: pr\n        type: pr\n  - id: done\n    kind: manual\n',
  );
  const prInput = pr === null ? '' : `  pr: "${pr}"\n`;
  writeFileSync(
    join(dir, '.agent-terminal', 'flow-state.yaml'),
    `step: plan\nstatus: not_started\ninputs:\n  ticket: "176"\n${prInput}`,
  );
  seedCompletedAppBootstrap(dir);
  installBundledRunReviewers(dir, exampleConfigDir);
  return dir;
}

const readGhLog = (logFile: string): string => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : '');
// §28.7 — the promotion's GitHub MUTATIONS (createRealAppEpicPromotionGitHub): `gh issue create`, `gh issue edit`
// (label + tracking append), `gh pr close`. The epic body READ (`gh issue view`) is not a mutation. A blocked
// approve must add NONE of these — a stronger pin than "no issue create" (the block could still edit/close).
const ghPromotionMutations = (logFile: string): string[] =>
  readGhLog(logFile).split('\n').filter((l) => /^gh (issue create|issue edit|pr close)\b/.test(l));
const appFlowState = (repo: string): string => join(repo, '.agent-terminal', 'flow-state.yaml');

test('a §27 app plan gate renders approve + request-changes, and approve runs the loop\'s gh side-effect → terminal accept → the flow advances (AC1,2,7)', { tag: '@ownapp' }, async () => {
  const repo = seedAppGateFlowRepo('agent-term-e2e-v2-approve-', '77');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-approve-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-approve-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  // A pre-existing legacy .agent-loop/state.yaml sits on disk: the §27 approve must never touch it (AC8 — the app never writes that file).
  const stateFile = join(repo, '.agent-loop', 'state.yaml');
  const priorState = 'schema_version: 4\nstatus: planning\niteration: 3\npr: 42\nbranch: feat/prior\nbound_loop: plan-loop\nlinked_issues:\n  - 7\n';
  mkdirSync(join(repo, '.agent-loop'), { recursive: true });
  writeFileSync(stateFile, priorState);
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click(); // enter the app plan-loop step → work → review → consolidate → the clean gate

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');
  expect(readIf(appRunState(repo))).toContain('turn_key: consolidate-plan');

  // AC1 — the actionable gate renders exactly the options the fixture's plan-loop declares, and never the
  // §27-illegal impasse.
  await loopReadout().click();
  await expect(loopPanel().locator('[data-gate-option="approve"]')).toBeVisible({ timeout: 10_000 });
  await expect(loopPanel().locator('[data-gate-option="request-changes"]')).toBeVisible();
  await expect(loopPanel().locator('[data-gate-option="redo"]')).toBeVisible();
  await expect(loopPanel().locator('[data-gate-option="polish"]')).toBeVisible();
  expect(await loopPanel().locator('[data-gate-option]').count()).toBe(4);
  await expect(loopPanel().locator('[data-gate-option="impasse"]')).toHaveCount(0);

  // Snapshot the gate the instant the app itself marks Approve busy: the hold lasts only until main answers.
  await loopPanel().evaluate((panel) => {
    const w = window as unknown as { __gateHeld?: unknown };
    new MutationObserver(() => {
      const approve = panel.querySelector('[data-gate-option="approve"]');
      if (approve?.getAttribute('aria-busy') === 'true' && !w.__gateHeld) {
        w.__gateHeld = { polish: panel.querySelector('[data-gate-option="polish"]')?.getAttribute('aria-disabled') ?? null };
      }
    }).observe(panel, { attributes: true, subtree: true, attributeFilter: ['aria-busy'] });
  });
  await loopPanel().locator('[data-gate-option="approve"]').click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __gateHeld?: unknown }).__gateHeld ?? null))
    .toEqual({ polish: 'true' });

  // AC2 — approve runs the bound loop's declared gh side-effect (plan → PR non-draft flip) on the pr the flow
  // input resolved, reaches the terminal accept, and the flow advances off the loop step to the manual step.
  await expect.poll(() => readGhLog(logFile), { timeout: 15_000 }).toContain('gh pr ready 4242');
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 10_000 }).toContain('status: accepted');
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: 10_000 }).toContain('step: done'); // advanced off the loop step

  // AC8 — the legacy .agent-loop/state.yaml is byte-for-byte unchanged: the §27 approve wrote nothing to it.
  expect(readFileSync(stateFile, 'utf8')).toBe(priorState);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

async function launchGateFlowApp(home: string, repo: string, binDir: string, logFile: string, env: Record<string, string> = {}): Promise<void> {
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile, ...env },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await typeCommand(`cd "${repo}"`);
}

/** Start the seeded plan flow, let its pickup open PR 4242 and its loop reach the clean gate, then close the app. */
async function pickUpAndCloseAtGate(home: string, repo: string, binDir: string, logFile: string): Promise<void> {
  await launchGateFlowApp(home, repo, binDir, logFile);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');
  expect(readIf(`${logFile}.pr-created`).trim()).toBe('4242');
  await app.close();
}

test('the PR pickup opened is still the one approve acts on after the app relaunches at the gate (§27.10)', { tag: '@ownapp' }, async () => {
  test.setTimeout(2 * WINDOW_TIMEOUT_MS + 120_000);
  const repo = seedAppGateFlowRepo('agent-term-e2e-v2-relaunch-pr-', null);
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-relaunch-pr-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-relaunch-pr-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  try {
    await pickUpAndCloseAtGate(home, repo, binDir, logFile);
    await launchGateFlowApp(home, repo, binDir, logFile);
    await typeCommand('fake-agent');
    await loopReadout().click({ timeout: 10_000 });
    await loopPanel().locator('[data-gate-option="approve"]').click({ timeout: 10_000 });

    await expect.poll(() => readIf(appFlowState(repo)), { timeout: 15_000 }).toContain('step: done');
    expect(readGhLog(logFile)).toContain('gh pr ready 4242');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

test('a relaunched run past its pickup with no saved pickup is held until the operator confirms the ticket and PR found for its branch (§27.10)', { tag: '@ownapp' }, async () => {
  test.setTimeout(2 * WINDOW_TIMEOUT_MS + 150_000);
  const repo = seedAppGateFlowRepo('agent-term-e2e-v2-confirm-pickup-', null);
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-confirm-pickup-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-confirm-pickup-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  const confirmDialog = () => page.getByRole('alertdialog').filter({ hasText: 'ticket and pull request' });
  try {
    await pickUpAndCloseAtGate(home, repo, binDir, logFile);
    rmSync(join(repo, '.agent-terminal', 'loop', 'run-pickup.yaml'));

    await launchGateFlowApp(home, repo, binDir, logFile, { FAKE_GH_BRANCH_PR: '4242' });
    await expect(confirmDialog()).toBeVisible({ timeout: 15_000 });
    await expect(confirmDialog().getByRole('textbox', { name: 'Pull request' })).toHaveValue('4242');
    await expect(confirmDialog().getByRole('textbox', { name: 'Ticket' })).toHaveValue('176');
    await expect(confirmDialog()).toContainText('plan-loop/issue-176');

    await confirmDialog().getByRole('button', { name: 'Not now' }).click();
    await typeCommand('fake-agent');
    await loopReadout().click({ timeout: 10_000 });
    await loopPanel().locator('[data-gate-option="approve"]').click({ timeout: 10_000 });
    await expectLoopMessage('error', 'Confirm the run');
    expect(readIf(appFlowState(repo))).toContain('step: plan');
    expect(readGhLog(logFile)).not.toContain('gh pr ready');

    const notices = await page.evaluate(async (repoKey) => [
      (await window.flow.advance(repoKey, 'plan')).notice,
      (await window.flow.undo(repoKey)).notice,
      (await window.flow.provideInput(repoKey, 'plan', { ticket: '176' })).notice,
    ], repo);
    expect(notices).toEqual([0, 1, 2].map(() => expect.stringContaining('Confirm the run')));
    const runStateBefore = readIf(appRunState(repo));
    await page.evaluate((repoKey) => window.flow.appRouteOut(repoKey, 'plan', 'consolidate-plan', 'retry'), repo);
    await expectLoopMessage('error', 'Confirm the run');
    expect(readIf(appRunState(repo))).toBe(runStateBefore);
    expect(readIf(appFlowState(repo))).toContain('step: plan');

    await page.getByRole('button', { name: 'Confirm ticket and PR' }).click();
    await confirmDialog().getByRole('button', { name: 'Confirm' }).click();
    await expect(confirmDialog()).toBeHidden({ timeout: 15_000 });
    expect(readIf(join(repo, '.agent-terminal', 'loop', 'run-pickup.yaml'))).toMatch(/^pr: 4242$/m);
    await loopPanel().locator('[data-gate-option="approve"]').click({ timeout: 10_000 });
    await expect.poll(() => readIf(appFlowState(repo)), { timeout: 15_000 }).toContain('step: done');
    expect(readGhLog(logFile)).toContain('gh pr ready 4242');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

test('a run relaunched past its pickup step with no pickup saved or recorded is held, and its PR is found from the branch (§27.13)', { tag: '@ownapp' }, async () => {
  test.setTimeout(3 * WINDOW_TIMEOUT_MS + 150_000);
  const repo = seedAppGateFlowRepo('agent-term-e2e-v2-held-behind-', null);
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-held-behind-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-held-behind-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  const confirmDialog = () => page.getByRole('alertdialog').filter({ hasText: 'ticket and pull request' });
  try {
    await pickUpAndCloseAtGate(home, repo, binDir, logFile);
    await launchGateFlowApp(home, repo, binDir, logFile);
    await typeCommand('fake-agent');
    await loopReadout().click({ timeout: 10_000 });
    await loopPanel().locator('[data-gate-option="approve"]').click({ timeout: 10_000 });
    await expect.poll(() => readIf(appFlowState(repo)), { timeout: 15_000 }).toContain('step: done');
    await app.close();
    rmSync(join(repo, '.agent-terminal', 'loop', 'run-pickup.yaml'));
    rmSync(join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml'));

    await launchGateFlowApp(home, repo, binDir, logFile, { FAKE_GH_BRANCH_PR: '4242' });
    await expect(confirmDialog()).toBeVisible({ timeout: 15_000 });
    await expect(confirmDialog().getByRole('textbox', { name: 'Pull request' })).toHaveValue('4242');
    await expect(confirmDialog().getByRole('textbox', { name: 'Ticket' })).toHaveValue('176');
    await confirmDialog().getByRole('button', { name: 'Not now' }).click();
    const notice = await page.evaluate(async (repoKey) => (await window.flow.undo(repoKey)).notice, repo);
    expect(notice).toContain('Confirm the run');
    expect(readIf(appFlowState(repo))).toContain('step: done');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

test('a run rebound after a relaunch, onto a flow that names no PR, is held until its ticket and PR are confirmed (§27.13 / §18.7.6)', { tag: '@ownapp' }, async () => {
  test.setTimeout(2 * WINDOW_TIMEOUT_MS + 150_000);
  const repo = seedAppGateFlowRepo('agent-term-e2e-v2-held-rebind-', null);
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-held-rebind-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-held-rebind-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  const resumeEntry = join(flowCatalogDir(home), 'resume-flow');
  mkdirSync(resumeEntry, { recursive: true });
  writeFileSync(
    join(resumeEntry, FLOW_DEF_FILE),
    'name: resume-flow\nsteps:\n  - id: plan\n    kind: loop\n    loop: plan-loop\n    loop_namespace: app\n    inputs:\n      - name: ticket\n        type: github-ticket\n  - id: done\n    kind: manual\n',
  );
  const confirmDialog = () => page.getByRole('alertdialog').filter({ hasText: 'ticket and pull request' });
  try {
    await pickUpAndCloseAtGate(home, repo, binDir, logFile);
    rmSync(runDispositionFile(repo), { force: true });

    await launchGateFlowApp(home, repo, binDir, logFile, { FAKE_GH_BRANCH_PR: '4242' });
    const recover = flowPicker().getByRole('button', { name: /recover/i });
    await expect(recover).toBeEnabled({ timeout: 10_000 });
    await recover.click();
    await flowPicker().getByRole('option').filter({ hasText: 'resume-flow' }).click();

    await expect(confirmDialog()).toBeVisible({ timeout: 15_000 });
    await expect(confirmDialog().getByRole('textbox', { name: 'Pull request' })).toHaveValue('4242');
    await confirmDialog().getByRole('button', { name: 'Confirm' }).click();
    await expect(confirmDialog()).toBeHidden({ timeout: 15_000 });
    await typeCommand('fake-agent');
    await loopReadout().click({ timeout: 10_000 });
    await loopPanel().locator('[data-gate-option="approve"]').click({ timeout: 10_000 });
    await expect.poll(() => readIf(`${logFile}.pr-ready`).trim(), { timeout: 15_000 }).toBe('4242');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

test('a Restart whose saved pickup cannot be removed is refused with the reason, and goes ahead once it can be (§27.13)', { tag: '@ownapp' }, async () => {
  test.setTimeout(WINDOW_TIMEOUT_MS + 120_000);
  const repo = seedAppGateFlowRepo('agent-term-e2e-v2-restart-pickup-', null);
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-restart-pickup-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-restart-pickup-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  const saved = join(repo, '.agent-terminal', 'loop', 'run-pickup.yaml');
  try {
    await launchGateFlowApp(home, repo, binDir, logFile);
    await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
    await typeCommand('fake-agent');
    await flowControl().click();
    await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');
    await loopReadout().click({ timeout: 10_000 });
    await loopPanel().locator('[data-gate-option="approve"]').click({ timeout: 10_000 });
    await expect.poll(() => readIf(appFlowState(repo)), { timeout: 15_000 }).toContain('step: done');
    await expect(flowControl()).toHaveText('Advance', { timeout: 10_000 });
    await flowControl().click();
    await expect(flowControl()).toHaveText('Restart', { timeout: 10_000 });

    rmSync(saved);
    mkdirSync(join(saved, 'in-the-way'), { recursive: true });
    const refused = await page.evaluate((repoKey) => window.flow.restart(repoKey), repo);
    expect(refused.notice).toContain('Not restarted');
    await expect(flowControl()).toHaveText('Restart');
    // A refused Restart forgets nothing, so it raises no could-not-be-removed error of its own.
    await expect(page.getByRole('alertdialog').filter({ hasText: 'could not be removed' })).toHaveCount(0);

    rmSync(saved, { recursive: true, force: true });
    // §27.4 — Restart installs the flow's reviewers again, so one the operator deleted is back.
    const reviewer = installedLoopFiles(repo, 'plan-loop')[0];
    rmSync(reviewer);
    // §18.7.4 AC11 — while a live peer holds the worktree lock, Restart is refused with the reason and installs nothing.
    const lockFile = worktreeLockFile(worktreeLockRoot(home), repo);
    mkdirSync(dirname(lockFile), { recursive: true });
    writeFileSync(lockFile, serializeLockHolder(currentLockHolder()));
    const locked = await page.evaluate((repoKey) => window.flow.restart(repoKey), repo);
    expect(locked.notice).toContain('Another Agent Terminal window');
    expect(locked.status).toBe('done');
    expect(existsSync(reviewer)).toBe(false);
    rmSync(lockFile);
    const restarted = await page.evaluate((repoKey) => window.flow.restart(repoKey), repo);
    expect(restarted.notice ?? '').not.toContain('Not restarted');
    expect(restarted.status).toBe('in_progress');
    expect(existsSync(reviewer)).toBe(true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

test('Terminate still ends a run held for its ticket and PR (§27.13)', { tag: '@ownapp' }, async () => {
  test.setTimeout(2 * WINDOW_TIMEOUT_MS + 120_000);
  const repo = seedAppGateFlowRepo('agent-term-e2e-v2-held-terminate-', null);
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-held-terminate-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-held-terminate-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  const confirmDialog = () => page.getByRole('alertdialog').filter({ hasText: 'ticket and pull request' });
  try {
    await pickUpAndCloseAtGate(home, repo, binDir, logFile);
    rmSync(join(repo, '.agent-terminal', 'loop', 'run-pickup.yaml'));
    await launchGateFlowApp(home, repo, binDir, logFile, { FAKE_GH_BRANCH_PR: '4242' });
    await expect(confirmDialog()).toBeVisible({ timeout: 15_000 });
    await confirmDialog().getByRole('button', { name: 'Not now' }).click();

    await flowTerminate().click();
    await expect(confirmModal()).toBeVisible();
    await confirmModal().locator('.confirm').click();
    await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
    await expect(page.getByRole('button', { name: 'Confirm ticket and PR' })).toHaveCount(0);
    expect(readIf(appFlowState(repo))).not.toContain('status: in_progress');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

// §27.10/§27.9 / N6 (sub-ticket 1) — a pre-bootstrapped two-`app`-loop flow: an app plan-loop step (declaring a
// `pr` typed input so approve's `gh pr ready` side-effect has a PR to flip) chained to an app infra-loop step,
// which declares its `plan` artifact as a typed input (§27.10). plan-loop writes plan.md at the very path
// infra-loop reads it, so on approve→advance infra-loop's work turn is entered carrying plan-loop's output.
function seedAppChainFlowRepo(prefix: string, pr: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, '.git'), { recursive: true });
  mkdirSync(join(dir, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(dir, '.agent-terminal', 'flow.yaml'),
    'name: v2-chain\nsteps:\n' +
      '  - id: plan\n    kind: loop\n    loop: plan-loop\n    loop_namespace: app\n    inputs:\n      - name: ticket\n        type: github-ticket\n      - name: pr\n        type: pr\n' +
      '  - id: implement\n    kind: loop\n    loop: infra-loop\n    loop_namespace: app\n',
  );
  writeFileSync(
    join(dir, '.agent-terminal', 'flow-state.yaml'),
    `step: plan\nstatus: not_started\ninputs:\n  ticket: "176"\n  pr: "${pr}"\n`,
  );
  seedCompletedAppBootstrap(dir);
  installBundledRunReviewers(dir, exampleConfigDir);
  return dir;
}

function seedAppChainStepRefRepo(prefix: string, pr: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, '.git'), { recursive: true });
  mkdirSync(stepLibraryDir(dir), { recursive: true });
  writeFileSync(
    join(stepLibraryDir(dir), 'plan-step.yaml'),
    'kind: loop\nloop: plan-loop\nloop_namespace: app\ninputs:\n  - name: ticket\n    type: github-ticket\n  - name: pr\n    type: pr\n',
  );
  writeFileSync(join(stepLibraryDir(dir), 'implement-step.yaml'), 'kind: loop\nloop: infra-loop\nloop_namespace: app\n');
  writeFileSync(
    join(dir, '.agent-terminal', 'flow.yaml'),
    'name: v2-chain-refs\nsteps:\n  - step: plan-step\n    id: plan\n  - step: implement-step\n    id: implement\n',
  );
  writeFileSync(
    join(dir, '.agent-terminal', 'flow-state.yaml'),
    `step: plan\nstatus: not_started\ninputs:\n  ticket: "176"\n  pr: "${pr}"\n`,
  );
  seedCompletedAppBootstrap(dir);
  installBundledRunReviewers(dir, exampleConfigDir);
  return dir;
}

function seedAppBootstrapFlowRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, '.git'), { recursive: true });
  mkdirSync(join(dir, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(dir, '.agent-terminal', 'flow.yaml'),
    'name: v2-bootstrap\nsteps:\n' +
      '  - id: groom\n    kind: manual\n' +
      '  - id: plan\n    kind: loop\n    loop: plan-loop\n    loop_namespace: app\n' +
      '    inputs:\n      - name: ticket\n        type: github-ticket\n        required: true\n',
  );
  installBundledRunReviewers(dir, exampleConfigDir);
  return dir;
}

// The manual first step is what lets Start then Advance reach pickup: a required-input loop step 0 would open
// its input modal on Start itself.
function seedPickupCatalogEntry(home: string, id: string, name: string, extraStepIds: string[]): void {
  writeCatalogEntry(
    home,
    id,
    `name: ${JSON.stringify(name)}\nsteps:\n` +
      '  - id: x-groom\n    kind: manual\n' +
      '  - id: pickup\n    kind: loop\n    loop: plan-loop\n    loop_namespace: app\n    bootstrap: pickup\n' +
      '    inputs:\n      - name: ticket\n        type: github-ticket\n        required: true\n' +
      extraStepIds.map((stepId) => `  - id: ${stepId}\n    kind: manual\n`).join(''),
  );
}

// #167 AC 1 (§18.7.5). The budget covers the longest stalled path so a mutant's red is a named assertion, never a
// test timeout.
const FLOW_X_ID = 'flow-x-pinned';
const FLOW_Y_STEPS = ['y-alpha', 'y-beta'];
const PIN_WAIT = { firstPaint: 15_000, pickupOutcome: 30_000, verdict: 40_000, ui: 10_000 } as const;
const PIN_GREEN_MS = 9_000;
const stripStepNames = () => page.locator('#flow-strip .flow.vert .stn .nm');
const rail = (labels: string[]): string[] => ['Not started', ...labels, 'Completed'];
const FLOW_X_LABELS = ['X groom', 'Pickup', 'X review', 'X ship'];
const FLOW_Y_LABELS = ['Y alpha', 'Y beta'];
const pickerTrigger = () => flowPicker().locator('.flow-picker-trigger');
const pickerOption = (id: string) => flowPicker().getByRole('option', { name: new RegExp(id) });
const budget = (uiWaits: number): number =>
  Math.ceil((3 * PIN_GREEN_MS + WINDOW_TIMEOUT_MS + PIN_WAIT.firstPaint + PIN_WAIT.pickupOutcome + PIN_WAIT.verdict + uiWaits * PIN_WAIT.ui) / 30_000) * 30_000;

async function launchTicketPinApp(home: string, pickupStepId: string): Promise<{ binDir: string; logFile: string; ticketDir: string }> {
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-167-bin-');
  const ticket = seedServedTicket(TICKET_NAMING_Y);
  seedFakeAgentV2(binDir, { stepId: pickupStepId, artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  app = await electron.launch({
    args: launchArgs(),
    env: {
      ...process.env,
      APP_SHELL: 'bash',
      HOME: home,
      APP_HOME_DIR: home,
      APP_SUBMIT_DELAY_MS: '100',
      APP_TURN_TIMEOUT_MS: '60000',
      CLAUDE_CONFIG_DIR: exampleConfigDir,
      PATH: `${binDir}:${process.env.PATH}`,
      FAKE_GHGIT_LOG: logFile,
      ...ticket.env,
    },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: PIN_WAIT.firstPaint });
  return { binDir, logFile, ticketDir: ticket.dir };
}

async function closeTicketPinApp(catalog: CatalogFixture, dirs: string[]): Promise<void> {
  await app.close();
  catalog.cleanup();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}

async function enterPickupStep(message: string): Promise<void> {
  await flowControl().click();
  await expect(flowControl()).toHaveText('Advance', { timeout: PIN_WAIT.ui });
  await flowControl().click();
  await expect(inputModal(), message).toBeVisible({ timeout: PIN_WAIT.ui });
}

// Pickup's outcome on disk: `pr: 4242` once it completed, or the shim's close marker once a stale job was compensated.
async function pickUpServedTicket(repo: string, logFile: string): Promise<void> {
  await enterPickupStep('the pickup step asks for the ticket');
  await inputModal().locator('.field input').fill(TICKET_NAMING_Y.number);
  await inputModal().locator('.confirm').click();
  await expect
    .poll(() => readIf(join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml')).includes('pr: 4242') || existsSync(`${logFile}.pr-4242-closed`), {
      timeout: PIN_WAIT.pickupOutcome,
    })
    .toBe(true);
  expect(readGhLog(logFile), 'the ticket naming Y was read').toContain(`gh issue view ${TICKET_NAMING_Y.number}`);
  expect(
    readGhLog(logFile).split('\n').filter((line) => line.startsWith('gh pr create')),
    'pickup took its PR title from the served ticket naming Y',
  ).toContainEqual(expect.stringContaining(TICKET_NAMING_Y.title));
}

async function terminateRun(): Promise<void> {
  await flowTerminate().click();
  await expect(confirmModal()).toBeVisible({ timeout: PIN_WAIT.ui });
  await confirmModal().locator('.confirm').click();
  await expect(flowControl()).toHaveText('Start', { timeout: PIN_WAIT.ui });
}

test('a ticket naming another catalog flow never chooses the flow: X stays bound after pickup, after Terminate, and at the next Start (#167 AC 1 / §18.7.5)', { tag: '@ownapp' }, async () => {
  test.setTimeout(budget(24));
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-167-home-'));
  seedPickupCatalogEntry(home, FLOW_X_ID, 'Flow X Pinned', ['x-review', 'x-ship']);
  const catalog = createCatalogFixture();
  catalog.addEntryWithSteps(flowCatalogDir(home), FLOW_Y_ID, FLOW_Y_STEPS);
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'agent-term-e2e-167-repo-')));
  mkdirSync(join(repo, '.git'));
  installBundledRunReviewers(repo, exampleConfigDir, home, ['plan-loop']);
  const { binDir, logFile, ticketDir } = await launchTicketPinApp(home, 'pickup');

  await typeCommand(`cd "${repo}"`);
  await typeCommand('fake-agent');
  expect(existsSync(join(repo, '.agent-terminal')), 'first-run: pointer root absent before pick').toBe(false);
  await expect(pickerTrigger()).toBeEnabled({ timeout: PIN_WAIT.ui });
  await pickerTrigger().click();
  await pickerOption(FLOW_X_ID).click();
  await expect(stripStepNames()).toHaveText(rail(FLOW_X_LABELS), { timeout: PIN_WAIT.ui });
  await expect(pickerTrigger()).toHaveText(`Flow: ${FLOW_X_ID}`, { timeout: PIN_WAIT.ui });
  await expect.poll(() => readActiveFlow(repo), { timeout: PIN_WAIT.ui }).toEqual({ kind: 'value', id: FLOW_X_ID });
  await expect(flowControl()).toHaveText('Start', { timeout: PIN_WAIT.ui });

  await pickUpServedTicket(repo, logFile);
  expect.soft(readRunBinding(repo), 'the run stays bound to X straight after pickup').toEqual({ source: 'catalog', tier: 'global', id: FLOW_X_ID });
  await expect.soft.poll(() => readIf(appRunState(repo)), { message: "X's pickup step runs to its clean gate", timeout: PIN_WAIT.verdict }).toContain('verdict: clean');
  await expect.soft(loopReadout(), "X's pickup step's loop read-out is drawn after pickup").toBeVisible({ timeout: PIN_WAIT.ui });
  if ((await loopReadout().isVisible()) && (await loopReadout().getAttribute('aria-expanded')) !== 'true') await loopReadout().click();
  await expect.soft(loopPanel().locator('[data-gate-option="approve"]'), "X's pickup step still owns the run after pickup").toBeVisible({ timeout: PIN_WAIT.ui });

  await expect(stripStepNames(), 'the strip still shows X after pickup').toHaveText(rail(FLOW_X_LABELS), { timeout: PIN_WAIT.ui });
  for (const label of FLOW_Y_LABELS) await expect(stripStepNames()).not.toContainText([label], { timeout: PIN_WAIT.ui });
  await expect.soft(pickerTrigger(), 'the picker still shows X after pickup').toHaveText(`Flow: ${FLOW_X_ID}`, { timeout: PIN_WAIT.ui });

  await terminateRun();
  expect.soft(readActiveFlow(repo), 'the selection is still X after Terminate').toEqual({ kind: 'value', id: FLOW_X_ID });
  await expect.soft(stripStepNames(), 'the strip still shows X after Terminate').toHaveText(rail(FLOW_X_LABELS), { timeout: PIN_WAIT.ui });
  await expect.soft(pickerTrigger(), 'the picker still shows X after Terminate').toHaveText(`Flow: ${FLOW_X_ID}`, { timeout: PIN_WAIT.ui });
  await pickerTrigger().click();
  await expect.soft(pickerOption(FLOW_Y_ID), 'Y is listed in the catalog').toBeVisible({ timeout: PIN_WAIT.ui });
  await expect.soft(pickerOption(FLOW_X_ID), 'X is the selected option after Terminate').toHaveAttribute('aria-selected', 'true', { timeout: PIN_WAIT.ui });
  await expect.soft(pickerOption(FLOW_Y_ID), 'Y is not selected after Terminate').not.toHaveAttribute('aria-selected', 'true', { timeout: PIN_WAIT.ui });
  await page.keyboard.press('Escape');

  await enterPickupStep('the second Start runs X: its pickup step asks for the ticket');
  await expect(stripStepNames(), 'the strip shows X at the second Start').toHaveText(rail(FLOW_X_LABELS), { timeout: PIN_WAIT.ui });
  await expect(pickerTrigger(), 'the picker shows X at the second Start').toHaveText(`Flow: ${FLOW_X_ID}`, { timeout: PIN_WAIT.ui });
  await inputModal().getByRole('button', { name: 'Cancel' }).click();

  await closeTicketPinApp(catalog, [repo, home, binDir, ticketDir]);
});

test('a ticket naming a catalog flow never seeds an unset selection: the worktree stays on its default after pickup, after Terminate, and at the next Start (#167 AC 1 / §18.7.5)', { tag: '@ownapp' }, async () => {
  test.setTimeout(budget(13));
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-167-unset-home-'));
  const catalog = createCatalogFixture();
  catalog.addEntryWithSteps(flowCatalogDir(home), FLOW_Y_ID, FLOW_Y_STEPS);
  const repo = realpathSync(seedAppBootstrapFlowRepo('agent-term-e2e-167-unset-repo-'));
  const { binDir, logFile, ticketDir } = await launchTicketPinApp(home, 'plan');

  await typeCommand(`cd "${repo}"`);
  await expect(stripStepNames()).toHaveText(rail(['Groom', 'Plan']), { timeout: PIN_WAIT.ui });
  await typeCommand('fake-agent');
  await pickUpServedTicket(repo, logFile);
  await expect.soft.poll(() => readIf(appRunState(repo)), { message: 'the local pickup step runs to its clean gate', timeout: PIN_WAIT.verdict }).toContain('verdict: clean');
  await expect(stripStepNames(), 'the strip still shows the local flow after pickup').toHaveText(rail(['Groom', 'Plan']), { timeout: PIN_WAIT.ui });
  await terminateRun();

  expect.soft(readActiveFlow(repo), 'no selection was written from the ticket').toEqual({ kind: 'unset' });
  await expect.soft(pickerTrigger(), 'the picker still shows the default').toHaveText('Flow: default', { timeout: PIN_WAIT.ui });
  await pickerTrigger().click();
  await expect.soft(pickerOption(FLOW_Y_ID), 'Y is listed in the catalog').toBeVisible({ timeout: PIN_WAIT.ui });
  await expect.soft(flowPicker().locator('[role="option"][aria-selected="true"]'), 'no option is selected').toHaveCount(0, { timeout: PIN_WAIT.ui });
  await expect.soft(pickerOption(FLOW_Y_ID), 'Y is not selected').not.toHaveAttribute('aria-selected', 'true', { timeout: PIN_WAIT.ui });
  await page.keyboard.press('Escape');

  await enterPickupStep('the next Start runs the local flow: its pickup step asks for the ticket');
  await expect(stripStepNames(), 'the strip shows the local flow at the next Start').toHaveText(rail(['Groom', 'Plan']), { timeout: PIN_WAIT.ui });
  await inputModal().getByRole('button', { name: 'Cancel' }).click();

  await closeTicketPinApp(catalog, [repo, home, binDir, ticketDir]);
});

function seedOperatorPlanLoopConfig(prefix: string, transform: (yaml: string) => string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const target = join(root, 'loops-v2', 'plan-loop');
  cpSync(join(exampleConfigDir, 'loops-v2', 'plan-loop'), target, { recursive: true });
  const defFile = join(target, 'plan-loop.yaml');
  const before = readFileSync(defFile, 'utf8');
  const after = transform(before);
  expect(after).not.toBe(before);
  writeFileSync(defFile, after);
  return root;
}

// The shipped def's pickup block is replaced wholesale rather than by matching the lines a test happens to
// care about: a def that grows a key would otherwise leave an orphaned indented remainder behind, and the
// unparseable result reads as "the step never entered" rather than "the fixture is stale".
const PICKUP_BLOCK = /^pickup:\n[\s\S]*?(?=^inputs:)/m;

function withoutPickup(yaml: string): string {
  return yaml.replace(PICKUP_BLOCK, '');
}

function withPickup(yaml: string, block: string): string {
  return yaml.replace(PICKUP_BLOCK, block);
}

test('entering a pickup-bearing §27 def bootstraps out-of-band into app-owned state, never writing .agent-loop/state.yaml or injecting into the terminal (ST2 AC3/AC8)', { tag: '@ownapp' }, async () => {
  test.setTimeout(WINDOW_TIMEOUT_MS + 180_000);
  const repo = seedAppBootstrapFlowRepo('agent-term-e2e-v2-bootstrap-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-bootstrap-home-'));
  const config = seedOperatorPlanLoopConfig('agent-term-e2e-v2-bootstrap-config-', (yaml) =>
    withPickup(
      yaml,
      'pickup:\n' +
        '  initial_status: planning\n' +
        '  branch_template: plan-loop/issue-{issue}\n' +
        '  initial_labels:\n' +
        '    - target: issue\n      action: add\n      label: agent-loop/in-progress,urgent\n' +
        '    - target: pr\n      action: remove\n      label: needs-triage\n',
    ),
  );
  installBundledRunReviewers(repo, config);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-bootstrap-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: {
      ...process.env,
      APP_SHELL: 'bash',
      HOME: home,
      APP_SUBMIT_DELAY_MS: '100',
      APP_TURN_TIMEOUT_MS: '60000',
      CLAUDE_CONFIG_DIR: config,
      PATH: `${binDir}:${process.env.PATH}`,
      FAKE_GHGIT_LOG: logFile,
    },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await typeCommand('fake-agent');
  await flowControl().click();
  await flowControl().click();
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  await inputModal().locator('.field input').fill('176');
  await inputModal().locator('.confirm').click();

  const bootstrapState = join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml');
  await expect.poll(() => readIf(bootstrapState), { timeout: 15_000 }).toContain('pr: 4242');
  expect(readIf(bootstrapState)).toContain('branch: plan-loop/issue-176');
  expect(readIf(bootstrapState)).toContain('issue: 176');
  expect(readIf(bootstrapState)).toContain('initial_status: planning');
  expect(readIf(`${logFile}.local-branch`).trim()).toBe('plan-loop/issue-176');
  expect(readIf(`${logFile}.remote-branch`).trim()).toBe('plan-loop/issue-176');
  expect(readIf(`${logFile}.remote-oid`).trim()).toBe('1111111111111111111111111111111111111111');
  expect(readIf(`${logFile}.upstream`)).toContain(
    'branch.plan-loop/issue-176.remote=origin',
  );
  expect(readIf(`${logFile}.upstream`)).toContain(
    'branch.plan-loop/issue-176.merge=refs/heads/plan-loop/issue-176',
  );
  expect(readIf(`${logFile}.pr-created`).trim()).toBe('4242');
  // Assignment and labelling are best-effort work the session does AFTER persisting the identity and
  // entering work (§27.10), so they land after bootstrap.yaml rather than with it.
  await expect.poll(() => readIf(`${logFile}.issue-assignee`).trim(), { timeout: 15_000 }).toBe('176:@me');
  await expect
    .poll(() => readIf(`${logFile}.issue-label`).trim(), { timeout: 15_000 })
    .toBe('176:--add-label:agent-loop/in-progress,urgent');
  await expect
    .poll(() => readIf(`${logFile}.pr-label`).trim(), { timeout: 15_000 })
    .toBe('4242:--remove-label:needs-triage');
  expect(existsSync(join(repo, '.agent-loop', 'state.yaml'))).toBe(false);
  await expect(termRows()).not.toContainText('agent-loop pickup');

  await expect.poll(() => auditRunFiles(home, repo).length, { timeout: 10_000 }).toBe(1);
  const run = readAuditRun(home, repo, auditRunFiles(home, repo)[0]);
  const bootstrapEvents = run.events.filter((event) => event.type === 'command' && /§27 bootstrap plan/.test(event.cmd));
  expect(bootstrapEvents.map((event) => (event as Extract<AuditEvent, { type: 'command' }>).exit)).toEqual([null, 0]);

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');
  const illegalTransitions = await page.evaluate(async (repoKey) => {
    const rejected: boolean[] = [];
    for (const transition of ['restart', 'start'] as const) {
      try {
        await window.flow[transition](repoKey);
        rejected.push(false);
      } catch {
        rejected.push(true);
      }
    }
    return rejected;
  }, repo);
  expect(illegalTransitions).toEqual([true, true]);
  await loopReadout().click();
  await loopPanel().locator('[data-gate-option="approve"]').click();
  await expect.poll(() => readIf(`${logFile}.pr-ready`).trim(), { timeout: 15_000 }).toBe('4242');
  await expect(flowControl()).toHaveText('Restart', { timeout: 10_000 });

  const beforeRestartProbes = (readGhLog(logFile).match(/^git status --porcelain$/gm) ?? []).length;
  writeFileSync(
    join(repo, '.agent-terminal', 'flow.yaml'),
    'name: v2-bootstrap-restart\nsteps:\n' +
      '  - id: plan\n    kind: loop\n    loop: plan-loop\n    loop_namespace: app\n' +
      '    inputs:\n      - name: ticket\n        type: github-ticket\n',
  );
  writeFileSync(
    appFlowState(repo),
    'step: plan\nstatus: not_started\ninputs:\n  ticket: "176"\n',
  );
  await page.evaluate(async (repoKey) => {
    await window.flow.state(repoKey);
    await window.flow.start(repoKey);
  }, repo);
  await expect
    .poll(() => (readGhLog(logFile).match(/^git status --porcelain$/gm) ?? []).length, {
      timeout: 10_000,
    })
    .toBe(beforeRestartProbes + 1);

  await app.close();
  for (const dir of [repo, home, config, binDir]) rmSync(dir, { recursive: true, force: true });
});

test('a held run resumed onto another flow gates on that flow\'s refs, never the trusted bootstrap of the binding it left (§18.7.6 / §27.13)', { tag: '@ownapp' }, async () => {
  const repo = seedAppBootstrapFlowRepo('agent-term-e2e-resume-refs-');
  const other = mkdtempSync(join(tmpdir(), 'agent-term-e2e-resume-refs-other-'));
  mkdirSync(join(other, '.git'), { recursive: true });
  installBundledRunReviewers(other, exampleConfigDir);
  mkdirSync(join(other, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(other, '.agent-terminal', 'flow.yaml'),
    'name: other\nsteps:\n  - id: plan\n    kind: loop\n    loop: plan-loop\n    loop_namespace: app\n',
  );
  const otherDef = join(other, 'loops', 'plan-loop');
  cpSync(join(exampleConfigDir, 'loops-v2', 'plan-loop'), otherDef, { recursive: true });
  writeFileSync(join(otherDef, 'plan-loop.yaml'), withoutPickup(readFileSync(join(otherDef, 'plan-loop.yaml'), 'utf8')));
  writeFileSync(join(other, '.agent-loop.yaml'), 'loops:\n  plan-loop: ./loops/plan-loop/plan-loop.yaml\n');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-resume-refs-home-'));
  const config = seedOperatorPlanLoopConfig('agent-term-e2e-resume-refs-config-', (yaml) =>
    withPickup(yaml, 'pickup:\n  initial_status: planning\n  branch_template: plan-loop/issue-{issue}\n'),
  );
  installBundledRunReviewers(repo, config);
  installBundledRunReviewers(other, config);
  const resumeEntry = join(flowCatalogDir(home), 'resume-flow');
  mkdirSync(resumeEntry, { recursive: true });
  writeFileSync(
    join(resumeEntry, FLOW_DEF_FILE),
    'name: resume-flow\nsteps:\n' +
      '  - id: groom\n    kind: manual\n' +
      '  - id: plan\n    kind: loop\n    loop: plan-loop\n    loop_namespace: app\n' +
      '    inputs:\n      - name: ticket\n        type: github-ticket\n      - name: pr\n        type: pr\n',
  );
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-resume-refs-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: {
      ...process.env,
      APP_SHELL: 'bash',
      HOME: home,
      APP_HOME_DIR: home,
      APP_SUBMIT_DELAY_MS: '100',
      APP_TURN_TIMEOUT_MS: '60000',
      CLAUDE_CONFIG_DIR: config,
      PATH: `${binDir}:${process.env.PATH}`,
      FAKE_GHGIT_LOG: logFile,
    },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await typeCommand('fake-agent');
  await flowControl().click();
  await flowControl().click();
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  await inputModal().locator('.field input').fill('176');
  await inputModal().locator('.confirm').click();
  await expect.poll(() => readIf(join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml')), { timeout: 15_000 }).toContain('pr: 4242');
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');

  // The engine holds its turn on a repo whose gate is pending, which refuses that repo's rebind; driving a loop
  // in another worktree moves it off, leaving this repo's trusted bootstrap behind.
  await focusTerminal();
  await page.keyboard.press('Control+D');
  await typeCommand(`cd "${other}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();
  await expect.poll(() => readIf(appRunState(other)), { timeout: 40_000 }).toContain('verdict: clean');
  await focusTerminal();
  await page.keyboard.press('Control+D');

  rmSync(runDispositionFile(repo), { force: true });
  writeFileSync(appFlowState(repo), 'step: plan\nstatus: in_progress\ninputs:\n  ticket: "176"\n  pr: "9999"\n');
  await typeCommand(`cd "${repo}"`);
  const picker = flowPicker();
  const recover = picker.getByRole('button', { name: /recover/i });
  await expect(recover).toBeEnabled({ timeout: 10_000 });
  await recover.click();
  await picker.getByRole('option').filter({ hasText: 'resume-flow' }).click();
  await expect(page.locator('#flow-strip .flow-error')).toHaveCount(0, { timeout: 10_000 });

  await loopReadout().click();
  await loopPanel().locator('[data-gate-option="approve"]').click();
  await expect.poll(() => readIf(`${logFile}.pr-ready`).trim(), { timeout: 15_000 }).toBe('9999');

  await app.close();
  for (const dir of [repo, other, home, config, binDir]) rmSync(dir, { recursive: true, force: true });
});

test('a pickup still in flight when its held run is resumed onto another flow is dropped as stale, never entering work on the resumed run (§18.7.6 / ST2 AC7)', { tag: '@ownapp' }, async () => {
  const repo = seedAppBootstrapFlowRepo('agent-term-e2e-resume-pickup-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-resume-pickup-home-'));
  const resumeEntry = join(flowCatalogDir(home), 'resume-flow');
  mkdirSync(resumeEntry, { recursive: true });
  writeFileSync(
    join(resumeEntry, FLOW_DEF_FILE),
    'name: resume-flow\nsteps:\n' +
      '  - id: groom\n    kind: manual\n' +
      '  - id: plan\n    kind: loop\n    loop: plan-loop\n    loop_namespace: app\n' +
      '    inputs:\n      - name: ticket\n        type: github-ticket\n',
  );
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-resume-pickup-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: {
      ...process.env,
      APP_SHELL: 'bash',
      HOME: home,
      APP_HOME_DIR: home,
      APP_SUBMIT_DELAY_MS: '100',
      APP_TURN_TIMEOUT_MS: '60000',
      CLAUDE_CONFIG_DIR: exampleConfigDir,
      PATH: `${binDir}:${process.env.PATH}`,
      FAKE_GHGIT_LOG: logFile,
      FAKE_PICKUP_DELAY: '8',
    },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await typeCommand(`cd "${repo}"`);
  await typeCommand('fake-agent');

  await flowControl().click();
  await flowControl().click();
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  await inputModal().locator('.field input').fill('176');
  await inputModal().locator('.confirm').click();
  await expect.poll(() => readGhLog(logFile), { timeout: 10_000 }).toContain('gh pr create');

  rmSync(runDispositionFile(repo), { force: true });
  await typeCommand('refresh');
  const picker = flowPicker();
  const recover = picker.getByRole('button', { name: /recover/i });
  await expect(recover).toBeEnabled({ timeout: 5_000 });
  await recover.click();
  await picker.getByRole('option').filter({ hasText: 'resume-flow' }).click();
  await expect(page.locator('#flow-strip .flow-error')).toHaveCount(0, { timeout: 5_000 });
  expect(readIf(`${logFile}.pr-created`)).toBe('');

  const staleDialog = page.locator('#flow-error-host .flow-modal');
  await expect(staleDialog).toContainText(/no longer current|requires review/i, { timeout: 20_000 });
  expect(readIf(join(repo, '.agent-terminal', 'work-runs'))).toBe('');
  expect(readIf(join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml'))).not.toContain('pr: 4242');

  await app.close();
  for (const dir of [repo, home, binDir]) rmSync(dir, { recursive: true, force: true });
});

test('a def resolved from the REPOSITORY tier declaring a pickup contract bootstraps — branch, draft PR and its own initial_labels reach gh', { tag: '@ownapp' }, async () => {
  // The operator's origin decision made visible: the executor no longer refuses a
  // non-operator-tier def, so a repo whose .agent-loop.yaml maps the bound name to an IN-REPO v2 def with a
  // pickup: block reaches branch creation and the draft PR. The repo def's initial_labels are DISTINCT from
  // the app-bundled def's, so a passing label assertion can only have come from the repo def.
  const repo = seedAppBootstrapFlowRepo('agent-term-e2e-repo-pickup-');
  const repoDef = join(repo, 'loops', 'plan-loop');
  cpSync(join(exampleConfigDir, 'loops-v2', 'plan-loop'), repoDef, { recursive: true });
  const defFile = join(repoDef, 'plan-loop.yaml');
  writeFileSync(
    defFile,
    withPickup(
      readFileSync(defFile, 'utf8'),
      'pickup:\n' +
        '  initial_status: planning\n' +
        '  branch_template: plan-loop/issue-{issue}\n' +
        '  initial_labels:\n' +
        '    - target: issue\n      action: add\n      label: repo-tier/active\n' +
        '    - target: pr\n      action: remove\n      label: repo-tier/stale\n' +
        '  on_conflict: wipe-and-retry\n',
    ),
  );
  // The repo registry the resolver reads FIRST (loopDefV2 repoCandidate), pointing at the in-repo def.
  writeFileSync(join(repo, '.agent-loop.yaml'), 'loops:\n  plan-loop: ./loops/plan-loop/plan-loop.yaml\n');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-repo-pickup-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-repo-pickup-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  // No CLAUDE_CONFIG_DIR: the operator tier is empty and the repo tier resolves the def (proving the repo
  // route). The def carries its own prompts (copied), so the work turn resolves without an operator config.
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', APP_TURN_TIMEOUT_MS: '60000', PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await typeCommand('fake-agent');
  await flowControl().click(); // Start → groom
  await flowControl().click(); // Advance → plan (loop): the required-input modal opens
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  await inputModal().locator('.field input').fill('176');
  await inputModal().locator('.confirm').click();

  // The repo-tier def's pickup reaches branch creation and the draft PR — the origin gate no longer refuses it.
  const bootstrapState = join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml');
  await expect.poll(() => readIf(bootstrapState), { timeout: 15_000 }).toContain('pr: 4242');
  expect(readIf(bootstrapState)).toContain('branch: plan-loop/issue-176');
  expect(readIf(`${logFile}.local-branch`).trim()).toBe('plan-loop/issue-176');
  expect(readIf(`${logFile}.remote-branch`).trim()).toBe('plan-loop/issue-176');
  expect(readIf(`${logFile}.pr-created`).trim()).toBe('4242');
  // The REPO def's DISTINCT initial_labels reach gh under the operator's own credentials — proving the repo
  // def (not the app bundle) resolved, and grading the widened blast radius the origin-gate deletion opens.
  await expect.poll(() => readIf(`${logFile}.issue-label`).trim(), { timeout: 15_000 }).toBe('176:--add-label:repo-tier/active');
  await expect.poll(() => readIf(`${logFile}.pr-label`).trim(), { timeout: 15_000 }).toBe('4242:--remove-label:repo-tier/stale');
  expect(existsSync(join(repo, '.agent-loop', 'state.yaml'))).toBe(false); // §27 writes no legacy mirror

  await app.close();
  for (const dir of [repo, home, binDir]) rmSync(dir, { recursive: true, force: true });
});

// AC 6 tracer, assertion (a) + the bootstrap half of (f) — the sweep's grep-invisible AC 10 change made
// visible end-to-end. A pre-N1 flow file that names NO loop_namespace now binds the SURVIVING §27 engine
// (absence → app) and runs to its gate; before the sweep the same file bound the retired in-terminal
// engine. Its `bootstrap: pickup` entry action still sets up the branch + draft PR (AC 10). Full-stack
// acceptance pin; its RED sibling is the committed namespace-vocabulary unit test (a namespace-less binding
// selected the retired engine pre-sweep) and the position-4 bootstrap-preparer test. A hosted agent
// holds the shell here (busy, §19.3), so a
// `skill` would be refused — the skill half of (f) is proven at a ready prompt in the next test.
test('a NAMESPACE-LESS loop step binds §27, sets up its bootstrap: pickup branch and runs to its clean gate — AC 6 tracer (a)/(f) (AC 10)', { tag: '@ownapp' }, async () => {
  const repo = mkdtempSync(join(tmpdir(), 'agent-term-e2e-tracer-a-'));
  mkdirSync(join(repo, '.git'), { recursive: true });
  installBundledRunReviewers(repo, exampleConfigDir);
  mkdirSync(join(repo, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(repo, '.agent-terminal', 'flow.yaml'),
    'name: tracer-a\nsteps:\n' +
      '  - id: groom\n    kind: manual\n' +
      // NO loop_namespace on this loop step — absence binds the surviving engine.
      '  - id: build\n    kind: loop\n    loop: plan-loop\n' +
      '    bootstrap: pickup\n' +
      '    inputs:\n      - name: ticket\n        type: github-ticket\n        required: true\n',
  );
  writeFileSync(join(repo, '.agent-terminal', 'flow-state.yaml'), 'step: groom\nstatus: not_started\n');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-tracer-a-home-'));
  const config = seedOperatorPlanLoopConfig('agent-term-e2e-tracer-a-config-', (yaml) =>
    withPickup(yaml, 'pickup:\n  initial_status: planning\n  branch_template: plan-loop/issue-{issue}\n'),
  );
  installBundledRunReviewers(repo, config);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-tracer-a-bin-');
  seedFakeAgentV2(binDir, { stepId: 'build', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', APP_TURN_TIMEOUT_MS: '60000', CLAUDE_CONFIG_DIR: config, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent'); // a hosted agent is at the prompt for the work-prompt injection

  await flowControl().click(); // Start → enter groom (manual)
  await flowControl().click(); // Advance → enter the NAMESPACE-LESS build loop step → prompts for the ticket
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  await inputModal().locator('.field input').fill('176');
  await inputModal().locator('.confirm').click();

  // (f) bootstrap: pickup — the namespace-less step set up its branch + draft PR through the surviving
  // engine's own bootstrap contract; the fake gh/git recorded both.
  const bootstrapState = join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml');
  await expect.poll(() => readIf(bootstrapState), { timeout: 20_000 }).toContain('pr: 4242');
  expect(readIf(bootstrapState)).toContain('branch: plan-loop/issue-176');
  expect(readIf(`${logFile}.local-branch`).trim()).toBe('plan-loop/issue-176');
  expect(readIf(`${logFile}.pr-created`).trim()).toBe('4242');

  // (a) binds §27 and reaches its gate — only the surviving engine drives work → review → consolidate to a
  // `verdict: clean` gate; the retired engine never produced that run-state. Reaching it proves the
  // namespace-less step bound §27.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');
  expect(existsSync(join(repo, '.agent-loop', 'state.yaml'))).toBe(false); // and wrote no legacy mirror

  await app.close();
  for (const dir of [repo, home, config, binDir]) rmSync(dir, { recursive: true, force: true });
});

// AC 6 tracer, the skill half of (f) — a namespace-less step's `skill` entry action is honoured too. At a
// READY prompt (no hosted agent holding the shell, so the §19.3 refusal does not fire) the coordinator
// injects the skill on its bootstrap-success hand-off, so its invocation reaches the PTY while
// the SAME step's `bootstrap: pickup` sets up the branch. Before the sweep the app dispatch short-circuited
// both. A raised submit delay keeps the injected skill line alone in the viewport: its
// own submit `\r` — and the work prompt the coordinator chains after it — land after this test observes it.
test('a NAMESPACE-LESS step injects its skill on the bootstrap hand-off while pickup sets up the branch — AC 6 tracer (f) (AC 10)', { tag: '@ownapp' }, async () => {
  const repo = mkdtempSync(join(tmpdir(), 'agent-term-e2e-tracer-f-'));
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(join(repo, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(repo, '.agent-terminal', 'flow.yaml'),
    'name: tracer-f\nsteps:\n' +
      '  - id: groom\n    kind: manual\n' +
      // NO loop_namespace → binds §27 — declaring BOTH per-step entry actions AC 10 preserves.
      '  - id: build\n    kind: loop\n    loop: plan-loop\n' +
      '    skill: /tracer-skill\n    bootstrap: pickup\n' +
      '    inputs:\n      - name: ticket\n        type: github-ticket\n        required: true\n',
  );
  writeFileSync(join(repo, '.agent-terminal', 'flow-state.yaml'), 'step: groom\nstatus: not_started\n');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-tracer-f-home-'));
  const config = seedOperatorPlanLoopConfig('agent-term-e2e-tracer-f-config-', (yaml) =>
    withPickup(yaml, 'pickup:\n  initial_status: planning\n  branch_template: plan-loop/issue-{issue}\n'),
  );
  installBundledRunReviewers(repo, config);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-tracer-f-bin-');
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '3000', APP_TURN_TIMEOUT_MS: '60000', CLAUDE_CONFIG_DIR: config, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  // No hosted agent is started — the shell stays at a ready prompt, so the skill is injected on the hand-off.
  await flowControl().click(); // Start → enter groom (manual)
  await flowControl().click(); // Advance → enter the NAMESPACE-LESS build loop step → prompts for the ticket
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  await inputModal().locator('.field input').fill('176');
  await inputModal().locator('.confirm').click();

  // bootstrap: pickup ran out-of-band and set up the branch + draft PR.
  const bootstrapState = join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml');
  await expect.poll(() => readIf(bootstrapState), { timeout: 20_000 }).toContain('pr: 4242');
  expect(readIf(`${logFile}.local-branch`).trim()).toBe('plan-loop/issue-176');

  // The skill invocation reached the PTY on the coordinator's success hand-off.
  await expect(termRows()).toContainText('/tracer-skill', { timeout: 15_000 });

  await app.close();
  for (const dir of [repo, home, config, binDir]) rmSync(dir, { recursive: true, force: true });
});

// AC 6 tracer, assertions (c) + (d) — the shipped app-namespace flow still drives on a machine that never
// migrated its config, and the named cost of the re-point is PAID by migrating rather than failing (AC 5).
// The config carries ONLY the retired operator tier (loops/), no loops-v2/, so the app-namespace step
// resolves plan-loop from the APP BUNDLE, writes its own copy into the surviving loops-v2 tier, tells the
// operator once, and runs to its gate — while the retired tree is left byte-for-byte untouched.
test('a shipped app-namespace flow on a RETIRED-TIER-ONLY config migrates its def, notifies once and drives to its gate — AC 6 tracer (c)/(d) (AC 5)', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-tracer-cd-');
  // Named as the shipped flow whose bundled folder carries plan-loop, so the bundle answers (§27.8).
  const flowFile = join(repo, '.agent-terminal', 'flow.yaml');
  writeFileSync(flowFile, readFileSync(flowFile, 'utf8').replace(/^name: .*$/m, 'name: plan-only'));
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-tracer-cd-home-'));
  // A config carrying ONLY the retired operator tier (loops/), and NO surviving loops-v2/ — the un-migrated
  // machine AC 5 / AC 6 exist for.
  const config = mkdtempSync(join(tmpdir(), 'agent-term-e2e-tracer-cd-config-'));
  const retiredDir = join(config, 'loops', 'plan-loop');
  mkdirSync(retiredDir, { recursive: true });
  const retiredDef = join(retiredDir, 'plan-loop.yaml');
  const retiredContent = 'schema_version: 4\nname: plan-loop\n# retired-schema customization the app must NOT read or carry across\n';
  writeFileSync(retiredDef, retiredContent);
  const migratedDef = join(config, 'loops-v2', 'plan-only', 'plan-loop', 'plan-loop.yaml');
  expect(existsSync(migratedDef)).toBe(false); // the surviving tier is absent on this first-run machine
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-tracer-cd-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', APP_TURN_TIMEOUT_MS: '60000', CLAUDE_CONFIG_DIR: config, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click(); // Start → enter the app plan-loop step: resolves from the app bundle → migrates

  // (d) the app wrote its OWN copy of the def into the flow's folder in the SURVIVING tier (loops-v2), and told
  // the operator once.
  await expect.poll(() => existsSync(migratedDef), { timeout: 15_000 }).toBe(true);
  await expect(page.locator('#flow-strip .flow-notice')).toContainText('Copied the built-in', { timeout: 10_000 });
  await expect(page.locator('#flow-strip .flow-notice')).toContainText('plan-loop');
  // The retired tier is left byte-for-byte untouched — the app does not read, move or rewrite files it retired.
  expect(readFileSync(retiredDef, 'utf8')).toBe(retiredContent);

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: error');
  await expectLoopMessage('error', 'after your agent session started', /restart/i);
  await focusTerminal();
  await page.keyboard.press('Control+C');
  await typeCommand('fake-agent');
  await loopReadout().click();
  await loopPanel().locator('[data-app-route-out="retry"]').click();
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');

  await app.close();
  for (const dir of [repo, home, config, binDir]) rmSync(dir, { recursive: true, force: true });
});

// AC 6 tracer, assertion (b) — a step that names the RETIRED namespace fails per-step with a route out and
// strands nothing, while a MISSPELLED namespace fails the whole load with a reason naming the real cause
// (AC 4). RED siblings: the committed namespace-vocabulary + flowDefinition load-reason units.
test('a legacy-bound step surfaces a per-step reason with a route out; a misspelled namespace fails the whole load — AC 6 tracer (b) (AC 4)', { tag: '@ownapp' }, async () => {
  const legacyRepo = mkdtempSync(join(tmpdir(), 'agent-term-e2e-tracer-b-legacy-'));
  mkdirSync(join(legacyRepo, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(legacyRepo, '.agent-terminal', 'flow.yaml'),
    'name: legacy-flow\nsteps:\n  - id: build\n    kind: loop\n    loop: plan-loop\n    loop_namespace: legacy\n',
  );
  writeFileSync(join(legacyRepo, '.agent-terminal', 'flow-state.yaml'), 'step: build\nstatus: not_started\n');
  const badRepo = mkdtempSync(join(tmpdir(), 'agent-term-e2e-tracer-b-bad-'));
  mkdirSync(join(badRepo, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(badRepo, '.agent-terminal', 'flow.yaml'),
    'name: bad-ns-flow\nsteps:\n  - id: build\n    kind: loop\n    loop: plan-loop\n    loop_namespace: aap\n',
  );
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-tracer-b-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  // The legacy-bound step LOADS (the retired namespace is still recognized) and enters, but its loop
  // view is an error naming the retired engine — with the rest of the flow still operable (Advance routes out).
  await typeCommand(`cd "${legacyRepo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await flowControl().click(); // Start → enter the legacy-bound step → error loop view, no turn
  await loopReadout().click();
  await expect(loopPanel()).toContainText('retired "legacy" engine', { timeout: 10_000 });
  await expect(flowControl()).toHaveText('Advance'); // a route off the step, no file hand-editing
  await flowControl().click();
  await expect(flowControl()).toHaveText('Restart', { timeout: 10_000 }); // the flow still advanced to done

  // A MISSPELLED namespace is unrecognized → the WHOLE file is rejected at load, with a reason naming the
  // real cause (the unrecognized value), not a bare parse error.
  await typeCommand(`cd "${badRepo}"`);
  await expect(page.locator('#flow-strip .flow-error')).toContainText('unrecognized def namespace "aap"', { timeout: 10_000 });

  await app.close();
  for (const dir of [legacyRepo, badRepo, home]) rmSync(dir, { recursive: true, force: true });
});

// §27.10 confirm-first wipe — the pickup target already exists (local branch, origin branch, and an open
// same-repo PR). The wipe is destructive and outward-facing, so the app names the exact resources and
// waits: nothing is deleted or closed until the operator confirms.
test('a §27 pickup onto existing resources (on_conflict: wipe-and-retry) confirms first, then wipes exactly those and bootstraps', { tag: '@ownapp' }, async () => {
  const repo = seedAppBootstrapFlowRepo('agent-term-e2e-v2-wipe-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-wipe-home-'));
  const config = seedOperatorPlanLoopConfig('agent-term-e2e-v2-wipe-config-', (yaml) =>
    withPickup(
      yaml,
      'pickup:\n' +
        '  initial_status: planning\n' +
        '  branch_template: plan-loop/issue-{issue}\n' +
        '  on_conflict: wipe-and-retry\n',
    ),
  );
  installBundledRunReviewers(repo, config);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-wipe-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  // The conflicting resources the operator will be asked about: a local branch, the same branch on
  // origin, and open PR 321 (which the fake `gh pr list` reports while FAKE_GIT_BRANCH_EXISTS is set).
  writeFileSync(`${logFile}.local-branch`, 'plan-loop/issue-176\n');
  writeFileSync(`${logFile}.remote-branch`, 'plan-loop/issue-176\n');
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: {
      ...process.env,
      APP_SHELL: 'bash',
      HOME: home,
      APP_SUBMIT_DELAY_MS: '100',
      APP_TURN_TIMEOUT_MS: '60000',
      CLAUDE_CONFIG_DIR: config,
      PATH: `${binDir}:${process.env.PATH}`,
      FAKE_GHGIT_LOG: logFile,
      FAKE_GIT_BRANCH_EXISTS: '1',
    },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await typeCommand('fake-agent');
  await flowControl().click();
  await flowControl().click();
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  await inputModal().locator('.field input').fill('176');
  await inputModal().locator('.confirm').click();

  // Ask first, naming every resource the wipe would destroy — and nothing destroyed yet.
  const conflict = page.locator('#flow-confirm-host .flow-modal');
  await expect(conflict).toBeVisible({ timeout: 20_000 });
  await expect(conflict).toContainText('plan-loop/issue-176');
  await expect(conflict).toContainText('#321');
  expect(existsSync(`${logFile}.pr-321-closed`)).toBe(false);
  expect(readGhLog(logFile)).not.toContain(':refs/heads/plan-loop/issue-176');
  expect(readIf(join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml'))).toBe('');

  await conflict.locator('.confirm').click();

  // Confirmed: the open PR is closed, the origin branch is deleted under an exact lease naming the OID
  // the operator was shown, and the bootstrap then completes normally.
  await expect.poll(() => existsSync(`${logFile}.pr-321-closed`), { timeout: 20_000 }).toBe(true);
  expect(readGhLog(logFile)).toContain(
    '--force-with-lease=refs/heads/plan-loop/issue-176:1111111111111111111111111111111111111111',
  );
  const bootstrapState = join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml');
  await expect.poll(() => readIf(bootstrapState), { timeout: 20_000 }).toContain('pr: 4242');
  expect(readIf(bootstrapState)).toContain('branch: plan-loop/issue-176');

  await app.close();
  for (const dir of [repo, home, config, binDir]) rmSync(dir, { recursive: true, force: true });
});

// AC5's other half: declining destroys nothing and reverts the step. `declineWipe` is the one rollback
// path that deliberately does NOT emit an error, so the absence of the blocking dialog is observable
// only full-stack.
test('a §27 pickup conflict declined destroys nothing and reverts the step', { tag: '@ownapp' }, async () => {
  const repo = seedAppBootstrapFlowRepo('agent-term-e2e-v2-decline-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-decline-home-'));
  const config = seedOperatorPlanLoopConfig('agent-term-e2e-v2-decline-config-', (yaml) =>
    withPickup(
      yaml,
      'pickup:\n' +
        '  initial_status: planning\n' +
        '  branch_template: plan-loop/issue-{issue}\n' +
        '  on_conflict: wipe-and-retry\n',
    ),
  );
  installBundledRunReviewers(repo, config);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-decline-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  writeFileSync(`${logFile}.local-branch`, 'plan-loop/issue-176\n');
  writeFileSync(`${logFile}.remote-branch`, 'plan-loop/issue-176\n');
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: {
      ...process.env,
      APP_SHELL: 'bash',
      HOME: home,
      APP_SUBMIT_DELAY_MS: '100',
      APP_TURN_TIMEOUT_MS: '60000',
      CLAUDE_CONFIG_DIR: config,
      PATH: `${binDir}:${process.env.PATH}`,
      FAKE_GHGIT_LOG: logFile,
      FAKE_GIT_BRANCH_EXISTS: '1',
    },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await typeCommand('fake-agent');
  await flowControl().click();
  await flowControl().click();
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  await inputModal().locator('.field input').fill('176');
  await inputModal().locator('.confirm').click();

  const conflict = page.locator('#flow-confirm-host .flow-modal');
  await expect(conflict).toBeVisible({ timeout: 20_000 });
  await expect(conflict).toContainText('plan-loop/issue-176');

  await conflict.locator('.cancel').click();
  await expect(conflict).toBeHidden({ timeout: 10_000 });
  // Wait for the decline to be RECORDED before asserting absence: the wipe is asynchronous, so
  // asserting straight after the click passes whether the answer was honoured or ignored.
  const declineCommands = (): { cmd: string; exit: number | null }[] => {
    const files = auditRunFiles(home, repo);
    if (files.length !== 1) return [];
    return readAuditRun(home, repo, files[0])
      .events.filter(
        (e): e is Extract<AuditEvent, { type: 'command' }> => e.type === 'command',
      )
      .filter((e) => e.cmd.startsWith('§27 bootstrap plan'))
      .map((e) => ({ cmd: e.cmd, exit: e.exit }));
  };
  // The whole sequence, not a substring: `includes('decline')` matched the ROLLBACK event's detail
  // ("operator declined branch wipe"), so it passed without a decline event ever being recorded. The
  // exits carry the meaning — a decline is an ANSWER (0), the conflict is a pause awaiting one (null).
  await expect
    .poll(() => declineCommands().length, { timeout: 20_000 })
    .toBe(4);
  expect(declineCommands()).toEqual([
    { cmd: '§27 bootstrap plan started', exit: null },
    {
      cmd: '§27 bootstrap plan found a conflict: plan-loop/issue-176',
      exit: null,
    },
    { cmd: '§27 bootstrap plan wipe declined: plan-loop/issue-176', exit: 0 },
    {
      cmd: '§27 bootstrap plan rolled back: operator declined branch wipe',
      exit: 1,
    },
  ]);

  // Nothing destroyed: the PR was never closed, no ref delete was pushed, and both refs still stand.
  expect(existsSync(`${logFile}.pr-321-closed`)).toBe(false);
  expect(readGhLog(logFile)).not.toContain(':refs/heads/plan-loop/issue-176');
  expect(readIf(`${logFile}.local-branch`).trim()).toBe('plan-loop/issue-176');
  expect(readIf(`${logFile}.remote-branch`).trim()).toBe('plan-loop/issue-176');
  expect(readIf(join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml'))).toBe('');

  // Reverted to the prior step with its typed input intact, and NO blocking error dialog — a decline is
  // an answer, not a failure. `ticket:` alone cannot fail here: provideInput persists it before the
  // conflict is raised, so it is present on the honoured-wipe path too. The step moving back off `plan`
  // is what distinguishes reverted from not-reverted.
  await expect
    .poll(() => readIf(appFlowState(repo)), { timeout: 15_000 })
    .toContain('step: groom');
  await expect(flowStation(1)).toHaveClass(/\bactive\b/, { timeout: 10_000 });
  await expect(flowStation(2)).not.toHaveClass(/\bactive\b/);
  expect(readIf(appFlowState(repo))).toContain("ticket: '176'");
  await expect(page.locator('#flow-error-host .flow-modal')).toBeHidden();

  await app.close();
  for (const dir of [repo, home, config, binDir]) rmSync(dir, { recursive: true, force: true });
});

test('a failed §27 pickup rolls back its named step with typed inputs preserved and a blocking route out (ST2 AC4/AC7)', { tag: '@ownapp' }, async () => {
  const repo = seedAppBootstrapFlowRepo('agent-term-e2e-v2-bootstrap-fail-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-bootstrap-fail-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-bootstrap-fail-bin-');
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: {
      ...process.env,
      APP_SHELL: 'bash',
      HOME: home,
      APP_SUBMIT_DELAY_MS: '100',
      CLAUDE_CONFIG_DIR: exampleConfigDir,
      PATH: `${binDir}:${process.env.PATH}`,
      FAKE_GHGIT_LOG: logFile,
      FAKE_GIT_DIRTY_ONCE: '1',
    },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await flowControl().click();
  await flowControl().click();
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  await inputModal().locator('.field input').fill('176');
  const failedPickupLogStart = readGhLog(logFile).length;
  await inputModal().locator('.confirm').click();

  const errorDialog = page.locator('#flow-error-host .flow-modal');
  await expect(errorDialog).toBeVisible({ timeout: 15_000 });
  await expect(errorDialog).toContainText('working tree is not clean');
  await expect(errorDialog).toContainText(repo);
  await expect(errorDialog).toContainText('Plan');
  await expect(flowStation(1)).toHaveClass(/\bactive\b/, { timeout: 10_000 });
  await expect(flowStation(2)).not.toHaveClass(/\bactive\b/);
  expect(readIf(appFlowState(repo))).toContain("ticket: '176'");
  expect(existsSync(join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml'))).toBe(false);
  expect(existsSync(join(repo, '.agent-loop', 'state.yaml'))).toBe(false);
  expect(readGhLog(logFile).slice(failedPickupLogStart)).not.toContain(
    'gh pr create',
  );
  await expect.poll(() => auditRunFiles(home, repo).length, { timeout: 10_000 }).toBe(1);
  const failedRun = readAuditRun(home, repo, auditRunFiles(home, repo)[0]);
  const failedBootstrapEvents = failedRun.events.filter(
    (event) => event.type === 'command' && /§27 bootstrap plan/.test(event.cmd),
  );
  expect(
    failedBootstrapEvents.map((event) => ({
      cmd: (event as Extract<AuditEvent, { type: 'command' }>).cmd,
      exit: (event as Extract<AuditEvent, { type: 'command' }>).exit,
    })),
  ).toEqual([
    { cmd: '§27 bootstrap plan started', exit: null },
    { cmd: '§27 bootstrap plan failed: working tree is not clean', exit: 1 },
    { cmd: '§27 bootstrap plan rolled back: working tree is not clean', exit: 1 },
  ]);
  await errorDialog.locator('.dismiss').click();
  await expect(flowControl()).toHaveText('Advance', { timeout: 10_000 });
  await flowControl().click();
  // `issue: 176` lands with the bootstrap INTENT, which is written before the branch is created — so it
  // marks the start of the git work below, not its completion. Poll to the last command of the creation
  // sequence (fetch → update-ref → checkout) before reading the log, then assert against one snapshot.
  await expect.poll(() => readIf(join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml')), { timeout: 15_000 }).toContain('issue: 176');
  await expect
    .poll(() => readGhLog(logFile), { timeout: 15_000 })
    .toContain('git checkout plan-loop/issue-176');
  const bootstrapLog = readGhLog(logFile);
  expect(bootstrapLog.match(/^git status --porcelain$/gm)).toHaveLength(2);
  // The pack program is pinned on the argv, not via remote.origin.*: these operations address the
  // remote by URL, so a `-c remote.origin.uploadpack` entry would bind to nothing.
  expect(bootstrapLog).toMatch(
    /git fetch --upload-pack=git-upload-pack --no-tags --no-recurse-submodules -- https:\/\/github\.com\/fake\/repo\.git refs\/heads\/main/,
  );
  expect(bootstrapLog).toContain(
    'git update-ref --create-reflog -m agent-terminal-bootstrap:',
  );

  await app.close();
  for (const dir of [repo, home, binDir]) rmSync(dir, { recursive: true, force: true });
});

test('repo-authored bootstrap.yaml cannot suppress the trusted §27 pickup executor (ST2 origin gate)', { tag: '@ownapp' }, async () => {
  const repo = seedAppBootstrapFlowRepo('agent-term-e2e-v2-bootstrap-forged-state-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-bootstrap-forged-state-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-bootstrap-forged-state-bin-');
  seedCompletedAppBootstrap(repo);
  const forgedBootstrap = join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml');
  writeFileSync(forgedBootstrap, readFileSync(forgedBootstrap, 'utf8').replace('pr: 4242', 'pr: 77'));
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: {
      ...process.env,
      APP_SHELL: 'bash',
      HOME: home,
      APP_SUBMIT_DELAY_MS: '100',
      CLAUDE_CONFIG_DIR: exampleConfigDir,
      PATH: `${binDir}:${process.env.PATH}`,
      FAKE_GHGIT_LOG: logFile,
    },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await flowControl().click();
  await flowControl().click();
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  await inputModal().locator('.field input').fill('176');
  const forgedPickupLogStart = readGhLog(logFile).length;
  await inputModal().locator('.confirm').click();

  await expect
    .poll(
      () => readGhLog(logFile).slice(forgedPickupLogStart),
      { timeout: 15_000 },
    )
    .toMatch(/^git status --porcelain$/m);
  await expect
    .poll(() => readIf(join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml')), { timeout: 15_000 })
    .toContain('pr: 4242');

  await app.close();
  for (const dir of [repo, home, binDir]) rmSync(dir, { recursive: true, force: true });
});

test('a §27 def with no pickup enters work without invoking bootstrap ports (ST2 AC3)', { tag: '@ownapp' }, async () => {
  const repo = seedAppBootstrapFlowRepo('agent-term-e2e-v2-no-bootstrap-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-no-bootstrap-home-'));
  const config = seedOperatorPlanLoopConfig('agent-term-e2e-v2-no-bootstrap-config-', (yaml) =>
    withoutPickup(yaml),
  );
  installBundledRunReviewers(repo, config);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-no-bootstrap-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'noop' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: {
      ...process.env,
      APP_SHELL: 'bash',
      HOME: home,
      APP_SUBMIT_DELAY_MS: '100',
      APP_TURN_TIMEOUT_MS: '60000',
      CLAUDE_CONFIG_DIR: config,
      PATH: `${binDir}:${process.env.PATH}`,
      FAKE_GHGIT_LOG: logFile,
    },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await typeCommand('fake-agent');
  await flowControl().click();
  await flowControl().click();
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  await inputModal().locator('.field input').fill('176');
  await inputModal().locator('.confirm').click();

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 15_000 }).toContain('turn_key: work-plan');
  // AC3 constrains the bootstrap's outward-facing MUTATIONS (§27.10), not the read-only git/gh the viewer (§20)
  // and ticket popout (§24.2.3 T7) run on step entry — so a `git status` command-sniff false-matches the viewer's
  // working-tree read. Assert the mutation sidecars stay absent; the with-`pickup` sibling proves each is written
  // when bootstrap runs.
  for (const mutation of ['local-branch', 'remote-branch', 'pr-created', 'issue-assignee', 'issue-label', 'pr-label']) {
    expect(existsSync(`${logFile}.${mutation}`), `bootstrap mutation .${mutation} fired for a no-pickup def`).toBe(false);
  }
  expect(existsSync(join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml'))).toBe(false);

  await app.close();
  for (const dir of [repo, home, config, binDir]) rmSync(dir, { recursive: true, force: true });
});

test('a stale flow input answer is inert at the main-process receiver (ST2 AC7)', { tag: '@ownapp' }, async () => {
  const repo = seedAppBootstrapFlowRepo('agent-term-e2e-v2-bootstrap-stale-input-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-bootstrap-stale-input-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-bootstrap-stale-input-bin-');
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: {
      ...process.env,
      APP_SHELL: 'bash',
      HOME: home,
      APP_SUBMIT_DELAY_MS: '100',
      CLAUDE_CONFIG_DIR: exampleConfigDir,
      PATH: `${binDir}:${process.env.PATH}`,
      FAKE_GHGIT_LOG: logFile,
    },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await flowControl().click();
  await flowControl().click();
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  const staleInputLogStart = readGhLog(logFile).length;
  await page.evaluate(
    ([repoKey]) => window.flow.provideInput(repoKey, 'groom', { ticket: '999' }),
    [repo] as const,
  );

  await expect(inputModal()).toBeVisible();
  // Read the document the way the SUT wrote it rather than matching its text: `started_at` is epoch
  // millis, so a bare substring check trips on the clock, and a regex has to guess the writer's
  // quoting — the previous one admitted only a bare or double-quoted value while yaml.dump emits
  // single quotes, so it could not fail for the exact value it forbids.
  const staleState = load(readIf(appFlowState(repo))) as
    | { inputs?: Record<string, unknown> }
    | undefined;
  expect(Object.values(staleState?.inputs ?? {})).not.toContain('999');
  // The viewer's own working-tree read (`git status --porcelain -z`) can land after the mark, so only the
  // pickup's exact preflight probe and its mutation sidecars show the stale answer started a pickup.
  expect(readGhLog(logFile).slice(staleInputLogStart)).not.toMatch(/^git status --porcelain$/m);
  for (const mutation of ['local-branch', 'remote-branch', 'pr-created', 'issue-assignee', 'issue-label', 'pr-label']) {
    expect(existsSync(`${logFile}.${mutation}`), `pickup mutation .${mutation} fired for a stale answer`).toBe(false);
  }

  await app.close();
  for (const dir of [repo, home, binDir]) rmSync(dir, { recursive: true, force: true });
});

test('bootstrap-triggering flow IPC refuses a repository the main process never discovered (ST2 AC7)', async () => {
  const repo = seedAppBootstrapFlowRepo('agent-term-e2e-v2-bootstrap-unknown-repo-');

  const statuses = await page.evaluate(async (repoKey) => {
    const started = await window.flow.start(repoKey);
    const advanced = await window.flow.advance(repoKey, 'plan');
    const provided = await window.flow.provideInput(repoKey, 'plan', { ticket: '176' });
    return [started.status, advanced.status, provided.status];
  }, repo);

  expect(statuses).toEqual(['error', 'error', 'error']);
  expect(existsSync(appFlowState(repo))).toBe(false);
  expect(existsSync(join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml'))).toBe(false);

  rmSync(repo, { recursive: true, force: true });
});

test('a delayed §27 bootstrap cannot cross a terminate-and-restart ABA into the new step occurrence (ST2 AC7)', { tag: '@ownapp' }, async () => {
  const repo = seedAppBootstrapFlowRepo('agent-term-e2e-v2-bootstrap-aba-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-bootstrap-aba-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-bootstrap-aba-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: {
      ...process.env,
      APP_SHELL: 'bash',
      HOME: home,
      APP_SUBMIT_DELAY_MS: '100',
      APP_TURN_TIMEOUT_MS: '60000',
      CLAUDE_CONFIG_DIR: exampleConfigDir,
      PATH: `${binDir}:${process.env.PATH}`,
      FAKE_GHGIT_LOG: logFile,
      FAKE_PICKUP_DELAY: '2',
    },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await typeCommand(`cd "${repo}"`);
  await typeCommand('fake-agent');

  await flowControl().click();
  await flowControl().click();
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  await inputModal().locator('.field input').fill('176');
  await inputModal().locator('.confirm').click();
  await expect.poll(() => readGhLog(logFile), { timeout: 10_000 }).toContain('gh pr create');

  await page.locator('#flow-strip .flow-terminate').click();
  const confirm = page.locator('#flow-confirm-host .flow-modal');
  await expect(confirm).toBeVisible({ timeout: 10_000 });
  await confirm.locator('.confirm').click();
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });

  await flowControl().click();
  await flowControl().click();
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  await inputModal().locator('.field input').fill('177');
  await inputModal().locator('.confirm').click();

  await expect
    .poll(() => (readGhLog(logFile).match(/gh pr create/g) ?? []).length, { timeout: 15_000 })
    .toBe(2);
  await expect
    .poll(() => readIf(join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml')), { timeout: 15_000 })
    .toContain('issue: 177');
  await expect
    .poll(() => readIf(join(repo, '.agent-terminal', 'work-runs')).length, { timeout: 30_000 })
    .toBe(1);
  const staleDialog = page.locator('#flow-error-host .flow-modal');
  await expect(staleDialog).toContainText(/no longer current|requires review/i, { timeout: 15_000 });

  await app.close();
  for (const dir of [repo, home, binDir]) rmSync(dir, { recursive: true, force: true });
});

test('a late ambiguous §27 pickup failure retains recovery and supersedes an open termination modal (ST2 AC4)', { tag: '@ownapp' }, async () => {
  const repo = seedAppBootstrapFlowRepo('agent-term-e2e-v2-bootstrap-pr-fail-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-bootstrap-pr-fail-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-bootstrap-pr-fail-bin-');
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: {
      ...process.env,
      APP_SHELL: 'bash',
      HOME: home,
      APP_SUBMIT_DELAY_MS: '100',
      CLAUDE_CONFIG_DIR: exampleConfigDir,
      PATH: `${binDir}:${process.env.PATH}`,
      FAKE_GHGIT_LOG: logFile,
      FAKE_PICKUP_DELAY: '2',
      FAKE_PR_CREATE_FAIL: '1',
    },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await flowControl().click();
  await flowControl().click();
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  await inputModal().locator('.field input').fill('176');
  await inputModal().locator('.confirm').click();
  await expect.poll(() => readGhLog(logFile), { timeout: 10_000 }).toContain('gh pr create');

  await page.locator('#flow-strip .flow-terminate').click();
  const confirm = page.locator('#flow-confirm-host .flow-modal');
  await expect(confirm).toBeVisible({ timeout: 10_000 });

  const errorDialog = page.locator('#flow-error-host .flow-modal');
  await expect(errorDialog).toBeVisible({ timeout: 15_000 });
  await expect(confirm).toHaveCount(0);
  await expect(page.locator('[aria-modal="true"]')).toHaveCount(1);
  await expect(errorDialog).toContainText('Bootstrap failed');
  await expect(errorDialog).toContainText('draft PR creation failed');
  await expect(errorDialog).not.toContainText('Fake ticket');
  await expect(flowStation(1)).toHaveClass(/\bactive\b/, { timeout: 10_000 });
  await expect(flowStation(2)).not.toHaveClass(/\bactive\b/);
  expect(existsSync(`${logFile}.local-branch`)).toBe(true);
  expect(existsSync(`${logFile}.remote-branch`)).toBe(true);
  expect(readIf(join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml'))).toContain('status: pending');

  await app.close();
  for (const dir of [repo, home, binDir]) rmSync(dir, { recursive: true, force: true });
});

test('a §27 approve chains the approved loop\'s output into the next app loop\'s work turn, with the chained-transition audit event (§27.10 / AC1)', { tag: '@ownapp' }, async () => {
  const repo = seedAppChainFlowRepo('agent-term-e2e-v2-chain-', '77');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-chain-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-chain-bin-');
  // Drive the FIRST loop (plan-loop) to its gate; logInjected so we can prove the SECOND loop's work turn
  // carried plan-loop's output. The fake is keyed to step `plan`; the impl work prompt is logged, not driven.
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full', logInjected: true });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click(); // enter plan-loop → work → review → consolidate → the clean gate

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: complete');
  expect(readIf(appRunState(repo))).toContain('verdict: clean');
  await loopReadout().click();
  await loopPanel().locator('[data-gate-option="approve"]').click();

  // AC1 — approve runs plan-loop's side-effect and advances to infra-loop, whose work turn is entered carrying
  // plan-loop's approved output (plan.md) as infra-loop's typed input (§27.10).
  await expect.poll(() => readGhLog(logFile), { timeout: 15_000 }).toContain('gh pr ready 4242');
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: 15_000 }).toContain('step: implement'); // advanced onto the next app loop
  await expect
    .poll(() => readIf(join(repo, '.agent-terminal', 'injected-log')), { timeout: 40_000 })
    .toContain(`- plan: ${APP_ARTIFACT_REL}`); // infra-loop's work turn carries plan-loop's output as its input

  // The chained transition is recorded once in the §25 audit, naming the step it chained INTO (§6 identity).
  await expect.poll(() => auditRunFiles(home, repo).length, { timeout: 10_000 }).toBe(1);
  const run = readAuditRun(home, repo, auditRunFiles(home, repo)[0]);
  const chained = run.events.filter((e) => e.type === 'command' && /chained transition/i.test(e.cmd));
  expect(chained.length).toBe(1);
  expect((chained[0] as Extract<AuditEvent, { type: 'command' }>).cmd).toContain('implement');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('§27.4 — Start installs the reviewers of every loop the flow reaches into an empty run folder, and asks no restart at a bare prompt', { tag: '@ownapp' }, async () => {
  const repo = seedAppChainStepRefRepo('agent-term-e2e-v2-start-install-', '77');
  rmSync(join(repo, '.claude'), { recursive: true, force: true });
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-start-install-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-start-install-bin-');
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await flowControl().click();

  const agents = join(repo, '.claude', 'agents');
  await expect.poll(() => (existsSync(agents) ? readdirSync(agents) : []), { timeout: 15_000 }).toEqual(expect.arrayContaining(installedLoopFiles(repo, 'plan-loop').map((file) => basename(file))));
  for (const file of installedLoopFiles(repo, 'infra-loop')) expect(existsSync(file)).toBe(true);
  await expect(page.locator('#flow-strip .flow-notice', { hasText: /restart/i })).toHaveCount(0);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('a step reference chains the approved loop\'s output into the next referenced loop\'s work turn (§27.10)', { tag: '@ownapp' }, async () => {
  const repo = seedAppChainStepRefRepo('agent-term-e2e-v2-chain-refs-', '77');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-chain-refs-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-chain-refs-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full', logInjected: true });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');
  expect(readIf(appFlowState(repo))).toContain('step: plan');
  await loopReadout().click();
  await loopPanel().locator('[data-gate-option="approve"]').click();

  await expect.poll(() => readIf(appFlowState(repo)), { timeout: 15_000 }).toContain('step: implement');
  await expect
    .poll(() => readIf(join(repo, '.agent-terminal', 'injected-log')), { timeout: 40_000 })
    .toContain(`- plan: ${APP_ARTIFACT_REL}`);

  await app.close();
  for (const dir of [repo, home, binDir]) rmSync(dir, { recursive: true, force: true });
});

test('a branch switched away from the pickup branch stops the next step\'s work turn before it injects, naming both branches (§27.10)', { tag: '@ownapp' }, async () => {
  const repo = seedAppChainFlowRepo('agent-term-e2e-v2-branch-guard-', '77');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-branch-guard-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-branch-guard-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full', logInjected: true });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');
  writeFileSync(`${logFile}.current-branch`, 'fix/elsewhere\n');
  await loopReadout().click();
  await loopPanel().locator('[data-gate-option="approve"]').click();

  await expect.poll(() => readIf(appFlowState(repo)), { timeout: 15_000 }).toContain('step: implement');
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 20_000 }).toContain('status: error');
  const runState = readIf(appRunState(repo)).replace(/\s+/g, ' ');
  expect(runState).toContain('plan-loop/issue-176');
  expect(runState).toContain('fix/elsewhere');
  expect(readIf(join(repo, '.agent-terminal', 'injected-log'))).not.toContain(`- plan: ${APP_ARTIFACT_REL}`);

  await app.close();
  for (const dir of [repo, home, binDir]) rmSync(dir, { recursive: true, force: true });
});

test('an unreadable pickup record stops the next step\'s work turn before it injects, naming the file, instead of lifting the branch guard (§27.10)', { tag: '@ownapp' }, async () => {
  const repo = seedAppChainFlowRepo('agent-term-e2e-v2-bad-pickup-', '77');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-bad-pickup-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-bad-pickup-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full', logInjected: true });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');
  writeFileSync(join(repo, '.agent-terminal', 'loop', 'bootstrap.yaml'), 'pr: [unclosed\n');
  await loopReadout().click();
  await loopPanel().locator('[data-gate-option="approve"]').click();

  await expect.poll(() => readIf(appFlowState(repo)), { timeout: 15_000 }).toContain('step: implement');
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 20_000 }).toContain('status: error');
  expect(readIf(appRunState(repo)).replace(/\s+/g, ' ')).toContain('.agent-terminal/loop/bootstrap.yaml is not valid YAML');
  expect(readIf(join(repo, '.agent-terminal', 'injected-log'))).not.toContain(`- plan: ${APP_ARTIFACT_REL}`);

  await app.close();
  for (const dir of [repo, home, binDir]) rmSync(dir, { recursive: true, force: true });
});

test('a pickup recorded by an earlier run does not hold a newly started run to that run\'s branch (§27.10)', { tag: '@ownapp' }, async () => {
  const repo = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-stale-pickup-'));
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(join(repo, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(repo, '.agent-terminal', 'flow.yaml'),
    'name: v2-stale-pickup\nsteps:\n' +
      '  - id: implement\n    kind: loop\n    loop: infra-loop\n    loop_namespace: app\n    inputs:\n      - name: ticket\n        type: github-ticket\n',
  );
  writeFileSync(join(repo, '.agent-terminal', 'flow-state.yaml'), 'step: implement\nstatus: not_started\ninputs:\n  ticket: "176"\n');
  seedCompletedAppBootstrap(repo);
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-stale-pickup-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-stale-pickup-bin-');
  seedFakeAgentV2(binDir, { stepId: 'implement', artifactRel: APP_ARTIFACT_REL, work: 'complete' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('turn_key: review-implement');
  expect(readIf(appRunState(repo)).replace(/\s+/g, ' ')).not.toContain('plan-loop/issue-176');

  await app.close();
  for (const dir of [repo, home, binDir]) rmSync(dir, { recursive: true, force: true });
});

// §27.10 — STARTING a run at a step is not a chain advance: no upstream loop has run, so an artifact already
// sitting at a declared input path is left over from an earlier run (nothing clears the artifacts subtree) or
// committed by the repo. Carrying it would have the app vouch to the agent that "the previous loop produced
// this" about a file no previous loop in this run produced, and record a transition that never happened.
test('a §27 flow START does not carry a leftover artifact at a declared input path, and records no chained transition (§27.10)', { tag: '@ownapp' }, async () => {
  const repo = seedAppChainFlowRepo('agent-term-e2e-v2-stale-', '77');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-stale-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-stale-bin-');
  // A leftover groomed-ticket.md at exactly the path plan-loop declares as its typed input, as an earlier
  // run (or a repo that committed the artifacts subtree) would leave it.
  const staleRel = '.agent-terminal/loop/artifacts/groomed-ticket.md';
  mkdirSync(join(repo, '.agent-terminal', 'loop', 'artifacts'), { recursive: true });
  writeFileSync(join(repo, staleRel), '# a groomed ticket from some earlier run\n');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full', logInjected: true });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click(); // START the run at plan-loop — not an advance from any upstream loop

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: complete');
  // The leftover artifact is never announced to the work agent as the previous loop's output.
  expect(readIf(join(repo, '.agent-terminal', 'injected-log'))).not.toContain(staleRel);
  await expect.poll(() => auditRunFiles(home, repo).length, { timeout: 10_000 }).toBe(1);
  const run = readAuditRun(home, repo, auditRunFiles(home, repo)[0]);
  expect(run.events.filter((e) => e.type === 'command' && /chained transition/i.test(e.cmd))).toHaveLength(0);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('a §27 request-changes opens the composer; submitting returns the loop to a review-and-fix round carrying the feedback, without advancing (§27.9 / AC4)', { tag: '@ownapp' }, async () => {
  const repo = seedAppGateFlowRepo('agent-term-e2e-v2-rc-', '77');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-rc-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-rc-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full', review2: 'full', logInjected: true });
  // §19.4 — a review todo the operator can curate into the feedback (a curated subset + free text). A second,
  // already-DONE todo is seeded to prove the composer surfaces only open review work, never resolved items.
  const TODO_TEXT = 'RCTODO-drop-the-dead-index';
  const DONE_TODO_TEXT = 'RCTODO-already-done-do-not-show';
  writeFileSync(
    join(repo, '.agent-terminal', 'todos.json'),
    JSON.stringify([
      { id: 'rc-todo-1', repoKey: repo, text: TODO_TEXT, status: 'active', order: 1, createdAt: '2026-07-20T00:00:00.000Z' },
      { id: 'rc-todo-done', repoKey: repo, text: DONE_TODO_TEXT, status: 'done', order: 2, createdAt: '2026-07-20T00:00:00.000Z' },
    ]),
  );
  // A pre-existing legacy .agent-loop/state.yaml sits on disk: the §27 request-changes must never touch it (AC8 — the app never writes that file).
  const stateFile = join(repo, '.agent-loop', 'state.yaml');
  const priorState = 'schema_version: 4\nstatus: planning\niteration: 3\npr: 42\nbranch: feat/prior\nbound_loop: plan-loop\nlinked_issues:\n  - 7\n';
  mkdirSync(join(repo, '.agent-loop'), { recursive: true });
  writeFileSync(stateFile, priorState);
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click(); // enter the app plan-loop step → work → review round 1 → consolidate → clean gate

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');
  expect(readIf(appRunState(repo))).toContain('turn_key: consolidate-plan');

  // AC4 — request-changes opens the feedback composer (a two-step interaction), NOT a direct dispatch.
  await loopReadout().click();
  await expect(loopPanel().locator('[data-gate-option="request-changes"]')).toBeVisible({ timeout: 10_000 });
  await loopPanel().locator('[data-gate-option="request-changes"]').click();
  const composer = page.locator('#feedback-composer-host .flow-modal');
  await expect(composer).toBeVisible({ timeout: 10_000 });

  // §19.4 — the composer surfaces the repo's review todos to curate; select the todo AND add free text, so the
  // composed feedback carries both (a curated subset + free text).
  await expect(composer.locator('[data-todo]')).toContainText(TODO_TEXT, { timeout: 10_000 });
  // N6 — only OPEN review todos are curatable; the already-done one is filtered out (exactly one row shows).
  await expect(composer.locator('.todo-curate')).not.toContainText(DONE_TODO_TEXT);
  await expect(composer.locator('[data-todo]')).toHaveCount(1);
  await composer.locator('[data-todo] input[type="checkbox"]').first().check();
  const FEEDBACK = 'RCFEEDBACK-tighten-the-migration-section';
  await composer.locator('textarea').fill(FEEDBACK);
  // §19.4 — choose compose-with-agent so the delivered feedback is framed for the fixer to synthesize.
  await composer.locator('input[name="feedback-mode"][value="compose"]').check();
  await composer.locator('.confirm').click();
  await expect(composer).toBeHidden({ timeout: 10_000 }); // the composer closes on submit

  // AC4 — a NEW review-and-fix round runs (round 2), and the injected round-2 review prompt carried BOTH the
  // typed feedback and the curated review todo, framed by the compose-with-agent mode (§19.4/§27.9).
  await expect.poll(() => readIf(join(repo, '.agent-terminal', 'injected-log')), { timeout: 40_000 }).toContain(FEEDBACK);
  const injected = readIf(join(repo, '.agent-terminal', 'injected-log'));
  expect(injected).toContain(TODO_TEXT); // the curated subset rode along
  expect(injected).toContain('Synthesize'); // the compose-with-agent framing traveled in the feedback text
  await expect.poll(() => readIf(join(repo, '.agent-terminal', 'review-runs')).length, { timeout: 40_000 }).toBe(2);
  // The re-entered round runs to COMPLETION, not just to injection: round 2's review done-signal is heard (the
  // done-watch was armed for the re-entry), so the consolidator runs a SECOND time and the loop reaches a gate
  // again. Without the completion watch the round would hang at round-2 `working` with the suite otherwise green.
  await expect.poll(() => readIf(join(repo, '.agent-terminal', 'consolidate-runs')).length, { timeout: 40_000 }).toBe(2);
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: complete');
  // The loop iterated: the run reaches round 2 (not round 1), and the flow did NOT advance off the step —
  // request-changes returns to iterate, it is not terminal (contrast approve, which advances to `done`).
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('round: 2');
  expect(readIf(appFlowState(repo))).toContain('step: plan'); // still on the loop step, not advanced to `done`
  expect(readGhLog(logFile)).not.toContain('gh pr ready'); // request-changes ran NO gh side-effect (that is approve's)

  // AC8 — the legacy .agent-loop/state.yaml is byte-for-byte unchanged: the §27 request-changes wrote nothing to it.
  expect(readFileSync(stateFile, 'utf8')).toBe(priorState);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('a §27 redo opens the composer; submitting re-runs the WORK turn on a clean slate carrying the instruction, without advancing (§27.9 / AC5)', { tag: '@ownapp' }, async () => {
  const repo = seedAppGateFlowRepo('agent-term-e2e-v2-redo-', '77');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-redo-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-redo-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full', logInjected: true });
  // A pre-existing legacy .agent-loop/state.yaml sits on disk: the §27 redo must never touch it (AC8 — the app never writes that file).
  const stateFile = join(repo, '.agent-loop', 'state.yaml');
  const priorState = 'schema_version: 4\nstatus: planning\niteration: 3\npr: 42\nbranch: feat/prior\nbound_loop: plan-loop\nlinked_issues:\n  - 7\n';
  mkdirSync(join(repo, '.agent-loop'), { recursive: true });
  writeFileSync(stateFile, priorState);
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click(); // enter the app plan-loop step → work → review round 1 → consolidate → clean gate

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');
  expect(readIf(appRunState(repo))).toContain('turn_key: consolidate-plan');
  expect(readIf(join(repo, '.agent-terminal', 'work-runs')).length).toBe(1); // the work turn ran exactly once so far

  // AC5 — redo opens the instruction composer (a two-step interaction), NOT a direct dispatch.
  await loopReadout().click();
  await expect(loopPanel().locator('[data-gate-option="redo"]')).toBeVisible({ timeout: 10_000 });
  await loopPanel().locator('[data-gate-option="redo"]').click();
  const composer = page.locator('#redo-composer-host .flow-modal');
  await expect(composer).toBeVisible({ timeout: 10_000 });
  const INSTRUCTION = 'REDOINSTR-restructure-the-plan-around-the-schema';
  await composer.locator('textarea').fill(INSTRUCTION);
  await composer.locator('.confirm').click();
  await expect(composer).toBeHidden({ timeout: 10_000 }); // the composer closes on a confirmed re-entry

  // AC5 — the WORK turn re-ran (work-runs → 2) on a clean slate; the re-injected work prompt carried the
  // operator's instruction and the redo framing (never a review round).
  await expect.poll(() => readIf(join(repo, '.agent-terminal', 'injected-log')), { timeout: 40_000 }).toContain(INSTRUCTION);
  expect(readIf(join(repo, '.agent-terminal', 'injected-log'))).toContain('REDO'); // the clean-slate framing traveled
  await expect.poll(() => readIf(join(repo, '.agent-terminal', 'work-runs')).length, { timeout: 40_000 }).toBe(2); // the work turn re-ran

  // redo is not terminal: the flow did NOT advance off the step and ran NO gh side-effect (that is approve's).
  expect(readIf(appFlowState(repo))).toContain('step: plan');
  expect(readGhLog(logFile)).not.toContain('gh pr ready');
  // AC8 — the legacy .agent-loop/state.yaml is byte-for-byte unchanged: the §27 redo wrote nothing to it.
  expect(readFileSync(stateFile, 'utf8')).toBe(priorState);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('a §27 polish stands the orchestrator down, survives a relaunch, and approve ends it → terminal accept → advance (§27.9 / AC6,AC11)', { tag: '@ownapp' }, async () => {
  const repo = seedAppGateFlowRepo('agent-term-e2e-v2-polish-', '77');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-polish-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-polish-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  const stateFile = join(repo, '.agent-loop', 'state.yaml');
  const priorState = 'schema_version: 4\nstatus: planning\niteration: 3\npr: 42\nbranch: feat/prior\nbound_loop: plan-loop\nlinked_issues:\n  - 7\n';
  mkdirSync(join(repo, '.agent-loop'), { recursive: true });
  writeFileSync(stateFile, priorState);
  const polishFile = join(repo, '.agent-terminal', 'loop', 'polish.yaml');
  const launch = () =>
    electron.launch({
      args: ['out/main/index.js'],
      env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
    });

  app = await launch();
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click(); // enter the app plan-loop step → work → review → consolidate → clean gate

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');

  // AC6 — choosing polish stands the orchestrator down: app-owned loop state is written and the panel shows the
  // polish view — only approve (which ends polish), never the other levers.
  await loopReadout().click();
  await expect(loopPanel().locator('[data-gate-option="polish"]')).toBeVisible({ timeout: 10_000 });
  await loopPanel().locator('[data-gate-option="polish"]').click();
  await expect.poll(() => existsSync(polishFile), { timeout: 10_000 }).toBe(true); // the stand-down is persisted
  await expect(loopPanel().locator('[data-polish-standdown]')).toBeVisible({ timeout: 10_000 });
  await expect(loopPanel().locator('[data-gate-option="redo"]')).toHaveCount(0);
  await expect(loopPanel().locator('[data-gate-option="request-changes"]')).toHaveCount(0);
  await expect(loopPanel().locator('[data-gate-option="approve"]')).toBeVisible();
  // The run-state is untouched by polish — it stays at the gate (its own file carries the stand-down).
  expect(readIf(appRunState(repo))).toContain('status: complete');
  expect(readIf(appFlowState(repo))).toContain('step: plan'); // polish is not terminal — the flow did not advance

  await app.close();

  // AC11 — after a relaunch the polish stand-down is STILL active (the orchestrator still stands down): the
  // panel reconstructs the polish view (only approve), never the full gate.
  app = await launch();
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await typeCommand(`cd "${repo}"`);
  await typeCommand('fake-agent');
  await loopReadout().click();
  await expect(loopPanel().locator('[data-polish-standdown]')).toBeVisible({ timeout: 15_000 });
  await expect(loopPanel().locator('[data-gate-option="redo"]')).toHaveCount(0);
  await expect(loopPanel().locator('[data-gate-option="approve"]')).toBeVisible();
  expect(existsSync(polishFile)).toBe(true); // still standing down

  // AC6 — approve ends polish: it clears the stand-down, runs the loop's gh side-effect (plan → PR non-draft
  // flip) on the PR this run's pickup opened, which the relaunch kept (§27.13), reaches the terminal
  // accept, and the flow advances off the loop step.
  await loopPanel().locator('[data-gate-option="approve"]').click();
  await expect.poll(() => readGhLog(logFile), { timeout: 15_000 }).toContain('gh pr ready 4242');
  await expect.poll(() => existsSync(polishFile), { timeout: 10_000 }).toBe(false); // polish ended
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 10_000 }).toContain('status: accepted');
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: 10_000 }).toContain('step: done'); // advanced off the loop step

  // AC8 — the legacy .agent-loop/state.yaml is byte-for-byte unchanged: the §27 polish/approve wrote nothing to it.
  expect(readFileSync(stateFile, 'utf8')).toBe(priorState);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('a §27 approve side-effect with no PR to act on is skipped with a notice, and the human gate still reaches its terminal accept (§27.13 / AC3)', { tag: '@ownapp' }, async () => {
  // No pr resolved → plan-loop's mark-ready has no PR to flip.
  const repo = seedAppGateFlowRepo('agent-term-e2e-v2-approvefail-', null);
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-approvefail-home-'));
  const config = seedOperatorPlanLoopConfig('agent-term-e2e-v2-approvefail-config-', (yaml) =>
    withoutPickup(yaml),
  );
  installBundledRunReviewers(repo, config);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-approvefail-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: config, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');

  await loopReadout().click();
  await expect(loopPanel().locator('[data-gate-option="approve"]')).toBeVisible({ timeout: 10_000 });
  await loopPanel().locator('[data-gate-option="approve"]').click();

  await expectLoopMessage('notice', 'no PR to mark ready');
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 10_000 }).toContain('status: accepted');
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: 10_000 }).toContain('step: done');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(config, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('a malformed/unresolvable §27 def surfaces its reason and the flow keeps a route off the step (§27.15 / AC 6)', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-fail-', 'no-such-v2-loop');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-fail-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, CLAUDE_CONFIG_DIR: exampleConfigDir, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await flowControl().click();

  await expect(page.locator('#flow-strip')).toContainText('no-such-v2-loop');
  expect(existsSync(appRunState(repo))).toBe(false);
  await expect(flowControl()).toHaveText('Retry Start');
  const advanced = await page.evaluate((dir) => window.flow.advance(dir), repo);
  expect(advanced.status).toBe('not_started');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(flowControl()).toHaveText('Start');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('a §27 step resolves its loop from the running flow’s own loop folder before the shared one (§27.8)', { tag: '@ownapp' }, async () => {
  // The bundle's plan-loop is valid; only the `v2-work` flow's own folder carries a def this app refuses. The
  // refusal naming that def's version is the proof the step read the flow's folder, not the shared tiers.
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-flowloops-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-flowloops-home-'));
  const config = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-flowloops-config-'));
  const flowDef = join(config, 'loops-v2', 'v2-work', 'plan-loop', 'plan-loop.yaml');
  mkdirSync(dirname(flowDef), { recursive: true });
  writeFileSync(flowDef, 'version: v9-flow-folder\n');
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, CLAUDE_CONFIG_DIR: config, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await flowControl().click();

  await expect(page.locator('#flow-strip')).toContainText('v9-flow-folder');
  await expect(page.locator('#flow-strip')).toContainText(flowDef);
  expect(existsSync(appRunState(repo))).toBe(false);
  await expect(flowControl()).toHaveText('Retry Start');

  await app.close();
  for (const dir of [repo, home, config]) rmSync(dir, { recursive: true, force: true });
});

test('a §27 work turn with no valid artifact retries then errors, offering all three route-out affordances; Accept advances a present artifact without re-running (§27.12 / AC5,7)', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-fail-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-fail-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-fail-bin-');
  // The fake agent fires the done-file but writes an artifact WITHOUT the completion marker → not well-formed.
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'no-marker' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');

  await flowControl().click(); // enter the app step → §27 work turn

  // Done-signal + a marker-less artifact → one retry → error. The work prompt was injected twice (AC5).
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 30_000 }).toContain('status: error');
  expect(readIf(join(repo, '.agent-terminal', 'work-runs')).length).toBe(2); // initial + one retry, then stop

  // The turn failure is never silent: it raises the shared blocking error-dialog surface.
  // Dismiss it so it does not intercept the panel controls exercised below.
  await expectLoopMessage('error');

  // The panel offers all three route-out affordances (§27.12c) — never a Terminate-only dead-end.
  await loopReadout().click();
  await expect(loopPanel().locator('[data-app-route-out="retry"]')).toBeVisible({ timeout: 10_000 });
  await expect(loopPanel().locator('[data-app-route-out="accept"]')).toBeVisible();
  await expect(loopPanel().locator('[data-app-route-out="terminate"]')).toBeVisible();

  // The artifact is actually present now (the operator sees it is fine); make it well-formed and Accept it.
  writeFileSync(join(repo, APP_ARTIFACT_REL), `# plan\n${completionMarker('plan')}\n`);
  await loopPanel().locator('[data-app-route-out="accept"]').click();

  // Accept advances through the same chain a signalled completion takes — WITHOUT re-running the turn.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 15_000 }).toContain('status: complete');
  expect(readIf(join(repo, '.agent-terminal', 'work-runs')).length).toBe(2); // Accept never re-injected the work turn

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

// §27.12 — an agent that stops mid-turn to ask the operator a question goes silent, so the stall watchdog
// summons the human. Answering the agent is the route out: its done-file completes the turn with no Retry.
test('a §27 turn that stalls on an agent question completes when the operator answers and the agent writes its done file (§27.12)', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-ask-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-ask-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-ask-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'ask' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', APP_TURN_TIMEOUT_MS: '4000', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 30_000 }).toContain('status: error');
  expect(readIf(appRunState(repo))).toContain('stalled');
  await expect.poll(() => controllerOf(app).loopMessage()?.kind, { timeout: 15_000 }).toBe('error');

  await typeCommand('yes');

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: complete');
  await expect.poll(() => controllerOf(app).loopMessage() ?? null, { timeout: 15_000 }).toBeNull();
  expect(readIf(join(repo, '.agent-terminal', 'work-runs')).length).toBe(1); // never re-injected
  expect(readFileSync(join(repo, APP_ARTIFACT_REL), 'utf8')).toContain(completionMarker('plan'));

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

// §27.12 — a flow terminated from the strip while its turn sits stalled has ended: the agent's late done file
// must not resume the turn and advance a run the operator already ended.
test('a §27 turn stalled on an agent question does not resume after the flow is terminated (§27.12)', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-askterm-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-askterm-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-askterm-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'ask' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', APP_TURN_TIMEOUT_MS: '4000', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 30_000 }).toContain('status: error');
  await expectLoopMessage('error');

  await page.locator('#flow-strip .flow-terminate').click();
  const confirm = page.locator('#flow-confirm-host .flow-modal');
  await expect(confirm).toBeVisible({ timeout: 10_000 });
  await confirm.locator('.confirm').click();
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });

  await typeCommand('yes');
  const doneFile = join(repo, '.agent-terminal', 'loop', TURN_DONE_FILENAME);
  await expect.poll(() => readIf(doneFile), { timeout: 15_000 }).toBe('work-plan');
  // The done file is down; give its watcher time to act before asserting it did nothing.
  await page.waitForTimeout(3_000);
  expect(readIf(appRunState(repo))).not.toContain('status: working');
  expect(readIf(appRunState(repo))).not.toContain('status: complete');
  expect(readIf(join(repo, '.agent-terminal', 'review-runs'))).toBe('');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

// §27.12 / AC8 — a §27 work turn stranded in `error`, resumed after a RELAUNCH, must complete on its
// done-signal when Retry re-drives it: the resume/route-out path re-arms the §27 done-file watch, so the
// re-injected turn's turn-done file is observed. Without the re-arm the fresh process has no live watcher,
// so a perfect marker-bearing artifact + done-file is unseen and the turn can only stall to a second error.
test('a §27 error resumed after relaunch completes on its done-signal when Retry re-drives it (§27.12 / AC8)', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-rearm-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-rearm-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-rearm-bin-');
  // Process 1: the fake agent fires the done-file but writes a marker-less artifact → one retry → error.
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'no-marker' });
  const launch = () =>
    electron.launch({
      args: ['out/main/index.js'],
      env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', APP_TURN_TIMEOUT_MS: '4000', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
    });

  app = await launch();
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click(); // enter the app step → §27 work turn → error (no valid artifact)
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 30_000 }).toContain('status: error');
  await app.close();

  // The operator fixes the agent; the retry after relaunch will now produce a marker-bearing artifact.
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete' });

  // Relaunch = a fresh process with NO live §27 watcher. The persisted error reconstructs on the route-out.
  app = await launch();
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await typeCommand(`cd "${repo}"`);
  await typeCommand('fake-agent'); // host the agent so the re-driven turn injects

  await loopReadout().click();
  await expect(loopPanel().locator('[data-app-route-out="retry"]')).toBeVisible({ timeout: 15_000 });
  await loopPanel().locator('[data-app-route-out="retry"]').click();

  // Land: the re-armed watcher observes the retried WORK turn's done-file; the work turn completes, chains
  // the review-and-fix turn (which writes a full report), and the run advances to complete (not a second
  // stall→error). Under the pre-fix wiring the done-signal is unseen and this never reaches complete.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: complete');
  expect(readFileSync(join(repo, APP_ARTIFACT_REL), 'utf8')).toContain(completionMarker('plan'));

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

// §27.12 / §27.15 / CWE-703/755 — a §27 turn left `working` when the app was killed mid-turn is
// DEFINITIONALLY stopped after a relaunch (its PTY is gone). Unlike an `error` turn, `working` is not
// human-needed, so pre-fix the panel showed no route-out at all: the run was recoverable only by hand-editing
// run-state.yaml. The derived view must reconstruct the stranded turn so the retry/terminate route-out
// renders, and Retry must re-arm the §27 done-watch so the re-driven turn completes on its done-signal.
test('a §27 turn stranded `working` by a relaunch surfaces a route-out and Retry drives it to completion (§27.12 / CWE-703/755)', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-working-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-working-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-working-bin-');
  // Process 1: a noop agent produces nothing, so the work turn stays `working` (a long stall timeout keeps it
  // from erroring); the app is closed while it is still `working`, persisting the strand.
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'noop' });
  const launch = (turnTimeoutMs: string) =>
    electron.launch({
      args: ['out/main/index.js'],
      env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', APP_TURN_TIMEOUT_MS: turnTimeoutMs, CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
    });

  app = await launch('60000'); // long: the noop turn stays `working`, never stalls to error
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click(); // enter the app step → §27 work turn → stays `working`
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 30_000 }).toContain('status: working');
  await app.close(); // killed mid-turn: the disk holds `working`

  // The operator fixes the agent; the retry after relaunch will now produce a marker-bearing artifact.
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete' });

  app = await launch('4000');
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await typeCommand(`cd "${repo}"`);
  await typeCommand('fake-agent'); // host the agent so the re-driven turn injects

  // Pre-fix the persisted `working` mirrored to a not-human-needed view with NO route-out — this never
  // appeared. Post-fix the derived view reconstructs the stranded turn and the retry affordance renders.
  await loopReadout().click();
  await expect(loopPanel().locator('[data-app-route-out="retry"]')).toBeVisible({ timeout: 15_000 });
  await loopPanel().locator('[data-app-route-out="retry"]').click();

  // Land: the re-armed §27 done-watch observes the retried work turn's done-file; the turn completes, chains
  // the review-and-fix + consolidate turns, and the run reaches the clean gate — never a silent idle.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: complete');
  expect(readFileSync(join(repo, APP_ARTIFACT_REL), 'utf8')).toContain(completionMarker('plan'));

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

// §27.6 tracer bullet (b) — a round that fixed something → `another round` over the consolidator's chosen
// roster, and a SECOND review-and-fix round runs (its report is written to reports/2.json).
test('a §27 `another round` verdict crosses the boundary back into a second review-and-fix round (§27.6 / AC4)', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-round2-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-round2-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-round2-bin-');
  seedFakeAgentV2(binDir, {
    stepId: 'plan',
    artifactRel: APP_ARTIFACT_REL,
    work: 'complete',
    verdicts: [verdictOutput('another round', { roster: [PLAN_V2_ROSTER[0]] }), verdictOutput('clean')],
  });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click(); // enter the app step → work → review round 1 → consolidate

  // Round 1's `another round` loops back into a second review-and-fix round (reports/2.json is proof it ran),
  // then round 2's consolidator emits clean → the gate.
  await expect.poll(() => existsSync(join(repo, '.agent-terminal', 'loop', 'reports', '2.json')), { timeout: 40_000 }).toBe(true);
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');

  await app.close();
  for (const d of [repo, home, binDir]) rmSync(d, { recursive: true, force: true });
});

// §27.6 tracer bullet (c) — a report recording a persona that failed to run is never presented clean: a
// FRESH failure re-reviews, and a REPEAT failure (the same lens fails again) stops for a human.
test('a §27 failed reviewer is never read as clean: fresh re-reviews, repeat stops for a human (§27.5/§27.6 / AC7)', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-failed-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-failed-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-failed-bin-');
  // Both rounds record review-plan-principal as failed-to-run; the consolidator says `clean` both times, but
  // the engine's failed-lens guard overrides: round 1 fresh → re-review, round 2 repeat → stop for a human.
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'failed', review2: 'failed', verdicts: [verdictOutput('clean'), verdictOutput('clean')] });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  // The fresh failure forces a re-review (round 2 runs), and the repeat failure routes to the human gate —
  // the loop is NEVER presented as clean despite the consolidator's `clean` verdict.
  await expect.poll(() => existsSync(join(repo, '.agent-terminal', 'loop', 'reports', '2.json')), { timeout: 40_000 }).toBe(true);
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: stop for a human');
  expect(readIf(appRunState(repo))).not.toContain('verdict: clean');

  await app.close();
  for (const d of [repo, home, binDir]) rmSync(d, { recursive: true, force: true });
});

// §27.6 tracer bullet (d) — malformed consolidator output → one retry then a human-needed error with a
// route out (the panel offers retry / accept / terminate).
test('malformed §27 consolidator output drives one retry then a recoverable error (§27.12 / AC3,12)', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-cmalformed-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-cmalformed-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-cmalformed-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', verdicts: ['this consolidator output carries no verdict at all\n'] });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  // The malformed output is re-injected once, then the consolidate turn stops in a human-needed error.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: error');
  expect(readIf(appRunState(repo))).toContain('turn_key: consolidate-plan');
  expect(readIf(join(repo, '.agent-terminal', 'consolidate-runs')).length).toBe(2); // initial + one retry

  // The error is never silent: dismiss the dialog, then the panel offers the §27 route-out (never a dead end).
  await expectLoopMessage('error');
  await loopReadout().click();
  await expect(loopPanel().locator('[data-app-route-out="retry"]')).toBeVisible({ timeout: 10_000 });
  await expect(loopPanel().locator('[data-app-route-out="terminate"]')).toBeVisible();

  await page.evaluate(() =>
    window.monitor.capture({ text: 'route-out capture', range: null, source: 'selection' }),
  );
  await openQuickSend('todo');
  await page.locator('#todo-new').fill('route-out todo');
  await page.locator('#todo-add-btn').click();
  await page.locator('#qs').click();
  await loopPanel().locator('[data-app-route-out="terminate"]').click();
  await expect(confirmModal()).toBeVisible();
  await expect(confirmModal()).toContainText('1 todo');
  await expect(confirmModal()).toContainText('clears captured reports for this terminal');
  await expect(page.locator('#todo-list .todo')).toHaveCount(1);
  await confirmModal().locator('.confirm').click();
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await expect(page.locator('#todo-list .todo')).toHaveCount(0);
  await expect(page.locator('#monitor-blocks [data-event-id]')).toHaveCount(0);
  await expect
    .poll(() =>
      auditRunFiles(home, repo).length
        ? readAuditRun(home, repo, auditRunFiles(home, repo)[0]).events.map((event) => event.type)
        : [],
    )
    .toContain('flow.terminated');

  await app.close();
  for (const d of [repo, home, binDir]) rmSync(d, { recursive: true, force: true });
});

// A3 (#134) T6b — the route-out Terminate goes through the engine port, which has no reply to show a refusal on:
// while a live peer holds the worktree lock the refusal's reason rides the strip's next flow:state exactly once.
test('a §27 route-out Terminate refused while a live peer holds the worktree lock shows its reason once and the run stays in progress (A3 T6b)', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-a3-routeout-held-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-a3-routeout-held-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-a3-routeout-held-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', verdicts: ['this consolidator output carries no verdict at all\n'] });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: error');
  await expectLoopMessage('error');
  await loopReadout().click();
  await expect(loopPanel().locator('[data-app-route-out="terminate"]')).toBeVisible({ timeout: 10_000 });

  const lockFile = worktreeLockFile(worktreeLockRoot(home), repo);
  mkdirSync(dirname(lockFile), { recursive: true });
  writeFileSync(lockFile, serializeLockHolder(currentLockHolder()));
  await loopPanel().locator('[data-app-route-out="terminate"]').click();
  await expect(confirmModal()).toBeVisible();
  await confirmModal().locator('.confirm').click();

  await expect(page.locator('#flow-strip .flow-notice')).toContainText('Another Agent Terminal window', { timeout: 10_000 });
  await expect(page.locator('#flow-strip .flow-notice')).toHaveCount(1);
  const view = await page.evaluate((rk) => window.flow.state(rk), repo);
  expect(view.status).toBe('in_progress');
  expect(view.notice).toBeUndefined();
  expect(
    auditRunFiles(home, repo).flatMap((f) => readAuditRun(home, repo, f).events.map((event) => event.type)),
  ).not.toContain('flow.terminated');

  await app.close();
  for (const d of [repo, home, binDir]) rmSync(d, { recursive: true, force: true });
});

// §27.6 tracer bullet (e) — an armed interrupt routes to the gate at the next consolidate, stating the
// verdict it would otherwise have reached. Armed through the renderer's window.flow seam (the same IPC the
// panel's "hand back to me" button fires); the button itself is covered by the loopPanel DOM unit tests.
test('an armed §27 interrupt routes to the gate with the would-be verdict stated (§27.9 / AC9)', { tag: '@ownapp' }, async () => {
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-v2-arm-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-v2-arm-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-v2-arm-bin-');
  // Round 1's consolidator would return `another round` (loop back), but the armed interrupt diverts it.
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', verdicts: [verdictOutput('another round', { roster: [PLAN_V2_ROSTER[0]] })] });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');

  // Arm the interrupt BEFORE the run starts (queued, honored at the FIRST consolidate). It is persisted
  // independently of the run-state, so it is honored regardless of when the consolidate turn arrives.
  const repoKey = realpathSync(repo);
  await page.evaluate((key) => window.flow.armInterrupt(key, 'plan'), repoKey);

  await flowControl().click(); // enter the app step → work → review round 1 → consolidate (honors the arm)

  // The consolidator would have looped back (`another round`), but the armed interrupt routes to the gate
  // stating that would-be verdict — the loop stops at the consolidator's gate, not a new review round.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: another round');
  expect(readIf(appRunState(repo))).toContain('status: complete');
  expect(readIf(appRunState(repo))).toContain('turn_key: consolidate-plan');

  await app.close();
  for (const d of [repo, home, binDir]) rmSync(d, { recursive: true, force: true });
});

const gateButton = (option: string) => loopPanel().locator(`[data-gate-option="${option}"]`);

test('activating the status-bar alert opens the docked panel and lands focus on the gate decision (§22.3.1 / WCAG 2.4.3)', { tag: '@ownapp' }, async () => {
  // The whole point of the alert→panel seam: a keyboard user who activates the red alert is routed ONTO
  // the decision, not merely shown the panel. This drives the REAL alert through the composition root
  // (openLoopPanel + the panel's own focusDecision) and observes focus land — the un-hide-then-focus
  // ordering jsdom cannot exercise. Re-driven onto a §27 consolidator gate (the retired in-terminal work path is gone).
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-alertfocus-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-alertfocus-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-alertfocus-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent'); // a hosted agent IS at the prompt; the §27 work prompt reaches it
  await flowControl().click(); // Start → enter the app plan-loop step → work → review → consolidate → the clean gate

  // The run stops at the consolidator's clean gate, awaiting a human decision (the human-needed state).
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: complete');
  expect(readIf(appRunState(repo))).toContain('turn_key: consolidate-plan');

  // The panel is still closed; the alert is the status bar's attention state.
  await expect(statusAlert()).toBeVisible({ timeout: 10_000 });
  await statusAlert().click();
  await expect(gateButton('approve')).toBeVisible({ timeout: 10_000 });
  await expect(gateButton('approve')).toBeFocused(); // routed onto the decision, not left on the alert

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('Restart clears a resolved stage-transition input so the next entry re-prompts (§24.2.3 T3)', { tag: '@ownapp' }, async () => {
  // The user supplies the plan step's ticket once (a §27 loop step's REQUIRED typed input, resolved via the
  // modal); after completing and Restarting the flow, the ticket must be re-requested — Restart wipes
  // resolved inputs (unlike Undo). A fake agent completes the driven §27 turn so it reaches a clean gate
  // rather than erroring for want of a hosted agent; that is incidental to the Restart-clears-input behavior.
  const repo = mkdtempSync(join(tmpdir(), 'agent-term-e2e-restart-reprompt-'));
  mkdirSync(join(repo, '.git'), { recursive: true });
  installBundledRunReviewers(repo, exampleConfigDir);
  mkdirSync(join(repo, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(repo, '.agent-terminal', 'flow.yaml'),
    'name: dev-flow\nsteps:\n  - id: groom\n    kind: manual\n' +
      '  - id: plan\n    kind: loop\n    loop: plan-loop\n    loop_namespace: app\n' +
      '    inputs:\n      - name: ticket\n        type: github-ticket\n        required: true\n',
  );
  seedCompletedAppBootstrap(repo);
  installBundledRunReviewers(repo, exampleConfigDir);
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-restart-reprompt-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-restart-reprompt-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowStation(1).locator('.nm')).toHaveText('Groom', { timeout: 10_000 });
  await typeCommand('fake-agent'); // a hosted agent is at the prompt for the §27 work turn

  await flowControl().click(); // Start → groom (manual, no prompt)
  await flowControl().click(); // Advance → plan (loop): the required-input modal opens
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  await inputModal().locator('.field input').fill('176');
  await inputModal().locator('.confirm').click();
  await expect(inputModal()).toHaveCount(0);
  // The resolved input persists to flow-state.yaml; the driven §27 turn runs to its clean gate (no error).
  await expect
    .poll(() => readFileSync(join(repo, '.agent-terminal', 'flow-state.yaml'), 'utf8'), { timeout: 10_000 })
    .toMatch(/\b176\b/);
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: complete');

  await flowControl().click(); // Advance → done (plan is the last step; a §19.2 warn at the gate, proceeds)
  await expect(flowControl()).toHaveText('Restart', { timeout: 10_000 });

  await flowControl().click(); // Restart → back to groom, with the resolved ticket wiped
  await expect(flowStation(1).locator('.nm')).toHaveText('Groom');
  // The cleared input is persisted: flow-state.yaml no longer carries the stale ticket.
  await expect
    .poll(() => readFileSync(join(repo, '.agent-terminal', 'flow-state.yaml'), 'utf8'), { timeout: 10_000 })
    .not.toMatch(/\b176\b/);

  await flowControl().click(); // Advance → plan again: because the input was cleared, the modal re-prompts
  await expect(inputModal()).toBeVisible({ timeout: 10_000 });
  await expect(inputModal().locator('.field .nm')).toHaveText('ticket');

  await app.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('typed-input ticket + PR surface only once the flow enters the step that declares them (§24.2.3 T7)', { tag: '@ownapp' }, async () => {
  // Refs are the flow's typed inputs (§18.4): progress-gated, they stay hidden on the pre-`work` step and
  // appear only once the flow enters the `work` step that declares them — even though the resolved values
  // sit in flow-state.yaml from the start (§24.2.3 T7).
  const { dir: repo } = seedRefsFlowRepo('agent-term-e2e-refs-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-refs-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await flowControl().click(); // Start → in_progress on the manual `groom` step
  await expect(flowStepName()).toHaveText('Groom');
  // The `work` step has not been entered, so nothing ref-derived shows — even though flow-state carries it.
  await expect(loopReadout()).toHaveCount(0);

  await flowControl().click(); // Advance → enter the `work` step that declares the typed inputs
  await expect(loopReadout()).toBeVisible({ timeout: 10_000 });
  // Entering a ref-bearing step must NOT pop a blocking error dialog — it is a legitimate no-op.
  await expect(page.locator('#flow-error-host .flow-modal')).toHaveCount(0);
  // The docked popout's "Working on" section carries the ticket + PR (bare numbers, since the temp repo is
  // not on GitHub for gh to resolve titles/links).
  await loopReadout().click();
  await expect(page.locator('#app')).toHaveClass(/\bloop-open\b/);
  await expect(loopPanel()).toContainText('Working on');
  const ticketRow = loopPanel().locator('.refs .rrow', { has: page.locator('.rk', { hasText: 'Ticket' }) });
  const prRow = loopPanel().locator('.refs .rrow', { has: page.locator('.rk', { hasText: 'PR' }) });
  await expect(ticketRow).toContainText('#25');
  await expect(prRow).toContainText('#179');

  await app.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('Terminate clears the ticket/PR display even though the loop run-state still carries it (§24.2.3 T7)', { tag: '@ownapp' }, async () => {
  // Terminate resets the flow to its first step and wipes the resolved typed inputs, so the rail read-out
  // and docked popout empty — the refs display is a projection, not the source. The residual loop
  // run-state.yaml the app never writes is untouched by the clear.
  const { dir: repo, runStateFile } = seedRefsFlowRepo('agent-term-e2e-refs-term-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-refs-term-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await flowControl().click(); // Start → groom (manual)
  await flowControl().click(); // Advance → work: the refs display appears
  await expect(loopReadout()).toBeVisible({ timeout: 10_000 });
  await loopReadout().click(); // open the docked popout
  await expect(loopPanel()).toContainText('Working on');

  await flowTerminate().click();
  await expect(confirmModal()).toBeVisible();
  await confirmModal().locator('.confirm').click();

  // Back at Not started: the `work` step is no longer entered and its inputs are wiped, so the display is
  // gone — read-out removed, popout closed and emptied — while the loop's run-state.yaml still holds it.
  await expect(flowControl()).toHaveText('Start');
  await expect(loopReadout()).toHaveCount(0);
  await expect(page.locator('#app')).not.toHaveClass(/\bloop-open\b/);
  await expect(loopPanel()).not.toContainText('Working on');
  expect(readFileSync(runStateFile, 'utf8')).toContain('status: complete'); // the run-state the app never writes is untouched

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('Restart clears the ticket/PR display and wipes its resolved inputs (§24.2.3 T7 / §18.4)', { tag: '@ownapp' }, async () => {
  // Restart returns the flow to its first step and wipes resolved inputs (§18.4, unlike Undo). The refs
  // display clears with no run-state write, and — because the source is the wiped inputs, not a re-read
  // external mirror — it stays cleared on re-entry until the inputs are provided again.
  const { dir: repo, runStateFile } = seedRefsFlowRepo('agent-term-e2e-refs-restart-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-refs-restart-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await flowControl().click(); // Start → groom (manual)
  await flowControl().click(); // Advance → work: the refs display appears
  await expect(loopReadout()).toBeVisible({ timeout: 10_000 });
  await flowControl().click(); // Advance → done (past the last step)
  await expect(flowControl()).toHaveText('Restart');
  await expect(loopReadout()).toBeVisible(); // still shown at done — the `work` step was entered this run

  await flowControl().click(); // Restart → in_progress at the groom step, resolved inputs wiped
  await expect(flowStepName()).toHaveText('Groom');
  await expect(loopReadout()).toHaveCount(0); // cleared — the `work` step is no longer entered

  // Re-entering `work` shows nothing: Restart wiped the inputs, and (unlike the retired mirror) there is no
  // external source to re-read — flow-state.yaml no longer carries the ticket/PR.
  expect(load(readFileSync(join(repo, '.agent-terminal', 'flow-state.yaml'), 'utf8'))).not.toHaveProperty('inputs');
  await flowControl().click(); // Advance → work again
  await expect(flowStation(2)).toHaveClass(/\bactive\b/); // on `work` (station 2), yet…
  await expect(loopReadout()).toHaveCount(0); // …no refs: the inputs were wiped and there is nothing to re-read
  expect(readFileSync(runStateFile, 'utf8')).toContain('status: complete'); // the run-state the app never writes is untouched

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('a §27 loop step shows a Loop read-out that expands a docked panel reflecting the run-state; advancing at the gate warns (§24.2.3 T2 / §19.2)', { tag: '@ownapp' }, async () => {
  // The read-out is progress-gated: absent on the pre-loop `groom` step, it appears once the flow enters
  // the `build` loop step and reflects the §27 engine's run-state (driven by a real turn). Advancing while
  // the loop sits at its (human-needed) gate is a §19.2 override: it warns but proceeds.
  const repo = seedManualThenAppLoopFlowRepo('agent-term-e2e-loop-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-loop-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-loop-bin-');
  seedFakeAgentV2(binDir, { stepId: 'build', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  // Rail: [Not started] · groom · build · [Completed]. The pre-loop manual `groom` step shows no read-out.
  await expect(page.locator('#flow-strip .flow.vert .stn')).toHaveCount(4, { timeout: 10_000 });
  await expect(flowStation(2).locator('.nm')).toHaveText('Build');
  await expect(loopReadout().locator('.spill')).toHaveCount(0);

  await flowControl().click(); // Start → groom (manual): the loop step is not entered, so no read-out
  await expect(flowStation(1)).toHaveClass(/\bactive\b/);
  await expect(loopReadout().locator('.spill')).toHaveCount(0);

  await typeCommand('fake-agent'); // a hosted agent is at the prompt for the work turn
  await flowControl().click(); // Advance → build (loop): the §27 work turn runs to its gate
  await expect(flowStation(2)).toHaveClass(/\bactive\b/);
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: complete');
  // The compact Loop STATUS read-out appears, reflecting the run-state.
  await expect(loopReadout().locator('.spill')).toBeVisible({ timeout: 10_000 });
  await expect(loopReadout()).toContainText('iter 1');

  // Clicking the read-out opens the docked panel with the run's status and the def's gate options.
  await expect(page.locator('#app')).not.toHaveClass(/\bloop-open\b/);
  await loopReadout().click();
  await expect(page.locator('#app')).toHaveClass(/\bloop-open\b/);
  await expect(loopPanel()).toContainText('complete'); // the run-state status, not the tone
  // The bound §27 def drives the gate-options row from plan-loop's gate [approve, request-changes, redo, polish].
  const gateRow = loopPanel().locator('.ldl .lrow', { has: page.locator('.lk', { hasText: 'gate options' }) });
  await expect(gateRow.locator('.lv')).toHaveText('approve · changes · redo · polish');

  // Advancing while the loop still sits at its (human-needed) gate is a §19.2 override: it warns but proceeds.
  await flowControl().click();
  await expect(page.locator('#flow-strip .flow-notice')).toContainText('still needs you', { timeout: 10_000 });
  await expect(flowStation(3)).toHaveClass(/\bactive\b/); // Completed — advanced anyway
  await expect(flowControl()).toHaveText('Restart');

  await app.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('a symlinked .agent-terminal degrades the flow to a blocking error and never runs the redirected definition (§18.7.4/CWE-59)', { tag: '@ownapp' }, async () => {
  // §18.7.4/CWE-59 — a cloned or hosted repo can ship `<repo>/.agent-terminal` as a symlink to attacker-chosen
  // ground (the same shape todoStore/activeFlowPointer/artifactTree already refuse). The §18.7.4 started-ness
  // gate reads flow-state through the confined path, which does NOT follow a symlinked `.agent-terminal` anchor,
  // so begun-ness is unverifiable → the run HOLDS at the §18.1 error and the redirected flow.yaml is never
  // loaded or run. This supersedes §19.1's earlier use of a symlinked `.agent-terminal` as the "write cannot
  // land" device: that transition-write surfacing + retryability is covered at the unit boundary
  // (flowStrip.test.ts injects a throwing start()), and no real write-fail device is reachable in the
  // rootless-Podman e2e without tripping this same read gate (container-root bypasses chmod; any read
  // perturbation of flow-state trips the gate first).
  const repo = mkdtempSync(join(tmpdir(), 'agent-term-e2e-symlink-'));
  mkdirSync(join(repo, '.git'), { recursive: true });
  const real = mkdtempSync(join(tmpdir(), 'agent-term-e2e-symlink-real-'));
  writeFileSync(join(real, 'flow.yaml'), 'name: manual\nsteps:\n  - id: REDIRECTED-SENTINEL-STEP\n    kind: manual\n');
  symlinkSync(real, join(repo, '.agent-terminal'));
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-symlink-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  const flowError = page.locator('#flow-strip .flow-error');
  await expect(flowError).toBeVisible({ timeout: 10_000 });
  await expect(flowError).toContainText('could not be verified');
  // the redirected definition behind the symlink is never loaded or run into the view
  expect(await page.locator('#flow-strip').innerText()).not.toContain('REDIRECTED-SENTINEL-STEP');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(real, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('the reveal signal lands the user on the loop read-out, from another view and from viewer-fullscreen with the strip hidden (§24.2.3 T4)', { tag: '@ownapp' }, async () => {
  // Needs a real git repo so the artifact viewer's full-screen (which hides the rail/strip) works. The §27
  // loop is driven to its (human-needed) gate so the status-bar alert is present throughout (§24.2.3 T4).
  const repo = seedPrebootstrappedAppLoopFlowRepo('agent-term-e2e-reveal-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-reveal-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-reveal-bin-');
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(
    `cd "${repo}" && rm -rf .git && git init -q && git config user.email t@t && git config user.name T && ` +
      `git add -A && git commit -qm init && printf '# Doc\\n' > doc.md && pwd`,
  );
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent'); // a hosted agent is at the prompt for the work turn
  await flowControl().click(); // Start → enter the plan loop → the §27 work turn drives to its gate
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: complete');
  await expect(loopReadout()).toHaveCount(1, { timeout: 10_000 });
  await expect(statusAlert()).toBeVisible();
  await expect(page.locator('#app')).not.toHaveClass(/\bloop-open\b/); // the docked panel starts closed

  // Reveal from a non-Terminal view must land on Terminal with the read-out open.
  await page.keyboard.press('Control+2');
  await expect(page.locator('[data-viewpane="2"]')).toBeVisible();
  await fireRevealLoop();
  await expect(page.locator('[data-viewpane="1"]')).toBeVisible();
  await expect(page.locator('#app')).toHaveClass(/\bloop-open\b/);
  await expect(loopPanel()).toContainText('complete');

  // Reveal from viewer-fullscreen (rail/strip hidden) must exit full-screen and re-open the read-out
  // on Terminal — and the alert must stay perceivable in the always-visible main region throughout.
  await loopReadout().click();
  await expect(page.locator('#app')).not.toHaveClass(/\bloop-open\b/);
  await page.keyboard.press('Control+2');
  await page.locator('#artifacts .art-fs').click();
  await expect(page.locator('#app')).toHaveClass(/\bviewer-fullscreen\b/);
  await expect(page.locator('#app .rail')).toBeHidden(); // the strip lives in the hidden rail…
  await expect(statusAlert()).toBeVisible(); // …yet the alert is still perceivable in the main region

  await fireRevealLoop();
  await expect(page.locator('#app')).not.toHaveClass(/\bviewer-fullscreen\b/);
  await expect(page.locator('[data-viewpane="1"]')).toBeVisible();
  await expect(page.locator('#app')).toHaveClass(/\bloop-open\b/);

  await app.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('changing directories swaps flow state; each repo is independent and visiting writes nothing (§24.2.2 / §19.1)', { tag: '@ownapp' }, async () => {
  // The reported bug: after cd-ing away, the flow must reflect the NEW repo, not the old one.
  const repoA = seedFlowRepo('agent-term-e2e-flow-A-', 'alpha');
  const repoB = seedFlowRepo('agent-term-e2e-flow-B-', 'beta');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-flow-sw-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  // In repo A: start the flow (→ in progress).
  await typeCommand(`cd "${repoA}"`);
  await expect(flowStepName()).toHaveText('Alpha', { timeout: 10_000 });
  await flowControl().click();
  await expect(flowStation(1)).toHaveClass(/\bactive\b/);

  // cd into repo B: the strip shows B's step at NOT started — A's progress must not leak.
  await typeCommand(`cd "${repoB}"`);
  await expect(flowStepName()).toHaveText('Beta', { timeout: 10_000 });
  await expect(flowStation(1)).toHaveClass(/\btodo\b/);

  // cd back into repo A: its in-progress state is preserved.
  await typeCommand(`cd "${repoA}"`);
  await expect(flowStepName()).toHaveText('Alpha', { timeout: 10_000 });
  await expect(flowStation(1)).toHaveClass(/\bactive\b/);

  // State is per-repo on disk; merely visiting B (never starting) wrote nothing there.
  expect(existsSync(join(repoA, '.agent-terminal', 'flow-state.yaml'))).toBe(true);
  expect(existsSync(join(repoB, '.agent-terminal', 'flow-state.yaml'))).toBe(false);
  expect(existsSync(join(home, '.agent-terminal', 'flow-state.yaml'))).toBe(false);
  await app.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
  rmSync(repoA, { recursive: true, force: true });
  rmSync(repoB, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('cd into a directory with no flow.yaml shows an error and creates no .agent-terminal dir (§18.1)', { tag: '@ownapp' }, async () => {
  // No local flow.yaml and an empty $HOME (no global): the strip errors with no control, the rest
  // of the app still runs, and just cd-ing there must NOT litter the dir with an empty .agent-terminal.
  const plain = mkdtempSync(join(tmpdir(), 'agent-term-e2e-flow-none-'));
  mkdirSync(join(plain, '.git'), { recursive: true });
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-flow-none-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${plain}"`);
  const errored = page.locator('#flow-strip .flow-error');
  await expect(errored).toHaveText(/.+/, { timeout: 10_000 });
  await expect(page.locator('#flow-strip .flow.vert .stn')).toHaveCount(0);
  await expect(flowControl()).toHaveCount(0);
  expect(existsSync(join(plain, '.agent-terminal'))).toBe(false); // visiting wrote nothing
  await app.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
  rmSync(plain, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('the definition falls back to the global flow.yaml, but state is still written local (§18.1/§19.1)', { tag: '@ownapp' }, async () => {
  // A repo with no flow.yaml falls back to the $HOME default DEFINITION; the STATE is still
  // repo-local — Starting writes flow-state.yaml into the repo, never into HOME.
  const repo = mkdtempSync(join(tmpdir(), 'agent-term-e2e-flow-global-repo-'));
  mkdirSync(join(repo, '.git'), { recursive: true }); // a repo with NO flow.yaml
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-flow-global-home-'));
  mkdirSync(join(home, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(home, '.agent-terminal', 'flow.yaml'),
    'name: global-default\nsteps:\n  - id: global-step\n    kind: manual\n',
  );
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowStepName()).toHaveText('Global step', { timeout: 10_000 }); // definition from global $HOME
  await flowControl().click(); // Start
  await expect(flowStation(1)).toHaveClass(/\bactive\b/);

  expect(existsSync(join(repo, '.agent-terminal', 'flow-state.yaml'))).toBe(true);
  expect(existsSync(join(home, '.agent-terminal', 'flow-state.yaml'))).toBe(false);
  await app.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('flow progression persists across a relaunch, per repo (§24.2.2 S3 / §19.1)', { tag: '@ownapp' }, async () => {
  const repo = seedFlowRepo('agent-term-e2e-flow-persist-', 'groom-ticket');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-flow-persist-home-'));
  const launch = async (): Promise<void> => {
    app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
    page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
    await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
    await typeCommand(`cd "${repo}"`);
    await expect(flowStepName()).toHaveText('Groom ticket', { timeout: 10_000 });
  };

  await launch();
  await flowControl().click(); // Start
  await expect(flowStation(1)).toHaveClass(/\bactive\b/);

  // Relaunch and cd back: progression resumed from the repo's flow-state.yaml.
  await app.close();
  await launch();
  await expect(flowStation(1)).toHaveClass(/\bactive\b/);
  await expect(flowControl()).toHaveText('Advance');
  await app.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

const flowDerived = () => page.locator('#flow-strip .flow-derived');

test("the flow strip's derived n/m done moves as todos are checked, pushed live (§24.2.2 S5)", { tag: '@ownapp' }, async () => {
  // The strip's "n / m done" count moves on its own as todos change — no manual refresh — proving
  // the live push path (§24.2.2 S5).
  const repo = seedFlowRepo('agent-term-e2e-flow-s5-', 'groom-ticket');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-flow-s5-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowStepName()).toHaveText('Groom ticket', { timeout: 10_000 });
  await flowControl().click(); // Start → in progress
  await expect(flowStation(1)).toHaveClass(/\bactive\b/);
  await expect(flowDerived()).toContainText('0 / 0', { timeout: 10_000 }); // derived live status, no todos yet

  await openQuickSend('todo');
  await page.locator('#todo-new').fill('s5 first todo');
  await page.locator('#todo-add-btn').click();
  await expect(page.locator('.todo').filter({ hasText: 's5 first todo' })).toBeVisible();
  await page.locator('#todo-new').fill('s5 second todo');
  await page.locator('#todo-add-btn').click();
  await expect(flowDerived()).toContainText('0 / 2', { timeout: 10_000 }); // total moved via the push

  // Check the first todo — the strip count moves on its own; the test never refreshes the strip.
  await page.locator('.todo').filter({ hasText: 's5 first todo' }).locator('.chk').click();
  await expect(flowDerived()).toContainText('1 / 2', { timeout: 10_000 });

  await app.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('advancing with todos outstanding warns but still completes, and is undoable (§19.2 / §24.2.2 S5)', { tag: '@ownapp' }, async () => {
  // Advancing with todos outstanding warns (no spec-section jargon in the UI) yet still reaches done
  // — the §19.2 human override — and the advance is undoable.
  const repo = seedFlowRepo('agent-term-e2e-flow-s5warn-', 'groom-ticket');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-flow-s5warn-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowStepName()).toHaveText('Groom ticket', { timeout: 10_000 });
  await flowControl().click(); // Start

  await openQuickSend('todo');
  await page.locator('#todo-new').fill('still outstanding');
  await page.locator('#todo-add-btn').click();
  await expect(flowDerived()).toContainText('0 / 1', { timeout: 10_000 }); // not ready

  await flowControl().click(); // Advance while NOT ready
  const notice = page.locator('#flow-strip .flow-notice');
  await expect(notice).toContainText('outstanding', { timeout: 10_000 });
  await expect(notice).not.toContainText('§'); // no internal spec-section reference leaks to the UI
  await expect(flowStation(2)).toHaveClass(/\bactive\b/); // synthetic "Completed" active — still reached done
  await expect(flowControl()).toHaveText('Restart');

  // Undo takes the advance back: the step returns to in-progress (its derived count is back).
  await page.locator('#flow-strip .flow-undo').click();
  await expect(flowStation(1)).toHaveClass(/\bactive\b/);
  await expect(flowControl()).toHaveText('Advance');
  await expect(flowDerived()).toContainText('0 / 1', { timeout: 10_000 });

  await app.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('Start injects the skill on entry; todos come from the template ON DEMAND in the todo overlay (§4.1/§6/§9.1)', { tag: '@ownapp' }, async () => {
  // Start injects the skill into the real PTY; the template picker is NOT in the flow strip (it
  // relocated to the todo overlay, §9.1); template todos appear only after the on-demand control.
  const repo = seedFlowRepoWithEntry('agent-term-e2e-flow-s4-', 'groom-ticket', {
    skill: 'groomctl',
    templateItems: ['Groom the ticket scope', 'Confirm acceptance criteria'],
  });
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-flow-s4-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowStepName()).toHaveText('Groom ticket', { timeout: 10_000 });
  await expect(flowControl()).toHaveText('Start');

  await flowControl().click();
  await expect(termRows()).toContainText('/groomctl'); // skill injected on entry (§18.6)
  // The flow strip carries NO template control — it moved to the todo overlay (§9.1).
  await expect(page.locator('#flow-strip .flow-template-add')).toHaveCount(0);
  await expect(page.locator('#flow-strip .flow-template-pick')).toHaveCount(0);

  await openQuickSend('todo'); // the todo overlay now owns the picker
  const groomTodo = page.locator('.todo').filter({ hasText: 'Groom the ticket scope' });
  await expect(groomTodo).toHaveCount(0); // not auto-instantiated

  const toggle = page.locator('#todo-list .tmpl-toggle');
  await expect(toggle).toBeVisible({ timeout: 10_000 }); // disclosure present while the step is active
  await toggle.click();
  await page.locator('#todo-list .tmpl-add').click();
  await expect(groomTodo).toHaveCount(1, { timeout: 10_000 });
  await expect(page.locator('.todo').filter({ hasText: 'Confirm acceptance criteria' })).toHaveCount(1);

  await app.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('the todo overlay offers a picker of named templates; choosing one instantiates its todos (§4.1/§6)', { tag: '@ownapp' }, async () => {
  // The picker lists every co-located template by its H1 name, defaults to the step's bound template,
  // and instantiating the CHOSEN one adds only its todos.
  const repo = seedFlowRepoMultiTemplate('agent-term-e2e-flow-pick-', 'groom-ticket', {
    skill: 'groomctl',
    defaultRef: 'ticket-grooming',
    templates: [
      { ref: 'ticket-grooming', title: 'Ticket grooming', items: ['Groom the ticket scope', 'Confirm acceptance criteria'] },
      { ref: 'pr-review', title: 'PR review checklist', items: ['Check the diff', 'Verify the tests'] },
    ],
  });
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-flow-pick-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowStepName()).toHaveText('Groom ticket', { timeout: 10_000 });
  await flowControl().click(); // Start → step active

  await openQuickSend('todo');
  const toggle = page.locator('#todo-list .tmpl-toggle');
  await expect(toggle).toBeVisible({ timeout: 10_000 });
  await toggle.click();

  const pick = page.locator('#todo-list .tmpl-pick');
  await expect(pick.locator('option')).toHaveText(['PR review checklist', 'Ticket grooming']); // by-ref order, H1 names
  await expect(pick).toHaveValue('ticket-grooming'); // defaults to the step's bound template

  await pick.selectOption('pr-review'); // choose a different list
  await page.locator('#todo-list .tmpl-add').click();
  await expect(page.locator('.todo').filter({ hasText: 'Check the diff' })).toHaveCount(1, { timeout: 10_000 });
  await expect(page.locator('.todo').filter({ hasText: 'Verify the tests' })).toHaveCount(1);
  await expect(page.locator('.todo').filter({ hasText: 'Groom the ticket scope' })).toHaveCount(0); // non-chosen not added

  await app.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('Start refuses to inject the skill over a busy shell, showing the refusal (§19.3)', { tag: '@ownapp' }, async () => {
  // Start over a busy shell shows the §19.3 refusal notice and injects nothing.
  const repo = seedFlowRepoWithEntry('agent-term-e2e-flow-s4busy-', 'groom-ticket', { skill: 'groomctl' });
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-flow-s4busy-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowStepName()).toHaveText('Groom ticket', { timeout: 10_000 });

  // A busy shell that keeps OUTPUT flowing (printf every 0.2s < QUIET_MS 1s), not a silent `cat`:
  // the running loop holds the OSC-133 command span open (so isShellBusy refuses Start) AND keeps the
  // agent stably 'active'. That matters because the §19.3 notice is transition-driven and any
  // flow:onStateChanged sweeps it — a silent block flips active→quiet, fires one, and clears the
  // notice before we can assert it (the flake). Staying active fires no flip, so the notice persists.
  await typeCommand('while true; do printf "BUSY_NOW "; sleep 0.2; done');
  await expect(termRows()).toContainText('BUSY_NOW');
  // Cold-start, the active-detection pipeline (busy loop output → shadow → agent-active → chip) is
  // occasionally bimodal — it either flips 'working' within a few seconds or races into a quiet-classified
  // start that never flips; the latter is a pre-existing flake this assertion retries out of (§8.3).
  await expect(page.locator('.status-chip[data-status="agent"]')).toContainText('working', { timeout: 15_000 });

  await flowControl().click();
  await expect(page.locator('#flow-strip .flow-notice')).toContainText('busy', { timeout: 10_000 });
  await expect(termRows()).not.toContainText('/groomctl'); // refused — nothing typed into the PTY

  await app.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('the theme toggle flips light/dark and persists across a reload (§16.6)', async () => {
  const html = page.locator('html');
  await page.locator('#tg').click();
  const toggled = await html.getAttribute('data-theme');
  expect(toggled).toBe('dark');

  await page.reload();
  await expect.poll(() => page.locator('html').getAttribute('data-theme')).toBe('dark');

  // flip back so the persisted pref doesn't leak into later runs
  await page.locator('#tg').click();
  await expect(html).toHaveAttribute('data-theme', 'light');
});

// ---- #26: Terminate — abandon a flow, resetting it to Not started ----

const flowTerminate = () => page.locator('#flow-strip .flow-terminate');
const confirmModal = () => page.locator('#flow-confirm-host .flow-modal');

test('Terminate abandons the flow: resets to Not started, clears todos + capture + audit (#26 tracer)', { tag: '@ownapp' }, async () => {
  const repo = seedFlowRepo('agent-term-e2e-term-', 'groom');
  // An external agent-loop engine file to prove Terminate never touches it (AC10).
  mkdirSync(join(repo, '.agent-loop'), { recursive: true });
  const engineFile = join(repo, '.agent-loop', 'state.yaml');
  writeFileSync(engineFile, 'phase: impl\niteration: 3\n');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-term-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await flowControl().click(); // Start → in_progress
  await expect(flowControl()).toHaveText('Advance');

  // Capture some terminal output into the (global) capture tab (AC6).
  await page.evaluate(() => window.monitor.capture({ text: 'tracer captured output', range: null, source: 'selection' }));
  await expect(page.locator('#monitor-blocks [data-event-id]')).toHaveCount(1);

  // Todos in active, in-progress, and completed states (AC7): Send marks in_progress; the checkbox done.
  await openQuickSend('todo'); // the drawer starts closed after a relaunch (§22.2)
  for (const t of ['todo-active', 'todo-progress', 'todo-done']) {
    await page.locator('#todo-new').fill(t);
    await page.locator('#todo-add-btn').click();
    await expect(page.locator('.todo').filter({ hasText: t })).toHaveCount(1);
  }
  await page.locator('.todo').filter({ hasText: 'todo-progress' }).getByRole('button', { name: 'Send todo to agent' }).click();
  await page.locator('.todo').filter({ hasText: 'todo-done' }).getByRole('checkbox').click();

  // Activate Terminate and confirm; the confirmation states the deterministic count (AC3).
  await flowTerminate().click();
  await expect(confirmModal()).toBeVisible();
  await expect(confirmModal()).toContainText('3 todos');
  await confirmModal().locator('.confirm').click();

  // Flow returns to Not started (AC5), todos gone (AC7), capture cleared (AC6).
  await expect(flowControl()).toHaveText('Start');
  await expect(page.locator('#todo-list .todo')).toHaveCount(0); // scope to the drawer's real todo list
  await expect(page.locator('#monitor-blocks [data-event-id]')).toHaveCount(0);

  // Audit gained a termination entry (AC8).
  await expect
    .poll(() => (auditRunFiles(home, repo).length ? readAuditRun(home, repo, auditRunFiles(home, repo)[0]).events.map((e) => e.type) : []))
    .toContain('flow.terminated');

  // AC10: external agent-loop engine state untouched.
  expect(readFileSync(engineFile, 'utf8')).toBe('phase: impl\niteration: 3\n');

  // AC9: the shell process was neither interrupted nor killed — it still runs commands.
  await typeCommand('echo still-alive-after-terminate');
  await expect(termRows()).toContainText('still-alive-after-terminate');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('a begun run with no run record is held at the load error, and Terminate from that view returns it to Not started (§18.7.2 AC6)', { tag: '@ownapp' }, async () => {
  const repo = seedFlowRepo('agent-term-e2e-term-held-', 'groom');
  writeFileSync(join(flowHomeDir(repo), 'flow-state.yaml'), 'step: groom\nstatus: in_progress\ntitle: Held run\n');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-term-held-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(page.locator('#flow-strip .flow-error')).toBeVisible({ timeout: 10_000 });
  await flowTerminate().click();
  await expect(confirmModal()).toBeVisible();
  await confirmModal().locator('.confirm').click();

  await expect(flowControl()).toHaveText('Start');
  expect(load(readFileSync(join(flowHomeDir(repo), 'flow-state.yaml'), 'utf8'))).toEqual({ title: 'Held run' });

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

// §28.4.2 — a back-to-RED brief belongs to the run it was written in: Terminate abandons the run, so a restarted
// flow's slice 1 must never be handed the abandoned run's brief.
test('Terminate clears a pending back-to-RED slice brief (§28.4.2)', { tag: '@ownapp' }, async () => {
  const repo = seedFlowRepo('agent-term-e2e-term-brief-', 'groom');
  const briefFile = join(repo, '.agent-terminal', 'loop', 'slice-brief.yaml');
  mkdirSync(dirname(briefFile), { recursive: true });
  writeFileSync(briefFile, 'schema_version: 1\nslice: 1\nfrom_step: green\nbrief: cover the empty input\n');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-term-brief-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await flowControl().click();
  await expect(flowControl()).toHaveText('Advance');
  expect(existsSync(briefFile)).toBe(true);

  await flowTerminate().click();
  await expect(confirmModal()).toBeVisible();
  await confirmModal().locator('.confirm').click();
  await expect(flowControl()).toHaveText('Start');
  await expect.poll(() => existsSync(briefFile), { timeout: 10_000 }).toBe(false);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('Terminate with no todos: the confirmation states zero and still resets to Not started (#26 AC3)', { tag: '@ownapp' }, async () => {
  const repo = seedFlowRepo('agent-term-e2e-term-zero-', 'groom');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-term-zero-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await flowControl().click();
  await expect(flowControl()).toHaveText('Advance');

  await openQuickSend('todo'); // the drawer starts closed after a relaunch (§22.2)
  await expect(page.locator('#todo-list .todo')).toHaveCount(0); // scope to the drawer's real todo list

  await flowTerminate().click();
  await expect(confirmModal()).toBeVisible();
  await expect(confirmModal()).toContainText('0 todos');
  await confirmModal().locator('.confirm').click();

  await expect(flowControl()).toHaveText('Start');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('Terminate is keyboard-operable; focus moves into the dialog and Escape restores it (#26 AC13)', { tag: '@ownapp' }, async () => {
  const repo = seedFlowRepo('agent-term-e2e-term-kbd-', 'groom');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-term-kbd-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await flowControl().click();
  await expect(flowControl()).toHaveText('Advance');

  await flowTerminate().focus();
  await page.keyboard.press('Enter'); // operate by keyboard alone (WCAG 2.1.1)
  await expect(confirmModal()).toBeVisible();
  await expect(confirmModal()).toBeFocused(); // focus moved onto the dialog container (WCAG 2.4.3)

  await page.keyboard.press('Escape'); // dismiss with no change (AC13c / AC4)
  await expect(confirmModal()).toHaveCount(0);
  await expect(flowControl()).toHaveText('Advance'); // unchanged
  await expect(flowTerminate()).toBeFocused(); // focus restored to the Terminate control

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('after Terminate and relaunch the flow stays Not started and the next start opens a new audit run (#26 AC12/AC8)', { tag: '@ownapp' }, async () => {
  const repo = seedFlowRepo('agent-term-e2e-term-persist-', 'groom');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-term-persist-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await flowControl().click();
  await expect(flowControl()).toHaveText('Advance');
  await openQuickSend('todo'); // the drawer starts closed after a relaunch (§22.2)
  await page.locator('#todo-new').fill('persist-term-todo');
  await page.locator('#todo-add-btn').click();
  await expect(page.locator('.todo').filter({ hasText: 'persist-term-todo' })).toHaveCount(1);

  await flowTerminate().click();
  await confirmModal().locator('.confirm').click();
  await expect(flowControl()).toHaveText('Start');
  await expect.poll(() => auditRunFiles(home, repo).length).toBe(1);

  // Relaunch: the reset survives (AC12).
  await app.close();
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 }); // still not_started
  await openQuickSend('todo');
  await expect(page.locator('.todo').filter({ hasText: 'persist-term-todo' })).toHaveCount(0); // todos gone

  // The next start opens a NEW audit run: the finalized terminated run + a fresh one (AC8/AC12).
  await flowControl().click();
  await expect(flowControl()).toHaveText('Advance');
  await expect.poll(() => auditRunFiles(home, repo).length).toBe(2);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('flow:terminate is inert from Not started: resolves to the benign view and clears nothing (#26 AC2 handler guard)', { tag: '@ownapp' }, async () => {
  const repo = seedFlowRepo('agent-term-e2e-term-inert-', 'groom');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-term-inert-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  // Capture the app's own resolved repo key (§16.3) so the direct IPC call targets the live repo.
  const repoKeyPromise = page.evaluate(
    () => new Promise<string>((resolve) => window.monitor.onCwdChanged((m) => { if (m.repoKey) resolve(m.repoKey); })),
  );
  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 }); // not_started: the control is absent (AC2)
  await expect(flowTerminate()).toHaveCount(0);
  const repoKey = await repoKeyPromise;

  // Seed state that a destructive terminate would wipe: a repo todo + a captured block.
  await openQuickSend('todo'); // the drawer starts closed after a relaunch (§22.2)
  await page.locator('#todo-new').fill('inert-guard-todo');
  await page.locator('#todo-add-btn').click();
  await expect(page.locator('.todo').filter({ hasText: 'inert-guard-todo' })).toHaveCount(1);
  await page.evaluate(() => window.monitor.capture({ text: 'inert-guard captured', range: null, source: 'selection' }));
  await expect(page.locator('#monitor-blocks [data-event-id]')).toHaveCount(1);

  // Drive flow:terminate directly from not_started. The handler guard resolves to the benign current
  // view; remove the guard and the machine rejects the transition → the invoke (and this evaluate) reject.
  const status = await page.evaluate((k) => window.flow.terminate(k).then((v) => v.status), repoKey);
  expect(status).toBe('not_started');

  // Nothing cleared: flow still not_started, the todo and the capture both intact.
  await expect(flowControl()).toHaveText('Start');
  await expect(page.locator('.todo').filter({ hasText: 'inert-guard-todo' })).toHaveCount(1);
  await expect(page.locator('#monitor-blocks [data-event-id]')).toHaveCount(1);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test('flow:terminate is inert in the load-error state: it never wipes todos or capture (#26 AC2 handler guard)', { tag: '@ownapp' }, async () => {
  // A .git repo with NO flow.yaml + empty $HOME ⇒ the flow loads to the error state (§18.1). Unlike
  // not_started, the machine's terminate does NOT throw here — so without the pre-state guard the
  // handler would run todoStore.clear + store.clear and wipe an error-flow repo's todos and capture.
  const repo = mkdtempSync(join(tmpdir(), 'agent-term-e2e-term-err-'));
  mkdirSync(join(repo, '.git'), { recursive: true });
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-term-err-home-'));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  const repoKeyPromise = page.evaluate(
    () => new Promise<string>((resolve) => window.monitor.onCwdChanged((m) => { if (m.repoKey) resolve(m.repoKey); })),
  );
  await typeCommand(`cd "${repo}"`);
  await expect(page.locator('#flow-strip .flow-error')).toHaveText(/.+/, { timeout: 10_000 }); // error state
  await expect(flowTerminate()).toHaveCount(0); // the control is absent in load-error too (AC2)
  const repoKey = await repoKeyPromise;

  // Seed repo state that a destructive terminate would wipe.
  await openQuickSend('todo'); // the drawer starts closed after a relaunch (§22.2)
  await page.locator('#todo-new').fill('err-guard-todo');
  await page.locator('#todo-add-btn').click();
  await expect(page.locator('.todo').filter({ hasText: 'err-guard-todo' })).toHaveCount(1);
  await page.evaluate(() => window.monitor.capture({ text: 'err-guard captured', range: null, source: 'selection' }));
  await expect(page.locator('#monitor-blocks [data-event-id]')).toHaveCount(1);

  // Drive flow:terminate directly from the error state: the guard returns the benign error view and
  // clears nothing. Remove the guard and the todo + capture below would be wiped.
  const status = await page.evaluate((k) => window.flow.terminate(k).then((v) => v.status), repoKey);
  expect(status).toBe('error');

  await expect(page.locator('#flow-strip .flow-error')).toHaveText(/.+/); // still error
  await expect(page.locator('.todo').filter({ hasText: 'err-guard-todo' })).toHaveCount(1);
  await expect(page.locator('#monitor-blocks [data-event-id]')).toHaveCount(1);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

// ---- §23.4: launch-root resolution (root a launched instance at a target directory) ----

test('launching at a target directory roots the shell, viewer, and todo scope there — but the flow global dir stays at $HOME (§23.4/§18.1)', { tag: '@ownapp' }, async () => {
  // The caller-supplied target arrives over the OS process boundary (APP_LAUNCH_DIR), not an IPC
  // channel — so this drives the real launch input, not a fixture standing in for it.
  const launchDir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-term-e2e-launch-')));
  writeFileSync(join(launchDir, 'launch-marker.md'), '# launched here\n');
  // The flow GLOBAL dir is NOT a cwd surface: with a valid target L = launchDir ≠ $HOME, a global flow
  // resolves from $HOME, never from L. Pinned here by placing a competing flow under launchDir that
  // must NOT win and the real global under HOME that must — proving the launch target is the local-first
  // repo anchor's job, never the global one.
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agent-term-e2e-launch-home-')));
  mkdirSync(join(home, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(home, '.agent-terminal', 'flow.yaml'),
    'name: home-global-flow\nsteps:\n  - id: home-global-step\n    kind: manual\n',
  );
  mkdirSync(join(launchDir, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(launchDir, '.agent-terminal', 'flow.yaml'),
    'name: launch-local-flow\nsteps:\n  - id: launch-local-step\n    kind: manual\n',
  );
  const noFlowRepo = realpathSync(mkdtempSync(join(tmpdir(), 'agent-term-e2e-launch-noflow-')));
  mkdirSync(join(noFlowRepo, '.git'), { recursive: true });
  // afterEach owns the beforeEach `app`/userDataDir; this case needs its own launch (APP_LAUNCH_DIR
  // over the OS boundary, HOME=temp), so bind it locally and close+clean it in finally — never
  // double-close `app`, and never leak the fixtures on an assertion failure.
  const launched = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', APP_SUBMIT_DELAY_MS: '100', HOME: home, APP_LAUNCH_DIR: launchDir },
  });
  try {
    page = await launched.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
    await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

    // Artifact viewer root (§20.1) and todo/repo scope (§16.3) read the launch root, before any cd.
    expect(await page.evaluate(() => window.viewer.tree('curated').then((t) => t.root))).toBe(launchDir);
    expect(await page.evaluate(() => window.monitor.currentRepo())).toMatchObject({ repoKey: launchDir });
    await page.keyboard.press('Control+2');
    await expect(page.locator('[data-viewpane="2"]')).toBeVisible();
    await expect(page.locator('#artifacts .tree .f').filter({ hasText: 'launch-marker.md' })).toHaveCount(1);

    // At launch the cwd IS launchDir, so its LOCAL flow.yaml drives the strip — the local-first tier.
    await expect(flowStepName()).toHaveText('Launch local step', { timeout: 10_000 });

    // Shell cwd (§5): pwd reports the launch dir before any cd.
    await page.keyboard.press('Control+1');
    await typeCommand('pwd');
    await expect(
      page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${launchDir}\\s*$`) }),
    ).not.toHaveCount(0);

    // Flow global dir (§18.1) = $HOME, not L: cd into a repo with no local flow; the global flow
    // resolves from HOME (home-global-step), NOT the launch dir's local flow.
    await typeCommand(`cd "${noFlowRepo}"`);
    await expect(flowStepName()).toHaveText('Home global step', { timeout: 10_000 });
  } finally {
    await launched.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
    rmSync(launchDir, { recursive: true, force: true });
    rmSync(noFlowRepo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('launching at an unusable target falls back to $HOME across the surfaces (§23.4)', { tag: '@ownapp' }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agent-term-e2e-launch-home-')));
  writeFileSync(join(home, 'home-fallback-marker.md'), '# home fallback\n');
  // Flow global dir (§18.1) = $HOME unconditionally: a global flow under home must resolve for a repo
  // with no local flow, never the bogus launch target (which only the cwd surfaces fall back off of).
  mkdirSync(join(home, '.agent-terminal'), { recursive: true });
  writeFileSync(
    join(home, '.agent-terminal', 'flow.yaml'),
    'name: global-fallback-flow\nsteps:\n  - id: global-step\n    kind: manual\n',
  );
  const noFlowRepo = realpathSync(mkdtempSync(join(tmpdir(), 'agent-term-e2e-launch-norepo-')));
  mkdirSync(join(noFlowRepo, '.git'), { recursive: true });
  const bogus = join(home, 'does-not-exist-launch-target');
  // afterEach owns the beforeEach `app`/userDataDir; bind this case's HOME=temp launch locally and
  // close+clean it in finally so afterEach never double-closes `app` and the fixtures (incl. the
  // userData Electron writes under HOME=temp) never leak on an assertion failure.
  const launched = await electron.launch({
    args: ['out/main/index.js'],
    env: {
      ...process.env,
      APP_SHELL: 'bash',
      APP_SUBMIT_DELAY_MS: '100',
      HOME: home,
      APP_LAUNCH_DIR: bogus,
    },
  });
  try {
    page = await launched.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
    await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

    // Viewer + repo scope fall back to F (= $HOME), not the bogus target.
    expect(await page.evaluate(() => window.viewer.tree('curated').then((t) => t.root))).toBe(home);
    expect(await page.evaluate(() => window.monitor.currentRepo())).toMatchObject({ repoKey: home });
    await page.keyboard.press('Control+2');
    await expect(page.locator('#artifacts .tree .f').filter({ hasText: 'home-fallback-marker.md' })).toHaveCount(1);

    // Shell cwd falls back to F too.
    await page.keyboard.press('Control+1');
    await typeCommand('pwd');
    await expect(
      page.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${home}\\s*$`) }),
    ).not.toHaveCount(0);

    // Flow global dir (§18.1) = $HOME: cd into a repo with no local flow; the global flow under home
    // resolves — the bogus target never anchors the flow global dir.
    await typeCommand(`cd "${noFlowRepo}"`);
    await expect(flowStepName()).toHaveText('Global step', { timeout: 10_000 });
  } finally {
    await launched.close(); // HOME=temp ⇒ Electron writes userData under it; stop writes before removing it
    rmSync(home, { recursive: true, force: true });
    rmSync(noFlowRepo, { recursive: true, force: true });
  }
});

test('two concurrent instances each root at their own target directory (§23.4)', { tag: '@ownapp' }, async () => {
  const dirA = realpathSync(mkdtempSync(join(tmpdir(), 'agent-term-e2e-launch-A-')));
  const dirB = realpathSync(mkdtempSync(join(tmpdir(), 'agent-term-e2e-launch-B-')));
  writeFileSync(join(dirA, 'marker-A.md'), 'A\n');
  writeFileSync(join(dirB, 'marker-B.md'), 'B\n');
  const udA = mkdtempSync(join(tmpdir(), 'agent-term-e2e-ud-A-'));
  const udB = mkdtempSync(join(tmpdir(), 'agent-term-e2e-ud-B-'));
  // @ownapp: no harness instance exists. Both are locally owned and closed + cleaned in finally, so the
  // fixtures never leak on a failure — and this test hosts two Electrons, never a third it does not use.
  const appA = await electron.launch({
    args: ['out/main/index.js', `--user-data-dir=${udA}`],
    env: { ...process.env, APP_SHELL: 'bash', APP_SUBMIT_DELAY_MS: '100', APP_LAUNCH_DIR: dirA },
  });
  const appB = await electron.launch({
    args: ['out/main/index.js', `--user-data-dir=${udB}`],
    env: { ...process.env, APP_SHELL: 'bash', APP_SUBMIT_DELAY_MS: '100', APP_LAUNCH_DIR: dirB },
  });
  try {
    const pageA = await appA.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
    const pageB = await appB.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
    await expect(pageA.locator('.xterm-rows')).not.toHaveText('', { timeout: 15_000 });
    await expect(pageB.locator('.xterm-rows')).not.toHaveText('', { timeout: 15_000 });

    // Each viewer roots at its own dir — neither instance's root affected by the other.
    expect(await pageA.evaluate(() => window.viewer.tree('curated').then((t) => t.root))).toBe(dirA);
    expect(await pageB.evaluate(() => window.viewer.tree('curated').then((t) => t.root))).toBe(dirB);

    // Each shell sits in its own dir.
    await focusTerminal(pageA);
    await pageA.keyboard.type('pwd', { delay: 20 });
    await pageA.keyboard.press('Enter');
    await expect(
      pageA.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${dirA}\\s*$`) }),
    ).not.toHaveCount(0);
    await focusTerminal(pageB);
    await pageB.keyboard.type('pwd', { delay: 20 });
    await pageB.keyboard.press('Enter');
    await expect(
      pageB.locator('.xterm-rows > div').filter({ hasText: new RegExp(`^\\s*${dirB}\\s*$`) }),
    ).not.toHaveCount(0);
  } finally {
    await appA.close();
    await appB.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
    rmSync(udA, { recursive: true, force: true });
    rmSync(udB, { recursive: true, force: true });
  }
});

// ---- §23.4 / #25: the agent-terminal CLI launch shim (install in-app, launch a new instance) ----

function isExecutable(p: string): boolean {
  return (statSync(p).mode & 0o111) !== 0;
}

test('the in-app install action puts an executable agent-terminal on PATH; the instance stays open (§23.4)', { tag: '@ownapp' }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agent-term-e2e-cliinstall-home-')));
  app = await electron.launch({ args: ['out/main/index.js'], env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100' } });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });
  try {
    await page.locator('[data-viewbtn="4"]').click();
    await expect(page.locator('[data-viewpane="4"]')).toBeVisible();
    await page.locator('#cli-install-view button').click();

    const cmd = join(home, '.agent-terminal', 'bin', CLI_COMMAND_NAME);
    await expect.poll(() => existsSync(cmd)).toBe(true);
    expect(isExecutable(cmd)).toBe(true);
    await expect(page.locator('#cli-install-view [role="status"]')).toContainText('agent-terminal');

    // Disabling the focused button during install must not strand keyboard focus on <body> (WCAG 2.4.3).
    await expect
      .poll(() => page.evaluate(() => document.activeElement === document.querySelector('#cli-install-view button')))
      .toBe(true);

    // The original instance stays open and responsive after install.
    await page.locator('[data-viewbtn="1"]').click();
    await typeCommand('echo still-here');
    await expect(termRows()).toContainText('still-here');
  } finally {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  }
});

// ─── §28.3 — the `commit` gate side-effect, end-to-end (tracer bullet) ─────────────────────────────────
// A REAL git repo + a plan-loop whose approve gate declares a `commit` side-effect (swapped into a per-test
// CLAUDE_CONFIG_DIR copy of `example/`, so the shared `gh`-gate def other tests depend on is untouched). The
// fake-agent drives to a clean gate; approve fires the commit APP-SIDE, agent-uninvolved. The gate side-effect
// yaml is FLAT — `kind` + `label` are siblings (a nested `args:` would leave se.args.label undefined).
const gitIn = (repo: string, ...args: string[]): string =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
const gitCount = (repo: string): number => Number(gitIn(repo, 'rev-list', '--count', 'HEAD'));

// The shared prologue for a REAL git-repo flow tracer: a baseline commit carrying the given
// flow.yaml + flow-state.yaml (and optional §28.5.4 loop-capabilities.yaml) atop a pre-completed app
// bootstrap, with `.gitignore` excluding the engine state dirs so a tree-clean assertion survives
// advanceFlow's post-commit write. One home for the git-init/config/gitignore/seed/bootstrap boilerplate.
function seedFlowRepoBase(
  prefix: string,
  opts: { flowYaml?: string; flowState: string; capabilities?: string; seedTestFile?: string },
): { dir: string; g: (...args: string[]) => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const g = (...args: string[]): void => void execFileSync('git', args, { cwd: dir });
  g('init', '-q');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 'T');
  mkdirSync(join(dir, '.agent-terminal'), { recursive: true });
  writeFileSync(join(dir, '.gitignore'), '.agent-terminal/\n.agent-loop/\n');
  writeFileSync(join(dir, 'seed.txt'), 'seed\n');
  if (opts.capabilities !== undefined) writeFileSync(join(dir, 'loop-capabilities.yaml'), opts.capabilities);
  // §28.5.3 — a test-glob file committed INTO the baseline (default: none), so the GREEN frozen check
  // (baseline↔working-tree) sees a change when a later turn edits it.
  if (opts.seedTestFile !== undefined) {
    mkdirSync(join(dir, dirname(opts.seedTestFile)), { recursive: true });
    writeFileSync(join(dir, opts.seedTestFile), 'test("baseline", () => {});\n');
  }
  if (opts.flowYaml !== undefined) writeFileSync(join(dir, '.agent-terminal', 'flow.yaml'), opts.flowYaml);
  seedBundledStepLibrary(dir);
  writeFileSync(join(dir, '.agent-terminal', 'flow-state.yaml'), opts.flowState);
  seedCompletedAppBootstrap(dir);
  g('add', '-A');
  g('commit', '-qm', 'baseline');
  installBundledRunReviewers(dir, exampleConfigDir);
  return { dir, g };
}

// A §28.3/§28.5 commit tracer repo: the v2-gate flow (single `plan` step) atop the shared prologue, so the
// drive (canned via the fake git+gh) reaches a clean gate while the commit side-effect's delegated ops land
// in a genuine repo. `withChange` leaves one uncommitted file the commit will record; `capabilities` commits
// the §28.5.4 loop-capabilities.yaml the RED working-tree check sources its test globs from.
function seedCommitFlowRepo(prefix: string, opts: { withChange: boolean; capabilities?: string; seedTestFile?: string }): string {
  const { dir } = seedFlowRepoBase(prefix, {
    flowYaml:
      'name: v2-gate\nsteps:\n  - id: plan\n    kind: loop\n    loop: plan-loop\n    loop_namespace: app\n    inputs:\n      - name: ticket\n        type: github-ticket\n      - name: pr\n        type: pr\n  - id: done\n    kind: manual\n',
    flowState: 'step: plan\nstatus: not_started\ninputs:\n  ticket: "176"\n  pr: "77"\n',
    capabilities: opts.capabilities,
    seedTestFile: opts.seedTestFile,
  });
  if (opts.withChange) writeFileSync(join(dir, 'feature.ts'), 'export const x = 1;\n');
  return dir;
}

test('§28.3 — approve on a gate declaring a commit side-effect advances HEAD by exactly one with the phase label, tree clean, .gitignore untouched', { tag: '@ownapp' }, async () => {
  const repo = seedCommitFlowRepo('agent-term-e2e-commit-', { withChange: true });
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-commit-home-'));
  const cfg = seedCommitGateConfig('agent-term-e2e-commit-cfg-');
  installBundledRunReviewers(repo, cfg);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-commit-bin-', { realCommitOps: true });
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  const before = gitCount(repo);
  const gitignoreBefore = readFileSync(join(repo, '.gitignore'), 'utf8');

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');
  await loopReadout().click();
  await expect(loopPanel().locator('[data-gate-option="approve"]')).toBeVisible({ timeout: 10_000 });
  await loopPanel().locator('[data-gate-option="approve"]').click();

  // AC1 — the commit side-effect fired app-side: HEAD advanced by EXACTLY one carrying the declared label.
  await expect.poll(() => gitCount(repo), { timeout: 15_000 }).toBe(before + 1);
  expect(gitIn(repo, 'log', '-1', '--format=%s')).toBe('GREEN: s2-tracer');
  expect(gitIn(repo, 'status', '--porcelain')).toBe(''); // tree left clean (engine state gitignored)
  expect(gitIn(repo, 'show', '--name-only', '--format=', 'HEAD')).toContain('feature.ts');
  // AC2 — a pre-existing .gitignore is byte-for-byte unchanged.
  expect(readFileSync(join(repo, '.gitignore'), 'utf8')).toBe(gitignoreBefore);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
});

test('§28.3 / AC3 — approve with nothing to commit sends the controller a notice (not a loop error), opens no popup and does not advance HEAD', { tag: '@ownapp' }, async () => {
  const repo = seedCommitFlowRepo('agent-term-e2e-commit-noop-', { withChange: false }); // clean tree — nothing to stage
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-commit-noop-home-'));
  const cfg = seedCommitGateConfig('agent-term-e2e-commit-noop-cfg-');
  installBundledRunReviewers(repo, cfg);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-commit-noop-bin-', { realCommitOps: true });
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'complete', review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  const before = gitCount(repo);

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');
  await loopReadout().click();
  await expect(loopPanel().locator('[data-gate-option="approve"]')).toBeVisible({ timeout: 10_000 });
  await loopPanel().locator('[data-gate-option="approve"]').click();

  // AC3 — nothing to commit reaches the controller as a NOTICE (not a failure), no popup opens, and no empty commit is made.
  const controller = controllerOf(app);
  await expect.poll(() => controller.loopMessage(), { timeout: 15_000 }).toMatchObject({ kind: 'notice', reason: expect.stringContaining('nothing to commit') });
  await expect(page.locator('#flow-error-host .flow-modal')).toHaveCount(0);
  expect(gitCount(repo)).toBe(before); // HEAD did not advance — no empty commit

  controller.dismissLoopMessage(controller.loopMessage()!.id);
  await expect.poll(() => controller.loopMessage(), { timeout: 15_000 }).toBeNull();
  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
});

// ─── §28.5 — the RED loop, end-to-end (the S3 tracer bullet) ───────────────────────────────────────────
// A REAL git repo + the plan-loop set to `work.completion: red` whose approve gate declares a `commit` side-
// effect (so the phase commit records the §28.5.1 baseline). A `loop-capabilities.yaml` supplies the test
// globs the working-tree RED check sources. The fake-agent authors a test file + writes the phase-result file
// the completion:red gate classifies; the git shim delegates the real ops (add/commit/rev-list/ls-files/diff)
// to real git so HEAD genuinely advances and the working-tree test detection sees the added file.
const seedRedGateConfig = (prefix: string): string => seedCompletionGateConfig(prefix, 'red', 'RED: s3-tracer');

// The RED flow repo: seedCommitFlowRepo with NO pre-seeded change (the fake-agent authors the test file this
// turn — the untracked change the working-tree RED check sees and the approve commit records) plus a
// loop-capabilities.yaml (test globs = `tests/**`) baked into the baseline.
const seedRedFlowRepo = (prefix: string): string =>
  seedCommitFlowRepo(prefix, {
    withChange: false,
    capabilities: 'test_globs:\n  - tests/**\ntest_command: pnpm test\nbuild_command: pnpm run build\n',
  });

test('§28.5 — a RED loop completes on a newly-authored failing test + a failed-assertion result; approve advances HEAD by one and records the §28.5.1 baseline, the result file staying out of the tree', { tag: '@ownapp' }, async () => {
  const repo = seedRedFlowRepo('agent-term-e2e-red-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-red-home-'));
  const cfg = seedRedGateConfig('agent-term-e2e-red-cfg-');
  installBundledRunReviewers(repo, cfg);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-red-bin-', { realCommitOps: true });
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'red', resultOutcome: 'failed-assertion', writeTest: true, review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  const before = gitCount(repo);

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  // The RED work turn's failed-assertion result + the authored test satisfied the completion gate, so the loop
  // drove through review/consolidate to the clean gate (a passing result would have retried-then-errored).
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');
  await loopReadout().click();
  await expect(loopPanel().locator('[data-gate-option="approve"]')).toBeVisible({ timeout: 10_000 });
  await loopPanel().locator('[data-gate-option="approve"]').click();

  // approve fired the commit side-effect app-side: HEAD advanced by EXACTLY one carrying the RED label, and the
  // authored test file rode into that commit.
  await expect.poll(() => gitCount(repo), { timeout: 15_000 }).toBe(before + 1);
  const head = gitIn(repo, 'rev-parse', 'HEAD');
  expect(gitIn(repo, 'log', '-1', '--format=%s')).toBe('RED: s3-tracer');
  expect(gitIn(repo, 'show', '--name-only', '--format=', 'HEAD')).toContain('tests/red_added.test.ts');
  // AC3 versioned-both-directions: the raw phase-result is durably on disk under the loop area, but is NOT in
  // the commit (it lives under .agent-terminal/, gitignored + isUnderAppStateDir-excluded — CWE-200).
  expect(readFileSync(join(repo, APP_ARTIFACT_REL), 'utf8')).toContain('"outcome": "failed-assertion"'); // the classification
  // AND the RAW captured run itself (AC3's subject), kept beside it
  expect(readFileSync(join(repo, phaseOutputRel(APP_ARTIFACT_REL)), 'utf8')).toContain('AssertionError');
  expect(gitIn(repo, 'show', '--name-only', '--format=', 'HEAD')).not.toContain('plan.md');
  expect(gitIn(repo, 'show', '--name-only', '--format=', 'HEAD')).not.toContain('plan.output.txt');
  // §28.5.1 — approve recorded the baseline: the EXACT sha the side-effect made, under the decision's step.
  const baseline = readBaselineCommit(repo);
  expect(baseline?.sha).toBe(head);
  expect(baseline?.branch).toBe(gitIn(repo, 'rev-parse', '--abbrev-ref', 'HEAD'));

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
});

test('§28.5 / AC2 — a RED loop whose test PASSES never completes: it retries then routes out as a loop error, HEAD unchanged and no baseline recorded', { tag: '@ownapp' }, async () => {
  const repo = seedRedFlowRepo('agent-term-e2e-red-sad-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-red-sad-home-'));
  const cfg = seedRedGateConfig('agent-term-e2e-red-sad-cfg-');
  installBundledRunReviewers(repo, cfg);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-red-sad-bin-', { realCommitOps: true });
  // A test IS authored, but the fake classifies the run as `passed` — the RED gate requires failed-assertion.
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'red', resultOutcome: 'passed', writeTest: true, review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  const before = gitCount(repo);

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  // A passing result never satisfies the RED gate → the work turn retries once then routes out (initial + one
  // retry), never reaching a verdict. The failure is surfaced on the blocking loop-error dialog, never silent.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: error');
  expect(readIf(join(repo, '.agent-terminal', 'work-runs')).length).toBe(2);
  await expectLoopMessage('error');

  // AC2 — no clean gate was reached, so HEAD never advanced and no baseline was recorded.
  expect(gitCount(repo)).toBe(before);
  expect(readBaselineCommit(repo)).toBeNull();

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
});

// ─── §28.5.3 — the GREEN loop, end-to-end (the S4 tracer bullet) ───────────────────────────────────────
// The plan-loop set to `work.completion: green` whose approve gate commits. A loop-capabilities.yaml supplies
// the test globs; a test file (tests/frozen.test.ts) is committed INTO the baseline and its SHA recorded as
// the §28.5.1 baseline (simulating a completed RED phase). The fake-agent implements + writes a passed/built
// phase-result; the frozen check (baseline↔working-tree) detects a touched test as a NON-blocking flag.
const seedGreenGateConfig = (prefix: string): string => seedCompletionGateConfig(prefix, 'green', 'GREEN: s4-tracer');

// The GREEN flow repo: a committed tests/frozen.test.ts, capabilities (globs = tests/**), and the baseline SHA
// recorded under the `plan` step (the RED phase's product the GREEN frozen check diffs against).
const seedGreenFlowRepo = (prefix: string): string => {
  const dir = seedCommitFlowRepo(prefix, {
    withChange: false,
    capabilities: 'test_globs:\n  - tests/**\ntest_command: pnpm test\nbuild_command: pnpm run build\n',
    seedTestFile: 'tests/frozen.test.ts',
  });
  recordBaselineCommit(dir, gitIn(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), gitIn(dir, 'rev-parse', 'HEAD'));
  return dir;
};

test('§28.5.3 — a clean GREEN (passed + built, no test changed) completes and commits; the panel shows NO changed-test flag', { tag: '@ownapp' }, async () => {
  const repo = seedGreenFlowRepo('agent-term-e2e-green-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-green-home-'));
  const cfg = seedGreenGateConfig('agent-term-e2e-green-cfg-');
  installBundledRunReviewers(repo, cfg);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-green-bin-', { realCommitOps: true });
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'green', touchTest: false, review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  const before = gitCount(repo);

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  // passed+built + no test changed → the GREEN gate completed and the loop drove to the clean gate.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');
  await loopReadout().click();
  await expect(loopPanel().locator('[data-gate-option="approve"]')).toBeVisible({ timeout: 10_000 });
  // clean GREEN records an EMPTY flag, so the panel shows NO changed-test notice:
  await expect(loopPanel().locator('[data-changed-tests]')).toHaveCount(0);
  expect(readChangedTests(repo)).toEqual({ step: 'plan', paths: [] });
  await loopPanel().locator('[data-gate-option="approve"]').click();

  // approve fired the commit side-effect: HEAD advanced by one with the GREEN label, the impl file rode in.
  await expect.poll(() => gitCount(repo), { timeout: 15_000 }).toBe(before + 1);
  expect(gitIn(repo, 'log', '-1', '--format=%s')).toBe('GREEN: s4-tracer');
  expect(gitIn(repo, 'show', '--name-only', '--format=', 'HEAD')).toContain('feature.ts');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
});

test('§28.5.3 / AC2 — a GREEN turn that touches a test file STILL completes, and the changed-test flag is recorded + surfaced (detect-and-escalate)', { tag: '@ownapp' }, async () => {
  const repo = seedGreenFlowRepo('agent-term-e2e-green-flag-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-green-flag-home-'));
  const cfg = seedGreenGateConfig('agent-term-e2e-green-flag-cfg-');
  installBundledRunReviewers(repo, cfg);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-green-flag-bin-', { realCommitOps: true });
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'green', touchTest: true, review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  const before = gitCount(repo);

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  // the touched test did NOT block — the turn still completed and drove to the clean gate (§28.8.3).
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');
  await loopReadout().click();
  await expect(loopPanel().locator('[data-gate-option="approve"]')).toBeVisible({ timeout: 10_000 });
  // the changed-test flag was recorded (naming the touched test) AND surfaced in the panel notice:
  expect(readChangedTests(repo)?.paths).toContain('tests/frozen.test.ts');
  const notice = loopPanel().locator('[data-changed-tests]');
  await expect(notice).toBeVisible({ timeout: 10_000 });
  await expect(notice).toContainText('tests/frozen.test.ts');
  await loopPanel().locator('[data-gate-option="approve"]').click();

  // approve committed the change (HEAD+1, the touched test rode in) — the flag is a caution, not a block.
  await expect.poll(() => gitCount(repo), { timeout: 15_000 }).toBe(before + 1);
  expect(gitIn(repo, 'show', '--name-only', '--format=', 'HEAD')).toContain('tests/frozen.test.ts');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
});

test('§28.5.3 — a GREEN review-and-fix round that edits a test file after a clean work turn re-records the changed-test flag, surfaced at the gate', { tag: '@ownapp' }, async () => {
  const repo = seedGreenFlowRepo('agent-term-e2e-green-review-flag-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-green-review-flag-home-'));
  const cfg = seedGreenGateConfig('agent-term-e2e-green-review-flag-cfg-');
  installBundledRunReviewers(repo, cfg);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-green-review-flag-bin-', { realCommitOps: true });
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'green', touchTest: false, reviewTouchesTest: true, review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');
  await loopReadout().click();
  await expect(loopPanel().locator('[data-gate-option="approve"]')).toBeVisible({ timeout: 10_000 });
  expect(readChangedTests(repo)?.paths).toContain('tests/frozen.test.ts');
  const notice = loopPanel().locator('[data-changed-tests]');
  await expect(notice).toBeVisible({ timeout: 10_000 });
  await expect(notice).toContainText('tests/frozen.test.ts');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
});

test('§28.5.3 / AC3 — a GREEN turn whose tests do NOT pass never completes: it retries then routes out as a loop error, HEAD unchanged', { tag: '@ownapp' }, async () => {
  const repo = seedGreenFlowRepo('agent-term-e2e-green-sad-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-green-sad-home-'));
  const cfg = seedGreenGateConfig('agent-term-e2e-green-sad-cfg-');
  installBundledRunReviewers(repo, cfg);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-green-sad-bin-', { realCommitOps: true });
  // the impl "runs" but the fake classifies the outcome as failed-assertion — the GREEN gate requires `passed`.
  // (AC3's other half — a broken BUILD, `build: build-failed` — fails the same sync clause and is proven at the
  // integration layer by IT-GREEN-3b; the `buildOutcome` fake knob exercises it there, so it is not re-run e2e.)
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'green', resultOutcome: 'failed-assertion', touchTest: false, review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  const before = gitCount(repo);

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  // a non-passing outcome never satisfies the GREEN gate → the work turn retries once then routes out.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: error');
  expect(readIf(join(repo, '.agent-terminal', 'work-runs')).length).toBe(2);
  await expectLoopMessage('error');

  // AC3 — no clean gate was reached, so HEAD never advanced and no flag was recorded.
  expect(gitCount(repo)).toBe(before);
  expect(readChangedTests(repo)).toBeNull();

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
});

// ─── §28.5.3/§28.6 — the refactor loop, end-to-end (the S5 tracer bullet) ──────────────────────────────
// The plan-loop set to `work.completion: refactor` whose approve gate commits. The work turn is a `commits`
// turn; each review-and-fix ROUND writes a round-keyed phase-result the gate reads ({report ∧ passed}, softer
// than GREEN). The baseline (a committed tests/frozen.test.ts, its SHA recorded) stands in for a completed RED;
// the frozen check (baseline↔working-tree) flags a touched test as a NON-blocking caution.
const seedRefactorGateConfig = (prefix: string): string => seedCompletionGateConfig(prefix, 'refactor', 'refactor: s5-tracer');
const seedRefactorFlowRepo = (prefix: string): string => {
  const dir = seedCommitFlowRepo(prefix, {
    withChange: false,
    capabilities: 'test_globs:\n  - tests/**\ntest_command: pnpm test\nbuild_command: pnpm run build\n',
    seedTestFile: 'tests/frozen.test.ts',
  });
  recordBaselineCommit(dir, gitIn(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), gitIn(dir, 'rev-parse', 'HEAD'));
  return dir;
};

test('§28.5.3 / AC1 — a clean refactor round (report + passing result, no test changed) completes, drives to the gate, and commits', { tag: '@ownapp' }, async () => {
  const repo = seedRefactorFlowRepo('agent-term-e2e-refac-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-refac-home-'));
  const cfg = seedRefactorGateConfig('agent-term-e2e-refac-cfg-');
  installBundledRunReviewers(repo, cfg);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-refac-bin-', { realCommitOps: true });
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'refactor', touchTest: false, review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  const before = gitCount(repo);

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  // the refactor round's result classified `passed` → the round completed and the loop drove to the clean gate.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');
  await loopReadout().click();
  await expect(loopPanel().locator('[data-gate-option="approve"]')).toBeVisible({ timeout: 10_000 });
  // no test changed → an EMPTY flag, so the panel shows NO changed-test notice:
  await expect(loopPanel().locator('[data-changed-tests]')).toHaveCount(0);
  expect(readChangedTests(repo)).toEqual({ step: 'plan', paths: [] });
  await loopPanel().locator('[data-gate-option="approve"]').click();

  // approve fired the commit side-effect: HEAD+1 with the `refactor:` label, the refactored source rode in.
  await expect.poll(() => gitCount(repo), { timeout: 15_000 }).toBe(before + 1);
  expect(gitIn(repo, 'log', '-1', '--format=%s')).toBe('refactor: s5-tracer');
  expect(gitIn(repo, 'show', '--name-only', '--format=', 'HEAD')).toContain('feature.ts');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
});

test('§28.5.3 / AC3 — a refactor round that touches a test file STILL completes, and the changed-test flag is recorded + surfaced (detect-and-escalate)', { tag: '@ownapp' }, async () => {
  const repo = seedRefactorFlowRepo('agent-term-e2e-refac-flag-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-refac-flag-home-'));
  const cfg = seedRefactorGateConfig('agent-term-e2e-refac-flag-cfg-');
  installBundledRunReviewers(repo, cfg);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-refac-flag-bin-', { realCommitOps: true });
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'refactor', touchTest: true, review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  const before = gitCount(repo);

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  // the touched test did NOT block — the refactor round completed and drove to the clean gate (§28.8.3).
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('verdict: clean');
  await loopReadout().click();
  await expect(loopPanel().locator('[data-gate-option="approve"]')).toBeVisible({ timeout: 10_000 });
  // the changed-test flag was recorded (naming the touched test) AND surfaced in the phase-neutral panel notice:
  expect(readChangedTests(repo)?.paths).toContain('tests/frozen.test.ts');
  const notice = loopPanel().locator('[data-changed-tests]');
  await expect(notice).toBeVisible({ timeout: 10_000 });
  await expect(notice).toContainText('tests/frozen.test.ts');
  await expect(notice).not.toContainText('during GREEN'); // phase-neutral (this is a refactor round)
  await loopPanel().locator('[data-gate-option="approve"]').click();

  // approve committed the change (HEAD+1, the touched test rode in) — the flag is a caution, not a block.
  await expect.poll(() => gitCount(repo), { timeout: 15_000 }).toBe(before + 1);
  expect(gitIn(repo, 'show', '--name-only', '--format=', 'HEAD')).toContain('tests/frozen.test.ts');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
});

test('§28.5.3 / AC2 — a refactor round whose tests do NOT pass never completes: it retries then routes out as a loop error, HEAD unchanged', { tag: '@ownapp' }, async () => {
  const repo = seedRefactorFlowRepo('agent-term-e2e-refac-sad-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-refac-sad-home-'));
  const cfg = seedRefactorGateConfig('agent-term-e2e-refac-sad-cfg-');
  installBundledRunReviewers(repo, cfg);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-refac-sad-bin-', { realCommitOps: true });
  // the round writes a report but the fake classifies the result as failed-assertion — the gate requires `passed`.
  seedFakeAgentV2(binDir, { stepId: 'plan', artifactRel: APP_ARTIFACT_REL, work: 'refactor', resultOutcome: 'failed-assertion', touchTest: false, review: 'full' });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  const before = gitCount(repo);

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  // a non-passing result never satisfies the refactor round's gate → the round retries once then routes out.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 40_000 }).toContain('status: error');
  await expectLoopMessage('error');

  // AC2 — no clean gate was reached, so HEAD never advanced and no flag was recorded.
  expect(gitCount(repo)).toBe(before);
  expect(readChangedTests(repo)).toBeNull();

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
});

const V3_FLOW_SOURCE = join(process.cwd(), 'example', 'flows', 'feature-dev-v3', 'flow.yaml');

// A real-git repo carrying the shipped feature-dev-v3 flow.yaml, entered at `startStep` (default `plan`) with the
// groomed ticket planning reads; bootstrap pre-completed so every phase loop runs on this repo's one branch (the
// §28.5.1 slice key). With `catalogEntry` the flow is bound as that catalog entry under its name instead.
function seedV3ChainRepo(prefix: string, opts: { startStep?: string; catalogEntry?: { home: string; id: string; name: string }; editFlow?: (yaml: string) => string } = {}): string {
  const flowYaml = (opts.editFlow ?? ((y: string) => y))(readFileSync(V3_FLOW_SOURCE, 'utf8'));
  const entry = opts.catalogEntry;
  const { dir } = seedFlowRepoBase(prefix, {
    flowYaml: entry === undefined ? flowYaml : undefined,
    flowState: `step: ${opts.startStep ?? 'plan'}\nstatus: not_started\ninputs:\n  ticket: "176"\n  pr: "77"\n`,
    capabilities: 'test_globs:\n  - tests/**\ntest_command: pnpm test\nbuild_command: pnpm run build\n',
  });
  if (entry !== undefined) {
    writeCatalogEntry(entry.home, entry.id, flowYaml.replace(/^name:.*$/m, `name: ${JSON.stringify(entry.name)}`));
    seedBundledStepLibrary(entry.home);
    writeActiveFlow(dir, entry.id);
    installBundledRunReviewers(dir, exampleConfigDir, entry.home);
  }
  mkdirSync(join(dir, V3_ART), { recursive: true });
  writeFileSync(join(dir, V3_ART, 'groomed-ticket.md'), '# groomed\n');
  writeFileSync(join(dir, V3_ART, 'groom-intent.md'), '## MVP\n## Decision boundary\n');
  return dir;
}

// Inside the 60 s default test budget the callers run under, so a gate that never advances fails this poll by name.
const AUTO_GATE_PASS_MS = 30_000;

/** Wait for the flow to leave `auto` step `step` with no operator click, then require its decision be the engine's.
 *  `consumes` names the chained input the step's loop must record (§28.10 AC1) while it is the current step. */
async function passAutoGate(home: string, repo: string, step: string, consumes?: string): Promise<void> {
  if (consumes) {
    await expect
      .poll(() => readIf(appRunState(repo)), { timeout: AUTO_GATE_PASS_MS })
      .toMatch(new RegExp(`^step: ${step}$[\\s\\S]*chained_inputs:[\\s\\S]*?-\\s*${consumes}(?![\\w-])`, 'm'));
  }
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: AUTO_GATE_PASS_MS }).not.toContain(`step: ${step}\n`);
  // The audit recorder writes off the flow path, so the decision can land after the flow has moved on.
  const deciders = () =>
    auditRunFiles(home, repo).flatMap((f) =>
      stepWindowEvents(readAuditRun(home, repo, f).events, step).flatMap((e) =>
        e.type === 'command' && e.source === 'gate' && gateDecisionKind(e.cmd)?.kind === 'decision' ? [gateDecisionDecider(e.cmd)] : [],
      ),
    );
  await expect.poll(deciders, { message: step, timeout: AUTO_GATE_PASS_MS }).toEqual(['engine']);
}

/** Approve `human` step `step` once its gate is clean, and wait for the flow to leave it. */
async function approveHumanGate(repo: string, step: string): Promise<void> {
  await expect.poll(() => readIf(appRunState(repo)), { timeout: EPIC_GATE_WAIT.gate }).toMatch(new RegExp(`step: ${step}[\\s\\S]*verdict: clean`));
  if ((await loopReadout().getAttribute('aria-expanded')) !== 'true') await loopReadout().click();
  await loopPanel().locator('[data-gate-option="approve"]').click();
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: EPIC_GATE_WAIT.step }).not.toContain(`step: ${step}\n`);
}

// §28.4 D1+D2+D3 — end to end: the whole impl-slice×N chain. (D3) The plan step writes a `## Impl-slices` block with
// 1 entry, the operator's approval session rewrites it to 2, and each planning gate SOURCES its plan's count into the
// `slices` input (no manual seed) — the later count winning and driving the refactor loop-back. (D1) The re-entered
// slice-2 RED writes its OWN per-slice result artifact (`red-result.slice-2.json`), distinct from slice 1's
// `red-result.json`, rather than resuming slice 1's product. (D2/#123) The slice-2 RED entry CLEARS slice 1's
// baseline, so a stale same-branch baseline cannot leak into slice 2's frozen check. The per-slice file is surfaced
// in the loop viewer (#126).
test('§28.4 D1+D2+D3 — the approved plan sources the impl-slice count, and the loop-back re-entered RED starts a fresh slice (its own artifact + a cleared baseline), surfaced in the viewer', { tag: '@ownapp' }, async () => {
  test.setTimeout(chainBudget(9));
  const repo = seedV3ChainRepo('agent-term-e2e-slicen-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-slicen-home-'));
  const cfg = seedV3Config('agent-term-e2e-slicen-cfg-');
  installBundledRunReviewers(repo, cfg);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-slicen-bin-', { realCommitOps: true });
  // Slice 2's RED reports itself blocked, so its `auto` gate holds the step.
  seedV3GoalAgent(
    binDir,
    'fake-agent',
    { plan: v3PlanGoal(`# plan\n\n${exampleSlicePlan(1)}`), ...v3ImplGoals({ blocked: { red: 2 } }) },
    { 'plan-approve': v3PlanApproveWork(`# plan\n\n${exampleSlicePlan(2)}`) },
  );
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  await passAutoGate(home, repo, 'plan');
  expect(readIf(appFlowState(repo))).toMatch(/slices:\s*["']?1["']?/);
  await approveHumanGate(repo, 'plan-approve');
  expect(readIf(appFlowState(repo))).toMatch(/slices:\s*["']?2["']?/);
  for (const step of ['infra', 'red', 'green']) await passAutoGate(home, repo, step);
  // §28.4 D2 — slice 1's phase commits recorded a baseline on this branch (the "before" state the clear acts on).
  const baselineFile = join(repo, '.agent-terminal', 'loop', 'baseline-commit.yaml');
  expect(existsSync(baselineFile)).toBe(true);
  await passAutoGate(home, repo, 'refactor'); // loop-back → RED (slice 2)

  const artifacts = join(repo, V3_ART);
  await expect.poll(() => existsSync(join(artifacts, 'red-result.slice-2.json')), { timeout: 90_000 }).toBe(true);
  expect(existsSync(join(artifacts, 'red-result.json'))).toBe(true);
  // §28.4 D2/#123 — with no fresh baseline recorded, GREEN/refactor block (fail toward firing) rather than pass.
  expect(existsSync(baselineFile)).toBe(false);
  expect(readIf(appFlowState(repo))).toContain('step: red\n');

  // #126 — the per-slice artifact is surfaced in the loop viewer's tree.
  await page.locator('[data-viewbtn="2"]').click();
  await expect(page.locator('#artifacts .tree .f').filter({ hasText: 'red-result.slice-2.json' })).toHaveCount(1, { timeout: 30_000 });

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

// §28.4.1/§28.5.3 — a RED that finds a dependent increment the plan left inside its slice splits the slice in the
// plan, and approving RED re-sources the count from that plan, so the run loops back for the extra slice instead
// of ending one slice short. Wiring: RED gate approve → sourceSliceCount (red-loop declares the `plan` output) →
// flow.resolveInputs; then the refactor loop-back reads the new count.
test('§28.5.3 — a RED that splits its slice in the plan raises the slice count on approve, and the run loops back for the extra slice', { tag: '@ownapp' }, async () => {
  test.setTimeout(chainBudget(9));
  const repo = seedV3ChainRepo('agent-term-e2e-redsplit-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-redsplit-home-'));
  const cfg = seedV3Config('agent-term-e2e-redsplit-cfg-');
  installBundledRunReviewers(repo, cfg);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-redsplit-bin-', { realCommitOps: true });
  const splitPlan = `[ -f .agent-terminal/runs-red ] || printf %s '${b64(`# plan\n\n${exampleSlicePlan(2)}\n`)}' | base64 -d > ${V3_ART}/plan.md`;
  seedV3GoalAgent(
    binDir,
    'fake-agent',
    { plan: v3PlanGoal(`# plan\n\n${exampleSlicePlan(1)}`), ...v3ImplGoals({ before: { red: splitPlan }, blocked: { red: 2 } }) },
    { 'plan-approve': v3PlanApproveWork() },
  );
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  await passAutoGate(home, repo, 'plan');
  await approveHumanGate(repo, 'plan-approve');
  await passAutoGate(home, repo, 'infra');
  expect(readIf(appFlowState(repo))).toMatch(/slices:\s*["']?1["']?/);
  await passAutoGate(home, repo, 'red');
  expect(readIf(appFlowState(repo))).toMatch(/slices:\s*["']?2["']?/);
  await passAutoGate(home, repo, 'green');
  await passAutoGate(home, repo, 'refactor');

  await expect.poll(() => existsSync(join(repo, V3_ART, 'red-result.slice-2.json')), { timeout: 90_000 }).toBe(true);
  expect(readIf(appFlowState(repo))).toContain('step: red\n');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

// §28.4.1 — the RED gate re-sources the count, so a plan RED left malformed must not cut the run short: the count
// already sourced stands rather than falling to 1.
test('§28.4.1 — a RED that leaves the plan malformed keeps the slice count already sourced', { tag: '@ownapp' }, async () => {
  test.setTimeout(chainBudget(6));
  const repo = seedV3ChainRepo('agent-term-e2e-redkeep-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-redkeep-home-'));
  const cfg = seedV3Config('agent-term-e2e-redkeep-cfg-');
  installBundledRunReviewers(repo, cfg);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-redkeep-bin-', { realCommitOps: true });
  const malformedPlan = `printf %s '${b64('# plan\n\n## Impl-slices\n\n### Impl-slice 1 — no acceptance line\n')}' | base64 -d > ${V3_ART}/plan.md`;
  seedV3GoalAgent(
    binDir,
    'fake-agent',
    { plan: v3PlanGoal(`# plan\n\n${exampleSlicePlan(1)}`), ...v3ImplGoals({ before: { red: malformedPlan }, blocked: { green: 1 } }) },
    { 'plan-approve': v3PlanApproveWork(`# plan\n\n${exampleSlicePlan(2)}`) },
  );
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  await passAutoGate(home, repo, 'plan');
  await approveHumanGate(repo, 'plan-approve');
  await passAutoGate(home, repo, 'infra');
  expect(readIf(appFlowState(repo))).toMatch(/slices:\s*["']?2["']?/);
  await passAutoGate(home, repo, 'red');
  expect(readIf(appFlowState(repo))).toMatch(/slices:\s*["']?2["']?/);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

// §28.4.2 — the human back-to-red control, end to end: at a held GREEN phase gate of the shipped chain, clicking
// "Back to RED" sends the flow BACK to the slice's RED step (never forward), and the reopen is recorded as a §25 flow
// re-entry. This is the wiring the reopenSlice() transition was built for (loop-panel button →
// flow:appGateDecision → runAppGateDecision → reopenSlice → the flow machine), on a real chain, real phase gate.
test('§28.4.2 — back-to-red at a phase gate sends the flow back to the slice RED step, without advancing', { tag: '@ownapp' }, async () => {
  test.setTimeout(chainBudget(5));
  const repo = seedV3ChainRepo('agent-term-e2e-backtored-', { startStep: 'infra' });
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-backtored-home-'));
  const cfg = seedV3Config('agent-term-e2e-backtored-cfg-');
  installBundledRunReviewers(repo, cfg);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-backtored-bin-', { realCommitOps: true });
  seedV3GoalAgent(binDir, 'fake-agent', v3ImplGoals({ blocked: { green: 1 } })); // the `auto` GREEN gate holds for the operator
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click(); // Start → enter infra

  await passAutoGate(home, repo, 'infra');
  await passAutoGate(home, repo, 'red');
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: 30_000 }).toContain('step: green');

  // Reach the held GREEN gate; then, instead of approving, send the flow BACK TO RED.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 90_000 }).toContain('verdict: stop for a human');
  if ((await loopReadout().getAttribute('aria-expanded')) !== 'true') await loopReadout().click();
  const backToRed = loopPanel().locator('[data-gate-option="back-to-red"]');
  await expect(backToRed).toBeVisible({ timeout: 30_000 });
  await expect(backToRed).toHaveText('Back to Red'); // named after the flow's return step
  await backToRed.click();
  // The composer opens; submitting it empty is a plain reopen (the brief is optional).
  const composer = page.locator('#feedback-composer-host .flow-modal');
  await expect(composer).toBeVisible({ timeout: 10_000 });
  await expect(composer.locator('.confirm')).toHaveText('Back to Red'); // the composer is told the same return step
  await composer.locator('.confirm').click();
  await expect(composer).toHaveCount(0, { timeout: 15_000 });

  // §28.4.2 — the flow jumped BACKWARD to the slice's RED step (the repeat step's back_to), still in progress;
  // it did NOT advance to refactor. reopenSlice moves the flow only backward-or-self, never forward.
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: 30_000 }).toContain('step: red');
  expect(readIf(appFlowState(repo))).not.toContain('step: refactor');
  // §25 — the reopen is recorded as a flow re-entry: RED is entered a SECOND time (the first was the advance from infra).
  await expect.poll(() => auditRunFiles(home, repo).length, { timeout: 10_000 }).toBeGreaterThan(0);
  await expect
    .poll(
      () =>
        auditRunFiles(home, repo).reduce(
          (n, f) =>
            n +
            readAuditRun(home, repo, f).events.filter(
              (e) => e.type === 'step.entered' && (e as Extract<AuditEvent, { type: 'step.entered' }>).step === 'red',
            ).length,
          0,
        ),
      { timeout: 15_000 },
    )
    .toBeGreaterThanOrEqual(2);
  // §25 — the human back-to-red decision is recorded in the GREEN gate's step window, and not in the RED it reopened.
  const humanBackToRed = (step: string): number =>
    auditRunFiles(home, repo).reduce(
      (n, f) =>
        n +
        stepWindowEvents(readAuditRun(home, repo, f).events, step).filter(
          (e) =>
            e.type === 'command' &&
            e.source === 'gate' &&
            gateDecisionKind(e.cmd)?.kind === 'decision' &&
            gateDecisionDecider(e.cmd) === 'human' &&
            e.cmd.includes('back-to-red'),
        ).length,
      0,
    );
  await expect.poll(() => humanBackToRed('green'), { timeout: 15_000 }).toBe(1);
  expect(humanBackToRed('red')).toBe(0);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

// §28.4.2 — Back to RED with a brief, end to end: the composer opens from the GREEN gate, its brief rides the
// reopen, and every RED / GREEN / refactor goal session of the reopened slice is handed it; the refactor gate ends
// the slice and clears it, so the next loop's prompt carries no brief.
test('§28.4.2 — back-to-red with a brief delivers it to the slice RED, GREEN and refactor sessions, then clears it', { tag: '@ownapp' }, async () => {
  test.setTimeout(chainBudget(6));
  const repo = seedV3ChainRepo('agent-term-e2e-redbrief-', { startStep: 'red' }); // the slice phases are all this test needs
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-redbrief-home-'));
  const cfg = seedV3Config('agent-term-e2e-redbrief-cfg-');
  installBundledRunReviewers(repo, cfg);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-redbrief-bin-', { realCommitOps: true });
  seedV3GoalAgent(binDir, 'fake-agent', v3ImplGoals({ blocked: { green: 1 } })); // the `auto` GREEN gate holds for the operator
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();

  await passAutoGate(home, repo, 'red');
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: 30_000 }).toContain('step: green');

  const BRIEF = 'Cover the empty-input case the tests missed';
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 90_000 }).toContain('verdict: stop for a human');
  if ((await loopReadout().getAttribute('aria-expanded')) !== 'true') await loopReadout().click();
  await loopPanel().locator('[data-gate-option="back-to-red"]').click();
  const composer = page.locator('#feedback-composer-host .flow-modal');
  await expect(composer).toBeVisible({ timeout: 10_000 });
  await composer.locator('textarea').fill(BRIEF);
  await composer.locator('.confirm').click();
  await expect(composer).toHaveCount(0, { timeout: 15_000 });
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: 30_000 }).toContain('step: red');

  const briefFile = join(repo, '.agent-terminal', 'loop', 'slice-brief.yaml');
  for (const step of ['red', 'green', 'refactor']) await passAutoGate(home, repo, step);
  expect(existsSync(briefFile)).toBe(false); // the slice ended → the brief is cleared

  // The goal prompt of each phase's run after the reopen carried the brief; the loop after the slice is handed none.
  const prompt = (step: string, run: number): string => readIf(join(repo, '.agent-terminal', `goal-prompt.${step}.${run}.md`));
  for (const [step, run] of [['red', 2], ['green', 2], ['refactor', 1]] as const) expect(prompt(step, run), `${step} run ${run}`).toContain(BRIEF);
  await expect.poll(() => prompt('integration-slice', 1), { timeout: 90_000 }).not.toBe('');
  expect(prompt('integration-slice', 1)).not.toContain(BRIEF);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

// §28.4.2 — a flow whose back-to-red returns to a step that is no TDD phase: that step's session is handed the
// brief, told the work came back to it, and approving it clears the brief. The flow is this test's own input: the
// shipped chain without its slice steps, so impl-approve returns to infra, whose loop declares no work completion.
test('§28.4.2 — back-to-red to a step that is no TDD phase hands that step the brief and clears it when the step is approved', { tag: '@ownapp' }, async () => {
  test.setTimeout(chainBudget(4));
  const SLICE_STEPS = ['red', 'green', 'refactor', 'integration-slice'];
  const returnToInfra = (yaml: string): string => {
    const flow = load(yaml) as { steps: { id?: string; step?: string; repeat?: unknown }[] };
    const idOf = (st: { id?: string; step?: string }): string | undefined => st.id ?? st.step;
    flow.steps = flow.steps.filter((st) => !SLICE_STEPS.includes(idOf(st) ?? ''));
    for (const st of flow.steps) if (idOf(st) === 'impl-approve') st.repeat = { back_to: 'infra', count_input: 'never-repeats' };
    return dump(flow);
  };
  const repo = seedV3ChainRepo('agent-term-e2e-retbrief-', { startStep: 'infra', editFlow: returnToInfra });
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-retbrief-home-'));
  const cfg = seedV3Config('agent-term-e2e-retbrief-cfg-');
  installBundledRunReviewers(repo, cfg);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-retbrief-bin-', { realCommitOps: true });
  seedV3GoalAgent(binDir, 'fake-agent', v3ImplGoals(), {
    'impl-approve': `${v3Section('impl-approve')}; ${writePromptedArtifact(['## Needs your call', 'None.', completionMarker('impl-approve')])}`,
  });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: 10_000 });
  await typeCommand('fake-agent');
  await flowControl().click();
  await passAutoGate(home, repo, 'infra');

  const atImplApprove = async (): Promise<void> => {
    await expect.poll(() => readIf(appRunState(repo)), { timeout: EPIC_GATE_WAIT.gate }).toMatch(/step: impl-approve[\s\S]*verdict: clean/);
    if ((await loopReadout().getAttribute('aria-expanded')) !== 'true') await loopReadout().click();
  };
  await atImplApprove();
  const BRIEF = 'Cover the empty-input case the tests missed';
  const backTo = loopPanel().locator('[data-gate-option="back-to-red"]');
  await expect(backTo).toHaveText('Back to Infra');
  await backTo.click();
  const composer = page.locator('#feedback-composer-host .flow-modal');
  await expect(composer).toBeVisible({ timeout: 10_000 });
  await composer.locator('textarea').fill(BRIEF);
  await composer.locator('.confirm').click();
  await expect(composer).toHaveCount(0, { timeout: 15_000 });
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: EPIC_GATE_WAIT.step }).toContain('step: infra\n');

  const briefFile = join(repo, '.agent-terminal', 'loop', 'slice-brief.yaml');
  await passAutoGate(home, repo, 'infra');
  expect(existsSync(briefFile)).toBe(false); // its only reader was approved → the brief is cleared

  const prompt = (step: string, run: number): string => readIf(join(repo, '.agent-terminal', `goal-prompt.${step}.${run}.md`));
  expect(prompt('infra', 2)).toContain(BRIEF);
  expect(prompt('infra', 2)).toContain('back to the infra step from the impl-approve gate');
  expect(prompt('infra', 1)).not.toContain(BRIEF);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

// §28.7 / #124 Slice 2 — a repo seeded DIRECTLY at the plan-approve epic gate whose flow declares NO github-ticket
// input on any step, so computeRefs yields refs.ticket === null → refs.epic === null at the gate. Seeded statically
// (never driven live): a live pickup would call acceptBootstrap and install a trusted bootstrap whose issue would
// then supply refs.ticket, defeating the unresolvable-epic-issue reproduction. No bootstrap.yaml on disk. The gate
// reconstructs on cd from the persisted §27 run-state (a reached clean verdict + the def's declared options).
function seedEpicNoTicketGateRepo(prefix: string, subTickets = 2): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, '.git'), { recursive: true });
  const at = join(dir, '.agent-terminal');
  mkdirSync(join(at, 'loop', 'artifacts'), { recursive: true });
  writeFileSync(
    join(at, 'flow.yaml'),
    'name: epic-no-ticket\nsteps:\n  - id: plan-approve\n    kind: loop\n    loop: plan-approve-loop\n    loop_namespace: app\n  - id: done\n    kind: manual\n',
  );
  // Already ENTERED at plan-approve (in_progress), so no Start click is needed — hence no pickup runs and no
  // trusted bootstrap is installed; the epic issue ref stays unresolvable.
  writeFileSync(join(at, 'flow-state.yaml'), 'step: plan-approve\nstatus: in_progress\n');
  recordDisposition(dir, { source: 'non-catalog' });
  writeFileSync(
    join(at, 'loop', 'run-state.yaml'),
    `schema_version: ${APP_LOOP_STATE_SCHEMA}\nloop: plan-approve-loop\nstep: plan-approve\nturn_key: work-plan-approve\nstatus: complete\nverdict: clean\nround: 1\n`,
  );
  writeFileSync(join(at, 'loop', 'artifacts', 'plan.md'), `${exampleEpicPlan(subTickets)}\n`);
  installBundledRunReviewers(dir, exampleConfigDir);
  return dir;
}

test('§28.7 S8 / #124 — a well-formed epic plan with an unresolvable epic issue BLOCKS at approve, never silently advances', { tag: '@ownapp' }, async () => {
  const repo = seedEpicNoTicketGateRepo('agent-term-e2e-epicNoTicket-', 2);
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-epicNoTicket-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-epicNoTicket-bin-', { realCommitOps: true });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  // The gate reconstructs on cd — no live drive (see seedEpicNoTicketGateRepo). The panel classifies the seeded
  // plan an epic (the pre-approve label still offers the promotion — a documented Non-goal; #124 blocks at approve).
  await typeCommand(`cd "${repo}"`);
  await expect(loopReadout()).toBeVisible({ timeout: 15_000 });
  if ((await loopReadout().getAttribute('aria-expanded')) !== 'true') await loopReadout().click();
  await expect(loopPanel().locator('[data-epic-preview]')).toBeVisible({ timeout: 30_000 });
  await expect(loopPanel().locator('[data-gate-option="approve"]')).toBeVisible({ timeout: 10_000 });

  const promoMutationsBefore = ghPromotionMutations(logFile); // snapshot before the approve: the block must add none
  await loopPanel().locator('[data-gate-option="approve"]').click();
  // The gate settles into the BLOCKED state first — a blocking error that the epic issue is unresolvable. Anchoring
  // the negative checks on this visible settle keeps them from passing by racing ahead of a state that would advance.
  await expectLoopMessage('error', 'no resolvable epic issue');
  // #124 — no confirm-first preview was raised, nothing reached GitHub, and the flow HOLDS at plan-approve: the RED
  // here is the silent single-ticket accept that advanced the flow to `done`.
  await expect(page.getByRole('alertdialog').filter({ hasText: 'Create sub-ticket' })).toHaveCount(0); // the confirm dialog (its line items / confirm button), not any error text containing "create"
  await expect.poll(() => ghPromotionMutations(logFile), { timeout: 10_000 }).toEqual(promoMutationsBefore); // no create/edit/close
  await expect(loopPanel().locator('[data-gate-option="approve"]')).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: 10_000 }).toContain('step: plan-approve');
  // §25 — no preview event is pinned NON-vacuously at the unit + integration layers (this reconstruction path
  // Starts no flow, so it opens no audit run to read); the observable gate outcomes above are the e2e's job.

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

// ---- §28.7 S8 — the epic overlay: an epic-classified plan surfaces its sub-ticket split at the plan-approve gate ----
// A fake agent whose plan goal writes an EPIC-classified plan (exampleEpicPlan — the one authored grammar), and whose
// plan-approve session leaves it as is. Reused by the S8 slices; each drives to the plan-approve gate.
function seedEpicChainAgent(binDir: string, subTickets = 2): void {
  seedV3GoalAgent(binDir, 'fake-agent', { plan: v3PlanGoal(exampleEpicPlan(subTickets)) }, { 'plan-approve': v3PlanApproveWork() });
}

const EPIC_GATE_WAIT = { start: 10_000, gate: 90_000, step: 30_000 } as const;
const EPIC_GATE_DRIVE_MS = EPIC_GATE_WAIT.start + 2 * EPIC_GATE_WAIT.gate + EPIC_GATE_WAIT.step;

// Drive Start → plan advances on its own (`auto`) → plan-approve reaches its gate. Leaves the panel open at the
// plan-approve gate for the caller to inspect/act on.
async function driveToEpicPlanApproveGate(repo: string, home: string): Promise<void> {
  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: EPIC_GATE_WAIT.start });
  await typeCommand('fake-agent');
  await flowControl().click(); // Start → enter plan
  await passAutoGate(home, repo, 'plan');
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: EPIC_GATE_WAIT.step }).toContain('step: plan-approve');
  await expect.poll(() => readIf(appRunState(repo)), { timeout: EPIC_GATE_WAIT.gate }).toMatch(/step: plan-approve[\s\S]*verdict: clean/);
  if ((await loopReadout().getAttribute('aria-expanded')) !== 'true') await loopReadout().click();
}

// ---- §27.3 — feature-dev-v3 grooms in three steps: interview, one goal session, then the operator's approval ----
// The fake agent answers the interview and approval work prompts by their done-signal key, and the groom step by the
// one-line `/goal` command, keeping the prompt file that command names so the test can read what the session was told.
function seedGroomV3Agent(binDir: string): void {
  const doneRel = `.agent-terminal/loop/${TURN_DONE_FILENAME}`;
  const done = (key: string): string => `mkdir -p .agent-terminal/loop; printf '%s' '${key}' > ${doneRel}`;
  const art = '.agent-terminal/loop/artifacts';
  const write = (file: string, lines: string[]): string => `mkdir -p ${art}; printf '%s\\n' ${lines.map((l) => `'${l}'`).join(' ')} > ${art}/${file}`;
  // Leg 1 of the groom goal checkpoints; the leg after the compact finishes the groom.
  const finish = `${write('groomed-ticket.md', ['# Groomed ticket 176', completionMarker('groom')])}; ${write('groom-report.md', ['## Needs your call', 'None.', '## Groomer decisions', '1. kept', '## Review history', 'no findings'])}; ${goalProgressCmd('done')}`;
  const script =
    '#!/usr/bin/env bash\n' +
    'while IFS= read -r line; do\n  [ -z "$line" ] && continue\n  case "$line" in\n' +
    '    /clear) mkdir -p .agent-terminal; printf x >> .agent-terminal/clear-seen ;;\n' +
    '    /compact*) mkdir -p .agent-terminal; printf x >> .agent-terminal/compact-seen ;;\n' +
    `    /goal*) printf '%s\\n' "$line" >> .agent-terminal/goal-commands-seen; p=$(printf '%s' "$line" | grep -o '\\.agent-terminal/[^ ]*\\.md' | head -1); cp "$p" .agent-terminal/goal-prompt-seen.md; ${GOAL_LEG_CMD}; if [ "$leg" = 1 ]; then ${goalProgressCmd('checkpoint')}; else ${finish}; fi; ${GOAL_CHECK_CMD}; ${done('work-groom')} ;;\n` +
    `    *turn-done:work-groom-intent*) ${write('groom-intent.md', ['## MVP', '## Decision boundary', completionMarker('groom-intent')])}; ${done('work-groom-intent')} ;;\n` +
    `    *turn-done:work-groom-approve*) ${write('groom-summary.md', ['## Needs your call', 'None.', completionMarker('groom-approve')])}; ${done('work-groom-approve')} ;;\n` +
    '  esac\ndone\n';
  writeFileSync(join(binDir, 'fake-agent'), script, { mode: 0o755 });
}

test('§27.3 — feature-dev-v3 interviews, grooms in a goal session that runs its own reviewer and is compacted between legs, and moves on when the operator approves', { tag: '@ownapp' }, async () => {
  const { dir: repo } = seedFlowRepoBase('agent-term-e2e-groomv3-', {
    flowYaml: readFileSync(join(process.cwd(), 'example', 'flows', 'feature-dev-v3', 'flow.yaml'), 'utf8'),
    flowState: 'step: groom-intent\nstatus: not_started\ninputs:\n  ticket: "176"\n  pr: "77"\n',
  });
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-groomv3-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-groomv3-bin-', { realCommitOps: true });
  seedGroomV3Agent(binDir);
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: EPIC_GATE_WAIT.start });
  await typeCommand('fake-agent');
  await flowControl().click();
  await passAutoGate(home, repo, 'groom-intent');
  await passAutoGate(home, repo, 'groom');

  // The groom step was a `/goal` command whose prompt file told the session to run the step's own reviewer. Its
  // first leg checkpointed, so the app compacted the session and started leg 2, which finished the groom.
  const goals = readIf(join(repo, '.agent-terminal', 'goal-commands-seen')).trim().split('\n');
  expect(goals).toHaveLength(2);
  expect(goals[0]).toMatch(/^\/goal .*for leg 1 .*turn-done:work-groom\)/);
  expect(goals[1]).toMatch(/^\/goal .*for leg 2 .*turn-done:work-groom\)/);
  // Both legs ran the progress check their prompt handed them (the real bundled checker), and it passed.
  const checks = readIf(join(repo, '.agent-terminal', 'checker-log'));
  expect(checks.match(/OK: \.agent-terminal\/loop\/goal-progress\.[0-9a-f]{8}\.json/g)).toHaveLength(2);
  expect(checks).not.toContain('exit=1');
  expect(readIf(join(repo, '.agent-terminal', 'compact-seen'))).toBe('x');
  expect(readIf(join(repo, '.agent-terminal', 'goal-prompt-seen.md'))).toMatch(/subagent_type: \S+/);

  // The approval step stops for the operator, and approve takes the flow on to planning.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: EPIC_GATE_WAIT.gate }).toMatch(/step: groom-approve[\s\S]*verdict: clean/);
  if ((await loopReadout().getAttribute('aria-expanded')) !== 'true') await loopReadout().click();
  await loopPanel().locator('[data-gate-option="approve"]').click();
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: EPIC_GATE_WAIT.step }).toContain('step: plan\n');
  // §28.10 AC1 — planning consumes the approved groomed ticket as a chained input.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: EPIC_GATE_WAIT.step }).toMatch(/^step: plan$[\s\S]*chained_inputs:[\s\S]*?-\s*groomed-ticket(?![\w-])/m);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('§27.12 — a stalled goal session shows how to get it going, and the session it resumes stops its auto step for a human when it is blocked', { tag: '@ownapp' }, async () => {
  const { dir: repo } = seedFlowRepoBase('agent-term-e2e-stallv3-', {
    flowYaml: readFileSync(join(process.cwd(), 'example', 'flows', 'feature-dev-v3', 'flow.yaml'), 'utf8'),
    flowState: 'step: groom-intent\nstatus: not_started\ninputs:\n  ticket: "176"\n  pr: "77"\n',
  });
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-stallv3-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-stallv3-bin-', { realCommitOps: true });
  // The groom goal says nothing until the operator tells it to write its turn-done file; it then reports itself blocked.
  const blocked = `mkdir -p .agent-terminal/loop; printf '{"leg": 1, "status": "blocked", "blocked": "The ticket asks for two exports."}\\n' > "$gp"; mkdir -p .agent-terminal/loop; printf '%s' 'work-groom' > .agent-terminal/loop/${TURN_DONE_FILENAME}`;
  seedV3GoalAgent(binDir, 'fake-agent', {}, { 'groom-intent': V3_GROOM_INTENT }, [`    *"write the turn-done file now"*) ${blocked} ;;\n`]);
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', APP_TURN_TIMEOUT_MS: '4000', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: EPIC_GATE_WAIT.start });
  await typeCommand('fake-agent');
  await flowControl().click();
  await passAutoGate(home, repo, 'groom-intent');

  // The goal session goes quiet: the panel says how to get it going again, without restarting anything.
  if ((await loopReadout().getAttribute('aria-expanded')) !== 'true') await loopReadout().click();
  const help = loopPanel().locator('[data-stall-help]');
  await expect(help).toBeVisible({ timeout: 30_000 });
  await expect(help.locator('[data-stall-prompt]')).toContainText(['Carry on with your instructions.', 'If you have finished, write the turn-done file now.']);
  expect(readIf(join(repo, '.agent-terminal', 'goal-commands-seen')).trim().split('\n')).toHaveLength(1);

  // The operator types one of those to the agent; the session writes its turn-done file and the step goes on.
  await expectLoopMessage('error');
  await loopPanel().locator('[data-loop-close]').click();
  await typeCommand('If you have finished, write the turn-done file now.');
  if ((await loopReadout().getAttribute('aria-expanded')) !== 'true') await loopReadout().click();
  await expect(help).toBeHidden({ timeout: 30_000 });
  // It reported itself blocked, so its auto step stops for a human with the reason it gave.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 30_000 }).toMatch(/verdict: stop for a human[\s\S]*verdict_reason: The ticket asks for two exports\./);
  await expect(loopPanel()).toContainText('The ticket asks for two exports.', { timeout: 30_000 });
  expect(readIf(appFlowState(repo))).toContain('step: groom\n');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('§27.3 — once the operator resolves a blocked goal session in the session, its rewritten done-signal takes the step on through its auto gate', { tag: '@ownapp' }, async () => {
  const { dir: repo } = seedFlowRepoBase('agent-term-e2e-unblock-', {
    flowYaml: readFileSync(join(process.cwd(), 'example', 'flows', 'feature-dev-v3', 'flow.yaml'), 'utf8'),
    flowState: 'step: groom-intent\nstatus: not_started\ninputs:\n  ticket: "176"\n  pr: "77"\n',
  });
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-unblock-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-unblock-bin-', { realCommitOps: true });
  // The groom goal blocks on a question; once the operator answers it in the session, it finishes the goal and
  // rewrites its progress file and then its turn-done file.
  const blocked = `printf '{"leg": 1, "status": "blocked", "blocked": "The ticket asks for two exports."}\\n' > "$gp"`;
  const resolved =
    `${writeV3('groomed-ticket.md', ['# Groomed ticket 176', completionMarker('groom')])}; ` +
    `${writeV3('groom-report.md', ['## Needs your call', 'None.', '## Groomer decisions', '1. one export', '## Review history', 'no findings'])}; ` +
    `${goalProgressCmd('done')}; printf '%s' 'work-groom' > .agent-terminal/loop/${TURN_DONE_FILENAME}`;
  seedV3GoalAgent(binDir, 'fake-agent', { groom: blocked }, { 'groom-intent': V3_GROOM_INTENT }, [
    `    *"not a turn."*) printf ready > .agent-terminal/gate-question-ready ;;\n`,
    `    *"Ship one export"*) ${resolved} ;;\n`,
  ]);
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: EPIC_GATE_WAIT.start });
  await typeCommand('fake-agent');
  await flowControl().click();
  await passAutoGate(home, repo, 'groom-intent');
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 30_000 }).toMatch(/verdict: stop for a human[\s\S]*verdict_reason: The ticket asks for two exports\./);

  await expect.poll(() => readIf(join(repo, '.agent-terminal/gate-question-ready'))).toBe('ready');
  await typeCommand('Ship one export. Carry on.');
  await passAutoGate(home, repo, 'groom');
  expect(readIf(appFlowState(repo))).toContain('step: groom-approve\n');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

// Without shell integration there is no command span, so the agent is read from the terminal's foreground process.
for (const integration of ['1', '0']) test(`§27.4 — under Codex, detected from what the terminal runs (shell integration ${integration === '1' ? 'on' : 'off'}), a goal session spawns its reviewers as their Codex agents`, { tag: '@ownapp' }, async () => {
  const { dir: repo } = seedFlowRepoBase('agent-term-e2e-codexv3-', {
    flowYaml: readFileSync(join(process.cwd(), 'example', 'flows', 'feature-dev-v3', 'flow.yaml'), 'utf8'),
    flowState: 'step: groom-intent\nstatus: not_started\ninputs:\n  ticket: "176"\n  pr: "77"\n',
  });
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-codexv3-home-'));
  const codexHome = mkdtempSync(join(tmpdir(), 'agent-term-e2e-codexv3-codex-'));
  mkdirSync(join(codexHome, 'agents'));
  for (const agent of planReviewerAgents(join(process.cwd(), 'example', 'loops-v2'), CODEX_REVIEWER_AGENT)) writeFileSync(join(codexHome, 'agents', agent.rel), agent.bytes());
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-codexv3-bin-', { realCommitOps: true });
  seedV3GoalAgent(binDir, 'codex-impl', {}, { 'groom-intent': V3_GROOM_INTENT });
  // Laid out as an npm install: `codex` runs the package's entry script under node, which runs the agent.
  const entry = join(binDir, 'lib', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, `const c = require('child_process').spawn('bash', [${JSON.stringify(join(binDir, 'codex-impl'))}], { stdio: 'inherit' });\nc.on('exit', (code) => process.exit(code ?? 0));\n`);
  writeFileSync(join(binDir, 'codex'), `#!/usr/bin/env bash\nexec node ${JSON.stringify(entry)}\n`, { mode: 0o755 });
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', APP_SHELL_INTEGRATION: integration, APP_LAUNCH_DIR: repo, HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, CODEX_HOME: codexHome, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: EPIC_GATE_WAIT.start });
  await typeCommand('codex');
  await flowControl().click();
  await passAutoGate(home, repo, 'groom-intent');

  await expect.poll(() => readIf(join(repo, '.agent-terminal', 'goal-prompt-seen.md')), { timeout: 30_000 }).toMatch(/agent: [a-z0-9_]+__[a-z0-9_]+/);
  expect(readIf(join(repo, '.agent-terminal', 'goal-prompt-seen.md'))).not.toContain('subagent_type');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(codexHome, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

/** The shared example config with each of ROUND_PHASE_LOOPS as feature-dev-v3 ships it, a goal session. */
function seedV3Config(prefix: string): string {
  const cfg = mkdtempSync(join(tmpdir(), prefix));
  cpSync(exampleConfigDir, cfg, { recursive: true });
  for (const l of ROUND_PHASE_LOOPS) {
    const dst = join(cfg, 'loops-v2', l);
    rmSync(dst, { recursive: true, force: true });
    cpSync(join(process.cwd(), 'example', 'loops-v2', 'feature-dev-v3', l), dst, { recursive: true });
  }
  return cfg;
}

test('§27.3/#212 — feature-dev-v3 plans and implements in goal sessions that review their own work, compacts them between legs, approves the plan once, lets the operator send the slice back to RED from the final approval, and finishes on approve', { tag: '@ownapp' }, async () => {
  test.setTimeout(chainBudget(13));
  const repo = seedV3ChainRepo('agent-term-e2e-implv3-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-implv3-home-'));
  const cfg = seedV3Config('agent-term-e2e-implv3-cfg-');
  installBundledRunReviewers(repo, cfg);
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-implv3-bin-', { realCommitOps: true });
  const implReport = (): string => readIf(join(repo, V3_ART, 'impl-report.md'));
  seedV3GoalAgent(
    binDir,
    'fake-agent',
    {
      // The plan session's first leg runs out of passes; the leg after the compact writes a plan of 2 impl-slices.
      plan: `if [ "$leg" = 1 ]; then ${goalProgressCmd('checkpoint')}; else ${v3PlanGoal(`# plan\n\n${exampleSlicePlan(2)}`)}; fi`,
      // GREEN's first leg runs out of passes; the leg after the compact finishes it.
      ...v3ImplGoals({ checkpointFirstLeg: ['green'] }),
    },
    {
      // The operator narrows the plan to 1 impl-slice in the approval session, so approving it re-sources the count.
      'plan-approve': v3PlanApproveWork(`# plan\n\n${exampleSlicePlan(1)}`),
      'impl-approve': `${v3Section('impl-approve')}; ${writePromptedArtifact(['## Needs your call', 'None.', completionMarker('impl-approve')])}`,
    },
  );
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: cfg, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await typeCommand(`cd "${repo}"`);
  await expect(flowControl()).toHaveText('Start', { timeout: EPIC_GATE_WAIT.start });
  await typeCommand('fake-agent');
  await flowControl().click();
  // Planning reaches its one human gate without stopping, the session told to run its own reviewers.
  await passAutoGate(home, repo, 'plan');
  expect(readIf(appFlowState(repo))).toMatch(/slices:\s*["']?2["']?/);
  expect(readIf(join(repo, '.agent-terminal', 'goal-prompts-seen'))).toMatch(/subagent_type: \S+/);
  await approveHumanGate(repo, 'plan-approve');
  await expect.poll(() => readIf(appFlowState(repo))).toMatch(/slices:\s*["']?1["']?/);
  // §28.10 AC1 — each implementation step consumes the approved plan as a chained input.
  const implSteps = ['infra', 'red', 'green', 'refactor', 'integration-slice'];
  for (const step of implSteps) await passAutoGate(home, repo, step, 'plan');

  // Planning and every implementation step were goal sessions; the plan's and GREEN's each took two legs with a compact between them.
  const goals = readIf(join(repo, '.agent-terminal', 'goal-commands-seen')).trim().split('\n');
  for (const step of ['plan', 'green']) expect(goals.filter((g) => g.includes(`turn-done:work-${step})`)).map((g) => /for leg (\d+)/.exec(g)?.[1]), step).toEqual(['1', '2']);
  expect(readIf(join(repo, '.agent-terminal', 'compacts-seen')).split('\n').filter((c) => c.includes('.agent-terminal/loop/goal-progress.'))).toHaveLength(2);
  for (const step of ['infra', 'red', 'green', 'refactor', 'integration-slice']) {
    expect(goals.some((g) => g.includes(`turn-done:work-${step})`)), step).toBe(true);
    expect(readIf(join(repo, '.agent-terminal', 'goal-prompts-seen'))).toContain(`${V3_ART}/impl-report/${step}.md`);
  }
  // §27.10 — the app assembled impl-report.md from the section files, in flow order, handing it to each next step.
  const stepsInReport = (): string[] => implReport().split('\n').filter((l) => l.startsWith('## ')).map((l) => l.slice(3));
  await expect.poll(stepsInReport, { timeout: EPIC_GATE_WAIT.gate }).toEqual([...implSteps, 'impl-approve']);
  expect(implReport()).toContain('run 1 of red');
  // §27.12 — each session ran the real bundled check its prompt handed it, after writing its file, and
  // every check passed: each goal session's progress and result.
  const checks = readIf(join(repo, '.agent-terminal', 'checker-log'));
  for (const file of [
    /goal-progress\.[0-9a-f]{8}\.json/,
    /artifacts\/red-result\.json/,
    /artifacts\/green-result\.json/,
    /refactor-result\.[0-9a-f]{8}\.json/,
  ]) {
    expect(checks, checks).toMatch(new RegExp(`OK: \\S*${file.source}`));
  }
  expect(checks).not.toContain('exit=1');

  // The one human gate presents it all. The operator first sends the slice back to RED with a brief: the
  // slice's steps run again, each session told the brief, and the implementation comes back for approval.
  const atImplApprove = async (): Promise<void> => {
    await expect.poll(() => readIf(appRunState(repo)), { timeout: EPIC_GATE_WAIT.gate }).toMatch(/step: impl-approve[\s\S]*verdict: clean/);
    if ((await loopReadout().getAttribute('aria-expanded')) !== 'true') await loopReadout().click();
  };
  await atImplApprove();
  const BRIEF = 'Cover the empty-input case the tests missed';
  const promptsAtReopen = readIf(join(repo, '.agent-terminal', 'goal-prompts-seen')).length;
  await loopPanel().locator('[data-gate-option="back-to-red"]').click();
  const composer = page.locator('#feedback-composer-host .flow-modal');
  await expect(composer).toBeVisible({ timeout: 10_000 });
  await composer.locator('textarea').fill(BRIEF);
  await composer.locator('.confirm').click();
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: EPIC_GATE_WAIT.step }).toContain('step: red\n');
  for (const step of ['red', 'green', 'refactor', 'integration-slice']) await passAutoGate(home, repo, step);
  expect(readIf(join(repo, '.agent-terminal', 'goal-prompts-seen')).slice(promptsAtReopen)).toContain(BRIEF);
  await atImplApprove();
  // Each step that ran again replaced only its own section; infra's first and only run is still there.
  expect(stepsInReport()).toEqual([...implSteps, 'impl-approve']);
  for (const step of ['red', 'green', 'refactor', 'integration-slice', 'impl-approve']) {
    expect(implReport()).toContain(`run 2 of ${step}`);
    expect(implReport()).not.toContain(`run 1 of ${step}`);
  }
  expect(implReport()).toContain('run 1 of infra');
  await loopPanel().locator('[data-gate-option="approve"]').click();
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: EPIC_GATE_WAIT.step }).toContain('step: finalize');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(cfg, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('§28.7 S8 — an epic-classified plan surfaces its sub-ticket split at the plan-approve gate', { tag: '@ownapp' }, async () => {
  const repo = seedV3ChainRepo('agent-term-e2e-epicA-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-epicA-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-epicA-bin-', { realCommitOps: true });
  seedEpicChainAgent(binDir, 3);
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await driveToEpicPlanApproveGate(repo, home);

  // The plan the agent wrote is classified an epic → the panel names every sub-ticket promotion will create.
  await expect(loopPanel().locator('[data-epic-preview]')).toBeVisible({ timeout: 30_000 });
  await expect(loopPanel().locator('[data-epic-subticket]')).toHaveCount(3);
  await expect(loopPanel()).toContainText('Slice 1 of the feature');
  await expect(loopPanel()).toContainText('Slice 3 of the feature');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('§28.7 S8 — approving an epic plan raises a confirm-first preview; declining creates nothing', { tag: '@ownapp' }, async () => {
  const repo = seedV3ChainRepo('agent-term-e2e-epicB-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-epicB-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-epicB-bin-', { realCommitOps: true });
  seedEpicChainAgent(binDir, 2);
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await driveToEpicPlanApproveGate(repo, home);

  // Approve the epic plan → the confirm-first preview is raised (nothing has reached GitHub yet).
  await loopPanel().locator('[data-gate-option="approve"]').click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await expect(dialog).toContainText('Create sub-ticket: Slice 1 of the feature');
  await expect(dialog).toContainText('Create sub-ticket: Slice 2 of the feature');
  await expect(dialog).toContainText('Add tracking checklist to epic #176');
  await expect(dialog).toContainText('Close epic planning PR #4242'); // the bootstrap-created planning PR (the gate ref)
  // AC1 — before anything reaches GitHub: no sub-ticket has been created at preview time.
  expect(readGhLog(logFile)).not.toContain('issue create');

  // Decline → the promotion is dropped, nothing is created, and the gate is still actionable.
  await dialog.locator('.pill.cancel').click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });
  expect(readGhLog(logFile)).not.toContain('issue create');
  await expect(loopPanel().locator('[data-gate-option="approve"]')).toBeVisible();
  expect(readIf(appFlowState(repo))).toContain('step: plan-approve'); // not advanced/terminated on decline

  // Approve again and CONFIRM this time → the promotion runs, the gate is accepted, and the epic flow stands down.
  await loopPanel().locator('[data-gate-option="approve"]').click();
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await dialog.locator('.pill.danger.confirm').click();
  await expect.poll(() => readGhLog(logFile), { timeout: 30_000 }).toContain('issue create'); // the chain is created now
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 15_000 }).toContain('status: accepted');
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: 15_000 }).not.toContain('step: plan-approve'); // stood down

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('§28.7 S8 — confirming an epic plan creates the stacked sub-ticket chain + tracking issue (AC2)', { tag: '@ownapp' }, async () => {
  const repo = seedV3ChainRepo('agent-term-e2e-epicC-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-epicC-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-epicC-bin-', { realCommitOps: true });
  seedEpicChainAgent(binDir, 2);
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile, FAKE_GH_STRICT_LABELS: '1' }, // a repo with none of the promotion's labels
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await driveToEpicPlanApproveGate(repo, home);
  await loopPanel().locator('[data-gate-option="approve"]').click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await dialog.locator('.pill.danger.confirm').click();

  // AC2 — the chain exists on GitHub. Wait for the PR close, the STRICTLY-LAST op (creation → labels → epic
  // append → close, all awaited in order), so every per-issue sink below is guaranteed flushed before it is read.
  await expect.poll(() => readIf(`${logFile}.issue-seq`).trim(), { timeout: 30_000 }).toBe('502');
  await expect.poll(() => existsSync(`${logFile}.pr-4242-closed`), { timeout: 30_000 }).toBe(true);

  // Each sub-ticket carries its plan slice VERBATIM + the epic link + the REAL preceding number (plan preserved).
  expect(readIf(`${logFile}.issue-body.501`)).toContain('Plan for slice 1: the thin vertical that delivers criterion 1 end to end.');
  expect(readIf(`${logFile}.issue-body.501`)).toContain('Epic: #176');
  expect(readIf(`${logFile}.issue-body.501`)).toContain('Preceding sub-ticket: none');
  expect(readIf(`${logFile}.issue-body.502`)).toContain('Plan for slice 2: the thin vertical that delivers criterion 2 end to end.');
  expect(readIf(`${logFile}.issue-body.502`)).toContain('Preceding sub-ticket: #501'); // the REAL preceding issue number

  // Uniform labels — every sub-ticket subticket + ready, none assigned.
  for (const n of [501, 502]) {
    expect(readIf(`${logFile}.issue-label.${n}`)).toContain('agent-loop/subticket');
    expect(readIf(`${logFile}.issue-label.${n}`)).toContain('agent-loop/ready');
  }
  expect(readIf(`${logFile}.issue-assignee`)).not.toContain('501'); // no sub-ticket assigned (uniform siblings)
  // The repo had none of the labels: the promotion created them before labelling any sub-ticket.
  expect(readIf(`${logFile}.labels`).split('\n')).toEqual(expect.arrayContaining(['agent-loop/subticket', 'agent-loop/ready']));

  // The epic became a tracking issue: its original body preserved as a prefix, the checklist appended.
  const epicBody = readIf(`${logFile}.issue-body.176`);
  expect(epicBody).toContain('Original epic intent — do not overwrite.');
  expect(epicBody).toContain('- [ ] #501 — Slice 1 of the feature');
  expect(epicBody).toContain('- [ ] #502 — Slice 2 of the feature');

  await expect.poll(() => readIf(appFlowState(repo)), { timeout: 15_000 }).not.toContain('step: plan-approve'); // stood down

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

// #167 AC 2 (§18.7.5)
const EPIC_X = { id: 'epic-x-catalog-id', name: 'Epic X Flow Name' } as const;
const EPIC_PIN_GREEN_MS = 16_100;
const EPIC_PIN_WAIT = { firstPaint: 15_000, dialog: 15_000, chain: 30_000 } as const;
const EPIC_PIN_STALLED_WAITS_MS =
  WINDOW_TIMEOUT_MS + EPIC_PIN_WAIT.firstPaint + EPIC_GATE_DRIVE_MS + EPIC_PIN_WAIT.dialog + 2 * EPIC_PIN_WAIT.chain;

test('promoting an epic from a run bound to catalog flow X records neither X\'s ID nor its name on any sub-ticket (#167 AC 2 / §18.7.5)', { tag: '@ownapp' }, async () => {
  test.setTimeout(Math.ceil((3 * EPIC_PIN_GREEN_MS + EPIC_PIN_STALLED_WAITS_MS) / 30_000) * 30_000);
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-167-epic-home-'));
  const repo = seedV3ChainRepo('agent-term-e2e-167-epic-', { catalogEntry: { home, ...EPIC_X } });
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-167-epic-bin-', { realCommitOps: true });
  seedEpicChainAgent(binDir, 2);
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: {
      ...process.env,
      APP_SHELL: 'bash',
      HOME: home,
      APP_HOME_DIR: home,
      APP_SUBMIT_DELAY_MS: '100',
      CLAUDE_CONFIG_DIR: exampleConfigDir,
      PATH: `${binDir}:${process.env.PATH}`,
      FAKE_GHGIT_LOG: logFile,
    },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: EPIC_PIN_WAIT.firstPaint });

  await driveToEpicPlanApproveGate(repo, home);
  expect(readRunBinding(repo), 'the run is bound to catalog flow X').toEqual({ source: 'catalog', tier: 'global', id: EPIC_X.id });
  const plan = readIf(join(repo, '.agent-terminal', 'loop', 'artifacts', 'plan.md'));
  expect(plan, 'the epic plan was written').toContain('Slice 1 of the feature');
  for (const needle of Object.values(EPIC_X)) expect(plan, `the epic plan never names ${needle}`).not.toContain(needle);

  await loopPanel().locator('[data-gate-option="approve"]').click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible({ timeout: EPIC_PIN_WAIT.dialog });
  await dialog.locator('.pill.danger.confirm').click();
  await expect.poll(() => readIf(`${logFile}.issue-seq`).trim(), { timeout: EPIC_PIN_WAIT.chain }).toBe('502');
  await expect.poll(() => existsSync(`${logFile}.pr-4242-closed`), { timeout: EPIC_PIN_WAIT.chain }).toBe(true);

  const createLines = readGhLog(logFile).split('\n').filter((line) => line.startsWith('gh issue create'));
  expect(createLines, 'exactly two sub-tickets were created').toHaveLength(2);
  for (const n of [501, 502]) {
    const body = readIf(`${logFile}.issue-body.${n}`);
    const labels = readIf(`${logFile}.issue-label.${n}`);
    expect(body, `sub-ticket #${n} has a body`).not.toBe('');
    expect(labels, `sub-ticket #${n} has labels`).not.toBe('');
    for (const needle of Object.values(EPIC_X)) {
      expect.soft(body, `sub-ticket #${n}'s body records no ${needle}`).not.toContain(needle);
      expect.soft(labels, `sub-ticket #${n}'s labels record no ${needle}`).not.toContain(needle);
    }
  }
  for (const line of createLines) {
    for (const needle of Object.values(EPIC_X)) expect.soft(line, `no sub-ticket 'gh issue create' call records ${needle}`).not.toContain(needle);
  }

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('§28.7 — a sub-ticket label the repo lacks and cannot create is reported for the operator to create, before anything reaches GitHub', { tag: '@ownapp' }, async () => {
  const repo = seedV3ChainRepo('agent-term-e2e-epicLbl-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-epicLbl-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-epicLbl-bin-', { realCommitOps: true });
  seedEpicChainAgent(binDir, 2);
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile, FAKE_GH_STRICT_LABELS: '1', FAKE_GH_LABEL_CREATE_FAIL: '1' },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await driveToEpicPlanApproveGate(repo, home);
  await loopPanel().locator('[data-gate-option="approve"]').click();
  const preview = page.getByRole('alertdialog');
  await expect(preview).toBeVisible({ timeout: 15_000 });
  const mutationsBeforeConfirm = ghPromotionMutations(logFile);
  await preview.locator('.pill.danger.confirm').click();

  await expectLoopMessage('error', 'gh label create agent-loop/subticket');
  expect(ghPromotionMutations(logFile)).toEqual(mutationsBeforeConfirm);
  expect(existsSync(join(repo, '.agent-terminal', 'loop', 'promotion-176.yaml'))).toBe(false);
  expect(readIf(appFlowState(repo))).toContain('step: plan-approve'); // the gate stays re-decidable

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('§28.7 S8 / #124 — a corrupt promotion record BLOCKS at approve, BEFORE any confirm preview (AC3 fail-safe)', { tag: '@ownapp' }, async () => {
  const repo = seedV3ChainRepo('agent-term-e2e-epicD-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-epicD-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-epicD-bin-', { realCommitOps: true });
  seedEpicChainAgent(binDir, 2);
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await driveToEpicPlanApproveGate(repo, home);
  // A leftover, unreadable promotion record (e.g. a partial prior run left garbage). The resumable store is the
  // SOLE guard against duplicate public issues, so #124 refuses at approve — before the confirm preview is raised.
  writeFileSync(join(repo, '.agent-terminal', 'loop', 'promotion-176.yaml'), 'this: is: not: valid: yaml: [\n');

  const promoMutationsBefore = ghPromotionMutations(logFile); // snapshot before the approve: the block must add none
  await loopPanel().locator('[data-gate-option="approve"]').click();
  // The gate settles into the BLOCKED state first — the error naming the record unreadable. Anchoring the negative
  // checks on this visible settle keeps them from passing by racing ahead of a confirm dialog that would still render.
  await expectLoopMessage('error', 'unreadable');
  // #124 — no confirm-first preview was ever raised: the "Create …" confirm dialog does not appear.
  await expect(page.getByRole('alertdialog').filter({ hasText: 'Create sub-ticket' })).toHaveCount(0); // the confirm dialog (its line items / confirm button), not any error text containing "create"
  // Nothing reached GitHub, the gate is NOT accepted (still actionable), and the flow holds at plan-approve.
  await expect.poll(() => ghPromotionMutations(logFile), { timeout: 10_000 }).toEqual(promoMutationsBefore); // no create/edit/close
  await expect(loopPanel().locator('[data-gate-option="approve"]')).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: 10_000 }).toContain('step: plan-approve');
  // §25 — the reconstructed timeline records NO preview event (the block fired no `epic-promotion-preview` cmd).
  await expect.poll(() => epicPreviewAuditCount(home, repo), { timeout: 10_000 }).toBe(0);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

test('§28.7 S8 / #124 — a readable but STALE promotion record BLOCKS at approve through the real wiring, BEFORE any confirm preview', { tag: '@ownapp' }, async () => {
  const repo = seedV3ChainRepo('agent-term-e2e-epicStale-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-epicStale-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-epicStale-bin-', { realCommitOps: true });
  seedEpicChainAgent(binDir, 2);
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await driveToEpicPlanApproveGate(repo, home);
  // A READABLE partial-promotion record whose recorded split has diverged from the plan (an index the current
  // plan no longer carries). This exercises the REAL gate wiring — readEpicPromotion + promotionRecordStale in
  // index.ts, not an injected stub — so a deleted stale branch would raise the preview here and fail this test.
  writeFileSync(
    join(repo, '.agent-terminal', 'loop', 'promotion-176.yaml'),
    `schema_version: ${APP_LOOP_STATE_SCHEMA}\nepic: 176\ncreated:\n  - index: 99\n    issue: 599\n    title: A slice the current plan does not have\ntracking_appended: false\npr_closed: false\n`,
  );

  const promoMutationsBefore = ghPromotionMutations(logFile); // snapshot before the approve: the block must add none
  await loopPanel().locator('[data-gate-option="approve"]').click();
  // The gate settles into the BLOCKED state first — the error naming the diverged partial promotion. Anchoring the
  // negative checks on this visible settle keeps them from passing by racing ahead of a preview that would still render.
  await expectLoopMessage('error', 'partial promotion');
  // #124 — no confirm-first preview was ever raised: the "Create …" confirm dialog does not appear.
  await expect(page.getByRole('alertdialog').filter({ hasText: 'Create sub-ticket' })).toHaveCount(0); // the confirm dialog (its line items / confirm button), not any error text containing "create"
  // Nothing reached GitHub, the gate is NOT accepted (still actionable), and the flow holds at plan-approve.
  await expect.poll(() => ghPromotionMutations(logFile), { timeout: 10_000 }).toEqual(promoMutationsBefore); // no create/edit/close
  await expect(loopPanel().locator('[data-gate-option="approve"]')).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: 10_000 }).toContain('step: plan-approve');
  // §25 — the reconstructed timeline records NO preview event (the block fired no `epic-promotion-preview` cmd).
  await expect.poll(() => epicPreviewAuditCount(home, repo), { timeout: 10_000 }).toBe(0);

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});

// ---- §28.7/§28.10 S8 — the epic overlay end-to-end: an epic plan fans out into a stacked sub-ticket chain ----
test('§28.7 S8 — the shipped flow promotes an epic plan end-to-end: preview (AC1) → confirm → the stacked chain + tracking issue exist and are recorded (AC2/AC3)', { tag: '@ownapp' }, async () => {
  const repo = seedV3ChainRepo('agent-term-e2e-epicE2E-');
  const home = mkdtempSync(join(tmpdir(), 'agent-term-e2e-epicE2E-home-'));
  const { binDir, logFile } = seedFakeGhGit('agent-term-e2e-epicE2E-bin-', { realCommitOps: true });
  seedEpicChainAgent(binDir, 3);
  app = await electron.launch({
    args: ['out/main/index.js'],
    env: { ...process.env, APP_SHELL: 'bash', HOME: home, APP_SUBMIT_DELAY_MS: '100', CLAUDE_CONFIG_DIR: exampleConfigDir, PATH: `${binDir}:${process.env.PATH}`, FAKE_GHGIT_LOG: logFile },
  });
  page = await app.firstWindow({ timeout: WINDOW_TIMEOUT_MS });
  await expect(termRows()).not.toHaveText('', { timeout: 15_000 });

  await driveToEpicPlanApproveGate(repo, home);

  // AC1 — the classification is surfaced at the gate: the panel names every sub-ticket the split will create.
  await expect(loopPanel().locator('[data-epic-preview]')).toBeVisible({ timeout: 30_000 });
  await expect(loopPanel().locator('[data-epic-subticket]')).toHaveCount(3);

  // AC1 — approving raises the confirm-first preview naming every GitHub mutation, BEFORE anything reaches GitHub.
  await loopPanel().locator('[data-gate-option="approve"]').click();
  const dialog = page.getByRole('alertdialog').filter({ hasText: 'Create 3 sub-tickets' });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  for (const n of [1, 2, 3]) await expect(dialog).toContainText(`Create sub-ticket: Slice ${n} of the feature`);
  await expect(dialog).toContainText('Add tracking checklist to epic #176');
  await expect(dialog).toContainText('Close epic planning PR #4242');
  expect(readGhLog(logFile)).not.toContain('issue create'); // nothing on GitHub yet
  // §25 iff — the clean path DID raise the preview, so the reconstructed timeline records the preview event
  // (the positive half of the #124 block tests' negative assertion, so the pin can never pass vacuously).
  await expect.poll(() => epicPreviewAuditCount(home, repo), { timeout: 10_000 }).toBeGreaterThan(0);

  // Confirm → AC2: the chain exists on GitHub. Wait on the strictly-last op (PR close) so every sink is flushed.
  await dialog.locator('.pill.danger.confirm').click();
  await expect.poll(() => readIf(`${logFile}.issue-seq`).trim(), { timeout: 30_000 }).toBe('503');
  await expect.poll(() => existsSync(`${logFile}.pr-4242-closed`), { timeout: 30_000 }).toBe(true);

  // AC2 — each sub-ticket is self-contained (plan slice verbatim + epic link) and STACKED (the real preceding #).
  for (const [n, issue] of [[1, 501], [2, 502], [3, 503]] as const) {
    expect(readIf(`${logFile}.issue-body.${issue}`)).toContain(`Plan for slice ${n}: the thin vertical that delivers criterion ${n} end to end.`);
    expect(readIf(`${logFile}.issue-body.${issue}`)).toContain('Epic: #176');
    expect(readIf(`${logFile}.issue-label.${issue}`)).toContain('agent-loop/subticket');
    expect(readIf(`${logFile}.issue-label.${issue}`)).toContain('agent-loop/ready');
  }
  expect(readIf(`${logFile}.issue-body.501`)).toContain('Preceding sub-ticket: none');
  expect(readIf(`${logFile}.issue-body.502`)).toContain('Preceding sub-ticket: #501');
  expect(readIf(`${logFile}.issue-body.503`)).toContain('Preceding sub-ticket: #502'); // stacked on the prior slice

  // AC2 — the epic is a tracking issue: original body preserved, the checklist of the whole chain appended.
  const epicBody = readIf(`${logFile}.issue-body.176`);
  expect(epicBody).toContain('Original epic intent — do not overwrite.');
  for (const [n, issue] of [[1, 501], [2, 502], [3, 503]] as const) expect(epicBody).toContain(`- [ ] #${issue} — Slice ${n} of the feature`);

  // AC3 — the promotion is recorded resumably (the substrate that makes a re-run create nothing): the per-epic
  // store names the epic, every created sub-ticket (with its title), and the completed append + PR-close flags.
  const store = readIf(join(repo, '.agent-terminal', 'loop', 'promotion-176.yaml'));
  expect(store).toContain('epic: 176');
  for (const issue of [501, 502, 503]) expect(store).toContain(`issue: ${issue}`);
  expect(store).toContain('tracking_appended: true');
  expect(store).toContain('pr_closed: true');

  // The epic flow stood down (terminated), and the gate was accepted.
  await expect.poll(() => readIf(appRunState(repo)), { timeout: 15_000 }).toContain('status: accepted');
  await expect.poll(() => readIf(appFlowState(repo)), { timeout: 15_000 }).not.toContain('step: plan-approve');

  await app.close();
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});
