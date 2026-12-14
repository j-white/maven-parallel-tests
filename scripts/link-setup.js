import { existsSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export function linkSetup(workspace, action) {
  if (!action || isAbsolute(action) || action.split(/[\\/]/).includes('..')) {
    throw new Error('setup-action must be a directory relative to the caller repository');
  }

  const root = realpathSync(workspace);
  function localPath(path) {
    const resolved = realpathSync(path);
    const rel = relative(root, resolved);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
      throw new Error('setup-action must stay inside the caller repository');
    }
    return resolved;
  }

  const dir = localPath(join(root, action));
  const metadata = ['action.yml', 'action.yaml'].map((name) => join(dir, name)).find(existsSync);
  if (!metadata || !statSync(localPath(metadata)).isFile()) {
    throw new Error('setup-action must contain action.yml or action.yaml');
  }

  // Link the whole directory so scripts under GITHUB_ACTION_PATH remain available.
  const alias = join(localPath(join(root, '.maven-parallel-tests')), 'caller-setup');
  symlinkSync(dir, alias, 'dir');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  linkSetup(process.env.GITHUB_WORKSPACE, process.env.SETUP_ACTION);
}
