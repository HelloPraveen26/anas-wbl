import { MigrationInterface, QueryRunner } from "typeorm";

export class CreateCallCampaignsTable1761340000000 implements MigrationInterface {
  name = "CreateCallCampaignsTable1761340000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        CREATE TYPE "call_campaigns_status_enum" AS ENUM ('pending', 'in-progress', 'completed', 'failed');
      EXCEPTION
        WHEN duplicate_object THEN null;
      END $$;
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "call_campaigns" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "agent_phone" character varying,
        "customer_phone" character varying,
        "room_name" character varying(255),
        "call_log_id" uuid,
        "status" "call_campaigns_status_enum" NOT NULL DEFAULT 'pending',
        "queued" boolean NOT NULL DEFAULT false,
        "executed" boolean NOT NULL DEFAULT false,
        "metadata" jsonb,
        "session_id" character varying(255),
        "session_name" character varying(255),
        "scheduler_start_date" TIMESTAMP,
        "scheduler_end_date" TIMESTAMP,
        "started_at" TIMESTAMP,
        "ended_at" TIMESTAMP,
        "max_retries" integer NOT NULL DEFAULT 0,
        "retry_count" integer NOT NULL DEFAULT 0,
        "user_id" uuid NOT NULL,
        "assistant_id" uuid NOT NULL,
        "created_at" TIMESTAMP NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP NOT NULL DEFAULT now(),
        CONSTRAINT "PK_call_campaigns" PRIMARY KEY ("id"),
        CONSTRAINT "FK_call_campaigns_user" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_call_campaigns_assistant" FOREIGN KEY ("assistant_id") REFERENCES "assistants"("id") ON DELETE CASCADE
      )
    `);

    await queryRunner.query(`
      ALTER TABLE "call_campaigns" ADD COLUMN IF NOT EXISTS "started_at" TIMESTAMP;
      ALTER TABLE "call_campaigns" ADD COLUMN IF NOT EXISTS "ended_at" TIMESTAMP;
      ALTER TABLE "call_campaigns" ADD COLUMN IF NOT EXISTS "scheduler_start_date" TIMESTAMP;
      ALTER TABLE "call_campaigns" ADD COLUMN IF NOT EXISTS "scheduler_end_date" TIMESTAMP;
      ALTER TABLE "call_campaigns" ADD COLUMN IF NOT EXISTS "max_retries" integer NOT NULL DEFAULT 0;
      ALTER TABLE "call_campaigns" ADD COLUMN IF NOT EXISTS "retry_count" integer NOT NULL DEFAULT 0;
      ALTER TABLE "call_campaigns" ADD COLUMN IF NOT EXISTS "session_id" character varying(255);
      ALTER TABLE "call_campaigns" ADD COLUMN IF NOT EXISTS "session_name" character varying(255);
      ALTER TABLE "call_campaigns" ADD COLUMN IF NOT EXISTS "metadata" jsonb;
      ALTER TABLE "call_campaigns" ADD COLUMN IF NOT EXISTS "queued" boolean NOT NULL DEFAULT false;
      ALTER TABLE "call_campaigns" ADD COLUMN IF NOT EXISTS "executed" boolean NOT NULL DEFAULT false;
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_call_campaigns_session_id" ON "call_campaigns" ("session_id");
      CREATE INDEX IF NOT EXISTS "IDX_call_campaigns_status" ON "call_campaigns" ("status");
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_call_campaigns_status"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_call_campaigns_session_id"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "call_campaigns"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "call_campaigns_status_enum"`);
  }
}
