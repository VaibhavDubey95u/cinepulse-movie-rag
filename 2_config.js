import path from "path";
import { fileURLToPath } from "url";
import * as dotenv from "dotenv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, ".env") });

import neo4j from "neo4j-driver";
import { GoogleGenerativeAIEmbeddings } from "@langchain/google-genai";
import { Pinecone } from "@pinecone-database/pinecone";
import OpenAI from "openai";

// ── Env Helpers ──
function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(value, fallback, max = 5) {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= max ? parsed : fallback;
}

// ── Neo4j Driver ──
const NEO4J_URI = process.env.NEO4J_URI || "";
const NEO4J_USERNAME = process.env.NEO4J_USERNAME || "";
const NEO4J_PASSWORD = process.env.NEO4J_PASSWORD || "";

const driver =
  NEO4J_URI && NEO4J_USERNAME && NEO4J_PASSWORD
    ? neo4j.driver(NEO4J_URI, neo4j.auth.basic(NEO4J_USERNAME, NEO4J_PASSWORD))
    : null;

// ── Pinecone Client & Index ──
const PINECONE_API_KEY = process.env.PINECONE_API_KEY || "";
const PINECONE_INDEX_NAME = process.env.PINECONE_INDEX_NAME || "movie-embeddings";

const pinecone = PINECONE_API_KEY ? new Pinecone({ apiKey: PINECONE_API_KEY }) : null;
const pineconeIndex = pinecone ? pinecone.index(PINECONE_INDEX_NAME) : null;

// ── AI API Bank (OpenAI-compatible LLM Gateway) ──
// Used for: entity extraction, query classification, planning, answering
const DEFAULT_LLM_BASE_URL = "https://ai-api-bank.hellocloud000.workers.dev/v1";
const LLM_BASE_URL =
  process.env.LLM_BASE_URL || process.env.QWEN_BASE_URL || DEFAULT_LLM_BASE_URL;
const LLM_API_KEY = process.env.LLM_API_KEY || process.env.QWEN_API_KEY || "";
const LLM_MODEL = process.env.LLM_MODEL || process.env.QWEN_MODEL || "auto";
const LLM_ROUTING_PROFILE =
  process.env.LLM_ROUTING_PROFILE || process.env.X_ROUTING_PROFILE || "balanced";
const LLM_USER_ID = process.env.LLM_USER_ID || process.env.X_USER_ID || "user_123";
const LLM_TIMEOUT_MS = parsePositiveInt(process.env.LLM_TIMEOUT_MS, 30000);
const LLM_MAX_RETRIES = parseNonNegativeInt(process.env.LLM_MAX_RETRIES, 2, 5);
const LLM_USE_STREAM = (process.env.LLM_USE_STREAM ?? "true").toLowerCase() !== "false";

const LLM_DEFAULT_HEADERS = {
  "X-Routing-Profile": LLM_ROUTING_PROFILE,
  "X-User-Id": LLM_USER_ID,
};

const llmClient = new OpenAI({
  // OpenAI SDK throws at construction if apiKey is empty; runtime calls guard missing key cleanly
  apiKey: LLM_API_KEY || "unconfigured",
  baseURL: LLM_BASE_URL,
  defaultHeaders: LLM_DEFAULT_HEADERS,
  timeout: LLM_TIMEOUT_MS,
  maxRetries: LLM_MAX_RETRIES,
});

/**
 * Strips model reasoning tags from text:
 *  - All closed <think>...</think> blocks (case-insensitive)
 *  - Any truncated/unclosed <think>... tail running to end of string
 */
function stripThinkBlocks(text) {
  if (typeof text !== "string") return "";
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .trim();
}

function normalizeMessages(input) {
  if (typeof input === "string") {
    return [{ role: "user", content: input }];
  }
  if (Array.isArray(input)) {
    return input.map((m) => ({
      role: m.role === "human" ? "user" : m.role, // LangChain uses "human", OpenAI uses "user"
      content: m.content,
    }));
  }
  throw new Error("llm.invoke(): input must be a string or array of messages");
}

function extractChatContent(response) {
  const content = response?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => typeof part === "string" || part?.type === "text")
      .map((part) => (typeof part === "string" ? part : part.text || ""))
      .join("");
  }
  return "";
}

function shouldFallbackFromStream(err) {
  const status = err?.status;
  if (status === 401 || status === 403 || status === 404 || status === 429) {
    return false;
  }
  const name = err?.name || "";
  const code = err?.code || "";
  if (
    name === "APIConnectionTimeoutError" ||
    name === "APIUserAbortError" ||
    code === "ETIMEDOUT" ||
    code === "ABORT_ERR"
  ) {
    return false;
  }
  return true;
}

function createServiceError(message, { service, code, status } = {}) {
  const err = new Error(message);
  if (service) err.service = service;
  if (code) err.code = code;
  if (status) err.status = status;
  return err;
}

function assertLlmConfigured() {
  if (!LLM_API_KEY) {
    throw createServiceError(
      "LLM API key is not configured (set LLM_API_KEY or QWEN_API_KEY in .env).",
      { service: "llm", code: "CONFIG_MISSING", status: 503 }
    );
  }
}

/**
 * LLM-style invoke wrapper — mirrors LangChain's llm.invoke() interface.
 * Accepts:
 *   - a plain string prompt  →  single user message
 *   - an array of {role, content} messages  →  passed directly as chat messages
 *
 * Returns an object with { content: "<text>" } to stay compatible with all callers.
 * Supports SSE streaming with automatic fallback to non-streaming when needed.
 */
const llm = {
  async invoke(input) {
    assertLlmConfigured();
    const messages = normalizeMessages(input);

    if (LLM_USE_STREAM) {
      try {
        const stream = await llmClient.chat.completions.create({
          model: LLM_MODEL,
          messages,
          temperature: 0,
          stream: true,
        });

        // Handle gateways that ignore stream:true and return a JSON completion object
        if (stream && typeof stream[Symbol.asyncIterator] === "function") {
          let text = "";
          for await (const chunk of stream) {
            text += chunk?.choices?.[0]?.delta?.content || "";
          }
          const cleaned = stripThinkBlocks(text);
          if (cleaned.length > 0) {
            return { content: cleaned };
          }
          console.warn("⚠️ LLM stream returned empty content; falling back to non-streaming.");
        } else if (stream?.choices) {
          const cleaned = stripThinkBlocks(extractChatContent(stream));
          if (cleaned.length > 0) {
            return { content: cleaned };
          }
          console.warn("⚠️ LLM JSON response was empty; retrying non-streaming.");
        }
      } catch (streamErr) {
        if (!shouldFallbackFromStream(streamErr)) {
          streamErr.service = streamErr.service || "llm";
          throw streamErr;
        }
        console.warn(
          `⚠️ LLM stream failed (${streamErr.message}); falling back to non-streaming.`
        );
      }
    }

    let response;
    try {
      response = await llmClient.chat.completions.create({
        model: LLM_MODEL,
        messages,
        temperature: 0,
      });
    } catch (err) {
      err.service = err.service || "llm";
      throw err;
    }

    const text = stripThinkBlocks(extractChatContent(response));
    if (!text) {
      throw createServiceError("LLM returned an empty response.", {
        service: "llm",
        code: "EMPTY_RESPONSE",
        status: 502,
      });
    }

    return { content: text };
  },
};

// ── Gemini Embeddings (text kept on Gemini — separate quota, rarely rate-limited) ──
// gemini-embedding-001 → 3072 dimensions (must match Pinecone index dimension)
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const embeddings = GEMINI_API_KEY
  ? new GoogleGenerativeAIEmbeddings({
      model: "gemini-embedding-001",
      apiKey: GEMINI_API_KEY,
    })
  : null;

// Helper: embed a single string → returns number[]
async function embedText(text) {
  if (!embeddings) {
    throw createServiceError(
      "GEMINI_API_KEY is not configured for embeddings.",
      { service: "embeddings", code: "CONFIG_MISSING", status: 503 }
    );
  }
  return await embeddings.embedQuery(text);
}

// Helper: embed multiple strings → returns number[][]
async function embedTexts(texts) {
  if (!embeddings) {
    throw createServiceError(
      "GEMINI_API_KEY is not configured for embeddings.",
      { service: "embeddings", code: "CONFIG_MISSING", status: 503 }
    );
  }
  return await embeddings.embedDocuments(texts);
}

// Startup diagnostic (never logs secret values)
function validateEnvConfig() {
  const missing = [];
  if (!LLM_API_KEY) missing.push("LLM_API_KEY (or QWEN_API_KEY)");
  if (!NEO4J_URI) missing.push("NEO4J_URI");
  if (!NEO4J_USERNAME) missing.push("NEO4J_USERNAME");
  if (!NEO4J_PASSWORD) missing.push("NEO4J_PASSWORD");
  if (!PINECONE_API_KEY) missing.push("PINECONE_API_KEY");
  if (!process.env.PINECONE_INDEX_NAME) missing.push("PINECONE_INDEX_NAME (defaulting to movie-embeddings)");
  if (!GEMINI_API_KEY) missing.push("GEMINI_API_KEY");
  return missing;
}

// Close all open connections (call before process.exit)
async function closeConnections() {
  if (driver) {
    await driver.close();
  }
  console.log("🔌 All connections closed.");
}

// Backward-compatible aliases (qwenClient, QWEN_MODEL) kept for existing scripts
const qwenClient = llmClient;
const QWEN_MODEL = LLM_MODEL;

export {
  driver,
  pineconeIndex,
  llm,
  llmClient,
  LLM_MODEL,
  LLM_BASE_URL,
  LLM_DEFAULT_HEADERS,
  LLM_TIMEOUT_MS,
  LLM_MAX_RETRIES,
  LLM_USE_STREAM,
  qwenClient,
  QWEN_MODEL,
  stripThinkBlocks,
  embedText,
  embedTexts,
  validateEnvConfig,
  closeConnections,
};


