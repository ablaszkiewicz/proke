import { assertProductionEnv, getEnvConfig } from '../../src/shared/configs/env-configs';

/**
 * What production needs to start, around the token encryption key: since the December 2026
 * rotation that is TOKEN_ENCRYPTION_KEY_V2, and the v1 key is neither needed nor passed.
 */
describe('Production environment', () => {
  const COMPLETE: Record<string, string> = {
    NODE_ENV: 'production',
    MONGO_URL: 'mongodb://localhost/proke',
    APP_URL: 'https://proke.test',
    AUTH_JWT_SECRET: 'a-real-jwt-secret',
    STATE_SIGNING_SECRET: 'a-real-state-secret',
    TOKEN_ENCRYPTION_KEY_V2: 'a-real-encryption-key',
    GH_APP_ID: '12345',
    GH_APP_SLUG: 'proke',
    GH_APP_CLIENT_ID: 'Iv1.proke',
    GH_APP_CLIENT_SECRET: 'github-client-secret',
    GH_APP_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\\nkey\\n-----END RSA PRIVATE KEY-----',
    GH_APP_WEBHOOK_SECRET: 'webhook-secret',
  };

  const TOUCHED = [
    ...Object.keys(COMPLETE),
    'TOKEN_ENCRYPTION_KEY',
    'SLACK_TOKEN_ENCRYPTION_KEY',
    'SLACK_CLIENT_ID',
    'SLACK_CLIENT_SECRET',
    'SLACK_REDIRECT_URI',
  ];

  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = Object.fromEntries(TOUCHED.map((name) => [name, process.env[name]]));
    for (const name of TOUCHED) {
      delete process.env[name];
    }
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  const environment = (overrides: Record<string, string | undefined> = {}) => {
    for (const [name, value] of Object.entries({ ...COMPLETE, ...overrides })) {
      if (value !== undefined) {
        process.env[name] = value;
      }
    }
  };

  it('starts with the v2 key alone - the v1 key is not needed', () => {
    // given
    environment();

    // then
    expect(() => assertProductionEnv()).not.toThrow();
  });

  it('refuses to start without the v2 key, even with the v1 key set', () => {
    // given - the state of every deploy before the rotation
    environment({ TOKEN_ENCRYPTION_KEY_V2: undefined, TOKEN_ENCRYPTION_KEY: 'the-old-key' });

    // then
    expect(() => assertProductionEnv()).toThrow('TOKEN_ENCRYPTION_KEY_V2 is not set');
  });

  it('refuses the development default as the v2 key', () => {
    // given
    environment({ TOKEN_ENCRYPTION_KEY_V2: 'local-development-encryption-key' });

    // then
    expect(() => assertProductionEnv()).toThrow(
      'TOKEN_ENCRYPTION_KEY_V2 is still the development default',
    );
  });

  it('no longer reads the key from its old Slack-shaped name', () => {
    // given
    process.env.SLACK_TOKEN_ENCRYPTION_KEY = 'the-old-slack-key';

    // then
    expect(getEnvConfig().crypto.tokenEncryptionKey).not.toEqual('the-old-slack-key');
  });
});
