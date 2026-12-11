import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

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

export function readOpencodeSummary(root) {
  const configPath = join(root, 'config/opencode.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const plugins = Array.isArray(config.plugins) ? config.plugins : [];
  const plugin = plugins.find((entry) => typeof entry?.package === 'string' && entry.package.includes('opencode-plugin')) ?? null;
  return {
    configPath,
    model: config.model ?? null,
    plugin: plugin ? { package: plugin.package, options: plugin.options ?? {} } : null,
    pluginCount: plugins.length,
    mcpServers: config.mcp?.servers ?? null,
    buildTools: config.agent?.build?.tools ?? null,
    buildPermission: config.agent?.build?.permission ?? null,
  };
}

export async function readEffectiveConfig(root) {
  const gate = await readEffectiveGate(root);
  return { ...gate, opencode: readOpencodeSummary(root) };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [root, out] = process.argv.slice(2);
  if (!root) throw new Error('usage: verify-config.mjs <isolated-root> [out.json]');
  const result = await readEffectiveConfig(root);
  if (out) {
    mkdirSync(join(out, '..'), { recursive: true });
    writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}
