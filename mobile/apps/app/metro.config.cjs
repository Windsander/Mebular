const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, '../..');

const config = getDefaultConfig(projectRoot);

// The app lives inside the isolated mobile workspace. Watch the workspace and
// the protocol package so Metro can resolve the shared protocol sources and
// follow workspace symlinks.
config.watchFolders = [
  workspaceRoot,
  path.resolve(workspaceRoot, 'packages/protocol'),
];

config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
];

config.resolver.unstable_enableSymlinks = true;
config.resolver.unstable_enablePackageExports = true;

module.exports = config;
