import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { TokenCipherService } from '../../../shared/crypto/token-cipher.service';
import { SlackTokenGrant } from '../../app/slack-token-grants';
import { SlackWorkspaceEntity } from '../core/entities/slack-workspace.entity';

export interface SlackWorkspaceInstallDto {
  teamId: string;
  teamName: string;
  botUserId: string;
  botToken: string;
  botScopes?: string;
  /** Both or neither: present when the app has Slack's token rotation on. */
  botRefreshToken?: string;
  botTokenExpiresAt?: Date;
  installedByUserId?: string;
}

@Injectable()
export class SlackWorkspaceWriteService {
  constructor(
    @InjectModel(SlackWorkspaceEntity.name)
    private workspaceModel: Model<SlackWorkspaceEntity>,
    private readonly tokenCipher: TokenCipherService,
  ) {}

  /**
   * Upsert, because reinstalling is the normal way to fix a workspace: whoever does it last
   * owns the token. Clearing revokedAt is the point of the exercise - a reinstall after an
   * uninstall has to bring the workspace back to life.
   */
  public async install(dto: SlackWorkspaceInstallDto): Promise<void> {
    const rotating = Boolean(dto.botRefreshToken && dto.botTokenExpiresAt);

    await this.workspaceModel.updateOne(
      { teamId: dto.teamId },
      {
        $set: {
          teamName: dto.teamName,
          botUserId: dto.botUserId,
          botToken: this.tokenCipher.encrypt(dto.botToken),
          botScopes: dto.botScopes,
          installedByUserId: dto.installedByUserId,
          revokedAt: null,
          ...(rotating && {
            botRefreshToken: this.tokenCipher.encrypt(dto.botRefreshToken as string),
            botTokenExpiresAt: dto.botTokenExpiresAt,
          }),
        },
        // A long-lived token replacing a rotating one must take the refresh token with it, or
        // the next read would renew the old install over the top of the new one.
        ...(!rotating && { $unset: { botRefreshToken: '', botTokenExpiresAt: '' } }),
      },
      { upsert: true },
    );
  }

  /**
   * A renewed rotating token, stored over the one it replaces - as long as the refresh token
   * that paid for it is still the one on file.
   *
   * Compared by value, not by stored ciphertext, so a rotation re-encrypting the row in between
   * does not count as a change. If the row now holds some other refresh token, a reinstall got
   * there first and its tokens are newer than this grant: 'superseded', and nothing is written.
   * A row already holding this grant - a write that landed although its acknowledgement was lost,
   * then retried - counts as stored.
   */
  public async storeGrant(
    teamId: string,
    spentRefreshToken: string,
    grant: SlackTokenGrant,
  ): Promise<'stored' | 'superseded'> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = await this.workspaceModel
        .findOne({ teamId }, { botRefreshToken: 1 })
        .lean<Pick<SlackWorkspaceEntity, 'botRefreshToken'>>()
        .exec();
      const onFile = row?.botRefreshToken ? this.tokenCipher.decrypt(row.botRefreshToken) : '';

      if (onFile === grant.botRefreshToken) {
        return 'stored';
      }

      if (onFile !== spentRefreshToken) {
        return 'superseded';
      }

      const result = await this.workspaceModel
        .updateOne(
          { teamId, botRefreshToken: row?.botRefreshToken },
          {
            $set: {
              botToken: this.tokenCipher.encrypt(grant.botToken),
              botRefreshToken: this.tokenCipher.encrypt(grant.botRefreshToken),
              botTokenExpiresAt: grant.expiresAt,
            },
          },
        )
        .exec();

      if (result.modifiedCount > 0) {
        return 'stored';
      }
      // The ciphertext changed under the write - re-encrypted, most likely. Read it again.
    }

    throw new Error('the stored refresh token kept changing under the write');
  }

  /**
   * Slack has told us the workspace is gone - it was uninstalled, or the bot token revoked. Kept
   * rather than deleted: the links pointing at this workspace are still true statements about
   * who someone is, and the dashboard can offer a reinstall instead of pretending the connection
   * never happened.
   */
  public async markRevoked(teamId: string): Promise<void> {
    await this.workspaceModel.updateOne({ teamId }, { $set: { revokedAt: new Date() } }).exec();
  }

  /**
   * markRevoked, for a token Slack refused - but only while that is still the token on file, and
   * answering whether it was.
   *
   * Under token rotation the stored token changes every twelve hours, and a refusal of the one
   * before can arrive after the change. Writing the workspace off then would take every poke in
   * it down over a token nobody is using any more.
   */
  public async markRevokedIfStill(teamId: string, refusedToken: string): Promise<boolean> {
    const stored = await this.workspaceModel
      .findOne({ teamId, revokedAt: null }, { botToken: 1 })
      .lean<Pick<SlackWorkspaceEntity, 'botToken'>>()
      .exec();

    if (!stored?.botToken || this.tokenCipher.decrypt(stored.botToken) !== refusedToken) {
      return false;
    }

    const result = await this.workspaceModel
      .updateOne(
        { teamId, botToken: stored.botToken, revokedAt: null },
        { $set: { revokedAt: new Date() } },
      )
      .exec();

    return result.modifiedCount > 0;
  }

  /**
   * Forgets who installed proke into a workspace, without touching the install itself.
   *
   * Used when that person deletes their account. The workspace belongs to everyone still using
   * it - uninstalling it because one member left would take their colleagues' notifications down
   * with them - but the row must stop pointing at a user who no longer exists.
   */
  public async clearInstalledBy(userId: string): Promise<void> {
    await this.workspaceModel
      .updateMany({ installedByUserId: userId }, { $unset: { installedByUserId: '' } })
      .exec();
  }
}
