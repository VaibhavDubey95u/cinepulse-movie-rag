import { llm, driver } from "./2_config.js";

// All node types in our graph and their searchable properties
const NODE_TYPES = [
  { label: "Movie", property: "title" },
  { label: "Director", property: "name" },
  { label: "Actor", property: "name" },
  { label: "Genre", property: "name" },
  { label: "Theme", property: "name" },
  { label: "Award", property: "name" },
];

/**
 * Uses the LLM to extract meaningful entity names from a raw user query.
 * Filters out generic words and returns only person names, titles, genres, etc.
 * @param {string} query
 * @returns {Promise<string[]>}
 */
async function extractEntities(query) {
  let response;
  try {
    response = await llm.invoke([
      {
        role: "system",
        content: `You extract entity names from movie-related queries.

Extract ALL names, titles, and specific terms from the query.
Do NOT extract generic words like "movies", "recommend", "find", "show".
Do NOT extract adjectives like "good", "best", "latest".
DO extract: person names, movie titles, genre names, theme names, award names.

Respond ONLY with a JSON array of strings. No markdown, no backticks.

Examples:
"Movies directed by Christopher Nolan" → ["Christopher Nolan"]
"Action movies with Tom Hardy" → ["Action", "Tom Hardy"]
"How is DiCaprio related to Nolan?" → ["DiCaprio", "Nolan"]
"Tell me about Inception" → ["Inception"]
"Movies like Inception" → ["Inception"]
"Sci-fi movies that won Oscar" → ["Sci-fi", "Oscar"]
"Recommend me a good thriller" → ["thriller"]
"Movies about dreams and reality" → ["dreams", "reality"]`,
      },
      { role: "human", content: query },
    ]);
  } catch (err) {
    err.service = err.service || "llm";
    err.stage = err.stage || "entity_extraction";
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
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
  } catch (err) {
    console.warn("⚠️ Could not parse entity extraction response:", raw);
    return [];
  }
}


/**
 * Resolves a single entity name by searching all Neo4j node types.
 * Tries exact match first (case-insensitive), falls back to CONTAINS (partial).
 * @param {string} entityName
 * @returns {Promise<Array<{searchTerm, label, nodeName, matchType}>>}
 */
async function resolveEntity(entityName) {
  if (!driver) {
    const err = new Error("Neo4j driver is not configured (set NEO4J_URI, NEO4J_USERNAME, NEO4J_PASSWORD).");
    err.service = "neo4j";
    err.code = "CONFIG_MISSING";
    err.stage = "neo4j_entity_lookup";
    throw err;
  }

  const session = driver.session({ defaultAccessMode: "READ" });
  const matches = [];

  try {
    for (const { label, property } of NODE_TYPES) {
      // First try exact match (case-insensitive)
      const exactResult = await session.run(
        `MATCH (n:${label})
         WHERE toLower(n.${property}) = toLower($name)
         RETURN n.${property} AS nodeName, labels(n)[0] AS label
         LIMIT 5`,
        { name: entityName }
      );

      if (exactResult.records.length > 0) {
        for (const record of exactResult.records) {
          matches.push({
            searchTerm: entityName,
            label: record.get("label"),
            nodeName: record.get("nodeName"),
            matchType: "exact",
          });
        }
        continue; // Got exact match for this label, skip CONTAINS
      }

      // No exact match → try CONTAINS (partial/fuzzy)
      const partialResult = await session.run(
        `MATCH (n:${label})
         WHERE toLower(n.${property}) CONTAINS toLower($name)
         RETURN n.${property} AS nodeName, labels(n)[0] AS label
         LIMIT 5`,
        { name: entityName }
      );

      for (const record of partialResult.records) {
        matches.push({
          searchTerm: entityName,
          label: record.get("label"),
          nodeName: record.get("nodeName"),
          matchType: "partial",
        });
      }
    }
  } catch (err) {
    err.service = err.service || "neo4j";
    err.stage = err.stage || "neo4j_entity_lookup";
    throw err;
  } finally {
    await session.close();
  }

  // Prefer exact matches over partial
  const exactMatches = matches.filter((m) => m.matchType === "exact");
  if (exactMatches.length > 0) return exactMatches;

  return matches;
}


/**
 * Full entity resolution pipeline for a user query:
 *  1. Extract entity names with LLM
 *  2. Resolve each name against Neo4j nodes
 *
 * @param {string} query
 * @returns {Promise<{query, entities, unresolved}>}
 */
async function resolveQueryEntities(query) {
  console.log("🔍 Step 1: Extracting entities from query...");
  const entityNames = await extractEntities(query);
  console.log(`   ✅ Found: [${entityNames.join(", ")}]`);

  if (entityNames.length === 0) {
    return { query, entities: [], unresolved: [] };
  }

  console.log("🔍 Step 2: Resolving entities in Neo4j...");
  const resolved = [];
  const unresolved = [];

  for (const name of entityNames) {
    const matches = await resolveEntity(name);

    if (matches.length > 0) {
      for (const match of matches) {
        resolved.push(match);
        console.log(
          `   ✅ "${name}" → ${match.label} (${match.nodeName}) [${match.matchType}]`
        );
      }
    } else {
      unresolved.push(name);
      console.log(`   ❌ "${name}" → not found in graph`);
    }
  }

  return { query, entities: resolved, unresolved };
}

export { resolveQueryEntities, resolveEntity };
