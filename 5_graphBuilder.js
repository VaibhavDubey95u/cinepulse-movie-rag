import { driver } from "./2_config.js";

/**
 * Inserts one movie entity (and all its related nodes/relationships) into Neo4j.
 * Uses MERGE so re-running is safe (idempotent).
 * @param {object} entity - A single extracted entity object
 */
async function insertMovieGraph(entity) {
  const session = driver.session();

  try {
    await session.executeWrite(async (tx) => {
      // ── Movie node ──
      await tx.run(
        `MERGE (m:Movie {title: $title})
         SET m.year = $year`,
        { title: entity.movie.title, year: entity.movie.year }
      );

      // ── Director node + DIRECTED relationship ──
      await tx.run(
        `MERGE (d:Director {name: $name})
         MERGE (m:Movie {title: $title})
         MERGE (d)-[:DIRECTED]->(m)`,
        { name: entity.director.name, title: entity.movie.title }
      );

      // ── Actor nodes + ACTED_IN relationships ──
      for (const actorName of entity.actors) {
        await tx.run(
          `MERGE (a:Actor {name: $name})
           MERGE (m:Movie {title: $title})
           MERGE (a)-[:ACTED_IN]->(m)`,
          { name: actorName, title: entity.movie.title }
        );
      }

      // ── Genre nodes + BELONGS_TO relationships ──
      for (const genreName of entity.genres) {
        await tx.run(
          `MERGE (g:Genre {name: $name})
           MERGE (m:Movie {title: $title})
           MERGE (m)-[:BELONGS_TO]->(g)`,
          { name: genreName, title: entity.movie.title }
        );
      }

      // ── Theme nodes + EXPLORES relationships ──
      for (const themeName of entity.themes) {
        await tx.run(
          `MERGE (t:Theme {name: $name})
           MERGE (m:Movie {title: $title})
           MERGE (m)-[:EXPLORES]->(t)`,
          { name: themeName, title: entity.movie.title }
        );
      }

      // ── Award nodes + WON relationships ──
      // Award format: "Academy Award (Best Picture)" → type="Academy Award", category="Best Picture"
      for (const awardName of entity.awards) {
        const match = awardName.match(/^(.+?)\s*\((.+)\)$/);
        if (match) {
          await tx.run(
            `MERGE (aw:Award {name: $awardType, category: $category})
             MERGE (m:Movie {title: $title})
             MERGE (m)-[:WON]->(aw)`,
            {
              awardType: match[1].trim(),
              category: match[2].trim(),
              title: entity.movie.title,
            }
          );
        } else {
          // Award with no parenthesised category
          await tx.run(
            `MERGE (aw:Award {name: $awardType, category: ""})
             MERGE (m:Movie {title: $title})
             MERGE (m)-[:WON]->(aw)`,
            { awardType: awardName.trim(), title: entity.movie.title }
          );
        }
      }
    });
  } finally {
    await session.close();
  }
}


/**
 * Creates indexes, then inserts all entity objects into the graph one by one.
 * Prints a progress line every 50 movies and a final summary.
 * @param {Array} entities - Array of entity objects from the extractor
 */
async function buildGraph(entities) {
  console.log("\n🏗️ Step 1: Creating Neo4j indexes...");

  // ── Step 1: Create indexes for fast lookups ──
  const indexSession = driver.session();
  try {
    await indexSession.run("CREATE INDEX IF NOT EXISTS FOR (m:Movie) ON (m.title)");
    await indexSession.run("CREATE INDEX IF NOT EXISTS FOR (d:Director) ON (d.name)");
    await indexSession.run("CREATE INDEX IF NOT EXISTS FOR (a:Actor) ON (a.name)");
    await indexSession.run("CREATE INDEX IF NOT EXISTS FOR (g:Genre) ON (g.name)");
    await indexSession.run("CREATE INDEX IF NOT EXISTS FOR (t:Theme) ON (t.name)");
    await indexSession.run("CREATE INDEX IF NOT EXISTS FOR (aw:Award) ON (aw.name, aw.category)");
    console.log("✅ All indexes created.");
  } finally {
    await indexSession.close();
  }

  // ── Step 2: Insert movies one by one ──
  console.log(`\n📥 Step 2: Inserting ${entities.length} movies into Neo4j...`);

  for (let i = 0; i < entities.length; i++) {
    await insertMovieGraph(entities[i]);

    // Progress log every 50 movies and on the last movie
    if ((i + 1) % 50 === 0 || i === entities.length - 1) {
      console.log(`   ✅ Progress: ${i + 1} / ${entities.length} movies inserted`);
    }
  }

  // ── Step 3: Print final graph statistics ──
  console.log("\n📊 Step 3: Graph statistics...");
  const statsSession = driver.session();
  try {
    const nodeCount = await statsSession.run("MATCH (n) RETURN count(n) AS count");
    const relCount = await statsSession.run("MATCH ()-[r]->() RETURN count(r) AS count");
    console.log(`   🔵 Total nodes        : ${nodeCount.records[0].get("count")}`);
    console.log(`   🔗 Total relationships: ${relCount.records[0].get("count")}`);
    console.log("✅ Graph build complete.");
  } finally {
    await statsSession.close();
  }
}

export { insertMovieGraph, buildGraph };
