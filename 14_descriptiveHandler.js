import { driver, llm } from "./2_config.js";

/**
 * Handles descriptive / open-ended queries about movies that don't map
 * neatly to a single Cypher template.  Examples:
 *   - "Tell me about Christopher Nolan's career"
 *   - "What is the connection between Inception and The Dark Knight?"
 *   - "Summarise the themes in Tarantino's films"
 *
 * Strategy:
 *  1. Pull all relevant data from Neo4j for the resolved entities
 *  2. Feed that context to the LLM to generate a rich, free-form answer
 *
 * @param {string} query             - Raw user query
 * @param {object} resolvedEntities  - Output from resolveQueryEntities()
 * @returns {Promise<string>}        - Natural-language answer
 */
async function handleDescriptiveQuery(query, resolvedEntities) {
  console.log("   📝 Gathering context for descriptive answer...");

  const contextParts = [];

  // ── Fetch data for each resolved entity ──
  for (const entity of resolvedEntities.entities) {
    const data = await fetchEntityContext(entity);
    if (data) {
      contextParts.push(data);
    }
  }

  if (contextParts.length === 0) {
    console.warn("   ⚠️ No context could be fetched from the database.");
    return "I don't have enough information in my database to answer that question.";
  }

  const context = contextParts.join("\n\n");
  console.log(
    `   ✅ Context gathered (${context.length} chars). Generating answer...`
  );

  // ── Ask LLM to synthesise a descriptive answer ──
  const prompt = `The user asked: "${query}"

Here is the relevant data from the movie database:
${context}

Write a detailed, engaging answer based ONLY on the data above.
- Write in a natural, conversational style — like a knowledgeable movie critic.
- Do NOT mention databases, queries, vectors, or technical terms.
- Use paragraphs, not bullet points, for a descriptive feel.
- If there are interesting patterns or connections in the data, highlight them.`;

  const response = await llm.invoke([
    {
      role: "system",
      content:
        "You are an expert movie critic and historian. You write insightful, engaging responses about films and filmmakers.",
    },
    { role: "human", content: prompt },
  ]);

  let answer = response.content;
  if (Array.isArray(answer)) {
    answer = answer
      .filter((block) => typeof block === "string" || block.type === "text")
      .map((block) => (typeof block === "string" ? block : block.text))
      .join("\n");
  }
  return answer.trim();
}


/**
 * Fetches rich context for a single resolved entity from Neo4j.
 * @param {{label: string, nodeName: string}} entity
 * @returns {Promise<string|null>}
 */
async function fetchEntityContext(entity) {
  const session = driver.session({ defaultAccessMode: "READ" });

  try {
    switch (entity.label) {
      case "Movie": {
        console.log(`   🎬 Fetching full details for Movie: "${entity.nodeName}"`);
        const result = await session.run(
          `MATCH (m:Movie {title: $title})
           OPTIONAL MATCH (m)<-[:DIRECTED]-(d:Director)
           OPTIONAL MATCH (m)<-[:ACTED_IN]-(a:Actor)
           OPTIONAL MATCH (m)-[:BELONGS_TO]->(g:Genre)
           OPTIONAL MATCH (m)-[:EXPLORES]->(t:Theme)
           OPTIONAL MATCH (m)-[:WON]->(aw:Award)
           RETURN m.title AS title, m.year AS year,
                  d.name AS director,
                  collect(DISTINCT a.name) AS actors,
                  collect(DISTINCT g.name) AS genres,
                  collect(DISTINCT t.name) AS themes,
                  collect(DISTINCT aw.name + " (" + aw.category + ")") AS awards`,
          { title: entity.nodeName }
        );
        if (result.records.length === 0) return null;
        const r = result.records[0];
        return [
          `Movie: ${r.get("title")} (${r.get("year")})`,
          `Director: ${r.get("director")}`,
          `Actors: ${r.get("actors").join(", ")}`,
          `Genres: ${r.get("genres").join(", ")}`,
          `Themes: ${r.get("themes").join(", ")}`,
          `Awards: ${r.get("awards").join(", ") || "None"}`,
        ].join("\n");
      }

      case "Director": {
        console.log(`   🎥 Fetching filmography for Director: "${entity.nodeName}"`);
        const result = await session.run(
          `MATCH (d:Director {name: $name})-[:DIRECTED]->(m:Movie)
           OPTIONAL MATCH (m)-[:BELONGS_TO]->(g:Genre)
           OPTIONAL MATCH (m)-[:WON]->(aw:Award)
           RETURN m.title AS title, m.year AS year,
                  collect(DISTINCT g.name) AS genres,
                  collect(DISTINCT aw.name) AS awards
           ORDER BY m.year DESC`,
          { name: entity.nodeName }
        );
        if (result.records.length === 0) return null;
        const filmography = result.records
          .map((r) => {
            const awards =
              r.get("awards").length > 0
                ? ` | Awards: ${r.get("awards").join(", ")}`
                : "";
            return `  - ${r.get("title")} (${r.get("year")}) [${r.get("genres").join(", ")}]${awards}`;
          })
          .join("\n");
        return `Director: ${entity.nodeName}\nFilmography:\n${filmography}`;
      }

      case "Actor": {
        console.log(`   🌟 Fetching filmography for Actor: "${entity.nodeName}"`);
        const result = await session.run(
          `MATCH (a:Actor {name: $name})-[:ACTED_IN]->(m:Movie)
           OPTIONAL MATCH (m)<-[:DIRECTED]-(d:Director)
           OPTIONAL MATCH (m)-[:BELONGS_TO]->(g:Genre)
           RETURN m.title AS title, m.year AS year,
                  d.name AS director,
                  collect(DISTINCT g.name) AS genres
           ORDER BY m.year DESC`,
          { name: entity.nodeName }
        );
        if (result.records.length === 0) return null;
        const filmography = result.records
          .map(
            (r) =>
              `  - ${r.get("title")} (${r.get("year")}) | Dir: ${r.get("director")} [${r.get("genres").join(", ")}]`
          )
          .join("\n");
        return `Actor: ${entity.nodeName}\nFilmography:\n${filmography}`;
      }

      default: {
        console.log(`   ℹ️ No special handler for label "${entity.label}". Skipping.`);
        return null;
      }
    }
  } finally {
    await session.close();
  }
}

export { handleDescriptiveQuery };
