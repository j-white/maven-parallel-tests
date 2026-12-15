import { createHash } from 'node:crypto';

// Must match the compiled helper's discovery and listener protocol.
export const protocolVersion = 3;

export function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function runIdentity(env = process.env) {
  const parts = [env.GITHUB_REPOSITORY, env.GITHUB_SHA, env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT];
  if (!env.GITHUB_ACTIONS && parts.every((part) => !part)) return 'local';
  if (!parts.every(Boolean)) throw new Error('Incomplete GitHub run identity');
  return parts.join(':');
}

export function checkIdentity(manifest, env) {
  if (manifest.version !== protocolVersion || manifest.run !== runIdentity(env)) {
    throw new Error('Stale or unsupported shard manifest; rerun the entire workflow');
  }
}
