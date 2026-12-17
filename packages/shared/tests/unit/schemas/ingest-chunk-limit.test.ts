import { describe, expect, it } from "vitest";
import { IngestChunksBodySchema, MAX_CHUNKS_PER_SOURCE } from "../../../src/index.js";

/** Chunk-Obergrenze je Quelle (Issue #426): Schema-Seite der Gegenprüfung. */
describe("IngestChunksBodySchema: Chunk-Obergrenze je Quelle (#426)", () => {
  it("legt die Obergrenze auf 5.000 Chunks je Quelle fest", () => {
    expect(MAX_CHUNKS_PER_SOURCE).toBe(5_000);
  });

  it("erlaubt den letzten zulässigen chunkIndex und lehnt den nächsten ab", () => {
    const atLimit = IngestChunksBodySchema.safeParse({
      chunks: [{ chunkIndex: MAX_CHUNKS_PER_SOURCE - 1, text: "letzter Chunk" }]
    });
    expect(atLimit.success).toBe(true);

    const overLimit = IngestChunksBodySchema.safeParse({
      chunks: [{ chunkIndex: MAX_CHUNKS_PER_SOURCE, text: "einer zu viel" }]
    });
    expect(overLimit.success).toBe(false);
  });

  it("lehnt eine Anfrage mit mehr Chunks als der Obergrenze ab", () => {
    const chunks = Array.from({ length: MAX_CHUNKS_PER_SOURCE + 1 }, (_, i) => ({
      chunkIndex: i,
      text: "Chunk"
    }));
    expect(IngestChunksBodySchema.safeParse({ chunks }).success).toBe(false);
  });

  it("erlaubt genau die Obergrenze an Chunks in einer Anfrage", () => {
    const chunks = Array.from({ length: MAX_CHUNKS_PER_SOURCE }, (_, i) => ({
      chunkIndex: i,
      text: "Chunk"
    }));
    expect(IngestChunksBodySchema.safeParse({ chunks }).success).toBe(true);
  });
});
