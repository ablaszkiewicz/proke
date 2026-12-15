import { TokenCipherService } from '../../src/shared/crypto/token-cipher.service';

/**
 * The two-key cipher the encryption key is rotated through: reads both versions, writes the
 * newest one it has a key for.
 *
 * The keys are read on every call, so each test sets the environment it describes and a fresh
 * service sees exactly that.
 */
describe('TokenCipherService', () => {
  const OLD_KEY = 'old-encryption-key';
  const NEW_KEY = 'new-encryption-key';

  const original = {
    v1: process.env.TOKEN_ENCRYPTION_KEY,
    v2: process.env.TOKEN_ENCRYPTION_KEY_V2,
  };

  const keys = (v1: string | undefined, v2: string | undefined) => {
    setEnv('TOKEN_ENCRYPTION_KEY', v1);
    setEnv('TOKEN_ENCRYPTION_KEY_V2', v2);
  };

  afterEach(() => {
    keys(original.v1, original.v2);
  });

  it('writes v1 and reads it back while only the old key is set', () => {
    // given
    keys(OLD_KEY, undefined);
    const cipher = new TokenCipherService();

    // when
    const stored = cipher.encrypt('xoxb-secret');

    // then
    expect(stored).toMatch(/^v1\./);
    expect(cipher.decrypt(stored)).toEqual('xoxb-secret');
    expect(cipher.isStale(stored)).toBe(false);
  });

  it('writes v2 once the new key is set, and still reads what v1 wrote', () => {
    // given - a token stored before the new key existed
    keys(OLD_KEY, undefined);
    const before = new TokenCipherService().encrypt('gho_before');

    // when - the deploy that brings the new key
    keys(OLD_KEY, NEW_KEY);
    const cipher = new TokenCipherService();
    const after = cipher.encrypt('gho_after');

    // then
    expect(after).toMatch(/^v2\./);
    expect(cipher.decrypt(after)).toEqual('gho_after');
    expect(cipher.decrypt(before)).toEqual('gho_before');
    expect(cipher.isStale(before)).toBe(true);
    expect(cipher.isStale(after)).toBe(false);
  });

  it('really uses the new key for v2, not the old one', () => {
    // given - a v2 value, relabelled v1 so it is opened with whatever TOKEN_ENCRYPTION_KEY is
    keys(OLD_KEY, NEW_KEY);
    const relabelled = `v1.${new TokenCipherService().encrypt('gho_after').slice(3)}`;

    // then - the old key cannot open it, and the new one can
    keys(OLD_KEY, undefined);
    expect(() => new TokenCipherService().decrypt(relabelled)).toThrow();

    keys(NEW_KEY, undefined);
    expect(new TokenCipherService().decrypt(relabelled)).toEqual('gho_after');
  });

  it('names the setting that is missing when a value outlives its key', () => {
    // given - written under v2, read by a server that has only the old key
    keys(OLD_KEY, NEW_KEY);
    const stored = new TokenCipherService().encrypt('gho_after');
    keys(OLD_KEY, undefined);

    // when / then
    expect(() => new TokenCipherService().decrypt(stored)).toThrow(
      'A stored token is encrypted under v2, but TOKEN_ENCRYPTION_KEY_V2 is not set',
    );
  });

  it('ignores a new key that is the old key over again', () => {
    // given - a copy-paste slip, which would rotate nothing while looking finished
    keys(OLD_KEY, OLD_KEY);
    const cipher = new TokenCipherService();

    // when
    const stored = cipher.encrypt('gho_token');

    // then
    expect(cipher.writeVersion()).toEqual('v1');
    expect(stored).toMatch(/^v1\./);
  });

  it('still reads v2 when the old key is set to the new one, so no slip strands a token', () => {
    // given - v2 values on file, then TOKEN_ENCRYPTION_KEY overwritten with the new key
    keys(OLD_KEY, NEW_KEY);
    const stored = new TokenCipherService().encrypt('gho_after');
    keys(NEW_KEY, NEW_KEY);
    const cipher = new TokenCipherService();

    // then - writes fall back to v1, and what is on file opens as before
    expect(cipher.decrypt(stored)).toEqual('gho_after');
    expect(cipher.writeVersion()).toEqual('v1');
  });

  it('passes through a value that was never encrypted, and calls it stale', () => {
    // given
    keys(OLD_KEY, NEW_KEY);
    const cipher = new TokenCipherService();

    // then
    expect(cipher.decrypt('xoxb-plain')).toEqual('xoxb-plain');
    expect(cipher.isStale('xoxb-plain')).toBe(true);
    expect(cipher.isStale('')).toBe(false);
  });
});

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}
