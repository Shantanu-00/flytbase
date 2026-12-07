import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

declare global {
  var __flytbaseDbV3: PostgresJsDatabase<typeof schema> | undefined;
}

function createDb(): PostgresJsDatabase<typeof schema> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      "DATABASE_URL is not configured. Set it in .env.local (Supabase Transaction Pooler :6543).",
    );
  }

  // Supavisor transaction mode (:6543) does not survive postgres.js query pipelining: with
  // several queries in flight on one socket (any Promise.all over more queries than `max`),
  // about half of them never get an answer. That froze /api/logs, analyze-frame and complete,
  // and — via the browser's 6-connections-per-host cap — the entire dashboard.
  // max_pipeline: 1 sends one query per connection at a time; the timeouts are the backstop
  // so a dead pooler socket becomes a fast error instead of a multi-minute hang.
  const client = postgres(connectionString, {
    prepare: false, // required for Supavisor transaction mode
    max_pipeline: 1,
    max: 3,
    idle_timeout: 20,
    max_lifetime: 60 * 5,
    connect_timeout: 10,
    queue_timeout: 10,
    query_timeout: 15,
    cancel_timeout: 3,
    keep_alive: 30,
  });

  return drizzle(client, { schema });
}

export function getDb(): PostgresJsDatabase<typeof schema> {
  globalThis.__flytbaseDbV3 ??= createDb();
  return globalThis.__flytbaseDbV3;
}
