import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  OneToMany,
} from "typeorm";
import { Exclude } from "class-transformer";
import { RegisteredNumber } from "../../registered-numbers/entities/registered-number.entity";
import { ContactNumber } from "../../contact-numbers/entities/contact-number.entity";
import { CallLog } from "../../call-logs/entities/call-log.entity";
import { Payment } from "../../payment/entities/payment.entity";

export enum AuthProvider {
  LOCAL = "local",
  GOOGLE = "google",
}

export enum UserRole {
  ADMIN = "admin",
  USER = "user",
}

@Entity("users")
@Index(["email"], { unique: true })
export class User {
  @PrimaryGeneratedColumn("uuid")
  id: string;

  @Column({ name: "first_name", length: 100 })
  firstName: string;

  @Column({ name: "last_name", length: 100 })
  lastName: string;

  @Column({ unique: true, length: 255 })
  email: string;

  @Column({ nullable: true, length: 20 })
  phone?: string;

  @Column({ nullable: true })
  @Exclude()
  password?: string;

  @Column({ name: "is_verified", default: false })
  isVerified: boolean;

  @Column({ name: "verification_token", nullable: true })
  @Exclude()
  verificationToken?: string;

  @Column({ name: "reset_password_token", nullable: true })
  @Exclude()
  resetPasswordToken?: string;

  @Column({ name: "reset_password_expires", type: "timestamp", nullable: true })
  @Exclude()
  resetPasswordExpires?: Date;

  @Column({
    name: "auth_provider",
    type: "enum",
    enum: AuthProvider,
    default: AuthProvider.LOCAL,
  })
  authProvider: AuthProvider;

  @Column({ name: "google_id", nullable: true })
  @Exclude()
  googleId?: string;

  @Column({ name: "profile_picture", nullable: true })
  profilePicture?: string;

  @Column({ name: "last_login", type: "timestamp", nullable: true })
  lastLogin?: Date;

  @Column({ name: "is_active", default: true })
  isActive: boolean;

  @CreateDateColumn({ name: "created_at" })
  createdAt: Date;

  @UpdateDateColumn({ name: "updated_at" })
  updatedAt: Date;

  @Column({ type: "numeric", default: 0 })
  credits: number;

  @Column({
    type: "enum",
    enum: UserRole,
    default: UserRole.USER,
  })
  role: UserRole;

  @Column({ name: "admin_id", nullable: true })
  adminId?: string;

  @Column({
    name: "cost_per_minute",
    type: "decimal",
    precision: 10,
    scale: 2,
    nullable: true,
  })
  costPerMinute?: number;

  @Column({
    type: "decimal",
    precision: 12,
    scale: 2,
    default: 0,
    transformer: {
      to: (value: number) => value,
      from: (value: string) => parseFloat(value),
    },
  })
  balance: number;

  @Column({ name: "call_delay_seconds", type: "int", default: 5 })
  callDelaySeconds: number;

  @Column({ name: "call_hangup_seconds", type: "int", default: 120 })
  callHangupSeconds: number;

  @Column({ name: "billing_address", type: "json", nullable: true })
  billingAddress?: Record<string, any>;

  @Column({ name: "organization_details", type: "json", nullable: true })
  organizationDetails?: Record<string, any>;

  @OneToMany("Assistant", "user")
  assistants: any[];

  @OneToMany(
    () => RegisteredNumber,
    (registeredNumber) => registeredNumber.user,
  )
  registeredNumbers: RegisteredNumber[];

  @OneToMany(() => ContactNumber, (contactNumber) => contactNumber.user)
  contactNumbers: ContactNumber[];

  @OneToMany(() => CallLog, (callLog) => callLog.user)
  callLogs: CallLog[];

  @OneToMany(() => Payment, (payment) => payment.user)
  payments: Payment[];

  // Virtual field for full name
  get fullName(): string {
    return `${this.firstName} ${this.lastName}`;
  }
}
