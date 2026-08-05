import { Injectable, Logger, BadRequestException, NotFoundException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import * as XLSX from "xlsx";
import { v4 as uuidv4 } from "uuid";
import { User } from "../../users/entities/user.entity";
import { Assistant } from "../../assistant/entities/assistant.entity";
import { CallCampaign, CallCampaignStatus } from "../entities/call-campaign.entity";
import { MakeCallCampaignService } from "./make-call-campaign.service";
import { PhoneService } from "../../phone/services/phone.service";

@Injectable()
export class CallCampaignService {
  private readonly logger = new Logger(CallCampaignService.name);

  constructor(
    @InjectRepository(CallCampaign)
    private readonly campaignRepository: Repository<CallCampaign>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Assistant)
    private readonly assistantRepository: Repository<Assistant>,
    private readonly makeCallCampaignService: MakeCallCampaignService,
    private readonly phoneService: PhoneService,
  ) {}

  private normalizePhoneNumber(phone: any): string {
    if (!phone) return "";
    let str = String(phone).trim();
    // Remove non-digit characters except leading plus
    str = str.replace(/(?!^\+)\D/g, "");
    if (str && !str.startsWith("+")) {
      str = `+${str}`;
    }
    return str;
  }

  async uploadCampaign(
    file: Express.Multer.File,
    settings: {
      assistantId: string;
      maxRetries: number;
      sessionName?: string;
      schedulerStartDate?: string;
      schedulerEndDate?: string;
    },
    userId: string,
  ): Promise<{ sessionId: string; count: number }> {
    // 1. Verify assistant configuration ownership
    const assistant = await this.assistantRepository.findOne({
      where: { id: settings.assistantId, user: { id: userId } },
    });

    if (!assistant) {
      throw new BadRequestException("Assistant not found or does not belong to you.");
    }

    // 2. Parse file buffer
    let workbook: XLSX.WorkBook;
    try {
      workbook = XLSX.read(file.buffer, { type: "buffer" });
    } catch (err) {
      throw new BadRequestException("Invalid spreadsheet format. Please upload CSV or Excel.");
    }

    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json<any>(worksheet);

    if (rows.length === 0) {
      throw new BadRequestException("The uploaded spreadsheet is empty.");
    }

    const sessionId = `campaign-${uuidv4()}`;
    const defaultSessionName = `${file.originalname.split(".")[0]} - ${new Date().toLocaleDateString()}`;
    const sessionName = settings.sessionName?.trim() ? settings.sessionName.trim() : defaultSessionName;

    // 3. Normalize rows and extract metadata
    const campaignsToInsert: Partial<CallCampaign>[] = [];

    // Normalize a column header key for comparison
    const normalizeKey = (key: string) => key.toLowerCase().replace(/[-_\s]/g, "");

    for (const row of rows) {
      const rowKeys = Object.keys(row);

      // Step 1: find agent/from phone key (specific terms only)
      const agentPhoneKey = rowKeys.find(k => {
        const n = normalizeKey(k);
        return ["assistantphone", "agentphone", "fromphone", "fromno", "agentno"].some(t => n === t || n.startsWith(t));
      });

      // Step 2: find customer phone key, EXCLUDING the already-claimed agent key
      const customerPhoneKey = rowKeys
        .filter(k => k !== agentPhoneKey)
        .find(k => {
          const n = normalizeKey(k);
          return ["customerphone", "customerno", "tophone", "phonenumber", "phoneno", "contactphone", "mobile", "phone"].some(
            t => n === t || n.startsWith(t) || n.endsWith(t),
          );
        });

      if (!customerPhoneKey) {
        throw new BadRequestException(
          `Could not identify the customer phone column. Found columns: [${rowKeys.join(", ")}]. Expected a header like 'customer-phone', 'phone-number', or 'mobile'.`,
        );
      }

      const agentPhoneRaw = agentPhoneKey ? row[agentPhoneKey] : null;
      const customerPhoneRaw = row[customerPhoneKey];

      const agentPhone = this.normalizePhoneNumber(agentPhoneRaw);
      const customerPhone = this.normalizePhoneNumber(customerPhoneRaw);

      if (!customerPhone) {
        continue; // skip rows with empty customer phone
      }

      // Collect all other keys as metadata
      const metadata: Record<string, any> = {};
      for (const [k, v] of Object.entries(row)) {
        if (k !== agentPhoneKey && k !== customerPhoneKey) {
          metadata[k] = v;
        }
      }

      campaignsToInsert.push({
        agentPhone,
        customerPhone,
        status: CallCampaignStatus.PENDING,
        queued: false,
        executed: false,
        metadata,
        sessionId,
        sessionName,
        schedulerStartDate: settings.schedulerStartDate ? new Date(settings.schedulerStartDate) : undefined,
        schedulerEndDate: settings.schedulerEndDate ? new Date(settings.schedulerEndDate) : undefined,
        maxRetries: settings.maxRetries || 0,
        retryCount: 0,
        userId,
        assistantId: settings.assistantId,
      });
    }

    if (campaignsToInsert.length === 0) {
      throw new BadRequestException("No valid contact phone numbers found in sheet.");
    }

    // 4. Bulk insert
    await this.campaignRepository.save(campaignsToInsert);

    return {
      sessionId,
      count: campaignsToInsert.length,
    };
  }

  async runCampaign(sessionId: string, userId: string): Promise<{ success: boolean; enqueuedCount: number }> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException("User not found");
    }

    // 1. Query up to 100 pending campaigns
    const pendingCampaigns = await this.campaignRepository.find({
      where: { sessionId, userId, status: CallCampaignStatus.PENDING, queued: false },
      order: { createdAt: "ASC" },
      take: 100,
    });

    if (pendingCampaigns.length === 0) {
      return { success: true, enqueuedCount: 0 };
    }

    // 2. Flags them immediately as queued: true and status: in-progress to prevent double-processing
    const campaignIds = pendingCampaigns.map((c) => c.id);
    await this.campaignRepository.update(campaignIds, {
      queued: true,
      status: CallCampaignStatus.IN_PROGRESS,
      startedAt: new Date(),
    });

    // 3. Pacing loop and scheduler
    const callDelaySeconds = user.callDelaySeconds || 5;
    const now = Date.now();

    for (let i = 0; i < pendingCampaigns.length; i++) {
      const campaign = pendingCampaigns[i];
      let delayMs = i * callDelaySeconds * 1000;

      if (campaign.schedulerStartDate && campaign.schedulerStartDate.getTime() > now) {
        const startOffset = campaign.schedulerStartDate.getTime() - now;
        delayMs += startOffset;
      }

      await this.makeCallCampaignService.enqueueForUser(user, campaign.id, delayMs);
    }

    // Ensure queue is resumed if paused
    await this.makeCallCampaignService.resumeForUser(user);

    return {
      success: true,
      enqueuedCount: pendingCampaigns.length,
    };
  }

  async getSessions(userId: string): Promise<any[]> {
    const sessions = await this.campaignRepository
      .createQueryBuilder("cc")
      .select("cc.sessionId", "sessionId")
      .addSelect("cc.sessionName", "sessionName")
      .addSelect("MIN(cc.createdAt)", "createdAt")
      .addSelect("MIN(cc.startedAt)", "triggerTime")
      .addSelect("MAX(cc.endedAt)", "endTime")
      .addSelect("COUNT(*)", "totalCount")
      .addSelect("COUNT(CASE WHEN cc.status = 'completed' THEN 1 END)", "completedCount")
      .addSelect("COUNT(CASE WHEN cc.status = 'failed' THEN 1 END)", "failedCount")
      .addSelect("COUNT(CASE WHEN cc.status = 'in-progress' THEN 1 END)", "inProgressCount")
      .addSelect("COUNT(CASE WHEN cc.status = 'pending' THEN 1 END)", "pendingCount")
      .where("cc.userId = :userId", { userId })
      .groupBy("cc.sessionId")
      .addGroupBy("cc.sessionName")
      .orderBy("MIN(cc.createdAt)", "DESC")
      .getRawMany();

    const user = await this.userRepository.findOne({ where: { id: userId } });
    const isPaused = user ? await this.makeCallCampaignService.isQueuePaused(user) : false;

    return sessions.map((s) => ({
      ...s,
      totalCount: parseInt(s.totalCount, 10),
      completedCount: parseInt(s.completedCount, 10),
      failedCount: parseInt(s.failedCount, 10),
      inProgressCount: parseInt(s.inProgressCount, 10),
      pendingCount: parseInt(s.pendingCount, 10),
      isPaused,
    }));
  }

  async getSessionEntries(sessionId: string, userId: string): Promise<CallCampaign[]> {
    return this.campaignRepository.find({
      where: { sessionId, userId },
      relations: ["assistant"],
      order: { createdAt: "ASC" },
    });
  }

  async pauseQueue(userId: string): Promise<{ success: boolean }> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException("User not found");
    await this.makeCallCampaignService.pauseForUser(user);
    return { success: true };
  }

  async resumeQueue(userId: string): Promise<{ success: boolean }> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException("User not found");
    await this.makeCallCampaignService.resumeForUser(user);
    return { success: true };
  }

  async retriggerSession(sessionId: string, userId: string): Promise<{ success: boolean; enqueuedCount: number }> {
    // Retrigger resets failed calls back to pending
    await this.campaignRepository.update(
      { sessionId, userId, status: CallCampaignStatus.FAILED },
      {
        status: CallCampaignStatus.PENDING,
        queued: false,
        executed: false,
        retryCount: 0,
        roomName: null,
        callLogId: null,
      },
    );

    return this.runCampaign(sessionId, userId);
  }

  async retryEntry(campaignId: string, userId: string): Promise<{ success: boolean }> {
    const campaign = await this.campaignRepository.findOne({
      where: { id: campaignId, userId },
      relations: ["user"],
    });

    if (!campaign) {
      throw new NotFoundException("Campaign entry not found");
    }

    campaign.status = CallCampaignStatus.PENDING;
    campaign.queued = true;
    campaign.executed = false;
    await this.campaignRepository.save(campaign);

    await this.makeCallCampaignService.enqueueForUser(campaign.user, campaign.id, 0);

    return { success: true };
  }

  async killActiveCall(campaignId: string, userId: string): Promise<{ success: boolean }> {
    const campaign = await this.campaignRepository.findOne({
      where: { id: campaignId, userId },
    });

    if (!campaign || !campaign.roomName) {
      throw new BadRequestException("No active call room associated with this entry.");
    }

    await this.phoneService.hangup({ room_name: campaign.roomName });
    this.makeCallCampaignService.clearHangupTimer(campaign.roomName);

    campaign.status = CallCampaignStatus.FAILED;
    campaign.queued = false;
    campaign.endedAt = new Date();
    await this.campaignRepository.save(campaign);

    return { success: true };
  }

  async deleteSession(sessionId: string, userId: string): Promise<{ success: boolean }> {
    const result = await this.campaignRepository.delete({ sessionId, userId });
    if (result.affected === 0) {
      throw new NotFoundException("Campaign session not found.");
    }
    return { success: true };
  }

  async deleteEntry(id: string, userId: string): Promise<{ success: boolean }> {
    const result = await this.campaignRepository.delete({ id, userId });
    if (result.affected === 0) {
      throw new NotFoundException("Campaign entry not found.");
    }
    return { success: true };
  }
}
