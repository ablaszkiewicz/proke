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
  /** Off, a step only counts what it would do. Nothing is written and nobody is called. */
  apply: boolean;
  log: (line: string) => void;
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

  for await (const workspace of db
    .collection(WORKSPACES)
    .find(
      { revokedAt: null },
      { projection: { botToken: 1, botRefreshToken: 1, botTokenExpiresAt: 1 } },
    )) {
    count(`slack bot token ${versionLabel(workspace.botToken)}`);
    count(workspace.botRefreshToken ? 'slack workspace rotating' : 'slack workspace long-lived');

    if (workspace.botRefreshToken) {
      count(`slack refresh token ${versionLabel(workspace.botRefreshToken)}`);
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
 * A token GitHub no longer recognises is cleared, as the server would clear it on its next 401 -
 * that person was already being asked to reconnect. A row whose token changed while GitHub was
 * answering keeps its new token, and the successor of the old one is revoked rather than left
 * live and unrecorded.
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

  for (const row of rows) {
    const stored: string = row.githubAccessToken;

    if (!options.apply) {
      count('would reset');
      continue;
    }

    const response = await githubTokenRequest('PATCH', credentials, cipher.decrypt(stored));

    if (response.status === 404) {
      // GitHub does not know this token: revoked by the person, or expired. Exactly what the
      // server does on a 401, and conditional for the same reason.
      const cleared = await users.updateOne(
        { _id: row._id, githubAccessToken: stored },
        { $unset: { githubAccessToken: '' } },
      );
      count(cleared.modifiedCount ? 'already dead, cleared' : 'already dead, replaced meanwhile');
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

    if (written === 'failed') {
      // The old token is already dead and the new one could not be stored. Said loudly and by
      // id, because that person will have to sign in again and nothing else will say why.
      options.log(
        `user ${row._id}: reset, but the new token could not be stored - they must sign in again`,
      );
      count('reset but not stored');
      continue;
    }

    if (written.modifiedCount === 0) {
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

  for (const row of rows) {
    const stored: string = row.botToken;

    if (!options.apply) {
      count('would exchange');
      continue;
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
      // Reinstalled or revoked meanwhile, or the write would not go through. Either way the
      // long-lived token is untouched and still works - nothing will refresh the dropped grant,
      // so nothing retires it. Running this again exchanges whatever is there now.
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

/** GitHub's per-token endpoints for an app: PATCH resets one, DELETE revokes one. */
function githubTokenRequest(
  method: 'PATCH' | 'DELETE',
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

function versionLabel(value: string): TokenKeyVersion | 'not encrypted' {
  if (value.startsWith('v1.')) {
    return 'v1';
  }

  if (value.startsWith('v2.')) {
    return 'v2';
  }

  return 'not encrypted';
}
