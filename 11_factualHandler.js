import { driver, llm } from "./2_config.js";
import { CYPHER_TEMPLATES } from "./8_cypherTemplates.js";
import { planQuery } from "./10_queryPlanner.js";

/**
 * Executes the planned Cypher query against Neo4j and returns raw records.
 * @param {string} templateName - Key from CYPHER_TEMPLATES
 * @param {object} params       - Parameter values for the query
 * @returns {Promise<Array>}    - Array of Neo4j record objects
 */
async function runCypherQuery(templateName, params) {
  if (!Object.hasOwn(CYPHER_TEMPLATES, templateName)) {
    throw new Error(`Unknown template: "${templateName}"`);
  }
  const template = CYPHER_TEMPLATES[templateName];

  if (!driver) {
    const err = new Error("Neo4j driver is not configured (set NEO4J_URI, NEO4J_USERNAME, NEO4J_PASSWORD).");
    err.service = "neo4j";
    err.code = "CONFIG_MISSING";
    err.stage = "cypher_execution";
    throw err;
  }

  const session = driver.session({ defaultAccessMode: "READ" });
  try {
    console.log(`   🔍 Running Cypher template: "${templateName}"`);
    const result = await session.run(template.cypher, params);
    console.log(`   ✅ Neo4j returned ${result.records.length} record(s)`);
    return result.records;
  } finally {
    await session.close();
  }
}

function isNeo4jInfrastructureError(err) {
  const code = String(err?.code || "");
  const msg = err?.message || "";
  return (
    code === "CONFIG_MISSING" ||
    code === "ServiceUnavailable" ||
    code.startsWith("SessionExpired") ||
    code.startsWith("Neo.ClientError.Security") ||
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND" ||
    code === "ETIMEDOUT" ||
    /service unavailable|connection refused|timed? ?out|authentication/i.test(msg)
  );
}


/**
 * Converts Neo4j records into a plain JSON-serialisable array of objects.
 * Handles neo4j Integer types automatically.
 * @param {Array} records
 * @returns {Array<object>}
 */
function recordsToObjects(records) {
  return records.map((record) => {
    const obj = {};
    for (const key of record.keys) {
      const val = record.get(key);
      // Convert Neo4j Integer to JS number
      if (val && typeof val === "object" && "low" in val && "high" in val) {
        obj[key] = val.toNumber ? val.toNumber() : Number(val.low);
      } else {
        obj[key] = val;
      }
    }
    return obj;
  });
}


const NO_GRAPH_RESULTS_MESSAGE =
  "I couldn't find any results for your query in the database.";

/**
 * Handles graph (factual) queries:
 *  1. Plan the Cypher query (LLM picks a template + params)
 *  2. Run the query against Neo4j
 *  3. Ask LLM to generate a natural-language answer from the results
 *
 * @param {string} query             - Raw user query
 * @param {object} resolvedEntities  - Output from resolveQueryEntities()
 * @returns {Promise<string>}        - Natural-language answer
 */
async function handleGraphQuery(query, resolvedEntities) {
  // ── Step 1: Plan the query ──
  console.log("   📊 Step 1: Planning Cypher query...");
  const plan = await planQuery(query, resolvedEntities);

  // ── Step 2: Execute the Cypher query ──
  console.log("   📊 Step 2: Running Cypher query...");
  let records = [];
  try {
    records = await runCypherQuery(plan.templateName, plan.params);
  } catch (err) {
    if (isNeo4jInfrastructureError(err)) {
      err.service = err.service || "neo4j";
      err.stage = err.stage || "cypher_execution";
      throw err;
    }
    console.error("   ❌ Cypher query failed:", err.message);
    return "I encountered an issue looking up that information. Please try rephrasing your question.";
  }

  if (records.length === 0) {
    return NO_GRAPH_RESULTS_MESSAGE;
  }

  // ── Step 3: Convert records and generate natural-language answer ──
  console.log("   📊 Step 3: Generating answer with LLM...");
  const data = recordsToObjects(records);

  const prompt = `The user asked: "${query}"

Here is the data retrieved from the Neo4j movie database:
${JSON.stringify(data, null, 2)}

Write a helpful, conversational answer based ONLY on this data.
- Do NOT mention databases, queries, or technical terms.
- Format lists nicely.
- Be concise but complete.`;

  let response;
  try {
    response = await llm.invoke([
      {
        role: "system",
        content: "You are a helpful movie expert who answers questions naturally.",
      },
      { role: "human", content: prompt },
    ]);
  } catch (err) {
    err.service = err.service || "llm";
    err.stage = err.stage || "graph_answer_generation";
    throw err;
  }

  let answer = response.content;
  if (Array.isArray(answer)) {
    answer = answer
      .filter((block) => typeof block === "string" || block.type === "text")
      .map((block) => (typeof block === "string" ? block : block.text))
      .join("\n");
  }
  return answer.trim();
}

export { handleGraphQuery, NO_GRAPH_RESULTS_MESSAGE };

