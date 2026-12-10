// Migration 0016: private profile pictures. The storage API is emulated by
// writing and reading storage.objects AS the signed-in user, so the storage
// policies (and only they) decide, as in Supabase. The bucket's own size and
// type limits are enforced by the storage API, which is not emulated here;
// commit_avatar_upload re-checks size and type in the database.
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDb, inTx, expectAbort, privilegeSnapshot, userId,
  HARDENING, RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012, MIGRATION_0013, MIGRATION_0014,
  MIGRATION_0015, MIGRATION_0016, DOWN_0016, LIVE_SEQUENCE
} from '../helpers/db.js';
import { seedIds } from '../helpers/results.js';

const asUser = (ctx, who, sql, params = []) =>
  (who === 'anon' ? ctx.asRole('anon', d => d.query(sql, params)) : ctx.as(who, d => d.query(sql, params)));
const rpc = async (ctx, who, sql, params = []) => (await asUser(ctx, who, sql, params)).rows[0]?.r;
const begin = (ctx, who) => rpc(ctx, who, 'select public.begin_avatar_upload() r');
const commit = (ctx, who) => rpc(ctx, who, 'select public.commit_avatar_upload() r');
const clear = (ctx, who) => rpc(ctx, who, 'select public.clear_my_avatar() r');
const mine = (ctx, who) => rpc(ctx, who, 'select public.my_avatar() r');
const JPEG = { size: 48000, mimetype: 'image/webp' };
// The storage API inserts the object as the user, with owner_id = the user's id.
async function upload(ctx, who, name, meta = JPEG, { bucket = 'avatars', owner = who } = {}) {
  const ownerId = owner === 'anon' ? null : await userId(ctx.db, owner);
  return asUser(ctx, who, 'insert into storage.objects (bucket_id, name, owner_id, metadata) values ($1, $2, $3, $4)',
    [bucket, name, ownerId, JSON.stringify(meta)]);
}
const sees = async (ctx, who, name) =>
  (await asUser(ctx, who, "select count(*)::int n from storage.objects where bucket_id = 'avatars' and name = $1", [name])).rows[0].n === 1;
const remove = async (ctx, who, name) =>
  (await asUser(ctx, who, "delete from storage.objects where bucket_id = 'avatars' and name = $1", [name])).affectedRows;
const avatarOf = async (ctx, playerId) =>
  (await ctx.priv(d => d.query('select avatar from public.players where id = $1', [playerId]))).rows[0].avatar;
const denied = (promise, pattern = /row-level security|permission denied/) =>
  assert.rejects(promise, e => { assert.match(e.message, pattern); return true; });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function setPicture(ctx, who, meta = JPEG) {
  const name = await begin(ctx, who);
  await upload(ctx, who, name, meta);
  const r = await commit(ctx, who);
  return { name, ...r };
}

describe('0016 setup', () => {
  let db;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); });

  test('the bucket is private with the 2 MB JPEG/PNG/WebP limits; select, insert and delete policies only', async () => {
    const b = (await db.query("select public, file_size_limit, allowed_mime_types from storage.buckets where id = 'avatars'")).rows[0];
    assert.deepEqual(b, { public: false, file_size_limit: 2097152, allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp'] });
    const p = (await db.query("select cmd, roles::text as roles from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname like 'RackStats avatars:%' order by cmd")).rows;
    assert.deepEqual(p.map(x => [x.cmd, x.roles]), [['DELETE', '{authenticated}'], ['INSERT', '{authenticated}'], ['SELECT', '{authenticated}']]);
  });

  test('the ownership table and players.avatar cannot be read or written directly', async () => {
    await inTx(db, async ctx => {
      await denied(asUser(ctx, 'player.a', 'select * from rackstats_private.account_avatars'), /permission denied/);
      const s = await seedIds(db);
      await denied(asUser(ctx, 'organiser', "update public.players set avatar = 'storage:avatars/x' where id = $1", [s.p.a]), /permission denied/);
      await denied(asUser(ctx, 'player.a', "update public.players set avatar = 'x' where id = $1", [s.p.a]), /permission denied/);
      for (const f of ['begin_avatar_upload()', 'commit_avatar_upload()', 'clear_my_avatar()', 'my_avatar()']) {
        await denied(asUser(ctx, 'anon', `select public.${f}`), /permission denied/);
      }
    });
  });
});

describe('0016 upload and commit', () => {
  let db, s;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); s = await seedIds(db); });

  test('begin reserves a random name; the owner uploads to it; commit sets the picture on the account\'s profile', async () => {
    await inTx(db, async ctx => {
      assert.deepEqual(await mine(ctx, 'player.a'), { avatar: null, delete: [] });
      const name = await begin(ctx, 'player.a');
      assert.match(name, UUID);
      assert.notEqual(name, await userId(db, 'player.a'), 'never the account id');
      await upload(ctx, 'player.a', name);
      const r = await commit(ctx, 'player.a');
      assert.deepEqual(r, { avatar: `storage:avatars/${name}`, delete: [] });
      assert.equal(await avatarOf(ctx, s.p.a), `storage:avatars/${name}`);
      assert.equal(await avatarOf(ctx, s.p.b), '', 'nobody else\'s profile changes');
      assert.deepEqual(await mine(ctx, 'player.a'), { avatar: `storage:avatars/${name}`, delete: [] });
      const [p] = await rpc(ctx, 'player.a', 'select public.my_player_profiles() r');
      assert.equal(p.avatar, `storage:avatars/${name}`);
    });
  });

  test('uploads are refused anywhere but the caller\'s own reserved name', async () => {
    await inTx(db, async ctx => {
      await denied(upload(ctx, 'player.a', crypto.randomUUID()), /row-level security/);          // nothing reserved
      const bName = await begin(ctx, 'player.b');
      await denied(upload(ctx, 'player.a', bName), /row-level security/);                       // someone else's reservation
      await denied(upload(ctx, 'anon', bName, JPEG, { owner: 'anon' }), /row-level security/);    // signed out
      await ctx.priv(d => d.query("insert into storage.buckets (id, name, public) values ('other', 'other', false)"));
      const aName = await begin(ctx, 'player.a');
      await denied(upload(ctx, 'player.a', aName, JPEG, { bucket: 'other' }), /row-level security/); // another bucket
      await upload(ctx, 'player.a', aName);
      // No overwriting: there is no UPDATE policy.
      const upd = await asUser(ctx, 'player.a', "update storage.objects set metadata = '{}' where bucket_id = 'avatars' and name = $1", [aName]);
      assert.equal(upd.affectedRows, 0);
    });
  });

  test('commit refuses a missing, oversized, empty, wrong-type or foreign object, and keeps the old picture', async () => {
    await inTx(db, async ctx => {
      const first = await setPicture(ctx, 'player.a');
      const refuse = async (meta, pattern, { owner } = {}) => {
        const name = await begin(ctx, 'player.a');
        if (meta) {
          if (owner) {
            await ctx.priv(async d => d.query('insert into storage.objects (bucket_id, name, owner_id, metadata) values ($1, $2, $3, $4)',
              ['avatars', name, await userId(d, owner), JSON.stringify(meta)]));
          } else {
            await upload(ctx, 'player.a', name, meta);
          }
        }
        await assert.rejects(commit(ctx, 'player.a'), e => { assert.match(e.message, pattern); return true; });
        assert.equal(await avatarOf(ctx, s.p.a), first.avatar);
      };
      await refuse(null, /was not found/);
      await refuse({ size: 2097153, mimetype: 'image/jpeg' }, /2 MB or smaller/);
      await refuse({ size: 0, mimetype: 'image/jpeg' }, /2 MB or smaller/);
      await refuse({ mimetype: 'image/png' }, /2 MB or smaller/);
      await refuse({ size: 1000, mimetype: 'image/gif' }, /JPEG, PNG or WebP/);
      await refuse({ size: 1000, mimetype: 'image/svg+xml' }, /JPEG, PNG or WebP/);
      await refuse({ size: 1000, mimetype: 'image/png' }, /does not belong to this account/, { owner: 'player.b' });
      // Exactly 2 MB is accepted.
      const ok = await setPicture(ctx, 'player.a', { size: 2097152, mimetype: 'image/png' });
      assert.equal(await avatarOf(ctx, s.p.a), ok.avatar);
      await assert.rejects(commit(ctx, 'player.a'), /No picture upload is in progress/);
    });
  });

  test('one picture per account: every linked profile, including one created later, shows it', async () => {
    await inTx(db, async ctx => {
      const pic = await setPicture(ctx, 'player.a');
      const code = (await ctx.priv(d => d.query('select invite_code from public.leagues where id = $1', [s.lb]))).rows[0].invite_code;
      await asUser(ctx, 'player.a', 'select public.join_league_by_code($1)', [code]);
      const profiles = await rpc(ctx, 'player.a', 'select public.my_player_profiles() r');
      assert.equal(profiles.length, 2);
      assert.ok(profiles.every(p => p.avatar === pic.avatar));
      // Replacing updates both.
      const next = await setPicture(ctx, 'player.a');
      assert.ok((await rpc(ctx, 'player.a', 'select public.my_player_profiles() r')).every(p => p.avatar === next.avatar));
      // An owner who adds themselves as a player gets their picture too.
      const own = await setPicture(ctx, 'owner');
      const id = await rpc(ctx, 'owner', 'select public.add_me_as_player($1, $2) r', [s.la, 'Test Owner']);
      assert.equal(await avatarOf(ctx, id), own.avatar);
    });
  });
});

describe('0016 who can view', () => {
  let db, s;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); s = await seedIds(db); });

  test('owner and members of a league where the owner plays can view; other leagues and anon cannot', async () => {
    await inTx(db, async ctx => {
      const { name } = await setPicture(ctx, 'player.a');
      for (const who of ['player.a', 'player.b', 'organiser', 'owner']) assert.equal(await sees(ctx, who, name), true, who);
      assert.equal(await sees(ctx, 'outsider', name), false, 'League B only: no shared league');
      assert.equal(await sees(ctx, 'anon', name), false);
    });
  });

  test('a pending (uncommitted) upload is visible to its owner only', async () => {
    await inTx(db, async ctx => {
      const name = await begin(ctx, 'player.a');
      await upload(ctx, 'player.a', name);
      assert.equal(await sees(ctx, 'player.a', name), true);
      assert.equal(await sees(ctx, 'player.b', name), false);
    });
  });

  test('a member who leaves the league is no longer visible there, and stops seeing others', async () => {
    await inTx(db, async ctx => {
      const a = await setPicture(ctx, 'player.a');
      const b = await setPicture(ctx, 'player.b');
      await asUser(ctx, 'owner', 'select public.remove_league_member($1, $2)', [s.la, await userId(db, 'player.a')]);
      assert.equal(await sees(ctx, 'player.b', a.name), false);
      assert.equal(await sees(ctx, 'player.a', b.name), false);
      assert.equal(await sees(ctx, 'player.a', a.name), true, 'still their own');
    });
  });

  test('an account without a player profile in the league is not shown there', async () => {
    await inTx(db, async ctx => {
      const own = await setPicture(ctx, 'owner');
      assert.equal(await sees(ctx, 'player.a', own.name), false, 'the owner does not play in League A');
      await rpc(ctx, 'owner', 'select public.add_me_as_player($1, $2) r', [s.la, 'Test Owner']);
      assert.equal(await sees(ctx, 'player.a', own.name), true);
    });
  });
});

describe('0016 replace, remove and delete', () => {
  let db, s;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); s = await seedIds(db); });

  test('replacing retires the old picture: owner-only, deletable by the owner only, then forgotten', async () => {
    await inTx(db, async ctx => {
      const old = await setPicture(ctx, 'player.a');
      const next = await setPicture(ctx, 'player.a');
      assert.deepEqual(next.delete, [old.name]);
      assert.equal(await sees(ctx, 'player.b', old.name), false, 'a retired picture is never shown to others');
      assert.equal(await sees(ctx, 'player.b', next.name), true);
      assert.equal(await sees(ctx, 'player.a', old.name), true);
      assert.equal(await remove(ctx, 'player.b', old.name), 0);
      assert.equal(await remove(ctx, 'player.b', next.name), 0, 'others cannot delete the current one either');
      assert.equal(await remove(ctx, 'outsider', next.name), 0);
      assert.equal(await remove(ctx, 'player.a', old.name), 1);
      // Forget only names whose objects are gone.
      await rpc(ctx, 'player.a', 'select public.forget_avatar_names($1) r', [[old.name, next.name]]);
      assert.deepEqual(await mine(ctx, 'player.a'), { avatar: next.avatar, delete: [] });
    });
  });

  test('forget keeps a retired name whose object still exists', async () => {
    await inTx(db, async ctx => {
      const old = await setPicture(ctx, 'player.a');
      await setPicture(ctx, 'player.a');
      await rpc(ctx, 'player.a', 'select public.forget_avatar_names($1) r', [[old.name]]);
      assert.deepEqual((await mine(ctx, 'player.a')).delete, [old.name]);
    });
  });

  test('removing clears every linked profile and hides the picture from everyone else', async () => {
    await inTx(db, async ctx => {
      const pic = await setPicture(ctx, 'player.a');
      const r = await clear(ctx, 'player.a');
      assert.deepEqual(r, { avatar: null, delete: [pic.name] });
      assert.equal(await avatarOf(ctx, s.p.a), '');
      assert.equal(await sees(ctx, 'player.b', pic.name), false);
      assert.equal(await remove(ctx, 'player.a', pic.name), 1);
      assert.deepEqual(await clear(ctx, 'player.a'), { avatar: null, delete: [pic.name] }, 'safe to repeat');
      assert.deepEqual(await clear(ctx, 'player.b'), { avatar: null, delete: [] }, 'no picture: nothing to do');
    });
  });

  test('a new reservation retires an unused one, so an abandoned upload can still be deleted', async () => {
    await inTx(db, async ctx => {
      const first = await begin(ctx, 'player.a');
      await upload(ctx, 'player.a', first);
      await begin(ctx, 'player.a');
      assert.deepEqual((await mine(ctx, 'player.a')).delete, [first]);
      assert.equal(await sees(ctx, 'player.b', first), false);
      assert.equal(await remove(ctx, 'player.a', first), 1);
    });
  });

  test('at most 20 retired or abandoned pictures per account until they are deleted', async () => {
    await inTx(db, async ctx => {
      const names = [];
      for (let i = 0; i < 21; i++) names.push(await begin(ctx, 'player.a'));
      assert.equal((await mine(ctx, 'player.a')).delete.length, 20);
      await assert.rejects(begin(ctx, 'player.a'), /Too many unfinished picture changes/);
      // Once the app has cleaned up (nothing was uploaded), uploads work again.
      await rpc(ctx, 'player.a', 'select public.forget_avatar_names($1) r', [names]);
      assert.match(await begin(ctx, 'player.a'), UUID);
      assert.match(await begin(ctx, 'player.b'), UUID, 'other accounts are unaffected');
    });
  });

  test('unlinking a profile from its account removes the picture from it', async () => {
    await inTx(db, async ctx => {
      const pic = await setPicture(ctx, 'player.a');
      await ctx.priv(d => d.query('update public.players set user_id = null where id = $1', [s.p.a]));
      assert.equal(await avatarOf(ctx, s.p.a), '');
      assert.equal(await sees(ctx, 'player.b', pic.name), false);
    });
  });
});

describe('0016 Staging privacy check script', () => {
  test('reports who can see each picture, changes nothing, and refuses without the test users', async () => {
    const { readFileSync } = await import('node:fs');
    const CHECK = readFileSync(new URL('../../supabase/checks/avatar_privacy_check.sql', import.meta.url), 'utf8');
    const db = await buildDb({ migrations: LIVE_SEQUENCE });
    assert.match(await expectAbort(db, CHECK), /No pictures in the avatars bucket yet/);
    const uid = await userId(db, 'player.a');
    await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify({ sub: uid, role: 'authenticated' })]);
    await db.exec('set role authenticated');
    const name = (await db.query('select public.begin_avatar_upload() r')).rows[0].r;
    await db.query("insert into storage.objects (bucket_id, name, owner_id, metadata) values ('avatars', $1, $2, $3)", [name, uid, JSON.stringify(JPEG)]);
    await db.query('select public.commit_avatar_upload()');
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claims', '', false)");
    const before = (await db.query('select count(*)::int n from storage.objects')).rows[0].n;
    const msg = await expectAbort(db, CHECK);
    assert.match(msg, /CHECK FINISHED, NOTHING WAS CHANGED/);
    assert.ok(msg.includes(`picture of player.a@rackstats.test (${name}): visible to [organiser, owner, player.a, player.b]; hidden from [anon, outsider]`), msg);
    assert.equal((await db.query('select count(*)::int n from storage.objects')).rows[0].n, before);
    assert.equal((await db.query('select current_user u')).rows[0].u, 'postgres');
    const noUsers = await buildDb({ migrations: LIVE_SEQUENCE, seed: false });
    await noUsers.query("delete from auth.users where email = 'owner@rackstats.test'");
    assert.match(await expectAbort(noUsers, CHECK), /This check is for Staging only/);
  });
});

describe('0016 migration', () => {
  const BEFORE = [...HARDENING, ...RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012, MIGRATION_0013, MIGRATION_0014, MIGRATION_0015];

  test('aborts before 0010 (signed-in users could still write players.avatar)', async () => {
    const d = await buildDb({ migrations: [...HARDENING, ...RESULTS, MIGRATION_0012, MIGRATION_0013, MIGRATION_0014, MIGRATION_0015] });
    assert.match(await expectAbort(d, MIGRATION_0016), /apply 0010 first/);
  });

  test('aborts if a public "avatars" bucket exists', async () => {
    const d = await buildDb({ migrations: BEFORE });
    await d.query("insert into storage.buckets (id, name, public) values ('avatars', 'avatars', true)");
    assert.match(await expectAbort(d, MIGRATION_0016), /PUBLIC bucket/);
  });

  test('re-runnable; rollback refuses while pictures exist, then restores the previous privileges', async () => {
    const d = await buildDb({ migrations: BEFORE });
    const snap = await privilegeSnapshot(d);
    const avatarsBefore = (await d.query("select count(*)::int n from public.players where avatar <> ''")).rows[0].n;
    await d.exec(MIGRATION_0016);
    const after = await privilegeSnapshot(d);
    await d.exec(MIGRATION_0016);
    assert.deepEqual(await privilegeSnapshot(d), after);
    // A picture exists: rollback refuses.
    const uid = (await d.query("select id from auth.users where email = 'player.a@rackstats.test'")).rows[0].id;
    await d.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify({ sub: uid, role: 'authenticated' })]);
    await d.exec('set role authenticated');
    const name = (await d.query('select public.begin_avatar_upload() r')).rows[0].r;
    await d.query("insert into storage.objects (bucket_id, name, owner_id, metadata) values ('avatars', $1, $2, $3)",
      [name, uid, JSON.stringify(JPEG)]);
    await d.query('select public.commit_avatar_upload()');
    await d.exec('reset role');
    assert.match(await expectAbort(d, DOWN_0016), /still holds pictures/);
    // Removed and deleted: rollback succeeds and restores the privileges exactly.
    await d.exec('set role authenticated');
    await d.query('select public.clear_my_avatar()');
    await d.query("delete from storage.objects where bucket_id = 'avatars' and name = $1", [name]);
    await d.exec('reset role');
    await d.exec(DOWN_0016);
    assert.deepEqual(await privilegeSnapshot(d), snap);
    assert.equal((await d.query("select count(*)::int n from public.players where avatar <> ''")).rows[0].n, avatarsBefore);
    assert.equal((await d.query("select count(*)::int n from pg_policies where schemaname = 'storage'")).rows[0].n, 0);
    await d.exec(DOWN_0016);  // re-runnable
    await d.exec(MIGRATION_0016);
    assert.deepEqual(await privilegeSnapshot(d), after);
  });
});
