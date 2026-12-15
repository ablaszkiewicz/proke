import { createConnection } from 'mongoose';
import { getEnvConfig } from '../shared/configs/env-configs';
import { TokenCipherService } from '../shared/crypto/token-cipher.service';
import { Tally, exchangeSlackTokens, reencrypt, resetGithubTokens, status } from './rotation';

/**
 * The credential rotation's one-off steps, run inside the backend container:
 *
 *   docker exec proke-backend node dist/rotation/main.js <step> [--apply]
 *
 * Steps, in the order the rotation uses them:
 *   status          which key each stored token is under; reads only
 *   github-tokens   resets every stored GitHub user token through GitHub
 *   slack-exchange  trades long-lived Slack bot tokens for rotating ones
 *   reencrypt       writes any token still under the old key again under the new one
 *
 * Without --apply a step writes nothing and only reports what it would do; github-tokens
 * still asks GitHub to check each token, which changes nothing there either. Every step is safe
 * to run again.
 *
 * Inside the container, not on a laptop or a CI runner, because that is the one place the keys
 * and client secrets already are - nothing has to be copied anywhere for this to run.
 */
const STEPS = ['status', 'github-tokens', 'slack-exchange', 'reencrypt'] as const;
type Step = (typeof STEPS)[number];

async function main(): Promise<void> {
  const [step, ...flags] = process.argv.slice(2);

  if (!STEPS.includes(step as Step)) {
    throw new Error(`Name a step: ${STEPS.join(', ')}`);
  }

  const apply = flags.includes('--apply');
  const config = getEnvConfig();
  const cipher = new TokenCipherService();
  const options = { apply, log: (line: string) => console.log(line), pauseMs: 250 };

  const connection = await createConnection(config.mongo.url, {
    serverSelectionTimeoutMS: 10_000,
  })
    .asPromise()
    .catch((error: unknown) => {
      throw new Error(`Could not connect to MONGO_URL (${(error as Error)?.name ?? 'unknown'})`);
    });

  try {
    const db = connection.db;

    if (!db) {
      throw new Error('Connected to MONGO_URL, but the driver handed back no database');
    }

    let tally: Tally;

    switch (step as Step) {
      case 'status':
        tally = await status(db, cipher);
        break;
      case 'github-tokens':
        tally = await resetGithubTokens(db, cipher, config.githubApp, options);
        break;
      case 'slack-exchange':
        tally = await exchangeSlackTokens(db, cipher, config.slack, options);
        break;
      case 'reencrypt':
        tally = await reencrypt(db, cipher, options);
        break;
    }

    if (!apply && step !== 'status') {
      console.log('Dry run - nothing written. Add --apply to do it.');
    }

    const lines = Object.entries(tally).sort(([a], [b]) => a.localeCompare(b));
    console.log(
      lines.length ? lines.map(([key, n]) => `${key}: ${n}`).join('\n') : 'Nothing to do',
    );
  } finally {
    await connection.close();
  }
}

main().catch((error: unknown) => {
  console.error(`Stopped: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
