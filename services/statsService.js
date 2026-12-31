import {
  driver,
  pineconeIndex,
  LLM_MODEL,
  LLM_TIMEOUT_MS,
  LLM_MAX_RETRIES,
  LLM_USE_STREAM,
  validateEnvConfig,
} from "../2_config.js";
import { getActiveJobId, listJobs, getBundledPdfInfo } from "./ingestionService.js";

const STATS_TIMEOUT_MS = 6000;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${ms}ms`);
      err.code = "ETIMEDOUT";
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function getConfigReadiness() {
  const llmKeySet = Boolean(process.env.LLM_API_KEY || process.env.QWEN_API_KEY);
  const neo4jSet = Boolean(
    process.env.NEO4J_URI && process.env.NEO4J_USERNAME && process.env.NEO4J_PASSWORD
  );
  const pineconeSet = Boolean(process.env.PINECONE_API_KEY);
  const geminiSet = Boolean(process.env.GEMINI_API_KEY);
  const corsOrigins = (process.env.CORS_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    services: {
      llm: llmKeySet,
      neo4j: neo4jSet,
      pinecone: pineconeSet,
      embeddings: geminiSet,
    },
    missing: validateEnvConfig(),
    llm: {
      provider: "AI API Bank Gateway",
      configured: llmKeySet,
      note: "Endpoint hidden (server-side env)",
      model: LLM_MODEL,
      timeoutMs: LLM_TIMEOUT_MS,
      maxRetries: LLM_MAX_RETRIES,
      streamEnabled: LLM_USE_STREAM,
    },
    pinecone: {
      indexName: process.env.PINECONE_INDEX_NAME || "movie-embeddings",
      expectedDimension: 3072,
    },
    embeddings: {
      model: "gemini-embedding-001",
      dimension: 3072,
    },
    cors: {
      restricted: corsOrigins.length > 0,
      allowedOriginCount: corsOrigins.length,
    },
  };
}

function toJsNumber(val) {
  if (val && typeof val === "object" && typeof val.toNumber === "function") {
    return val.toNumber();
  }
  if (val && typeof val === "object" && "low" in val) {
    return Number(val.low);
  }
  return Number(val || 0);
}

async function runSingleReadQuery(cypher) {
  const session = driver.session({ defaultAccessMode: "READ" });
  try {
    return await session.run(cypher);
  } finally {
    await session.close();
  }
}

async function fetchNeo4jStats() {
  if (!driver) {
    return { ok: false, configured: false, error: "Neo4j credentials are not configured." };
  }

  try {
    const start = Date.now();
    // Run each query on its own dedicated session (Neo4j forbids concurrent queries on one session)
    const [nodeRes, relRes, labelRes] = await withTimeout(
      Promise.all([
        runSingleReadQuery("MATCH (n) RETURN count(n) AS count"),
        runSingleReadQuery("MATCH ()-[r]->() RETURN count(r) AS count"),
        runSingleReadQuery(
          "MATCH (n) UNWIND labels(n) AS label RETURN label, count(*) AS count ORDER BY count DESC"
        ),
      ]),
      STATS_TIMEOUT_MS,
      "Neo4j stats"
    );

    const labels = {};
    for (const record of labelRes.records) {
      labels[record.get("label")] = toJsNumber(record.get("count"));
    }

    return {
      ok: true,
      configured: true,
      latencyMs: Date.now() - start,
      nodes: toJsNumber(nodeRes.records[0]?.get("count")),
      relationships: toJsNumber(relRes.records[0]?.get("count")),
      labels,
    };
  } catch (err) {
    return {
      ok: false,
      configured: true,
      error: err?.message || "Neo4j query failed.",
    };
  }
}

async function fetchPineconeStats() {
  if (!pineconeIndex) {
    return { ok: false, configured: false, error: "Pinecone credentials are not configured." };
  }

  try {
    const start = Date.now();
    const stats = await withTimeout(
      pineconeIndex.describeIndexStats(),
      STATS_TIMEOUT_MS,
      "Pinecone stats"
    );
    return {
      ok: true,
      configured: true,
      latencyMs: Date.now() - start,
      totalVectors: Number(stats?.totalRecordCount || 0),
      dimension: Number(stats?.dimension || 0),
      indexFullness: typeof stats?.indexFullness === "number" ? stats.indexFullness : null,
      namespaces: stats?.namespaces ? Object.keys(stats.namespaces) : [],
    };
  } catch (err) {
    return {
      ok: false,
      configured: true,
      error: err?.message || "Pinecone stats request failed.",
    };
  }
}

async function getSystemStats() {
  const [neo4j, pinecone] = await Promise.all([fetchNeo4jStats(), fetchPineconeStats()]);
  const config = getConfigReadiness();
  const bundledPdf = getBundledPdfInfo();

  return {
    status: neo4j.ok && pinecone.ok && config.services.llm ? "healthy" : "degraded",
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    nodeVersion: process.version,
    config,
    neo4j,
    pinecone,
    ingestion: {
      activeJobId: getActiveJobId(),
      recentJobCount: listJobs(5).length,
      bundledPdfAvailable: Boolean(bundledPdf),
      bundledPdfName: bundledPdf?.fileName || null,
      bundledPdfSize: bundledPdf?.fileSize || 0,
    },
  };
}

export { getConfigReadiness, getSystemStats };
