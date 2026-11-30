import { pipeline, type FeatureExtractionPipeline } from "@huggingface/transformers";
import { config } from "../config.js";

/**
 * Local embeddings (bge-small-en-v1.5, 384-d, quantized ONNX) — no embedding
 * API key, no per-query network hop, ~5-15 ms per query on CPU.
 * bge models expect a query instruction prefix for retrieval queries.
 */
let extractor: Promise<FeatureExtractionPipeline> | null = null;

function getExtractor() {
  extractor ??= pipeline("feature-extraction", config.embeddingModel, { dtype: "q8" }) as Promise<FeatureExtractionPipeline>;
  return extractor;
}

export const EMBED_DIM = 384;
const QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";

export async function embedDocuments(texts: string[]): Promise<number[][]> {
  const ex = await getExtractor();
  const out = await ex(texts, { pooling: "cls", normalize: true });
  return out.tolist() as number[][];
}

export async function embedQuery(text: string): Promise<number[]> {
  const ex = await getExtractor();
  const out = await ex([QUERY_PREFIX + text], { pooling: "cls", normalize: true });
  return (out.tolist() as number[][])[0];
}

export async function warmEmbedder() {
  await embedQuery("warmup");
}
