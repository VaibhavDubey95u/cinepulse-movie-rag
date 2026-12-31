import * as fs from "fs";
import pdf from "pdf-parse/lib/pdf-parse.js";
import { llmClient, LLM_MODEL, stripThinkBlocks } from "./2_config.js";

// ─────────────────────────────────────────────────────────────
// Prompt template — {CHUNK} is replaced with the actual PDF text
// ─────────────────────────────────────────────────────────────
const EXTRACTION_PROMPT = `You are a precise entity extractor for a movie knowledge graph.

The following is a section of a movie database document. Extract ALL movies you find in this text.

For EACH movie, output this EXACT JSON structure:
{
  "movie": {"title": "string", "year": number},
  "director": {"name": "string"},
  "actors": ["string"],
  "genres": ["string"],
  "themes": ["string"],
  "awards": ["string"]
}

Rules:
- If awards say "None", return awards as empty array []
- Keep exact names as written in the text
- Year must be a number, not string
- Return a JSON ARRAY of objects: [{...}, {...}, ...]
- Return ONLY valid JSON. No markdown, no backticks, no explanation.

--- DOCUMENT SECTION ---
{CHUNK}
--- END ---`;


/**
 * Parses the PDF file from disk and returns its raw text.
 * @param {string} pdfPath
 * @returns {Promise<string>}
 */
async function parsePDF(pdfPath) {
  console.log(`📄 Parsing PDF: ${pdfPath}`);
  const buffer = fs.readFileSync(pdfPath);
  const data = await pdf(buffer);
  console.log(`✅ PDF parsed: ${data.numpages} pages | ${data.text.length} characters`);
  return data.text;
}


/**
 * Splits the full PDF text into chunks of approximately chunkSize characters,
 * breaking at newline boundaries so movie entries are not split mid-record.
 * @param {string} text       - Full PDF text
 * @param {number} chunkSize  - Target characters per chunk (default 4000)
 * @returns {string[]}
 */
function splitTextIntoChunks(text, chunkSize = 4000) {
  const chunks = [];
  let start = 0;

  while (start < text.length) {
    let end = start + chunkSize;

    // Don't cut in the middle of a line — backtrack to the nearest newline
    if (end < text.length) {
      const newlineIdx = text.lastIndexOf("\n", end);
      if (newlineIdx > start) end = newlineIdx;
    }

    const chunk = text.slice(start, end).trim();
    if (chunk.length > 0) chunks.push(chunk);
    start = end + 1;
  }

  console.log(`✅ Split PDF into ${chunks.length} text chunks (~${chunkSize} chars each)`);
  return chunks;
}


/**
 * Sends a single text chunk to the LLM and parses the returned JSON array.
 * @param {string} chunk      - Text section containing movie entries
 * @param {number} chunkIndex - 1-based index (for logging)
 * @param {number} total      - Total chunks (for logging)
 * @returns {Promise<Array>}  - Array of entity objects (empty on failure)
 */
async function extractFromChunk(chunk, chunkIndex, total) {
  const prompt = EXTRACTION_PROMPT.replace("{CHUNK}", chunk);

  try {
    const response = await llmClient.chat.completions.create({
      model: LLM_MODEL,
      messages: [{ role: "user", content: prompt }],
      temperature: 0,
    });

    let raw = response.choices[0]?.message?.content ?? "";

    // Strip <think>...</think> blocks (including truncated unclosed tags) BEFORE markdown fences
    raw = stripThinkBlocks(raw);

    // Strip markdown fences if the model wraps output in ```json ... ```
    raw = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

    const parsed = JSON.parse(raw);
    const count = Array.isArray(parsed) ? parsed.length : 0;
    console.log(`   ✅ Chunk ${chunkIndex}/${total}: extracted ${count} movies`);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.warn(`   ⚠️ Chunk ${chunkIndex}/${total} failed: ${err.message.substring(0, 120)}`);
    return [];
  }
}


/**
 * Extracts ALL entities from the PDF:
 *  1. Parse PDF text with pdf-parse (no file upload needed)
 *  2. Split text into chunks
 *  3. Send chunks to the LLM in parallel (CONCURRENCY at a time)
 *  4. Retry failed chunks once
 *
 * @param {string} pdfPath
 * @returns {Promise<Array>}  - Flat array of all extracted entity objects
 */
async function extractAllEntities(pdfPath) {
  // ── Step 1: Parse the PDF into raw text ──
  const fullText = await parsePDF(pdfPath);

  // ── Step 2: Split into manageable chunks ──
  const chunks = splitTextIntoChunks(fullText, 4000);
  const total = chunks.length;

  // ── Pass 1: Process CONCURRENCY chunks at a time ──
  const CONCURRENCY = 1;   // Keep sequential to avoid gateway rate limits
  const results = [];
  const failedChunks = [];  // { index, chunk }

  for (let i = 0; i < chunks.length; i += CONCURRENCY) {
    const slice = chunks.slice(i, i + CONCURRENCY);
    const roundNum = Math.floor(i / CONCURRENCY) + 1;
    const totalRounds = Math.ceil(chunks.length / CONCURRENCY);

    console.log(`\n🔄 Round ${roundNum}/${totalRounds} — sending ${slice.length} chunk(s) to LLM...`);

    const promises = slice.map((chunk, j) => {
      const chunkIdx = i + j + 1;
      return extractFromChunk(chunk, chunkIdx, total)
        .then((res) => ({ chunkIdx, chunk, results: res }));
    });

    const roundResults = await Promise.all(promises);

    for (const { chunkIdx, chunk, results: res } of roundResults) {
      if (res.length > 0) {
        results.push(...res);
      } else {
        failedChunks.push({ index: chunkIdx, chunk });
        console.warn(`   ❌ Chunk ${chunkIdx} will be retried`);
      }
    }

    // Small delay between rounds to avoid overwhelming the server
    if (i + CONCURRENCY < chunks.length) {
      console.log(`   ⏳ Waiting 1s before next round...`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  console.log(`\n✅ Pass 1 done. Extracted: ${results.length} movies. Failed chunks: ${failedChunks.length}`);

  // ── Pass 2: Retry failed chunks one-by-one ──
  if (failedChunks.length > 0) {
    console.log(`\n🔁 Pass 2: Retrying ${failedChunks.length} failed chunk(s)...`);
    await new Promise((r) => setTimeout(r, 3000));

    for (const { index, chunk } of failedChunks) {
      console.log(`   🔁 Retrying chunk ${index}...`);
      const res = await extractFromChunk(chunk, index, total);

      if (res.length > 0) {
        results.push(...res);
        console.log(`   ✅ Retry success: ${res.length} movies`);
      } else {
        console.error(`   ❌ Retry failed for chunk ${index}. Skipping.`);
      }

      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  console.log(`\n🎬 Total movies extracted: ${results.length}`);
  return results;
}

export { extractAllEntities, parsePDF, splitTextIntoChunks, extractFromChunk };



