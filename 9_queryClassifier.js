import { llm } from "./2_config.js";

/**
 * Classifies a user query as either "graph" (structured Neo4j lookup)
 * or "similarity" (vector-based recommendation via Pinecone).
 *
 * Uses the already-resolved entity context so the LLM has full knowledge
 * of what's actually in the database before it decides.
 *
 * @param {string} query             - Raw user query
 * @param {object} resolvedEntities  - Output from resolveQueryEntities()
 * @returns {Promise<{type: string, reasoning: string}>}
 */
async function classifyQuery(query, resolvedEntities) {
  // Build entity context string for the LLM
  const entityContext =
    resolvedEntities.entities.length > 0
      ? resolvedEntities.entities
          .map(
            (e) =>
              `"${e.searchTerm}" is a ${e.label} (full name: "${e.nodeName}")`
          )
          .join("\n")
      : "No entities were found in the database.";

  const unresolvedContext =
    resolvedEntities.unresolved.length > 0
      ? `\nThese terms were NOT found in the database: ${resolvedEntities.unresolved.join(", ")}`
      : "";

  const prompt = `You are a query classifier for a movie knowledge graph.

RESOLVED ENTITIES (we already looked these up in the database):
${entityContext}${unresolvedContext}

CLASSIFY the query as ONE of:

1. "graph" - anything that can be answered from structured data:
   - Finding movies/actors/directors based on specific criteria
   - Getting information about a specific entity
   - Finding how two entities are related
   - Counting, listing, filtering
   - Examples: "Movies directed by [Director]", "Tell me about [Movie]",
     "How is [Actor] related to [Director]?", "Action movies with [Actor]"

2. "similarity" - finding similar or recommended items based on themes/content:
   - The query explicitly asks for "similar", "like", "recommend"
   - The user wants to discover new things based on something they liked
   - Examples: "Movies like [Movie]", "Recommend something like [Movie]",
     "I liked [Movie], what else should I watch?"

  Respond ONLY with JSON: {"type": "graph" or "similarity", "reasoning": "..."}
  No markdown, no backticks.`;

  let response;
  try {
    response = await llm.invoke([
      { role: "system", content: prompt },
      { role: "human", content: query },
    ]);
  } catch (err) {
    err.service = err.service || "llm";
    err.stage = err.stage || "query_classification";
    throw err;
  }

  let raw = response.content;
  if (Array.isArray(raw)) {
    raw = raw
      .filter((block) => typeof block === "string" || block.type === "text")
      .map((block) => (typeof block === "string" ? block : block.text))
      .join("\n");
  }
  raw = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      console.warn("⚠️ Classifier returned non-object JSON. Defaulting to 'graph'.");
      return { type: "graph", reasoning: "Schema error — defaulting to graph" };
    }

    const normalizedType =
      typeof parsed.type === "string" ? parsed.type.trim().toLowerCase() : "";
    if (normalizedType !== "graph" && normalizedType !== "similarity") {
      console.warn(
        `⚠️ Classifier returned invalid type "${parsed.type}". Defaulting to 'graph'.`
      );
      return { type: "graph", reasoning: "Invalid type — defaulting to graph" };
    }

    const reasoning =
      typeof parsed.reasoning === "string" ? parsed.reasoning.trim() : "";
    console.log(`   🏷️  Classified as: "${normalizedType}"`);
    console.log(`   💡 Reason: ${reasoning}`);
    return { type: normalizedType, reasoning };
  } catch (err) {
    console.warn("⚠️ Could not parse classifier response. Defaulting to 'graph'.");
    return { type: "graph", reasoning: "Parse error — defaulting to graph" };
  }
}

export { classifyQuery };
