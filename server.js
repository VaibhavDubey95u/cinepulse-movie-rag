// Load .env and initialize configuration deterministically before reading process.env
import {
  validateEnvConfig,
  closeConnections,
  LLM_BASE_URL,
  LLM_MODEL,
} from "./2_config.js";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import express from "express";
import multer from "multer";
import { fileURLToPath } from "url";
import { resolveQueryEntities } from "./9_entityResolver.js";
import { classifyQuery } from "./9_queryClassifier.js";
import { handleGraphQuery, NO_GRAPH_RESULTS_MESSAGE } from "./11_factualHandler.js";
import { handleSimilarityQuery } from "./12_similarityHandler.js";
import { checkOutOfDomainPre, checkOutOfDomainPost } from "./services/domainGuard.js";
import {
  UPLOADS_DIR,
  ingestionEvents,
  startIngestionJob,
  resumeIngestionJob,
  getJob,
  listJobs,
  getActiveJobId,
  getBundledPdfInfo,
} from "./services/ingestionService.js";
import { getConfigReadiness, getSystemStats } from "./services/statsService.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const MAX_QUERY_LENGTH = 2000;
const IS_PROD = process.env.NODE_ENV === "production";
const SSE_HEARTBEAT_MS = 15000;
const MAX_UPLOAD_MB = Math.max(1, Number.parseInt(process.env.MAX_UPLOAD_MB || "15", 10) || 15);
const ALLOWED_CORS_ORIGINS = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

const SERVICE_LABELS = {
  llm: "LLM gateway (AI API Bank)",
  neo4j: "Neo4j database",
  pinecone: "Pinecone vector store",
  embeddings: "Embeddings service (Gemini)",
};

// ── Multer Upload Config (PDF only, gitignored uploads/) ──
const uploadStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    cb(null, UPLOADS_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase() === ".pdf" ? ".pdf" : ".pdf";
    const id = `${Date.now().toString(36)}-${crypto.randomBytes(6).toString("hex")}`;
    cb(null, `${id}${ext}`);
  },
});

const upload = multer({
  storage: uploadStorage,
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const nameOk = (file.originalname || "").toLowerCase().endsWith(".pdf");
    const mimeOk =
      file.mimetype === "application/pdf" ||
      file.mimetype === "application/octet-stream" ||
      file.mimetype === "application/x-pdf";
    if (!nameOk && !mimeOk) {
      const err = new Error("Only PDF files (.pdf) are allowed.");
      err.status = 400;
      err.code = "INVALID_FILE_TYPE";
      return cb(err);
    }
    return cb(null, true);
  },
});

function inferService(err, stage) {
  if (err?.service && SERVICE_LABELS[err.service]) return err.service;
  const name = (err?.name || "").toLowerCase();
  const code = String(err?.code || "").toLowerCase();
  const msg = (err?.message || "").toLowerCase();

  if (name.includes("neo4j") || code.startsWith("neo.") || msg.includes("neo4j")) {
    return "neo4j";
  }
  if (name.includes("pinecone") || msg.includes("pinecone")) {
    return "pinecone";
  }
  if (msg.includes("embedding") || msg.includes("gemini")) {
    return "embeddings";
  }
  if (
    stage === "entity_resolution" ||
    stage === "query_classification" ||
    stage === "graph_handler" ||
    stage === "similarity_handler"
  ) {
    return "llm";
  }
  return null;
}

function mapChatError(err, stage) {
  const service = inferService(err, stage);
  const label = service ? SERVICE_LABELS[service] : "upstream service";
  const name = err?.name || "";
  const code = String(err?.code || "");
  const msg = err?.message || String(err);
  const upstreamStatus = typeof err?.status === "number" ? err.status : null;

  if (code === "CONFIG_MISSING") {
    return {
      httpStatus: 503,
      code: "CONFIG_MISSING",
      service,
      retryable: false,
      publicError: IS_PROD
        ? "A required AI or database service is not configured."
        : `${label} is not configured. Check .env and server logs.`,
    };
  }

  if (
    name === "APIConnectionTimeoutError" ||
    name === "TimeoutError" ||
    name === "AbortError" ||
    code === "ETIMEDOUT" ||
    code === "ABORT_ERR" ||
    /timed? ?out/i.test(msg)
  ) {
    return {
      httpStatus: 504,
      code: "UPSTREAM_TIMEOUT",
      service,
      retryable: true,
      publicError: IS_PROD
        ? "The request timed out while waiting for an upstream service."
        : `Timed out waiting for ${label}. Click Retry to try again.`,
    };
  }

  if (
    upstreamStatus === 401 ||
    upstreamStatus === 403 ||
    code.startsWith("Neo.ClientError.Security") ||
    /unauthori[sz]ed|forbidden|invalid.*api.?key|authentication/i.test(msg)
  ) {
    return {
      httpStatus: 503,
      code: "UPSTREAM_AUTH_ERROR",
      service,
      retryable: false,
      publicError: IS_PROD
        ? "Authentication with an upstream service failed."
        : `Authentication failed for ${label}${upstreamStatus ? ` (HTTP ${upstreamStatus})` : ""}. Check server credentials and logs.`,
    };
  }

  if (upstreamStatus === 429 || /\b429\b|rate.?limit|quota/i.test(msg)) {
    return {
      httpStatus: 503,
      code: "UPSTREAM_RATE_LIMIT",
      service,
      retryable: true,
      publicError: IS_PROD
        ? "An upstream service is temporarily rate-limited. Please try again shortly."
        : `${label} rate limit or quota reached. Please wait a moment and click Retry.`,
    };
  }

  if (
    name === "APIConnectionError" ||
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND" ||
    code === "ECONNRESET" ||
    code === "ServiceUnavailable" ||
    code.startsWith("SessionExpired") ||
    /fetch failed|service unavailable|connection refused/i.test(msg)
  ) {
    return {
      httpStatus: 503,
      code: "UPSTREAM_UNAVAILABLE",
      service,
      retryable: true,
      publicError: IS_PROD
        ? "An upstream service is temporarily unavailable."
        : `${label} is unreachable. Check connectivity and click Retry.`,
    };
  }

  return {
    httpStatus: 502,
    code: code || "UPSTREAM_ERROR",
    service,
    retryable: true,
    publicError: IS_PROD
      ? "An upstream service failed while processing your request."
      : `${label} failed${upstreamStatus ? ` (HTTP ${upstreamStatus})` : ""} during ${stage.replace(/_/g, " ")}. Check server logs.`,
  };
}

function validateQueryInput(body) {
  const rawQuery = body?.query;
  if (typeof rawQuery !== "string" || !rawQuery.trim()) {
    return {
      error: "Query must be a non-empty string.",
      code: "INVALID_QUERY",
    };
  }
  const query = rawQuery.trim();
  if (query.length > MAX_QUERY_LENGTH) {
    return {
      error: `Query is too long (maximum ${MAX_QUERY_LENGTH} characters).`,
      code: "QUERY_TOO_LONG",
    };
  }
  return { query };
}

function initSseResponse(res) {
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") {
    res.flushHeaders();
  }
}

function sendSseEvent(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function logStageTiming(requestId, stage, durationMs, extra = {}) {
  console.log(
    JSON.stringify({
      event: "chat_timing",
      requestId,
      stage,
      durationMs,
      ...extra,
    })
  );
}

/**
 * Shared Graph-RAG + Vector hybrid query pipeline with per-stage timings
 * and optional progressive status callbacks for SSE streaming.
 */
async function runChatPipeline(
  query,
  { requestId, onStatus = () => {}, onTiming = () => {}, onStageChange = () => {} }
) {
  const pipelineStart = Date.now();
  const timings = {};

  const recordTiming = (stage, startMs, extra = {}) => {
    const durationMs = Date.now() - startMs;
    timings[stage] = durationMs;
    logStageTiming(requestId, stage, durationMs, extra);
    onTiming(stage, durationMs);
    return durationMs;
  };

  // Stage 1: Fast out-of-domain guard (zero LLM / DB calls)
  onStageChange("domain_guard");
  onStatus("domain_guard", "Checking query scope...", Date.now() - pipelineStart);
  const guardStart = Date.now();
  const preGuard = checkOutOfDomainPre(query);
  recordTiming("domain_guard", guardStart, { blocked: preGuard.isOutOfDomain });

  if (preGuard.isOutOfDomain) {
    const totalMs = Date.now() - pipelineStart;
    console.log(
      JSON.stringify({
        event: "chat_complete",
        requestId,
        classification: "out_of_domain",
        reason: preGuard.reason,
        totalMs,
        timings,
      })
    );
    return {
      answer: preGuard.answer,
      classification: "out_of_domain",
      timings: { ...timings, totalMs },
    };
  }

  // Stage 2: Entity resolution (LLM extraction + Neo4j lookup)
  onStageChange("entity_resolution");
  onStatus("entity_resolution", "Resolving movie entities in Neo4j...", Date.now() - pipelineStart);
  const resolveStart = Date.now();
  const resolved = await resolveQueryEntities(query);
  recordTiming("entity_resolution", resolveStart, {
    resolvedCount: resolved.entities.length,
    unresolvedCount: resolved.unresolved.length,
  });

  // Secondary guard after entity resolution (catches definitional non-movie queries with zero entities)
  const postGuard = checkOutOfDomainPost(query, resolved);
  if (postGuard.isOutOfDomain) {
    const totalMs = Date.now() - pipelineStart;
    console.log(
      JSON.stringify({
        event: "chat_complete",
        requestId,
        classification: "out_of_domain",
        reason: postGuard.reason,
        totalMs,
        timings,
      })
    );
    return {
      answer: postGuard.answer,
      classification: "out_of_domain",
      timings: { ...timings, totalMs },
    };
  }

  // Stage 3: Classification ("graph" vs "similarity")
  onStageChange("query_classification");
  onStatus("query_classification", "Classifying query intent...", Date.now() - pipelineStart);
  const classifyStart = Date.now();
  const classification = await classifyQuery(query, resolved);
  const classificationType =
    classification?.type === "similarity" ? "similarity" : "graph";
  recordTiming("query_classification", classifyStart, { classification: classificationType });

  // Stage 4: Retrieval + synthesis (exact Graph-RAG / Vector hybrid logic preserved)
  let answer;
  let finalClassification = classificationType;
  let fallbackFromGraph = false;

  if (classificationType === "similarity") {
    onStageChange("similarity_handler");
    onStatus(
      "similarity_handler",
      "Searching Pinecone vectors & Neo4j genres, then ranking picks...",
      Date.now() - pipelineStart
    );
    const handlerStart = Date.now();
    answer = await handleSimilarityQuery(query, resolved);
    recordTiming("similarity_handler", handlerStart);
  } else {
    onStageChange("graph_handler");
    onStatus(
      "graph_handler",
      "Querying Neo4j knowledge graph & composing answer...",
      Date.now() - pipelineStart
    );
    const handlerStart = Date.now();
    answer = await handleGraphQuery(query, resolved);
    recordTiming("graph_handler", handlerStart);

    // If graph returned 0 records and there was no exact actor/director/award/movie match,
    // fall back to semantic similarity instead of returning an empty graph message.
    const hasExactCoreEntity = resolved.entities.some(
      (e) =>
        e.matchType === "exact" &&
        ["Actor", "Director", "Award", "Movie"].includes(e.label)
    );

    if (answer === NO_GRAPH_RESULTS_MESSAGE && !hasExactCoreEntity) {
      fallbackFromGraph = true;
      finalClassification = "similarity";
      onStageChange("similarity_fallback");
      onStatus(
        "similarity_fallback",
        "No exact graph match — searching semantically similar movies...",
        Date.now() - pipelineStart
      );
      const fallbackStart = Date.now();
      answer = await handleSimilarityQuery(query, resolved);
      recordTiming("similarity_fallback", fallbackStart, { fallbackFromGraph: true });
    }
  }

  const totalMs = Date.now() - pipelineStart;
  console.log(
    JSON.stringify({
      event: "chat_complete",
      requestId,
      classification: finalClassification,
      ...(fallbackFromGraph ? { fallbackFromGraph: true } : {}),
      totalMs,
      timings,
    })
  );

  return {
    answer,
    classification: finalClassification,
    timings: { ...timings, totalMs },
  };
}

// Normalize accidental duplicate leading slashes (e.g., //healthz -> /healthz)
app.use((req, _res, next) => {
  if (req.url.startsWith("//")) {
    const qIdx = req.url.indexOf("?");
    const rawPath = qIdx >= 0 ? req.url.slice(0, qIdx) : req.url;
    const query = qIdx >= 0 ? req.url.slice(qIdx) : "";
    req.url = rawPath.replace(/^\/+/, "/") + query;
  }
  next();
});

// ── CORS Allowlist Middleware ──
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!origin) return next();

  const allowWildcard = ALLOWED_CORS_ORIGINS.includes("*");
  const isAllowed = allowWildcard || ALLOWED_CORS_ORIGINS.includes(origin);

  if (isAllowed) {
    res.setHeader("Access-Control-Allow-Origin", allowWildcard ? "*" : origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
    if (req.method === "OPTIONS") {
      return res.status(204).end();
    }
    return next();
  }

  if (req.method === "OPTIONS" && req.path.startsWith("/api")) {
    return res.status(403).json({
      error: "Origin not permitted by CORS policy.",
      code: "CORS_FORBIDDEN",
    });
  }
  return next();
});

app.use(express.json({ limit: "64kb" }));
app.use(express.static(path.join(__dirname, "public")));

// ── Health & Readiness Endpoint (lightweight for Render / Docker) ──
app.get(["/healthz", "/api/health"], (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const config = getConfigReadiness();
  res.status(200).json({
    status: "ok",
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    configured: config.services,
    activeJobId: getActiveJobId(),
  });
});

// ── System & DB Stats Endpoint ──
app.get("/api/stats", async (_req, res) => {
  try {
    const stats = await getSystemStats();
    res.json(stats);
  } catch (err) {
    console.error(
      JSON.stringify({
        event: "stats_error",
        error: err?.message || String(err),
      })
    );
    res.status(500).json({ error: "Failed to collect system stats.", code: "STATS_ERROR" });
  }
});

// ── Chat (JSON response contract preserved) ──
app.post("/api/chat", async (req, res) => {
  const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  let stage = "input_validation";

  try {
    const validated = validateQueryInput(req.body);
    if (validated.error) {
      return res.status(400).json(validated);
    }

    const result = await runChatPipeline(validated.query, {
      requestId,
      onStageChange: (nextStage) => {
        stage = nextStage;
      },
    });

    return res.json({
      answer: result.answer,
      classification: result.classification,
      timings: result.timings,
    });
  } catch (error) {
    const effectiveStage = error?.stage || stage;
    const mapped = mapChatError(error, effectiveStage);

    console.error(
      JSON.stringify({
        event: "chat_error",
        requestId,
        stage: effectiveStage,
        service: mapped.service,
        status: mapped.httpStatus,
        code: mapped.code,
        upstreamStatus: typeof error?.status === "number" ? error.status : null,
        errorName: error?.name || "Error",
        error: error?.message || String(error),
      })
    );

    return res.status(mapped.httpStatus).json({
      error: mapped.publicError,
      code: mapped.code,
      retryable: mapped.retryable,
      ...(IS_PROD ? {} : { stage: effectiveStage }),
    });
  }
});

// ── Chat (SSE progressive status streaming — avoids blind timeouts) ──
app.post("/api/chat/stream", async (req, res) => {
  const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  let stage = "input_validation";

  const validated = validateQueryInput(req.body);
  if (validated.error) {
    return res.status(400).json(validated);
  }

  initSseResponse(res);

  let clientClosed = false;
  const heartbeat = setInterval(() => {
    if (!clientClosed && !res.writableEnded && !res.destroyed) {
      res.write(": keepalive\n\n");
    }
  }, SSE_HEARTBEAT_MS);

  const cleanup = () => {
    clientClosed = true;
    clearInterval(heartbeat);
  };

  res.on("close", cleanup);
  req.on("aborted", cleanup);

  try {
    sendSseEvent(res, "start", { requestId, query: validated.query });

    const result = await runChatPipeline(validated.query, {
      requestId,
      onStageChange: (nextStage) => {
        stage = nextStage;
      },
      onStatus: (statusStage, message, elapsedMs) => {
        sendSseEvent(res, "status", { stage: statusStage, message, elapsedMs });
      },
      onTiming: (timingStage, durationMs) => {
        sendSseEvent(res, "timing", { stage: timingStage, durationMs });
      },
    });

    sendSseEvent(res, "result", {
      answer: result.answer,
      classification: result.classification,
      timings: result.timings,
    });
    sendSseEvent(res, "done", { requestId, totalMs: result.timings.totalMs });
  } catch (error) {
    const effectiveStage = error?.stage || stage;
    const mapped = mapChatError(error, effectiveStage);

    console.error(
      JSON.stringify({
        event: "chat_stream_error",
        requestId,
        stage: effectiveStage,
        service: mapped.service,
        status: mapped.httpStatus,
        code: mapped.code,
        upstreamStatus: typeof error?.status === "number" ? error.status : null,
        errorName: error?.name || "Error",
        error: error?.message || String(error),
      })
    );

    sendSseEvent(res, "error", {
      error: mapped.publicError,
      code: mapped.code,
      status: mapped.httpStatus,
      retryable: mapped.retryable,
      ...(IS_PROD ? {} : { stage: effectiveStage }),
    });
  } finally {
    cleanup();
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }
});

// ── PDF Ingestion APIs ──
app.get("/api/ingest/jobs", (_req, res) => {
  const bundled = getBundledPdfInfo();
  res.json({
    jobs: listJobs(20),
    activeJobId: getActiveJobId(),
    bundledPdfAvailable: Boolean(bundled),
    bundledPdfName: bundled?.fileName || null,
    bundledPdfSize: bundled?.fileSize || 0,
  });
});

app.post(
  "/api/ingest/start",
  (req, res, next) => {
    if (req.is("multipart/form-data")) {
      return upload.single("file")(req, res, next);
    }
    return next();
  },
  (req, res) => {
    const uploadedPath = req.file?.path || null;

    try {
      // Option A: Resume a checkpointed job
      if (req.body?.resumeJobId) {
        const job = resumeIngestionJob(String(req.body.resumeJobId).trim());
        return res.status(202).json({
          jobId: job.jobId,
          status: job.status,
          fileName: job.fileName,
          resumed: true,
          job,
        });
      }

      // Option B: Index bundled movie.pdf (strictly resolved server-side)
      if (req.body?.useBundledSample === true || req.body?.useBundledSample === "true") {
        const bundled = getBundledPdfInfo();
        if (!bundled) {
          return res.status(404).json({
            error: "Bundled movie.pdf was not found on the server.",
            code: "SAMPLE_NOT_FOUND",
          });
        }
        const job = startIngestionJob(bundled);
        return res.status(202).json({
          jobId: job.jobId,
          status: job.status,
          fileName: job.fileName,
          resumed: false,
          job,
        });
      }

      // Option C: Uploaded PDF via multipart/form-data
      if (!req.file) {
        return res.status(400).json({
          error: 'Upload a PDF file in the "file" field, or provide "resumeJobId" / "useBundledSample".',
          code: "NO_FILE_UPLOADED",
        });
      }

      const job = startIngestionJob({
        filePath: req.file.path,
        fileName: req.file.originalname,
        fileSize: req.file.size,
      });

      return res.status(202).json({
        jobId: job.jobId,
        status: job.status,
        fileName: job.fileName,
        resumed: false,
        job,
      });
    } catch (err) {
      if (uploadedPath && fs.existsSync(uploadedPath)) {
        try {
          fs.unlinkSync(uploadedPath);
        } catch {
          // Ignore cleanup errors
        }
      }
      const status = err?.status || 500;
      return res.status(status).json({
        error: err?.message || "Failed to start ingestion job.",
        code: err?.code || "INGEST_START_ERROR",
        ...(err?.activeJobId ? { activeJobId: err.activeJobId } : {}),
      });
    }
  }
);

app.get("/api/ingest/:jobId/events", (req, res) => {
  let job;
  try {
    job = getJob(req.params.jobId);
  } catch (err) {
    return res.status(err?.status || 400).json({
      error: err?.message || "Invalid job ID.",
      code: err?.code || "INVALID_JOB_ID",
    });
  }

  if (!job) {
    return res.status(404).json({
      error: `Ingestion job "${req.params.jobId}" was not found.`,
      code: "JOB_NOT_FOUND",
    });
  }

  initSseResponse(res);
  sendSseEvent(res, "snapshot", job);

  const isTerminal =
    job.status === "completed" ||
    job.status === "completed_with_warnings" ||
    job.status === "failed";

  if (isTerminal && !job.isActive) {
    sendSseEvent(res, job.status === "failed" ? "error" : "done", job);
    return res.end();
  }

  const channel = `job:${job.jobId}`;
  let closed = false;

  const heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded && !res.destroyed) {
      res.write(": keepalive\n\n");
    }
  }, SSE_HEARTBEAT_MS);

  const onEvent = (payload) => {
    sendSseEvent(res, payload.event, payload.data);
    if (payload.event === "done" || payload.event === "error") {
      cleanup();
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    ingestionEvents.off(channel, onEvent);
  };

  ingestionEvents.on(channel, onEvent);
  res.on("close", cleanup);
  req.on("aborted", cleanup);
});

// Return JSON 404 for unknown API routes (Express 5-compatible mount path)
app.use("/api", (req, res) => {
  res.status(404).json({
    error: `API route not found: ${req.method} ${req.originalUrl}`,
    code: "NOT_FOUND",
  });
});

// Handle Multer errors, malformed JSON bodies, and unexpected middleware errors cleanly
app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    const status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
    const message =
      err.code === "LIMIT_FILE_SIZE"
        ? `PDF exceeds maximum allowed size (${MAX_UPLOAD_MB} MB).`
        : err.message;
    return res.status(status).json({ error: message, code: err.code });
  }

  if (err?.code === "INVALID_FILE_TYPE") {
    return res.status(400).json({ error: err.message, code: err.code });
  }

  if (err?.type === "entity.parse.failed" || (err instanceof SyntaxError && err.status === 400)) {
    return res.status(400).json({
      error: "Invalid JSON request body.",
      code: "INVALID_JSON",
    });
  }

  console.error(
    JSON.stringify({
      event: "middleware_error",
      status: err?.status || 500,
      errorName: err?.name || "Error",
      error: err?.message || String(err),
    })
  );
  return res.status(err?.status || 500).json({
    error: "An unexpected server error occurred.",
    code: "SERVER_ERROR",
  });
});

const missingEnv = validateEnvConfig();
if (missingEnv.length > 0) {
  console.warn(`⚠️ Missing environment variables: ${missingEnv.join(", ")}`);
}

const server = app.listen(PORT, () => {
  console.log(`🚀 CinePulse AI server running on http://localhost:${PORT}`);
  console.log(`🔌 LLM Gateway: ${LLM_BASE_URL} | Model: ${LLM_MODEL}`);
  console.log(
    `🛡️  CORS: ${ALLOWED_CORS_ORIGINS.length > 0 ? ALLOWED_CORS_ORIGINS.join(", ") : "same-origin only"} | Max upload: ${MAX_UPLOAD_MB} MB`
  );
});

async function shutdown(signal) {
  console.log(`\n${signal} received — shutting down gracefully...`);
  server.close(async () => {
    await closeConnections();
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
