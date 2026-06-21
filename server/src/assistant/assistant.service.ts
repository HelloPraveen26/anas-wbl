import {
  Injectable,
  NotFoundException,
  BadRequestException,
  HttpException,
  HttpStatus,
  Logger,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { ConfigService } from "@nestjs/config";
import { AccessToken, RoomServiceClient } from "livekit-server-sdk";
import { Cron } from "@nestjs/schedule";
import axios from "axios";
import * as path from "path";
import { Assistant } from "./entities/assistant.entity";
import {
  CreateAssistantDto,
  UpdateAssistantDto,
  AssistantResponseDto,
  ConnectionDetailsResponseDto,
} from "./dto";
import { LlmModel } from "../llm/entities/llm-model.entity";
import { TranscriberModel } from "../transcriber/entities/transcriber-model.entity";
import { SynthesizerModel } from "../synthesizer/entities/synthesizer-model.entity";
import { RealtimeModel } from "../realtime/entities/realtime-model.entity";
import { FileStorageService } from "../file-storage/file-storage.service";
import { UsersService } from "../users/users.service";
import { CallLogsService } from "../call-logs/call-logs.service";

@Injectable()
export class AssistantService {
  private roomService: RoomServiceClient;

  constructor(
    @InjectRepository(Assistant)
    private assistantRepository: Repository<Assistant>,
    @InjectRepository(LlmModel)
    private llmModelRepository: Repository<LlmModel>,
    @InjectRepository(TranscriberModel)
    private transcriberModelRepository: Repository<TranscriberModel>,
    @InjectRepository(SynthesizerModel)
    private synthesizerModelRepository: Repository<SynthesizerModel>,
    @InjectRepository(RealtimeModel)
    private realtimeModelRepository: Repository<RealtimeModel>,
    private configService: ConfigService,
    private fileStorageService: FileStorageService,
    private usersService: UsersService,
    private callLogsService: CallLogsService,
  ) {
    const livekitUrl = this.configService.get<string>("LIVEKIT_URL");
    const livekitKey = this.configService.get<string>("LIVEKIT_API_KEY");
    const livekitSecret = this.configService.get<string>("LIVEKIT_API_SECRET");

    if (livekitUrl && livekitKey && livekitSecret) {
      this.roomService = new RoomServiceClient(livekitUrl, livekitKey, livekitSecret);
    }
  }

  async findAll(userId: string): Promise<AssistantResponseDto[]> {
    const assistants = await this.assistantRepository.find({
      where: { user: { id: userId }, isActive: true },
      relations: [
        "llmModel",
        "llmModel.llmProvider",
        "transcriberModel",
        "transcriberModel.transcriberProvider",
        "synthesizerModel",
        "synthesizerModel.synthesizerProvider",
        "realtimeModel",
        "realtimeModel.realtimeProvider",
      ],
      order: { createdAt: "DESC" },
    });

    return assistants.map((assistant) => new AssistantResponseDto(assistant));
  }

  async findOne(id: string, userId: string): Promise<AssistantResponseDto> {
    const assistant = await this.assistantRepository.findOne({
      where: { id, user: { id: userId }, isActive: true },
      relations: [
        "llmModel",
        "llmModel.llmProvider",
        "transcriberModel",
        "transcriberModel.transcriberProvider",
        "synthesizerModel",
        "synthesizerModel.synthesizerProvider",
        "realtimeModel",
        "realtimeModel.realtimeProvider",
        "files",
      ],
    });

    if (!assistant) {
      throw new NotFoundException("Assistant not found");
    }

    return new AssistantResponseDto(assistant);
  }

  async create(
    userId: string,
    createAssistantDto: CreateAssistantDto,
  ): Promise<AssistantResponseDto> {
    // Validate that the referenced models exist and are active
    await this.validateReferences(createAssistantDto);

    const assistant = this.assistantRepository.create({
      ...createAssistantDto,
      user: { id: userId },
      isActive: createAssistantDto.isActive ?? true,
    });

    const savedAssistant = await this.assistantRepository.save(assistant);

    // Fetch the complete assistant with relations
    return this.findOne(savedAssistant.id, userId);
  }

  async update(
    id: string,
    userId: string,
    updateAssistantDto: UpdateAssistantDto,
  ): Promise<AssistantResponseDto> {
    const assistant = await this.assistantRepository.findOne({
      where: { id, user: { id: userId }, isActive: true },
    });

    if (!assistant) {
      throw new NotFoundException("Assistant not found");
    }

    // Validate references if they're being updated
    if (
      updateAssistantDto.llmModelId ||
      updateAssistantDto.transcriberModelId ||
      updateAssistantDto.synthesizerModelId ||
      updateAssistantDto.realtimeModelId
    ) {
      const validationDto = {
        llmModelId: updateAssistantDto.llmModelId || assistant.llmModelId,
        transcriberModelId:
          updateAssistantDto.transcriberModelId || assistant.transcriberModelId,
        synthesizerModelId:
          updateAssistantDto.synthesizerModelId || assistant.synthesizerModelId,
        realtimeModelId:
          updateAssistantDto.realtimeModelId || assistant.realtimeModelId,
      };
      await this.validateReferences(validationDto);
    }

    // Update the assistant
    await this.assistantRepository.update(id, updateAssistantDto);

    // Return updated assistant with relations
    return this.findOne(id, userId);
  }

  async remove(id: string, userId: string): Promise<void> {
    const assistant = await this.assistantRepository.findOne({
      where: { id, user: { id: userId }, isActive: true },
    });

    if (!assistant) {
      throw new NotFoundException("Assistant not found");
    }

    // Delete all associated files
    await this.fileStorageService.deleteFilesByAssistantId(id);

    // Soft delete by setting isActive to false
    await this.assistantRepository.update(id, { isActive: false });
  }

  async createDefaultAssistant(
    userId: string,
    customName?: string,
  ): Promise<AssistantResponseDto> {
    // Get the first available models for default assistant
    const llmModel = await this.llmModelRepository.findOne({
      where: { isActive: true },
      relations: ["llmProvider"],
    });

    const transcriberModel = await this.transcriberModelRepository.findOne({
      where: { isActive: true },
      relations: ["transcriberProvider"],
    });

    const synthesizerModel = await this.synthesizerModelRepository.findOne({
      where: { isActive: true },
      relations: ["synthesizerProvider"],
    });

    if (!llmModel || !transcriberModel || !synthesizerModel) {
      throw new BadRequestException(
        "Required models not available for default assistant creation",
      );
    }

    const defaultAssistantDto: CreateAssistantDto = {
      name: customName || "Default Assistant",
      firstMessage: "Hello! How can I help you today?",
      systemPrompt:
        "You are a helpful AI assistant. Be friendly, concise, and helpful in your responses.",
      llmModelId: llmModel.id,
      transcriberModelId: transcriberModel.id,
      synthesizerModelId: synthesizerModel.id,
      isActive: true,
    };

    return this.create(userId, defaultAssistantDto);
  }

  private async validateReferences(dto: {
    llmModelId: string;
    transcriberModelId: string;
    synthesizerModelId: string;
    realtimeModelId?: string;
  }): Promise<void> {
    // Validate LLM Model
    const llmModel = await this.llmModelRepository.findOne({
      where: { id: dto.llmModelId, isActive: true },
    });
    if (!llmModel) {
      throw new BadRequestException("Invalid LLM model ID");
    }

    // Validate Transcriber Model
    const transcriberModel = await this.transcriberModelRepository.findOne({
      where: { id: dto.transcriberModelId, isActive: true },
    });
    if (!transcriberModel) {
      throw new BadRequestException("Invalid transcriber model ID");
    }

    // Validate Synthesizer Model
    const synthesizerModel = await this.synthesizerModelRepository.findOne({
      where: { id: dto.synthesizerModelId, isActive: true },
    });
    if (!synthesizerModel) {
      throw new BadRequestException("Invalid synthesizer model ID");
    }

    // Validate Realtime Model (optional)
    if (dto.realtimeModelId) {
      const realtimeModel = await this.realtimeModelRepository.findOne({
        where: { id: dto.realtimeModelId, isActive: true },
      });
      if (!realtimeModel) {
        throw new BadRequestException("Invalid realtime model ID");
      }
    }
  }

  async getConnectionDetails(): Promise<ConnectionDetailsResponseDto> {
    const LIVEKIT_API_KEY = this.configService.get<string>("LIVEKIT_API_KEY");
    const LIVEKIT_API_SECRET =
      this.configService.get<string>("LIVEKIT_API_SECRET");
    const LIVEKIT_URL = this.configService.get<string>("LIVEKIT_URL");

    if (!LIVEKIT_API_KEY || !LIVEKIT_API_SECRET || !LIVEKIT_URL) {
      throw new BadRequestException("LiveKit configuration is missing");
    }

    // Generate participant details
    const participantName = "user";
    const participantIdentity = `voice_assistant_user_${Math.floor(Math.random() * 10000)}`;
    const roomName = `voice_assistant_room_${Math.floor(Math.random() * 10000)}`;

    // Create participant token
    const participantToken = await this.createParticipantToken(
      { identity: participantIdentity, name: participantName },
      roomName,
      LIVEKIT_API_KEY,
      LIVEKIT_API_SECRET,
    );

    // Return connection details
    return {
      serverUrl: LIVEKIT_URL,
      roomName,
      participantToken,
      participantName,
    };
  }

  private async createParticipantToken(
    userInfo: { identity: string; name: string },
    roomName: string,
    apiKey: string,
    apiSecret: string,
  ): Promise<string> {
    const at = new AccessToken(apiKey, apiSecret, {
      ...userInfo,
      ttl: "15m",
    });

    const grant = {
      room: roomName,
      roomJoin: true,
      canPublish: true,
      canPublishData: true,
      canSubscribe: true,
    };

    at.addGrant(grant);
    return await at.toJwt();
  }

  async getWebCallConnectionDetails(
    assistantId: string,
    userId: string,
  ): Promise<{
    serverUrl: string;
    participantToken: string;
    roomName: string;
    callLogId?: string;
  }> {
    const logger = new Logger("AssistantService");
    const dispatcherUrl =
      this.configService.get<string>("CALL_DISPATCHER_URL") ||
      "http://localhost:8003";

    // Pre-requisite: Check if user has sufficient credits to call
    const user = await this.usersService.findById(userId);
    if (Number(user.credits) <= 0) {
      throw new BadRequestException(
        "Insufficient credits to start a web call. Please recharge your account.",
      );
    }

    // Load assistant with all relations
    const assistant = await this.assistantRepository.findOne({
      where: { id: assistantId, user: { id: userId }, isActive: true },
      relations: [
        "llmModel",
        "llmModel.llmProvider",
        "transcriberModel",
        "transcriberModel.transcriberProvider",
        "synthesizerModel",
        "synthesizerModel.synthesizerProvider",
        "realtimeModel",
        "realtimeModel.realtimeProvider",
        "files",
      ],
    });

    if (!assistant) {
      throw new NotFoundException("Assistant not found");
    }

    // Build payload matching what the agent expects
    const payload: Record<string, any> = {
      user_id: userId,
      assistant_id: assistantId,
      instructions: assistant.systemPrompt || undefined,
      first_message: assistant.firstMessage || undefined,
    };

    // Realtime provider
    if (assistant.realtimeModel?.realtimeProvider) {
      payload.realtime_provider_name =
        assistant.realtimeModel.realtimeProvider.name;
      payload.realtime_model_config = {
        ...assistant.realtimeConfig,
        model: assistant.realtimeModel.name,
      };
    }

    // LLM provider
    if (assistant.llmModel?.llmProvider) {
      payload.llm_provider_name = assistant.llmModel.llmProvider.name;
      payload.llm_config = { model_name: assistant.llmModel.name };
    }

    // STT provider
    if (assistant.transcriberModel?.transcriberProvider) {
      payload.stt_provider_name =
        assistant.transcriberModel.transcriberProvider.name;
    }
    if (assistant.sttConfig) {
      payload.stt_config = assistant.sttConfig;
    }

    // TTS provider
    if (assistant.synthesizerModel?.synthesizerProvider) {
      payload.tts_provider_name =
        assistant.synthesizerModel.synthesizerProvider.name;
    }
    if (assistant.ttsConfig) {
      payload.tts_config = assistant.ttsConfig;
    }

    // Knowledgebase files
    if (assistant.files && assistant.files.length > 0) {
      const fileUploadDir =
        this.configService.get<string>("FILE_UPLOAD_DIR") || "./uploads";
      const knowledgebaseFilePaths = assistant.files
        .filter((file) => file.isActive)
        .map((file) =>
          path.resolve(process.cwd(), fileUploadDir, file.filePath),
        );
      if (knowledgebaseFilePaths.length > 0) {
        payload.knowledgebase_file_path = knowledgebaseFilePaths;
      }
    }

    logger.log(`Initiating web call for assistant ${assistantId}`);

    const username = this.configService.get<string>("CALL_DISPATCHER_API_USERNAME") || "";
    const password = this.configService.get<string>("CALL_DISPATCHER_API_PASSWORD") || "";
    const authHeader = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;

    try {
      const { data } = await axios.post(`${dispatcherUrl}/web_call`, payload, {
        headers: { Authorization: authHeader }
      });

      // Create the CallLog entry in the database immediately with the Room Name
      const callLog = await this.callLogsService.create({
        sessionId: data.room_name,
        assistantId: assistantId,
        userId: userId,
        assistantPhone: "Web Agent",
        customerPhone: "Web Client",
        type: "webcall",
        callStatus: "In Progress",
        startTime: new Date(),
      });

      // Patch the agent with the call_log_id so it can include it in the call-summary webhook
      // We do this by calling the dispatcher to update the room metadata — or simply
      // trust the room_name fallback in the webhook controller (which uses findBySessionId).
      // The call_log_id is also stored so the agent can use it if passed via metadata update.
      logger.log(`✅ Web call created. CallLog ID: ${callLog.id}, Room: ${data.room_name}`);

      return {
        serverUrl: data.server_url,
        participantToken: data.participant_token,
        roomName: data.room_name,
        callLogId: callLog.id,
      };
    } catch (error: any) {
      logger.error(
        "Failed to create web call",
        error?.response?.data ? JSON.stringify(error.response.data) : (error instanceof Error ? error.message : error),
      );
      throw new HttpException(
        "Failed to create web call",
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  // Maximum duration (seconds) we will ever charge for a single monitored call slot.
  // Matches the hard watchdog in web_caller_agent.py (MAX_CALL_DURATION env var, default 300s).
  private readonly MAX_MONITORED_CALL_SECONDS = 300;

  // If a webcall has been "In Progress" for longer than this without a call-summary
  // webhook completing it, we consider it a zombie and expire it WITHOUT charging credits.
  private readonly ZOMBIE_CALL_THRESHOLD_SECONDS = 900; // 15 minutes

  @Cron("*/15 * * * * *")
  async monitorActiveWebcalls(): Promise<void> {
    const logger = new Logger("ActiveWebcallMonitor");

    try {
      const activeCalls = await this.callLogsService.findAllInProgress();

      for (const call of activeCalls) {
        // Only monitor webcalls with a valid session
        if (call.type !== "webcall" || !call.sessionId) continue;

        try {
          const startTime = call.startTime || call.createdAt;
          const elapsedMs = Date.now() - new Date(startTime).getTime();
          const elapsedSeconds = Math.max(0, Math.floor(elapsedMs / 1000));

          // ── Guard 1: Zombie call expiry ──────────────────────────────────────
          // If the call has been "In Progress" far longer than the agent's own hard
          // watchdog allows (MAX_CALL_DURATION + generous buffer), it is a zombie —
          // the agent never sent its call-summary. Mark it failed without charging.
          if (elapsedSeconds > this.ZOMBIE_CALL_THRESHOLD_SECONDS) {
            logger.warn(
              `🧟 Zombie webcall detected: session ${call.sessionId} has been In Progress ` +
              `for ${elapsedSeconds}s (>${this.ZOMBIE_CALL_THRESHOLD_SECONDS}s threshold). ` +
              `Expiring WITHOUT credit deduction.`,
            );

            // Try to close the room on LiveKit as a best-effort cleanup
            if (this.roomService) {
              try {
                await this.roomService.deleteRoom(call.sessionId);
              } catch {
                logger.log(`Zombie room ${call.sessionId} already closed on LiveKit.`);
              }
            }

            await this.callLogsService.update(call.id, {
              callStatus: "failed",
              duration: 0,
              cost: 0,
              disconnectReason: "ZOMBIE_EXPIRED",
            });
            continue;
          }

          // ── Guard 2: Real-time credit check ──────────────────────────────────
          // Cap the billable duration at MAX_MONITORED_CALL_SECONDS so the monitor
          // never charges for more time than the agent's own hard watchdog allows.
          const billableSeconds = Math.min(elapsedSeconds, this.MAX_MONITORED_CALL_SECONDS);

          const user = await this.usersService.findById(call.userId);
          const currentCredits = Number(user.credits);

          if (currentCredits <= billableSeconds / 60) {
            logger.warn(
              `🚨 Force disconnecting session ${call.sessionId}. ` +
              `User ${call.userId} ran out of credits ` +
              `(${currentCredits.toFixed(2)} min remaining, elapsed ${elapsedSeconds}s, ` +
              `billing capped at ${billableSeconds}s).`,
            );

            // Try to close the room on LiveKit
            if (this.roomService) {
              try {
                await this.roomService.deleteRoom(call.sessionId);
              } catch {
                logger.log(`Room ${call.sessionId} was already closed or not found on LiveKit.`);
              }
            }

            // Deduct capped usage atomically
            let costInRupees = 0;
            try {
              costInRupees = await this.usersService.deductUsage(call.userId, billableSeconds);
            } catch (deductErr) {
              logger.error(`Failed to deduct usage for user ${call.userId}: ${deductErr.message}`);
              const rate = Number(user.costPerMinute) || 5.0;
              costInRupees = (billableSeconds / 60) * rate;
            }

            // Mark the call log as completed so the monitor won't pick it up again.
            // Using a distinct status so it can be identified later.
            await this.callLogsService.update(call.id, {
              callStatus: "completed",
              duration: billableSeconds,
              cost: costInRupees,
              disconnectReason: "CREDITS_EXHAUSTED",
            });
          }
        } catch (err) {
          logger.error(`Error monitoring call session ${call.sessionId}:`, err);
        }
      }
    } catch (err) {
      logger.error("Error monitoring active webcalls:", err);
    }
  }
}