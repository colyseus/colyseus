import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { GameDatabase, VersionConflictError } from '../src/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * End-to-end coverage for every service GameDatabase exposes.
 *
 * Runs against TWO backends:
 *   - sqlite (file-backed, default)
 *   - pglite (embedded Wasm Postgres via @electric-sql/pglite)
 *
 * Each backend gets its own top-level describe so failures clearly identify
 * which dialect broke. PGlite gives us pg-flavor coverage (jsonb, GREATEST,
 * boolean, serial PKs, timestamp) without needing a real Postgres server.
 */

interface Backend {
  name: string;
  newDb(): GameDatabase;
  cleanupOne(db: GameDatabase): Promise<void>;
}

const BACKENDS: Backend[] = [
  {
    name: 'sqlite',
    newDb() {
      const dbPath = path.join(__dirname, `.t-sqlite-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
      const db = new GameDatabase({ connectionString: dbPath });
      (db as any).__cleanupPath = dbPath;
      return db;
    },
    async cleanupOne(db) {
      await db.shutdown();
      const dbPath = (db as any).__cleanupPath as string;
      for (const ext of ['', '-shm', '-wal']) {
        try { fs.unlinkSync(dbPath + ext); } catch { /* ignore */ }
      }
    },
  },
  {
    name: 'pglite',
    newDb() {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colyseus-pglite-'));
      const db = new GameDatabase({ connectionString: `pglite://${dataDir}` });
      (db as any).__cleanupPath = dataDir;
      return db;
    },
    async cleanupOne(db) {
      await db.shutdown();
      const dataDir = (db as any).__cleanupPath as string;
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  },
];

for (const backend of BACKENDS) {
  let db: GameDatabase;

  async function fresh(): Promise<GameDatabase> {
    db = backend.newDb();
    await db.boot();
    return db;
  }

  describe(`@colyseus/database (${backend.name})`, () => {
    describe('GameDatabase', () => {
      beforeEach(async () => { await fresh(); });
      afterEach(async () => { await backend.cleanupOne(db); });

      it('exposes drizzle client and resolved tables after boot', () => {
        assert.ok(db.drizzle, 'drizzle client should be set');
        assert.ok(db.tables, 'tables map should be set');
        const expected = ['users', 'configs', 'cloudSaves', 'leaderboards', 'leaderboardEntries',
          'analyticsEvents', 'roles', 'userNotes', 'adminAudit'];
        for (const name of expected) {
          assert.ok(db.tables[name], `tables.${name} should be defined`);
        }
      });

      it('exposes one service instance per feature', () => {
        assert.ok(db.auth);
        assert.ok(db.configs);
        assert.ok(db.saves);
        assert.ok(db.leaderboards);
        assert.ok(db.analytics);
        assert.ok(db.moderation);
        assert.ok(db.notes);
        assert.ok(db.audit);
      });
    });

    describe('AuthService.settings', () => {
      beforeEach(async () => { await fresh(); });
      afterEach(async () => { await backend.cleanupOne(db); });

      it('returns @colyseus/auth-shaped callbacks', () => {
        const s = db.auth.settings;
        assert.equal(typeof s.onFindUserByEmail, 'function');
        assert.equal(typeof s.onRegisterWithEmailAndPassword, 'function');
        assert.equal(typeof s.onRegisterAnonymously, 'function');
      });

      it('registers anonymous users via the auth callback', async () => {
        const s = db.auth.settings;
        const u: any = await s.onRegisterAnonymously!({} as any);
        assert.ok(u.id, 'anonymous user has an id');
        assert.equal(u.anonymous, true);
      });

      it('upgrades an anonymous user, never a registered one', async () => {
        const s = db.auth.settings;
        const anon: any = await s.onRegisterAnonymously!({} as any);
        await s.onRegisterWithEmailAndPassword!('upgraded@example.com', 'hash-1', { upgradingToken: { id: anon.id } });
        const upgraded: any = await s.onFindUserByEmail!('upgraded@example.com');
        assert.equal(upgraded.id, anon.id);
        assert.equal(upgraded.anonymous, false);

        // a registered account's token registers a second account, and leaves the first alone
        await s.onRegisterWithEmailAndPassword!('second@example.com', 'hash-2', { upgradingToken: { id: anon.id } });
        const second: any = await s.onFindUserByEmail!('second@example.com');
        assert.notEqual(second.id, anon.id);
        const after: any = await s.onFindUserByEmail!('upgraded@example.com');
        assert.equal(after.password, 'hash-1');

        // stale token (no such row): a normal registration
        await s.onRegisterWithEmailAndPassword!('fresh@example.com', 'hash-3', { upgradingToken: { id: 'gone' } });
        assert.ok(await s.onFindUserByEmail!('fresh@example.com'));
      });

      it('anonymous/oauth registration returns tokenVersion so bans invalidate the JWT', async () => {
        // The signed JWT payload is whatever these callbacks return —
        // if they drop `tokenVersion`, `GameDatabase.revocationCheck`
        // can't compare it against the row, and admin ban + bump
        // silently fails to evict the session.
        const s = db.auth.settings;
        const anon: any = await s.onRegisterAnonymously!({} as any);
        assert.equal(anon.tokenVersion, 0, 'fresh anon row exposes tokenVersion');

        const oauth: any = await s.onOAuthProviderCallback!(
          { profile: { email: 'oauth-new@example.com' } },
          'discord',
        );
        assert.equal(oauth.tokenVersion, 0, 'fresh oauth row exposes tokenVersion');

        // Bumping (what banUserEndpoint does) makes the row's counter
        // diverge from the JWT's claim — that's the divergence
        // revocationCheck rejects.
        await db.auth.bumpTokenVersion(anon.id);
        assert.equal(await db.auth.getTokenVersion(anon.id), anon.tokenVersion + 1);
      });

      it('ban / unban / isBanned round-trip', async () => {
        // Seed a user via the auth flow so the row has all defaults.
        const u: any = await db.auth.settings.onRegisterAnonymously!({} as any);

        // Initial state
        const before = await db.auth.isBanned(u.id);
        assert.equal(before.banned, false);

        // Permanent ban (no `until`)
        await db.auth.ban(u.id, { reason: 'fraud' });
        const banned = await db.auth.isBanned(u.id);
        assert.equal(banned.banned, true);
        if (banned.banned) {
          assert.equal(banned.reason, 'fraud');
          assert.ok(banned.until.getTime() > Date.now() + 86_400_000);
        }

        // Unban clears state
        await db.auth.unban(u.id);
        assert.equal((await db.auth.isBanned(u.id)).banned, false);
      });

      it('ban bumps tokenVersion atomically; unban leaves it alone', async () => {
        // ban() must invalidate previously-issued JWTs by incrementing
        // the row's tokenVersion in the same UPDATE as the ban fields.
        // Without this, a banned user could keep playing on their
        // existing token until expiry — see comment on AuthService.ban.
        const u: any = await db.auth.settings.onRegisterAnonymously!({} as any);
        const tv0 = await db.auth.getTokenVersion(u.id);

        await db.auth.ban(u.id, { reason: 'fraud' });
        assert.equal(
          await db.auth.getTokenVersion(u.id),
          tv0 + 1,
          'ban() bumps tokenVersion by 1',
        );

        // unban() must NOT decrement / reset tokenVersion. Once tokens
        // have been revoked, the user has to log in again — restoring
        // an old JWT would defeat the revocation.
        await db.auth.unban(u.id);
        assert.equal(
          await db.auth.getTokenVersion(u.id),
          tv0 + 1,
          'unban() does not roll tokenVersion back',
        );
      });

      it('isBanned reports false once the expiry passes', async () => {
        const u: any = await db.auth.settings.onRegisterAnonymously!({} as any);
        const past = new Date(Date.now() - 60_000);
        await db.auth.ban(u.id, { reason: 'cool down', until: past });
        const r = await db.auth.isBanned(u.id);
        assert.equal(r.banned, false);
      });

      it('findByEmail keeps banned rows visible; onCheckBanned surfaces ban info', async () => {
        const s = db.auth.settings;
        await s.onRegisterWithEmailAndPassword!('a@b.com', 'hash', {} as any);
        const pre = await s.onFindUserByEmail!('a@b.com') as any;
        assert.ok(pre, 'pre-ban findByEmail returns user');
        assert.equal(pre.password, 'hash', 'pre-ban row carries the password hash');
        assert.equal(await s.onCheckBanned!(pre), null, 'pre-ban onCheckBanned says not banned');

        await db.auth.ban(pre.id, { reason: 'TOS' });

        // After ban: the row is STILL returned (so /register's
        // existence check refuses to create a duplicate) and its
        // password hash is intact. The dedicated `onCheckBanned`
        // hook surfaces the ban so /login can return a 403 with
        // reason/until instead of a generic "invalid_credentials".
        const post = await s.onFindUserByEmail!('a@b.com') as any;
        assert.ok(post, 'banned row is still visible to existence checks');
        assert.equal(post.password, 'hash', 'password hash is NOT blanked — auth handles ban separately');

        const banInfo = await s.onCheckBanned!(post);
        assert.ok(banInfo, 'onCheckBanned returns truthy for banned user');
        assert.equal((banInfo as any).reason, 'TOS');
        assert.ok((banInfo as any).until instanceof Date, 'until is a Date');
      });

    });

    describe('ConfigService', () => {
      beforeEach(async () => { await fresh(); });
      afterEach(async () => { await backend.cleanupOne(db); });

      it('round-trips JSON values via get/set', async () => {
        await db.configs.set('xp_multiplier', 2);
        assert.equal(await db.configs.get<number>('xp_multiplier'), 2);

        await db.configs.set('flags', { double_xp: true });
        assert.deepEqual(await db.configs.get('flags'), { double_xp: true });
      });

      it('returns null for missing keys', async () => {
        assert.equal(await db.configs.get('nonexistent'), null);
      });

      it('listAll returns every key', async () => {
        await db.configs.set('a', 1);
        await db.configs.set('b', 'two');
        const all = await db.configs.getAll();
        assert.equal(all.a, 1);
        assert.equal(all.b, 'two');
      });
    });

    describe('CloudSaveService', () => {
      beforeEach(async () => { await fresh(); });
      afterEach(async () => { await backend.cleanupOne(db); });

      it('save+load round-trips data and bumps version', async () => {
        const r1 = await db.saves.save('u1', { hp: 100 });
        assert.equal(r1.version, 1);
        const r2 = await db.saves.save('u1', { hp: 90 });
        assert.equal(r2.version, 2);

        const loaded = await db.saves.load('u1');
        assert.deepEqual(loaded?.data, { hp: 90 });
        assert.equal(loaded?.version, 2);
      });

      it('rejects stale optimistic writes with VersionConflictError', async () => {
        await db.saves.save('u1', { hp: 100 });           // v1
        await db.saves.save('u1', { hp: 90 }, 0, 1);       // v2 — passes
        await assert.rejects(
          db.saves.save('u1', { hp: 80 }, 0, 1),           // expectedVersion still 1, but row is v2
          VersionConflictError,
        );
      });

      it('listSlots returns one row per occupied slot', async () => {
        await db.saves.save('u1', { a: 1 }, 0);
        await db.saves.save('u1', { b: 2 }, 1);
        const slots = await db.saves.listSlots('u1');
        assert.equal(slots.length, 2);
        assert.deepEqual(slots.map((s) => s.slot).sort(), [0, 1]);
      });
    });

    describe('LeaderboardsService', () => {
      beforeEach(async () => { await fresh(); });
      afterEach(async () => { await backend.cleanupOne(db); });

      it('keep-best semantics on submit', async () => {
        await db.leaderboards.ensure('global', 'Global');
        await db.leaderboards.submit('global', 'u1', 100);
        await db.leaderboards.submit('global', 'u1', 50);   // ignored
        await db.leaderboards.submit('global', 'u1', 175);  // new high
        const top = await db.leaderboards.top('global', 10);
        assert.equal(top.length, 1);
        assert.equal(top[0]!.score, 175);
      });

      it('top returns DESC by score', async () => {
        await db.leaderboards.ensure('global');
        await db.leaderboards.submit('global', 'u1', 100);
        await db.leaderboards.submit('global', 'u2', 200);
        await db.leaderboards.submit('global', 'u3', 150);
        const top = await db.leaderboards.top('global', 10);
        assert.deepEqual(top.map((e) => e.score), [200, 150, 100]);
      });

      it('aroundMe windows above + me + below', async () => {
        await db.leaderboards.ensure('global');
        await db.leaderboards.submit('global', 'u1', 100);
        await db.leaderboards.submit('global', 'u2', 200);
        await db.leaderboards.submit('global', 'u3', 150);
        const around = await db.leaderboards.aroundMe('global', 'u3', 1);
        assert.deepEqual(around.map((e) => e.score), [200, 150, 100]);
      });

      it('seasons isolate score tables', async () => {
        await db.leaderboards.ensure('global');
        await db.leaderboards.submit('global', 'u1', 100);
        await db.leaderboards.submit('global', 'u1', 999, 'season-1');
        const global = await db.leaderboards.top('global', 10);
        const season = await db.leaderboards.top('global', 10, 'season-1');
        assert.equal(global.length, 1);
        assert.equal(global[0]!.score, 100);
        assert.equal(season.length, 1);
        assert.equal(season[0]!.score, 999);
      });
    });

    describe('AnalyticsService', () => {
      beforeEach(async () => { await fresh(); });
      afterEach(async () => { await backend.cleanupOne(db); });

      it('track persists rows', async () => {
        await db.analytics.track('login', 'u1', { source: 'cta' });
        await db.analytics.track('login', 'u2');
        const rows = await db.drizzle.select().from(db.tables.analyticsEvents);
        assert.equal(rows.length, 2);
      });
    });

    describe('ModerationService', () => {
      beforeEach(async () => { await fresh(); });
      afterEach(async () => { await backend.cleanupOne(db); });

      it('admin can do anything', async () => {
        await db.moderation.setRole('admin1', 'admin');
        assert.equal(await db.moderation.can('admin1', 'delete', 'users'), true);
        assert.equal(await db.moderation.can('admin1', 'create', 'configs'), true);
      });

      it('mod scoped to assigned collections; cannot delete', async () => {
        await db.moderation.assignMod('mod1', 'guilds');
        assert.equal(await db.moderation.getRole('mod1'), 'mod');
        assert.equal(await db.moderation.can('mod1', 'update', 'guilds'), true);
        assert.equal(await db.moderation.can('mod1', 'delete', 'guilds'), false);
        assert.equal(await db.moderation.can('mod1', 'update', 'users'), false);
      });

      it('mod cannot touch the roles table even if scoped to it', async () => {
        await db.moderation.assignMod('mod1', 'colyseus_roles');
        assert.equal(await db.moderation.can('mod1', 'update', 'colyseus_roles'), false);
      });

      it('assignMod is idempotent and tracks scopes', async () => {
        await db.moderation.assignMod('mod1', 'guilds');
        await db.moderation.assignMod('mod1', 'guilds'); // dup, no-op
        await db.moderation.assignMod('mod1', 'leaderboards');
        const cols = await db.moderation.modCollections('mod1');
        assert.deepEqual(cols.sort(), ['guilds', 'leaderboards']);
      });

      it('unassignMod removes one scope without affecting others', async () => {
        await db.moderation.assignMod('mod1', 'guilds');
        await db.moderation.assignMod('mod1', 'leaderboards');
        await db.moderation.unassignMod('mod1', 'guilds');
        assert.deepEqual(await db.moderation.modCollections('mod1'), ['leaderboards']);
      });

      it('default role is user (read-only)', async () => {
        assert.equal(await db.moderation.getRole('unknown'), 'user');
        assert.equal(await db.moderation.can('unknown', 'list', 'whatever'), true);
        assert.equal(await db.moderation.can('unknown', 'create', 'whatever'), false);
      });
    });

    describe('NotesService', () => {
      beforeEach(async () => { await fresh(); });
      afterEach(async () => { await backend.cleanupOne(db); });

      it('add / list / delete round-trip', async () => {
        const u: any = await db.auth.settings.onRegisterAnonymously!({} as any);

        const a = await db.notes.add(u.id, 'first observation', 'op-1');
        const b = await db.notes.add(u.id, 'second observation', 'op-1');

        // Both notes are listed for the user; order may vary at sub-ms
        // precision but both must appear with the right author + text.
        const list = await db.notes.list(u.id);
        assert.equal(list.length, 2);
        const ids = new Set(list.map((n) => n.id));
        assert.ok(ids.has(a.id) && ids.has(b.id));
        assert.ok(list.every((n) => n.authorId === 'op-1'));

        await db.notes.delete(a.id);
        const after = await db.notes.list(u.id);
        assert.equal(after.length, 1);
        assert.equal(after[0]!.id, b.id);
      });

      it('rejects empty / whitespace-only text', async () => {
        const u: any = await db.auth.settings.onRegisterAnonymously!({} as any);
        await assert.rejects(() => db.notes.add(u.id, '   '), /text must not be empty/);
      });

      it('deleteAllForUser drops every note for that user only', async () => {
        const a: any = await db.auth.settings.onRegisterAnonymously!({} as any);
        const b: any = await db.auth.settings.onRegisterAnonymously!({} as any);
        await db.notes.add(a.id, 'A1');
        await db.notes.add(a.id, 'A2');
        await db.notes.add(b.id, 'B1');

        await db.notes.deleteAllForUser(a.id);
        assert.equal((await db.notes.list(a.id)).length, 0);
        assert.equal((await db.notes.list(b.id)).length, 1);
      });
    });

    describe('AuditService', () => {
      beforeEach(async () => { await fresh(); });
      afterEach(async () => { await backend.cleanupOne(db); });

      it('record + list newest-first; filter by resource and operator', async () => {
        await db.audit.record({
          operatorId: 'op-1', action: 'create', resource: 'configs',
          targetId: 'double_xp', payload: { row: { key: 'double_xp', value: 'on' } },
        });
        await db.audit.record({
          operatorId: 'op-2', action: 'update', resource: 'users',
          targetId: 'u1', payload: { before: { level: 1 }, after: { level: 5 } },
        });
        await db.audit.record({
          operatorId: 'op-1', action: 'delete', resource: 'configs',
          targetId: 'old_flag', payload: { row: { key: 'old_flag' } },
        });

        const all = await db.audit.list();
        assert.equal(all.length, 3);

        const byOp1 = await db.audit.list({ operatorId: 'op-1' });
        assert.equal(byOp1.length, 2);
        assert.ok(byOp1.every((e) => e.operatorId === 'op-1'));

        const byConfigs = await db.audit.list({ resource: 'configs' });
        assert.equal(byConfigs.length, 2);
        assert.ok(byConfigs.every((e) => e.resource === 'configs'));
      });

      it('prune drops entries older than the cutoff', async () => {
        // 50ms gaps so PGlite's microsecond-granular timestamps comfortably
        // straddle the cutoff. With smaller gaps the JS Date here can
        // round to the same second the server-side `defaultNow()` used.
        await db.audit.record({ action: 'create', resource: 'foo' });
        await new Promise((r) => setTimeout(r, 50));
        const cutoff = new Date();
        await new Promise((r) => setTimeout(r, 50));
        await db.audit.record({ action: 'update', resource: 'foo' });

        await db.audit.prune(cutoff);
        const remaining = await db.audit.list();
        assert.equal(remaining.length, 1);
        assert.equal(remaining[0]!.action, 'update');
      });
    });

  });
}
