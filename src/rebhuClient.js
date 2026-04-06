import axios from "axios";
import { randomUUID } from "crypto";
import { config } from "./config.js";
import { logger } from "./logger.js";

/**
 * ==================== SIMPLE API HELPERS ====================
 * These simple functions make it easy to understand and modify the code
 */

/**
 * Get the API base URL
 * @param {string} baseUrlOverride - Optional custom base URL
 * @returns {string} The API base URL
 */
function getApiBaseUrl(baseUrlOverride) {
  // Use custom URL or default from config
  const baseUrl = baseUrlOverride || config.rebhuBaseUrl;

  // Add API prefix if not already present
  if (baseUrl.includes("/api/")) {
    return baseUrl;
  }

  return baseUrl + (config.rebhuApiPrefix || "/api/v1");
}

/**
 * Get the URL for updating a single ESL record
 * @param {string} baseUrl - The API base URL
 * @returns {string} The single update endpoint URL
 */
function getSingleUpdateUrl(baseUrl) {
  return `${baseUrl}/esl/update`;
}

/**
 * Get the URL for updating multiple ESL records (batch)
 * @param {string} baseUrl - The API base URL
 * @returns {string} The batch update endpoint URL
 */
function getBatchUpdateUrl(baseUrl) {
  return `${baseUrl}/esl/batch-update`;
}

/**
 * Create HTTP headers with authentication token
 * @param {string} token - OAuth access token
 * @param {string} tokenType - Token type (default: "Bearer")
 * @returns {object} HTTP headers
 */
function createHeaders(token, tokenType = "Bearer") {
  return {
    "Content-Type": "application/json",
    Authorization: token ? `${tokenType} ${token}` : undefined,
  };
}

/**
 * Make a simple POST request to an endpoint
 * @param {string} url - Full endpoint URL
 * @param {object} headers - HTTP headers
 * @param {object} payload - Request body data
 * @returns {object} Response with status, data, latency
 */
async function makePostRequest(url, headers, payload) {
  const startTime = Date.now();
  const latency = () => Date.now() - startTime;

  try {
    logger.info("[API] Making POST request", {
      url,
      hasToken: Boolean(headers.Authorization),
    });

    // Console log the payload before hitting the API
    console.log("\n========== API PAYLOAD ==========");
    console.log("Endpoint:", url);
    console.log("Payload:", JSON.stringify(payload, null, 2));
    console.log("================================\n");

    const response = await axios.post(url, payload, { headers });

    logger.info("[API] POST request succeeded", {
      url,
      status: response.status,
      latencyMs: latency(),
    });

    return {
      ok: true,
      status: response.status,
      data: response.data,
      latencyMs: latency(),
    };
  } catch (error) {
    const responseStatus = error.response?.status || null;
    const responseData = error.response?.data || null;
    const responseMsg =
      (responseData && (responseData.message || responseData.error)) ||
      error.message;

    // Console surface full failure payload for quick debugging
    console.error("\n========== API ERROR ==========");
    console.error("Endpoint:", url);
    console.error("Status:", responseStatus);
    console.error("Message:", responseMsg);
    console.error("Response Body:", JSON.stringify(responseData, null, 2));
    console.error("LatencyMs:", latency());
    console.error("================================\n");

    logger.error("[API] POST request failed", {
      url,
      status: responseStatus,
      error: responseMsg,
      responseBody: responseData,
      latencyMs: latency(),
    });

    return {
      ok: false,
      status: responseStatus,
      data: responseData,
      error: responseMsg,
      latencyMs: latency(),
    };
  }
}

/**
 * ==================== PAYLOAD PREPARATION ====================
 * Format payloads according to Rebhu API requirements
 */

/**
 * Prepare single ESL update payload for Rebhu API
 * Transforms input data into expected format
 * @param {object} data - Input data with esl_id, template_id, payload, etc.
 * @returns {object} Formatted payload for API
 */
function prepareSinglePayload(data) {
  logger.debug("[PAYLOAD] Preparing single ESL update payload", {
    hasEslId: !!data?.esl_id,
    hasTemplateId: !!data?.template_id,
    command: data?.command || data?.payload?.command || null,
    displayType: data?.display_type || data?.payload?.display_type || null,
  });

  const payload = {
    site_id: data.site_id || null,
    esl_id: data.esl_id,
    template_id: data.template_id,
    display_mode: data.display_mode || "immediate",
    display_type: data.display_type || data.payload?.display_type || null,
    payload: data.payload || {},
  };

  // Add command if present
  if (data.command) {
    payload.command = data.command;
  } else if (data.payload?.command) {
    payload.command = data.payload.command;
  }

  return payload;
}

/**
 * Prepare batch ESL update payload for Rebhu API
 * Transforms input items into expected batch format
 * @param {array} items - Array of items to update
 * @param {string} siteId - Site ID for batch operation
 * @param {string} command - Command type (e.g., "update_display", "update_image")
 * @param {string} displayType - Display type (e.g., "2.9_bw_184x088")
 * @returns {object} Formatted batch payload for API
 */
function prepareBatchPayload(
  items,
  siteId,
  command,
  displayType,
  batchId = null,
) {
  logger.debug("[PAYLOAD] Preparing batch ESL update payload", {
    itemCount: items?.length || 0,
    siteId,
    command,
    displayType,
    batchId,
  });

  // Strip display_type off each item defensively; it should only exist at the top level.
  const sanitizedItems = (items || []).map((item) => {
    const { display_type, ...rest } = item || {};
    return rest;
  });

  const formattedItems = sanitizedItems.map((item) => {
    // For display_image we must forward image_index/display_index and omit template/payload.
    if (String(command || "").toLowerCase() === "display_image") {
      return {
        esl_id: item.esl_id,
        image_index: item.image_index ?? 0,
        display_index: item.display_index ?? 0,
      };
    }
    // Default path for update_image / update_display
    return {
      esl_id: item.esl_id,
      template_id: item.template_id,
      payload: item.payload || {},
    };
  });

  return {
    site_id: siteId || null,
    command: command || null,
    // display_type is not applicable to display_image
    ...(String(command || "").toLowerCase() === "display_image"
      ? {}
      : { display_type: displayType || null }),
    ...(String(command || "").toLowerCase() === "update_image"
      ? {}
      : batchId
        ? { batch_id: batchId }
        : {}),
    items: formattedItems,
  };
}

/**
 * ==================== PUBLIC API FUNCTIONS ====================
 * Use these functions in your application
 */

/**
 * Update a single ESL record
 * @param {object} payload - The record data to update
 * @param {string} token - OAuth access token
 * @param {string} tokenType - Token type (default: "Bearer")
 * @param {string} baseUrl - Optional custom API base URL
 * @returns {object} Result with ok, status, data, and error info
 */
export async function updateSingleEsl(
  payload,
  token,
  tokenType = "Bearer",
  baseUrl = null,
) {
  try {
    // Step 1: Get the endpoint URL
    const apiBase = getApiBaseUrl(baseUrl);
    const url = getSingleUpdateUrl(apiBase);

    logger.debug("[API] updateSingleEsl: Starting", {
      url,
      hasToken: Boolean(token),
    });

    // Step 2: Create headers with token
    const headers = createHeaders(token, tokenType);

    // Step 3: Prepare payload in Rebhu format
    const formattedPayload = prepareSinglePayload(payload);
    logger.debug("[API] updateSingleEsl: Payload formatted", {
      site_id: formattedPayload.site_id,
      esl_id: formattedPayload.esl_id,
    });

    // Step 4: Make the request
    const result = await makePostRequest(url, headers, formattedPayload);

    // Normalise IDs so downstream always has a job/task id even if the API
    // times out or omits them.
    const jobId =
      result.data?.data?.job_id || result.data?.job_id || randomUUID();
    const taskId =
      result.data?.data?.task_id || result.data?.task_id || randomUUID();
    const totalCount =
      result.data?.data?.total_count || result.data?.total_count || 1;

    const response = {
      ok: result.ok,
      status: result.status,
      error: result.error,
      latencyMs: result.latencyMs,
      endpoint: url,
      data: {
        job_id: jobId,
        task_id: taskId,
        status: result.ok ? "success" : "pending",
        total_count: totalCount,
        raw: result.data ?? null,
      },
    };

    if (result.ok) {
      logger.info("[API] updateSingleEsl: SUCCESS", {
        jobId,
        latencyMs: result.latencyMs,
      });
    } else {
      logger.error("[API] updateSingleEsl: FAILED", {
        status: result.status,
        error: result.error,
      });
    }

    return response;
  } catch (err) {
    logger.error("[API] updateSingleEsl: Exception", { error: err.message });
    return {
      ok: false,
      status: null,
      error: err.message,
      latencyMs: 0,
      endpoint: null,
      data: null,
    };
  }
}

/**
 * Update multiple ESL records (batch)
 * @param {array} items - Array of records to update
 * @param {string} token - OAuth access token
 * @param {string} tokenType - Token type (default: "Bearer")
 * @param {string} baseUrl - Optional custom API base URL
 * @returns {object} Result with ok, status, data, and error info
 */
export async function updateBatchEsl(
  payload,
  token,
  tokenType = "Bearer",
  baseUrl = null,
) {
  try {
    // Step 1: Get the endpoint URL
    const apiBase = getApiBaseUrl(baseUrl);
    const url = getBatchUpdateUrl(apiBase);

    const items = payload?.items || [];
    logger.debug("[API] updateBatchEsl: Starting", {
      url,
      itemCount: items?.length || 0,
      hasToken: Boolean(token),
    });

    // Step 2: Create headers with token
    const headers = createHeaders(token, tokenType);

    // Step 3: Prepare batch payload in Rebhu format
    // Extract site_id, command, and display_type from items or context
    const siteId =
      payload?.site_id ||
      items?.[0]?.site_id ||
      items?.[0]?.payload?.site_id ||
      null;
    const command =
      payload?.command ||
      items?.[0]?.command ||
      items?.[0]?.payload?.command ||
      null;
    const displayType =
      payload?.display_type ||
      items?.[0]?.display_type ||
      items?.[0]?.payload?.display_type ||
      null;
    const batchId =
      payload?.batch_id ||
      items?.[0]?.batch_id ||
      items?.[0]?.payload?.batch_id ||
      null;

    const formattedPayload = prepareBatchPayload(
      items,
      siteId,
      command,
      displayType,
      batchId,
    );
    logger.debug("[API] updateBatchEsl: Payload formatted", {
      site_id: formattedPayload.site_id,
      command: formattedPayload.command,
      display_type: formattedPayload.display_type,
      itemCount: formattedPayload.items?.length,
    });

    // Step 4: Make the request
    const result = await makePostRequest(url, headers, formattedPayload);

    console.log("Rebhu API response:", {
      status: result.status,
      data: result.data,
      error: result.error,
    });
    const jobId =
      result.data?.data?.job_id || result.data?.job_id 
    const taskId =
      result.data?.data?.task_id || result.data?.task_id 
    const totalCount =
      result.data?.data?.total_count ||
      result.data?.total_count ||
      formattedPayload.items?.length ||
      0;

    const response = {
      ok: result.ok,
      status: result.status,
      error: result.error,
      latencyMs: result.latencyMs,
      endpoint: url,
      data: {
        job_id: jobId,
        task_id: taskId,
        status: result.ok ? "success" : "pending",
        total_count: totalCount,
        raw: result.data ?? null,
      },
    };

    if (result.ok) {
      logger.info("[API] updateBatchEsl: SUCCESS", {
        jobId,
        totalCount,
        latencyMs: result.latencyMs,
      });
    } else {
      logger.error("[API] updateBatchEsl: FAILED", {
        status: result.status,
        error: result.error,
      });
    }

    return response;
  } catch (err) {
    logger.error("[API] updateBatchEsl: Exception", { error: err.message });
    return {
      ok: false,
      status: null,
      error: err.message,
      latencyMs: 0,
      endpoint: null,
      data: null,
    };
  }
}

/**
 * Generic API call - Choose between single or batch
 * (This is the wrapper function used by the consumer)
 * @param {object} options - Configuration object
 * @param {string} options.type - "single" or "batch"
 * @param {string} options.command - Command type
 * @param {object} options.payload - Request data
 * @param {string} options.token - OAuth token
 * @param {string} options.tokenType - Token type (default: "Bearer")
 * @param {string} options.baseUrl - Optional custom base URL
 * @returns {object} Result object
 */
export async function callRebhu({
  type,
  command,
  payload,
  token,
  tokenType = "Bearer",
  baseUrl,
}) {
  try {
    // Determine if this is a single or batch operation
    const isSingle =
      String(type || "").toUpperCase() === "SINGLE" ||
      String(command || "").toLowerCase() === "single";

    logger.info("[API] callRebhu: Routing request", {
      type,
      command,
      isSingle,
    });

    if (isSingle) {
      // Single record update
      return await updateSingleEsl(payload, token, tokenType, baseUrl);
    } else {
      // Batch update (payload already includes site_id / command / display_type)
      return await updateBatchEsl(payload, token, tokenType, baseUrl);
    }
  } catch (err) {
    logger.error("[API] callRebhu: Exception", { error: err.message });
    return {
      ok: false,
      status: null,
      data: null,
      error: err.message,
      latencyMs: 0,
      endpoint: null,
    };
  }
}
