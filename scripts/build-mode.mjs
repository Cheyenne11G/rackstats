// Chooses the Vite mode for `npm run build`.
//
//   Vercel Preview deployments (VERCEL_ENV=preview)  -> staging (Staging database)
//   everything else (Vercel Production, local builds) -> production (Live), as before
//
// Without this, Vercel built Previews in Live mode, so every Preview of a
// feature branch talked to the Live database. Each mode keeps its own
// fail-closed checks (src/env.js + vite.config.js): a Preview without the
// Staging VITE_ variables fails to build instead of falling back to Live.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function buildArgs(env = process.env) {
  const vercelEnv = String(env.VERCEL_ENV || '').trim();
  if (vercelEnv === 'preview') return ['build', '--mode', 'staging'];
  return ['build'];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = buildArgs();
  console.log(`vite ${args.join(' ')}${process.env.VERCEL_ENV ? ` (VERCEL_ENV=${process.env.VERCEL_ENV})` : ''}`);
  const vite = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url));
  const r = spawnSync(process.execPath, [vite, ...args], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
