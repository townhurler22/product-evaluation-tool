// Local PRODUCTION build on an in-memory PGlite database, for browser timing checks that mean something locally
// (dev-server timings do not):
//   pnpm build:pglite            next build with every variable set here, so nothing from .env.local is baked in
//                                (the client bundle inlines NEXT_PUBLIC_* at build time; a plain `pnpm build` on a
//                                machine with .env.local would point the browser at the live realtime service)
//   pnpm start:pglite [port]     next start on that build (default port 3221); refuses any other build
//   pnpm perf:browser http://localhost:3221
// The variables are those of `pnpm e2e` (e2e/env.ts; empty values stop .env.local loading). PET_LOCAL_PGLITE=1 is
// the explicit opt-in getDb() needs to accept pglite:memory in production; it is never set on a host.
import { spawnSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { E2E_ENV } from '../e2e/env';

const [cmd, portArg] = process.argv.slice(2);
const port = Number(portArg ?? 3221);
const env: NodeJS.ProcessEnv = { ...process.env, ...E2E_ENV, APP_ORIGIN: `http://localhost:${port}`, PET_LOCAL_PGLITE: '1' };
delete env.VERCEL;
const nextBin = createRequire(join(process.cwd(), 'package.json')).resolve('next/dist/bin/next');
const buildId = join(process.cwd(), '.next', 'BUILD_ID');
const marker = join(process.cwd(), '.next', 'PGLITE_BUILD');

if (cmd === 'build') {
  const r = spawnSync(process.execPath, [nextBin, 'build'], { env: { ...env, NODE_ENV: 'production' }, stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
  writeFileSync(marker, readFileSync(buildId, 'utf8'));
} else if (cmd === 'start') {
  if (!existsSync(marker) || !existsSync(buildId) || readFileSync(marker, 'utf8') !== readFileSync(buildId, 'utf8')) {
    console.error('The .next build was not made by `pnpm build:pglite` (it may carry .env.local values). Run that first.');
    process.exit(1);
  }
  const child = spawn(process.execPath, [nextBin, 'start', '-p', String(port)], { env: { ...env, NODE_ENV: 'production' }, stdio: 'inherit' });
  child.on('exit', (code) => process.exit(code ?? 0));
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => child.kill(sig));
} else {
  console.error('usage: tsx scripts/pglite-prod.ts build | start [port]');
  process.exit(1);
}
