import { SQL } from "bun";

export const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://localhost:5432/tbdb";

export const sql = new SQL(DATABASE_URL, { max: Number(process.env.DB_POOL_SIZE ?? 10) });
