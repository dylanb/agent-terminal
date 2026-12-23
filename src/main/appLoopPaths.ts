import { TURN_DONE_FILENAME } from '../shared/loopTurn';

export const APP_LOOP_DIR_SEGMENTS = ['.agent-terminal', 'loop'] as const;

export const APP_DONE_REL_PATH = [...APP_LOOP_DIR_SEGMENTS, TURN_DONE_FILENAME].join('/');

export const ARTIFACTS_SUBDIR = 'artifacts';

export const LOOP_OVERRIDE_FILE = '.agent-loop.yaml';
export const LOOP_OVERRIDE_MAP_KEY = 'loops';

export function loopDefRelPath(name: string): string {
  return `${name}/${name}.yaml`;
}

/** Whether a tree entry named `name` is the loop area's segment at `depth` on a filesystem that folds case or
 *  Unicode form, as the default macOS and Windows ones do. */
export function namesAppLoopSegment(name: string, depth: 0 | 1): boolean {
  return name.normalize('NFC').toLowerCase() === APP_LOOP_DIR_SEGMENTS[depth];
}
