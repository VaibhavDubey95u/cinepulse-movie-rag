import readline from "readline";
import { resolveQueryEntities } from "./9_entityResolver.js";
import { classifyQuery } from "./9_queryClassifier.js";
import { handleGraphQuery } from "./11_factualHandler.js";
import { handleSimilarityQuery } from "./12_similarityHandler.js";
import { closeConnections } from "./2_config.js";

/**
 * Full query pipeline:
 *  1. Resolve entities from the user query (extract + match in Neo4j)
 *  2. Classify as "graph" or "similarity"
 *  3. Route to the appropriate handler
 *  4. Print the answer
 *
 * @param {string} query
 */
async function processQuery(query) {
  console.log("\n─────────────────────────────────────────");
  console.log(`📝 Query: "${query}"`);

  // ── Step 1: Entity Resolution ──
  console.log("\n🔍 ENTITY RESOLUTION");
  const resolved = await resolveQueryEntities(query);

  // ── Step 2: Classification ──
  console.log("\n🎯 CLASSIFICATION");
  const classification = await classifyQuery(query, resolved);
  console.log(
    `   Type: ${classification.type} | Reason: ${classification.reasoning}`
  );

  // ── Step 3: Route to handler ──
  let answer;

  if (classification.type === "similarity") {
    console.log("\n📊 → SIMILARITY handler (Pinecone + Neo4j)...");
    answer = await handleSimilarityQuery(query, resolved);
  } else {
    console.log("\n🕸️ → GRAPH handler (Neo4j)...");
    answer = await handleGraphQuery(query, resolved);
  }

  console.log("\n─────────────────────────────────────────");
  console.log("💬 Answer:\n");
  console.log(answer);
  console.log("\n─────────────────────────────────────────");
}


/**
 * Interactive CLI — type queries at the prompt.
 * Type "exit" to quit.
 */
async function startCLI() {
  console.log("🎬 CinePulse AI — Movie Recommendation System");
  console.log('   Type your query and press Enter. Type "exit" to quit.\n');

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const ask = () => {
    rl.question("🤖 You: ", async (input) => {
      const query = input.trim();

      if (query.toLowerCase() === "exit") {
        console.log("\n👋 Goodbye!");
        rl.close();
        await closeConnections();
        process.exit(0);
      }

      if (!query) {
        ask();
        return;
      }

      try {
        await processQuery(query);
      } catch (err) {
        console.error("\n❌ Error:", err.message);
      }

      ask();
    });
  };

  ask();
}

startCLI();
