import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";

// Get the directory path of the current file (ESM alternative to __dirname)
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const envPath = path.resolve(__dirname, "..", ".env");

// Load environment variables from .env file before importing any other modules
// This ensures config.js gets access to DB_PASS and other env vars
console.log(`[STARTUP] Loading environment from: ${envPath}`);
const result = dotenv.config({ path: envPath });
if (result.error) {
  console.warn(
    `[STARTUP] Warning: Could not load .env file: ${result.error.message}`,
  );
} else {
  console.log(`[STARTUP] Successfully loaded .env file`);
  console.log(
    `[STARTUP] Loaded variables: ${Object.keys(result.parsed || {}).length}`,
  );
}

// Use async IIFE to dynamically import modules AFTER dotenv.config()
// This ensures all modules see the loaded environment variables
(async () => {
  const { startConsumer } = await import("./consumer.js");
  const { initDb } = await import("./db.js");
  const { logger } = await import("./logger.js");

  /**
   * Main entry point for the worker agent
   * Initializes database, Redis, and starts the consumer to process tasks
   */
  async function main() {
    try {
      logger.info("[STARTUP] Initializing worker agent...");
      logger.debug("[STARTUP] Step 1: Connecting to databases");
      logger.debug("[STARTUP] Database config", {
        host: process.env.DB_HOST,
        port: process.env.DB_PORT,
        user: process.env.DB_USER,
        db_pass_set: Boolean(process.env.DB_PASS),
        db_pass_value: process.env.DB_PASS ? "[SET]" : "[NOT SET]",
      });

      // Initialize database pools for ESL and Inventory databases
      await initDb();

      logger.debug("[STARTUP] Step 2: Starting consumer");
      // Start the Redis consumer to listen for and process tasks
      await startConsumer();
    } catch (err) {
      logger.error(
        { err, errorMessage: err.message, errorCode: err.code },
        "[STARTUP] FATAL: Failed to start worker agent",
      );

      // Provide helpful error message for database connection errors
      if (err.code === "ER_ACCESS_DENIED_ERROR") {
        console.error(
          "\n" +
            "╔════════════════════════════════════════════════════════════════╗\n" +
            "║  DATABASE CONNECTION ERROR                                     ║\n" +
            "╠════════════════════════════════════════════════════════════════╣\n" +
            "║  The application cannot connect to MySQL.                     ║\n" +
            "║                                                                ║\n" +
            "║  REQUIRED ENVIRONMENT VARIABLES:                              ║\n" +
            "║  - DB_HOST     (default: localhost)                           ║\n" +
            "║  - DB_PORT     (default: 3306)                                ║\n" +
            "║  - DB_USER     (default: root)                                ║\n" +
            "║  - DB_PASS     (REQUIRED - database password)                 ║\n" +
            "║  - DB_NAME_ESL (default: esl_db_dev)                          ║\n" +
            "║  - DB_NAME_INVENTORY (default: esl_inventory_db_dev)          ║\n" +
            "║                                                                ║\n" +
            "║  SETUP INSTRUCTIONS:                                          ║\n" +
            "║  1. Create a .env file in the agent root directory            ║\n" +
            "║  2. Add the following variables:                              ║\n" +
            "║     DB_HOST=localhost                                         ║\n" +
            "║     DB_PORT=3306                                              ║\n" +
            "║     DB_USER=root                                              ║\n" +
            "║     DB_PASS=your_mysql_password                               ║\n" +
            "║     DB_NAME_ESL=esl_db_dev                                    ║\n" +
            "║     DB_NAME_INVENTORY=esl_inventory_db_dev                    ║\n" +
            "║  3. Restart the application                                   ║\n" +
            "║                                                                ║\n" +
            "╚════════════════════════════════════════════════════════════════╝\n",
        );
      }
      process.exit(1);
    }
  }

  await main();
})();
