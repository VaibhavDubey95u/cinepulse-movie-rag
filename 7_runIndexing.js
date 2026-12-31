import { runIngestionSync } from "./services/ingestionService.js";
import { closeConnections } from "./2_config.js";

/**
 * CLI entry point delegating to the reusable, checkpointed ingestion service.
 * Run: node 7_runIndexing.js
 */
async function main() {
  const pdfPath = process.argv[2] || "./movie.pdf";
  console.log(`🚀 Starting CinePulse AI resumable indexing pipeline for: ${pdfPath}\n`);

  try {
    const result = await runIngestionSync(pdfPath);
    console.log("\n═══════════════════════════════════════");
    console.log(`Status   : ${result.status}`);
    console.log(`Job ID   : ${result.jobId}`);
    console.log(`Movies   : ${result.extractedCount}`);
    console.log(`Neo4j    : ${result.graph.insertedCount}/${result.graph.total}`);
    console.log(`Pinecone : ${result.vector.upsertedCount}/${result.vector.total} (skipped: ${result.vector.skippedCount})`);
    if (result.error) {
      console.error(`Error    : ${result.error}`);
    }
    console.log("═══════════════════════════════════════");
  } finally {
    await closeConnections();
  }
}

main();
