import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { Queue, Worker, Job } from "bullmq";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { User } from "../../users/entities/user.entity";
import { CallCampaign, CallCampaignStatus } from "../entities/call-campaign.entity";
import { PhoneService } from "../../phone/services/phone.service";
import { MakeCallDto } from "../../phone/dto/make-call.dto";

@Injectable()
export class MakeCallCampaignService implements OnModuleInit {
  private readonly logger = new Logger(MakeCallCampaignService.name);
  private queues = new Map<string, Queue>();
  private workers = new Map<string, Worker>();
  private activeTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly configService: ConfigService,
    private readonly jwtService: JwtService,
    private readonly phoneService: PhoneService,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(CallCampaign)
    private readonly campaignRepository: Repository<CallCampaign>,
  ) {}

  async onModuleInit() {
    this.logger.log("🔄 Initializing Call Campaign Workers...");
    try {
      // Find all users who have active campaigns (pending or in-progress)
      const activeCampaignUsers = await this.userRepository
        .createQueryBuilder("user")
        .innerJoin("call_campaigns", "cc", "cc.user_id = user.id")
        .where("cc.status IN (:...statuses)", {
          statuses: [CallCampaignStatus.PENDING, CallCampaignStatus.IN_PROGRESS],
        })
        .getMany();

      this.logger.log(`Found ${activeCampaignUsers.length} users with active campaigns.`);

      for (const user of activeCampaignUsers) {
        this.initWorkerForUser(user);
      }
    } catch (error) {
      this.logger.error("Error during campaign workers initialization", error);
    }
  }

  private getQueueName(user: User): string {
    const sanitizeName = (name: string) =>
      name.toLowerCase().replace(/[^a-z0-9]/g, "");
    const last4 = (id: string) => id.slice(-4);
    return `make-call-${sanitizeName(user.firstName)}-${last4(user.id)}`;
  }

  getQueueForUser(user: User): Queue {
    const queueName = this.getQueueName(user);

    if (!this.queues.has(queueName)) {
      const queue = new Queue(queueName, {
        connection: {
          host: this.configService.get<string>("REDIS_HOST") || "127.0.0.1",
          port: parseInt(this.configService.get<string>("REDIS_PORT") || "6379", 10),
        },
      });
      this.queues.set(queueName, queue);
    }
    return this.queues.get(queueName)!;
  }

  initWorkerForUser(user: User) {
    const queueName = this.getQueueName(user);

    if (this.workers.has(queueName)) return;

    const connection = {
      host: this.configService.get<string>("REDIS_HOST") || "127.0.0.1",
      port: parseInt(this.configService.get<string>("REDIS_PORT") || "6379", 10),
    };

    const worker = new Worker(
      queueName,
      async (job) => {
        return this.processJob(job, user.id);
      },
      { connection },
    );

    worker.on("failed", (job, err) => {
      this.logger.error(
        `Job ${job?.id} failed in queue ${queueName}: ${err.message}`,
      );
    });

    this.workers.set(queueName, worker);
    this.logger.log(`👷 Dynamic worker started for queue: ${queueName}`);
  }

  async pauseForUser(user: User) {
    const queue = this.getQueueForUser(user);
    await queue.pause();
    this.logger.log(`⏸️ Queue paused for user ${user.id}`);
  }

  async resumeForUser(user: User) {
    const queue = this.getQueueForUser(user);
    await queue.resume();
    this.logger.log(`▶️ Queue resumed for user ${user.id}`);
  }

  async isQueuePaused(user: User): Promise<boolean> {
    const queue = this.getQueueForUser(user);
    return queue.isPaused();
  }

  async enqueueForUser(user: User, campaignId: string, delayMs: number = 0) {
    const queue = this.getQueueForUser(user);
    // Ensure worker is running for the user
    this.initWorkerForUser(user);

    await queue.add(
      "make-call-job",
      { campaignId },
      {
        delay: delayMs,
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
    this.logger.log(
      `Job for campaign ${campaignId} enqueued in ${queue.name} with delay: ${delayMs}ms`,
    );
  }

  private async processJob(job: Job, userId: string) {
    const { campaignId } = job.data;
    this.logger.log(`[Worker] Processing job for campaign target ${campaignId}`);

    const campaign = await this.campaignRepository.findOne({
      where: { id: campaignId },
      relations: ["user"],
    });

    if (!campaign) {
      this.logger.warn(`Campaign item ${campaignId} not found in database.`);
      return;
    }

    const user = campaign.user;

    // Scheduler End Boundary Check
    if (campaign.schedulerEndDate && new Date() > campaign.schedulerEndDate) {
      this.logger.warn(
        `Campaign item ${campaignId} has passed its schedulerEndDate (${campaign.schedulerEndDate}). Pausing queue.`,
      );
      // Pause queue
      await this.pauseForUser(user);
      // Reset campaign db state back to pending/queued=false
      campaign.queued = false;
      campaign.status = CallCampaignStatus.PENDING;
      await this.campaignRepository.save(campaign);

      // Also reset any other queued items for this session
      await this.campaignRepository.update(
        { sessionId: campaign.sessionId, queued: true, status: CallCampaignStatus.IN_PROGRESS },
        { queued: false, status: CallCampaignStatus.PENDING },
      );

      throw new Error(`Scheduler end date reached. Queue paused.`);
    }

    try {
      // Outbound Call Dispatch
      const makeCallDto: MakeCallDto = {
        phoneNumber: campaign.customerPhone,
        fromPhoneNumber: campaign.agentPhone,
        selectedAssistant: campaign.assistantId,
        metadata: campaign.metadata || {},
      };

      this.logger.log(
        `[Worker] Dispatching call from ${campaign.agentPhone} to ${campaign.customerPhone} (Assistant: ${campaign.assistantId})`,
      );

      // Generate a server-side JWT token for this user so the Python dispatcher accepts the request
      const token = this.jwtService.sign(
        { sub: userId, email: campaign.user?.email },
        { expiresIn: "1h" },
      );
      const authorization = `Bearer ${token}`;

      const response = await this.phoneService.makeCall(makeCallDto, userId, authorization);

      // Save roomName and callLogId to campaign
      campaign.roomName = response.room_name;
      campaign.callLogId = response.callLogId;
      campaign.executed = true;
      campaign.status = CallCampaignStatus.IN_PROGRESS;
      await this.campaignRepository.save(campaign);

      this.logger.log(
        `[Worker] Call successfully dispatched. Room: ${response.room_name}, CallLogId: ${response.callLogId}`,
      );

      // Safety Hangup Timer
      const hangupSeconds = user.callHangupSeconds || 120;
      if (response.room_name) {
        this.scheduleHangupTimer(response.room_name, hangupSeconds);
      }

      return response;
    } catch (error) {
      this.logger.error(`[Worker] Failed to dispatch call for campaign ${campaignId}`, error);
      // Mark campaign as failed
      campaign.status = CallCampaignStatus.FAILED;
      campaign.queued = false;
      campaign.endedAt = new Date();
      await this.campaignRepository.save(campaign);
      throw error;
    }
  }

  scheduleHangupTimer(roomName: string, hangupSeconds: number) {
    if (!roomName) return;
    this.logger.log(
      `🕒 Scheduling hangup timer for room ${roomName} in ${hangupSeconds}s`,
    );

    // Cancel existing timer if any
    this.clearHangupTimer(roomName);

    const timer = setTimeout(async () => {
      this.logger.warn(
        `🚨 Safety hangup limit reached for room ${roomName}. Hanging up...`,
      );
      try {
        await this.phoneService.hangup({ room_name: roomName });
      } catch (error) {
        this.logger.error(
          `Error hanging up call for room ${roomName}: ${error instanceof Error ? error.message : error}`,
        );
      }
      this.activeTimers.delete(roomName);
    }, hangupSeconds * 1000);

    this.activeTimers.set(roomName, timer);
  }

  clearHangupTimer(roomName: string) {
    const timer = this.activeTimers.get(roomName);
    if (timer) {
      this.logger.log(`🧹 Clearing hangup timer for room ${roomName}`);
      clearTimeout(timer);
      this.activeTimers.delete(roomName);
    }
  }
}
