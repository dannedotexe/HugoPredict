// Tägliche Sicherung der Datenbank (VACUUM INTO: konsistente Kopie im laufenden Betrieb).
// Liegt in data/backups/, die letzten 14 Tage bleiben erhalten.
import fs from 'node:fs';
import path from 'node:path';
import { db } from './db.js';

const KEEP = 14;
const dbFile = process.env.DB_FILE || 'data/hugopredict.db';
const dir = dbFile === ':memory:' ? path.join(process.env.TMPDIR || '/tmp', 'hugopredict-test-backups') : path.join(path.dirname(dbFile), 'backups');

export function backupNow(day = new Date().toISOString().slice(0, 10)) {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `hugopredict-${day}.db`);
  if (fs.existsSync(target)) return { file: target, created: false };
  db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  const old = fs.readdirSync(dir).filter((f) => /^hugopredict-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
  for (const f of old.slice(0, Math.max(0, old.length - KEEP))) fs.rmSync(path.join(dir, f));
  return { file: target, created: true };
}

export function startBackups() {
  const run = () => { try { const r = backupNow(); if (r.created) console.log(`Backup: ${r.file}`); } catch (err) { console.error('Backup fehlgeschlagen:', err.message); } };
  setTimeout(run, 60_000).unref?.();
  setInterval(run, 3600_000).unref?.(); // stündlich prüfen, ob die Tagessicherung fehlt
}
