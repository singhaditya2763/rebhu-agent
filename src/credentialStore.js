import { getEslPool } from "./db.js";
import { logger } from "./logger.js";
import { config } from "./config.js";
import { randomUUID } from "crypto";

const TOKEN_EXPIRY_SKEW_MS = config.tokenExpiryMarginMs || 60000;
const TABLE = "esl_rebhu_credentials_table";

// Trim trailing slashes and normalise auth URL.
function normalizeUrl(url) {
  return String(url || "")
    .trim()
    .replace(/\/+$/, "");
}

// Ensure we hit the OAuth token endpoint even if base URL is provided.
function resolveAuthEndpointUrl(authEndpointUrl) {
  const base = normalizeUrl(authEndpointUrl);
  if (!base) return "";
  const lowerBase = base.toLowerCase();
  // Don't add suffix if URL already ends with /token or /oauth/token
  if (lowerBase.endsWith("/oauth/token") || lowerBase.endsWith("/token"))
    return base;
  return `${base}/oauth/token`;
}

// Decide whether a stored token is still usable (with skew).
function isTokenValid(row) {
  if (!row?.token) return false;
  const expiresIn = Number(row.expires_in || 0);
  const acquiredAt = Number(row.token_acquired_at || 0);
  if (!expiresIn || !acquiredAt) return false;
  const expiresAt = acquiredAt + expiresIn * 1000;
  return expiresAt - Date.now() > TOKEN_EXPIRY_SKEW_MS;
}

// Fetch credentials for a tenant from MySQL.
export async function getCredentialsByTenantId(tenantId) {
  if (!tenantId) return null;
  const pool = getEslPool();
  const [rows] = await pool.query(
    `SELECT * FROM ${TABLE} WHERE tenantId = ? LIMIT 1`,
    [String(tenantId)],
  );
  return rows?.[0] || null;
}

// Persist new token metadata back to MySQL for auditing and reuse.
export async function updateCredentialsToken(row, tokenResponse) {
  if (!row?.id) return null;
  const pool = getEslPool();
  const updatePayload = {
    token: tokenResponse.access_token || null,
    refresh_token: tokenResponse.refresh_token || row.refresh_token || null,
    expires_in: tokenResponse.expires_in ?? row.expires_in ?? null,
    token_type: tokenResponse.token_type || row.token_type || "Bearer",
    token_acquired_at: Date.now(),
    updated_at: new Date(),
  };
  await pool.query(
    `UPDATE ${TABLE} SET token = ?, refresh_token = ?, expires_in = ?, token_type = ?, token_acquired_at = ?, updated_at = ? WHERE id = ?`,
    [
      updatePayload.token,
      updatePayload.refresh_token,
      updatePayload.expires_in,
      updatePayload.token_type,
      updatePayload.token_acquired_at,
      updatePayload.updated_at,
      row.id,
    ],
  );
  logger.info("[AGENT] Persisted Rebhu token to DB", {
    tenantId: row.tenantId,
    credentialsId: row.id,
    hasToken: Boolean(updatePayload.token),
  });
  return { ...row, ...updatePayload };
}

/**
 * Store ESL task job response in database
 * @param {object} taskData - Task information including task_id, tenant_id, etc.
 * @param {object} result - API response result
 * @returns {object} Database insertion result
 */
export async function storeTaskResponse(taskData, result) {
  // Check if we have the basic required fields
  const taskId = taskData?.task_id;

  if (!taskId) {
    logger.warn("[DB] Cannot store task response - missing task_id", {
      receivedKeys: taskData ? Object.keys(taskData) : [],
      taskData: taskData ? JSON.stringify(taskData).substring(0, 200) : null,
    });
    return null;
  }

  const pool = getEslPool();
  const tableName = "esl_device_tasks_job";

  try {
    // Extract job_id from real response
    const rebhuJobId = result.data?.data?.job_id || result.data?.job_id || null;
    const statusVal = result.ok ? "COMPLETED" : "FAILED";
    const taskStatusVal = result.ok ? "SUCCESS" : "FAILED";

    const insertPayload = {
      tenant_id:
        taskData.tenantId ||
        taskData.tenant_id ||
        taskData.payload?.tenant_id ||
        null,
      store_id: taskData.store_id || taskData.payload?.store_id || null,
      site_id: taskData.site_id || taskData.payload?.site_id || null,
      schedule_id:
        taskData.schedule_job_id ||
        taskData.payload?.schedule_job_id ||
        null,
      job_exe_id:
        taskData.job_exe_id ||
        taskData.payload?.job_exe_id ||
        taskData.schedule_job_id ||
        null,
      device_task_id:
        taskData.device_task_id ||
        taskData.task_id ||
        taskData.payload?.job_executed_id ||
        taskData.payload?.device_task_id ||
        null,
      rebhu_job_id: rebhuJobId,
      status: statusVal,
      task_status: taskStatusVal,
      payload_data: JSON.stringify(taskData.payload || {}),
      last_error: result.error || null,
      created_at: new Date(),
      updated_at: new Date(),
    };

    logger.debug("[DB] Storing task response", {
      taskId,
      rebhuJobId,
      status: insertPayload.status,
      tenantId: insertPayload.tenant_id,
    });

    // Console log the insert payload for debugging
    console.log("\n========== DB INSERT PAYLOAD ==========");
    console.log("Table:", tableName);
    console.log("Insert Payload:", JSON.stringify(insertPayload, null, 2));
    console.log("========================================\n");

    const query = `
      INSERT INTO ${tableName} (
        tenant_id, store_id, site_id, schedule_id, job_exe_id, device_task_id,
        rebhu_job_id, status, task_status, payload_data,
        last_error, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
      ON DUPLICATE KEY UPDATE
        rebhu_job_id = VALUES(rebhu_job_id),
        status = VALUES(status),
        task_status = VALUES(task_status),
        payload_data = VALUES(payload_data),
        last_error = VALUES(last_error),
        updated_at = VALUES(updated_at)
    `;

    console.log("Executing query:", query);
    const values = [
      insertPayload.tenant_id,
      insertPayload.store_id,
      insertPayload.site_id,
      insertPayload.schedule_id,
      insertPayload.job_exe_id,
      insertPayload.device_task_id,
      insertPayload.rebhu_job_id,
      insertPayload.status,
      insertPayload.task_status,
      insertPayload.payload_data,
      insertPayload.last_error,
      insertPayload.created_at,
      insertPayload.updated_at,
    ];
    console.log("Values:", values);

    await pool.query(query, values);

    logger.info("[DB] Task response stored successfully", {
      taskId,
      rebhuJobId: insertPayload.rebhu_job_id,
      status: insertPayload.status,
    });

    return insertPayload;
  } catch (err) {
    console.error("\n========== DB INSERT ERROR ==========");
    console.error("Error Message:", err.message);
    console.error("SQL State:", err.sqlState);
    console.error("SQL Error:", err.sqlMessage);
    console.error("Error Code:", err.code);
    console.error("Errno:", err.errno);
    console.error("Full Error:", err);
    console.error("======================================\n");

    logger.error("[DB] Failed to store task response", {
      taskId,
      errorMessage: err.message,
      sqlError: err.sqlMessage,
      errorCode: err.code,
    });
    return null;
  }
}

export { resolveAuthEndpointUrl, isTokenValid, normalizeUrl };
