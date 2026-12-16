// multilingual-e5-small: retrieval-trained, 100 languages (pt included),
// 384-dim like the previous English-only all-MiniLM-L6-v2, MIT-licensed.
// Same dimension means old sidecars would look shape-valid but be garbage —
// journal.ts versions sidecars by this model name so they get re-embedded.
const MODEL_NAME = "Xenova/multilingual-e5-small";
const MODEL_DTYPE = "q8";

export const EMBEDDING_MODEL = MODEL_NAME;

export type EmbeddingKind = "query" | "passage";

let pipelinePromise: Promise<any> | undefined;

async function getPipeline() {
  if (!pipelinePromise) {
    pipelinePromise = (async () => {
      // Optional peer dep: variable specifier keeps tsc green when it is not installed.
      const specifier: string = "@huggingface/transformers";
      const { pipeline } = await import(specifier);
      return pipeline("feature-extraction", MODEL_NAME, {
        dtype: MODEL_DTYPE,
      });
    })();
  }
  return pipelinePromise;
}

// e5 expects asymmetric prefixes ("query: " for the search text,
// "passage: " for stored entries); without them recall drops noticeably.
// Exported so the prefix contract is unit-tested without loading the model.
export function embeddingText(text: string, kind: EmbeddingKind = "passage"): string {
  return `${kind}: ${text}`;
}

export async function generateEmbedding(text: string, kind: EmbeddingKind = "passage"): Promise<number[]> {
  const pipe = await getPipeline();
  const output = await pipe(embeddingText(text, kind), { pooling: "mean", normalize: true });
  return Array.from(output.data as Float32Array) as number[];
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) {
    throw new Error(
      `Embedding dimension mismatch: ${a.length} vs ${b.length}`,
    );
  }

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    const ai = a[i]!;
    const bi = b[i]!;
    dotProduct += ai * bi;
    normA += ai * ai;
    normB += bi * bi;
  }

  const denominator = Math.sqrt(normA) * Math.sqrt(normB);
  if (denominator === 0) return 0;
  return dotProduct / denominator;
}
