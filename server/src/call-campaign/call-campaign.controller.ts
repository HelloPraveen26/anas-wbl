import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  UseGuards,
  Request,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiTags, ApiOperation, ApiBearerAuth, ApiConsumes, ApiBody } from "@nestjs/swagger";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { CallCampaignService } from "./services/call-campaign.service";

@ApiTags("call-campaigns")
@Controller("call-campaigns")
@UseGuards(JwtAuthGuard)
@ApiBearerAuth("JWT-auth")
export class CallCampaignController {
  constructor(private readonly campaignService: CallCampaignService) {}

  @Post("upload")
  @ApiConsumes("multipart/form-data")
  @ApiOperation({ summary: "Upload CSV/Excel of contacts for call campaign" })
  @UseInterceptors(FileInterceptor("file"))
  async uploadCampaign(
    @Request() req,
    @UploadedFile() file: Express.Multer.File,
    @Body("assistantId") assistantId: string,
    @Body("maxRetries") maxRetries: string,
    @Body("sessionName") sessionName?: string,
    @Body("schedulerStartDate") schedulerStartDate?: string,
    @Body("schedulerEndDate") schedulerEndDate?: string,
  ) {
    if (!file) {
      throw new BadRequestException("No file uploaded.");
    }
    if (!assistantId) {
      throw new BadRequestException("assistantId is required.");
    }

    const retriesVal = parseInt(maxRetries, 10) || 0;

    return this.campaignService.uploadCampaign(
      file,
      {
        assistantId,
        maxRetries: retriesVal,
        sessionName,
        schedulerStartDate,
        schedulerEndDate,
      },
      req.user.id,
    );
  }

  @Post("run")
  @ApiOperation({ summary: "Start or resume a campaign session batch" })
  async runCampaign(@Request() req, @Body("sessionId") sessionId: string) {
    if (!sessionId) {
      throw new BadRequestException("sessionId is required.");
    }
    return this.campaignService.runCampaign(sessionId, req.user.id);
  }

  @Get("sessions")
  @ApiOperation({ summary: "Get aggregated campaign sessions for the user" })
  async getSessions(@Request() req) {
    return this.campaignService.getSessions(req.user.id);
  }

  @Get("sessions/:sessionId/entries")
  @ApiOperation({ summary: "Get individual targets inside a campaign session batch" })
  async getSessionEntries(@Request() req, @Param("sessionId") sessionId: string) {
    return this.campaignService.getSessionEntries(sessionId, req.user.id);
  }

  @Post("pause")
  @ApiOperation({ summary: "Pause the user's isolated campaign worker queue" })
  async pauseQueue(@Request() req) {
    return this.campaignService.pauseQueue(req.user.id);
  }

  @Post("resume")
  @ApiOperation({ summary: "Resume the user's isolated campaign worker queue" })
  async resumeQueue(@Request() req) {
    return this.campaignService.resumeQueue(req.user.id);
  }

  @Post("sessions/:sessionId/retrigger")
  @ApiOperation({ summary: "Reset failed calls in a session and immediately re-enqueue them" })
  async retriggerSession(@Request() req, @Param("sessionId") sessionId: string) {
    return this.campaignService.retriggerSession(sessionId, req.user.id);
  }

  @Post("entries/:id/retry")
  @ApiOperation({ summary: "Manually retry a single failed campaign dial target" })
  async retryEntry(@Request() req, @Param("id") id: string) {
    return this.campaignService.retryEntry(id, req.user.id);
  }

  @Post("entries/:id/hangup")
  @ApiOperation({ summary: "Manually trigger hangup of an active LiveKit room for a campaign target" })
  async killActiveCall(@Request() req, @Param("id") id: string) {
    return this.campaignService.killActiveCall(id, req.user.id);
  }

  @Delete("sessions/:sessionId")
  @ApiOperation({ summary: "Delete an entire campaign session batch and its targets" })
  async deleteSession(@Request() req, @Param("sessionId") sessionId: string) {
    return this.campaignService.deleteSession(sessionId, req.user.id);
  }

  @Delete("entries/:id")
  @ApiOperation({ summary: "Delete a single campaign target entry" })
  async deleteEntry(@Request() req, @Param("id") id: string) {
    return this.campaignService.deleteEntry(id, req.user.id);
  }
}
