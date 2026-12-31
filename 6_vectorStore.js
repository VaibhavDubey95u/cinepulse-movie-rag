import { pineconeIndex, embedTexts, embedText } from "./2_config.js";

const EXPECTED_DIM = 3072; // gemini-embedding-001 dimension

/**
 * Creates a clean, descriptive text string for embedding a single movie entity.
 * This text is stored in Pinecone metadata and used for similarity search.
 * @param {object} entity
 * @returns {string}
 */
function createEmbeddingText(entity) {
  return [
    `Movie: ${entity.movie.title} (${entity.movie.year})`,
    `Director: ${entity.director.name}`,
    `Actors: ${entity.actors.join(", ")}`,
    `Genres: ${entity.genres.join(", ")}`,
    `Themes: ${entity.themes.join(", ")}`,
    entity.awards.length > 0 ? `Awards: ${entity.awards.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join(" | ");
}


/**
 * Embeds a batch of texts, then validates every vector has the expected dimension.
 * Any vector that comes back empty or wrong-sized is retried one-by-one.
 *
 * Root cause this fixes:
 *   Gemini Embeddings API occasionally returns empty arrays [] for some texts
 *   in a batch when it hits a soft rate-limit, causing "Vector dimension 0"
 *   errors in Pinecone. We catch those before upsert and retry individually.
 *
 * @param {string[]} texts   - Texts to embed
 * @param {number}   batchNum / totalBatches - for logging only
 * @returns {Promise<(number[]|null)[]>}  - Array aligned with texts; null = skip
 */
async function embedWithValidation(texts, batchNum, totalBatches) {
  console.log(`   🔄 Embedding batch ${batchNum}/${totalBatches} (${texts.length} texts)...`);

  // ── First attempt: embed the whole batch at once ──
  let vectors;
  try {
    vectors = await embedTexts(texts);
  } catch (err) {
    console.warn(`   ⚠️ Batch embed failed (${err.message.substring(0, 80)}). Retrying one-by-one...`);
    vectors = new Array(texts.length).fill(null);
  }

  // ── Validate each vector; retry individually where dim === 0 ──
  const validated = [];
  let retryCnt = 0;

  for (let i = 0; i < texts.length; i++) {
    const vec = vectors[i];
    const dim = Array.isArray(vec) ? vec.length : 0;

    if (dim === EXPECTED_DIM) {
      // ✅ Good vector
      validated.push(vec);
    } else {
      // ⚠️ Bad vector — retry this single text
      retryCnt++;
      try {
        await new Promise((r) => setTimeout(r, 1000)); // brief pause before retry
        const retried = await embedText(texts[i]);     // single embed
        if (Array.isArray(retried) && retried.length === EXPECTED_DIM) {
          console.log(`   ✅ Retry OK for text ${i + 1} (dim=${retried.length})`);
          validated.push(retried);
        } else {
          console.warn(`   ❌ Retry returned dim=${retried?.length ?? 0} for text ${i + 1}. Skipping.`);
          validated.push(null); // will be filtered out before upsert
        }
      } catch (retryErr) {
        console.warn(`   ❌ Retry error for text ${i + 1}: ${retryErr.message.substring(0, 80)}. Skipping.`);
        validated.push(null);
      }
    }
  }

  if (retryCnt > 0) {
    const fixed = validated.filter((v) => v !== null).length - (texts.length - retryCnt);
    console.log(`   ℹ️ Retried ${retryCnt} vector(s) — ${retryCnt - (validated.filter((v) => v === null).length)} recovered`);
  }

  return validated;
}


/**
 * Embeds all entities and upserts them into Pinecone in batches of 50.
 * Each batch is validated before upsert to prevent "dimension 0" errors.
 * @param {Array} entities - Array of extracted entity objects
 */
async function buildVectorStore(entities) {
  console.log(`\n📌 Building Pinecone vector store for ${entities.length} movies...`);

  const batchSize = 50;
  let totalUpserted = 0;
  let totalSkipped = 0;

  for (let i = 0; i < entities.length; i += batchSize) {
    const batch = entities.slice(i, i + batchSize);
    const batchNum = Math.floor(i / batchSize) + 1;
    const totalBatches = Math.ceil(entities.length / batchSize);

    // Create clean text representations for each movie
    const texts = batch.map((entity) => createEmbeddingText(entity));

    // Embed with per-vector validation + retry
    const vectors = await embedWithValidation(texts, batchNum, totalBatches);

    // Build Pinecone records — skip any that returned null after retry
    const records = [];
    for (let j = 0; j < batch.length; j++) {
      const vec = vectors[j];
      if (vec === null) {
        totalSkipped++;
        console.warn(`   ⚠️ Skipping "${batch[j].movie.title}" — could not get valid embedding`);
        continue;
      }
      records.push({
        id: batch[j].movie.title.replace(/\s+/g, "-").toLowerCase(),
        values: vec,
        metadata: {
          title: batch[j].movie.title,
          year: batch[j].movie.year,
          director: batch[j].director.name,
          genres: batch[j].genres.join(", "),
          themes: batch[j].themes.join(", "),
          actors: batch[j].actors.join(", "),
          text: texts[j],
        },
      });
    }

    if (records.length === 0) {
      console.warn(`   ⚠️ No valid records in batch ${batchNum}. Skipping upsert.`);
    } else {
      // Upsert (insert or update) into Pinecone
      await pineconeIndex.upsert({ records });
      totalUpserted += records.length;
      console.log(`   ✅ Upserted ${records.length} vectors to Pinecone (batch ${batchNum}/${totalBatches})`);
    }

    // Small delay between batches to stay within Gemini embedding rate limits
    if (i + batchSize < entities.length) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  // Final stats
  const stats = await pineconeIndex.describeIndexStats();
  console.log(`\n✅ Pinecone vector store complete!`);
  console.log(`   📊 Upserted this run : ${totalUpserted}`);
  console.log(`   ⚠️  Skipped this run  : ${totalSkipped}`);
  console.log(`   📊 Total in index    : ${stats.totalRecordCount || 0}`);
}

export { buildVectorStore, createEmbeddingText };
