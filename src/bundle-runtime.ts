import { mkdir, rename, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';

const RUNTIME_ENTRIES = ['cli', 'claude-hooks'] as const;

/**
 * Bundles the entry points that `bin/run.mjs` starts. They sit directly in `dist/`, so `..` from
 * `import.meta.url` is the repository root there as it is in `src/`.
 */
export async function bundleRuntime(root: string): Promise<string[]> {
  const started = new Date();
  const { outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: RUNTIME_ENTRIES.map(entry => `src/${entry}.ts`),
    outdir: 'dist',
    outExtension: { '.js': '.mjs' },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['esbuild'],
    // CommonJS dependencies such as yaml load Node built-ins through `require`, which ES modules lack.
    banner: { js: "import { createRequire as createBundleRequire } from 'node:module';\nconst require = createBundleRequire(import.meta.url);" },
  });
  await mkdir(path.join(root, 'dist'), { recursive: true });
  return Promise.all(outputFiles.map(async file => {
    const temporary = `${file.path}.${process.pid}.tmp`;
    await writeFile(temporary, file.contents);
    // Dated to the start, so a source edited during the build still counts as newer.
    await utimes(temporary, started, started);
    // Live hooks may load the bundle at any moment, so it is replaced in one step.
    await rename(temporary, file.path);
    return path.relative(root, file.path);
  }));
}
