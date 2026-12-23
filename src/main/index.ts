import { createMcpCallHandler } from './mcpCallHandler';
import type { McpOperationResult } from './mcpActionResult';
import { createMcpGateOperations } from './mcpGateOperations';
import { decisionProblemText, type FlowDecision } from '../shared/flowBranch';
import { stepInputTypes, submitTicketInputs } from './ticketInput';
import { originGitHubRepository } from './githubRepository';
import { app, BrowserWindow, clipboard, ipcMain, Menu, shell } from 'electron';
import { applyApplicationMenu, buildMenuTemplate } from './appMenu';
import path from 'node:path';
import os from 'node:os';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  CH,
  SESSION_ID,
  type AgentState,
  type ChannelPayloads,
  type FlowCatalogListResult,
  type RebindResult,
  type ConfirmRunPickupResult,
  type ResolveAdoptTicketResult,
  type FlowStateView,
  type GateDecisionOption,
  type GithubRef,
  type SendChannel,
  type TodoStatus,
} from '../shared/ipc';
import { createInjector, wrapForPaste, DEFER_DEADLINE_MS, type Injector } from './inject';
import { catalogListResult, listCatalog } from './flowCatalogList';
import { createMonitorEventStore } from './eventStore';
import { createMonitorEventsFile } from './monitorEventsFile';
import { createShadowModel } from './shadow';
import { spawnAgentShell, resolveShellPath } from './pty';
import { createPtyIo } from './ptyIo';
import { holdQuitForShell, killShell } from './shellQuit';
import { shouldTerminateOnShellExit } from './shellExit';
import { disposeAll } from './windowTeardown';
import { resolveLaunchSurfaces } from './launchRoot';
import { createOutputGate } from './outputGate';
import { resolveRendererTarget } from './rendererTarget';
import { installNavigationGuards } from './windowGuards';
import {
  isValidCapture,
  isValidCaptureLast,
  isValidDismiss,
  isValidDismissAll,
  isValidFlowRequest,
  isValidFlowAdvance,
  isValidFlowProvideInput,
  isValidFlowSetTitle,
  isValidFlowSetActiveFlow,
  isValidFlowClearActiveFlow,
  isValidSetupDismiss,
  isValidSetupAgentState,
  isValidSetupStatus,
  isValidFlowListCatalog,
  isValidFlowRebindHeldRun,
  isValidFlowConfirmRunPickup,
  isValidFlowResolveAppBootstrapConflict,
  isValidFlowResolveAdoptTicket,
  isValidFlowResolveEpicPromotion,
  isValidFlowAppRouteOut,
  isValidFlowAppGateDecision,
  isValidFlowAppRequestChanges,
  isValidFlowAppRedo,
  isValidFlowAppBackToRed,
  isValidFlowArmInterrupt,
  isValidFlowGithubRef,
  openExternalTarget,
  isValidInject,
  isValidClipboardWrite,
  isValidInput,
  isValidLearnChrome,
  isValidResize,
  isValidSetSettings,
  isValidTemplateInstantiate,
  isValidTemplateList,
  isValidTodoAdd,
  isValidTodoDelete,
  isValidTodoList,
  isValidTodoReorder,
  isValidTodoSetStatus,
  isValidTodoUpdate,
  isValidViewerRead,
  isValidViewerTree,
} from './ipcValidation';
import { createTodoStore } from './todoStore';
import { createUiSettingsStore } from './uiSettings';
import { registerIpcListeners } from './sessionIpc';
import { resolveRuntimeConfig } from './runtimeConfig';
import { createWaitingDetector } from './waitingDetector';
import { readProcessTable } from './waitingLookup';
import { waitingInTable, waitingPlatform } from './waitingRule';
import { createHelperPrograms } from './waitingHelperFile';
import { createWindowStatus } from './windowStatus';
import { createCommandTracker } from './commandTracker';
import { createCwdTracker } from './cwdTracker';
import { currentRepoInfo, findRepoRoot, resolveRepoKey } from './repoKey';
import { agentTerminalIgnored } from './gitIgnoreCheck';
import { createSetupCheck, setupCheckEnabled } from './setupCheck';
import { repoSetupFlowInstalled } from './setupFlowInstalled';
import { createSetupDismissals } from './setupDismissals';
import { loadLoopCapabilities } from './loopCapabilities';
import { createScanner } from './scanner';
import { captureLastReport } from './captureLast';
import { createFlowManager, deriveFlowView, type FlowLoad, type FlowStepDef } from './flow';
import { createRunResolver } from './runResolver';
import { createActiveFlowGate, selectIfUnlocked } from './activeFlowGate';
import { createWorktreeLock, worktreeLockRoot } from './worktreeLock';
import { createHeldRunRecovery, realHeldRunRecoveryDeps } from './heldRunRecovery';
import { createFlowLifecycle, terminateWithReviewers, type FlowLifecycle } from './flowLifecycle';
import { createPendingNotices } from './pendingNotices';
import { createGithubRefs } from './githubRefs';
import { createAuditRecorder, type AuditRecorder } from './auditRecorder';
import { createMcpSessionAudit } from './mcpSessionAudit';
import { appBootstrapAuditCmd, appBootstrapAuditExit, type TransitionKind } from '../shared/audit';
import { auditRootDir } from './auditPaths';
import { createFlowEntryActions, injectableSkill } from './flowEntryActions';
import { createLoopBindingPreparer, createRefuseAndRevert } from './loopBinding';
import { migrateBundledLoopDefOnEntry } from './migrateLoopDef';
import { createLoopNotifier } from './loopNotifier';
import { classifyHostedAgent, hostedAgentPresent } from './loopOrchestrator';
import { createAgentQuestion } from './agentQuestion';
import { deriveLoopActivity, type LoopActivity } from '../shared/loopActivity';
import { openSessionSweep, sessionLogDir } from './sessionLogSweep';
import { formatCost } from '../shared/pricing';
import { sliceCountToSource } from '../shared/slicePlan';
import { undecidedAdvanceNotice } from '../shared/flowBranch';
import { readTurnDone, watchTurnDone } from './turnDoneFile';
import { listTodoTemplates, loadTodoTemplateFile, parseTodoTemplate, todoTemplatesDir } from './todoTemplate';
import { discover, readArtifact, emptyTree, warmBaseRef, createBaseWarmer, createViewerActivityHandler, gitRootOf } from './artifactTree';
import { currentGitBranch, readBranchLabel } from './gitBranch';
import { watchViewerTree, viewerRoot, viewerWatchFactory, viewerWatchMode } from './viewerWatch';
import { createChromeProfileStore } from './chromeProfile';
import { learnMarkers } from './chrome';
import { createInjectionSuppressor } from './injectionSuppression';
import { createClaudeCodeAdapter } from './adapters/claudeCode';
import { createGenericAdapter } from './adapters/generic';
import { SHELL_INTEGRATION_SCRIPT } from './shellIntegration';
import { resolveWindowIconPath, applyDockIcon } from './appIcon';
import { handleCliInstall } from './cliInstall';
import { cliRuntime } from './cliRuntime';
import type { BundleLocation } from './bundleLocation';
import {
  createInstallExamplesCoordinator,
  exampleInstallDirs,
  inspectExamplesCurrency,
  type InstallDestination,
} from './installExamples';
import { createControllerStatus } from './controllerStatus';
import { createLoopMessages } from './loopMessages';
import { changeClaudeCodeIntegration } from './mcpIntegration';
import type { ClaudeCodeIntegrationResult } from '../shared/ipc';
import { refreshMcpLauncher, resolveMcpScript } from './mcpLauncher';
import { mcpBuildId } from './mcpBuildId';
import { openWindowBridgeForLifetime, type WindowBridge } from './mcpWindowBridge';
import { windowSessionEnv } from './mcpSessionEnv';
import { catalogView, readLatestRoundReport, readWindowState } from './mcpWindowState';
import type { McpWindowState } from '../shared/mcpWindowState';
import type { McpCaller, WindowRequest } from '../shared/mcpBridge';
import { MCP_HOOK_REPORT } from '../shared/mcp';
import { createMcpActions } from './mcpActions';
import { startedAnswer, terminatedAnswer } from './mcpFlowOutcome';
import { createSessionTurns, readSessionLaunch } from './mcpSessionTurns';
import { sessionRecipient } from './mcpSessionProcess';
import { createPaneTransport } from './mcpPaneInjector';
import { createMcpTodoDelivery } from './mcpTodoDelivery';
import { isValidClaudeCodeIntegration } from './ipcValidation';
import { errMsg } from './errno';
import { provideAppLoopView, observeAppLoopView } from './loopViewV2';
import { artifactCheckCommand, resolveArtifactCheckScript } from './artifactCheck';
import { createAppLoopEngine, type AppLoopEntry } from './appLoopEngine';
import { createAppCostMeter } from './appCostMeter';
import { unrunnableReviewers, reconcileRunReviewers, removeRunReviewers, flowReviewers, reviewerInstallNotice } from './runReviewers';
import { createReviewerInstallationRecovery } from './reviewerInstallationRecovery';
import { hostedAgentKind, identifiedAgent, sessionAgent } from './agentKind';
import { createAgentHosting } from './agentHosting';
import { readCurrentAuditRun } from './auditRun';
import { foregroundCommand, foregroundStartedAt } from './foregroundCommand';
import { userConfigRoot } from './userConfig';
import { createTokenMeter, TOKEN_REFRESH_MS } from './tokenMeter';
import { codexAgentsDir, codexHome } from './codexConfig';
import { createLoopCompletionPredicates } from './loopCompletionPredicates';
import { appLoopEntryFor } from './appLoopEntry';
import { reopenSliceTransition } from './sliceReopen';
import { armInterrupt, clearAppLoopBootstrap, createRoundReportReader, clearBaselineCommit, clearPolish, clearSliceBrief, readSliceBrief, writeSliceBrief, consolidatorOutputFile, consolidatorOutputRel, enterPolish, isGateAccepted, isPolishActiveForStep, readAppLoopState, readPickupRecord, readBaselineCommit, readEpicPromotion, recordBaselineCommit, recordChangedTests, refactorResultFile, refactorResultRel, roundReportFile, roundReportRel, writeAdoptedPickup, writeAdoptedPickupIntent, writeAppLoopBootstrap, writeAppLoopBootstrapIntent, writeAppLoopState, writeEpicPromotion } from './appLoopState';
import { createTrustedPickups, runPickupRel } from './trustedPickups';
import { inProgressRunIdentity } from './gateRunState';
import { awaitingPickupConfirm, createRunPickupConfirmations, reachedPickupStep, PICKUP_CONFIRM_FIRST, RESTART_KEEPS_PICKUP, type HeldPickupRun, type ReachedPickupStep } from './runPickupConfirm';
import { createRealPullRequestLookup } from './pullRequestLookup';
import { APP_LOOP_DIR_SEGMENTS } from './appLoopPaths';
import { isAdoptPickup, type LoopDefV2Context, type PickupV2 } from './loopDefV2';
import { compensateAdoption, runAdoptionStart, type AdoptionStartDeps } from './adoptionStart';
import { adoptedRunRefs } from '../shared/currentTicket';
import { createRealAdoptionGit, createRealAdoptionGitHub } from './adoptionPorts';
import { isAdoptedPickup } from '../shared/appBootstrap';
import { createRealAppGateGitHub } from './appGateGithub';
import { createRealAppGateCommit } from './appGateCommit';
import { createRealAppGatePush } from './appGatePush';
import { HUMAN_DECIDER, runAppApprove, runAppGateDecisionOutcome, runAppGateDecision as runAppGateDecisionImpl, recordOnFlow, stepScopedAdvance, type AppGateDecisionDeps } from './appGateDecision';
import { clearDecisionFile, readFlowStepDecision } from './stepDecision';
import { createEpicPromotionCoordinator, promotionRecordStale, readEpicSubTicketsAtGate, runEpicPromotion } from './epicPromotion';
import { createRealAppEpicPromotionGitHub } from './appEpicPromotionGithub';
import { probeChainedInput } from './chainedInputProbe';
import { assembleReportOnDisk, type SectionedReport } from './reportSections';
import { resolveAppLoopDefTiers } from './appLoopDefTiers';
import { createGuardedGateDecision, stepLoopBinding } from './gateDecisionGuard';
import { createAutoGate, defResolutionOf } from './autoGate';
import type { LoopBinding } from '../shared/loopNamespace';
import {
  composeCurrentRun,
  composeEngineApprove,
  composeHumanApprove,
  composeHumanDecisionRunners,
  composeLifecycleEndRun,
  composeLoopBindingResolve,
  composeObservedResolveDef,
  composeRecordFlowTransition,
  composeRunInProgressAt,
  composeStartTransition,
  composeStepDecisionRead,
} from './autoGateComposition';
import type { CliInstallResult, HostedAgentState, SetupDismissReply, SetupStatusReply, StartupIncompatibleMsg } from '../shared/ipc';
import {
  createAppLoopBootstrapCoordinator,
  createAppLoopBootstrapSession,
  jobBootstrapFor,
  jobMatchesFlowRefs,
  trustedPickupServesJob,
  resolveAppGateRefs,
  resolvePickupBranch,
  type AppLoopBootstrapCoordinator,
  type AppLoopBootstrapSession,
} from './appLoopBootstrap';
import { createRealAppBootstrapPorts } from './appBootstrapPorts';
import { registerControllerTerminal } from './controllerClient';
import { captureControllerIdentity } from './controllerIdentity';

async function createWindow(): Promise<void> {
  const iconLoc: BundleLocation = app.isPackaged
    ? { packaged: true, resourcesPath: process.resourcesPath }
    : { packaged: false, appPath: app.getAppPath() };
  // untestable off macOS (no Linux e2e for the BrowserWindow.icon / dock assignment) — §12 gap tracked in #153.
  applyDockIcon(app.dock, process.platform, iconLoc, 'terminal');
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    icon: resolveWindowIconPath(iconLoc, 'terminal'),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // The preload exposes PTY-writing APIs, so the window must never navigate off the bundled renderer
  // or open child windows (§6, security checklist) — either would hand those APIs to foreign content.
  installNavigationGuards(win.webContents);

  const config = resolveRuntimeConfig(process.env);
  // §23.4: L anchors the cwd surfaces; the flow global dir is the per-user home (§18.1), not L.
  const { launchRoot, flowGlobalDir } = resolveLaunchSurfaces(process.env, os.homedir());
  const resolveExampleInstallDestinations = (): InstallDestination[] =>
    exampleInstallDirs(iconLoc, { flowGlobalDir, codexHome: codexHome() });
  const installExamples = createInstallExamplesCoordinator(resolveExampleInstallDestinations);
  let releaseStartup!: () => void;
  const startupReady = new Promise<void>(resolve => { releaseStartup = resolve; });
  ipcMain.handle(CH.startupReady, (event, message) => {
    if (event.sender !== win.webContents || message?.sessionId !== SESSION_ID) throw new Error('Invalid startup request');
    return startupReady;
  });
  ipcMain.handle(CH.cliInstall, (_e, m): CliInstallResult =>
    handleCliInstall(m, () =>
      cliRuntime({
        env: process.env,
        home: os.homedir(),
        user: os.userInfo(),
        execPath: process.execPath,
        isDevBuild: process.defaultApp === true,
        mainScript: process.argv[1],
        cwd: process.cwd(),
        mainDir: __dirname,
      })));
  const mcpScript = resolveMcpScript(__dirname);
  const mcpInvocation = { execPath: process.execPath, appArgs: [mcpScript] };
  const claudeCodeContext = { appHome: flowGlobalDir, invocation: mcpInvocation, env: process.env, platform: process.platform };
  ipcMain.handle(CH.claudeCodeInstall, (_e, m): Promise<ClaudeCodeIntegrationResult> =>
    isValidClaudeCodeIntegration(m) ? changeClaudeCodeIntegration('install', claudeCodeContext) : Promise.resolve({ ok: false, error: 'invalid install request' }));
  ipcMain.handle(CH.claudeCodeRemove, (_e, m): Promise<ClaudeCodeIntegrationResult> =>
    isValidClaudeCodeIntegration(m) ? changeClaudeCodeIntegration('remove', claudeCodeContext) : Promise.resolve({ ok: false, error: 'invalid remove request' }));
  let refreshControllerStatus = (): void => {};
  const loopMessages = createLoopMessages(() => refreshControllerStatus());
  let finishRegistration!: (accepted: boolean) => void;
  const registration = new Promise<boolean>(resolve => { finishRegistration = resolve; });
  const loopNotifier = createLoopNotifier();
  const statusListeners = new Set<(work: import('../shared/ipc').ControllerWorkStatus) => void>();
  let currentWork: import('../shared/ipc').ControllerWorkStatus | undefined;
  let incompatibility: StartupIncompatibleMsg | undefined;
  const unregisterController = registerControllerTerminal(flowGlobalDir, captureControllerIdentity(launchRoot), () => {
    if (win.isDestroyed()) return 'unavailable';
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return 'activated';
  }, () => finishRegistration(true), listener => {
    statusListeners.add(listener);
    if (currentWork) listener(currentWork);
    return () => { statusListeners.delete(listener); };
  }, report => {
    incompatibility = { sessionId: SESSION_ID, ...report };
    if (!win.isDestroyed()) win.webContents.send(CH.startupIncompatible, incompatibility);
  }, loopNotifier, id => loopMessages.dismiss(id));
  win.webContents.on('did-finish-load', () => {
    if (incompatibility) win.webContents.send(CH.startupIncompatible, incompatibility);
  });
  win.once('closed', () => {
    unregisterController();
    finishRegistration(false);
    ipcMain.removeHandler(CH.startupReady);
    ipcMain.removeHandler(CH.cliInstall);
    ipcMain.removeHandler(CH.claudeCodeInstall);
    ipcMain.removeHandler(CH.claudeCodeRemove);
  });
  const target = resolveRendererTarget({
    isPackaged: app.isPackaged,
    rendererUrl: process.env.ELECTRON_RENDERER_URL,
  });
  if (target.kind === 'url') await win.loadURL(target.url);
  else await win.loadFile(path.join(__dirname, '../renderer/index.html'));
  if (!await registration || win.isDestroyed()) return;
  await refreshMcpLauncher(flowGlobalDir, mcpInvocation).catch((error: unknown) =>
    console.error(`The Claude Code tools' launcher could not be refreshed: ${errMsg(error)}`));
  let answerMcp: (request: WindowRequest, caller: McpCaller) => Promise<unknown> = async () => {
    throw new Error('the window is still starting');
  };
  const mcpBridge: WindowBridge | null = await (async () => openWindowBridgeForLifetime({
    appHome: flowGlobalDir,
    build: mcpBuildId(mcpScript),
    handle: (request, caller) => answerMcp(request, caller),
    lifetime: { isClosed: () => win.isDestroyed(), onClosed: close => { win.once('closed', close); } },
  }))().catch((error: unknown) => {
    console.error(`The Claude Code tools are off in this window: ${errMsg(error)}`);
    return null;
  });
  const ptyProcess = await spawnAgentShell({
    integrationScriptPath: config.shellIntegration ? SHELL_INTEGRATION_SCRIPT : undefined,
    cwd: launchRoot,
    env: windowSessionEnv(process.env, mcpBridge?.endpoint ?? null, { execPath: process.execPath, script: mcpScript }),
  });
  if (win.isDestroyed()) {
    ptyProcess.kill();
    return;
  }
  const shellSpawnedAt = performance.now(); // monotonic: a wall-clock jump must not flip the grace
  // PTY I/O after the shell exits is dropped, not driven into a dead master fd (§5; ptyIo.ts).
  const ptyIo = createPtyIo(ptyProcess);
  // §8.4
  const store = createMonitorEventStore({ persistence: createMonitorEventsFile(launchRoot) });
  // §16.6: the only state that lives outside the repo (userData).
  const uiSettings = createUiSettingsStore(path.join(app.getPath('userData'), 'ui-settings.json'));
  const todoStore = createTodoStore({ maxDoneTodos: config.maxDoneTodos });
  const chromeProfile = createChromeProfileStore(path.join(app.getPath('userData'), 'chrome-profile.json'));
  // Fail a malformed flow request closed to an inert error view rather than throwing across IPC.
  const flowRequestError = (): FlowStateView => ({
    stepName: '',
    steps: [],
    stepRuns: [],
    decisions: {},
    position: 0,
    total: 0,
    status: 'error',
    error: 'invalid flow request',
    runStarted: 'indeterminate',
    runHold: { hold: 'not-held' },
  });

  const send = <C extends SendChannel>(channel: C, payload: ChannelPayloads[C]): void => {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  };

  // macOS Edit menu (§7.7): route ⌘C/⌘V/⌘A to our renderer actions so they don't operate on xterm's
  // hidden native selection. Off darwin a minimal menu (keyboard zoom + fullscreen) is installed
  // instead — replacing Electron's default menu so its ⌘0 "Reset Zoom" can't preempt openSettings (§7.7).
  // untestable off macOS (the menu-accelerator→IPC dispatch has no Linux e2e) — §12 gap tracked in #153.
  applyApplicationMenu(buildMenuTemplate(process.platform, (action) => send(CH.menuEdit, { action })), Menu);

  // S5 (§24.2.2): the flow's derived in-progress status (n/m done + agent activity) is PUSHED to
  // the strip — main fires flow:onStateChanged on any flow-relevant change (a todo mutated, the
  // agent flipped active/quiet) and the strip re-pulls flow:state. `agentActivity` holds the latest
  // §8.3 activity so flow:state can fold it into the derived view without re-deriving it.
  let agentActivity: AgentState = 'quiet';
  // §27.2/§27.3 — fired on each active→quiet flip so the app-loop engine can inject a deferred/retry
  // turn the moment the instance is injectable. Assigned once the engine exists (below); a no-op until.
  let deliverMcpTodos: () => void = () => {};
  let notifyInjectable: () => void = () => {};
  let pushAgentState: () => void = () => {};
  const pushFlowChanged = (): void => send(CH.flowOnStateChanged, { sessionId: SESSION_ID });

  // Hold early PTY output until the renderer registers its pty:data listener (§8.1).
  const outputGate = createOutputGate((data) => send(CH.ptyData, { sessionId: SESSION_ID, data }));

  const windowStatus = createWindowStatus({
    deliver: (update) => {
      send(CH.monitorUpdate, { sessionId: SESSION_ID, ...update });
      pushFlowChanged();
    },
  });

  const platformForWaiting = waitingPlatform(process.platform);
  const helperPrograms = createHelperPrograms({ appHome: flowGlobalDir, now: () => Date.now() });
  const waitingDetector = createWaitingDetector({
    commands: async (signal) => platformForWaiting === null ? null
      : waitingInTable(await readProcessTable({ signal }), { shellPid: ptyProcess.pid, platform: platformForWaiting, helpers: helperPrograms.names() }),
    timers: { setTimer: (cb, ms) => setTimeout(cb, ms), clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
    lookupTimeoutMs: config.waitingLookupTimeoutMs,
    onChange: (activity) => {
      refreshControllerStatus();
      windowStatus.activity(activity);
    },
  });
  waitingDetector.screen(agentActivity);
  win.once('closed', () => waitingDetector.dispose());

  const shadow = createShadowModel({
    quietMs: config.quietMs,
    onStatus: (status) => {
      agentActivity = status.agentState;
      windowStatus.screen(status);
      waitingDetector.screen(status.agentState);
      pushAgentState();
      if (status.agentState === 'quiet') { notifyInjectable(); deliverMcpTodos(); }
    },
  });

  // Capture (§15.5) + scanner (§15.2/§15.3) read only the shadow's public path: detection, no autonomy.
  const tracker = createCommandTracker({
    reader: shadow.reader,
    addMarker: (r) => shadow.addMarker(r),
    onOsc: (id, cb) => shadow.onOsc(id, cb),
    config,
  });
  const foregroundProgram = (): string => {
    const foreground = foregroundCommand(ptyProcess.pid);
    if (foreground !== null) return foreground;
    try {
      return ptyProcess.process;
    } catch {
      return resolveShellPath(process.env);
    }
  };
  const agentAtPrompt = (): boolean => hostedAgentPresent(tracker.summaries(), tracker.shellPrompted(), config.agentCommands);
  const hostedAgentState = (): HostedAgentState => classifyHostedAgent(agentAtPrompt(), agentActivity);
  let lastAgentState = hostedAgentState();
  pushAgentState = () => {
    const state = hostedAgentState();
    if (state === lastAgentState) return;
    lastAgentState = state;
    send(CH.setupAgentStateChanged, { sessionId: SESSION_ID, state });
  };
  tracker.onChange(pushAgentState);
  // §27.2 presence (hostedAgentPresent) is derived from the live OSC-133 spans; the classification lives
  // in loopOrchestrator so the leak-prevention gate is unit-tested away from this composition root.
  // §16.3: broadcast only on repo-key change, so the pane swaps its todo list once per `cd` across a
  // repo boundary rather than on every cwd move.
  // untestable outside the e2e (the OSC-7 → cwd:changed → repo-list-swap loop needs real node-pty + bash)
  // — §12 gap tracked in #153.
  const cwdTracker = createCwdTracker({ onOsc: (id, cb) => shadow.onOsc(id, cb) });
  const knownRepoKeys = new Set([resolveRepoKey(launchRoot)]);
  const isGitRepository = (dir: string): boolean => findRepoRoot(dir) === dir;
  const setupCheck = createSetupCheck({
    examplesCurrent: () => inspectExamplesCurrency(resolveExampleInstallDestinations()),
    isGitRepository,
    agentTerminalIgnored,
    loadCapabilities: loadLoopCapabilities,
    setupFlowInstalled: (repoKey) => repoSetupFlowInstalled({ worktreeDir: repoKey, globalRoot: flowGlobalDir }),
    appVersion: app.getVersion(),
    dismissals: createSetupDismissals(flowGlobalDir),
  });
  const setupStatus: (repoKey: string) => Promise<SetupStatusReply> = setupCheckEnabled(process.env)
    ? (repoKey) => setupCheck.status(repoKey)
    : async (repoKey) => ({
        ok: true,
        repoKey,
        isRepository: isGitRepository(repoKey),
        appVersion: app.getVersion(),
        setupFlowInstalled: false,
        entries: [],
      });
  // Before the first OSC 7, fall back to bash's spawn dir — never the Electron process dir — so the
  // viewer starts in sync with the shell (§20.1).
  const viewerCwd = (): string => cwdTracker.cwd() ?? launchRoot;
  // Live artifact reload (§20.1): watch the viewer's tree root so an on-disk edit re-broadcasts over a
  // dedicated viewer:onChanged seam (the renderer re-pulls tree/file). One watcher, re-rooted on each
  // cwd move — the tree root follows the shell like discovery does.
  const pushViewerChanged = (): void => send(CH.viewerOnChanged, { sessionId: SESSION_ID });
  // §20.1: discovery resolves the base from local refs synchronously; the real gh PR base is refined
  // off-thread here and re-pulls the viewer when it differs. Warm on each watch burst too — a `git
  // checkout` produces no cwd change, so its working-tree writes are the only signal a branch switched;
  // warmBaseRef is deduped per (root, branch) so repeat bursts never re-spawn gh.
  // untestable in CI (the gh-driven base refresh is unprovokable with no live PR) — §12 gap tracked in #153.
  const warmBase = createBaseWarmer({
    root: () => gitRootOf(viewerCwd()),
    warm: (root) => warmBaseRef(root),
    onChanged: pushViewerChanged,
  });
  const onViewerActivity = createViewerActivityHandler({ pushChanged: pushViewerChanged, warm: warmBase });
  const viewerWatchOpts = { watch: viewerWatchFactory(viewerWatchMode(process.platform)) };
  let stopViewerWatch = watchViewerTree(viewerRoot(viewerCwd()), onViewerActivity, viewerWatchOpts);
  void warmBase();
  cwdTracker.onChange(({ cwd, repoKey }) => {
    knownRepoKeys.add(repoKey);
    send(CH.cwdChanged, { sessionId: SESSION_ID, cwd, repoKey });
    stopViewerWatch();
    stopViewerWatch = watchViewerTree(viewerRoot(cwd), onViewerActivity, viewerWatchOpts);
    void warmBase();
  });
  // Drops echoed self-injected input from re-capture (§16.5).
  // untestable outside the e2e (watermark/selfInjectWindowMs are tuned against real agent echo + reply)
  // — §12 gap tracked in #153.
  const suppressor = createInjectionSuppressor({
    cursorRow: () => shadow.reader.cursor().y,
    addMarker: (r) => shadow.addMarker(r),
    windowMs: config.selfInjectWindowMs,
  });
  const scanner = createScanner({
    reader: shadow.reader,
    addMarker: (r) => shadow.addMarker(r),
    // No onQuiet ⇒ capture is manual via capture:last only (§21.1): the scanner never auto-emits, so
    // emit/remove below stay wired for the dormant streaming path but never fire here.
    adapters: config.adapterEnabled('claude-code') ? [createClaudeCodeAdapter()] : [],
    baseline: createGenericAdapter(),
    dedupRetention: config.dedupRetention,
    reportMinChars: config.reportMinChars,
    closedSpans: () => tracker.closedSpans(),
    isSuppressed: (region) => suppressor.isSuppressed(region),
    chromeMarkers: () => chromeProfile.markers(),
    commandTexts: () => tracker.summaries().map((s) => s.command),
    emit: (e) => {
      const event = store.addEvent({
        sessionId: SESSION_ID,
        type: e.type,
        source: e.source,
        text: e.text,
        range: e.range,
        parentId: e.parentId,
        truncated: e.truncated,
      });
      send(CH.monitorEvent, { sessionId: SESSION_ID, event });
      return event.id;
    },
    // Retraction (§15.3): a later scan superseded a partial capture — drop it from the store so
    // replay won't resurrect it (cascading to its findings), and tell the pane to remove the block.
    remove: (id) => {
      store.remove(id);
      send(CH.monitorEventRemoved, { sessionId: SESSION_ID, eventId: id });
    },
  });

  const writeInjection = createInjector({
    write: (data) => ptyIo.io.write(data),
    isBracketedPaste: () => shadow.isBracketedPaste(),
    onInject: () => suppressor.noteInjection(),
  });
  const sessionTurns = createSessionTurns({ launchOf: readSessionLaunch, recipientOf: (pid, tmux) => sessionRecipient(pid, ptyProcess.pid, tmux)?.identity ?? null });
  const inject: Injector = (text, opts) => {
    sessionTurns.injected(text, { submitted: opts?.submit ?? false });
    writeInjection(text, opts);
  };

  // §27 activity readout — an in-flight bootstrap (before the app-loop run state exists) feeds the status
  // bar's activity via deriveLoopActivity; not authority, only display. Written by the §27 bootstrap
  // coordinator and cleared when the bootstrap resolves.
  let pickupInFlight: { repoKey: string; issue: number; wipe: boolean } | null = null;
  // The main-side carrier for a transient notice produced AFTER a transition reply was
  // already sent (the coordinator's asynchronous §19.3 busy-shell refusal). It rides the next `flow:state`
  // response for the repo — consumed one-shot when that view is built — because there is no delivery-ack
  // channel to hang it on. The strip then holds it across passive re-pulls and clears it on the next
  // transition. Keyed by repoKey; the receiver never re-derives the target (one payload = one repo).
  const pendingNotices = createPendingNotices();
  // §27.15 — the §27 (app-namespace) work-turn engine, driving the hosted instance through its own domain
  // ports. Only one turn is ever in flight (one instance). It keeps its run state and done-file in the §27
  // loop area (AC10).
  const appTurnDoneSubdir = path.join(...APP_LOOP_DIR_SEGMENTS);
  let appTurnTimer: ReturnType<typeof setTimeout> | null = null;
  let agentWaitTimer: ReturnType<typeof setTimeout> | null = null;
  let unwatchAppTurnDone: (() => void) | null = null;
  // §27.15 — one def-resolution context shared by the engine's resolveDef and the §27 gate executor, so both
  // resolve the same def from the same tiers.
  const appDefContext = (repoDir: string): LoopDefV2Context => {
    const load = resolveActiveDefinition(repoDir);
    return {
      tiers: resolveAppLoopDefTiers(iconLoc),
      repoDir,
      ...(load.ok ? { flow: load.definition.name } : {}),
    };
  };
  // Report reconstruction can run while the loop view is being restored; resolve only its definition.
  const assembleFlowReport = (repoDir: string, report: SectionedReport): void => {
    const load = resolveActiveDefinition(repoDir);
    if (!load.ok) throw new Error(load.error);
    assembleReportOnDisk(report, load.definition.steps.map((step) => step.id));
  };
  let lifecycle: FlowLifecycle;
  const agentQuestion = createAgentQuestion({
    readiness: hostedAgentState,
    inject: (text) => inject(text, { submit: true }),
  });
  // §27.9.1 — the engine-held gate controller; it owns per-step gate authority from Start to run end.
  const autoGateTimers = new Map<number, ReturnType<typeof setTimeout>>();
  let nextAutoGateTimer = 0;
  const observedResolveDef = composeObservedResolveDef(appDefContext);
  const autoGate = createAutoGate({
    audit: (repoDir, cmd, exit) => audit.recordCommand(repoDir, 'gate', cmd, exit),
    resolveDef: (repoDir, loop) => defResolutionOf(observedResolveDef(repoDir, loop)),
    currentRun: composeCurrentRun(flowGlobalDir, resolveAppLoopDefTiers(iconLoc)),
    runInProgressAt: composeRunInProgressAt(),
    onViewChanged: () => pushFlowChanged(),
    emitError: (_repoDir, reason) => loopMessages.post('error', reason),
    setTimer: (cb, ms) => {
      const id = ++nextAutoGateTimer;
      autoGateTimers.set(
        id,
        setTimeout(() => {
          autoGateTimers.delete(id);
          cb();
        }, ms),
      );
      return { id };
    },
    clearTimer: (h) => {
      const t = autoGateTimers.get(h.id);
      if (t !== undefined) clearTimeout(t);
      autoGateTimers.delete(h.id);
    },
    decisionBoundMs: config.autoGateDecisionMs,
    currentSlice: (repoDir) => flow.currentSlice(repoDir),
    askAgentWhy: (question) => agentQuestion.ask(question),
    withdrawAgentQuestion: () => agentQuestion.withdraw(),
    readStepDecision: composeStepDecisionRead(observedResolveDef),
  });
  const appEngine = createAppLoopEngine({
    inject: (text) => inject(text, { submit: true }),
    // §27.12 — the agent runs the bundled checker with this same app binary in plain-Node mode.
    artifactCheckCommand: (check) =>
      artifactCheckCommand({ execPath: process.execPath, script: resolveArtifactCheckScript(__dirname) }, check),
    // §28.5.3 — the machine completion predicates the RED/GREEN gate consults.
    completionPredicates: createLoopCompletionPredicates(),
    // §28.5.3/§28.8.3 — the GREEN engine ports: record the changed-test flag (the disjoint changed-tests.yaml
    // writer, best-effort-wrapped in the engine) and read the RED baseline the frozen check keys off.
    recordChangedTests,
    readBaseline: readBaselineCommit,
    clearBaseline: clearBaselineCommit,
    currentBranch: currentGitBranch,
    ensureReviewerInstallation: (repoDir) => reviewerRecovery.prepare(repoDir, identifiedAgent(tracker.summaries(), foregroundProgram())).problems,
    unrunnableReviewers: (repoDir, reviewers, kind) => {
      const home = codexHome();
      return unrunnableReviewers(kind, repoDir, reviewers, {
        codexAgentsDir: home === null ? null : codexAgentsDir(home),
        sessionStartedAt: () => foregroundStartedAt(ptyProcess.pid),
      });
    },
    hostedAgentKind: () => hostedAgentKind(tracker.summaries(), foregroundProgram()),
    pickupBranch: (repoDir) =>
      resolvePickupBranch(
        pickupRecordPredatesRun.has(repoDir) ? { kind: 'none' } : readPickupRecord(repoDir),
        trustedAppBootstraps.get(repoDir) ?? null,
        {
          ticket: flow.state(repoDir).refs?.ticket ?? null,
          pr: flow.state(repoDir).refs?.pr ?? null,
          startedAt: inProgressRunIdentity(repoDir)?.startedAt ?? null,
        },
      ),
    // The ticket/PR this repo's work turn is operating on — the SAME identity the gate side-effects act on
    // (resolveAppGateRefs, below), so the composed work prompt binds the agent to the engine-resolved issue and
    // cannot diverge from the ticket update-issue-body writes to (CLAUDE.md: never re-derive from ambient state).
    // §28.4.2 — a back-to-RED brief applies only while the flow is still on the slice it was written for.
    sliceBrief: (repoDir) => {
      const brief = readSliceBrief(repoDir);
      return brief !== null && brief.slice === flow.currentSlice(repoDir) ? brief : null;
    },
    currentSlice: (repoDir) => flow.currentSlice(repoDir),
    reopenStep: (repoDir) => flow.sliceStartStep(repoDir),
    clearDecision: clearDecisionFile,
    stepDecides: (repoDir, stepId) => {
      const load = resolveActiveDefinition(repoDir);
      return load.ok ? (load.definition.steps.find((st) => st.id === stepId)?.decides ?? null) : null;
    },
    workRefs: (repoDir) => {
      const trusted = trustedAppBootstraps.get(repoDir) ?? null;
      const r = resolveAppGateRefs(flow.state(repoDir).refs, trusted);
      return { ticket: r.ticket, pr: r.pr, ...(trusted !== null && isAdoptedPickup(trusted) ? { adoption: adoptedRunRefs(trusted) } : {}) };
    },
    // §27.9/AC6 — the polish stand-down is app-owned loop state in its own file; the engine consults it before
    // running any lever that would re-enter a turn, so the orchestrator stands down until approve ends it. The
    // stand-down identity is single-sourced in `isPolishActiveForStep` (the view's `inPolish` derives from the
    // same predicate) so the two cannot disagree on which step is standing down.
    polishActive: isPolishActiveForStep,
    // §27.9/AC6 — a fresh work-turn entry clears any stale stand-down (see the engine's `enter`), so an abandoned
    // polish cannot resurrect on a later same-step re-drive.
    clearPolish,
    hostedAgent: hostedAgentState,
    armTimer: () => {
      if (appTurnTimer) clearTimeout(appTurnTimer); // self-clearing: each activity edge replaces, never leaks
      appTurnTimer = setTimeout(() => appEngine.onStall(), config.stallTimeoutMs);
    },
    cancelTimer: () => {
      if (appTurnTimer) clearTimeout(appTurnTimer);
      appTurnTimer = null;
    },
    armAgentWait: () => {
      if (agentWaitTimer) clearTimeout(agentWaitTimer);
      agentWaitTimer = setTimeout(() => appEngine.onAgentWaitElapsed(), config.agentWaitMs);
    },
    cancelAgentWait: () => {
      if (agentWaitTimer) clearTimeout(agentWaitTimer);
      agentWaitTimer = null;
    },
    noteSettle: () => shadow.noteSettle(),
    resolveDef: (repoDir, name) => observedResolveDef(repoDir, name),
    readRecipe: (absPath) => {
      try {
        return readFileSync(absPath, 'utf8');
      } catch {
        return null;
      }
    },
    readArtifact: (absPath) => {
      try {
        return readFileSync(absPath, 'utf8');
      } catch {
        return null;
      }
    },
    inputState: probeChainedInput,
    assembleReport: assembleFlowReport,
    persist: (repoDir, state) => writeAppLoopState(repoDir, state),
    // §27.5 — the round-keyed report location: the confined absolute path the engine reads back and the
    // repo-relative path the fixer is told to write, from the ONE resolver (writer↔reader-location).
    resolveReportLocation: (repoDir, round) => {
      const abs = roundReportFile(repoDir, round);
      return abs ? { abs, rel: roundReportRel(round) } : null;
    },
    // §27.6 — the round-keyed consolidator-output location: the confined absolute path the engine reads back
    // and the repo-relative path the consolidator is told to write, from the ONE resolver (writer↔reader).
    resolveConsolidatorLocation: (repoDir, round) => {
      const abs = consolidatorOutputFile(repoDir, round);
      return abs ? { abs, rel: consolidatorOutputRel(round) } : null;
    },
    // §28.5.3 — the round-keyed refactor-result location: the confined absolute path the round gate reads back
    // and the repo-relative path the fixer is told to write, from the ONE resolver (writer↔reader-location).
    resolveRefactorResultLocation: (repoDir, round) => {
      const abs = refactorResultFile(repoDir, round);
      return abs ? { abs, rel: refactorResultRel(round) } : null;
    },
    audit: (repoDir, cmd, exit) => audit.recordCommand(repoDir, 'turn', cmd, exit),
    emitError: (reason) => loopMessages.post('error', reason),
    onViewChanged: () => pushFlowChanged(),
    terminateFlow: (repoDir) => lifecycle.terminateUnattended(repoDir),
    gateReaching: autoGate.gateReaching,
    gateReached: autoGate.gateReached,
    gateNotReached: autoGate.gateNotReached,
    loopRunEvent: autoGate.loopRunEvent,
    interruptArmed: autoGate.interruptArmed,
    consumeInterrupt: autoGate.consumeInterrupt,
  });
  const loopBindingResolve = composeLoopBindingResolve(autoGate, observedResolveDef);
  // Watch the §27 done-file (in the §27 loop area) for the active §27 turn, key-matched so a prior turn's
  // latched file cannot complete a different one (§27.12).
  const armAppTurnDoneWatch = (repoDir: string): void => {
    unwatchAppTurnDone?.();
    unwatchAppTurnDone = watchTurnDone(
      repoDir,
      () => {
        if (readTurnDone(repoDir, appTurnDoneSubdir) === appEngine.activeTurnKey()) appEngine.onDoneSignal();
      },
      appTurnDoneSubdir,
    );
  };
  // The §8.3 active→quiet flip is the engine's "instance is now injectable" signal (§27.2) — assigned once
  // the engine exists so the shadow's onStatus (built earlier) can fire it forward.
  notifyInjectable = () => {
    appEngine.onInjectable();
    agentQuestion.onInjectable();
  };
  // Every §8.3 visible-content edge resets the in-flight turn's stall watchdog (§27.12): a streaming turn
  // keeps producing edges so it never stalls, while a frozen screen stops producing them and counts down.
  // Inert unless a turn is in flight (the engine guards it), so this is idle-cheap outside a loop.
  shadow.onActivity(() => {
    appEngine.noteActivity();
  });
  let nextFlowEntryToken = 0;
  const currentFlowEntryTokens = new Map<string, number>();
  let activeFlowEntryOccurrence: { repoKey: string; entry: AppLoopEntry; token: number } | null = null;
  const inTransition = <T>(repoKey: string, entry: AppLoopEntry, fn: () => T): T => {
    const token = ++nextFlowEntryToken;
    const previousToken = currentFlowEntryTokens.get(repoKey);
    currentFlowEntryTokens.set(repoKey, token);
    activeFlowEntryOccurrence = { repoKey, entry, token };
    try {
      return fn();
    } catch (e) {
      if (previousToken === undefined) currentFlowEntryTokens.delete(repoKey);
      else currentFlowEntryTokens.set(repoKey, previousToken);
      throw e;
    } finally {
      activeFlowEntryOccurrence = null;
    }
  };

  // §18.6/§19.3: a manual step's only automatic entry action is injecting its `skill`, refused over a busy
  // shell — a live OSC-133 command span means not at a ready prompt. A loop step binds the §27 engine via the
  // preparer (positions 2/4/5/6) then the dispatch (positions 7/8). Must be built after the injector + tracker.
  let appBootstrapCoordinator: AppLoopBootstrapCoordinator | null = null;
  // Resolve the bound def, then REFUSE (with the right operator-facing surface) or
  // READY (optionally carrying AC 5's migration notice). The order lives in createLoopBindingPreparer; the
  // effects are wired here to the real resolver, engine, IPC and flow machine (CLAUDE.md injection-seam).
  const prepareLoopBinding = createLoopBindingPreparer({
    resolveDef: (step) => {
      const t = activeFlowEntryOccurrence;
      if (!t || step.loop === undefined) return { ok: false, reason: 'this loop step names no loop to run' };
      return loopBindingResolve(t.repoKey, step.id, step.loop);
    },
    canEnterWork: () => appEngine.canEnter(),
    // Position 2 — an unresolved def keeps the surviving app-namespace step (reverting would be an AC 2
    // change), so surface the reason on the per-step loop-error path and dispatch nothing.
    refuseUnresolved: (reason) => loopMessages.post('error', reason),
    // Positions 4/5 — surface the durable bootstrap error, then DEFER an identity-guarded revert + push. The
    // entry action fires inside advance's `enter(view())`, whose reply view was captured at the entered step;
    // a synchronous revert's push would be overwritten by that stale reply, so the revert rides a later tick
    // (mirrors the coordinator's naturally-async rollbackStep guard — entryToken + status + step + issue).
    refuseAndRevert: createRefuseAndRevert({
      activeOccurrence: () =>
        activeFlowEntryOccurrence
          ? { repoKey: activeFlowEntryOccurrence.repoKey, token: activeFlowEntryOccurrence.token }
          : null,
      entryToken: (repoKey) => currentFlowEntryTokens.get(repoKey),
      identity: (repoKey) => {
        const s = flow.state(repoKey);
        return { step: s.stepName, status: s.status, issue: s.refs?.ticket ?? null };
      },
      emitError: (repoKey, step, reason) => send(CH.flowOnBootstrapError, { sessionId: SESSION_ID, repoKey, step, reason }),
      revert: (repoKey, step) => lifecycle.rollbackStep(repoKey, step),
      push: () => pushFlowChanged(),
      defer: (fn) => setImmediate(fn),
    }),
    // Position 6 — AC 5's def migration, only when the binding resolved from the app-bundled tier and the
    // operator tier exists; the copy is best-effort and returns its one-shot notice (or null).
    migrateIfBundled: (step, resolved) => migrateBundledLoopDefOnEntry(step, resolved, resolveAppLoopDefTiers(iconLoc)),
  });
  const flowEntryActions = createFlowEntryActions({
    isShellBusy: () => tracker.summaries().some((s) => s.running),
    inject: (text) => inject(text, { submit: false }),
    prepareLoopBinding,
    // AC 10 — dispatch a READY binding. The coordinator injects the step's `skill`
    // (submitted, §19.3-refused on a busy shell) strictly BEFORE the engine boundary on BOTH routes: a
    // no-`pickup` def defers the accepted turn and chains the boundary off the skill's submit; a `pickup` def
    // injects after the bootstrap's work entry. So the seam only forwards the collapsed skill line on the job
    // (CWE-74). The `!resolved.ok`/no-coordinator arm is a defensive direct entry the preparer's position 2
    // has already made unreachable on the live path.
    enterAppLoop: (step) => {
      const t = activeFlowEntryOccurrence;
      if (!t || step.loop === undefined) return;
      const resolved = observedResolveDef(t.repoKey, step.loop);
      const issue = flow.state(t.repoKey).refs?.ticket ?? null;
      // §28.4 D1 — which impl-slice this entry is for; the engine keys the result artifact off it so a
      // loop-back re-entered RED writes `red-result.slice-N.json` fresh instead of resuming slice 1's product.
      const slice = flow.currentSlice(t.repoKey);
      if (!resolved.ok || appBootstrapCoordinator === null) {
        appEngine.enter(t.repoKey, step.loop, step.id, t.entry, { slice });
        armAppTurnDoneWatch(t.repoKey);
        return;
      }
      appBootstrapCoordinator.enter({
        repoDir: t.repoKey,
        loopName: step.loop,
        stepId: step.id,
        entryToken: t.token,
        entry: t.entry,
        issue,
        slice,
        bootstrap: jobBootstrapFor(resolved.def.pickup, flow.state(t.repoKey).refs),
        ...(step.skill ? { skill: injectableSkill(step.skill) } : {}),
      });
    },
  });
  // §27.11
  const costSampleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const appCostMeter = createAppCostMeter({
    openSweep: (repoDir, since) =>
      openSessionSweep(sessionLogDir(repoDir, process.env, os.homedir()), {
        ...(since === null ? {} : { since }),
        chunkBytes: config.sessionLogChunkBytes,
      }),
    now: () => Date.now(),
    sampleDelayMs: config.costSampleMs,
    armSample: (repoDir, delayMs, run) => {
      const armed = costSampleTimers.get(repoDir);
      if (armed) clearTimeout(armed);
      costSampleTimers.set(repoDir, setTimeout(() => void run(), delayMs));
    },
    cancelSample: (repoDir) => {
      const armed = costSampleTimers.get(repoDir);
      if (armed) clearTimeout(armed);
      costSampleTimers.delete(repoDir);
    },
    onFigureChanged: () => pushFlowChanged(),
    recordCost: (repoDir, cost) => audit.recordAppCost(repoDir, cost),
  });
  const disposeCostSampleTimers = (): void => {
    // Retire in-flight drains too, so they cannot record or re-arm after the window closes.
    for (const repoKey of costSampleTimers.keys()) appCostMeter.pushWindow(repoKey, null, null);
  };
  const appLoopCostReadout = (repoKey: string): string | null => {
    const cost = appCostMeter.current(repoKey);
    return cost === null ? null : formatCost(cost);
  };
  // §18.7.3 — the one authoritative flow-definition resolver every in-process consumer shares (via
  // resolveActiveDefinition), so none can resolve a different flow from another (the shared-semantics /
  // "parallel copies that agree today" rule). Its seams and the AC9 begun-run binding live in runResolver.ts,
  // the one factory the integration tests drive too.
  const resolveRun = createRunResolver(flowGlobalDir, resolveAppLoopDefTiers(iconLoc));
  const resolveActiveDefinition = (repoKey: string): FlowLoad => resolveRun(repoKey).load;
  // §18.7.4 AC11 — the one cross-process worktree lock that both flow:start and the active-flow write take.
  const worktreeLock = createWorktreeLock({ lockRoot: worktreeLockRoot(flowGlobalDir) });
  const activeFlowGate = createActiveFlowGate(worktreeLock);
  const heldRunRecovery = createHeldRunRecovery({
    lock: worktreeLock,
    ...realHeldRunRecoveryDeps(flowGlobalDir, resolveAppLoopDefTiers(iconLoc)),
    terminate: (repoKey) => terminateWithReviewers(flow, repoKey, (key) => removeRunReviewers(key)),
    selectIfUnlocked,
  });

  const flow = createFlowManager({
    globalDir: flowGlobalDir,
    loadDefinition: (repoKey) => resolveRun(repoKey),
    onEnterStep: (step, inputs) => flowEntryActions(step, inputs),
    // §27.15 — the §27 (app-namespace) loop-view provider: resolve the bound app-def across the operator
    // and app-bundled tiers and produce its whole run-less/failure view. Tier roots are chosen by the
    // parsed namespace, never derived from repo content; the loop name is held to a safe segment inside
    // the resolver before any tier root is joined.
    readAppLoopView: (repoKey, name) =>
      provideAppLoopView(appEngine, name, appDefContext(repoKey), autoGate.autoGateViewFor, (n) => observedResolveDef(repoKey, n), appLoopCostReadout(repoKey)),
    gateAccepted: isGateAccepted,
    pushCostWindow: (repoKey, loop, startedAt) => appCostMeter.pushWindow(repoKey, loop, startedAt),
  });

  const tokenMeter = createTokenMeter({
    auditRoot: auditRootDir(flowGlobalDir),
    logRoots: { claudeConfigRoot: userConfigRoot(), codexHome: codexHome() },
    schedule: {
      start(refresh) {
        const timer = setInterval(() => void refresh(), TOKEN_REFRESH_MS);
        return () => clearInterval(timer);
      },
    },
    showing: uiSettings.get().showTokenCounts,
    now: () => Date.now(),
    changed: pushFlowChanged,
  });
  win.once('closed', () => tokenMeter.dispose());
  // Flow audit record (§25): observe-only, best-effort — records each run's lifecycle to
  // <app-state home>/.agent-terminal/audit/<repo>/<flow>_<ts>.yaml. The audit tree hangs off the SAME
  // app-state home as the global flow.yaml (flowGlobalDir, APP_HOME_DIR-overridable), never a second
  // home literal. Never throws into the flow path.
  const audit = createAuditRecorder({
    root: auditRootDir(flowGlobalDir),
    now: () => new Date(),
    flowName: (repoKey) => {
      const load = resolveActiveDefinition(repoKey);
      return load.ok ? load.definition.name : null;
    },
    countsAtClose: (run, step, closedAt) => tokenMeter.countsAtClose(run, step, closedAt),
  });
  const sessionAudit = createMcpSessionAudit({ sessions: sessionTurns, audit, repo: () => cwdTracker.repoKey() ?? resolveRepoKey(launchRoot) });
  const agentHosting = createAgentHosting({
    terminalRepo: () => cwdTracker.repoKey() ?? resolveRepoKey(launchRoot),
    currentRun: (repoKey) => readCurrentAuditRun(auditRootDir(flowGlobalDir), repoKey),
    hostedAgent: () => sessionAgent(tracker.summaries(), foregroundProgram()),
    record: (repoKey, agent) => audit.recordHostedAgent(repoKey, agent),
  });
  // Deferred past the OSC parse and the transition; the sample still blocks the main process while `ps` runs, until the
  // run has recorded every agent.
  const sampleHostedAgent = (): void => void setImmediate(() => agentHosting.sample());
  tracker.onChange(sampleHostedAgent);
  const recordTransitionAndSample: AuditRecorder['recordTransition'] = (...args) => {
    audit.recordTransition(...args);
    sampleHostedAgent();
  };
  const recordFlowTransition = composeRecordFlowTransition({ recordTransition: recordTransitionAndSample }, autoGate);

  const trustedAppBootstraps = createTrustedPickups({
    currentRun: inProgressRunIdentity,
    persistFailed: (repoDir, reason) => {
      audit.recordCommand(repoDir, 'pickup', `§27 pickup could not be saved for a relaunch: ${reason}`, 1);
      loopMessages.post('error', `The run's pull request could not be saved, so a relaunch will not know it: ${reason}`);
    },
    forgetFailed: (repoDir, reason) => {
      audit.recordCommand(repoDir, 'pickup', `§27 a forgotten run pickup could not be removed: ${reason}`, 1);
      loopMessages.post('error', `The run's saved pull request could not be removed, so a relaunch could trust it again: ${reason}. Remove ${runPickupRel()}.`);
    },
  });
  // §27.10 — bootstrap.yaml outlives its run, so once a run begins or ends in this process the persisted record
  // describes an earlier run until this run's own pickup is accepted; only a run resumed across a relaunch reads it.
  const pickupRecordPredatesRun = new Set<string>();
  // §27.13
  const runsBegunHere = new Set<string>();
  /** The first pickup step the flow has reached, or null when its flow does not load or has reached none. */
  const reachedPickup = (repoKey: string): ReachedPickupStep<PickupV2> => {
    const load = resolveActiveDefinition(repoKey);
    if (!load.ok) return null;
    return reachedPickupStep(load.definition.steps, flow.state(repoKey).position, (step: FlowStepDef): PickupV2 | null => {
      if (step.kind !== 'loop' || step.loop === undefined) return null;
      const resolved = observedResolveDef(repoKey, step.loop);
      return resolved.ok ? resolved.def.pickup : null;
    }, flow.state(repoKey).stepRuns);
  };
  const adoptingPickupStep = (repoKey: string): boolean => {
    const reached = reachedPickup(repoKey);
    return reached !== null && isAdoptPickup(reached.contract);
  };
  const pickupHeldRun = (repoKey: string): HeldPickupRun | null => {
    const run = inProgressRunIdentity(repoKey);
    if (run === null || trustedAppBootstraps.get(repoKey) !== undefined) return null;
    const view = flow.state(repoKey);
    const reached = reachedPickup(repoKey);
    const adopting = reached !== null && isAdoptPickup(reached.contract);
    const held = awaitingPickupConfirm({
      run,
      pickupInFlight: pickupInFlight?.repoKey === repoKey,
      pickupStep: reached?.at ?? 'none',
      runBegunHere: runsBegunHere.has(repoKey),
      flowRefs: { ticket: view.refs?.ticket ?? null, pr: view.refs?.pr ?? null },
      bootstrapRecord: readPickupRecord(repoKey),
      ...(adopting ? { adopting: true as const } : {}),
    });
    if (held === null || reached === null) return null;
    return { run: held, initialStatus: isAdoptPickup(reached.contract) ? null : reached.contract.initialStatus };
  };
  const pickupConfirmations = createRunPickupConfirmations({
    heldRun: pickupHeldRun,
    evidence: (repoKey) => {
      const branch = currentGitBranch(repoKey);
      const refs = flow.state(repoKey).refs;
      return {
        branch: branch.ok ? branch.branch : null,
        flowTicket: refs?.ticket ?? null,
        bootstrapRecord: readPickupRecord(repoKey),
        ...(adoptingPickupStep(repoKey) ? { adopting: { pr: refs?.pr ?? null, startedAt: inProgressRunIdentity(repoKey)?.startedAt ?? null } } : {}),
      };
    },
    lookup: (repoKey) => createRealPullRequestLookup(repoKey, adoptingPickupStep(repoKey) ? 'ignore' : 'refuse'),
    trust: (repoKey, pickup) => {
      trustedAppBootstraps.set(repoKey, pickup);
      pickupRecordPredatesRun.delete(repoKey);
    },
    changed: () => pushFlowChanged(),
  });
  const pickupHoldRefusal = (repoKey: string): string | null => (pickupConfirmations.held(repoKey) ? PICKUP_CONFIRM_FIRST : null);
  const appBootstrapSessions = new Map<string, AppLoopBootstrapSession>();
  const appBootstrapSession = (repoDir: string): AppLoopBootstrapSession => {
    const existing = appBootstrapSessions.get(repoDir);
    if (existing !== undefined) return existing;
    const session = createAppLoopBootstrapSession({
      ...createRealAppBootstrapPorts(repoDir),
      prepareBootstrap: (identity) => writeAppLoopBootstrapIntent(repoDir, identity),
      writeBootstrap: (identity) => writeAppLoopBootstrap(repoDir, identity),
      clearBootstrap: () => clearAppLoopBootstrap(repoDir),
    });
    appBootstrapSessions.set(repoDir, session);
    return session;
  };
  const adoptionDepsByRepo = new Map<string, AdoptionStartDeps>();
  const adoptionDeps = (repoDir: string): AdoptionStartDeps => {
    const existing = adoptionDepsByRepo.get(repoDir);
    if (existing !== undefined) return existing;
    const deps: AdoptionStartDeps = {
      git: createRealAdoptionGit(repoDir),
      github: createRealAdoptionGitHub(repoDir),
      prepareRecord: (intent) => writeAdoptedPickupIntent(repoDir, intent),
      writeRecord: (pickup) => writeAdoptedPickup(repoDir, pickup),
      clearRecord: () => clearAppLoopBootstrap(repoDir),
    };
    adoptionDepsByRepo.set(repoDir, deps);
    return deps;
  };
  appBootstrapCoordinator = createAppLoopBootstrapCoordinator({
    run: async (repoDir, request) => {
      pickupInFlight = {
        repoKey: repoDir,
        issue: request.issue,
        wipe: request.confirmedWipe !== undefined,
      };
      pushFlowChanged();
      try {
        return await appBootstrapSession(repoDir).run(request);
      } finally {
        if (pickupInFlight?.repoKey === repoDir) pickupInFlight = null;
        pushFlowChanged();
      }
    },
    adopt: async (repoDir, pr, pick) => {
      pickupInFlight = { repoKey: repoDir, issue: pr, wipe: false };
      pushFlowChanged();
      try {
        const run = inProgressRunIdentity(repoDir);
        if (run === null) return { ok: false, kind: 'error', error: 'adopting a pull request needs a run in progress' };
        return await runAdoptionStart(adoptionDeps(repoDir), { pr, startedAt: run.startedAt, ...(pick === undefined ? {} : { pick }) });
      } finally {
        if (pickupInFlight?.repoKey === repoDir) pickupInFlight = null;
        pushFlowChanged();
      }
    },
    compensateBootstrap: (job, ownership) => {
      switch (ownership.kind) {
        case 'adopted':
          return compensateAdoption(adoptionDeps(job.repoDir), ownership);
        case 'opened':
          return appBootstrapSession(job.repoDir).compensate(ownership);
        default:
          return ownership satisfies never;
      }
    },
    finalizeBootstrap: (job, identity) => {
      if (job.issue === null || job.bootstrap === null || isAdoptPickup(job.bootstrap)) return Promise.resolve();
      return appBootstrapSession(job.repoDir).finalize(
        { issue: job.issue, spec: job.bootstrap },
        identity,
      );
    },
    hasBootstrapForJob: (job) => trustedPickupServesJob(job, trustedAppBootstraps.get(job.repoDir)),
    isCurrentJob: (job) => {
      const current = flow.state(job.repoDir);
      return (
        currentFlowEntryTokens.get(job.repoDir) === job.entryToken &&
        current.status === 'in_progress' &&
        current.stepName === job.stepId &&
        jobMatchesFlowRefs(job, current.refs)
      );
    },
    canEnterWork: () => appEngine.canEnter(),
    acceptBootstrap: (job, identity) => {
      trustedAppBootstraps.set(job.repoDir, identity);
      pickupRecordPredatesRun.delete(job.repoDir);
      if (isAdoptedPickup(identity)) audit.recordTicket(job.repoDir, identity.primary);
    },
    rollbackStep: (job) => {
      const current = flow.state(job.repoDir);
      if (
        currentFlowEntryTokens.get(job.repoDir) !== job.entryToken ||
        current.status !== 'in_progress' ||
        current.stepName !== job.stepId ||
        !jobMatchesFlowRefs(job, current.refs)
      ) {
        return false;
      }
      lifecycle.rollbackStep(job.repoDir, job.stepId);
      pushFlowChanged();
      return true;
    },
    enterWork: (repoDir, loopName, stepId, entry, deferRequest, slice) => {
      // With `deferRequest` the engine ACCEPTS the turn (occupying the runner) without requesting it;
      // the coordinator fires `triggerWork` off the skill injection's completion so the boundary preamble is
      // written strictly after the skill's submit (CWE-74). Non-deferred, the turn requests now.
      const result = appEngine.enter(repoDir, loopName, stepId, entry, { deferRequest, ...(slice !== undefined ? { slice } : {}) });
      if (result === 'entered') {
        armAppTurnDoneWatch(repoDir);
        pushFlowChanged();
      }
      return result;
    },
    // Inject the collapsed skill line submitted, signalling completion once its submit `\r` is written
    // so the deferred work turn can chain strictly after it.
    inject: (text, onComplete) => inject(text, { submit: true, onComplete }),
    // §19.3 — a live OSC-133 command span means the shell is not at a ready prompt.
    isShellBusy: () => tracker.summaries().some((s) => s.running),
    // The coordinator's async busy-shell refusal is not an error (the work turn runs
    // fine); stash it on the main-side carrier so it rides the next `flow:state` response for the repo.
    emitNotice: ({ repoDir, notice }) => {
      pendingNotices.post(repoDir, notice);
      pushFlowChanged();
    },
    // Request the turn deferred by `enterWork(…, true)`, and abandon one never triggered.
    triggerWork: () => appEngine.triggerDeferredTurn(),
    cancelWork: () => appEngine.cancelDeferredTurn(),
    // CWE-755 — the deadline the deferred turn's skill injection must signal completion within, or the
    // coordinator reverts rather than leave the runner occupied by a turn never requested.
    armDeferDeadline: (onLapse) => {
      const timer = setTimeout(onLapse, DEFER_DEADLINE_MS);
      return () => clearTimeout(timer);
    },
    emitError: ({ repoDir, stepId, reason }) =>
      send(CH.flowOnBootstrapError, {
        sessionId: SESSION_ID,
        repoKey: repoDir,
        step: stepId,
        reason,
      }),
    emitConflict: ({ repoDir, stepId, ...conflict }) =>
      send(CH.flowOnAppBootstrapConflict, {
        sessionId: SESSION_ID,
        repoKey: repoDir,
        step: stepId,
        ...conflict,
      }),
    emitTicketChoice: ({ repoDir, stepId, pr, choiceId, tickets }) =>
      send(CH.flowOnAdoptTicketChoice, {
        sessionId: SESSION_ID,
        repoKey: repoDir,
        step: stepId,
        pr,
        choiceId,
        tickets: tickets.map((t) => ({ repo: t.repo, number: t.number })),
      }),
    audit: (repoDir, kind, stepId, detail) =>
      audit.recordCommand(
        repoDir,
        'pickup',
        appBootstrapAuditCmd(kind, stepId, detail),
        appBootstrapAuditExit(kind),
      ),
  });

  // §24.2.3 T7 — resolve a ticket/PR's title/body/url for the popout, best-effort via `gh`, cached.
  const githubRefs = createGithubRefs();
  const statusFlow = createFlowManager({
    globalDir: flowGlobalDir,
    loadDefinition: repoKey => resolveRun(repoKey),
    readAppLoopView: (repoKey, name) => observeAppLoopView(appEngine, name, appDefContext(repoKey), autoGate.autoGateViewFor),
    gateAccepted: isGateAccepted,
  });
  const controllerStatus = createControllerStatus({
    current: () => {
      const repoKey = cwdTracker.repoKey() ?? resolveRepoKey(launchRoot);
      const load = resolveActiveDefinition(repoKey);
      return { repoKey, flowName: load.ok ? load.definition.name : null, view: statusFlow.state(repoKey), activity: waitingDetector.current(), loopMessage: loopMessages.current() };
    },
    refTitle: async (repoKey, kind, number) => (await createGithubRefs()(repoKey, kind, number))?.title ?? null,
    branch: repoKey => readBranchLabel(repoKey),
  }, { branchRefreshMs: config.branchRefreshMs });
  controllerStatus.subscribe(work => {
    currentWork = work;
    for (const listener of statusListeners) listener(work);
  });
  refreshControllerStatus = () => controllerStatus.refresh();
  const stopStatusCwd = cwdTracker.onChange(() => controllerStatus.refresh());
  const statusTimer = setInterval(() => controllerStatus.refresh(), 250);
  controllerStatus.refresh();
  win.once('closed', () => {
    clearInterval(statusTimer);
    stopStatusCwd();
    controllerStatus.dispose();
    statusListeners.clear();
  });


  const trackLoop = (repoKey: string, view: FlowStateView): FlowStateView => {
    loopNotifier.observe(repoKey, view);
    // §25.5: every view computation observes the loop mirror, so a §27 loop advance is recorded whether it
    // was fired from the strip or reconstructed on a state re-pull.
    audit.recordLoop(repoKey, view.loop ?? null);
    return tokenMeter.withTokens(repoKey, view);
  };
  // todoTemplate:instantiate (§6/§4.1): add a named template's items to the repo's todo list; a
  // missing flow/template is a no-op returning the unchanged list.
  const instantiateTemplate = (repoKey: string, ref: string): ReturnType<typeof todoStore.list> => {
    const load = resolveActiveDefinition(repoKey);
    if (!load.ok) return todoStore.list(repoKey);
    const md = loadTodoTemplateFile(todoTemplatesDir(load.flowDir), ref);
    if (md === null) return todoStore.list(repoKey);
    // Silent dedup (operator decision): re-firing a template skips items already outstanding, so a
    // repeat click never piles up duplicates.
    const active = new Set(todoStore.list(repoKey).filter((t) => t.status !== 'done').map((t) => t.text));
    let list = todoStore.list(repoKey);
    for (const text of parseTodoTemplate(md)) {
      if (active.has(text)) continue;
      list = todoStore.add(repoKey, text);
      active.add(text);
    }
    return list;
  };

  // §27.10 — the live "what the loop mechanics are doing now" descriptor, derived fresh on every view so a
  // spinner phrase is never stale. Scoped to the repo the view is for. Only the surviving bootstrap (pickup)
  // phrase remains; the retired engine's turn-phase arm is gone.
  const loopActivityFor = (repoKey: string): LoopActivity | null =>
    deriveLoopActivity({
      pickup: pickupInFlight?.repoKey === repoKey ? { issue: pickupInFlight.issue, wipe: pickupInFlight.wipe } : null,
    });

  const withDerived = (repoKey: string, view: FlowStateView): FlowStateView => {
    const base = deriveFlowView(view, todoStore.list(repoKey), windowStatus.shown());
    const activity = loopActivityFor(repoKey);
    const pickupConfirm = pickupConfirmations.view(repoKey);
    return {
      ...base,
      ...reviewerRecovery.retryView(repoKey),
      ...(activity ? { loopActivity: activity } : {}),
      ...(pickupConfirm !== undefined ? { pickupConfirm } : {}),
    };
  };

  lifecycle = createFlowLifecycle({
    lock: worktreeLock,
    flow,
    recovery: heldRunRecovery,
    pendingNotices,
    loopTurnActive: (repoKey) => appEngine.activeRepoDir() === repoKey,
    forgetRunEntry: (repoKey) => {
      currentFlowEntryTokens.delete(repoKey);
      trustedAppBootstraps.delete(repoKey);
      pickupRecordPredatesRun.add(repoKey);
    },
    endRun: composeLifecycleEndRun(autoGate),
    removeReviewers: (repoKey) => removeRunReviewers(repoKey),
    recordTerminate: (repoKey) => { void recordHumanPrompts(); audit.recordTerminate(repoKey); },
    recordRollback: (repoKey, before, after) => recordTransitionAndSample(repoKey, 'rollback', before, after),
    releaseLoopTurn: (repoKey) => appEngine.releaseStalledTurn(repoKey),
    clearTodos: (repoKey) => todoStore.clear(repoKey),
    clearSliceBrief: (repoKey) => clearSliceBrief(repoKey),
    clearMonitor: () => {
      store.clear();
      send(CH.monitorCleared, { sessionId: SESSION_ID });
    },
    flowChanged: pushFlowChanged,
    presentView: (repoKey, view) => trackLoop(repoKey, withDerived(repoKey, view)),
  });

  const beginRunHere = <T>(repoKey: string, transition: () => T): T => {
    const predated = pickupRecordPredatesRun.has(repoKey);
    const begunHere = runsBegunHere.has(repoKey);
    pickupRecordPredatesRun.add(repoKey);
    runsBegunHere.add(repoKey);
    try {
      return transition();
    } catch (e) {
      if (!predated) pickupRecordPredatesRun.delete(repoKey);
      if (!begunHere) runsBegunHere.delete(repoKey);
      throw e;
    }
  };

  // A flow transition that records its before/after audit diff (§25.5): capture the pre-state, run the
  // mutation inside the bootstrap-attribution window (inTransition), record, then re-derive. Shared by
  // the start/restart/undo handlers, which differ only by kind and mutation; advance/provideInput keep
  // their own bodies because their readiness/notice handling diverges.
  const recordedTransition = (repoKey: string, kind: Exclude<TransitionKind, 'rollback'>, mutate: () => FlowStateView): FlowStateView => {
    const before = flow.state(repoKey);
    const after = inTransition(repoKey, appLoopEntryFor(kind), mutate);
    recordFlowTransition(repoKey, kind, before, after);
    return trackLoop(repoKey, withDerived(repoKey, after));
  };

  // The audit before/after diff (§25.5) needs the PRE-mutation values, but todoStore mutates cached
  // items in place (setStatus/update) and list() hands back those references — a live list would
  // already read as the post-mutation state. Snapshot the values before mutating.
  const todoSnapshot = (repoKey: string): { id: string; text: string; status: TodoStatus }[] =>
    todoStore.list(repoKey).map((t) => ({ id: t.id, text: t.text, status: t.status }));

  // §27.9/§27.13 — advance the flow one step when a loop step's loop reaches a success terminal. Guarded on
  // in_progress (advance throws otherwise, e.g. a flow the operator terminated while the gate resolved) and
  // run inside inTransition so the next step's entry actions fire in transition context, matching the manual
  // advance handler. A no-op guard, never a throw: a raced non-in_progress flow is left untouched.
  const autoAdvanceFlow = (repoKey: string, inputs?: Record<string, string>): void => {
    const pre = flow.state(repoKey);
    if (pre.status !== 'in_progress' || reviewerRecovery.hold(repoKey) !== null) return;
    const view = inTransition(repoKey, appLoopEntryFor('advance'), () => flow.advance(repoKey, inputs));
    recordFlowTransition(repoKey, 'advance', pre, view);
    if (inputs) audit.recordInputs(repoKey, inputs, inputTypeMap(repoKey));
  };

  // §28.4.2 — the human back-to-red gate control's flow half. A BACKWARD re-entry, so it borrows `undo`'s
  // transition identity — its §25 diff (a step.entered back at RED) is the only observable, and no distinct kind
  // is (lifecycleEvents is kind-agnostic past `start`), so a new TransitionKind would be untestable vocabulary.
  // The view push is the caller's onViewChanged, not this.
  const reopenSliceFlow = (repoKey: string, reopened: () => void): boolean =>
    reopenSliceTransition(
      {
        state: () => flow.state(repoKey),
        reopen: () => inTransition(repoKey, appLoopEntryFor('undo'), () => flow.reopenSlice(repoKey)),
        sliceStartStep: () => flow.sliceStartStep(repoKey),
        record: (pre, view) => recordFlowTransition(repoKey, 'undo', pre, view),
      },
      reopened,
    );

  // §28.7
  const epicPromotionCoordinator = createEpicPromotionCoordinator({
    readSubTickets: (def) => readEpicSubTicketsAtGate(def),
    // §28.7 — read the SAME store runEpicPromotion consults and derive "stale" from the SAME shared predicate, so
    // the gate block and the op-level guard cannot diverge. `readEpicPromotion` never throws (§appLoopState).
    promotionRecordBlock: (repoDir, epic, subTickets) => {
      const rec = readEpicPromotion(repoDir, epic);
      if (rec === 'corrupt') return 'corrupt';
      if (rec !== null && promotionRecordStale(rec.created, subTickets)) return 'stale-split';
      return null;
    },
    emitPreview: ({ repoDir, step, epic, pr, subTickets }) =>
      send(CH.flowOnEpicPromotionPreview, { sessionId: SESSION_ID, repoKey: repoDir, step, epic, pr, subTickets }),
    // §28.7 AC2/AC3 — create the sub-ticket chain + tracking issue through the real gh adapter, resumably: the
    // promotion.yaml store makes a re-run create only what is missing (a corrupt record blocks).
    runPromotion: (repoDir, request) =>
      runEpicPromotion(createRealAppEpicPromotionGitHub(repoDir), request, {
        read: (epic) => readEpicPromotion(repoDir, epic),
        write: (state) => writeEpicPromotion(repoDir, state),
      }),
    persistAccept: (repoDir, loop, step, turnKey) => writeAppLoopState(repoDir, { loop, step, turnKey, status: 'accepted' }),
    terminateFlow: (repoDir) => lifecycle.terminateUnattended(repoDir),
    audit: (repoDir, cmd, exit) => audit.recordCommand(repoDir, 'gate', cmd, exit),
    emitError: (_repoDir, reason) => loopMessages.post('error', reason),
    onViewChanged: () => pushFlowChanged(),
  });

  // One deps factory for both deciders' approve (§27.9.1 N9b.5(c)): the gh and commit ports bind their worktree at
  // construction, so each decision gets its own.
  const approveDepsFor = (repoKey: string, inputs?: Record<string, string>): AppGateDecisionDeps => ({
    ...(inputs !== undefined ? { validateEntryInputs: (repoDir: string, decision?: FlowDecision) => flow.validateEntryInputs(repoDir, 'approve', inputs, decision) } : {}),
    readRunState: (repoDir) => readAppLoopState(repoDir),
    resolveDef: (repoDir, name) => observedResolveDef(repoDir, name),
    refs: (repoDir) => {
      return resolveAppGateRefs(
        flow.state(repoDir).refs,
        trustedAppBootstraps.get(repoDir) ?? null,
      );
    },
    runSideEffect: createRealAppGateGitHub(repoKey),
    runCommitSideEffect: createRealAppGateCommit(repoKey),
    runPushSideEffect: createRealAppGatePush(repoKey),
    // §27.9.1 N9b.1
    failureHoldsGate: (repoDir, step) => {
      const load = resolveActiveDefinition(repoDir);
      return !load.ok || load.definition.steps.find((st) => st.id === step)?.gateAuthority !== 'auto';
    },
    persistAccept: (repoDir, state) => writeAppLoopState(repoDir, state),
    assembleReport: assembleFlowReport,
    advanceFlow: stepScopedAdvance((repoDir) => flow.state(repoDir).stepName, (repoDir) => autoAdvanceFlow(repoDir, inputs)),
    readStepDecision: (repoDir, step, def) => readFlowStepDecision(resolveActiveDefinition(repoDir), step, def),
    recordDecision: recordOnFlow(flow),
    auditDecision: (repoDir, step, value) => audit.recordDecision(repoDir, step, value),
    // §28.4.1/§28.8.1/§28.5.3 — every approve whose def declares the `plan` output re-sources `slices`, the last
    // one winning: the polished plan, then any RED that split its own slice. resolveInputs sets the input WITHOUT
    // re-entering the step (re-entering a planning step here would restart its loop).
    sourceSliceCount: (repoDir, def) => {
      const planBinding = def.outputs.find((o) => o.id === 'plan');
      if (planBinding === undefined) return;
      let planText = '';
      try {
        planText = readFileSync(planBinding.path, 'utf8');
      } catch {
        planText = '';
      }
      const count = sliceCountToSource(planText, flow.currentSlice(repoDir));
      if (count !== null) flow.resolveInputs(repoDir, { slices: String(count) });
    },
    // §28.4.2 — the human back-to-red control jumps the flow back to the slice's RED step (never advances).
    reopenSlice: (repoDir, reopened) => reopenSliceFlow(repoDir, reopened),
    // §28.4.2 — the brief is keyed to the slice being reopened, read back by the engine's sliceBrief below.
    recordSliceBrief: (repoDir, fromStep, text) => writeSliceBrief(repoDir, { slice: flow.currentSlice(repoDir), fromStep, text }),
    clearSliceBrief: (repoDir) => clearSliceBrief(repoDir),
    reopenStep: (repoDir) => flow.sliceStartStep(repoDir),
    audit: (repoDir, cmd, exit) => audit.recordCommand(repoDir, 'gate', cmd, exit),
    emitError: (reason) => loopMessages.post('error', reason),
    emitNotice: (reason) => loopMessages.post('notice', reason),
    // §28.5.1 — the raw fail-loud store; the executor wraps this call best-effort (like its other side-effects).
    recordBaseline: recordBaselineCommit,
    onViewChanged: () => pushFlowChanged(),
    // §27.9/AC4 — the resume+done-watch preamble mirrors the flowAppRouteOut handler below; both drive a
    // §27 engine that is idle for this repoDir after a relaunch (there is no launch-time §27 resume).
    deliverFeedback: (repoDir, s, tk, feedback) => {
      if (appEngine.activeRepoDir() !== repoDir) appEngine.resume(repoDir);
      armAppTurnDoneWatch(repoDir);
      return appEngine.requestChanges(repoDir, s, tk, feedback);
    },
    // §27.9/AC5 — redo re-enters the work turn; same resume+done-watch preamble as deliverFeedback so a
    // §27 engine idle for this repoDir after a relaunch reconstructs the gate before the clean-slate re-entry.
    deliverRedo: (repoDir, s, tk, instruction) => {
      if (appEngine.activeRepoDir() !== repoDir) appEngine.resume(repoDir);
      armAppTurnDoneWatch(repoDir);
      return appEngine.redo(repoDir, s, tk, instruction);
    },
    // §27.9/AC6 — polish is app-owned loop state written to its own file (§27.9).
    enterPolish: (repoDir, step) => enterPolish(repoDir, step),
    clearPolish: (repoDir) => clearPolish(repoDir),
    // §28.7 — an epic plan intercepts before accept; the coordinator sources the epic issue from the flow's
    // ticket ref (never re-derived — §6) and the loop name from the resolved def.
    maybeBeginEpicPromotion: (repoDir, def, step, turnKey, decider) => {
      const gateRefs = resolveAppGateRefs(flow.state(repoDir).refs, trustedAppBootstraps.get(repoDir) ?? null);
      return epicPromotionCoordinator.maybeBegin(repoDir, def, def.name, step, turnKey, { epic: gateRefs.ticket, pr: gateRefs.pr }, decider);
    },
  });
  // §27.9/§27.13 / N5 — the request-changes delivered/dropped result lets the two-way flow:appRequestChanges
  // caller hold the composer open on a drop.
  const runAppGateDecisionRaw = (repoKey: string, step: string, turnKey: string, option: GateDecisionOption, note?: string): Promise<boolean> =>
    runAppGateDecisionImpl(repoKey, step, turnKey, option, approveDepsFor(repoKey), note);

  // AC 4 — the gate-decision seam refuses a marked binding at the operation: a step that binds no
  // surviving engine (loop_namespace: legacy) never reaches the outward-facing side effect, even if its run
  // state already sits at a verdict. The binding is read from the loaded def by the step id the payload names
  // (§6), never the flow's current position — a marked step the flow has advanced past must still be found.
  const gateBindingOf = (repoKey: string, step: string): LoopBinding | null => {
    const load = resolveActiveDefinition(repoKey);
    return load.ok ? stepLoopBinding(load.definition.steps, step) : null;
  };
  const refuseGateDecision = (reason: string): void => loopMessages.post('error', reason);
  const guardedGateDecision = createGuardedGateDecision({
    bindingOf: gateBindingOf,
    refuse: refuseGateDecision,
    run: runAppGateDecisionRaw,
  });
  const runAppGateDecision: typeof guardedGateDecision = (repoKey, ...rest) => {
    const held = pickupHoldRefusal(repoKey) ?? reviewerRecovery.hold(repoKey);
    if (held === null) return guardedGateDecision(repoKey, ...rest);
    refuseGateDecision(held);
    return Promise.resolve(false);
  };
  autoGate.attachApprove(composeEngineApprove(approveDepsFor, gateBindingOf));
  const approveGate = (repoKey: string, step: string, turnKey: string, inputs?: Record<string, string>) => runAppApprove(repoKey, step, turnKey, approveDepsFor(repoKey, inputs), HUMAN_DECIDER);
  const humanApproveDeps = { pickupHold: pickupHoldRefusal, bindingOf: gateBindingOf, approve: approveGate };
  const approveFromUi = composeHumanApprove(autoGate, { ...humanApproveDeps, onRefused: refuseGateDecision });
  const humanRunners = composeHumanDecisionRunners(autoGate, {
    decide: runAppGateDecision,
    advance: (repoKey, inputs) => {
      const pre = withDerived(repoKey, flow.state(repoKey));
      const view = inTransition(repoKey, appLoopEntryFor('advance'), () => flow.advance(repoKey, inputs));
      recordFlowTransition(repoKey, 'advance', pre, view);
      if (inputs) audit.recordInputs(repoKey, inputs, inputTypeMap(repoKey));
      return view;
    },
    currentStep: (repoKey) => flow.state(repoKey).stepName,
  });
  const reviewerRecovery = createReviewerInstallationRecovery({
    install: (repoKey) => {
      const load = resolveActiveDefinition(repoKey);
      if (!load.ok) throw new Error(load.error);
      return reconcileRunReviewers(repoKey, flowReviewers(load.definition.steps, (loop) => observedResolveDef(repoKey, loop)));
    },
    remove: (repoKey) => removeRunReviewers(repoKey),
    lock: worktreeLock,
    currentView: (repoKey, notice) => trackLoop(repoKey, withNotice(withDerived(repoKey, flow.state(repoKey)), notice ?? null)),
    terminate: (repoKey) => lifecycle.terminate(repoKey),
  });
  const installRunReviewers = (repoKey: string, retry?: 'start' | 'restart'): string | null => {
    const running = identifiedAgent(tracker.summaries(), foregroundProgram());
    return reviewerInstallNotice(reviewerRecovery.prepare(repoKey, running, retry), running);
  };
  const withNotice = (view: FlowStateView, notice: string | null): FlowStateView =>
    notice === null ? view : { ...view, notice: view.notice === undefined ? notice : `${view.notice} ${notice}` };
  const preparedRunStart = (repoKey: string, retry: 'start' | 'restart', transition: () => FlowStateView): FlowStateView => {
    const notice = installRunReviewers(repoKey, retry);
    if (reviewerRecovery.hold(repoKey) !== null) {
      return trackLoop(repoKey, withDerived(repoKey, flow.state(repoKey)));
    }
    return beginRunHere(repoKey, () => trackLoop(repoKey, withNotice(withDerived(repoKey, transition()), notice)));
  };
  const flowStartTransition = composeStartTransition({
    autoGate,
    resolveForStart: (repoKey) => {
      const r = resolveRun(repoKey);
      return r.load.ok ? { definition: r.load.definition, binding: r.binding } : null;
    },
    start: (repoKey, opts) => inTransition(repoKey, appLoopEntryFor('start'), () => flow.start(repoKey, opts)),
    now: () => Date.now(),
    record: recordFlowTransition,
  });

  // Flow A (§4): every output byte goes to the renderer AND the shadow tee. §27 turn completion is detected
  // via the §27 loop area's turn-done FILE only (§27.12); there is no echo-hazardous line scanner.
  ptyProcess.onData((data) => {
    void recordHumanPrompts();
    todoDelivery.recipientChanged();
    outputGate.send(data);
    shadow.write(data);
  });
  // The hosted shell IS the session (§5); a sub-grace exit is excepted (shellExit.ts).
  let shellExited = false;
  ptyProcess.onExit(({ exitCode }) => {
    shellExited = true;
    ptyIo.markExited(); // a kept-open window (§5) must not drive the dead shell — see ptyIo.ts
    waitingDetector.dispose();
    refreshControllerStatus();
    send(CH.ptyExit, { sessionId: SESSION_ID, code: exitCode });
    if (shouldTerminateOnShellExit(performance.now() - shellSpawnedAt, config.startupExitGraceMs) && !win.isDestroyed()) {
      win.close();
    }
  });
  app.on('will-quit', holdQuitForShell(
    {
      exited: () => shellExited,
      onExit: (run) => { ptyProcess.onExit(run); },
      forceKill: () => killShell(() => ptyProcess.kill('SIGKILL')),
    },
    config.shellQuitGraceMs,
    (ms, run) => { setTimeout(run, ms); },
    () => app.quit(),
  ));

  const listFlowCatalog = (repoKey: string): FlowCatalogListResult =>
    catalogListResult(() => listCatalog({ worktreeDir: repoKey, globalRoot: flowGlobalDir }, (choices) => heldRunRecovery.outcomes(repoKey, choices)));
  const windowId = randomUUID();
  const readRoundReport = createRoundReportReader((line) => console.error(line));
  const latestRoundReport = (repoKey: string, view: FlowStateView): Promise<unknown> => readLatestRoundReport(repoKey, view, readRoundReport);
  const mcpWindowSource = () => {
    const repoKey = cwdTracker.repoKey() ?? resolveRepoKey(launchRoot);
    const view = withDerived(repoKey, flow.state(repoKey));
    const catalog = listFlowCatalog(repoKey);
    refreshControllerStatus();
    return {
      windowId,
      repoKey,
      view,
      loopMessage: currentWork?.loopMessage ?? null,
      todos: todoStore.list(repoKey),
      ...catalogView(catalog),
    };
  };
  const readMcpWindowState = async (): Promise<McpWindowState> => {
    const source = mcpWindowSource();
    return readWindowState({ ...source, latestRoundReport: await latestRoundReport(source.repoKey, source.view) });
  };
  const inputTypeMap = (repoKey: string): Record<string, string> => {
    const load = resolveActiveDefinition(repoKey);
    return stepInputTypes(load.ok ? load.definition.steps.find(step => step.id === flow.state(repoKey).stepName) : undefined);
  };
  const startFlow = (repoKey: string, inputs?: Record<string, string>): FlowStateView => {
        // §18.7.4 AC11 — serialized with the active-flow write; refused (with a visible reason) while a peer holds it.
        const started = worktreeLock.withWorktreeLock(repoKey, () => preparedRunStart(repoKey, 'start', () => {
          const started = flowStartTransition(repoKey, inputs);
          if (inputs && started.status === 'in_progress') audit.recordInputs(repoKey, inputs, inputTypeMap(repoKey));
          trustedAppBootstraps.delete(repoKey);
          return started;
        }));
        if (started.ok) return started.value;
        return trackLoop(repoKey, { ...withDerived(repoKey, flow.state(repoKey)), notice: started.reason });
  };
  const advanceFlow = (repoKey: string, step: string | undefined, inputs?: Record<string, string>): FlowStateView => {
        if (flow.state(repoKey).status === 'in_progress') installRunReviewers(repoKey);
        const pre = withDerived(repoKey, flow.state(repoKey));
        const held = pickupHoldRefusal(repoKey) ?? reviewerRecovery.hold(repoKey);
        if (held !== null) return trackLoop(repoKey, { ...pre, notice: held });
        const awaits = flow.pendingDecision(repoKey);
        if (awaits !== null) return trackLoop(repoKey, { ...pre, notice: undecidedAdvanceNotice(awaits) });
        const ready = pre.loop ? pre.loop.ready : (pre.derived?.ready ?? true);
        const view = humanRunners.advance(repoKey, step, inputs);
        if (view === null) {
          return trackLoop(repoKey, { ...pre, notice: 'Not advanced: the flow has moved past the step you advanced.' });
        }
        if (ready) return trackLoop(repoKey, view);
        const notice = pre.loop
          ? 'Advanced while the loop still needs you.'
          : 'Advanced with todos still outstanding.';
        return trackLoop(repoKey, { ...view, notice });
  };
  const chooseFlow = (repoKey: string, id: string) => {
    const result = activeFlowGate.set(repoKey, id);
    if (result.ok) pushFlowChanged();
    return result;
  };
  const prepareAppTurnRoute = (repoKey: string): string | null => {
    const held = pickupHoldRefusal(repoKey);
    if (held !== null) { loopMessages.post('error', held); return held; }
    if (appEngine.activeRepoDir() !== repoKey) appEngine.resume(repoKey);
    armAppTurnDoneWatch(repoKey);
    return null;
  };
  const routeAppTurn = (repoKey: string, step: string, turnKey: string, action: 'retry' | 'accept' | 'terminate'): void => {
    if (prepareAppTurnRoute(repoKey) === null) appEngine.routeOut(repoKey, step, turnKey, action);
  };
  const entryStatus = (repoKey: string): McpOperationResult | null => {
    if (pickupConfirmations.view(repoKey)) return { kind: 'waiting-on-dialog', message: 'Waiting on pickup confirmation at the machine.' };
    if (pickupInFlight?.repoKey === repoKey) return { kind: 'taken', message: 'Pickup started.' };
    return null;
  };
  const entryOutcome = (repoKey: string, view: FlowStateView, verb: string): McpOperationResult => {
    pushFlowChanged();
    if (view.pickupConfirm) return { kind: 'waiting-on-dialog', message: `${verb}; waiting on pickup confirmation at the machine.` };
    if (pickupInFlight?.repoKey === repoKey) return { kind: 'taken', message: `${verb}; pickup started.` };
    return { kind: 'taken', message: `${verb}.${view.notice ? ` ${view.notice}` : ''}` };
  };
  const todoOperations: typeof todoStore = {
    list: (repo) => todoStore.list(repo),
    add: (repo, text, source) => changeTodos(repo, () => todoStore.add(repo, text, source)),
    update: (repo, id, text) => changeTodos(repo, () => todoStore.update(repo, id, text)),
    reorder: (repo, ids) => changeTodos(repo, () => todoStore.reorder(repo, ids)),
    setStatus: (repo, id, status) => changeTodos(repo, () => todoStore.setStatus(repo, id, status)),
    delete: (repo, id) => changeTodos(repo, () => todoStore.delete(repo, id)),
    clear: (repo) => changeTodos(repo, () => todoStore.clear(repo)),
  };
  function changeTodos(repo: string, change: () => ReturnType<typeof todoStore.list>) {
    const before = todoSnapshot(repo);
    const list = change();
    audit.recordTodoChange(repo, before, list);
    send(CH.todoChanged, { sessionId: SESSION_ID, repoKey: repo });
    pushFlowChanged();
    return list;
  }
  const captureReport = () => captureLastReport(SESSION_ID, store, scanner);
  const todoDelivery = createMcpTodoDelivery({
    sessions: sessionTurns,
    destination: (pid, tmux) => {
      const recipient = sessionRecipient(pid, ptyProcess.pid, tmux);
      if (!recipient) return null;
      if (tmux !== undefined) return recipient.pane === undefined ? null : { identity: recipient.identity, ...createPaneTransport(tmux, recipient.pane) };
      return { identity: recipient.identity,
        paste: data => ptyIo.io.write(wrapForPaste(data, shadow.isBracketedPaste())),
        write: data => ptyIo.io.write(data),
      };
    },
    markSent: (repo, todo) => { todoOperations.setStatus(repo, todo, 'in_progress'); },
    deliveryObserver: () => audit.deliveryObserver(), noteInjection: () => suppressor.noteInjection(),
    reportDrop: reason => console.error('MCP todo delivery dropped:', reason),
  });
  deliverMcpTodos = () => todoDelivery.flush(agentActivity === 'quiet');
  const mcpActions = createMcpActions({
    todos: todoOperations,
    captureReport: () => {
      const events = captureReport();
      if (events.length) send(CH.captureChanged, { sessionId: SESSION_ID, events });
      return events;
    },
    sendTodo: todoDelivery.send,
    windowId,
    readState: readMcpWindowState,
    readActionState: () => readWindowState({ ...mcpWindowSource(), latestRoundReport: null }),
    entryStatus,
    gate: createMcpGateOperations({
      ...humanApproveDeps, autoGate,
      decide: (repoKey, step, turnKey, option, note) => runAppGateDecisionOutcome(repoKey, step, turnKey, option, approveDepsFor(repoKey), note),
    }),
    validateEntryInputs: (repoKey, action, values) => {
      if (action === 'start') return flow.validateEntryInputs(repoKey, action, values);
      const state = flow.state(repoKey);
      const run = readAppLoopState(repoKey);
      const def = run && run.step === state.stepName ? observedResolveDef(repoKey, run.loop) : null;
      const decision = readFlowStepDecision(resolveActiveDefinition(repoKey), state.stepName, def?.ok ? def.def : null);
      if (decision.kind === 'invalid') return { valid: false, reason: decisionProblemText(decision.problem) };
      return flow.validateEntryInputs(repoKey, action, values, decision.kind === 'ok' ? decision.decision : undefined);
    },
    chooseFlow,
    retry: (repoKey, step, turnKey) => {
      const reason = prepareAppTurnRoute(repoKey);
      return reason === null ? appEngine.retry(repoKey, step, turnKey) : { taken: false, reason };
    },
    dismissLoopMessage: (id) => loopMessages.dismiss(id),
    start: (repoKey, inputs) => {
      const view = startFlow(repoKey, inputs);
      pushFlowChanged();
      return startedAnswer(view, entryStatus(repoKey));
    },
    advance: (repoKey, step, inputs) => entryOutcome(repoKey, advanceFlow(repoKey, step, inputs), 'Advanced'),
    terminate: (repoKey) => {
      const result = lifecycle.terminate(repoKey);
      pushFlowChanged();
      return terminatedAnswer(result);
    },
  });
  function recordHumanPrompts(): Promise<void> {
    return sessionAudit.observe();
  }
  const callMcp = createMcpCallHandler({ repo: () => cwdTracker.repoKey() ?? resolveRepoKey(launchRoot), sessions: sessionTurns, audit, actions: mcpActions });
  answerMcp = async (request, caller) => {
    if (request.tool !== MCP_HOOK_REPORT) return callMcp(request, caller);
    if (caller.session !== null) await sessionAudit.report(caller.session, request.args, caller.tmux);
    deliverMcpTodos();
    return null;
  };

  const disposeIpc = registerIpcListeners(
    ipcMain,
    {
      [CH.ptyInput]: (_e, m) => {
        if (isValidInput(m)) ptyIo.io.write(m.data);
      },
      // PTY and shadow must never diverge in size, or captures mis-wrap (§4 flow F).
      [CH.ptyResize]: (_e, m) => {
        if (isValidResize(m)) {
          ptyIo.io.resize(m.cols, m.rows);
          shadow.resize(m.cols, m.rows);
        }
      },
      [CH.monitorCapture]: (_e, m) => {
        if (isValidCapture(m)) send(CH.monitorEvent, { sessionId: SESSION_ID, event: store.addCapture(m) });
      },
      // Dismiss removes from the store so a reloaded pane's replay won't resurrect it;
      // removing a report cascades to its findings (§15.6).
      [CH.monitorDismiss]: (_e, m) => {
        if (isValidDismiss(m)) store.remove(m.eventId);
      },
      [CH.monitorDismissAll]: (_e, m) => {
        if (isValidDismissAll(m)) store.clear();
      },
      // Mark as chrome (§15.x): learn the block's glyphs so future furniture is filtered, then retract
      // this capture (cascading to findings) so a reloaded pane's replay won't resurrect it.
      [CH.monitorLearnChrome]: (_e, m) => {
        if (!isValidLearnChrome(m)) return;
        chromeProfile.learn(learnMarkers(m.sample));
        store.remove(m.eventId);
        send(CH.monitorEventRemoved, { sessionId: SESSION_ID, eventId: m.eventId });
      },
      [CH.agentInject]: (_e, m) => {
        if (isValidInject(m)) inject(m.text, { submit: m.submit });
      },
      // §27.12c — the §27-only work-turn route-out (retry / accept-present-artifact / terminate), acting on
      // the step+turn identity the payload names (§6), never ambient state. After a relaunch the engine has
      // no live turn, so reconstruct the stopped turn from the persisted §27 run state first (never re-driven
      // — only made routable); a live turn for this repo already matches, so the resume is skipped. The
      // done-file watch is armed unconditionally: the derived view (provideAppLoopView) may have already
      // reconstructed the stranded turn, so gating the arm on the resume would leave a Retry re-injection
      // without a completion signal — injector and completion signal must be armed together (§27.12).
      [CH.flowAppRouteOut]: (_e, m) => {
        if (!isValidFlowAppRouteOut(m)) return;
        routeAppTurn(m.repoKey, m.step, m.turnKey, m.action);
      },
      // §27.9/AC9 — arm the §27 queued interrupt for the step the payload names (§6). Persisted independently
      // of the run-state document (armInterrupt), so it survives a relaunch and no turn-status write clobbers
      // it; the consolidator honors it at its next invocation. Best-effort: a write failure (planted symlink,
      // ENOSPC) must never crash the IPC handler — the arm simply does not land, and the operator can retry.
      [CH.flowArmInterrupt]: (_e, m) => {
        if (!isValidFlowArmInterrupt(m)) return;
        try {
          armInterrupt(m.repoKey, m.step);
        } catch (e) {
          loopMessages.post('error', `could not arm the interrupt: ${e instanceof Error ? e.message : String(e)}`);
          return;
        }
        pushFlowChanged();
      },
      // §27.10 — the step and the destroyed resources are both named in the payload, so an answer cannot
      // be applied to a step, or a resource set, the operator was never shown.
      [CH.flowResolveAppBootstrapConflict]: (_e, m) => {
        if (isValidFlowResolveAppBootstrapConflict(m)) {
          appBootstrapCoordinator?.resolve(m.repoKey, m.step, m.wipe, {
            repository: m.repository,
            branch: m.branch,
            localOid: m.localOid,
            remoteOid: m.remoteOid,
            pullRequests: m.pullRequests,
          });
        }
      },
      // §28.7 — the step is named in the payload, so an answer cannot be applied to a gate the operator was
      // never shown (§6); the coordinator's held-key matches repoKey+step.
      [CH.flowResolveEpicPromotion]: (_e, m) => {
        if (isValidFlowResolveEpicPromotion(m)) void epicPromotionCoordinator.resolve(m.repoKey, m.step, m.confirm);
      },
      // Clipboard is an OS resource owned by main (§7.7); the sandboxed preload can't reach it.
      [CH.clipboardWrite]: (_e, m) => {
        if (isValidClipboardWrite(m)) clipboard.writeText(m.text);
      },
      // Global UI prefs (§16.6) — no sessionId; persisted to userData.
      [CH.uiSetSettings]: (_e, m) => {
        if (!isValidSetSettings(m)) return;
        const wasShowing = uiSettings.get().showTokenCounts;
        const showing = uiSettings.set(m.settings).showTokenCounts;
        if (showing !== wasShowing) void tokenMeter.setShowing(showing);
      },
    },
    {
      [CH.monitorReplay]: () => store.list(),
      // §16.3: this query exists because cwd:changed fires only on key change, so a pane that mounted
      // after the first OSC 7 learns the repo key only by asking. Falls back to the spawn cwd (else
      // todos no-op for lack of a key), mirroring viewerCwd (§20.1).
      [CH.monitorCurrentRepo]: () =>
        currentRepoInfo(cwdTracker.cwd(), cwdTracker.repoKey(), launchRoot),
      [CH.uiGetSettings]: () => uiSettings.get(),
      [CH.clipboardRead]: (): string => clipboard.readText(), // Paste source (§7.7)
      // "Capture last report" (§21.1): returned to the caller, never broadcast — onEvent would prepend
      // a duplicate rather than replace the single slot. Fail-closed to [], which the renderer reads as
      // "nothing captured, keep the prior report" (§6 live-session check).
      [CH.captureLast]: (_e, m) =>
        isValidCaptureLast(m) ? captureReport() : [],
      // §27.9/§27.13 / N5 / §6 / AC7 — approve, polish and back-to-red without a brief. The reply is whether the
      // decision landed, sent once main has finished acting on it, so the gate's controls hold until then.
      // Fail-closed to false.
      [CH.flowAppGateDecision]: async (_e, m) => {
        if (!isValidFlowAppGateDecision(m)) return false;
        if (m.option !== 'approve') return humanRunners.decide(m.repoKey, m.step, m.turnKey, m.option);
        return (await approveFromUi(m.repoKey, m.step, m.turnKey)).kind === 'advanced';
      },
      // §27.9/AC4 — request-changes is TWO-way: it returns whether the round started so the
      // feedback composer holds open on a drop and never loses the human's input. Fail-closed to false.
      [CH.flowAppRequestChanges]: (_e, m) =>
        isValidFlowAppRequestChanges(m) ? humanRunners.decide(m.repoKey, m.step, m.turnKey, 'request-changes', m.feedback) : false,
      // §27.9/AC5 — redo is TWO-way like request-changes: it returns whether the work turn re-entered so the redo
      // composer holds open on a drop and never loses the human's instruction. The instruction rides as `note`.
      // Fail-closed to false.
      [CH.flowAppRedo]: (_e, m) =>
        isValidFlowAppRedo(m) ? humanRunners.decide(m.repoKey, m.step, m.turnKey, 'redo', m.instruction) : false,
      // §28.4.2 — back-to-red with a brief is TWO-way like redo: it returns whether the flow is back at its return step so the
      // composer holds open on a failed reopen and never loses the brief. Fail-closed to false.
      [CH.flowAppBackToRed]: (_e, m) =>
        isValidFlowAppBackToRed(m) ? humanRunners.decide(m.repoKey, m.step, m.turnKey, 'back-to-red', m.brief) : false,
      // Todo CRUD (§16.4): fail-closed to [] on a malformed payload, so a bad message can never mutate
      // another repo's list. A mutation that moves the n/m count (add/setStatus/delete) pushes
      // flow:onStateChanged so the strip's derived count follows (§24.2.2 S5).
      [CH.todoList]: (_e, m) => (isValidTodoList(m) ? todoStore.list(m.repoKey) : []),
      [CH.todoAdd]: (_e, m) => isValidTodoAdd(m) ? todoOperations.add(m.repoKey, m.text, m.source) : [],
      [CH.todoUpdate]: (_e, m) => isValidTodoUpdate(m) ? todoOperations.update(m.repoKey, m.id, m.text) : [],
      [CH.todoReorder]: (_e, m) => isValidTodoReorder(m) ? todoOperations.reorder(m.repoKey, m.orderedIds) : [],
      [CH.todoSetStatus]: (_e, m) => isValidTodoSetStatus(m) ? todoOperations.setStatus(m.repoKey, m.id, m.status) : [],
      [CH.todoDelete]: (_e, m) => isValidTodoDelete(m) ? todoOperations.delete(m.repoKey, m.id) : [],
      // Artifact viewer (§20.1/§20.2): discover/read against the live cwd (see viewerCwd). Read is
      // path-escape-guarded.
      [CH.viewerTree]: (_e, m) => (isValidViewerTree(m) ? discover(viewerCwd(), m.scope) : emptyTree(viewerCwd())),
      [CH.viewerRead]: (_e, m) => (isValidViewerRead(m) ? readArtifact(viewerCwd(), m.relPath) : null),
      // Flow lifecycle (§24.2.2). An illegal transition throws (machine invariant) → the invoke
      // rejects and the strip re-pulls; a malformed payload fails closed to a benign error view.
      [CH.flowState]: (_e, m) => {
        if (!isValidFlowRequest(m)) return flowRequestError();
        const view = trackLoop(m.repoKey, withDerived(m.repoKey, flow.state(m.repoKey)));
        // A coordinator-produced async notice (busy shell at hand-off) rides exactly
        // ONE state response: attach it when this view carries none, and consume it so it is not re-sent.
        if (view.notice !== undefined) return view;
        const pending = pendingNotices.take(m.repoKey);
        return pending === undefined ? view : { ...view, notice: pending };
      },
      [CH.flowStart]: (_e, m) => {
        if (!isValidFlowRequest(m) || !knownRepoKeys.has(m.repoKey)) return flowRequestError();
        return startFlow(m.repoKey);
      },
      // Advancing while NOT ready is a human override (§19.2): warns via a one-shot notice but still
      // completes. Readiness is read from the PRE-advance state — loop readiness for a loop step, else
      // the todo gate (S5).
      [CH.flowAdvance]: (_e, m) => {
        if (!isValidFlowAdvance(m) || !knownRepoKeys.has(m.repoKey)) return flowRequestError();
        return advanceFlow(m.repoKey, m.step);
      },
      [CH.flowRestart]: (_e, m) => {
        if (!isValidFlowRequest(m) || !knownRepoKeys.has(m.repoKey)) return flowRequestError();
        const restarted = worktreeLock.withWorktreeLock(m.repoKey, () => preparedRunStart(m.repoKey, 'restart', () => {
          if (flow.state(m.repoKey).status === 'done' && !trustedAppBootstraps.forgetIfRemovable(m.repoKey)) {
            return { ...withDerived(m.repoKey, flow.state(m.repoKey)), notice: RESTART_KEEPS_PICKUP };
          }
          return recordedTransition(m.repoKey, 'restart', () => flow.restart(m.repoKey));
        }));
        if (restarted.ok) return restarted.value;
        return trackLoop(m.repoKey, { ...withDerived(m.repoKey, flow.state(m.repoKey)), notice: restarted.reason });
      },
      [CH.flowUndo]: (_e, m) => {
        if (!isValidFlowRequest(m) || !knownRepoKeys.has(m.repoKey)) return flowRequestError();
        const held = reviewerRecovery.hold(m.repoKey) ?? pickupHoldRefusal(m.repoKey);
        if (held !== null) return trackLoop(m.repoKey, { ...withDerived(m.repoKey, flow.state(m.repoKey)), notice: held });
        return recordedTransition(m.repoKey, 'undo', () => flow.undo(m.repoKey));
      },
      // Terminate (#26, §18.7.2 AC6): the flow manager refuses it, writing nothing, unless the run has begun.
      // The audit write is best-effort (§25.7) and never blocks the reset (AC5–AC7 hold unconditionally). Per
      // AC9/AC10 nothing here signals the terminal process or touches external agent-loop engine state.
      [CH.flowTerminate]: (_e, m) => {
        if (!isValidFlowRequest(m) || !knownRepoKeys.has(m.repoKey)) return flowRequestError();
        return reviewerRecovery.terminate(m.repoKey);
      },
      // Provide a step's typed input (§18.4 / §24.2.3 T3); the returned view's notice carries any §19.3
      // busy-shell refusal.
      [CH.flowProvideInput]: async (_e, m) => {
        if (!isValidFlowProvideInput(m) || !knownRepoKeys.has(m.repoKey)) return flowRequestError();
        const load = resolveActiveDefinition(m.repoKey);
        const step = load.ok ? load.definition.steps[flow.state(m.repoKey).position - 1] : undefined;
        const types = stepInputTypes(step);
        const ticket = await submitTicketInputs(m.values, step, {
          currentRepository: () => originGitHubRepository(m.repoKey),
          entryToken: () => currentFlowEntryTokens.get(m.repoKey),
        });
        if (ticket.kind === 'stale') return trackLoop(m.repoKey, withDerived(m.repoKey, flow.state(m.repoKey)));
        if (ticket.kind === 'refused') {
          const now = flow.state(m.repoKey);
          const reprompt = now.status === 'in_progress' && now.stepName === m.step ? { prompt: ticket.prompt } : {};
          return trackLoop(m.repoKey, { ...withDerived(m.repoKey, now), notice: ticket.notice, ...reprompt });
        }
        const values = ticket.values;
        const current = flow.state(m.repoKey);
        const held = pickupHoldRefusal(m.repoKey);
        if (held !== null) return trackLoop(m.repoKey, { ...withDerived(m.repoKey, current), notice: held });
        if (current.status !== 'in_progress' || current.stepName !== m.step) {
          return trackLoop(m.repoKey, withDerived(m.repoKey, current));
        }
        audit.recordInputs(m.repoKey, values, types);
        const view = inTransition(m.repoKey, 're-entry', () => flow.provideInput(m.repoKey, values));
        return trackLoop(m.repoKey, withDerived(m.repoKey, view));
      },
      [CH.flowSetTitle]: (_e, m) => {
        if (!isValidFlowSetTitle(m)) throw new Error('invalid flow:setTitle request');
        if (!knownRepoKeys.has(m.repoKey)) throw new Error('cannot name an unregistered repo');
        const view = flow.setTitle(m.repoKey, m.title);
        pushFlowChanged();
        return trackLoop(m.repoKey, withDerived(m.repoKey, view));
      },
      // §18.7.4 AC7/AC11 — the authoritative main-side write gate. A permitted write changes which flow
      // resolves, so re-pull the strip to render it (§24.2.2).
      [CH.flowSetActiveFlow]: (_e, m) => {
        if (!isValidFlowSetActiveFlow(m) || !knownRepoKeys.has(m.repoKey)) {
          return { ok: false, reason: 'invalid flow:setActiveFlow request' };
        }
        return chooseFlow(m.repoKey, m.id);
      },
      [CH.flowClearActiveFlow]: (_e, m) => {
        if (!isValidFlowClearActiveFlow(m) || !knownRepoKeys.has(m.repoKey)) {
          return { ok: false, reason: 'invalid flow:clearActiveFlow request' };
        }
        const result = activeFlowGate.clear(m.repoKey);
        if (result.ok) pushFlowChanged();
        return result;
      },
      [CH.flowListCatalog]: (_e, m): FlowCatalogListResult => {
        if (!isValidFlowListCatalog(m) || !knownRepoKeys.has(m.repoKey)) {
          return { ok: false, reason: 'invalid flow:listCatalog request' };
        }
        return listFlowCatalog(m.repoKey);
      },
      // §27.10 — the answer names its offer, so it can never pick for a start the operator was not shown.
      [CH.flowResolveAdoptTicket]: (_e, m): ResolveAdoptTicketResult => {
        if (!isValidFlowResolveAdoptTicket(m)) return { ok: false, reason: 'invalid flow:resolveAdoptTicket request' };
        return appBootstrapCoordinator?.resolveTicket(m.repoKey, m.step, m.choiceId, m.answer) ?? { ok: false, reason: 'no pickup is waiting for a ticket choice' };
      },
      [CH.flowConfirmRunPickup]: (_e, m): Promise<ConfirmRunPickupResult> =>
        isValidFlowConfirmRunPickup(m) && knownRepoKeys.has(m.repoKey)
          ? pickupConfirmations.confirm(m.repoKey, m.run, m.pr, m.ticket)
          : Promise.resolve({ ok: false, reason: 'invalid flow:confirmRunPickup request' }),
      [CH.flowRebindHeldRun]: (_e, m): RebindResult => {
        if (!isValidFlowRebindHeldRun(m) || !knownRepoKeys.has(m.repoKey)) {
          return { ok: false, reason: 'invalid flow:rebindHeldRun request' };
        }
        return lifecycle.rebind(m.repoKey, m.choice, m.ifStepMissing);
      },
      // §24.2.3 T7 — resolve a ref's detail for the popout (best-effort; null degrades to bare number).
      [CH.flowGithubRef]: (_e, m): Promise<GithubRef | null> =>
        isValidFlowGithubRef(m) ? githubRefs(m.repoKey, m.kind, m.number) : Promise.resolve(null),
      // §24.2.3 T7 — open a ref's GitHub url externally. The OS receives the NORMALIZED url the
      // allow-list approved (CWE-601), never the raw payload, so a host-spoofing control char can't
      // make a permissive OS handler open a different host than was validated.
      [CH.appOpenExternal]: async (_e, m): Promise<boolean> => {
        const url = openExternalTarget(m);
        if (url === null) return false;
        await shell.openExternal(url);
        return true;
      },
      // Template picker (§6/§4.1): GATED to an in_progress step (operator decision — the picker shows
      // only while a step is active) and carries the step's bound template as the default.
      [CH.todoTemplateList]: (_e, m) => {
        if (!isValidTemplateList(m)) return { templates: [] };
        if (flow.state(m.repoKey).status !== 'in_progress') return { templates: [] };
        const load = resolveActiveDefinition(m.repoKey);
        const templates = load.ok ? listTodoTemplates(todoTemplatesDir(load.flowDir)) : [];
        const defaultRef = flow.state(m.repoKey).templateRef;
        return defaultRef ? { templates, defaultRef } : { templates };
      },
      [CH.todoTemplateInstantiate]: (_e, m) => {
        if (!isValidTemplateInstantiate(m)) return [];
        const before = todoSnapshot(m.repoKey);
        const list = instantiateTemplate(m.repoKey, m.ref);
        audit.recordTodoChange(m.repoKey, before, list); // §25.5
        pushFlowChanged(); // instantiation can add todos → the strip's n/m total moves (§24.2.2 S5)
        return list;
      },
      // Install bundled examples (§18.1/§23.4/§27.8): bundles resolve build-aware (packaged resources vs
      // the unpackaged app path); the flow lands in the GLOBAL flow home read back as the global fallback by
      // resolveActiveDefinition, and the app loop definitions and commands land in the user-level
      // Claude config directories that the engine and Claude Code discover from.
      [CH.installExamplesPreview]: (_e, m) => installExamples.preview(m),
      [CH.installExamplesApply]: (_e, m) => installExamples.apply(m),
      [CH.setupStatus]: (_e, m): Promise<SetupStatusReply> =>
        isValidSetupStatus(m) && knownRepoKeys.has(m.repoKey)
          ? setupStatus(m.repoKey)
          : Promise.resolve({ ok: false, reason: 'invalid setup:status request' }),
      [CH.setupDismiss]: (_e, m): SetupDismissReply =>
        isValidSetupDismiss(m) && (m.dismissal.kind !== 'repo' || knownRepoKeys.has(m.dismissal.repoKey))
          ? setupCheck.dismiss(m.dismissal)
          : { ok: false, reason: 'invalid setup:dismiss request' },
      [CH.setupAgentState]: (_e, m): HostedAgentState => (isValidSetupAgentState(m) ? hostedAgentState() : 'absent'),
    },
  );

  let auditClose: Promise<void> | undefined;
  let auditClosed = false;
  win.on('close', event => {
    if (auditClosed) return;
    event.preventDefault();
    auditClose ??= sessionAudit.close().finally(() => {
      auditClosed = true;
      win.close();
    });
  });

  win.on('closed', () => {
    // §5 grace-kept-open close: the shell may already have exited, so ptyProcess.kill() can throw
    // ESRCH — each step is isolated so one failure never strands the others (disposeAll).
    disposeAll([
      unregisterController,
      () => todoDelivery.close(),
      () => disposeIpc(),
      () => ptyProcess.kill(),
      () => scanner.dispose(),
      () => suppressor.dispose(),
      () => cwdTracker.dispose(),
      () => tracker.dispose(),
      () => shadow.dispose(),
      () => stopViewerWatch(),
      () => {
        if (appTurnTimer) clearTimeout(appTurnTimer);
        if (agentWaitTimer) clearTimeout(agentWaitTimer);
      },
      () => disposeCostSampleTimers(),
      () => unwatchAppTurnDone?.(),
    ]);
  });

  const rendererReady = (event: Electron.IpcMainEvent, message: { sessionId?: unknown }) => {
    if (event.sender === win.webContents && message?.sessionId === SESSION_ID) outputGate.open();
  };
  ipcMain.on(CH.startupRendered, rendererReady);
  win.once('closed', () => ipcMain.removeListener(CH.startupRendered, rendererReady));
  releaseStartup();
}

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  app.quit();
});
