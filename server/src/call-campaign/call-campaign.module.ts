import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { JwtModule } from "@nestjs/jwt";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { CallCampaign } from "./entities/call-campaign.entity";
import { User } from "../users/entities/user.entity";
import { Assistant } from "../assistant/entities/assistant.entity";
import { CallCampaignController } from "./call-campaign.controller";
import { CallCampaignService } from "./services/call-campaign.service";
import { MakeCallCampaignService } from "./services/make-call-campaign.service";
import { PhoneModule } from "../phone/phone.module";

@Module({
  imports: [
    TypeOrmModule.forFeature([CallCampaign, User, Assistant]),
    PhoneModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        secret: configService.get<string>("JWT_SECRET"),
        signOptions: { expiresIn: "7d" },
      }),
    }),
  ],
  controllers: [CallCampaignController],
  providers: [CallCampaignService, MakeCallCampaignService],
  exports: [CallCampaignService, MakeCallCampaignService],
})
export class CallCampaignModule {}

