import path from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { PACK_PATHS_ENV } from './claude-pack-presence.js';

/** Pack skill roots none of whose skills the session has loaded yet. */
export function unloadedPackSkillPaths(packPaths: readonly string[], loadedSkillFiles: readonly string[]): string[] {
  const contains = (root: string, file: string): boolean => {
    const relative = path.relative(path.resolve(root), path.resolve(file));
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  };
  return packPaths.filter(root => !loadedSkillFiles.some(file => contains(root, file)));
}

/**
 * The launcher hands the parent its selected packs as `--skill` arguments, which subagent sessions never
 * see; offering the launcher's pack roots at discovery gives children the same skills without duplicating
 * the parent's.
 */
export function registerPackSkillPropagation(pi: Pick<ExtensionAPI, 'on' | 'getCommands'>, environment: NodeJS.ProcessEnv = process.env): void {
  pi.on('resources_discover', () => {
    const packPaths = (environment[PACK_PATHS_ENV] ?? '').split(path.delimiter).filter(Boolean);
    const loaded = pi.getCommands().flatMap(command => command.source === 'skill' ? [command.sourceInfo.path] : []);
    const skillPaths = unloadedPackSkillPaths(packPaths, loaded);
    return skillPaths.length > 0 ? { skillPaths } : undefined;
  });
}
