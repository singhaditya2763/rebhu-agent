export const config = {
  redisUrl: process.env.REDIS_URL || "redis://127.0.0.1:6379",
  taskStream: process.env.AGENT_TASK_STREAM || "rebhu:agent:tasks",
  resultsStream: process.env.AGENT_RESULTS_STREAM || "rebhu:agent:results",
  consumerGroup: process.env.AGENT_CONSUMER_GROUP || "rebhu-agent-group",
  consumerName: process.env.AGENT_CONSUMER_NAME || "worker-1",
  dedupeTtlSeconds: Number(process.env.AGENT_DEDUPE_TTL_SECONDS || 1800),
  maxAttempts: Number(process.env.AGENT_MAX_ATTEMPTS || 5),
  backoffMs: Number(process.env.AGENT_BACKOFF_MS || 2000),
  storeErrorLog:
    String(process.env.AGENT_STORE_ERROR_LOG || "").toLowerCase() === "true",
  errorTtlSeconds: Number(process.env.AGENT_ERROR_TTL_SECONDS || 7200),
  rebhuBaseUrl: (
    process.env.REBHU_BASE_URL || "https://dummy-api-nine-indol.vercel.app"
  ).replace(/\/+$/, ""),
  rebhuApiPrefix: (process.env.REBHU_API_PREFIX || "/api/v1").replace(
    /\/+$/,
    "",
  ),
  apiToken: process.env.API_TOKEN || null,
  tokenUrl: process.env.AGENT_TOKEN_URL || null,
  clientId: process.env.AGENT_CLIENT_ID || null,
  clientSecret: process.env.AGENT_CLIENT_SECRET || null,
  refreshToken: process.env.AGENT_REFRESH_TOKEN || null,
  tokenExpiryMarginMs: Number(
    process.env.AGENT_TOKEN_EXPIRY_MARGIN_MS || 60000,
  ),
  tenantTokenTtlSeconds: Number(
    process.env.AGENT_TENANT_TOKEN_TTL_SECONDS || 3600,
  ),
  tenantTokenPrefix:
    process.env.AGENT_TENANT_TOKEN_PREFIX || "rebhu:agent:tenant-token",
  // Enable verbose logging of decrypted auth + payload (prints line by line)
  logDecryptedDetails:
    String(process.env.AGENT_LOG_DECRYPTED_DETAILS || "").toLowerCase() ===
    "true",
  // MySQL connection settings
  dbHost: process.env.DB_HOST || "localhost",
  dbUser: process.env.DB_USER || "root",
  dbPass: process.env.DB_PASS || "",
  dbPort: Number(process.env.DB_PORT || 3306),
  dbNameEsl: process.env.DB_NAME_ESL || "esl_db_dev",
  dbNameInventory: process.env.DB_NAME_INVENTORY || "esl_inventory_db_dev",
  dbConnLimit: Number(process.env.DB_CONN_LIMIT || 10),
  jobStoreTtlSeconds: Number(process.env.AGENT_JOB_TTL_SECONDS || 86400),
};
