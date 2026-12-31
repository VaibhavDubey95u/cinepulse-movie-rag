import {
  driver,
  pineconeIndex,
  llm,
  llmClient,
  LLM_MODEL,
  LLM_BASE_URL,
  LLM_TIMEOUT_MS,
  LLM_MAX_RETRIES,
  LLM_USE_STREAM,
  embedText,
  validateEnvConfig,
  closeConnections,
} from "./2_config.js";

async function testConnections() {
  console.log("🚀 CinePulse AI — Testing all connections...\n");

  const missingEnv = validateEnvConfig();
  if (missingEnv.length > 0) {
    console.warn(`⚠️ Missing env vars: ${missingEnv.join(", ")}\n`);
  }

  console.log(
    `ℹ️  LLM Config: baseURL=${LLM_BASE_URL} | model=${LLM_MODEL} | timeout=${LLM_TIMEOUT_MS}ms | retries=${LLM_MAX_RETRIES} | stream=${LLM_USE_STREAM}\n`
  );

  // ── Test 1: Neo4j ──
  try {
    if (!driver) throw new Error("Neo4j credentials missing in .env");
    const session = driver.session();
    const result = await session.run("RETURN 'Neo4j Connected!' AS message");
    console.log("✅ Neo4j:", result.records[0].get("message"));
    await session.close();
  } catch (err) {
    console.error("❌ Neo4j:", err.message);
  }

  // ── Test 2: Pinecone ──
  try {
    if (!pineconeIndex) throw new Error("Pinecone credentials missing in .env");
    const stats = await pineconeIndex.describeIndexStats();
    console.log(
      "✅ Pinecone: Connected | Vectors:",
      stats.totalRecordCount || 0,
      "| Dim:",
      stats.dimension
    );
  } catch (err) {
    console.error("❌ Pinecone:", err.message);
  }

  // ── Test 3: AI API Bank (non-streaming OpenAI-compatible API) ──
  try {
    const response = await llmClient.chat.completions.create({
      model: LLM_MODEL,
      messages: [{ role: "user", content: "Say 'LLM Connected!' and nothing else." }],
      temperature: 0,
    });
    const text = response.choices?.[0]?.message?.content ?? "";
    console.log("✅ AI API Bank (non-stream):", String(text).trim());
  } catch (err) {
    console.error(
      "❌ AI API Bank (non-stream):",
      err.status ? `[HTTP ${err.status}] ${err.message}` : err.message
    );
  }

  // ── Test 4: LLM wrapper (llm.invoke with stream/non-stream fallback) ──
  try {
    const response = await llm.invoke("Say 'LLM wrapper OK!' and nothing else.");
    console.log("✅ LLM wrapper (llm.invoke):", response.content.trim());
  } catch (err) {
    console.error(
      "❌ LLM wrapper (llm.invoke):",
      err.status ? `[HTTP ${err.status}] ${err.message}` : err.message
    );
  }

  // ── Test 5: Gemini Embeddings (gemini-embedding-001 → 3072 dim) ──
  try {
    const vector = await embedText("test embedding");
    console.log("✅ Gemini Embeddings (gemini-embedding-001): Dimension =", vector.length);
  } catch (err) {
    console.error("❌ Gemini Embeddings:", err.message);
  }

  await closeConnections();
  console.log("\n✅ CinePulse AI connection tests complete.");
}

testConnections();
