import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  copyExampleFlows,
  copyExampleLoopsV2,
  copyExampleCommands,
  copyExampleCodexSkills,
  copyExampleSteps,
  placeBuildOutputs,
} from '../../src/main/exampleAssetsBuild';
import { renderEngineGuide } from '../../src/main/engineGuide';
import { ENGINE_CAPABILITIES } from '../../src/shared/engineCapabilities';
import {
  resolveExampleFlowsDir,
  resolveExampleLoopsV2Dir,
  resolveExampleCommandsDir,
  resolveExampleCodexSkillsDir,
  resolveEngineGuideFile,
  resolveExampleStepsDir,
} from '../../src/main/exampleAssets';

// The unpackaged runtime resolvers read <app.getAppPath()>/example/<tree>, and app.getAppPath() is the
// main out dir for a built (non-packaged) run — but nothing puts those trees there. Each build copy must
// land its committed tree exactly where its resolver reads it; reusing the resolver keeps them aligned.

let root: string;
let out: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'ex-root-'));
  out = mkdtempSync(path.join(tmpdir(), 'ex-out-'));

  const flowDir = path.join(root, 'example', 'flows', 'feature-dev');
  mkdirSync(path.join(flowDir, 'todo-templates'), { recursive: true });
  writeFileSync(path.join(flowDir, 'flow.yaml'), 'name: feature-dev\nsteps: []\n');
  writeFileSync(path.join(flowDir, 'todo-templates', 'a.md'), '# A\n- one\n');

  const cmdDir = path.join(root, 'example', 'commands');
  mkdirSync(cmdDir, { recursive: true });
  writeFileSync(path.join(cmdDir, 'groom-ticket.md'), '# groom\n');

  const v2Dir = path.join(root, 'example', 'loops-v2', 'plan-loop');
  mkdirSync(path.join(v2Dir, 'charter'), { recursive: true });
  writeFileSync(path.join(v2Dir, 'plan-loop.yaml'), 'version: v2\nname: plan-loop\n');
  writeFileSync(path.join(v2Dir, 'charter', 'principal.md'), '# principal\n');

  const skillDir = path.join(root, 'example', 'codex-skills', 'agent-terminal-loops');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: agent-terminal-loops\n---\n');

  const stepsDir = path.join(root, 'example', 'steps');
  mkdirSync(stepsDir, { recursive: true });
  writeFileSync(path.join(stepsDir, 'basic-first.yaml'), 'kind: manual\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(out, { recursive: true, force: true });
});

describe('copyExampleFlows — places the catalog bundle where the unpackaged resolver reads it', () => {
  it('copies example/flows to the path resolveExampleFlowsDir reads for that out dir', () => {
    const dest = copyExampleFlows(root, out);
    expect(dest).toBe(resolveExampleFlowsDir({ packaged: false, appPath: out }));
    expect(readFileSync(path.join(dest, 'feature-dev', 'flow.yaml'), 'utf8')).toContain('name: feature-dev');
  });

  it('copies the whole todo-templates subtree, creating the destination dir', () => {
    expect(existsSync(path.join(out, 'example', 'flows'))).toBe(false);
    copyExampleFlows(root, out);
    expect(readFileSync(path.join(out, 'example', 'flows', 'feature-dev', 'todo-templates', 'a.md'), 'utf8')).toContain('# A');
  });
});

describe('copyExampleSteps: places the bundled step library where the unpackaged resolver reads it', () => {
  it('copies example/steps to the path resolveExampleStepsDir reads for that out dir', () => {
    const dest = copyExampleSteps(root, out);
    expect(dest).toBe(resolveExampleStepsDir({ packaged: false, appPath: out }));
    expect(readFileSync(path.join(dest, 'basic-first.yaml'), 'utf8')).toBe('kind: manual\n');
  });
});

describe('copyExampleCodexSkills — places the bundled Codex skills where the unpackaged resolver reads them', () => {
  it('copies example/codex-skills to the path resolveExampleCodexSkillsDir reads for that out dir', () => {
    const dest = copyExampleCodexSkills(root, out);
    expect(dest).toBe(resolveExampleCodexSkillsDir({ packaged: false, appPath: out }));
    expect(readFileSync(path.join(dest, 'agent-terminal-loops', 'SKILL.md'), 'utf8')).toContain('name: agent-terminal-loops');
  });
});

describe('copyExampleLoopsV2 — places the bundled §27 tree where the unpackaged resolver reads it', () => {
  it('copies example/loops-v2 to the path resolveExampleLoopsV2Dir reads for that out dir', () => {
    const dest = copyExampleLoopsV2(root, out);
    expect(dest).toBe(resolveExampleLoopsV2Dir({ packaged: false, appPath: out }));
    expect(readFileSync(path.join(dest, 'plan-loop', 'plan-loop.yaml'), 'utf8')).toContain('version: v2');
    expect(readFileSync(path.join(dest, 'plan-loop', 'charter', 'principal.md'), 'utf8')).toContain('# principal');
  });
});

describe('copyExampleCommands — places the bundled commands where the unpackaged resolver reads them', () => {
  it('copies example/commands to the path resolveExampleCommandsDir reads for that out dir', () => {
    const dest = copyExampleCommands(root, out);
    expect(dest).toBe(resolveExampleCommandsDir({ packaged: false, appPath: out }));
    expect(readFileSync(path.join(dest, 'groom-ticket.md'), 'utf8')).toContain('# groom');
  });

  it('creates the destination dir when it does not exist', () => {
    expect(existsSync(path.join(out, 'example', 'commands'))).toBe(false);
    copyExampleCommands(root, out);
    expect(existsSync(path.join(out, 'example', 'commands'))).toBe(true);
  });
});

describe('placeBuildOutputs — places every bundled tree where its unpackaged resolver reads it', () => {
  it('lays out the flows, steps, loops, commands and Codex skills under the out dir', () => {
    placeBuildOutputs(root, out);
    const loc = { packaged: false as const, appPath: out };
    expect({
      step: readFileSync(path.join(resolveExampleStepsDir(loc), 'basic-first.yaml'), 'utf8'),
      flow: readFileSync(path.join(resolveExampleFlowsDir(loc), 'feature-dev', 'todo-templates', 'a.md'), 'utf8'),
      loop: readFileSync(path.join(resolveExampleLoopsV2Dir(loc), 'plan-loop', 'charter', 'principal.md'), 'utf8'),
      command: readFileSync(path.join(resolveExampleCommandsDir(loc), 'groom-ticket.md'), 'utf8'),
      skill: readFileSync(path.join(resolveExampleCodexSkillsDir(loc), 'agent-terminal-loops', 'SKILL.md'), 'utf8'),
    }).toEqual({
      step: 'kind: manual\n',
      flow: '# A\n- one\n',
      loop: '# principal\n',
      command: '# groom\n',
      skill: '---\nname: agent-terminal-loops\n---\n',
    });
  });
});

const guideAt = (file: string): string | null => (existsSync(file) ? readFileSync(file, 'utf8') : null);

describe('placeBuildOutputs — places the one generated guide where its unpackaged resolver reads it', () => {
  it('writes exactly one Markdown file, the render of the descriptor, at the resolved path', () => {
    placeBuildOutputs(root, out);
    const file = resolveEngineGuideFile({ packaged: false, appPath: out });
    const dir = path.dirname(file);
    expect({
      markdown: existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.md')) : [],
      bytes: guideAt(file),
    }).toEqual({ markdown: [path.basename(file)], bytes: renderEngineGuide(ENGINE_CAPABILITIES) });
  });
});

describe('placeBuildOutputs — the build output and the dev app path both hold the guide (#276)', () => {
  it('lays out the example trees and writes the render under the out dir and under the repository root', () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const devRoot = mkdtempSync(path.join(tmpdir(), 'ex-dev-root-'));
    try {
      cpSync(path.join(repoRoot, 'example'), path.join(devRoot, 'example'), { recursive: true });
      writeFileSync(resolveEngineGuideFile({ packaged: false, appPath: devRoot }), '# An older guide\n');
      placeBuildOutputs(devRoot, out);
      const render = renderEngineGuide(ENGINE_CAPABILITIES);
      expect({
        trees: existsSync(resolveExampleLoopsV2Dir({ packaged: false, appPath: out })),
        built: guideAt(resolveEngineGuideFile({ packaged: false, appPath: out })),
        dev: guideAt(resolveEngineGuideFile({ packaged: false, appPath: devRoot })),
      }).toEqual({ trees: true, built: render, dev: render });
    } finally {
      rmSync(devRoot, { recursive: true, force: true });
    }
  });
});

describe('a symlink in a committed bundle tree fails the build — it is never followed into the bundle (CWE-59)', () => {
  // The install-time walker deliberately SKIPS a symlink rather than reading through it. But the
  // build-time copier runs FIRST: `copyFileSync` follows a link and materializes the target's bytes as a
  // regular file, so by the time the installer walks the bundle there is no symlink left to skip — the
  // outside content has already been laundered into it, and lands in the user's ~/.claude on install.
  // A link in a committed tree is a repo defect, so it fails the build loudly.
  let outside: string;
  beforeEach(() => {
    outside = mkdtempSync(path.join(tmpdir(), 'ex-outside-'));
    writeFileSync(path.join(outside, 'secret.md'), 'not part of the bundle\n');
  });
  afterEach(() => {
    rmSync(outside, { recursive: true, force: true });
  });

  it('refuses a symlinked FILE planted in example/commands', () => {
    symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'example', 'commands', 'linked.md'));
    expect(() => copyExampleCommands(root, out)).toThrow(/symbolic link|symlink/i);
    expect(existsSync(path.join(out, 'example', 'commands', 'linked.md'))).toBe(false);
  });

  it('refuses a symlinked DIRECTORY planted in example/loops-v2', () => {
    mkdirSync(path.join(outside, 'secret-dir'), { recursive: true });
    writeFileSync(path.join(outside, 'secret-dir', 'nested.md'), 'nor is this\n');
    symlinkSync(path.join(outside, 'secret-dir'), path.join(root, 'example', 'loops-v2', 'linked-dir'));
    expect(() => copyExampleLoopsV2(root, out)).toThrow(/symbolic link|symlink/i);
    expect(existsSync(path.join(out, 'example', 'loops-v2', 'linked-dir'))).toBe(false);
  });

  it('does not launder the link target into the bundle as a regular file', () => {
    symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'example', 'flows', 'feature-dev', 'linked.md'));
    expect(() => copyExampleFlows(root, out)).toThrow();
    expect(existsSync(path.join(out, 'example', 'flows', 'feature-dev', 'linked.md'))).toBe(false);
  });
});
