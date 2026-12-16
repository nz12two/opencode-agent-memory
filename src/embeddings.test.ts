import { describe, expect, test } from "bun:test";

import { EMBEDDING_MODEL, embeddingText } from "./embeddings";

// These pin the e5 contract without loading the model: a wrong model name
// would silently re-embed PT text with an English model again, and a
// missing "query: "/"passage: " prefix measurably hurts e5 recall.
describe("embeddings config", () => {
  test("uses the multilingual e5 model", () => {
    expect(EMBEDDING_MODEL).toBe("Xenova/multilingual-e5-small");
  });

  test("prefixes query and passage asymmetric inputs", () => {
    expect(embeddingText("hello", "query")).toBe("query: hello");
    expect(embeddingText("hello", "passage")).toBe("passage: hello");
    expect(embeddingText("hello")).toBe("passage: hello");
  });
});
