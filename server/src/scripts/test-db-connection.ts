import { DataSource } from "typeorm";
import { config } from "dotenv";

// Load environment variables
config();

async function testConnection() {
  console.log("🔍 Testing database connection...");

  const dataSource = new DataSource({
    type: "postgres",
    host: process.env.DATABASE_HOST || "localhost",
    port: parseInt(process.env.DATABASE_PORT || "5432"),
    username: process.env.DATABASE_USERNAME || "postgres",
    password: process.env.DATABASE_PASSWORD || "password",
    database: process.env.DATABASE_NAME || "zenvoice",
    logging: true,
  });

  try {
    console.log("📡 Attempting to connect to database...");
    const options = dataSource.options as any;
    console.log(`Host: ${options.host}`);
    console.log(`Port: ${options.port}`);
    console.log(`Database: ${options.database}`);
    console.log(`Username: ${options.username}`);

    await dataSource.initialize();
    console.log("✅ Database connection successful!");

    // Test basic query
    const result = await dataSource.query("SELECT version()");
    console.log(`🐘 PostgreSQL version: ${result[0].version}`);

    console.log("🛠️ Syncing missing columns on database tables...");

    // 1. Users table columns
    await dataSource.query(`
      DO $$ BEGIN
        CREATE TYPE "users_role_enum" AS ENUM('admin', 'user');
      EXCEPTION
        WHEN duplicate_object THEN null;
      END $$;
    `);

    await dataSource.query(`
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

    // 2. Call Logs table columns
    await dataSource.query(`
      ALTER TABLE "call_logs"
      ADD COLUMN IF NOT EXISTS "room_name" character varying,
      ADD COLUMN IF NOT EXISTS "disconnect_reason" character varying;
    `);

    // 3. Call Campaigns table columns
    await dataSource.query(`
      DO $$ BEGIN
        CREATE TYPE "call_campaigns_status_enum" AS ENUM ('pending', 'in-progress', 'completed', 'failed');
      EXCEPTION
        WHEN duplicate_object THEN null;
      END $$;
    `);

    await dataSource.query(`
      ALTER TABLE "call_campaigns"
      ALTER COLUMN "session_id" TYPE character varying(255) USING "session_id"::character varying(255),
      ADD COLUMN IF NOT EXISTS "started_at" TIMESTAMP,
      ADD COLUMN IF NOT EXISTS "ended_at" TIMESTAMP,
      ADD COLUMN IF NOT EXISTS "scheduler_start_date" TIMESTAMP,
      ADD COLUMN IF NOT EXISTS "scheduler_end_date" TIMESTAMP,
      ADD COLUMN IF NOT EXISTS "max_retries" integer NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS "retry_count" integer NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS "session_name" character varying(255),
      ADD COLUMN IF NOT EXISTS "metadata" jsonb,
      ADD COLUMN IF NOT EXISTS "queued" boolean NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS "executed" boolean NOT NULL DEFAULT false;
    `);

    console.log("✅ Database schema sync completed successfully!");

    await dataSource.destroy();
    console.log("🔌 Database connection closed");
  } catch (error) {
    console.error("❌ Database connection failed:", error);
    process.exit(1);
  }
}

testConnection();
