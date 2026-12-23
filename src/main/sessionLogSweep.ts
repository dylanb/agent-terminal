// The session-JSONL layout is Claude Code's PRIVATE format — an external dependency the app does not
// control (§27.11).

import path from 'node:path';
import { type ModelTokens } from '../shared/pricing';
import { logFilesInWindow } from './sessionLogFiles';
import { createLogStream } from './sessionLogStream';
import { createRunTotals } from './sessionLogRecords';
import { userConfigRootFrom } from './userConfig';
import { encodeProjectDir } from './agentUsage/logRoots';

/** The directory the repo's session JSONL logs live in. `APP_SESSION_LOG_ROOT` overrides it with an EXACT
 *  directory (the test seam, where the fake-agent writes its fixtures); otherwise it hangs off the same
 *  user-config root the installer seeds, so a CLAUDE_CONFIG_DIR redirect moves both together. A RELATIVE
 *  override is refused on BOTH branches: Claude Code is a separate process with its own cwd, so a relative
 *  value has no single meaning and anchoring it at ours reads a directory nobody writes (CWE-829). */
export function sessionLogDir(repoPath: string, env: NodeJS.ProcessEnv, home: string): string | null {
  const override = env.APP_SESSION_LOG_ROOT;
  if (override && override.length > 0) return path.isAbsolute(override) ? override : null;
  const root = userConfigRootFrom(env, home);
  return root === null ? null : path.join(root, 'projects', encodeProjectDir(repoPath));
}

export interface SessionSweepOptions {
  /** Epoch ms the run's window opens at; absent sweeps unbounded. */
  since?: number;
  /** How much of a log is read before the sweep relinquishes the event loop (§27.11 / AC 7). */
  chunkBytes: number;
}

/** A sweep of ONE run's window over a repo's session logs (§27.11), composed of the three concerns each
 *  drain moves through: which logs are in the window, what each has gained since it was last read, and how
 *  a line folds into the run's totals. Every drift the private log format can produce degrades — an absent
 *  root, an unreadable file, an unparseable or over-long line — but a REFUSED root, a root that exists and
 *  refuses enumeration, and a chunk size that cannot be allocated all THROW, because a caller that read any
 *  of them as empty would price the run at a confident $0.00. */
export interface SessionSweep {
  /** Consume everything the run's logs have gained, and answer the run's per-model totals so far. A drain
   *  begun while one is still in flight answers with that one rather than walking the tree a second time
   *  from the same read positions. */
  drain(): Promise<ModelTokens[]>;
  /** Release the read positions and the totals. The run they were accumulated for is over: a drain already
   *  in flight is fenced off, so neither its fold nor the read positions it would leave behind reach the
   *  ledger the next drain answers from. */
  close(): void;
}

/** Open a sweep over `logDir` for a run window opening at `options.since` (§27.11). Read positions live in
 *  memory, so a relaunch mid-run rebuilds the figure with one catch-up pass from the flow's recorded start
 *  and streams from there. */
export function openSessionSweep(logDir: string | null, options: SessionSweepOptions): SessionSweep {
  const stream = createLogStream(options.chunkBytes);
  let totals = createRunTotals(options.since);
  let inFlight: Promise<ModelTokens[]> | null = null;
  let generation = 0;

  const walk = async (): Promise<ModelTokens[]> => {
    const mine = generation;
    const run = totals;
    if (logDir === null) throw new Error('session log root refused');
    for await (const file of logFilesInWindow(logDir, options.since)) {
      if (generation !== mine) return run.totals();
      for await (const line of stream.lines(file)) run.fold(line);
    }
    return run.totals();
  };

  return {
    drain(): Promise<ModelTokens[]> {
      inFlight ??= walk().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },

    close(): void {
      generation += 1;
      inFlight = null;
      stream.forget();
      totals = createRunTotals(options.since);
    },
  };
}
