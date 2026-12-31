import fs from "fs";
import path from "path";
import crypto from "crypto";
import { EventEmitter } from "events";
import { fileURLToPath } from "url";
import { driver, pineconeIndex, embedTexts, embedText } from "../2_config.js";
import { parsePDF, splitTextIntoChunks, extractFromChunk } from "../4_entityExtractor.js";
import { insertMovieGraph } from "../5_graphBuilder.js";
import { createEmbeddingText } from "../6_vectorStore.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const UPLOADS_DIR = path.join(ROOT_DIR, "uploads");
const CHECKPOINTS_DIR = path.join(ROOT_DIR, "data", "checkpoints");
const BUNDLED_PDF_PATH = path.join(ROOT_DIR, "movie.pdf");

const CHUNK_SIZE = 4000;
const EXPECTED_DIM = 3072; // gemini-embedding-001 dimension — must match Pinecone index
const VECTOR_BATCH_SIZE = 50;
const MAX_LOGS = 200;

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(CHECKPOINTS_DIR, { recursive: true });

const ingestionEvents = new EventEmitter();
ingestionEvents.setMaxListeners(50);

let activeJobId = null;

function nowIso() {
  return new Date().toISOString();
}

function getCheckpointPath(jobId) {
  if (!/^job_[a-z0-9_]+$/i.test(String(jobId || ""))) {
    const err = new Error("Invalid job ID.");
    err.status = 400;
    err.code = "INVALID_JOB_ID";
    throw err;
  }
  return path.join(CHECKPOINTS_DIR, `${jobId}.json`);
}

function saveCheckpoint(job) {
  job.updatedAt = nowIso();
  const target = getCheckpointPath(job.jobId);
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(job, null, 2), "utf8");
  fs.renameSync(tmp, target);
}

function loadCheckpoint(jobId) {
  const target = getCheckpointPath(jobId);
  if (!fs.existsSync(target)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(target, "utf8"));
}

function appendLog(job, level, message) {
  const entry = { ts: nowIso(), level, message };
  job.logs = Array.isArray(job.logs) ? job.logs : [];
  job.logs.push(entry);
  if (job.logs.length > MAX_LOGS) {
    job.logs = job.logs.slice(-MAX_LOGS);
  }
  ingestionEvents.emit(`job:${job.jobId}`, { event: "log", data: entry });
}

function getJobSummary(job) {
  if (!job) return null;
  const completedChunkCount = Object.keys(job.completedChunks || {}).length;
  const canResume =
    activeJobId !== job.jobId &&
    (job.status === "failed" ||
      (job.status === "completed_with_warnings" && (job.failedChunks?.length || 0) > 0)) &&
    Boolean(job.filePath && fs.existsSync(job.filePath));

  return {
    jobId: job.jobId,
    status: job.status,
    stage: job.stage,
    fileName: job.fileName,
    fileSize: job.fileSize || 0,
    chunkSize: job.chunkSize || CHUNK_SIZE,
    totalChunks: job.totalChunks || 0,
    completedChunkCount,
    failedChunks: Array.isArray(job.failedChunks) ? job.failedChunks : [],
    extractedCount: Array.isArray(job.extractedEntities) ? job.extractedEntities.length : 0,
    graph: {
      total: job.graph?.total || 0,
      insertedCount: job.graph?.insertedCount || 0,
    },
    vector: {
      total: job.vector?.total || 0,
      upsertedCount: job.vector?.upsertedCount || 0,
      skippedCount: job.vector?.skippedTitles?.length || 0,
    },
    progress: job.progress || { percent: 0, message: "" },
    error: job.error || null,
    canResume,
    isActive: activeJobId === job.jobId,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    completedAt: job.completedAt || null,
    logs: Array.isArray(job.logs) ? job.logs.slice(-80) : [],
  };
}

function emitProgress(job, percent, message, extra = {}) {
  job.progress = { percent: Math.min(100, Math.max(0, Math.round(percent))), message };
  saveCheckpoint(job);
  ingestionEvents.emit(`job:${job.jobId}`, {
    event: "progress",
    data: { ...getJobSummary(job), ...extra },
  });
}

function isPdfMagicBytes(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(5);
    const bytesRead = fs.readSync(fd, buf, 0, 5, 0);
    return bytesRead === 5 && buf.toString("ascii") === "%PDF-";
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function isValidEntity(entity) {
  return (
    entity &&
    typeof entity === "object" &&
    typeof entity.movie?.title === "string" &&
    entity.movie.title.trim().length > 0 &&
    typeof entity.director?.name === "string" &&
    entity.director.name.trim().length > 0 &&
    Array.isArray(entity.actors) &&
    Array.isArray(entity.genres) &&
    Array.isArray(entity.themes) &&
    Array.isArray(entity.awards)
  );
}

function movieVectorId(entity) {
  return entity.movie.title.replace(/\s+/g, "-").toLowerCase();
}

function rebuildEntitiesFromChunks(completedChunks) {
  const keys = Object.keys(completedChunks || {})
    .map((k) => Number.parseInt(k, 10))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);

  const list = [];
  for (const idx of keys) {
    const arr = completedChunks[String(idx)];
    if (!Array.isArray(arr)) continue;
    for (const entity of arr) {
      if (isValidEntity(entity)) {
        list.push(entity);
      }
    }
  }
  return list;
}

async function createNeo4jIndexes() {
  const indexSession = driver.session();
  try {
    await indexSession.run("CREATE INDEX IF NOT EXISTS FOR (m:Movie) ON (m.title)");
    await indexSession.run("CREATE INDEX IF NOT EXISTS FOR (d:Director) ON (d.name)");
    await indexSession.run("CREATE INDEX IF NOT EXISTS FOR (a:Actor) ON (a.name)");
    await indexSession.run("CREATE INDEX IF NOT EXISTS FOR (g:Genre) ON (g.name)");
    await indexSession.run("CREATE INDEX IF NOT EXISTS FOR (t:Theme) ON (t.name)");
    await indexSession.run("CREATE INDEX IF NOT EXISTS FOR (aw:Award) ON (aw.name, aw.category)");
  } finally {
    await indexSession.close();
  }
}

async function embedBatchWithValidation(texts, onLog) {
  let vectors;
  try {
    vectors = await embedTexts(texts);
  } catch (err) {
    onLog("warn", `Batch embed failed (${err.message.slice(0, 90)}). Retrying individually...`);
    vectors = new Array(texts.length).fill(null);
  }

  const validated = [];
  for (let i = 0; i < texts.length; i += 1) {
    const vec = vectors[i];
    if (Array.isArray(vec) && vec.length === EXPECTED_DIM) {
      validated.push(vec);
      continue;
    }

    try {
      await new Promise((r) => setTimeout(r, 800));
      const retried = await embedText(texts[i]);
      if (Array.isArray(retried) && retried.length === EXPECTED_DIM) {
        validated.push(retried);
      } else {
        onLog("warn", `Embedding returned invalid dim=${retried?.length ?? 0} for item ${i + 1}; skipping.`);
        validated.push(null);
      }
    } catch (retryErr) {
      onLog("warn", `Embedding retry error for item ${i + 1}: ${retryErr.message.slice(0, 90)}`);
      validated.push(null);
    }
  }
  return validated;
}

/**
 * Runs (or resumes) the full 4-stage ingestion pipeline with per-chunk / per-movie / per-batch checkpoints.
 */
async function executeJob(job) {
  const startedAt = Date.now();
  try {
    job.status = "running";
    job.error = null;

    // ── Stage 1: Parse & chunk PDF ──
    job.stage = "parsing";
    appendLog(job, "info", `Parsing PDF: ${job.fileName}`);
    emitProgress(job, 2, `Parsing ${job.fileName}...`);

    if (!fs.existsSync(job.filePath)) {
      throw new Error(`Source PDF is no longer available on disk: ${job.fileName}`);
    }

    const fullText = await parsePDF(job.filePath);
    const chunks = splitTextIntoChunks(fullText, job.chunkSize || CHUNK_SIZE);
    job.totalChunks = chunks.length;

    if (chunks.length === 0) {
      throw new Error("The uploaded PDF contains no extractable text.");
    }

    appendLog(job, "info", `Split into ${chunks.length} chunks (~${job.chunkSize || CHUNK_SIZE} chars each).`);

    // ── Stage 2: Extract entities (resumable per chunk) ──
    job.stage = "extracting";
    job.completedChunks = job.completedChunks || {};
    const previouslyFailed = Array.isArray(job.failedChunks) ? job.failedChunks : [];
    const pendingIndices = [];

    for (let i = 0; i < chunks.length; i += 1) {
      if (!Object.prototype.hasOwnProperty.call(job.completedChunks, String(i))) {
        pendingIndices.push(i);
      }
    }

    const resumedSkipped = chunks.length - pendingIndices.length;
    if (resumedSkipped > 0) {
      appendLog(
        job,
        "info",
        `Resuming extraction: skipping ${resumedSkipped}/${chunks.length} already-checkpointed chunk(s).`
      );
    } else if (previouslyFailed.length > 0) {
      appendLog(job, "info", `Retrying ${previouslyFailed.length} previously failed chunk(s).`);
    }

    const failedPass1 = [];
    for (const idx of pendingIndices) {
      const doneCount = Object.keys(job.completedChunks).length;
      const pct = 5 + (doneCount / chunks.length) * 45;
      emitProgress(job, pct, `Extracting chunk ${idx + 1}/${chunks.length}...`);

      const extracted = await extractFromChunk(chunks[idx], idx + 1, chunks.length);
      const validItems = extracted.filter(isValidEntity);

      if (validItems.length > 0) {
        job.completedChunks[String(idx)] = validItems;
        appendLog(job, "info", `Chunk ${idx + 1}/${chunks.length}: extracted ${validItems.length} movie(s).`);
      } else {
        failedPass1.push(idx);
        appendLog(job, "warn", `Chunk ${idx + 1}/${chunks.length}: no movies extracted; queued for retry.`);
      }

      saveCheckpoint(job);
      if (idx !== pendingIndices[pendingIndices.length - 1]) {
        await new Promise((r) => setTimeout(r, 400));
      }
    }

    const stillFailed = [];
    if (failedPass1.length > 0) {
      appendLog(job, "info", `Pass 2: retrying ${failedPass1.length} failed chunk(s)...`);
      await new Promise((r) => setTimeout(r, 1500));

      for (const idx of failedPass1) {
        emitProgress(
          job,
          5 + (Object.keys(job.completedChunks).length / chunks.length) * 45,
          `Retrying chunk ${idx + 1}/${chunks.length}...`
        );
        const extracted = await extractFromChunk(chunks[idx], idx + 1, chunks.length);
        const validItems = extracted.filter(isValidEntity);

        if (validItems.length > 0) {
          job.completedChunks[String(idx)] = validItems;
          appendLog(job, "info", `Retry succeeded for chunk ${idx + 1}: ${validItems.length} movie(s).`);
        } else {
          stillFailed.push(idx + 1); // 1-based for user display
          appendLog(job, "error", `Retry failed for chunk ${idx + 1}; checkpoint kept for resume.`);
        }
        saveCheckpoint(job);
        await new Promise((r) => setTimeout(r, 600));
      }
    }

    job.failedChunks = stillFailed;
    job.extractedEntities = rebuildEntitiesFromChunks(job.completedChunks);
    saveCheckpoint(job);

    if (job.extractedEntities.length === 0) {
      throw new Error(
        "Entity extraction produced 0 valid movies. Check LLM API configuration and click Resume to retry."
      );
    }

    appendLog(
      job,
      "info",
      `Entity extraction complete: ${job.extractedEntities.length} movie(s) ready${stillFailed.length ? ` (${stillFailed.length} chunk(s) failed)` : ""}.`
    );

    // ── Stage 3: Build Neo4j Knowledge Graph (resumable per movie) ──
    if (!driver) {
      throw new Error("Neo4j is not configured (set NEO4J_URI, NEO4J_USERNAME, NEO4J_PASSWORD).");
    }
    job.stage = "graph";
    job.graph = job.graph || { total: 0, insertedCount: 0, insertedTitles: [] };
    const insertedSet = new Set(job.graph.insertedTitles || []);
    job.graph.total = job.extractedEntities.length;

    emitProgress(job, 52, "Ensuring Neo4j indexes...");
    await createNeo4jIndexes();
    appendLog(job, "info", "Neo4j indexes verified.");

    for (let i = 0; i < job.extractedEntities.length; i += 1) {
      const entity = job.extractedEntities[i];
      const titleKey = entity.movie.title;
      if (insertedSet.has(titleKey)) {
        continue;
      }

      await insertMovieGraph(entity);
      insertedSet.add(titleKey);
      job.graph.insertedTitles = Array.from(insertedSet);
      job.graph.insertedCount = insertedSet.size;

      if (insertedSet.size % 10 === 0 || i === job.extractedEntities.length - 1) {
        const pct = 54 + (insertedSet.size / job.extractedEntities.length) * 20;
        emitProgress(
          job,
          pct,
          `Neo4j graph: ${insertedSet.size}/${job.extractedEntities.length} movies inserted`
        );
      }
    }

    appendLog(job, "info", `Neo4j graph complete: ${job.graph.insertedCount} movie(s) merged.`);

    // ── Stage 4: Build Pinecone Vector Store (resumable per batch) ──
    if (!pineconeIndex) {
      throw new Error("Pinecone is not configured (set PINECONE_API_KEY and PINECONE_INDEX_NAME).");
    }
    job.stage = "vector";
    job.vector = job.vector || { total: 0, upsertedCount: 0, upsertedIds: [], skippedTitles: [] };
    const upsertedSet = new Set(job.vector.upsertedIds || []);
    const skippedTitles = new Set(job.vector.skippedTitles || []);
    job.vector.total = job.extractedEntities.length;

    const remainingEntities = job.extractedEntities.filter(
      (entity) => !upsertedSet.has(movieVectorId(entity))
    );

    if (remainingEntities.length < job.extractedEntities.length) {
      appendLog(
        job,
        "info",
        `Resuming Pinecone upsert: skipping ${job.extractedEntities.length - remainingEntities.length} already-upserted movie(s).`
      );
    }

    const totalBatches = Math.max(1, Math.ceil(remainingEntities.length / VECTOR_BATCH_SIZE));
    for (let i = 0; i < remainingEntities.length; i += VECTOR_BATCH_SIZE) {
      const batch = remainingEntities.slice(i, i + VECTOR_BATCH_SIZE);
      const batchNum = Math.floor(i / VECTOR_BATCH_SIZE) + 1;
      const pct = 75 + (batchNum / totalBatches) * 23;
      emitProgress(job, pct, `Embedding & upserting Pinecone batch ${batchNum}/${totalBatches}...`);

      // Reuse exact metadata.text format from 6_vectorStore.js
      const texts = batch.map((entity) => createEmbeddingText(entity));
      const vectors = await embedBatchWithValidation(texts, (level, msg) =>
        appendLog(job, level, msg)
      );

      const records = [];
      for (let j = 0; j < batch.length; j += 1) {
        const vec = vectors[j];
        if (vec === null) {
          skippedTitles.add(batch[j].movie.title);
          continue;
        }
        const id = movieVectorId(batch[j]);
        records.push({
          id,
          values: vec,
          metadata: {
            title: batch[j].movie.title,
            year: batch[j].movie.year,
            director: batch[j].director.name,
            genres: batch[j].genres.join(", "),
            themes: batch[j].themes.join(", "),
            actors: batch[j].actors.join(", "),
            text: texts[j],
          },
        });
      }

      if (records.length > 0) {
        await pineconeIndex.upsert({ records });
        for (const rec of records) {
          upsertedSet.add(rec.id);
          skippedTitles.delete(rec.metadata.title);
        }
        job.vector.upsertedIds = Array.from(upsertedSet);
        job.vector.upsertedCount = upsertedSet.size;
        appendLog(job, "info", `Pinecone batch ${batchNum}/${totalBatches}: upserted ${records.length} vector(s).`);
      } else {
        appendLog(job, "warn", `Pinecone batch ${batchNum}/${totalBatches}: no valid vectors to upsert.`);
      }

      job.vector.skippedTitles = Array.from(skippedTitles);
      saveCheckpoint(job);

      if (i + VECTOR_BATCH_SIZE < remainingEntities.length) {
        await new Promise((r) => setTimeout(r, 800));
      }
    }

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    job.completedAt = nowIso();
    if (job.failedChunks.length > 0 || (job.vector.skippedTitles?.length || 0) > 0) {
      job.status = "completed_with_warnings";
      job.stage = "completed";
      appendLog(
        job,
        "warn",
        `Completed with warnings in ${elapsedSec}s (${job.failedChunks.length} failed chunk(s), ${job.vector.skippedTitles.length} skipped vector(s)).`
      );
      emitProgress(job, 100, `Completed with warnings in ${elapsedSec}s`);
    } else {
      job.status = "completed";
      job.stage = "completed";
      appendLog(job, "info", `Indexing complete in ${elapsedSec}s.`);
      emitProgress(job, 100, `Completed in ${elapsedSec}s`);
    }

    ingestionEvents.emit(`job:${job.jobId}`, { event: "done", data: getJobSummary(job) });
  } catch (err) {
    job.status = "failed";
    job.error = err?.message || String(err);
    appendLog(job, "error", `Pipeline paused at stage "${job.stage}": ${job.error}`);
    saveCheckpoint(job);
    ingestionEvents.emit(`job:${job.jobId}`, {
      event: "error",
      data: { ...getJobSummary(job), message: job.error },
    });
  } finally {
    if (activeJobId === job.jobId) {
      activeJobId = null;
    }
  }
}

function startIngestionJob({ filePath, fileName, fileSize = 0 }) {
  if (activeJobId) {
    const err = new Error("Another ingestion job is already running.");
    err.status = 409;
    err.code = "JOB_ALREADY_RUNNING";
    err.activeJobId = activeJobId;
    throw err;
  }

  if (!filePath || !fs.existsSync(filePath)) {
    const err = new Error("PDF file not found.");
    err.status = 400;
    err.code = "FILE_NOT_FOUND";
    throw err;
  }

  if (!isPdfMagicBytes(filePath)) {
    const err = new Error("Uploaded file is not a valid PDF document.");
    err.status = 400;
    err.code = "INVALID_PDF";
    throw err;
  }

  const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  const job = {
    jobId,
    status: "queued",
    stage: "queued",
    fileName: path.basename(fileName || "document.pdf"),
    filePath: path.resolve(filePath),
    fileSize,
    chunkSize: CHUNK_SIZE,
    totalChunks: 0,
    completedChunks: {},
    failedChunks: [],
    extractedEntities: [],
    graph: { total: 0, insertedCount: 0, insertedTitles: [] },
    vector: { total: 0, upsertedCount: 0, upsertedIds: [], skippedTitles: [] },
    progress: { percent: 0, message: "Queued" },
    error: null,
    logs: [],
    createdAt: nowIso(),
    updatedAt: nowIso(),
    completedAt: null,
  };

  activeJobId = jobId;
  saveCheckpoint(job);
  appendLog(job, "info", `Job ${jobId} created for ${job.fileName}.`);

  setImmediate(() => {
    executeJob(job);
  });

  return getJobSummary(job);
}

function resumeIngestionJob(jobId) {
  if (activeJobId) {
    const err = new Error("Another ingestion job is already running.");
    err.status = 409;
    err.code = "JOB_ALREADY_RUNNING";
    err.activeJobId = activeJobId;
    throw err;
  }

  const job = loadCheckpoint(jobId);
  if (!job) {
    const err = new Error(`Job "${jobId}" was not found.`);
    err.status = 404;
    err.code = "JOB_NOT_FOUND";
    throw err;
  }

  if (!job.filePath || !fs.existsSync(job.filePath)) {
    const err = new Error("Source PDF for this job is no longer on disk; please re-upload.");
    err.status = 400;
    err.code = "SOURCE_PDF_MISSING";
    throw err;
  }

  job.status = "queued";
  job.error = null;
  activeJobId = job.jobId;
  saveCheckpoint(job);
  appendLog(job, "info", `Resuming job ${job.jobId} from checkpoint (stage: ${job.stage}).`);

  setImmediate(() => {
    executeJob(job);
  });

  return getJobSummary(job);
}

function getJob(jobId) {
  const job = loadCheckpoint(jobId);
  return getJobSummary(job);
}

function listJobs(limit = 15) {
  if (!fs.existsSync(CHECKPOINTS_DIR)) return [];
  const files = fs
    .readdirSync(CHECKPOINTS_DIR)
    .filter((f) => f.endsWith(".json") && /^job_[a-z0-9_]+\.json$/i.test(f));

  const jobs = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(CHECKPOINTS_DIR, file), "utf8"));
      jobs.push(getJobSummary(parsed));
    } catch {
      // Ignore corrupt checkpoint files
    }
  }

  return jobs
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
    .slice(0, limit);
}

function getActiveJobId() {
  return activeJobId;
}

function getBundledPdfInfo() {
  if (!fs.existsSync(BUNDLED_PDF_PATH)) {
    return null;
  }
  const stat = fs.statSync(BUNDLED_PDF_PATH);
  return {
    filePath: BUNDLED_PDF_PATH,
    fileName: "movie.pdf",
    fileSize: stat.size,
  };
}

/**
 * CLI-friendly runner that executes the same checkpointed pipeline synchronously.
 */
async function runIngestionSync(pdfPath) {
  const resolved = path.resolve(pdfPath);
  const stat = fs.statSync(resolved);
  const summary = startIngestionJob({
    filePath: resolved,
    fileName: path.basename(resolved),
    fileSize: stat.size,
  });

  await new Promise((resolve) => {
    const channel = `job:${summary.jobId}`;
    const onEvent = (evt) => {
      if (evt.event === "log") {
        console.log(`   [${evt.data.level.toUpperCase()}] ${evt.data.message}`);
      }
      if (evt.event === "done" || evt.event === "error") {
        ingestionEvents.off(channel, onEvent);
        resolve(evt);
      }
    };
    ingestionEvents.on(channel, onEvent);
  });

  return getJob(summary.jobId);
}

export {
  UPLOADS_DIR,
  CHECKPOINTS_DIR,
  ingestionEvents,
  startIngestionJob,
  resumeIngestionJob,
  getJob,
  listJobs,
  getActiveJobId,
  getBundledPdfInfo,
  isPdfMagicBytes,
  runIngestionSync,
};
