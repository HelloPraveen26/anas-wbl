import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { WebhooksController } from "./webhooks.controller";
import { CallLogsModule } from "../call-logs/call-logs.module";
import { ChatLogsModule } from "../chat-logs/chat-logs.module";
import { UsersModule } from "../users/users.module";
import { ConfigModule } from "@nestjs/config";
import { CallCampaign } from "../call-campaign/entities/call-campaign.entity";
import { CallCampaignModule } from "../call-campaign/call-campaign.module";

@Module({
  imports: [
    TypeOrmModule.forFeature([CallCampaign]),
    CallLogsModule,
    ChatLogsModule,
    UsersModule,
    ConfigModule,
    CallCampaignModule,
  ],
  controllers: [WebhooksController],
})
export class WebhooksModule {}
