// child harness 的 @mebular/core 解析覆盖：worktree 的 node_modules 可能指向
// 主仓库安装，dist 版本与本分支不一致；测试显式指向本 worktree 刚 build 的 dist。
import { pathToFileURL } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@mebular/core' && process.env.MEBULAR_CORE_DIST) {
    return { url: pathToFileURL(process.env.MEBULAR_CORE_DIST).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
