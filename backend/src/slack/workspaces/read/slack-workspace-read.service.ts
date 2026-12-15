import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { TokenCipherService } from '../../../shared/crypto/token-cipher.service';
import { SlackOAuthService } from '../../app/slack-oauth.service';
import { SlackWorkspaceEntity } from '../core/entities/slack-workspace.entity';
import {
  SlackWorkspaceNormalized,
  SlackWorkspaceWithToken,
} from '../core/entities/slack-workspace.interface';
import { SlackWorkspaceSerializer } from '../core/entities/slack-workspace.serializer';
import { SlackWorkspaceWriteService } from '../write/slack-workspace-write.service';

/**
 * How long before a rotating token runs out that it is renewed. Generous, because a refresh that
 * fails leaves the current token in use, and the margin is how many more chances there are
 * before Slack starts answering `token_expired`.
 */
const REFRESH_MARGIN_MS = 30 * 60_000;

/** Writing a grant is retried this many times: Slack has spent the refresh token by then. */
const STORE_ATTEMPTS = 3;

@Injectable()
export class SlackWorkspaceReadService {
  private readonly logger = new Logger(SlackWorkspaceReadService.name);

  /**
   * Refreshes under way, by workspace. A burst of pokes into one workspace near expiry would
   * otherwise each spend the refresh token, and every refresh after the first would be refused -
   * or worse, succeed and leave the stored token one Slack has already replaced.
   */
  private readonly refreshing = new Map<string, Promise<void>>();

  constructor(
    @InjectModel(SlackWorkspaceEntity.name)
    private workspaceModel: Model<SlackWorkspaceEntity>,
    private readonly tokenCipher: TokenCipherService,
    private readonly oauthService: SlackOAuthService,
    private readonly workspaceWriteService: SlackWorkspaceWriteService,
  ) {}

  public async readByTeamId(teamId: string): Promise<SlackWorkspaceNormalized | null> {
    const workspace = await this.workspaceModel
      .findOne({ teamId })
      .lean<SlackWorkspaceEntity>()
      .exec();

    return workspace ? SlackWorkspaceSerializer.normalize(workspace) : null;
  }

  /**
   * The only way to a usable bot token. Revoked workspaces are excluded here rather than at
   * every call site: a token Slack has already told us is dead is not worth trying.
   *
   * Usable includes current. A workspace on Slack's token rotation holds a token that lasts
   * twelve hours, and one that is close to running out is renewed here, before it is handed
   * over - so every caller keeps reading a token and posting with it, and none of them has to
   * know rotation exists.
   */
  public async readLiveWithToken(teamId: string): Promise<SlackWorkspaceWithToken | null> {
    let workspace = await this.readLive(teamId);

    if (workspace && isDueForRefresh(workspace)) {
      await this.refreshOnce(workspace);
      workspace = await this.readLive(teamId);
    }

    if (!workspace) {
      return null;
    }

    return SlackWorkspaceSerializer.normalizeWithToken(workspace, (value) =>
      this.tokenCipher.decrypt(value),
    );
  }

  private readLive(teamId: string): Promise<SlackWorkspaceEntity | null> {
    return this.workspaceModel
      .findOne({ teamId, revokedAt: null })
      .lean<SlackWorkspaceEntity>()
      .exec();
  }

  private refreshOnce(workspace: SlackWorkspaceEntity): Promise<void> {
    const inFlight = this.refreshing.get(workspace.teamId);

    if (inFlight) {
      return inFlight;
    }

    const refresh = this.refresh(workspace).finally(() => {
      this.refreshing.delete(workspace.teamId);
    });

    this.refreshing.set(workspace.teamId, refresh);

    return refresh;
  }

  /**
   * Never throws. A refresh that fails leaves the current token on the row, which is still good
   * until it expires - the margin above is what makes that true - and the next read tries again.
   */
  private async refresh(workspace: SlackWorkspaceEntity): Promise<void> {
    let grant: Awaited<ReturnType<SlackOAuthService['refreshBotToken']>>;

    try {
      grant = await this.oauthService.refreshBotToken(
        this.tokenCipher.decrypt(workspace.botRefreshToken as string),
      );
    } catch (error) {
      this.logger.warn(
        `Could not renew the Slack token for ${workspace.teamId} (${error}); ` +
          `using the current one until ${workspace.botTokenExpiresAt?.toISOString()}`,
      );
      return;
    }

    for (let attempt = 1; attempt <= STORE_ATTEMPTS; attempt++) {
      try {
        await this.workspaceWriteService.storeGrant(workspace.teamId, grant);
        return;
      } catch (error) {
        if (attempt === STORE_ATTEMPTS) {
          // The one failure here nothing will repair: Slack spent the old refresh token to issue
          // this grant, and the grant is about to be dropped. Loud, because the fix is a person
          // reinstalling proke into that workspace.
          this.logger.error(
            `Renewed the Slack token for ${workspace.teamId} but could not store it (${error}). ` +
              'The workspace will stop working when its current token expires; reinstall proke there.',
          );
        }
      }
    }
  }
}

function isDueForRefresh(workspace: SlackWorkspaceEntity): boolean {
  return Boolean(
    workspace.botRefreshToken &&
    workspace.botTokenExpiresAt &&
    workspace.botTokenExpiresAt.getTime() - Date.now() < REFRESH_MARGIN_MS,
  );
}
