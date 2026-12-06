import Database from "better-sqlite3";
import fs from "node:fs";

fs.mkdirSync("data", { recursive: true });
export const db = new Database("data/sniper.sqlite");
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS candidates (
  mint TEXT PRIMARY KEY, symbol TEXT, score REAL, liquidity REAL,
  status TEXT, first_seen INTEGER, updated_at INTEGER, raw TEXT
);
CREATE TABLE IF NOT EXISTS positions (
  mint TEXT PRIMARY KEY, symbol TEXT, status TEXT, entry_usd REAL,
  token_amount TEXT, entry_price REAL, last_price REAL,
  peak_price REAL, opened_at INTEGER, closed_at INTEGER,
  realized_pnl REAL DEFAULT 0, tp1_done INTEGER DEFAULT 0,
  buy_signature TEXT, sell_signature TEXT
);
CREATE TABLE IF NOT EXISTS trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT, mint TEXT, side TEXT,
  usd_value REAL, token_amount TEXT, price REAL, signature TEXT,
  status TEXT, created_at INTEGER, note TEXT
);
CREATE TABLE IF NOT EXISTS state (
  key TEXT PRIMARY KEY, value TEXT
);
`);
export function getState(key, fallback=null) {
  const row = db.prepare("SELECT value FROM state WHERE key=?").get(key);
  return row ? JSON.parse(row.value) : fallback;
}
export function setState(key, value) {
  db.prepare("INSERT INTO state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(key, JSON.stringify(value));
}
export function logTrade(t) {
  db.prepare(`INSERT INTO trades(mint,side,usd_value,token_amount,price,signature,status,created_at,note)
  VALUES(@mint,@side,@usd_value,@token_amount,@price,@signature,@status,@created_at,@note)`).run(t);
}
