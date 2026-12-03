import "server-only";

import { Pool, type QueryResultRow } from "pg";
import { quoteIdentifier, type DbParam } from "@/lib/sql";

export { quoteIdentifier };
export type { DbParam };
export type DbRow = QueryResultRow & Record<string, unknown>;

const databaseUrl = process.env.DATABASE_URL;
let pool: Pool | null = null;

export function hasDatabaseConnection() {
  return Boolean(databaseUrl);
}

function getPool() {
  if (!databaseUrl) {
    throw new Error("Database connection string is not configured.");
  }
  if (!pool) {
    pool = new Pool({
      connectionString: databaseUrl,
      max: positiveInt(process.env.DATABASE_POOL_MAX, 5),
      // Fail fast instead of hanging a request when the pool is exhausted or the database is gone.
      connectionTimeoutMillis: positiveInt(process.env.DATABASE_CONNECT_TIMEOUT_MS, 10_000),
      idleTimeoutMillis: 30_000,
      statement_timeout: positiveInt(process.env.DATABASE_STATEMENT_TIMEOUT_MS, 30_000),
    });
    // pg emits "error" on idle clients (database restart, failover). Without a listener Node exits.
    pool.on("error", (error) => {
      console.error("Idle database client error", error);
    });
  }
  return pool;
}

function positiveInt(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function postgresSql(sql: string) {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

export async function queryRows<TRow extends DbRow>(
  sql: string,
  params: DbParam[] = [],
): Promise<TRow[]> {
  const result = await getPool().query<TRow>(postgresSql(sql), params);
  return result.rows;
}

export async function executeQuery(sql: string, params: DbParam[] = []): Promise<void> {
  await getPool().query(postgresSql(sql), params);
}
