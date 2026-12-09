import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';

export const WORKTREE = '/Users/sobertli/.local/share/opencode/worktree/a2c07e66cba5a7cc7cccad71ec68f3b1d72c6194/w1-read-governance';

export async function readEffectiveGate(root) {
  const moduleUrl = pathToFileURL(join(WORKTREE, 'packages/memory-runtime/dist/sidecar/config.js')).href;
  const { loadSidecarConfig, resolveSidecarPaths } = await import(moduleUrl);
  const paths = resolveSidecarPaths({ home: join(root, 'mebular') });
  const warnings = [];
  const config = await loadSidecarConfig({ paths, warnings });
  return {
    root,
    configPath: paths.configPath,
    discoveryPath: paths.discoveryPath,
    gate: config.recall.candidateQualityGate,
    recall: {
      defaultLimit: config.recall.defaultLimit,
      injectionBudgetBytes: config.recall.injectionBudgetBytes,
      injectionBudgetTokens: config.recall.injectionBudgetTokens,
      timeoutMs: config.recall.timeoutMs,
      queryPlan: config.recall.queryPlan,
    },
    intervention: {
      mode: config.intervention.mode,
      diagnosticShadow: config.intervention.diagnosticShadow,
      adaptive: config.intervention.adaptive,
    },
    warnings,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [root, out] = process.argv.slice(2);
  if (!root) throw new Error('usage: verify-config.mjs <isolated-root> [out.json]');
  const result = await readEffectiveGate(root);
  if (out) {
    mkdirSync(join(out, '..'), { recursive: true });
    writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}
