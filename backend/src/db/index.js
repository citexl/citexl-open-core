import pg from "pg";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * Single pooled connection for the backend service. Railway's Postgres
 * plugin injects DATABASE_URL automatically once it's attached to this
 * service — nothing else to configure for the database itself.
 */
const __dirname = dirname(fileURLToPath(import.meta.url));

// A Postgres `date` is a calendar day, not a moment: return it as "YYYY-MM-DD" so it does not shift a day with the server timezone.
pg.types.setTypeParser(1082, (value) => value);
let pool = null;

export function hasDatabase() {
  return Boolean(process.env.DATABASE_URL);
}

export function getPool() {
  if (!hasDatabase()) throw new Error("DATABASE_URL is not configured.");
  if (!pool) {
    pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      // Railway's internal Postgres uses a self-signed certificate.
      ssl: process.env.DATABASE_URL.includes("railway.internal")
        ? { rejectUnauthorized: false }
        : undefined,
      max: 8,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
    });
  }
  return pool;
}

export async function query(text, params = []) {
  const result = await getPool().query(text, params);
  return result.rows;
}

export async function one(text, params = []) {
  const rows = await query(text, params);
  return rows[0] || null;
}

let migrated = false;

/** Idempotent — safe to call on every boot. Applies schema.sql verbatim. */
export async function migrate() {
  if (migrated || !hasDatabase()) return;
  const schema = readFileSync(join(__dirname, "schema.sql"), "utf8");
  await getPool().query(schema);
  migrated = true;
}
