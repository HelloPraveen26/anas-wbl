import { Injectable } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { CallLog } from "./entities/call-log.entity";
import { CallLogsQueryDto } from "./dto";

@Injectable()
export class CallLogsService {
  constructor(
    @InjectRepository(CallLog)
    private callLogRepo: Repository<CallLog>,
  ) { }

  async findAll(): Promise<CallLog[]> {
    return this.callLogRepo.find({
      relations: ["assistant"],
      order: { createdAt: "DESC" },
    });
  }

  async findOne(id: string): Promise<CallLog> {
    return this.callLogRepo.findOne({
      where: { id },
      relations: ["assistant"],
    });
  }

  async findBySessionId(sessionId: string): Promise<CallLog> {
    return this.callLogRepo.findOne({
      where: { sessionId },
      relations: ["assistant"],
    });
  }

  async findAllByUser(userId: string): Promise<CallLog[]> {
    return this.callLogRepo.find({
      where: { userId },
      relations: ["assistant"],
      order: { createdAt: "DESC" },
    });
  }

  async findByUserWithPagination(
    userId: string,
    query: CallLogsQueryDto,
  ): Promise<{ data: CallLog[]; total: number }> {
    const {
      page = 1,
      limit = 50,
      type,
      callStatus,
      customerPhone,
      assistant,
      fromDate,
      toDate,
      roomName,
      export: isExport,
    } = query;
    const skip = (page - 1) * limit;

    const queryBuilder = this.callLogRepo
      .createQueryBuilder("callLog")
      .leftJoinAndSelect("callLog.assistant", "assistant")
      .where("callLog.userId = :userId", { userId });

    // Apply filters
    if (type) {
      queryBuilder.andWhere("callLog.type = :type", { type });
    }

    if (callStatus) {
      const statusLower = callStatus.toLowerCase();
      if (statusLower === "in-progress" || statusLower === "in progress") {
        queryBuilder.andWhere("LOWER(callLog.callStatus) IN (:...statuses)", {
          statuses: ["in-progress", "in progress"],
        });
      } else if (statusLower === "completed" || statusLower === "success") {
        queryBuilder.andWhere("LOWER(callLog.callStatus) IN (:...statuses)", {
          statuses: ["completed", "success"],
        });
      } else {
        queryBuilder.andWhere("LOWER(callLog.callStatus) = LOWER(:callStatus)", {
          callStatus,
        });
      }
    }

    if (customerPhone) {
      queryBuilder.andWhere("callLog.customerPhone LIKE :customerPhone", {
        customerPhone: `%${customerPhone}%`,
      });
    }

    if (assistant) {
      queryBuilder.andWhere("LOWER(assistant.name) LIKE LOWER(:assistant)", {
        assistant: `%${assistant}%`,
      });
    }

    if (roomName) {
      queryBuilder.andWhere(
        "(LOWER(callLog.roomName) LIKE LOWER(:roomName) OR LOWER(callLog.sessionId) LIKE LOWER(:roomName))",
        { roomName: `%${roomName}%` },
      );
    }

    if (fromDate) {
      const start = new Date(fromDate);
      start.setHours(0, 0, 0, 0);
      queryBuilder.andWhere("callLog.startTime >= :start", { start });
    }

    if (toDate) {
      const end = new Date(toDate);
      end.setHours(23, 59, 59, 999);
      queryBuilder.andWhere("callLog.startTime <= :end", { end });
    }

    // Order by creation date (newest first)
    queryBuilder.orderBy("callLog.createdAt", "DESC");

    // Apply pagination only if not exporting
    if (!isExport) {
      queryBuilder.skip(skip).take(limit);
    }

    const [data, total] = await queryBuilder.getManyAndCount();

    return { data, total };
  }

  async findAllInProgress(): Promise<CallLog[]> {
    // Only return webcalls created in the last 20 minutes.
    // The cron monitor only processes webcall type, and any call older than
    // 20 minutes without a call-summary webhook is a zombie — handled by the
    // ZOMBIE_CALL_THRESHOLD guard in AssistantService.monitorActiveWebcalls.
    const cutoff = new Date(Date.now() - 20 * 60 * 1000);
    return this.callLogRepo
      .createQueryBuilder("callLog")
      .where("callLog.callStatus = :status", { status: "In Progress" })
      .andWhere("callLog.type = :type", { type: "webcall" })
      .andWhere("callLog.createdAt >= :cutoff", { cutoff })
      .getMany();
  }

  async create(log: Partial<CallLog>): Promise<CallLog> {
    const newLog = this.callLogRepo.create(log);
    return this.callLogRepo.save(newLog);
  }

  async update(id: string, log: Partial<CallLog>): Promise<CallLog> {
    await this.callLogRepo.update(id, log);
    return this.findOne(id);
  }

  async updateBySessionId(
    sessionId: string,
    log: Partial<CallLog>,
  ): Promise<CallLog> {
    await this.callLogRepo.update({ sessionId }, log);
    return this.findBySessionId(sessionId);
  }

  async remove(id: string): Promise<void> {
    await this.callLogRepo.delete(id);
  }
}