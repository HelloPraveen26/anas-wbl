import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CallLog } from '../call-logs/entities/call-log.entity';
import { DashboardMetricsQueryDto, DashboardMetricsResponseDto } from './dto';

@Injectable()
export class DashboardService {
  constructor(
    @InjectRepository(CallLog)
    private callLogRepo: Repository<CallLog>,
  ) {}

  async getMetrics(
    userId: string,
    query: DashboardMetricsQueryDto,
  ): Promise<DashboardMetricsResponseDto> {
    const queryBuilder = this.callLogRepo
      .createQueryBuilder('callLog')
      .where('callLog.userId = :userId', { userId });

    // Determine query date bounds
    let filterStart = new Date();
    filterStart.setDate(filterStart.getDate() - 7);
    filterStart.setHours(0, 0, 0, 0);

    let filterEnd = new Date();
    filterEnd.setHours(23, 59, 59, 999);

    if (query.startDate) {
      filterStart = new Date(query.startDate);
      queryBuilder.andWhere('callLog.createdAt >= :startDate', {
        startDate: filterStart,
      });
    } else {
      queryBuilder.andWhere('callLog.createdAt >= :startDate', {
        startDate: filterStart,
      });
    }

    if (query.endDate) {
      filterEnd = new Date(query.endDate);
      queryBuilder.andWhere('callLog.createdAt <= :endDate', {
        endDate: filterEnd,
      });
    } else {
      queryBuilder.andWhere('callLog.createdAt <= :endDate', {
        endDate: filterEnd,
      });
    }

    // Get aggregated metrics
    const result = await queryBuilder
      .select('COUNT(callLog.id)', 'totalCalls')
      .addSelect('COALESCE(AVG(callLog.duration), 0)', 'averageTalkTime')
      .addSelect('COALESCE(SUM(callLog.duration), 0)', 'totalTalkTime')
      .getRawOne();

    const totalCalls = parseInt(result.totalCalls) || 0;
    const averageTalkTime = parseFloat(result.averageTalkTime) || 0;
    const totalTalkTime = parseFloat(result.totalTalkTime) || 0;

    // Query individual call logs to build daily volume breakdown
    const logs = await this.callLogRepo
      .createQueryBuilder('callLog')
      .select(['callLog.createdAt', 'callLog.type'])
      .where('callLog.userId = :userId', { userId })
      .andWhere('callLog.createdAt >= :startDate', { startDate: filterStart })
      .andWhere('callLog.createdAt <= :endDate', { endDate: filterEnd })
      .orderBy('callLog.createdAt', 'ASC')
      .getMany();

    // Populate volumeMap with all dates/hours in the range to ensure zero counts are included
    const volumeMap = new Map<string, { inbound: number; outbound: number }>();
    const diffMs = filterEnd.getTime() - filterStart.getTime();
    const isHourly = diffMs <= 36 * 60 * 60 * 1000; // 36 hours or less

    if (isHourly) {
      const temp = new Date(filterStart);
      temp.setMinutes(0, 0, 0);
      while (temp <= filterEnd) {
        const label = temp.toLocaleTimeString('en-US', { hour: 'numeric', hour12: true });
        volumeMap.set(label, { inbound: 0, outbound: 0 });
        temp.setHours(temp.getHours() + 1);
      }

      for (const log of logs) {
        const logDate = new Date(log.createdAt);
        const label = logDate.toLocaleTimeString('en-US', { hour: 'numeric', hour12: true });
        
        const counts = volumeMap.get(label) || { inbound: 0, outbound: 0 };
        if (log.type === 'inbound') {
          counts.inbound++;
        } else if (log.type === 'outbound') {
          counts.outbound++;
        }
        volumeMap.set(label, counts);
      }
    } else {
      const temp = new Date(filterStart);
      while (temp <= filterEnd) {
        const label = temp.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        volumeMap.set(label, { inbound: 0, outbound: 0 });
        temp.setDate(temp.getDate() + 1);
      }

      for (const log of logs) {
        const logDate = new Date(log.createdAt);
        const label = logDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        
        const counts = volumeMap.get(label) || { inbound: 0, outbound: 0 };
        if (log.type === 'inbound') {
          counts.inbound++;
        } else if (log.type === 'outbound') {
          counts.outbound++;
        }
        volumeMap.set(label, counts);
      }
    }

    const callsVolume = Array.from(volumeMap.entries()).map(([date, counts]) => ({
      date,
      inbound: counts.inbound,
      outbound: counts.outbound,
    }));

    return new DashboardMetricsResponseDto(
      totalCalls,
      averageTalkTime,
      totalTalkTime,
      callsVolume,
    );
  }
}
