import { Injectable, Logger } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { getEnvConfig } from '../configs/env-configs';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;

/**
 * The key versions a stored value can carry, oldest first.
 *
 * Every ciphertext is stamped with the version of the key that wrote it, which is what lets the
 * key be replaced with no moment where stored tokens cannot be read: while both keys are set,
 * `v1.` values are read with the old one and every write goes out as `v2.` under the new one.
 * Anything without a stamp is read back as plaintext.
 */
export type TokenKeyVersion = 'v1' | 'v2';

const VERSIONS: readonly TokenKeyVersion[] = ['v1', 'v2'];

/** Where each version's key comes from, for the error that names the missing one. */
const KEY_SOURCE: Record<TokenKeyVersion, string> = {
  v1: 'TOKEN_ENCRYPTION_KEY',
  v2: 'TOKEN_ENCRYPTION_KEY_V2',
};

/**
 * Encrypts the third-party tokens we have to keep - Slack bot tokens and GitHub user tokens.
 * Authenticated (GCM), so a tampered row fails to decrypt rather than yielding a token that is
 * subtly wrong.
 *
 * Deliberately tolerant on the way in: a value with no version prefix is returned untouched,
 * which is what made turning this on for an existing collection a no-op rather than a
 * migration.
 */
@Injectable()
export class TokenCipherService {
  private readonly logger = new Logger(TokenCipherService.name);
  private warnedDevelopmentKey = false;
  private warnedUnusableV2 = false;

  public encrypt(plaintext: string): string {
    if (!plaintext) {
      return plaintext;
    }

    const version = this.writeVersion();
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.key(version), iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);

    return [
      version,
      iv.toString('base64'),
      cipher.getAuthTag().toString('base64'),
      ciphertext.toString('base64'),
    ].join('.');
  }

  public decrypt(value: string): string {
    const version = versionOf(value);

    if (!version) {
      return value;
    }

    const [, iv, tag, ciphertext] = value.split('.');
    const decipher = createDecipheriv(ALGORITHM, this.key(version), Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));

    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  }

  /**
   * The version new values go out under: v2 once its key is set, v1 until then.
   *
   * Which is what lets the code that reads both ship before the key exists. Deployed without
   * TOKEN_ENCRYPTION_KEY_V2, nothing changes; the next deploy that has it starts writing v2.
   *
   * A second key that is the first one over again would stamp v2 on values the old key can
   * still open, and the rotation would look finished with nothing changed - so writes stay on
   * v1 then, with an error in the log. Writes only: reads always use the key their stamp names,
   * so setting the two keys equal at any point never makes a stored value unreadable.
   */
  public writeVersion(): TokenKeyVersion {
    const { tokenEncryptionKey, tokenEncryptionKeyV2 } = getEnvConfig().crypto;

    if (!tokenEncryptionKeyV2) {
      return 'v1';
    }

    if (tokenEncryptionKeyV2 === tokenEncryptionKey) {
      if (!this.warnedUnusableV2) {
        this.warnedUnusableV2 = true;
        this.logger.error(
          'TOKEN_ENCRYPTION_KEY_V2 is the same as TOKEN_ENCRYPTION_KEY, so it would rotate ' +
            'nothing. Tokens are still written under v1.',
        );
      }

      return 'v1';
    }

    return 'v2';
  }

  /**
   * Whether a stored value is due to be written again: it predates the key writes use now, or
   * was never encrypted at all. Empty is not stale - there is nothing there to protect.
   */
  public isStale(value: string | undefined | null): boolean {
    return Boolean(value) && versionOf(value as string) !== this.writeVersion();
  }

  private configuredKey(version: TokenKeyVersion): string {
    const { tokenEncryptionKey, tokenEncryptionKeyV2 } = getEnvConfig().crypto;

    return version === 'v1' ? tokenEncryptionKey : tokenEncryptionKeyV2;
  }

  /**
   * Hashed rather than used raw, so the configured secret can be any length or shape and still
   * produce the 32 bytes AES-256 needs.
   */
  private key(version: TokenKeyVersion): Buffer {
    const configured = this.configuredKey(version);

    if (!configured) {
      // Only reachable for a value written under a key that has since been taken away. Said
      // plainly, because the alternative is GCM's "unable to authenticate data", which reads
      // like a corrupt row rather than a missing setting.
      throw new Error(
        `A stored token is encrypted under ${version}, but ${KEY_SOURCE[version]} is not set`,
      );
    }

    if (configured.startsWith('local-development') && !this.warnedDevelopmentKey) {
      this.warnedDevelopmentKey = true;
      this.logger.warn(
        'TOKEN_ENCRYPTION_KEY is unset - Slack bot tokens and GitHub user tokens are ' +
          'being encrypted with a key that is in the source. Set it before storing anyone ' +
          'else’s credentials. Production refuses to start without it; see assertProductionEnv.',
      );
    }

    return createHash('sha256').update(configured).digest();
  }
}

function versionOf(value: string): TokenKeyVersion | undefined {
  return value ? VERSIONS.find((version) => value.startsWith(`${version}.`)) : undefined;
}
