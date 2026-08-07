import { MigrationInterface, QueryRunner } from "typeorm";

export class AddMissingColumnsToUsersAndCallLogs1761350000000
  implements MigrationInterface
{
  name = "AddMissingColumnsToUsersAndCallLogs1761350000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Create users_role_enum if it doesn't exist
    await queryRunner.query(`
      DO $$ BEGIN
        CREATE TYPE "users_role_enum" AS ENUM('admin', 'user');
      EXCEPTION
        WHEN duplicate_object THEN null;
      END $$;
    `);

    // Add missing columns to users table
    await queryRunner.query(`
      ALTER TABLE "users"
      ADD COLUMN IF NOT EXISTS "role" "users_role_enum" NOT NULL DEFAULT 'user',
      ADD COLUMN IF NOT EXISTS "admin_id" character varying,
      ADD COLUMN IF NOT EXISTS "cost_per_minute" numeric(10,2),
      ADD COLUMN IF NOT EXISTS "balance" numeric(12,2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS "call_delay_seconds" integer NOT NULL DEFAULT 5,
      ADD COLUMN IF NOT EXISTS "call_hangup_seconds" integer NOT NULL DEFAULT 120,
      ADD COLUMN IF NOT EXISTS "billing_address" json,
      ADD COLUMN IF NOT EXISTS "organization_details" json;
    `);

    // Add missing columns to call_logs table
    await queryRunner.query(`
      ALTER TABLE "call_logs"
      ADD COLUMN IF NOT EXISTS "room_name" character varying,
      ADD COLUMN IF NOT EXISTS "disconnect_reason" character varying;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "call_logs"
      DROP COLUMN IF EXISTS "disconnect_reason",
      DROP COLUMN IF EXISTS "room_name";
    `);

    await queryRunner.query(`
      ALTER TABLE "users"
      DROP COLUMN IF EXISTS "organization_details",
      DROP COLUMN IF EXISTS "billing_address",
      DROP COLUMN IF EXISTS "call_hangup_seconds",
      DROP COLUMN IF EXISTS "call_delay_seconds",
      DROP COLUMN IF EXISTS "balance",
      DROP COLUMN IF EXISTS "cost_per_minute",
      DROP COLUMN IF EXISTS "admin_id",
      DROP COLUMN IF EXISTS "role";
    `);

    await queryRunner.query(`
      DROP TYPE IF EXISTS "users_role_enum";
    `);
  }
}
