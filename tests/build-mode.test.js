// `npm run build` picks the Vite mode from VERCEL_ENV (scripts/build-mode.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildArgs } from '../scripts/build-mode.mjs';

test('Vercel Preview builds against Staging; Production and local builds stay Live', () => {
  assert.deepEqual(buildArgs({ VERCEL_ENV: 'preview' }), ['build', '--mode', 'staging']);
  assert.deepEqual(buildArgs({ VERCEL_ENV: 'production' }), ['build']);
  assert.deepEqual(buildArgs({}), ['build']);
  assert.deepEqual(buildArgs({ VERCEL_ENV: 'development' }), ['build']);
});
