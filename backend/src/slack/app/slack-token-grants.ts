const ACCESS_URL = 'https://slack.com/api/oauth.v2.access';
const EXCHANGE_URL = 'https://slack.com/api/oauth.v2.exchange';
const GRANT_TIMEOUT_MS = 15_000;

/**
 * A bot token under Slack's token rotation: good for twelve hours, and renewed with the refresh
 * token that came with it.
 *
 * Every grant hands back a new refresh token and spends the old one. Whoever receives a grant has
 * to store all three fields before doing anything else with them - a refresh token that is lost
 * after Slack has spent its predecessor leaves nothing to renew with, and that workspace has to
 * install proke again.
 */
export interface SlackTokenGrant {
  botToken: string;
  botRefreshToken: string;
  expiresAt: Date;
}

export interface SlackAppCredentials {
  clientId: string;
  clientSecret: string;
}

/** Slack said no, in its own words - `invalid_refresh_token`, `token_rotation_not_enabled`. */
export class SlackTokenGrantError extends Error {
  constructor(public readonly code: string) {
    super(`Slack refused the token grant: ${code}`);
    this.name = 'SlackTokenGrantError';
  }
}

/** The next twelve hours, for a workspace whose bot token is close to running out. */
export function refreshSlackBotToken(
  credentials: SlackAppCredentials,
  refreshToken: string,
): Promise<SlackTokenGrant> {
  return requestGrant(ACCESS_URL, {
    client_id: credentials.clientId,
    client_secret: credentials.clientSecret,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
}

/**
 * Trades a long-lived bot token for a rotating one - once per workspace, and only after token
 * rotation is switched on in the app's settings, which cannot be switched off again.
 *
 * The long-lived token keeps working until the first refresh of what this returns, and then
 * Slack retires it. That overlap is what makes the switch invisible: nothing has to stop using
 * the old token at any particular moment.
 */
export function exchangeSlackBotToken(
  credentials: SlackAppCredentials,
  longLivedToken: string,
): Promise<SlackTokenGrant> {
  return requestGrant(EXCHANGE_URL, {
    client_id: credentials.clientId,
    client_secret: credentials.clientSecret,
    token: longLivedToken,
  });
}

/**
 * The rotation half of an install's oauth.v2.access answer, when the app has rotation on.
 * Undefined fields mean a long-lived token, which is what every install got before.
 */
export function rotationOf(data: { refresh_token?: string; expires_in?: number | string }): {
  botRefreshToken?: string;
  botTokenExpiresAt?: Date;
} {
  if (!data?.refresh_token || !data?.expires_in) {
    return {};
  }

  return {
    botRefreshToken: data.refresh_token,
    botTokenExpiresAt: expiryIn(data.expires_in),
  };
}

async function requestGrant(url: string, params: Record<string, string>): Promise<SlackTokenGrant> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
    // Every poke into the workspace waits on a refresh in flight, so a Slack that hangs must
    // not hold them for the minutes Node would otherwise give it. A refresh that times out
    // leaves the current token in use, and the next read tries again.
    signal: AbortSignal.timeout(GRANT_TIMEOUT_MS),
  });

  const data = await response.json().catch(() => null);

  // Like every Slack OAuth call, a refusal is a 200 with `ok: false`.
  if (!data?.ok) {
    throw new SlackTokenGrantError(data?.error ?? `http_${response.status}`);
  }

  // All three or nothing. Storing a token without its refresh token, or the reverse, is a
  // workspace that stops working twelve hours from now with no way back short of a reinstall.
  if (!data.access_token || !data.refresh_token || !data.expires_in) {
    throw new SlackTokenGrantError('incomplete_grant');
  }

  return {
    botToken: data.access_token,
    botRefreshToken: data.refresh_token,
    expiresAt: expiryIn(data.expires_in),
  };
}

function expiryIn(seconds: number | string): Date {
  return new Date(Date.now() + Number(seconds) * 1000);
}
