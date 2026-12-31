import { llm } from "./2_config.js";
import { CYPHER_TEMPLATES } from "./8_cypherTemplates.js";

/**
 * Given a user query and resolved entities, the LLM picks the right
 * Cypher template and fills in the parameter values.
 *
 * @param {string} query             - Raw user query
 * @param {object} resolvedEntities  - Output from resolveQueryEntities()
 * @returns {Promise<{templateName: string, params: object}>}
 */
async function planQuery(query, resolvedEntities) {
  console.log("   🗺️ Planning Cypher query...");

  // Describe available templates for the LLM
  const templateDescriptions = Object.entries(CYPHER_TEMPLATES)
    .map(([name, t]) => `- "${name}": ${t.description} | params: [${t.params.join(", ")}]`)
    .join("\n");

  // Describe resolved entities so LLM knows the exact node names
  const entityContext =
    resolvedEntities.entities.length > 0
      ? resolvedEntities.entities
          .map(
            (e) =>
              `"${e.searchTerm}" → ${e.label} node named "${e.nodeName}"`
          )
          .join("\n")
      : "No specific entities resolved.";

  const prompt = `You are a Cypher query planner for a Neo4j movie knowledge graph.

RESOLVED ENTITIES (exact node names from the database):
${entityContext}

AVAILABLE QUERY TEMPLATES:
${templateDescriptions}

USER QUERY: "${query}"

Choose the BEST template and provide the parameter values using the EXACT node names shown above.

Respond ONLY with JSON:
{
  "templateName": "<name from the list above>",
  "params": { "<paramName>": "<value>", ... },
  "reasoning": "<one sentence>"
}
No markdown, no backticks.`;

  let response;
  try {
    response = await llm.invoke([
      { role: "system", content: prompt },
      { role: "human", content: query },
    ]);
  } catch (err) {
    err.service = err.service || "llm";
    err.stage = err.stage || "query_planning";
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

  const buildFallbackPlan = (reason) => {
    const fallbackTerm =
      resolvedEntities.entities[0]?.nodeName ||
      resolvedEntities.unresolved[0] ||
      query;
    return {
      templateName: "generalSearch",
      params: { searchTerm: fallbackTerm },
      reasoning: reason,
    };
  };

  try {
    const plan = JSON.parse(raw);
    if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
      console.warn("⚠️ Query planner returned non-object JSON. Using generalSearch.");
      return buildFallbackPlan("Schema error — falling back to general search");
    }

    const templateName =
      typeof plan.templateName === "string" ? plan.templateName.trim() : "";
    if (!Object.hasOwn(CYPHER_TEMPLATES, templateName)) {
      console.warn(
        `⚠️ Query planner returned unknown template "${plan.templateName}". Using generalSearch.`
      );
      return buildFallbackPlan("Unknown template — falling back to general search");
    }

    if (!plan.params || typeof plan.params !== "object" || Array.isArray(plan.params)) {
      console.warn("⚠️ Query planner returned invalid params object. Using generalSearch.");
      return buildFallbackPlan("Invalid params — falling back to general search");
    }

    const requiredParams = CYPHER_TEMPLATES[templateName].params;
    const sanitizedParams = {};
    for (const key of requiredParams) {
      const value = plan.params[key];
      const isValid =
        typeof value === "string"
          ? value.trim().length > 0
          : value !== null && value !== undefined;
      if (!isValid) {
        console.warn(
          `⚠️ Query planner omitted required param "${key}" for "${templateName}". Using generalSearch.`
        );
        return buildFallbackPlan("Missing required param — falling back to general search");
      }
      sanitizedParams[key] = typeof value === "string" ? value.trim() : value;
    }

    const reasoning = typeof plan.reasoning === "string" ? plan.reasoning.trim() : "";
    console.log(`   📋 Template chosen: "${templateName}"`);
    console.log(`   🔧 Params: ${JSON.stringify(sanitizedParams)}`);
    console.log(`   💡 Reason: ${reasoning}`);
    return { templateName, params: sanitizedParams, reasoning };
  } catch (err) {
    console.warn("⚠️ Could not parse query planner response. Using generalSearch.");
    return buildFallbackPlan("Parse error — falling back to general search");
  }
}

export { planQuery };
