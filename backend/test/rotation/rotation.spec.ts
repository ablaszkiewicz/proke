import { randomUUID } from 'crypto';
import { Connection, createConnection, mongo } from 'mongoose';
import * as nock from 'nock';
import {
  USERS,
  WORKSPACES,
  exchangeSlackTokens,
  reencrypt,
  resetGithubTokens,
  status,
} from '../../src/rotation/rotation';
import { TokenCipherService } from '../../src/shared/crypto/token-cipher.service';

/**
 * The credential rotation's one-off steps, against a database of their own - straight onto the
 * driver, as `node dist/rotation/main.js` runs them.
 */
describe('Credential rotation', () => {
  const GITHUB = { clientId: 'Iv1.proke', clientSecret: 'github-client-secret' };
  const SLACK = { clientId: 'slack-client-id', clientSecret: 'slack-client-secret' };

  let connection: Connection;
  let db: mongo.Db;
  let cipher: TokenCipherService;
  let logged: string[];

  const original = {
    v1: process.env.TOKEN_ENCRYPTION_KEY,
    v2: process.env.TOKEN_ENCRYPTION_KEY_V2,
  };

  beforeAll(() => {
    nock.disableNetConnect();
    nock.enableNetConnect((host) => host.startsWith('127.0.0.1') || host.startsWith('localhost'));
  });

  beforeEach(async () => {
    const uri = process.env.MONGO_TEST_URI!.replace(/\/$/, '');
    connection = await createConnection(`${uri}/proke-${randomUUID()}`).asPromise();
    db = connection.db!;

    process.env.TOKEN_ENCRYPTION_KEY = 'old-encryption-key';
    delete process.env.TOKEN_ENCRYPTION_KEY_V2;
    cipher = new TokenCipherService();
    logged = [];
    nock.cleanAll();
  });

  afterEach(async () => {
    await connection.close();
    restore('TOKEN_ENCRYPTION_KEY', original.v1);
    restore('TOKEN_ENCRYPTION_KEY_V2', original.v2);
  });

  const apply = { apply: true, log: (line: string) => logged.push(line) };
  const dryRun = { apply: false, log: (line: string) => logged.push(line) };

  /** The deploy that brings TOKEN_ENCRYPTION_KEY_V2. */
  const withNewKey = () => {
    process.env.TOKEN_ENCRYPTION_KEY_V2 = 'new-encryption-key';
  };

  const users = () => db.collection(USERS);
  const workspaces = () => db.collection(WORKSPACES);

  const storedToken = async (id: string) =>
    cipher.decrypt((await users().findOne({ _id: id as any }))?.githubAccessToken);

  /** GitHub's reset-a-token endpoint, for one token. */
  const mockReset = (oldToken: string, reply: [number, object?]) =>
    nock('https://api.github.com')
      .patch(`/applications/${GITHUB.clientId}/token`, { access_token: oldToken })
      .basicAuth({ user: GITHUB.clientId, pass: GITHUB.clientSecret })
      .reply(reply[0], reply[1]);

  describe('github-tokens', () => {
    it('gives every stored token a successor, written under the newest key', async () => {
      // given
      await users().insertOne({ _id: 'ada' as any, githubAccessToken: cipher.encrypt('gho_ada') });
      withNewKey();
      mockReset('gho_ada', [200, { token: 'gho_ada_2' }]);

      // when
      const tally = await resetGithubTokens(db, cipher, GITHUB, apply);

      // then
      expect(tally).toEqual({ reset: 1 });
      expect(await storedToken('ada')).toEqual('gho_ada_2');
      expect((await users().findOne({ _id: 'ada' as any }))?.githubAccessToken).toMatch(/^v2\./);
      expect(nock.isDone()).toBe(true);
    });

    /** GitHub's check-a-token, which a dry run asks instead of resetting. */
    const mockCheck = (token: string, status: number) =>
      nock('https://api.github.com')
        .post(`/applications/${GITHUB.clientId}/token`, { access_token: token })
        .basicAuth({ user: GITHUB.clientId, pass: GITHUB.clientSecret })
        .reply(status, status === 200 ? { token } : { message: 'Not Found' });

    it('only checks on a dry run, and resets nothing', async () => {
      // given - checks mocked, and no reset: one would be refused by nock
      await users().insertMany([
        { _id: 'ada' as any, githubAccessToken: cipher.encrypt('gho_ada') },
        { _id: 'ben' as any, githubAccessToken: cipher.encrypt('gho_dead') },
      ]);
      mockCheck('gho_ada', 200);
      mockCheck('gho_dead', 404);

      // when
      const tally = await resetGithubTokens(db, cipher, GITHUB, dryRun);

      // then
      expect(tally).toEqual({ 'would reset': 1, 'would skip (GitHub answered 404)': 1 });
      expect(await storedToken('ada')).toEqual('gho_ada');
      expect(await storedToken('ben')).toEqual('gho_dead');
      expect(nock.isDone()).toBe(true);
    });

    it('leaves a token GitHub does not know exactly as it is', async () => {
      // given - a 404 is also what wrong app credentials get, for every token alike; clearing on
      // it would sign everybody out over a typo
      await users().insertOne({ _id: 'ada' as any, githubAccessToken: cipher.encrypt('gho_dead') });
      mockReset('gho_dead', [404, { message: 'Not Found' }]);

      // when
      const tally = await resetGithubTokens(db, cipher, GITHUB, apply);

      // then
      expect(tally).toEqual({ 'unknown to GitHub, left as it is': 1 });
      expect(await storedToken('ada')).toEqual('gho_dead');
    });

    it('keeps a sign-in that landed meanwhile, and revokes the orphaned successor', async () => {
      // given - ada signs in again while GitHub is answering the reset
      await users().insertOne({ _id: 'ada' as any, githubAccessToken: cipher.encrypt('gho_ada') });
      nock('https://api.github.com')
        .patch(`/applications/${GITHUB.clientId}/token`)
        .reply(function (_uri, _body, callback) {
          users()
            .updateOne(
              { _id: 'ada' as any },
              { $set: { githubAccessToken: cipher.encrypt('gho_login') } },
            )
            .then(
              () => callback(null, [200, { token: 'gho_ada_2' }]),
              (error) => callback(error, [500]),
            );
        });
      const revoked = nock('https://api.github.com')
        .delete(`/applications/${GITHUB.clientId}/token`, { access_token: 'gho_ada_2' })
        .reply(204);

      // when
      const tally = await resetGithubTokens(db, cipher, GITHUB, apply);

      // then
      expect(tally).toEqual({ 'replaced meanwhile, successor revoked': 1 });
      expect(await storedToken('ada')).toEqual('gho_login');
      expect(revoked.isDone()).toBe(true);
    });

    it('stores the successor when a refusal of the old token cleared the row meanwhile', async () => {
      // given - the server's inbox warmer presents the old token in the instant after GitHub
      // retired it, gets a 401, and clears the row before the reset's write lands
      await users().insertOne({ _id: 'ada' as any, githubAccessToken: cipher.encrypt('gho_ada') });
      nock('https://api.github.com')
        .patch(`/applications/${GITHUB.clientId}/token`)
        .reply(function (_uri, _body, callback) {
          users()
            .updateOne({ _id: 'ada' as any }, { $unset: { githubAccessToken: '' } })
            .then(
              () => callback(null, [200, { token: 'gho_ada_2' }]),
              (error) => callback(error, [500]),
            );
        });

      // when
      const tally = await resetGithubTokens(db, cipher, GITHUB, apply);

      // then - not revoked, and nobody has to sign in again
      expect(tally).toEqual({ reset: 1 });
      expect(await storedToken('ada')).toEqual('gho_ada_2');
    });

    it('keeps a successor whose write landed even though the driver reported it failed', async () => {
      // given - the first write to users commits, and then the connection drops before the
      // answer arrives; the retry finds the row already changed and misses its own condition
      await users().insertOne({ _id: 'ada' as any, githubAccessToken: cipher.encrypt('gho_ada') });
      mockReset('gho_ada', [200, { token: 'gho_ada_2' }]);
      const revoke = nock('https://api.github.com')
        .delete(`/applications/${GITHUB.clientId}/token`)
        .reply(204);

      // when
      const tally = await resetGithubTokens(flakyAfterFirstWrite(db, USERS), cipher, GITHUB, apply);

      // then - not revoked: it is the token on file
      expect(tally).toEqual({ reset: 1 });
      expect(await storedToken('ada')).toEqual('gho_ada_2');
      expect(revoke.isDone()).toBe(false);
    });

    it('leaves a row alone when GitHub fails, and says which', async () => {
      // given
      await users().insertOne({ _id: 'ada' as any, githubAccessToken: cipher.encrypt('gho_ada') });
      mockReset('gho_ada', [502, {}]);

      // when
      const tally = await resetGithubTokens(db, cipher, GITHUB, apply);

      // then
      expect(tally).toEqual({ 'failed (502)': 1 });
      expect(await storedToken('ada')).toEqual('gho_ada');
      expect(logged.join('\n')).toContain('user ada');
      expect(logged.join('\n')).not.toContain('gho_');
    });
  });

  describe('slack-exchange', () => {
    const mockExchange = (longLived: string, reply: object) =>
      nock('https://slack.com')
        .post('/api/oauth.v2.exchange', {
          client_id: SLACK.clientId,
          client_secret: SLACK.clientSecret,
          token: longLived,
        })
        .reply(200, reply);

    it('trades a long-lived bot token for a rotating one', async () => {
      // given
      await workspaces().insertOne({
        teamId: 'T0ACME',
        botToken: cipher.encrypt('xoxb-long-lived'),
        revokedAt: null,
      });
      mockExchange('xoxb-long-lived', {
        ok: true,
        access_token: 'xoxe.xoxb-1-rotating',
        refresh_token: 'xoxe-1-refresh',
        expires_in: 43200,
      });

      // when
      const tally = await exchangeSlackTokens(db, cipher, SLACK, apply);

      // then
      expect(tally).toEqual({ exchanged: 1 });
      const row = await workspaces().findOne({ teamId: 'T0ACME' });
      expect(cipher.decrypt(row?.botToken)).toEqual('xoxe.xoxb-1-rotating');
      expect(cipher.decrypt(row?.botRefreshToken)).toEqual('xoxe-1-refresh');
      expect(row?.botTokenExpiresAt.getTime()).toBeGreaterThan(Date.now() + 11 * 3600_000);
    });

    it('skips workspaces already rotating, and revoked ones', async () => {
      // given
      await workspaces().insertMany([
        {
          teamId: 'T0DONE',
          botToken: cipher.encrypt('xoxe.xoxb-already'),
          botRefreshToken: cipher.encrypt('xoxe-refresh'),
          revokedAt: null,
        },
        { teamId: 'T0GONE', botToken: cipher.encrypt('xoxb-gone'), revokedAt: new Date() },
      ]);

      // when
      const tally = await exchangeSlackTokens(db, cipher, SLACK, apply);

      // then - no Slack mock: asking would have thrown
      expect(tally).toEqual({});
    });

    it('writes nothing before rotation is switched on in the app', async () => {
      // given
      await workspaces().insertOne({
        teamId: 'T0ACME',
        botToken: cipher.encrypt('xoxb-long-lived'),
        revokedAt: null,
      });
      mockExchange('xoxb-long-lived', { ok: false, error: 'token_rotation_not_enabled' });

      // when
      const tally = await exchangeSlackTokens(db, cipher, SLACK, apply);

      // then
      expect(tally).toEqual({ 'failed (token_rotation_not_enabled)': 1 });
      const row = await workspaces().findOne({ teamId: 'T0ACME' });
      expect(cipher.decrypt(row?.botToken)).toEqual('xoxb-long-lived');
      expect(row?.botRefreshToken).toBeUndefined();
    });

    it('keeps a reinstall that landed meanwhile', async () => {
      // given - somebody reinstalls proke while Slack is answering the exchange
      await workspaces().insertOne({
        teamId: 'T0ACME',
        botToken: cipher.encrypt('xoxb-long-lived'),
        revokedAt: null,
      });
      nock('https://slack.com')
        .post('/api/oauth.v2.exchange')
        .reply(function (_uri, _body, callback) {
          workspaces()
            .updateOne(
              { teamId: 'T0ACME' },
              { $set: { botToken: cipher.encrypt('xoxb-reinstalled') } },
            )
            .then(
              () =>
                callback(null, [
                  200,
                  {
                    ok: true,
                    access_token: 'xoxe.xoxb-x',
                    refresh_token: 'xoxe-r',
                    expires_in: 43200,
                  },
                ]),
              (error) => callback(error, [500]),
            );
        });

      // when
      const tally = await exchangeSlackTokens(db, cipher, SLACK, apply);

      // then
      expect(tally).toEqual({ 'replaced meanwhile': 1 });
      const row = await workspaces().findOne({ teamId: 'T0ACME' });
      expect(cipher.decrypt(row?.botToken)).toEqual('xoxb-reinstalled');
      expect(row?.botRefreshToken).toBeUndefined();
    });
  });

  describe('status', () => {
    it('counts revoked workspaces too, since the old key can only go once nothing is under it', async () => {
      // given
      await workspaces().insertMany([
        { teamId: 'T0LIVE', botToken: cipher.encrypt('xoxb-live'), revokedAt: null },
        { teamId: 'T0GONE', botToken: cipher.encrypt('xoxb-gone'), revokedAt: new Date() },
      ]);

      // when
      const tally = await status(db, cipher);

      // then
      expect(tally).toEqual({
        'slack bot token v1': 2,
        'slack workspace long-lived': 1,
        'slack workspace revoked': 1,
        'writes go out as v1': 1,
      });
    });
  });

  describe('reencrypt', () => {
    it('does nothing until there is a newer key to move to', async () => {
      // given
      await users().insertOne({ _id: 'ada' as any, githubAccessToken: cipher.encrypt('gho_ada') });

      // when
      const tally = await reencrypt(db, cipher, apply);

      // then
      expect(tally).toEqual({});
      expect(logged.join('\n')).toContain('TOKEN_ENCRYPTION_KEY_V2 is not set');
    });

    it('moves every token field still under the old key, and leaves current ones be', async () => {
      // given - one of each, written before the new key existed, and one written after
      await users().insertOne({ _id: 'ada' as any, githubAccessToken: cipher.encrypt('gho_ada') });
      await workspaces().insertOne({
        teamId: 'T0ACME',
        botToken: cipher.encrypt('xoxe.xoxb-bot'),
        botRefreshToken: cipher.encrypt('xoxe-refresh'),
        revokedAt: null,
      });
      withNewKey();
      await users().insertOne({ _id: 'ben' as any, githubAccessToken: cipher.encrypt('gho_ben') });

      // when
      const dry = await reencrypt(db, cipher, dryRun);
      const tally = await reencrypt(db, cipher, apply);

      // then
      expect(dry).toEqual({
        'would re-encrypt users.githubAccessToken': 1,
        'would re-encrypt slack-workspaces.botToken': 1,
        'would re-encrypt slack-workspaces.botRefreshToken': 1,
      });
      expect(tally).toEqual({
        're-encrypted users.githubAccessToken': 1,
        're-encrypted slack-workspaces.botToken': 1,
        're-encrypted slack-workspaces.botRefreshToken': 1,
      });

      const row = await workspaces().findOne({ teamId: 'T0ACME' });
      expect(row?.botToken).toMatch(/^v2\./);
      expect(cipher.decrypt(row?.botRefreshToken)).toEqual('xoxe-refresh');
      expect(await storedToken('ada')).toEqual('gho_ada');

      expect(await status(db, cipher)).toEqual({
        'github token v2': 2,
        'slack bot token v2': 1,
        'slack refresh token v2': 1,
        'slack workspace rotating': 1,
        'writes go out as v2': 1,
      });
    });
  });
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

/**
 * The database, except that the first updateOne on one collection commits and then throws - a
 * connection lost between the write and its acknowledgement.
 */
function flakyAfterFirstWrite(db: mongo.Db, collectionName: string): mongo.Db {
  let thrown = false;

  return new Proxy(db, {
    get(target, property) {
      if (property !== 'collection') {
        const value = (target as any)[property];
        return typeof value === 'function' ? value.bind(target) : value;
      }

      return (name: string) => {
        const collection = target.collection(name);

        return new Proxy(collection, {
          get(inner, innerProperty) {
            const value = (inner as any)[innerProperty];

            if (innerProperty === 'updateOne' && name === collectionName && !thrown) {
              return async (...args: any[]) => {
                thrown = true;
                await (inner.updateOne as any)(...args);
                throw new Error('connection reset after the write');
              };
            }

            return typeof value === 'function' ? value.bind(inner) : value;
          },
        });
      };
    },
  });
}
