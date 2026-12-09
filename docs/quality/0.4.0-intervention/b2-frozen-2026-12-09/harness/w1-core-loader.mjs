const W1_ROOT = process.env.W1_ROOT || '/Users/sobertli/.local/share/opencode/worktree/a2c07e66cba5a7cc7cccad71ec68f3b1d72c6194/w1-read-governance';
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@mebular/core') {
    return { url: `file://${W1_ROOT}/dist/index.js`, shortCircuit: true };
  }
  if (specifier === '@mebular/core/package.json') {
    return { url: `file://${W1_ROOT}/package.json`, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
