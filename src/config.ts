import fs from 'node:fs';

export interface Config {
  port: number;
  databasePath: string;
  logLevel: string;
  webhookSecret?: string;
}

export function loadConfig(): Config {
  if (fs.existsSync('.env')) process.loadEnvFile('.env');
  return {
    port: Number(process.env.PORT ?? 3000),
    databasePath: process.env.DATABASE_PATH ?? './data/app.db',
    logLevel: process.env.LOG_LEVEL ?? 'info',
    webhookSecret: process.env.WEBHOOK_SECRET || undefined,
  };
}
