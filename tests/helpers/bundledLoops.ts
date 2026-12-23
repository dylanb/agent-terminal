// §27.8 — `example/loops-v2/<flow>/<loop>/` or the shared `example/loops-v2/<loop>/`.

import { readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { resolveLoopDefV2, type LoopDefV2, type LoopDefV2Result } from '../../src/main/loopDefV2';
import { listLoopFolders, type LoopFolder } from '../../src/main/loopFolders';
import { resolveExampleLoopsV2Dir } from '../../src/main/exampleAssets';

export const REPO_DIR = resolve(__dirname, '..', '..');
export const BUNDLED_LOOPS_ROOT = resolveExampleLoopsV2Dir({ packaged: false, appPath: REPO_DIR });

function bundledFolderOf(loop: string): LoopFolder {
  const folder = listLoopFolders(BUNDLED_LOOPS_ROOT).find((f) => f.name === loop);
  if (folder === undefined) throw new Error(`no bundled loop ${loop}`);
  return folder;
}

export function bundledFlowOf(loop: string): string | undefined {
  return bundledFolderOf(loop).flow ?? undefined;
}

export function bundledLoopRel(loop: string): string {
  return relative(BUNDLED_LOOPS_ROOT, bundledFolderOf(loop).dir);
}

export function bundledLoopDir(loop: string): string {
  return bundledFolderOf(loop).dir;
}

export function resolveBundledLoop(loop: string): LoopDefV2Result {
  return resolveLoopDefV2(loop, {
    tiers: { operator: null, appBundled: BUNDLED_LOOPS_ROOT, retired: null },
    repoDir: REPO_DIR,
    flow: bundledFlowOf(loop),
  });
}

export interface BundledFlowLoop {
  flow: string | undefined;
  loop: string;
}

/** Include both shared loops and every flow-specific copy. */
export function bundledFlowLoops(): BundledFlowLoop[] {
  return listLoopFolders(BUNDLED_LOOPS_ROOT).map(({ flow, name }) => ({ flow: flow ?? undefined, loop: name }));
}

/** The pair's def, resolved within its own flow; throws when it does not resolve. */
export function resolveBundledFlowLoop({ flow, loop }: BundledFlowLoop): { def: LoopDefV2; defDir: string } {
  const r = resolveLoopDefV2(loop, { tiers: { operator: null, appBundled: BUNDLED_LOOPS_ROOT, retired: null }, repoDir: REPO_DIR, flow });
  if (!r.ok) throw new Error(`${flow}/${loop} does not resolve: ${r.reason}`);
  return { def: r.def, defDir: r.defDir };
}

/** The consolidator recipe of every bundled def that declares one. */
export function bundledConsolidatorRecipes(): (BundledFlowLoop & { path: string })[] {
  return bundledFlowLoops().flatMap((p) => {
    const { rounds } = resolveBundledFlowLoop(p).def;
    return rounds.kind === 'engine' ? [{ ...p, path: rounds.consolidator }] : [];
  });
}

export interface BundledGoalLoop extends BundledFlowLoop {
  goal: string;
  workRecipe: string;
  /** The work recipe and every other prompt file the def names. */
  promptFiles: string[];
}

/** Every bundled def with a work goal and reviewers. */
export function bundledGoalLoopsWithReviewers(): BundledGoalLoop[] {
  return bundledFlowLoops().flatMap((p) => {
    const { def } = resolveBundledFlowLoop(p);
    if (def.work.goal === undefined || def.reviewers.length === 0) return [];
    return [{ ...p, goal: def.work.goal, workRecipe: def.work.recipe, promptFiles: [def.work.recipe, ...(def.brief === undefined ? [] : [def.brief])] }];
  });
}

/** Every Markdown file under a `charter/` folder anywhere in the bundle. */
export function bundledCharterFiles(): string[] {
  return readdirSync(BUNDLED_LOOPS_ROOT, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.md') && relative(BUNDLED_LOOPS_ROOT, e.parentPath).split(sep).includes('charter'))
    .map((e) => join(e.parentPath, e.name))
    .sort();
}
