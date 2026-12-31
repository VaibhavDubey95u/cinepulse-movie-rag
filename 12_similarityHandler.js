import { driver, pineconeIndex, llm, embedText } from "./2_config.js";

// ─────────────────────────────────────────────────────────────
// Helper: extract the movie title from a chunk's text field
// Format: "Movie: <title> (<year>) | ..."
// ─────────────────────────────────────────────────────────────
function extractTitleFromChunk(text) {
  const match = text.match(/^Movie:\s*(.+?)\s*\(/);
  return match ? match[1].trim() : null;
}

function assertNeo4jConfigured(stage) {
  if (!driver) {
    const err = new Error("Neo4j driver is not configured (set NEO4J_URI, NEO4J_USERNAME, NEO4J_PASSWORD).");
    err.service = "neo4j";
    err.code = "CONFIG_MISSING";
    err.stage = stage;
    throw err;
  }
}

function assertPineconeConfigured(stage) {
  if (!pineconeIndex) {
    const err = new Error("Pinecone index is not configured (set PINECONE_API_KEY and PINECONE_INDEX_NAME).");
    err.service = "pinecone";
    err.code = "CONFIG_MISSING";
    err.stage = stage;
    throw err;
  }
}

async function runTagged(service, stage, fn) {
  try {
    return await fn();
  } catch (err) {
    err.service = err.service || service;
    err.stage = err.stage || stage;
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────
// Helper: get genres of a movie from Neo4j
// ─────────────────────────────────────────────────────────────
async function getMovieGenres(movieTitle) {
  assertNeo4jConfigured("similarity_neo4j_genres");
  const session = driver.session({ defaultAccessMode: "READ" });
  try {
    const result = await runTagged("neo4j", "similarity_neo4j_genres", () =>
      session.run(
        `MATCH (m:Movie {title: $title})-[:BELONGS_TO]->(g:Genre)
         RETURN g.name AS genre`,
        { title: movieTitle }
      )
    );
    return result.records.map((r) => r.get("genre"));
  } finally {
    await session.close();
  }
}

// ─────────────────────────────────────────────────────────────
// Helper: get themes of a movie from Neo4j
// ─────────────────────────────────────────────────────────────
async function getMovieThemes(movieTitle) {
  assertNeo4jConfigured("similarity_neo4j_themes");
  const session = driver.session({ defaultAccessMode: "READ" });
  try {
    const result = await runTagged("neo4j", "similarity_neo4j_themes", () =>
      session.run(
        `MATCH (m:Movie {title: $title})-[:EXPLORES]->(t:Theme)
         RETURN t.name AS theme`,
        { title: movieTitle }
      )
    );
    return result.records.map((r) => r.get("theme"));
  } finally {
    await session.close();
  }
}

// ─────────────────────────────────────────────────────────────
// Helper: filter candidate titles to only those sharing at
//         least one genre with the source movie
// ─────────────────────────────────────────────────────────────
async function filterByGenre(candidateTitles, sourceGenres) {
  if (candidateTitles.length === 0 || sourceGenres.length === 0) return [];

  assertNeo4jConfigured("similarity_neo4j_filter");
  const session = driver.session({ defaultAccessMode: "READ" });
  try {
    const result = await runTagged("neo4j", "similarity_neo4j_filter", () =>
      session.run(
        `MATCH (m:Movie)-[:BELONGS_TO]->(g:Genre)
         WHERE m.title IN $titles
           AND g.name IN $genres
         RETURN m.title AS title, collect(DISTINCT g.name) AS genres`,
        { titles: candidateTitles, genres: sourceGenres }
      )
    );
    return result.records.map((r) => ({
      title: r.get("title"),
      genres: r.get("genres"),
    }));
  } finally {
    await session.close();
  }
}

// ─────────────────────────────────────────────────────────────
// Fallback: pure vector search when no specific movie entity
//           could be resolved from the user's query
// ─────────────────────────────────────────────────────────────
async function fallbackVectorSearch(query) {
  console.log("   🔄 Fallback: pure vector search...");
  assertPineconeConfigured("similarity_fallback_pinecone");
  const queryVector = await runTagged("embeddings", "similarity_fallback_embed", () =>
    embedText(query)
  );

  const searchResults = await runTagged("pinecone", "similarity_fallback_pinecone", () =>
    pineconeIndex.query({
      vector: queryVector,
      topK: 10,
      includeMetadata: true,
    })
  );

  if (!searchResults.matches || searchResults.matches.length === 0) {
    return "I couldn't find any similar movies.";
  }

  const candidateList = searchResults.matches.map((m) => ({
    title: m.metadata.title,
    genres: m.metadata.genres,
    chunkText: m.metadata.text || "",
  }));

  const prompt = `The user asked: "${query}"

Here are the top movie candidates found by semantic search:
${candidateList
  .map(
    (c) =>
      `- ${c.title} [Genres: ${c.genres}]\n  Context: ${c.chunkText.substring(0, 200)}`
  )
  .join("\n")}

Pick the 5 BEST recommendations and explain briefly why each fits the user's request.
Do NOT mention databases, vectors, scores, or technical terms.
Format as a numbered list.`;

  const response = await runTagged("llm", "similarity_fallback_llm", () =>
    llm.invoke([
      { role: "system", content: "You are a movie recommendation expert." },
      { role: "human", content: prompt },
    ])
  );

  let answer = response.content;
  if (Array.isArray(answer)) {
    answer = answer
      .filter((block) => typeof block === "string" || block.type === "text")
      .map((block) => (typeof block === "string" ? block : block.text))
      .join("\n");
  }
  return answer.trim();
}


// ─────────────────────────────────────────────────────────────
// Main export: handle a similarity / recommendation query
// ─────────────────────────────────────────────────────────────
async function handleSimilarityQuery(query, resolvedEntities) {
  // ── Step 1: Find the source movie from resolved entities ──
  const movieEntity = resolvedEntities.entities.find(
    (e) => e.label === "Movie"
  );

  if (!movieEntity) {
    console.log("   ⚠️ No movie entity resolved. Using fallback vector search.");
    return await fallbackVectorSearch(query);
  }

  const movieName = movieEntity.nodeName;
  console.log(`   🎬 Finding movies similar to: "${movieName}"`);

  // ── Step 2: Pinecone → top 50 candidates ──
  console.log("   📊 Searching Pinecone (top 50)...");
  assertPineconeConfigured("similarity_pinecone_search");
  const queryVector = await runTagged("embeddings", "similarity_embed_movie", () =>
    embedText(movieName)
  );

  const searchResults = await runTagged("pinecone", "similarity_pinecone_search", () =>
    pineconeIndex.query({
      vector: queryVector,
      topK: 50,
      includeMetadata: true,
    })
  );

  if (!searchResults.matches || searchResults.matches.length === 0) {
    return "I couldn't find any similar movies.";
  }

  console.log(`   ✅ Got ${searchResults.matches.length} candidates from vector search`);

  // ── Step 3: Neo4j → get source movie's genres & themes ──
  console.log("   📊 Getting source movie genres/themes from Neo4j...");
  const sourceGenres = await getMovieGenres(movieName);
  const sourceThemes = await getMovieThemes(movieName);
  console.log(`   ✅ Genres: [${sourceGenres.join(", ")}]`);
  console.log(`   ✅ Themes: [${sourceThemes.join(", ")}]`);

  if (sourceGenres.length === 0) {
    console.warn(`   ⚠️ No genres found for "${movieName}". Using vector results only.`);
    return await fallbackVectorSearch(query);
  }

  // ── Step 4: Extract movie names from top 50 chunks ──
  const candidateTitles = [];
  const chunkMap = {}; // title → chunk text

  for (const match of searchResults.matches) {
    const title = extractTitleFromChunk(match.metadata.text);
    if (title && title.toLowerCase() !== movieName.toLowerCase()) {
      if (!candidateTitles.includes(title)) {
        candidateTitles.push(title);
      }
      chunkMap[title] = match.metadata.text;
    }
  }

  console.log(`   ✅ Extracted ${candidateTitles.length} unique candidate titles`);

  // ── Step 5: Neo4j → filter by genre match ──
  console.log("   📊 Filtering by genre in Neo4j...");
  const genreMatched = await filterByGenre(candidateTitles, sourceGenres);
  console.log(`   ✅ ${genreMatched.length} movies share at least one genre`);

  if (genreMatched.length === 0) {
    return `I found movies in the database but none share genres with "${movieName}".`;
  }

  // ── Step 6: LLM → pick top 10 with reasoning ──
  console.log("   🤖 LLM selecting top 10...");

  const candidateList = genreMatched.map((m) => ({
    title: m.title,
    genres: m.genres.join(", "),
    chunkText: chunkMap[m.title] || "",
  }));

  const prompt = `The user wants movies similar to: "${movieName}"
- Genres: ${sourceGenres.join(", ")}
- Themes: ${sourceThemes.join(", ")}

Here are ${candidateList.length} movies that share at least one genre:
${candidateList
  .map(
    (c) =>
      `- ${c.title} [Genres: ${c.genres}]\n  Context: ${c.chunkText.substring(0, 200)}`
  )
  .join("\n")}

Pick the 10 BEST matches. Rank by:
1. Genre overlap (most important)
2. Theme similarity (from the chunk text)
3. Overall vibe/style match

For each pick, explain in 1-2 sentences WHY it's similar.
Do NOT mention databases, vectors, scores, or technical terms.
Format as a numbered list.`;

  const response = await runTagged("llm", "similarity_ranking_llm", () =>
    llm.invoke([
      { role: "system", content: "You are a movie recommendation expert." },
      { role: "human", content: prompt },
    ])
  );

  let answer = response.content;
  if (Array.isArray(answer)) {
    answer = answer
      .filter((block) => typeof block === "string" || block.type === "text")
      .map((block) => (typeof block === "string" ? block : block.text))
      .join("\n");
  }
  return answer.trim();
}

export { handleSimilarityQuery };
