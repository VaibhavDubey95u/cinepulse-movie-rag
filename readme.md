# CinePulse AI

Full-stack, graph-augmented movie discovery and recommendation engine powered by **Neo4j** (knowledge graph), **Pinecone** (3072-dim vector search), **Gemini Embeddings** (`gemini-embedding-001`), and an OpenAI-compatible **AI API Bank** LLM gateway.

## Key Features

- **Hybrid Graph-RAG + Vector Recommendation**: Combines parameterized Neo4j Cypher templates (`8_cypherTemplates.js`) with Pinecone semantic search (`topK: 50` → Neo4j genre filter → top 10 LLM ranking, or `topK: 10` pure vector fallback → top 5).
- **SSE Chat Streaming & Domain Guard**: `POST /api/chat/stream` emits live stage updates, keepalive heartbeats (preventing blind proxy/browser timeouts), per-stage `durationMs` timings, inline **Retry** on transient errors, and a fast out-of-domain guard (`services/domainGuard.js`) for non-movie queries like `"what is array"`.
- **Frontend-Driven PDF Knowledge Studio**: Drag-and-drop PDF upload (`multer` into gitignored `uploads/` with PDF magic-byte validation), resumable JSON checkpointing (`data/checkpoints/`), and live SSE progress (`GET /api/ingest/:jobId/events`) — no CLI required.
- **DB & System Status Dashboard**: Live Neo4j node/relationship/label counts, Pinecone vector stats, config readiness flags (secrets never exposed), and lightweight `GET /healthz`.
- **Security & Production Hygiene**: Strict DOM allowlist sanitizer for markdown output, `CORS_ORIGINS` allowlist support, deterministic `.env` loading, non-root `Dockerfile`, and `.gitignore` protecting `.env`, `uploads/`, and `data/`.

## Project Structure

| File / Folder | Purpose |
| --- | --- |
| `server.js` | Express 5 server, CORS allowlist, `/healthz`, `/api/chat`, `/api/chat/stream`, `/api/ingest/*`, `/api/stats` |
| `2_config.js` | Deterministic `dotenv` loader, AI API Bank OpenAI-compatible client (headers, timeout, retries, stream fallback), Neo4j, Pinecone, Gemini embeddings |
| `services/domainGuard.js` | Fast pre-LLM and post-resolution out-of-domain query guard |
| `services/ingestionService.js` | Reusable checkpointed/resumable PDF → Entity → Neo4j → Pinecone job runner with SSE event emitter |
| `services/statsService.js` | Graceful timeout-bounded Neo4j, Pinecone, and config readiness collector |
| `public/` | 3-view workspace: Chat Explorer, PDF Knowledge Studio, DB & System Status |
| `4_entityExtractor.js` | PDF parsing, `4000`-char chunking, `<think>`-safe JSON extraction |
| `5_graphBuilder.js` | Neo4j index creation and idempotent `MERGE` graph writer (unchanged schema) |
| `6_vectorStore.js` | `3072`-dim `gemini-embedding-001` metadata formatter & Pinecone upsert contract |
| `8_cypherTemplates.js` | 9 parameterized Cypher templates (unchanged) |
| `9_entityResolver.js`, `9_queryClassifier.js`, `10_queryPlanner.js`, `11_factualHandler.js`, `12_similarityHandler.js` | Core Graph-RAG & hybrid similarity pipeline |
| `1_testConnection.js`, `7_runIndexing.js`, `13_runQuery.js` | Optional CLI diagnostics, ingestion, and terminal chat runners |

## Local Setup

```bash
npm install
cp .env.example .env   # On PowerShell: Copy-Item .env.example .env
# Fill in GEMINI_API_KEY, NEO4J_*, PINECONE_*, and LLM_* in .env

node 1_testConnection.js   # Verify external services
npm start                  # Open http://localhost:3000
```

## API Endpoints

- `GET /healthz` — Fast liveness/readiness check (no external DB calls).
- `POST /api/chat` — JSON query endpoint returning `{ answer, classification, timings }`.
- `POST /api/chat/stream` — SSE endpoint emitting `start`, `status`, `timing`, `result`, `error`, and `done` events with `15s` heartbeats.
- `POST /api/ingest/start` — Multipart PDF upload (`file`), `{ "resumeJobId": "..." }`, or `{ "useBundledSample": true }`.
- `GET /api/ingest/jobs` — Lists recent checkpointed jobs and active job ID.
- `GET /api/ingest/:jobId/events` — SSE live progress & log stream for an ingestion job.
- `GET /api/stats` — Neo4j counts/labels, Pinecone vector count/dimension, LLM config summary, and readiness flags.

## Deploying to GitHub & Render

### 1. Push cleanly to GitHub (never commit secrets)
Verify `.gitignore` excludes `.env`, `node_modules/`, `uploads/`, and `data/`.
```bash
git init
git add .
git status   # Confirm .env is NOT listed!
git commit -m "feat: CinePulse AI full-stack Graph-RAG movie engine"
git remote add origin https://github.com/<your-user>/cinepulse-ai.git
git push -u origin main
```

### 2. Deploy on Render (Web Service)
- **Runtime**: Node (or **Docker** using the included `Dockerfile`).
- **Build Command** (Node): `npm ci --omit=dev`
- **Start Command** (Node): `npm start`
- **Health Check Path**: `/healthz`
- **Environment Variables** (set in Render Dashboard, never in git):
  - `NODE_ENV=production`
  - `GEMINI_API_KEY`
  - `NEO4J_URI`, `NEO4J_USERNAME`, `NEO4J_PASSWORD`
  - `PINECONE_API_KEY`, `PINECONE_INDEX_NAME=movie-embeddings`
  - `LLM_BASE_URL=https://ai-api-bank.hellocloud000.workers.dev/v1`
  - `LLM_API_KEY`
  - `LLM_MODEL=auto`
  - `LLM_ROUTING_PROFILE=balanced`
  - `LLM_USER_ID=user_123`
  - `LLM_TIMEOUT_MS=30000`
  - `LLM_MAX_RETRIES=2`
  - `LLM_USE_STREAM=true`
  - `CORS_ORIGINS` (optional comma-separated frontend origins if hosted separately)
  - `MAX_UPLOAD_MB=15` (optional)

> **Note on Render ephemeral storage:** Uploaded PDFs (`uploads/`) and checkpoint files (`data/checkpoints/`) live on the container filesystem. Attach a Render Persistent Disk mounted to `/app/uploads` and `/app/data` (or re-upload if a container restarts mid-job). Neo4j Aura and Pinecone data remain persisted in the cloud.

### 3. Optional Docker Run
```bash
docker build -t cinepulse-ai .
docker run --rm -p 3000:3000 --env-file .env cinepulse-ai
```
