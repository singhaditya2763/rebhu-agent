import pino from "pino";

/**
 * Logger configuration
 * Uses pino for structured JSON logging
 * Supports development mode with pretty-printed output
 */
const level = process.env.LOG_LEVEL || "info";

// Create logger instance with environment-appropriate transport
export const logger = pino({
  level,
  // In development, use pino-pretty for human-readable output
  // In production, output structured JSON logs
  transport:
    process.env.NODE_ENV === "development"
      ? { target: "pino-pretty", options: { translateTime: true } }
      : undefined,
});
