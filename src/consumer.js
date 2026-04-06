import { redis } from "./redis.js";
import { logger } from "./logger.js";
import { config } from "./config.js";
import { callRebhu } from "./rebhuClient.js";
import { obtainTokenForTenant, deleteTenantToken } from "./tokenVault.js";
import { storeTaskResponse } from "./credentialStore.js";

async function ensureGroup() {
  try {
    logger.debug("[CONSUMER] Step 1: Attempting to create consumer group", {
      stream: config.taskStream,
      group: config.consumerGroup,
    });
    await redis.xgroup(
      "CREATE",
      config.taskStream,
      config.consumerGroup,
      "$",
      "MKSTREAM",
    );
    logger.info("[CONSUMER] Step 1 SUCCESS: Created consumer group", {
      stream: config.taskStream,
      group: config.consumerGroup,
    });
  } catch (err) {
    if (err.message && err.message.includes("BUSYGROUP")) {
      logger.debug("[CONSUMER] Step 1 INFO: Consumer group already exists", {
        stream: config.taskStream,
        group: config.consumerGroup,
      });
    } else {
      logger.warn(
        "[CONSUMER] Step 1 WARNING: Unexpected error creating group",
        {
          stream: config.taskStream,
          group: config.consumerGroup,
          error: err.message,
        },
      );
    }
  }
}

function logObjectLines(title, obj, taskId) {
  const lines = JSON.stringify(obj ?? {}, null, 2).split("\n");
  logger.info(`#################### [AGENT] ${title} ####################`, {
    taskId,
  });
  lines.forEach((line, idx) => {
    logger.info(`[${title}][${idx + 1}] ${line}`, { taskId });
  });
}

async function handleEntry(id, fields) {
  const raw = fields[1];
  let envelope;
  logger.debug("[TASK] Step 1: Received task entry from queue", {
    entryId: id,
    rawDataLength: raw?.length,
  });

  try {
    logger.debug("[TASK] Step 2: Parsing JSON envelope", { entryId: id });
    envelope = JSON.parse(raw);
    logger.debug("[TASK] Step 2 SUCCESS: Envelope parsed", {
      taskId: envelope.task_id,
      entryId: id,
    });
  } catch (err) {
    logger.error(
      {
        id,
        err,
        rawDataSample: raw?.substring(0, 200),
      },
      "[TASK] Step 2 FAILED: Failed to parse envelope, dropping task",
    );
    logger.debug("[TASK] Step 3: Acknowledging failed task", { entryId: id });
    await redis.xack(config.taskStream, config.consumerGroup, id);
    logger.debug("[TASK] Step 4: Deleting failed task from stream", {
      entryId: id,
    });
    await redis.xdel(config.taskStream, id);
    logger.info("[TASK] TERMINAL FAILURE: Task dropped due to invalid JSON", {
      entryId: id,
    });
    return;
  }

  const dedupeKey = `rebhu:agent:seen:${envelope.task_id}`;
  logger.debug("[TASK] Step 3: Checking for duplicate task", {
    taskId: envelope.task_id,
    dedupeKey,
  });
  const seen = await redis.get(dedupeKey);
  if (seen) {
    // Drop duplicate tasks quickly.
    logger.warn("[TASK] Step 3 DUPLICATE: Task already processed, dropping", {
      taskId: envelope.task_id,
    });
    await redis.xack(config.taskStream, config.consumerGroup, id);
    await redis.xdel(config.taskStream, id);
    logger.info("[TASK] Task acknowledged and deleted as duplicate", {
      taskId: envelope.task_id,
    });
    return;
  }
  // Mark as seen to avoid repeat processing.
  logger.debug("[TASK] Step 3 NEW: Task not seen before, marking as seen", {
    taskId: envelope.task_id,
    ttlSeconds: config.dedupeTtlSeconds,
  });
  await redis.setex(dedupeKey, config.dedupeTtlSeconds, "1");
  logger.debug("[TASK] Step 3 SUCCESS: Dedup marker set", {
    taskId: envelope.task_id,
  });

  logger.info(
    "==================== [TASK] Processing task ====================",
    {
      taskId: envelope.task_id,
      command: envelope.command,
      type: envelope.type,
      entryId: id,
      siteId: envelope.site_id,
      storeId: envelope.store_id,
      jobExeId: envelope.job_exe_id,
      scheduleJobId: envelope.schedule_job_id || null,
      parentScheduleId: envelope.parent_schedule_id || null,
    },
  );

  logger.debug("[TASK] Step 4: Logging raw task envelope", {
    taskId: envelope.task_id,
  });
  logObjectLines("Raw envelope", {
    taskId: envelope.task_id,
    command: envelope.command,
    type: envelope.type,
    payload: envelope.payload,
    metadata: envelope.metadata,
    tenant: envelope.tenant_id || envelope.tenantId || null,
  });

  const tenantId = envelope.tenant_id || envelope.tenantId || null;
  logger.debug("[TASK] Step 5: Extracting tenant ID", {
    taskId: envelope.task_id,
    tenantId,
  });

  if (!tenantId) {
    // Without tenant we cannot resolve credentials; discard safely.
    logger.error(
      "[TASK] Step 5 FAILED: Missing tenantId on task; cannot authenticate",
      {
        taskId: envelope.task_id,
      },
    );
    logger.debug("[TASK] Step 6: Acknowledging task with missing tenant", {
      taskId: envelope.task_id,
    });
    await redis.xack(config.taskStream, config.consumerGroup, id);
    logger.debug("[TASK] Step 7: Deleting task with missing tenant", {
      taskId: envelope.task_id,
    });
    await redis.xdel(config.taskStream, id);
    logger.info(
      "[TASK] TERMINAL FAILURE: Task dropped due to missing tenant ID",
      { taskId: envelope.task_id },
    );
    return;
  }
  logger.debug("[TASK] Step 5 SUCCESS: Tenant ID validated", {
    taskId: envelope.task_id,
    tenantId,
  });

  logger.info("#################### [AGENT] Outbound API payload (pre-call) ####################", {
    taskId: envelope.task_id,
    command: envelope.command,
    type: envelope.type,
    payload: envelope.payload,
    scheduleJobId: envelope.schedule_job_id || null,
    parentScheduleId: envelope.parent_schedule_id || null,
    siteId: envelope.site_id || null,
    storeId: envelope.store_id || null,
  });

  // Get token for tenant from Redis cache or DB; login occurs when cache/DB token is missing or expired.
  logger.debug("[TASK] Step 6: Obtaining authentication token for tenant", {
    taskId: envelope.task_id,
    tenantId,
    attempt: 1,
  });
  let tokenResult = await obtainTokenForTenant(tenantId);
  let token = tokenResult.ok ? tokenResult.token : null;
  let tokenType = tokenResult.ok ? tokenResult.tokenType || "Bearer" : "Bearer";
  const baseUrlOverride = tokenResult.apiBaseUrl || config.rebhuBaseUrl;

  if (!token) {
    logger.warn(
      "[TASK] Step 6 RETRY: Initial token obtain failed, attempting force login",
      {
        taskId: envelope.task_id,
        tenantId,
        reason: tokenResult.reason,
      },
    );
    tokenResult = await obtainTokenForTenant(tenantId, { forceLogin: true });
    token = tokenResult.ok ? tokenResult.token : null;
    tokenType = tokenResult.ok ? tokenResult.tokenType || tokenType : tokenType;
  } else {
    logger.debug("[TASK] Step 6 SUCCESS: Token obtained for tenant", {
      taskId: envelope.task_id,
      tenantId,
      from: tokenResult.from,
    });
  }

  let result;
  if (!tokenResult.ok) {
    logger.error(
      "[TASK] Step 6 FAILED: Could not obtain token even after force login",
      {
        taskId: envelope.task_id,
        tenantId,
        reason: tokenResult.reason,
        error: tokenResult.error,
      },
    );
    result = {
      ok: false,
      status: 401,
      error: "token_obtain_failed",
      data: tokenResult,
      endpoint: null,
      latencyMs: null,
    };
    logger.debug("[TASK] Step 7: Setting result as auth failure", {
      taskId: envelope.task_id,
    });

    // Store auth failure in database
    logger.debug("[TASK] Step 7 DB: Storing auth failure in database", {
      taskId: envelope.task_id,
      envelopeKeys: envelope ? Object.keys(envelope) : [],
    });
    const authFailStoreResult = await storeTaskResponse(envelope, result);
    if (authFailStoreResult) {
      logger.info("[TASK] Step 7 DB SUCCESS: Auth failure stored", {
        taskId: envelope.task_id,
        status: authFailStoreResult.status,
      });
    } else {
      logger.warn(
        "[TASK] Step 7 DB WARNING: Auth failure store returned null",
        {
          taskId: envelope.task_id,
        },
      );
    }
  } else {
    logger.info(
      "#################### [TASK] Step 7: Calling Rebhu API ####################",
      {
        taskId: envelope.task_id,
        hasToken: Boolean(token),
        apiBaseUrl: baseUrlOverride,
        tokenType,
        command: envelope.command,
        type: envelope.type,
        payloadKeys: envelope.payload ? Object.keys(envelope.payload) : [],
      },
    );
    result = await callRebhu({
      type: envelope.type,
      command: envelope.command,
      payload: envelope.payload,
      token,
      tokenType,
      baseUrl: baseUrlOverride,
    });
    logger.debug("[TASK] Step 7 COMPLETE: Rebhu API call completed", {
      taskId: envelope.task_id,
      apiCall: result.ok ? "SUCCESS" : "FAILED",
      httpStatus: result.status,
      latencyMs: result.latencyMs,
    });
  }

  // If auth failed, invalidate cache, force a fresh login, and retry once.
  if (
    (!token || (!result.ok && [401, 403].includes(result.status || 0))) &&
    !envelope.metadata?.retriedForAuth
  ) {
    logger.warn(
      "[TASK] Step 8: Auth failed, attempting refresh with forced login",
      {
        taskId: envelope.task_id,
        tokenMissing: !token,
        httpStatus: result.status,
        alreadyRetried: !!envelope.metadata?.retriedForAuth,
      },
    );
    // Invalidate any cached tenant token before forcing a fresh login
    if (tenantId) {
      logger.debug("[TASK] Step 8a: Deleting cached tenant token", {
        taskId: envelope.task_id,
        tenantId,
      });
      await deleteTenantToken(tenantId);
    }
    logger.debug("[TASK] Step 8b: Forcing fresh login for tenant", {
      taskId: envelope.task_id,
      tenantId,
    });
    const obtained = await obtainTokenForTenant(tenantId, { forceLogin: true });
    if (obtained.ok) {
      logger.debug(
        "[TASK] Step 8b SUCCESS: Token refreshed, retrying API call",
        { taskId: envelope.task_id },
      );
      token = obtained.token;
      tokenType = obtained.tokenType || tokenType;
      const nextMeta = { ...(envelope.metadata || {}), retriedForAuth: true };
      const retryEnvelope = { ...envelope, metadata: nextMeta };
      result = await callRebhu({
        type: retryEnvelope.type,
        command: retryEnvelope.command,
        payload: retryEnvelope.payload,
        token,
        tokenType,
        baseUrl: obtained.apiBaseUrl || baseUrlOverride,
      });
      logger.debug("[TASK] Step 8b: Auth retry API call completed", {
        taskId: envelope.task_id,
        retryResult: result.ok ? "SUCCESS" : "FAILED",
        httpStatus: result.status,
      });
    } else {
      logger.error(
        "#################### [TASK] Auth retry token obtain failed ####################",
        {
          taskId: envelope.task_id,
          reason: obtained.reason,
          error: obtained.error,
          tokenUrlPresent: obtained.tokenUrlPresent,
          clientIdPresent: obtained.clientIdPresent,
          clientSecretPresent: obtained.clientSecretPresent,
        },
      );
    }
  }

  if (result.ok) {
    logger.info("[TASK] Step 9: Task API call succeeded, processing result", {
      taskId: envelope.task_id,
      httpStatus: result.status,
      latencyMs: result.latencyMs,
    });

    // Store response in database (esl_device_tasks_job table)
    logger.debug("[TASK] Step 9 DB: Storing task response in database", {
      taskId: envelope.task_id,
      envelopeKeys: envelope ? Object.keys(envelope) : [],
    });
    const storeResult = await storeTaskResponse(envelope, result);
    if (storeResult) {
      logger.info("[TASK] Step 9 DB SUCCESS: Task response stored", {
        taskId: envelope.task_id,
        storeResult: JSON.stringify(storeResult).substring(0, 200),
      });
    } else {
      logger.warn(
        "[TASK] Step 9 DB WARNING: Task response store returned null",
        {
          taskId: envelope.task_id,
        },
      );
    }

    // emit success to results stream
    logger.debug("[TASK] Step 9a: Adding success result to results stream", {
      taskId: envelope.task_id,
    });
    const successResult = {
      task_id: envelope.task_id,
      status: "success",
      rebhu_job_id: result.data?.data?.job_id || result.data?.job_id || null,
      total_count:
        result.data?.data?.total_count ??
        result.data?.total_count ??
        (Array.isArray(envelope.payload?.items)
          ? envelope.payload.items.length
          : null),
      endpoint: result.endpoint,
      http_status: result.status,
      latency_ms: result.latencyMs,
      payload: envelope.payload,
      schedule_job_id: envelope.schedule_job_id || null,
      parent_schedule_id: envelope.parent_schedule_id || null,
    };
    await redis.xadd(
      config.resultsStream,
      "*",
      "data",
      JSON.stringify(successResult),
    );
    logger.debug("[TASK] Step 9a SUCCESS: Result added to stream", {
      taskId: envelope.task_id,
    });

    const jobId = result.data?.data?.job_id || result.data?.job_id || null;
    if (jobId) {
      logger.debug("[TASK] Step 9b: Caching job ID and batch references", {
        taskId: envelope.task_id,
        jobId,
      });
      // Cache by task_id, schedule_job_id, and parent_schedule_id for parent lookup
      const idKeys = [
        envelope.task_id,
        envelope.schedule_job_id,
        envelope.parent_schedule_id,
      ].filter(Boolean);
      for (const key of idKeys) {
        await redis.setex(
          `rebhu:agent:job:${key}`,
          config.jobStoreTtlSeconds,
          jobId,
        );
        await redis.setex(
          `rebhu:batch:${key}`,
          config.jobStoreTtlSeconds,
          jobId,
        );
        logger.info("[TASK][CACHE] Stored batch/job id", {
          taskId: envelope.task_id,
          key,
          redisKeyJob: `rebhu:agent:job:${key}`,
          redisKeyBatch: `rebhu:batch:${key}`,
          jobId,
        });
      }
      if (envelope.store_id) {
        await redis.setex(
          `rebhu:batch:store:${envelope.store_id}`,
          config.jobStoreTtlSeconds,
          jobId,
        );
        logger.info("[TASK][CACHE] Stored batch id by store", {
          taskId: envelope.task_id,
          storeId: envelope.store_id,
          redisKey: `rebhu:batch:store:${envelope.store_id}`,
          jobId,
        });
      }
      if (envelope.site_id) {
        await redis.setex(
          `rebhu:batch:site:${envelope.site_id}`,
          config.jobStoreTtlSeconds,
          jobId,
        );
        logger.info("[TASK][CACHE] Stored batch id by site", {
          taskId: envelope.task_id,
          siteId: envelope.site_id,
          redisKey: `rebhu:batch:site:${envelope.site_id}`,
          jobId,
        });
      }
      logger.info("[TASK] Stored job ID and batch references", {
        taskId: envelope.task_id,
        scheduleJobId: envelope.schedule_job_id || null,
        parentScheduleId: envelope.parent_schedule_id || null,
        jobId,
        storeId: envelope.store_id,
        siteId: envelope.site_id,
      });
    }

    logger.debug("[TASK] Step 10: Acknowledging task", {
      taskId: envelope.task_id,
    });
    await redis.xack(config.taskStream, config.consumerGroup, id);
    logger.info("[TASK] SUCCESS: Task completed successfully", {
      taskId: envelope.task_id,
      rebhuJobId: jobId,
      httpStatus: result.status,
      latencyMs: result.latencyMs,
      endpoint: result.endpoint,
    });
    // keep the task entry for visibility; dedupe key keeps replays away
  } else {
    logger.error(
      "#################### [TASK] API call failed ####################",
      {
        taskId: envelope.task_id,
        httpStatus: result.status,
        error: result.error,
        endpoint: result.endpoint,
        latencyMs: result.latencyMs,
        responseDataKeys: result.data
          ? Object.keys(result.data).slice(0, 5)
          : null,
      },
    );

    // Store failed response in database
    logger.debug("[TASK] Step 9 DB: Storing failed task response in database", {
      taskId: envelope.task_id,
      envelopeKeys: envelope ? Object.keys(envelope) : [],
    });
    const failedStoreResult = await storeTaskResponse(envelope, result);
    if (failedStoreResult) {
      logger.info("[TASK] Step 9 DB SUCCESS: Failed task response stored", {
        taskId: envelope.task_id,
        status: failedStoreResult.status,
      });
    } else {
      logger.warn(
        "[TASK] Step 9 DB WARNING: Failed task response store returned null",
        {
          taskId: envelope.task_id,
        },
      );
    }

    const attempts = Number(envelope?.metadata?.attempt || 1);
    logger.debug("[TASK] Step 9: Evaluating retry policy", {
      taskId: envelope.task_id,
      currentAttempt: attempts,
      maxAttempts: config.maxAttempts,
    });

    if (attempts >= config.maxAttempts) {
      logger.error(
        "[TASK] Step 9: Max attempts reached, marking task as failed",
        {
          taskId: envelope.task_id,
          attempts,
          maxAttempts: config.maxAttempts,
        },
      );

      logger.debug("[TASK] Step 9a: Adding failure result to results stream", {
        taskId: envelope.task_id,
      });
      const failureResult = {
        task_id: envelope.task_id,
        status: "failed",
        rebhu_job_id: null,
        total_count: null,
        endpoint: result.endpoint,
        http_status: result.status,
        error: result.error,
        payload: envelope.payload,
      };
      await redis.xadd(
        config.resultsStream,
        "*",
        "data",
        JSON.stringify(failureResult),
      );
      logger.debug("[TASK] Step 9a SUCCESS: Failure result added to stream", {
        taskId: envelope.task_id,
      });

      if (config.storeErrorLog) {
        logger.debug("[TASK] Step 9b: Storing error details in cache", {
          taskId: envelope.task_id,
        });
        await redis.setex(
          `rebhu:agent:error:${envelope.task_id}`,
          config.errorTtlSeconds,
          JSON.stringify({
            endpoint: result.endpoint,
            status: result.status,
            error: result.error,
            timestamp: new Date().toISOString(),
            attempts,
          }),
        );
        logger.debug("[TASK] Step 9b SUCCESS: Error details cached", {
          taskId: envelope.task_id,
        });
      }

      logger.debug("[TASK] Step 10: Acknowledging failed task", {
        taskId: envelope.task_id,
      });
      await redis.xack(config.taskStream, config.consumerGroup, id);
      logger.info("[TASK] TERMINAL FAILURE: Task failed after max retries", {
        taskId: envelope.task_id,
        httpStatus: result.status,
        error: result.error,
        endpoint: result.endpoint,
        totalAttempts: attempts,
      });
      // keep the task entry; dedupe prevents reprocessing
    } else {
      // requeue with incremented attempt
      logger.warn("[TASK] Step 9: Scheduling retry", {
        taskId: envelope.task_id,
        currentAttempt: attempts,
        nextAttempt: attempts + 1,
        maxAttempts: config.maxAttempts,
        httpStatus: result.status,
        error: result.error,
      });

      const nextMeta = {
        ...(envelope.metadata || {}),
        attempt: attempts + 1,
      };
      const retryEnvelope = { ...envelope, metadata: nextMeta };

      logger.debug("[TASK] Step 9a: Adding retry task to queue", {
        taskId: envelope.task_id,
        nextAttempt: attempts + 1,
      });
      await redis.xadd(
        config.taskStream,
        "*",
        "data",
        JSON.stringify(retryEnvelope),
      );
      logger.debug("[TASK] Step 9a SUCCESS: Retry task queued", {
        taskId: envelope.task_id,
        nextAttempt: attempts + 1,
      });

      logger.debug("[TASK] Step 10: Acknowledging current task", {
        taskId: envelope.task_id,
      });
      await redis.xack(config.taskStream, config.consumerGroup, id);
      logger.info("[TASK] RETRY SCHEDULED: Task will be retried", {
        taskId: envelope.task_id,
        currentAttempt: attempts,
        nextAttempt: attempts + 1,
        httpStatus: result.status,
        error: result.error,
        endpoint: result.endpoint,
      });
    }
  }
}

export async function startConsumer() {
  logger.info("[CONSUMER] Initializing consumer group");
  await ensureGroup();
  logger.info(
    "==================== [CONSUMER] Consumer started ====================",
    {
      stream: config.taskStream,
      group: config.consumerGroup,
      name: config.consumerName,
      resultsStream: config.resultsStream,
      blockTimeMs: 5000,
      countPerBatch: 10,
    },
  );

  let loopIteration = 0;
  while (true) {
    loopIteration++;
    try {
      logger.debug("[CONSUMER] Loop iteration: Waiting for tasks", {
        iteration: loopIteration,
        blockTimeMs: 5000,
      });

      const res = await redis.xreadgroup(
        "GROUP",
        config.consumerGroup,
        config.consumerName,
        "BLOCK",
        5000,
        "COUNT",
        10,
        "STREAMS",
        config.taskStream,
        ">",
      );

      if (!res) {
        logger.debug("[CONSUMER] No tasks received (timeout)", {
          iteration: loopIteration,
        });
        continue;
      }

      let totalEntries = 0;
      for (const [streamName, entries] of res) {
        logger.debug("[CONSUMER] Received batch from stream", {
          streamName,
          batchSize: entries.length,
        });
        totalEntries += entries.length;
        for (const [id, fields] of entries) {
          logger.debug("[CONSUMER] Processing entry", { entryId: id });
          await handleEntry(id, fields);
        }
      }

      logger.info("[CONSUMER] Batch processing completed", {
        iteration: loopIteration,
        entriesProcessed: totalEntries,
      });
    } catch (err) {
      logger.error(
        {
          err,
          iteration: loopIteration,
        },
        "[CONSUMER] Error in consumer loop, backing off",
      );
      logger.debug("[CONSUMER] Waiting before retry", {
        backoffMs: config.backoffMs,
      });
      await new Promise((r) => setTimeout(r, config.backoffMs));
    }
  }
}
