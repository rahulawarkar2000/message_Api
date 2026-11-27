import { openDb, runMigrations } from './db';
import { loadConfig } from './config';

const cfg = loadConfig();
const db = openDb(cfg.databasePath);
const ran = runMigrations(db);
console.log(ran.length ? `Applied migrations: ${ran.join(', ')}` : 'Database already up to date');
db.close();
