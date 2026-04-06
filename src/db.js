import mysql from "mysql2/promise";
import { config } from "./config.js";
import { logger } from "./logger.js";

let eslPool;
let inventoryPool;

function buildPool(database) {
  return mysql.createPool({
    host: config.dbHost,
    user: config.dbUser,
    password: config.dbPass,
    database,
    port: config.dbPort,
    waitForConnections: true,
    connectionLimit: config.dbConnLimit,
    queueLimit: 0,
  });
}

async function pingPool(name, pool) {
  try {
    logger.debug(`[DB] Pinging ${name} database connection...`);
    const [rows] = await pool.query("SELECT 1 AS ok");
    logger.info(`[DB] ${name} ping SUCCESS`, { ok: rows?.[0]?.ok });
  } catch (err) {
    logger.error(
      { err, poolName: name },
      `[DB] ${name} connection test FAILED`,
    );
    throw err;
  }
}

export async function initDb() {
  logger.info("[DB] Initializing database pools", {
    host: config.dbHost,
    port: config.dbPort,
    user: config.dbUser,
    hasPassword: Boolean(config.dbPass),
    passwordLength: config.dbPass?.length || 0,
    eslDb: config.dbNameEsl,
    inventoryDb: config.dbNameInventory,
  });

  if (!config.dbPass) {
    logger.warn(
      "[DB] WARNING: Database password is empty (DB_PASS env var not set)",
    );
  }

  try {
    logger.debug("[DB] Creating ESL pool...");
    eslPool = buildPool(config.dbNameEsl);
    logger.debug("[DB] Creating Inventory pool...");
    inventoryPool = buildPool(config.dbNameInventory);

    logger.debug("[DB] Testing pool connections...");
    await Promise.all([
      pingPool("esl", eslPool),
      pingPool("inventory", inventoryPool),
    ]);

    logger.info("[DB] MySQL pools initialized successfully", {
      host: config.dbHost,
      port: config.dbPort,
      eslDb: config.dbNameEsl,
      inventoryDb: config.dbNameInventory,
    });
  } catch (err) {
    logger.error(
      {
        err,
        config: {
          host: config.dbHost,
          port: config.dbPort,
          user: config.dbUser,
          hasPassword: Boolean(config.dbPass),
          eslDb: config.dbNameEsl,
          inventoryDb: config.dbNameInventory,
        },
      },
      "[DB] FATAL: Database initialization failed",
    );
    throw err;
  }
}

export function getEslPool() {
  if (!eslPool) throw new Error("ESL DB pool not initialized");
  return eslPool;
}

export function getInventoryPool() {
  if (!inventoryPool) throw new Error("Inventory DB pool not initialized");
  return inventoryPool;
}
