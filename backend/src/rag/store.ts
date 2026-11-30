import { QdrantClient } from "@qdrant/js-client-rest";
import { createHash } from "node:crypto";
import { config } from "../config.js";
import { EMBED_DIM } from "./embedder.js";
import type { Chunk } from "./chunker.js";

export interface ScoredChunk {
  chunk: Chunk;
  score: number;
}

export interface VectorStore {
  readonly kind: string;
  /** Returns true if the store already holds this exact corpus version. */
  isCurrent(corpusHash: string, count: number): Promise<boolean>;
  upsert(chunks: Chunk[], vectors: number[][], corpusHash: string): Promise<void>;
  search(vector: number[], k: number, tier?: string): Promise<ScoredChunk[]>;
}

/** Qdrant (local docker or Qdrant Cloud). Cosine distance, tier filter in payload. */
class QdrantStore implements VectorStore {
  readonly kind = "qdrant";
  private client = new QdrantClient({ url: config.qdrantUrl, apiKey: config.qdrantApiKey, checkCompatibility: false });
  private col = config.qdrantCollection;

  async isCurrent(corpusHash: string, count: number) {
    try {
      const info = await this.client.getCollection(this.col);
      if ((info.points_count ?? 0) !== count) return false;
      const page = await this.client.scroll(this.col, { limit: 1, with_payload: true });
      return page.points[0]?.payload?.corpus_hash === corpusHash;
    } catch {
      return false;
    }
  }

  async upsert(chunks: Chunk[], vectors: number[][], corpusHash: string) {
    const exists = await this.client.collectionExists(this.col);
    if (exists.exists) await this.client.deleteCollection(this.col);
    await this.client.createCollection(this.col, { vectors: { size: EMBED_DIM, distance: "Cosine" } });
    await this.client.createPayloadIndex(this.col, { field_name: "tiers", field_schema: "keyword" });
    await this.client.upsert(this.col, {
      wait: true,
      points: chunks.map((c, i) => ({ id: uuidFrom(c.id), vector: vectors[i], payload: { ...c, corpus_hash: corpusHash } })),
    });
  }

  async search(vector: number[], k: number, tier?: string) {
    const { points } = await this.client.query(this.col, {
      query: vector,
      limit: k,
      with_payload: true,
      filter: tier ? { must: [{ key: "tiers", match: { value: tier } }] } : undefined,
    });
    return points.map((r) => {
      const { corpus_hash: _h, ...chunk } = r.payload as unknown as Chunk & { corpus_hash: string };
      return { chunk: chunk as Chunk, score: r.score };
    });
  }
}

/** Zero-dependency fallback for local dev when QDRANT_URL isn't set. Same interface, exact cosine. */
class MemoryStore implements VectorStore {
  readonly kind = "in-memory";
  private rows: { chunk: Chunk; v: number[] }[] = [];
  async isCurrent() {
    return false;
  }
  async upsert(chunks: Chunk[], vectors: number[][]) {
    this.rows = chunks.map((chunk, i) => ({ chunk, v: vectors[i] }));
  }
  async search(vector: number[], k: number, tier?: string) {
    return this.rows
      .filter((r) => !tier || r.chunk.tiers.includes(tier))
      .map((r) => ({ chunk: r.chunk, score: dot(vector, r.v) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, k);
  }
}

const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);

function uuidFrom(s: string) {
  const h = createHash("sha1").update(s).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function createStore(): VectorStore {
  return config.qdrantUrl ? new QdrantStore() : new MemoryStore();
}
