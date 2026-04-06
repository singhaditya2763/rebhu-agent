import axios from "axios";
import qs from "querystring";

import { config } from "./config.js";
import { logger } from "./logger.js";
import { redis } from "./redis.js";
import {
  getCredentialsByTenantId,
  updateCredentialsToken,
  isTokenValid,
} from "./credentialStore.js";

/**
 * ==================== SIMPLE TOKEN HELPERS ====================
 * These simple functions make token management easy to understand
 */

/**
 * Build the Redis cache key for a tenant's token
 * @param {string} tenantId - Tenant identifier
 * @returns {string} Cache key
 */
function tenantTokenKey(tenantId) {
  return `${config.tenantTokenPrefix}:${tenantId}`;
}

/**
 * Get token from Redis cache
 * @param {string} tenantId - Tenant identifier
 * @returns {object|null} Token data or null if not cached
 */
async function getCachedToken(tenantId) {
  if (!tenantId) return null;

  const cacheKey = tenantTokenKey(tenantId);
  logger.debug("[TOKEN] Looking in cache for token", { tenantId });

  const cached = await redis.get(cacheKey);

  if (!cached) {
    logger.debug("[TOKEN] Cache miss - no token found", { tenantId });
    return null;
  }

  logger.debug("[TOKEN] Cache hit - token found", { tenantId });

  try {
    const parsed = JSON.parse(cached);
    return {
      token: parsed.token,
      tokenType: parsed.tokenType || "Bearer",
      apiBaseUrl: parsed.apiBaseUrl || null,
    };
  } catch (err) {
    logger.warn("[TOKEN] Cache data is not JSON, using raw token", {
      tenantId,
    });
    return { token: cached, tokenType: "Bearer", apiBaseUrl: null };
  }
}

/**
 * Save token to Redis cache
 * @param {string} tenantId - Tenant identifier
 * @param {string} token - The access token
 * @param {string} tokenType - Token type (e.g., "Bearer")
 * @param {string} apiBaseUrl - Optional API base URL
 * @param {number} expiresIn - Token expiration time in seconds
 */
async function cacheToken(
  tenantId,
  token,
  tokenType = "Bearer",
  apiBaseUrl = null,
  expiresIn = null,
) {
  if (!tenantId || !token) return;

  const cacheKey = tenantTokenKey(tenantId);

  // Calculate TTL (use minimum of config and API response)
  const configTtl = config.tenantTokenTtlSeconds || 3600;
  const apiTtl = expiresIn ? Math.floor(expiresIn) : null;
  const ttl = apiTtl ? Math.min(configTtl, apiTtl) : configTtl;

  logger.debug("[TOKEN] Saving token to cache", { tenantId, ttl });

  const data = { token, tokenType, apiBaseUrl };
  await redis.setex(cacheKey, ttl, JSON.stringify(data));

  logger.info("[TOKEN] Token cached successfully", { tenantId, ttl });
}

/**
 * Delete cached token for a tenant
 * @param {string} tenantId - Tenant identifier
 */
export async function deleteTenantToken(tenantId) {
  if (!tenantId) return;
  const cacheKey = tenantTokenKey(tenantId);
  logger.debug("[TOKEN] Deleting cached token", { tenantId });
  await redis.del(cacheKey);
  logger.info("[TOKEN] Token removed from cache", { tenantId });
}

/**
 * Make an OAuth token request
 * @param {string} authEndpointUrl - OAuth endpoint URL
 * @param {object} payload - Request data (grant_type, credentials, etc.)
 * @returns {object} Token response
 */
async function requestOAuthToken(authEndpointUrl, payload) {
  const endpoint = authEndpointUrl?.trim();

  if (!endpoint) {
    logger.error("[TOKEN] OAuth endpoint URL is missing");
    throw new Error("OAuth endpoint URL is required");
  }

  logger.info("[TOKEN] Making OAuth request", {
    grantType: payload.grant_type,
  });

  const startTime = Date.now();

  try {
    const response = await axios.post(endpoint, qs.stringify(payload), {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });

    const latency = Date.now() - startTime;
    logger.info("[TOKEN] OAuth request succeeded", {
      grantType: payload.grant_type,
      latencyMs: latency,
    });

    return response.data;
  } catch (error) {
    const latency = Date.now() - startTime;
    logger.error("[TOKEN] OAuth request failed", {
      grantType: payload.grant_type,
      status: error.response?.status,
      error: error.message,
      latencyMs: latency,
    });
    throw error;
  }
}

/**
 * Login using client credentials (OAuth client_credentials flow)
 * @param {object} credentials - Tenant credentials from database
 * @returns {object} Updated credentials with new token
 */
async function loginWithClientCredentials(credentials) {
  if (!credentials?.client_id || !credentials?.client_secret) {
    logger.error("[TOKEN] Client ID or Secret is missing");
    throw new Error("Client ID and Secret are required for login");
  }

  logger.info("[TOKEN] Logging in with client credentials", {
    tenantId: credentials.tenantId,
  });

  const tokenResponse = await requestOAuthToken(credentials.auth_endpoint_url, {
    grant_type: "client_credentials",
    client_id: credentials.client_id,
    client_secret: credentials.client_secret,
  });

  logger.info("[TOKEN] Login successful", {
    tenantId: credentials.tenantId,
    expiresIn: tokenResponse.expires_in,
  });

  return updateCredentialsToken(credentials, tokenResponse);
}

/**
 * Refresh access token using refresh_token
 * @param {object} credentials - Tenant credentials from database
 * @returns {object|null} Updated credentials or null if refresh fails
 */
async function refreshToken(credentials) {
  if (!credentials?.refresh_token) {
    logger.debug("[TOKEN] No refresh token available, skipping refresh", {
      tenantId: credentials?.tenantId,
    });
    return null;
  }

  logger.info("[TOKEN] Refreshing access token", {
    tenantId: credentials.tenantId,
  });

  try {
    const tokenResponse = await requestOAuthToken(
      credentials.auth_endpoint_url,
      {
        grant_type: "refresh_token",
        refresh_token: credentials.refresh_token,
      },
    );

    logger.info("[TOKEN] Token refreshed successfully", {
      tenantId: credentials.tenantId,
    });

    return updateCredentialsToken(credentials, tokenResponse);
  } catch (error) {
    const status = error.response?.status;

    // 400/401 means refresh token is invalid - need fresh login
    if (status === 400 || status === 401) {
      logger.warn("[TOKEN] Refresh token is invalid, will do fresh login", {
        tenantId: credentials.tenantId,
      });
      return null; // Signal to do fresh login
    }

    // Other errors - throw
    logger.error("[TOKEN] Refresh failed with unexpected error", {
      tenantId: credentials.tenantId,
      status,
      error: error.message,
    });
    throw error;
  }
}

/**
 * ==================== MAIN PUBLIC API ====================
 * Use this function to get tokens for a tenant
 */

/**
 * Get a valid OAuth token for a tenant
 * Tries cache → database → refresh → fresh login
 *
 * @param {string} tenantId - Tenant identifier
 * @param {object} options - Options object
 * @param {boolean} options.forceLogin - Skip cache and DB, force fresh login
 * @returns {object} Result with ok, token, tokenType, apiBaseUrl, from, error
 */ export async function obtainTokenForTenant(tenantId, options = {}) {
  const { forceLogin = false } = options;

  if (!tenantId) {
    logger.error("[TOKEN] Failed: tenantId is missing");
    return { ok: false, reason: "missing_tenant_id" };
  }

  logger.info("[TOKEN] Getting token for tenant", { tenantId, forceLogin });

  try {
    // ===== STEP 1: Check Cache (if not forcing login) =====
    if (!forceLogin) {
      logger.debug("[TOKEN] Checking cache...", { tenantId });
      const cached = await getCachedToken(tenantId);

      if (cached?.token) {
        logger.info("[TOKEN] Token found in cache!", { tenantId });
        return {
          ok: true,
          token: cached.token,
          tokenType: cached.tokenType,
          apiBaseUrl: cached.apiBaseUrl,
          from: "cache",
        };
      }
    } else {
      logger.debug("[TOKEN] Skipping cache (forceLogin=true)", { tenantId });
    }

    // ===== STEP 2: Load from Database =====
    logger.debug("[TOKEN] Loading credentials from database...", { tenantId });
    const credentials = await getCredentialsByTenantId(tenantId);

    if (!credentials) {
      logger.error("[TOKEN] Failed: No credentials found in database", {
        tenantId,
      });
      return { ok: false, reason: "credentials_not_found" };
    }

    logger.debug("[TOKEN] Credentials loaded from database", { tenantId });

    // ===== STEP 3: Check if DB Token is Valid (if not forcing login) =====
    if (!forceLogin && isTokenValid(credentials)) {
      logger.info("[TOKEN] Token in database is still valid", { tenantId });

      // Cache it for future use
      await cacheToken(
        tenantId,
        credentials.token,
        credentials.token_type || "Bearer",
        credentials.api_base_url,
        credentials.expires_in,
      );

      return {
        ok: true,
        token: credentials.token,
        tokenType: credentials.token_type || "Bearer",
        apiBaseUrl: credentials.api_base_url,
        from: "database",
      };
    }

    // ===== STEP 4: Try to Refresh Token =====
    logger.debug("[TOKEN] Attempting to refresh token...", { tenantId });
    let newCreds = await refreshToken(credentials);

    // ===== STEP 5: If Refresh Failed, Do Fresh Login =====
    if (!newCreds) {
      logger.debug(
        "[TOKEN] Refresh unavailable or failed, doing fresh login...",
        { tenantId },
      );
      newCreds = await loginWithClientCredentials(credentials);
    }

    // ===== STEP 6: Cache the New Token =====
    logger.debug("[TOKEN] Caching new token...", { tenantId });
    await cacheToken(
      tenantId,
      newCreds.token,
      newCreds.token_type || "Bearer",
      newCreds.api_base_url,
      newCreds.expires_in,
    );

    logger.info("[TOKEN] Token obtained successfully!", { tenantId });

    return {
      ok: true,
      token: newCreds.token,
      tokenType: newCreds.token_type || "Bearer",
      apiBaseUrl: newCreds.api_base_url,
      from: "login",
    };
  } catch (error) {
    logger.error("[TOKEN] Failed to get token", {
      tenantId,
      error: error.message,
    });

    return {
      ok: false,
      reason: "token_error",
      error: error.message,
    };
  }
}
