// Run under the packaged Electron executable with ELECTRON_RUN_AS_NODE=1.
// args: <resourcesDir> <expectedElectronVersion> <expectedAbi> <l1Only:0|1>
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MARKER = 'MEBULAR_D_NATIVE_PROBE:';

async function main() {
  const resources = process.argv[2];
  const expectedElectron = process.argv[3];
  const expectedAbi = process.argv[4];
  const l1Only = process.argv[5] === '1';
  const out = {
    electron: process.versions.electron ?? null,
    node: process.versions.node ?? null,
    abi: process.versions.modules ?? null,
    arch: process.arch,
    platform: process.platform,
    l1Only,
    sqlite: null,
    betterSqlite3: null,
  };
  if (!resources) throw new Error('resources dir required');
  if (out.electron !== expectedElectron) {
    throw new Error(`electron version mismatch: got ${String(out.electron)} expected ${expectedElectron}`);
  }
  if (out.abi !== expectedAbi) {
    throw new Error(`ABI mismatch: got ${String(out.abi)} expected ${expectedAbi}`);
  }
  const packageDir = path.join(resources, 'node_modules', 'better-sqlite3');
  const manifestPath = path.join(packageDir, 'package.json');
  const nativePath = path.join(packageDir, 'build', 'Release', 'better_sqlite3.node');
  if (fs.existsSync(manifestPath)) {
    try {
      out.betterSqlite3 = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')).version ?? null;
    } catch {
      out.betterSqlite3 = null;
    }
  }
  out.nativeBinaryPresent = fs.existsSync(nativePath);
  if (!l1Only) {
    if (!fs.existsSync(nativePath)) {
      throw new Error(`better_sqlite3.node 不存在：${nativePath}`);
    }
    // require(packageDir) 经 bindings 实际 dlopen build/Release/better_sqlite3.node；
    // 直接 require .node 只暴露 C++ 绑定对象，不是 Database 构造器，因此加载包入口。
    const Database = require(packageDir);
    const db = new Database(':memory:');
    try {
      out.sqlite = db.prepare('select 1 as ok, sqlite_version() as version').get() ?? null;
    } finally {
      db.close();
    }
    if (out.sqlite?.ok !== 1) throw new Error('better-sqlite3 :memory: 查询失败');
  }
  console.log(`${MARKER}${JSON.stringify(out)}`);
}

main().catch((error) => {
  console.error(String(error?.stack ?? error?.message ?? error));
  process.exit(1);
});
