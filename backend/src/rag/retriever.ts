import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../config.js";
import { chunkMarkdown, type Chunk } from "./chunker.js";
import { embedDocuments, embedQuery } from "./embedder.js";
import { createStore, type VectorStore } from "./store.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const POLICY_DIR = path.resolve(here, "../data/policies");

export interface RetrievalHit {
  id: string;
  title: string;
  section: string;
  tiers: string[];
  body: string;
  dense: number; // cosine similarity
  bm25: number;
  fused: number; // reciprocal-rank-fusion score
}

export interface RetrievalResult {
  query: string;
  tier?: string;
  hits: RetrievalHit[];
  confidence: number; // top dense similarity
  confidenceBand: "high" | "medium" | "low";
  latencyMs: number;
  store: string;
}

/**
 * Hybrid retriever: dense (Qdrant / bge-small) + sparse (BM25, in-process),
 * fused with Reciprocal Rank Fusion. BM25 catches exact tokens embeddings blur
 * ("2FA", "SCIM", "past_due", "$15"); dense catches paraphrase
 * ("money back" → refunds). Confidence is gated on the *dense* score because it's
 * calibrated (cosine ∈ [-1,1]); RRF scores are rank-only and not comparable
 * across queries.
 */
class Retriever {
  private store: VectorStore = createStore();
  private chunks: Chunk[] = [];
  private bm25!: BM25;
  ready: Promise<void> | null = null;

  init() {
    this.ready ??= this.ingest();
    return this.ready;
  }

  get storeKind() {
    return this.store.kind;
  }
  get chunkCount() {
    return this.chunks.length;
  }

  private async ingest() {
    const files = readdirSync(POLICY_DIR).filter((f) => f.endsWith(".md")).sort();
    const raw = files.map((f) => ({ id: f.replace(/\.md$/, ""), text: readFileSync(path.join(POLICY_DIR, f), "utf8") }));
    this.chunks = raw.flatMap((d) => chunkMarkdown(d.text, d.id));
    this.bm25 = new BM25(this.chunks.map((c) => c.text));
    const corpusHash = createHash("sha1").update(JSON.stringify(this.chunks.map((c) => c.text)) + config.embeddingModel).digest("hex");

    const t0 = Date.now();
    if (await this.store.isCurrent(corpusHash, this.chunks.length)) {
      console.log(`[rag] ${this.store.kind} already has corpus ${corpusHash.slice(0, 8)} (${this.chunks.length} chunks)`);
      return;
    }
    const vectors = await embedDocuments(this.chunks.map((c) => c.text));
    await this.store.upsert(this.chunks, vectors, corpusHash);
    console.log(`[rag] ingested ${files.length} docs → ${this.chunks.length} chunks into ${this.store.kind} in ${Date.now() - t0}ms`);
  }

  async search(query: string, tier?: string, k = config.ragTopK): Promise<RetrievalResult> {
    await this.init();
    const t0 = Date.now();
    const qv = await embedQuery(query);
    const dense = await this.store.search(qv, k * 2, tier);

    const allowed = (c: Chunk) => !tier || c.tiers.includes(tier);
    const sparse = this.bm25
      .score(query)
      .map((s, i) => ({ chunk: this.chunks[i], score: s }))
      .filter((r) => r.score > 0 && allowed(r.chunk))
      .sort((a, b) => b.score - a.score)
      .slice(0, k * 2);

    const RRF_K = 60;
    const fused = new Map<string, RetrievalHit>();
    const get = (c: Chunk) => {
      let h = fused.get(c.id);
      if (!h) {
        h = { id: c.id, title: c.title, section: c.section, tiers: c.tiers, body: c.body, dense: 0, bm25: 0, fused: 0 };
        fused.set(c.id, h);
      }
      return h;
    };
    dense.forEach((r, rank) => {
      const h = get(r.chunk);
      h.dense = r.score;
      h.fused += 1 / (RRF_K + rank + 1);
    });
    sparse.forEach((r, rank) => {
      const h = get(r.chunk);
      h.bm25 = r.score;
      h.fused += 1 / (RRF_K + rank + 1);
    });
    const hits = [...fused.values()].sort((a, b) => b.fused - a.fused).slice(0, k);
    const confidence = dense[0]?.score ?? 0;
    const confidenceBand = confidence >= config.ragHighConfidence ? "high" : confidence >= config.ragMinConfidence ? "medium" : "low";
    return { query, tier, hits, confidence, confidenceBand, latencyMs: Date.now() - t0, store: this.store.kind };
  }
}

/** Minimal Okapi BM25 — the corpus is small enough to score exhaustively. */
class BM25 {
  private docs: string[][];
  private df = new Map<string, number>();
  private avgdl: number;
  constructor(texts: string[], private k1 = 1.2, private b = 0.75) {
    this.docs = texts.map(tokenize);
    for (const d of this.docs) for (const t of new Set(d)) this.df.set(t, (this.df.get(t) ?? 0) + 1);
    this.avgdl = this.docs.reduce((s, d) => s + d.length, 0) / Math.max(1, this.docs.length);
  }
  score(q: string): number[] {
    const terms = [...new Set(tokenize(q))];
    const N = this.docs.length;
    return this.docs.map((d) => {
      let s = 0;
      for (const t of terms) {
        const f = d.filter((x) => x === t).length;
        if (!f) continue;
        const df = this.df.get(t) ?? 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        s += idf * ((f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + (this.b * d.length) / this.avgdl)));
      }
      return s;
    });
  }
}

const STOP = new Set("the a an and or of to in for on is are be can my i me you your it with at by from this that what how do does if as was will".split(" "));
function tokenize(s: string) {
  return s.toLowerCase().split(/[^a-z0-9_$%.]+/).map((t) => t.replace(/\.$/, "")).filter((t) => t && !STOP.has(t));
}

export const retriever = new Retriever();
