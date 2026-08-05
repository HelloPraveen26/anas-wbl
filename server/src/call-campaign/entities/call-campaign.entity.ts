import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
  Index,
} from "typeorm";
import { User } from "../../users/entities/user.entity";
import { Assistant } from "../../assistant/entities/assistant.entity";

export enum CallCampaignStatus {
  PENDING = "pending",
  IN_PROGRESS = "in-progress",
  COMPLETED = "completed",
  FAILED = "failed",
}

@Entity("call_campaigns")
@Index(["sessionId"])
@Index(["status"])
export class CallCampaign {
  @PrimaryGeneratedColumn("uuid")
  id: string;

  @Column({ name: "agent_phone", nullable: true })
  agentPhone: string;

  @Column({ name: "customer_phone", nullable: true })
  customerPhone: string;

  @Column({ name: "room_name", length: 255, nullable: true })
  roomName: string;

  @Column({ name: "call_log_id", type: "uuid", nullable: true })
  callLogId: string;

  @Column({
    type: "enum",
    enum: CallCampaignStatus,
    default: CallCampaignStatus.PENDING,
  })
  status: CallCampaignStatus;

  @Column({ type: "boolean", default: false })
  queued: boolean;

  @Column({ type: "boolean", default: false })
  executed: boolean;

  @Column({ type: "jsonb", nullable: true })
  metadata: Record<string, any>;

  @Column({ name: "session_id", length: 255, nullable: true })
  sessionId: string;

  @Column({ name: "session_name", length: 255, nullable: true })
  sessionName: string;

  @Column({ name: "scheduler_start_date", type: "timestamp", nullable: true })
  schedulerStartDate: Date;

  @Column({ name: "scheduler_end_date", type: "timestamp", nullable: true })
  schedulerEndDate: Date;

  @Column({ name: "started_at", type: "timestamp", nullable: true })
  startedAt: Date;

  @Column({ name: "ended_at", type: "timestamp", nullable: true })
  endedAt: Date;

  @Column({ name: "max_retries", type: "int", default: 0 })
  maxRetries: number;

  @Column({ name: "retry_count", type: "int", default: 0 })
  retryCount: number;

  @Column({ name: "user_id", type: "uuid" })
  userId: string;

  @Column({ name: "assistant_id", type: "uuid" })
  assistantId: string;

  @ManyToOne(() => User, { onDelete: "CASCADE" })
  @JoinColumn({ name: "user_id" })
  user: User;

  @ManyToOne(() => Assistant, { onDelete: "CASCADE" })
  @JoinColumn({ name: "assistant_id" })
  assistant: Assistant;

  @CreateDateColumn({ name: "created_at" })
  createdAt: Date;

  @UpdateDateColumn({ name: "updated_at" })
  updatedAt: Date;
}
