import Redis from "ioredis";
import { config } from "./config.js";
import { logger } from "./logger.js";

export const redis = new Redis(config.redisUrl, {
  maxRetriesPerRequest: null,
});

redis.on("connect", () => logger.info("[AGENT] Redis connected"));
redis.on("error", (err) =>
  logger.error({ err }, "[AGENT] Redis connection error")
);
