import { getPool } from "../../db/index.js";

/**
 * One worker per audit run. pg-boss can hand the same job to a second worker (a slow job whose lease expired, a restart racing
 * a retry); two workers writing the same run would double the crawl and the AI spend. A Postgres advisory lock, held on its own
 * connection for the length of the run, makes the second one stand down. The lock is released when the run ends or the process dies.
 */
export async function withRunLock(key, fn) {
  const client = await getPool().connect();
  let locked = false;
  try {
    const r = await client.query("SELECT pg_try_advisory_lock(hashtextextended($1, 727002)) AS ok", [String(key)]);
    locked = r.rows[0]?.ok === true;
    if (!locked) return { locked: false, value: null };
    return { locked: true, value: await fn() };
  } finally {
    if (locked) await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 727002))", [String(key)]).catch(() => {});
    client.release();
  }
}
