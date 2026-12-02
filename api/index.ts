/**
 * The backend as a Vercel function: every /api request is routed here (see vercel.json).
 * Local development and `npm start` use backend/src/server.ts instead.
 */
import express from 'express';
import type { RequestHandler } from 'express';
import mongoose from 'mongoose';
import { createApp } from '../backend/src/app';
import { connectDB, isDatabaseConnected } from '../backend/src/config/db';
import { migrateDatabase } from '../backend/src/seed/migrate';

/** Start-up migrations run once per instance, after its first connection; kept on globalThis like the connection. */
const migrations = (globalThis as { __p2pMigrations?: { promise: Promise<void> | null } }).__p2pMigrations ??= { promise: null };

/**
 * Before every /api request: connect if this instance is not connected (shared, cached, retried on
 * transient errors), then run the start-up migrations once. If the database still cannot be reached,
 * the request carries on to the usual 503 from requireDatabase, and the next request tries again.
 */
const ensureDatabase: RequestHandler = async (_req, _res, next) => {
  if (mongoose.connection.readyState !== 1) {
    try {
      await connectDB();
    } catch (err) {
      console.error('[db] cannot reach MongoDB:', (err as Error).message);
    }
  }
  if (isDatabaseConnected()) {
    const run = (migrations.promise ??= migrateDatabase());
    try {
      await run;
    } catch (err) {
      if (migrations.promise === run) migrations.promise = null;
      console.error('[db] start-up migrations failed, will retry:', (err as Error).message);
    }
  }
  next();
};

const app = express();
app.use(ensureDatabase);
app.use(createApp());

export default app;
