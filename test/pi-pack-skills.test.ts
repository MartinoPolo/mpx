import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { registerPackSkillPropagation, unloadedPackSkillPaths } from '../src/pi-pack-skills.js';

const alpha = path.resolve('packs/alpha/pi/skills');
const beta = path.resolve('packs/beta/pi/skills');
const skillFile = (root: string, name: string) => path.join(root, name, 'SKILL.md');

test('offers only pack roots whose skills the session has not loaded', () => {
  assert.deepEqual(unloadedPackSkillPaths([alpha, beta], [skillFile(alpha, 'mpx-alpha')]), [beta]);
  assert.deepEqual(unloadedPackSkillPaths([alpha], [path.resolve('packs/alpha/pi/skills-other/x/SKILL.md')]), [alpha]);
  assert.deepEqual(unloadedPackSkillPaths([], [skillFile(alpha, 'mpx-alpha')]), []);
});

test('a subagent session discovers the launcher packs while the parent keeps its command-line skills', () => {
  const discover = (loadedSkillFiles: string[]) => {
    let handler: (() => unknown) | undefined;
    registerPackSkillPropagation({
      on: ((event: string, registered: () => unknown) => { if (event === 'resources_discover') handler = registered; }) as never,
      getCommands: () => [
        { name: 'review', source: 'prompt', sourceInfo: { path: skillFile(beta, 'prompt') } },
        ...loadedSkillFiles.map(file => ({ name: `skill:${path.basename(path.dirname(file))}`, source: 'skill', sourceInfo: { path: file } })),
      ] as never,
    }, { MPX_PACK_PATHS: [alpha, beta].join(path.delimiter) });
    return handler?.();
  };
  assert.deepEqual(discover([]), { skillPaths: [alpha, beta] });
  assert.equal(discover([skillFile(alpha, 'mpx-alpha'), skillFile(beta, 'mpx-beta')]), undefined);
});
