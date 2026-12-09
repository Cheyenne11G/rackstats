// Migration 0013: the API roles' privileges on result_audit_log_id_seq.
// On Staging, 0002 ran before 0009, so the identity sequence behind
// result_audit_log.id kept Supabase's old default grants (anon and
// authenticated: SELECT, UPDATE, USAGE). The Live order (0007–0009 first)
// never creates them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDb, inTx, expectAbort, privilegeSnapshot,
  HARDENING, RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012, MIGRATION_0013, DOWN_0013
} from '../helpers/db.js';

const STAGING_NOW = [...RESULTS, ...HARDENING, MIGRATION_0010, MIGRATION_0011];   // Staging today
const LIVE_ORDER = [...HARDENING, ...RESULTS, MIGRATION_0010, MIGRATION_0011];

const SEQ = 'public.result_audit_log_id_seq';
// An audit row written like the result functions write it (as the owner).
const writeAudit = ctx => ctx.priv(d => d.query(
  "insert into public.result_audit_log (league_id, action, actor_role) select league_id, action, actor_role from public.result_audit_log limit 1"));

test('Staging shape: the API roles can move the audit sequence back, which then blocks audit writes', async () => {
  const db = await buildDb({ migrations: STAGING_NOW });
  assert.ok((await db.query('select count(*)::int n from public.result_audit_log')).rows[0].n > 0, 'audit rows exist (0004)');
  await inTx(db, async ctx => {
    await ctx.asRole('anon', d => d.query(`select pg_catalog.setval('${SEQ}', 1, false)`));
    await assert.rejects(writeAudit(ctx), /duplicate key value violates unique constraint "result_audit_log_pkey"/);
  });
  await inTx(db, async ctx => {
    await ctx.as('player.a', d => d.query(`select pg_catalog.nextval('${SEQ}')`));
  });
});

test('0013 on Staging: the API roles hold nothing on the sequence; audit writes still work', async () => {
  const db = await buildDb({ migrations: [...STAGING_NOW, MIGRATION_0013] });
  await inTx(db, async ctx => {
    await assert.rejects(ctx.asRole('anon', d => d.query(`select pg_catalog.setval('${SEQ}', 1, false)`)), /permission denied/);
    await assert.rejects(ctx.as('player.a', d => d.query(`select pg_catalog.setval('${SEQ}', 1, false)`)), /permission denied/);
    await assert.rejects(ctx.as('player.a', d => d.query(`select pg_catalog.nextval('${SEQ}')`)), /permission denied/);
    await assert.rejects(ctx.asRole('anon', d => d.query(`select last_value from ${SEQ}`)), /permission denied/);
    await writeAudit(ctx);
    await ctx.asRole('service_role', d => d.query(`select last_value from ${SEQ}`));
  });
});

test('0013 makes Staging match the Live order exactly, and is a no-op in the Live order', async () => {
  const staging = await buildDb({ migrations: [...STAGING_NOW, MIGRATION_0013] });
  const live = await buildDb({ migrations: LIVE_ORDER });
  const liveSnap = await privilegeSnapshot(live);
  assert.deepEqual(await privilegeSnapshot(staging), liveSnap);
  await live.exec(MIGRATION_0013);
  assert.deepEqual(await privilegeSnapshot(live), liveSnap, 'nothing changes on Live');
  // With 0012 too, in either order, both environments end identical.
  await staging.exec(MIGRATION_0012);
  const live2 = await buildDb({ migrations: [...LIVE_ORDER, MIGRATION_0012, MIGRATION_0013] });
  assert.deepEqual(await privilegeSnapshot(staging), await privilegeSnapshot(live2));
});

test('0013 aborts before 0002; it can run twice; the rollback restores Staging exactly', async () => {
  const early = await buildDb({ migrations: HARDENING });
  assert.match(await expectAbort(early, MIGRATION_0013), /0002 is not applied/);
  const db = await buildDb({ migrations: STAGING_NOW });
  const before = await privilegeSnapshot(db);
  await db.exec(MIGRATION_0013);
  await db.exec(MIGRATION_0013);
  await db.exec(DOWN_0013);
  assert.deepEqual(await privilegeSnapshot(db), before);
});
