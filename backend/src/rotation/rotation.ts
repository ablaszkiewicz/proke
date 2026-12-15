import { mongo } from 'mongoose';
import { TokenCipherService, TokenKeyVersion } from '../shared/crypto/token-cipher.service';
import {
  SlackAppCredentials,
  SlackTokenGrantError,
  exchangeSlackBotToken,
} from '../slack/app/slack-token-grants';

/**
 * The one-off steps of rotating proke's credentials, as functions over a database.
 *
 * Run inside the backend container by `node dist/rotation/main.js` - see main.ts - because only
 * the container has the keys and client secrets these need. Not migrations: those run on the CI
 * runner, which has none of them, and they run once per database, where these are re-run until
 * `status` says there is nothing left.
 *
 * Every write is conditional on the exact stored value it was computed from. The server is
 * running throughout and writes the same fields - a login stores a token, a refresh renews one,
 * a 401 clears one - and a step that read a value a moment ago must not overwrite whatever
 * replaced it since.
 *
 * Nothing here prints a token. Rows are named by their id.
 */

export const USERS = 'users';
export const WORKSPACES = 'slack-workspaces';

export interface GithubAppCredentials {
  clientId: string;
  clientSecret: string;
}

export interface StepOptions {
  /**
   * Off, a step only reports what it would do and writes nothing. github-tokens still asks
   * GitHub to check each token - read-only on GitHub's side - so the preview proves the app's
   * credentials work before anything is reset.
   */
  apply: boolean;
  log: (line: string) => void;
  /** Between two calls to GitHub or Slack. GitHub answers 422 to an endpoint called too fast. */
  pauseMs?: number;
}

/** How many rows each outcome had - the whole of what a step reports. */
export type Tally = Record<string, number>;

const GITHUB_API = 'https://api.github.com';

/** A stored write is retried this many times when the credential it carries cannot be got back. */
const WRITE_ATTEMPTS = 3;

/**
 * Where things stand: which key each stored token is under, and how many workspaces are on
 * Slack's token rotation. Reads only.
 */
export async function status(db: mongo.Db, cipher: TokenCipherService): Promise<Tally> {
  const tally: Tally = {};
  const count = (key: string) => (tally[key] = (tally[key] ?? 0) + 1);

  for await (const user of db
    .collection(USERS)
    .find({ githubAccessToken: { $nin: [null, ''] } }, { projection: { githubAccessToken: 1 } })) {
    count(`github token ${versionLabel(user.githubAccessToken)}`);
  }

  // Every row, revoked ones included: the old key can only go once nothing anywhere is under it.
  for await (const workspace of db
    .collection(WORKSPACES)
    .find({}, { projection: { botToken: 1, botRefreshToken: 1, revokedAt: 1 } })) {
    if (workspace.botToken) {
      count(`slack bot token ${versionLabel(workspace.botToken)}`);
    }

    if (workspace.botRefreshToken) {
      count(`slack refresh token ${versionLabel(workspace.botRefreshToken)}`);
    }

    if (workspace.revokedAt) {
      count('slack workspace revoked');
    } else {
      count(workspace.botRefreshToken ? 'slack workspace rotating' : 'slack workspace long-lived');
    }
  }

  tally[`writes go out as ${cipher.writeVersion()}`] = 1;

  return tally;
}

/**
 * Gives every stored GitHub user token a successor, through GitHub's reset-a-token endpoint:
 * the person does nothing, the old token stops working the moment GitHub answers, and the new
 * one is stored straight away.
 *
 * A token GitHub does not recognise is left exactly as it is. GitHub answers 404 both for a dead
 * token and for wrong app credentials, and clearing on that answer would sign everybody out over
 * a typo in GH_APP_CLIENT_SECRET. A dead token is cleared by the server the next time it is
 * refused, as it always was. A row whose token changed while GitHub was answering keeps its new
 * token, and the successor of the old one is revoked rather than left live and unrecorded.
 */
export async function resetGithubTokens(
  db: mongo.Db,
  cipher: TokenCipherService,
  credentials: GithubAppCredentials,
  options: StepOptions,
): Promise<Tally> {
  const tally: Tally = {};
  const count = (key: string) => (tally[key] = (tally[key] ?? 0) + 1);
  const users = db.collection(USERS);

  const rows = await users
    .find({ githubAccessToken: { $nin: [null, ''] } }, { projection: { githubAccessToken: 1 } })
    .toArray();

  for (const [index, row] of rows.entries()) {
    const stored: string = row.githubAccessToken;

    if (index > 0) {
      await pause(options);
    }

    if (!options.apply) {
      // GitHub's check-a-token: changes nothing, and fails the same way a reset would.
      const check = await githubTokenRequest('POST', credentials, cipher.decrypt(stored));
      count(check.ok ? 'would reset' : `would skip (GitHub answered ${check.status})`);
      continue;
    }

    const response = await githubTokenRequest('PATCH', credentials, cipher.decrypt(stored));

    if (response.status === 404) {
      count('unknown to GitHub, left as it is');
      continue;
    }

    const body = await response.json().catch(() => null);

    if (!response.ok || !body?.token) {
      options.log(`user ${row._id}: GitHub answered ${response.status}; left as it was`);
      count(`failed (${response.status})`);
      continue;
    }

    const successor: string = body.token;
    let written = await retryWrite(() =>
      users.updateOne(
        { _id: row._id, githubAccessToken: stored },
        { $set: { githubAccessToken: cipher.encrypt(successor) } },
      ),
    );

    if (written !== 'failed' && written.modifiedCount === 0) {
      // The old token died the moment GitHub answered, a few milliseconds before the write
      // above. A server request that read it, and was refused in between, clears the row - and
      // nothing else ever clears it (see clearGithubAccessToken). So an empty row here is our
      // own reset seen from the other side, and the successor is exactly what belongs in it.
      written = await retryWrite(() =>
        users.updateOne(
          { _id: row._id, githubAccessToken: { $in: [null, ''] } },
          { $set: { githubAccessToken: cipher.encrypt(successor) } },
        ),
      );
    }

    if (written === 'failed' || written.modifiedCount === 0) {
      // Before concluding anything, ask the row. A write the driver reported as failed may still
      // have landed, and the retry of a write that landed misses its own condition - either way
      // the successor can be on file already, and revoking it then would sign this person out.
      const onFile = await tokenOnFile(users, cipher, row._id);

      if (onFile === successor) {
        count('reset');
        continue;
      }

      if (written === 'failed' || onFile === UNKNOWN) {
        // Not stored, or cannot tell. Left live rather than revoked: an unrecorded token does
        // no harm, while revoking one that did land would. Said loudly and by id, because if it
        // really was not stored, that person will have to sign in again.
        options.log(
          `user ${row._id}: reset, but the new token may not be stored - check this user`,
        );
        count('reset but not confirmed stored');
        continue;
      }

      // Somebody signed in while GitHub was answering, and that token is newer than anything
      // here. It wins; the successor of the old token is revoked rather than left live.
      await githubTokenRequest('DELETE', credentials, successor);
      count('replaced meanwhile, successor revoked');
      continue;
    }

    count('reset');
  }

  return tally;
}

/**
 * Trades every long-lived Slack bot token for a rotating one. Run once token rotation is on in
 * the Slack app's settings; before that Slack answers `token_rotation_not_enabled` and nothing
 * is written.
 *
 * Nothing stops using the old token at any particular moment: it keeps working until the first
 * refresh of the grant stored here, which the server does on its own when the grant nears its
 * twelve hours. A grant that cannot be stored is therefore harmless - the old token simply
 * carries on.
 */
export async function exchangeSlackTokens(
  db: mongo.Db,
  cipher: TokenCipherService,
  credentials: SlackAppCredentials,
  options: StepOptions,
): Promise<Tally> {
  const tally: Tally = {};
  const count = (key: string) => (tally[key] = (tally[key] ?? 0) + 1);
  const workspaces = db.collection(WORKSPACES);

  const rows = await workspaces
    .find(
      { revokedAt: null, botToken: { $nin: [null, ''] }, botRefreshToken: { $in: [null, ''] } },
      { projection: { teamId: 1, botToken: 1 } },
    )
    .toArray();

  for (const [index, row] of rows.entries()) {
    const stored: string = row.botToken;

    if (!options.apply) {
      count('would exchange');
      continue;
    }

    if (index > 0) {
      await pause(options);
    }

    let grant: Awaited<ReturnType<typeof exchangeSlackBotToken>>;

    try {
      grant = await exchangeSlackBotToken(credentials, cipher.decrypt(stored));
    } catch (error) {
      const code = error instanceof SlackTokenGrantError ? error.code : String(error);
      options.log(`workspace ${row.teamId}: Slack refused the exchange (${code}); left as it was`);
      count(`failed (${code})`);
      continue;
    }

    const written = await retryWrite(() =>
      workspaces.updateOne(
        { _id: row._id, botToken: stored, revokedAt: null },
        {
          $set: {
            botToken: cipher.encrypt(grant.botToken),
            botRefreshToken: cipher.encrypt(grant.botRefreshToken),
            botTokenExpiresAt: grant.expiresAt,
          },
        },
      ),
    );

    if (written === 'failed' || written.modifiedCount === 0) {
      // A write reported failed may have landed, and the retry of one that did misses its own
      // condition - so ask the row before reporting.
      const onFile = await workspaces
        .findOne({ _id: row._id }, { projection: { botRefreshToken: 1 } })
        .then((current) => current?.botRefreshToken && cipher.decrypt(current.botRefreshToken))
        .catch(() => undefined);

      if (onFile === grant.botRefreshToken) {
        count('exchanged');
        continue;
      }

      // Reinstalled or revoked meanwhile, or the write would not go through. Either way the
      // long-lived token on file is untouched and still works - nothing will ever refresh the
      // dropped grant, so nothing retires it. Slack will not exchange the same token twice, so
      // a workspace counted here stays on its long-lived token until it is reinstalled.
      options.log(`workspace ${row.teamId}: exchanged, but the grant was not stored`);
      count(written === 'failed' ? 'exchanged but not stored' : 'replaced meanwhile');
      continue;
    }

    count('exchanged');
  }

  return tally;
}

/**
 * Writes every stored token again under the key writes use now. Mostly a sweep for leftovers:
 * the two steps above already rewrite every token they touch.
 *
 * Refuses to do anything until TOKEN_ENCRYPTION_KEY_V2 is set - with only the old key, there is
 * nothing to move to.
 */
export async function reencrypt(
  db: mongo.Db,
  cipher: TokenCipherService,
  options: StepOptions,
): Promise<Tally> {
  const tally: Tally = {};
  const count = (key: string) => (tally[key] = (tally[key] ?? 0) + 1);

  if (cipher.writeVersion() === 'v1') {
    options.log('TOKEN_ENCRYPTION_KEY_V2 is not set, so there is no newer key to move to');
    return tally;
  }

  const fields: Array<[string, string]> = [
    [USERS, 'githubAccessToken'],
    [WORKSPACES, 'botToken'],
    [WORKSPACES, 'botRefreshToken'],
  ];

  for (const [collectionName, field] of fields) {
    const collection = db.collection(collectionName);
    const rows = await collection
      .find({ [field]: { $nin: [null, ''] } }, { projection: { [field]: 1 } })
      .toArray();

    for (const row of rows) {
      const stored: string = row[field];

      if (!cipher.isStale(stored)) {
        continue;
      }

      if (!options.apply) {
        count(`would re-encrypt ${collectionName}.${field}`);
        continue;
      }

      const written = await collection.updateOne(
        { _id: row._id, [field]: stored },
        { $set: { [field]: cipher.encrypt(cipher.decrypt(stored)) } },
      );

      count(
        written.modifiedCount
          ? `re-encrypted ${collectionName}.${field}`
          : `replaced meanwhile ${collectionName}.${field}`,
      );
    }
  }

  return tally;
}

const UNKNOWN = Symbol('unknown');

/** The GitHub token on a user row right now, decrypted - or UNKNOWN when it cannot be read. */
async function tokenOnFile(
  users: mongo.Collection,
  cipher: TokenCipherService,
  id: unknown,
): Promise<string | undefined | typeof UNKNOWN> {
  try {
    const row = await users.findOne({ _id: id as any }, { projection: { githubAccessToken: 1 } });
    return row?.githubAccessToken ? cipher.decrypt(row.githubAccessToken) : undefined;
  } catch {
    return UNKNOWN;
  }
}

/** GitHub's per-token endpoints for an app: POST checks one, PATCH resets it, DELETE revokes it. */
function githubTokenRequest(
  method: 'POST' | 'PATCH' | 'DELETE',
  credentials: GithubAppCredentials,
  accessToken: string,
): Promise<Response> {
  const basic = Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString(
    'base64',
  );

  return fetch(`${GITHUB_API}/applications/${encodeURIComponent(credentials.clientId)}/token`, {
    method,
    headers: {
      Authorization: `Basic ${basic}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify({ access_token: accessToken }),
  });
}

/**
 * A write that carries a credential nothing else holds. Retried, because by the time it runs
 * the credential it replaces is already spent.
 */
async function retryWrite(
  write: () => Promise<mongo.UpdateResult>,
): Promise<mongo.UpdateResult | 'failed'> {
  for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt++) {
    try {
      return await write();
    } catch {
      if (attempt < WRITE_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      }
    }
  }

  return 'failed';
}

function pause(options: StepOptions): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, options.pauseMs ?? 0));
}

function versionLabel(value: string): TokenKeyVersion | 'not encrypted' {
  if (value.startsWith('v1.')) {
    return 'v1';
  }

  if (value.startsWith('v2.')) {
    return 'v2';
  }

  return 'not encrypted';
}
