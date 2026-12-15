import { Module } from '@nestjs/common';
import { CryptoModule } from '../../../shared/crypto/crypto.module';
import { SlackAppModule } from '../../app/slack-app.module';
import { SlackWorkspaceCoreModule } from '../core/slack-workspace-core.module';
import { SlackWorkspaceWriteModule } from '../write/slack-workspace-write.module';
import { SlackWorkspaceReadService } from './slack-workspace-read.service';

@Module({
  // The app and write modules for the token renewal in readLiveWithToken: reading a usable token
  // sometimes means asking Slack for a new one and storing it.
  imports: [SlackWorkspaceCoreModule, CryptoModule, SlackAppModule, SlackWorkspaceWriteModule],
  providers: [SlackWorkspaceReadService],
  exports: [SlackWorkspaceReadService],
})
export class SlackWorkspaceReadModule {}
