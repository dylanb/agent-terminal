import { test, expect } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createControllerDesktopHarness } from './controllerDesktop';
import { observeStatus, STATUS_BUDGET_MS } from './controllerStatusObservation';
import { autoGateFlowYaml, seedTrustedFlow } from './autoGateHarness';
import { cardLocator, statusRowLocator } from '../helpers/controllerCards';

const terminalTarget = { kind: 'development' as const, entry: resolve('out/main/index.js') };
const controllerTarget = { kind: 'development' as const, entry: resolve('out/main/controller.js') };
const STAGE_STATUS = { unassigned: /^Unassigned$/, assigned: /^(?:Working|Idle)$/, completed: /^Completed$/ } as const;

for (const stage of ['unassigned', 'assigned', 'completed'] as const) {
  test(`real terminal publishes ${stage} independently of ticket and activity`, { tag: '@ownapp' }, async () => {
    test.setTimeout(120_000);
    const h = await createControllerDesktopHarness();
    const repo = h.fixture.repositories[0];
    try {
      mkdirSync(join(repo, '.agent-terminal'), { recursive: true });
      seedTrustedFlow(h.fixture.home, repo, 'status-delivery', autoGateFlowYaml([{ id: 'implement', kind: 'manual' }], 'status-delivery'));
      writeFileSync(join(repo, '.agent-terminal', 'flow-state.yaml'), 'step: implement\nstatus: not_started\n');
      const controller = await h.launch(controllerTarget, h.fixture.nonGit);
      let status = await observeStatus(controller.page, repo, { stage: /unassigned/i, activity: /\b(?:working|idle)\b|activity unavailable/i, ticket: /no flow run started/i }, { start: 'registration' });
      const terminal = await h.launch(terminalTarget, repo);
      const control = terminal.page.locator('#flow-strip .flow-control');
      await expect(control).toHaveText('Start');
      if (stage !== 'unassigned') {
        status = await observeStatus(controller.page, repo, { stage: /\b(?:working|idle)\b/i, activity: /\b(?:working|idle)\b|activity unavailable/i, ticket: /no ticket/i });
        await control.click();
        await expect(control).toHaveText('Advance');
      }
      if (stage === 'completed') {
        status = await observeStatus(controller.page, repo, { stage: /completed/i, activity: /\b(?:working|idle)\b|activity unavailable/i, ticket: /no ticket/i });
        await control.click();
        await expect(control).toHaveText('Restart');
      }
      const pane = cardLocator(controller.page, repo);
      const { shown } = await status();
      expect.soft({ [`${stage} shown`]: shown.stage }).toEqual({ [`${stage} shown`]: true });
      expect.soft({ ['activity shown']: shown.activity }).toEqual({ ['activity shown']: true });
      expect.soft({ ['ticket availability shown']: shown.ticket }).toEqual({ ['ticket availability shown']: true });
      await expect.soft(statusRowLocator(pane)).toHaveText(STAGE_STATUS[stage], { timeout: STATUS_BUDGET_MS });
      if (stage !== 'unassigned') await expect.soft(pane).not.toContainText(/unassigned/i);
      await expect.soft(pane).not.toContainText(/needs? (?:a )?human/i);
    } finally { await h.dispose(); }
  });
}

test('real flow advancement updates only its fixed terminal pane', { tag: '@ownapp' }, async () => {
  test.setTimeout(180_000);
  const h = await createControllerDesktopHarness();
  const [left, right] = h.fixture.repositories;
  try {
    for (const [index, repo] of [left, right].entries()) {
      mkdirSync(join(repo, '.agent-terminal'), { recursive: true });
      seedTrustedFlow(h.fixture.home, repo, `delivery-${index}`, autoGateFlowYaml([{ id: `first-${index}`, kind: 'manual' }, { id: `second-${index}`, kind: 'manual' }], `delivery-${index}`));
      writeFileSync(join(repo, '.agent-terminal', 'flow-state.yaml'), `step: first-${index}\nstatus: not_started\n`);
    }
    const controller = await h.launch(controllerTarget, h.fixture.nonGit);
    const terminals = [await h.launch(terminalTarget, left), await h.launch(terminalTarget, right)];
    for (const terminal of terminals) {
      const control = terminal.page.locator('#flow-strip .flow-control');
      await expect(control).toHaveText('Start');
      await control.click();
      await expect(control).toHaveText('Advance');
    }
    await terminals[0].page.locator('#flow-strip .flow-control').click();
    await expect(terminals[0].page.locator('#flow-strip')).toContainText('Second 0');
    const leftPane = cardLocator(controller.page, left);
    const rightPane = cardLocator(controller.page, right);
    await expect.soft(leftPane).toContainText('Second 0', { timeout: STATUS_BUDGET_MS });
    await expect.soft(leftPane).toContainText('delivery-0', { timeout: STATUS_BUDGET_MS });
    await expect.soft(rightPane).toContainText('First 1', { timeout: STATUS_BUDGET_MS });
    await expect.soft(rightPane).toContainText('delivery-1', { timeout: STATUS_BUDGET_MS });
    await expect.soft(leftPane).not.toContainText(/First 0|First 1|Second 1/);
    await expect.soft(rightPane).not.toContainText(/Second 0|First 0/);
  } finally { await h.dispose(); }
});

test('hidden terminal flow changes reach the controller including source dispatch', { tag: '@ownapp' }, async () => {
  test.setTimeout(120_000);
  const h = await createControllerDesktopHarness();
  const repo = h.fixture.repositories[0];
  try {
    mkdirSync(join(repo, '.agent-terminal'), { recursive: true });
    seedTrustedFlow(h.fixture.home, repo, 'timed-flow', autoGateFlowYaml([{ id: 'prepare', kind: 'manual' }, { id: 'measure', kind: 'manual' }], 'timed-flow'));
    writeFileSync(join(repo, '.agent-terminal', 'flow-state.yaml'), 'step: prepare\nstatus: not_started\n');
    const controller = await h.launch(controllerTarget, h.fixture.nonGit);
    const terminal = await h.launch(terminalTarget, repo);
    const control = terminal.page.locator('#flow-strip .flow-control');
    await expect(control).toHaveText('Start');
    await control.click();
    await expect(control).toHaveText('Advance');
    await terminal.app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].hide(); });
    await terminal.page.evaluate(directory => window.flow.advance(directory), repo);
    await expect(cardLocator(controller.page, repo)).toContainText('Measure', { timeout: STATUS_BUDGET_MS });
  } finally { await h.dispose(); }
});

test('flow changes reach the controller without the periodic re-read', { tag: '@ownapp' }, async () => {
  test.setTimeout(120_000);
  const h = await createControllerDesktopHarness();
  const repo = h.fixture.repositories[0];
  try {
    mkdirSync(join(repo, '.agent-terminal'), { recursive: true });
    seedTrustedFlow(h.fixture.home, repo, 'evented-flow', autoGateFlowYaml([{ id: 'draft', kind: 'manual' }, { id: 'polish', kind: 'manual' }], 'evented-flow'));
    writeFileSync(join(repo, '.agent-terminal', 'flow-state.yaml'), 'step: draft\nstatus: not_started\n');
    h.fixture.env.APP_CONTROLLER_STATUS_REFRESH_MS = '2147483647';
    const controller = await h.launch(controllerTarget, h.fixture.nonGit);
    const terminal = await h.launch(terminalTarget, repo);
    const pane = cardLocator(controller.page, repo);
    const control = terminal.page.locator('#flow-strip .flow-control');
    await expect(control).toHaveText('Start');
    await expect(statusRowLocator(pane)).toHaveText(STAGE_STATUS.unassigned, { timeout: STATUS_BUDGET_MS });
    await control.click();
    await expect(control).toHaveText('Advance');
    await expect(statusRowLocator(pane)).toHaveText(STAGE_STATUS.assigned, { timeout: STATUS_BUDGET_MS });
    await control.click();
    await expect(terminal.page.locator('#flow-strip')).toContainText('Polish');
    await expect(pane).toContainText('Polish', { timeout: STATUS_BUDGET_MS });
  } finally { await h.dispose(); }
});
