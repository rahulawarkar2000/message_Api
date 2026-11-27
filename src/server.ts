import pino from 'pino';
import { createApp } from './app';
import { loadConfig } from './config';
import { openDb, runMigrations } from './db';

const cfg = loadConfig();
const logger = pino({
  level: cfg.logLevel,
  redact: ['*.text', '*.to', 'req.headers.authorization', '*.webhookSecret'],
});

const db = openDb(cfg.databasePath);
const applied = runMigrations(db);
if (applied.length) logger.info({ applied }, 'migrations applied');

const app = createApp({ db, logger, webhookSecret: cfg.webhookSecret });
const server = app.listen(cfg.port, () => logger.info({ port: cfg.port }, 'server listening'));

const shutdown = (signal: string) => {
  logger.info({ signal }, 'shutting down');
  server.close(() => {
    db.close();
    process.exit(0);
  });
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
