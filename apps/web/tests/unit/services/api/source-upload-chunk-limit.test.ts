import { MAX_CHUNKS_PER_SOURCE, type TextChunk } from "@notebook-lm/shared";
import { describe, expect, it } from "vitest";
import {
  MAX_SOURCE_CHUNKS,
  SourceUploadError,
  uploadSource
} from "@/services/api/source-upload-client.js";
import { uploadErrorKey } from "@/services/api/source-uploads.js";

function chunks(count: number): TextChunk[] {
  return Array.from({ length: count }, (_, i) => ({
    chunkIndex: i,
    text: `Abschnitt ${i}`,
    tokenCount: 2,
    startOffset: i * 10,
    endOffset: i * 10 + 9
  }));
}

/** Chunk-Obergrenze je Quelle (Issue #426): Client-Seite der Gegenprüfung. */
describe("uploadSource: Chunk-Obergrenze je Quelle (#426)", () => {
  it("nutzt dieselbe Obergrenze wie der Worker", () => {
    expect(MAX_SOURCE_CHUNKS).toBe(MAX_CHUNKS_PER_SOURCE);
    expect(MAX_SOURCE_CHUNKS).toBe(5_000);
  });

  it("bricht vor dem ersten Server-Aufruf ab, wenn die Datei zu viele Chunks ergibt", async () => {
    let fetchCalls = 0;
    const fetchImpl = (async () => {
      fetchCalls += 1;
      return Response.json({ code: "UNEXPECTED" }, { status: 500 });
    }) as typeof fetch;

    const error = await uploadSource({
      notebookId: "nb_1",
      file: new File(["Text"], "viele-abschnitte.md", { type: "text/markdown" }),
      parse: async () => ({ chunks: chunks(MAX_SOURCE_CHUNKS + 1), text: "Text" }),
      fetchImpl
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SourceUploadError);
    expect(error).toMatchObject({ status: 413, code: "TOO_MANY_CHUNKS" });
    expect(uploadErrorKey(error)).toBe("srcErrorSize");
    expect(fetchCalls).toBe(0);
  });

  it("lädt eine Datei mit genau der Obergrenze an Chunks hoch", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      urls.push(`${init.method ?? "GET"} ${url}`);
      if (url.endsWith("/sources")) {
        return Response.json(
          {
            sourceId: "src_limit",
            mode: "worker-upload",
            uploadUrl: "/api/v1/sources/src_limit/upload"
          },
          { status: 201 }
        );
      }
      if (url.endsWith("/upload")) return Response.json({ status: "uploaded" });
      if (url.endsWith("/upload/complete")) return Response.json({ status: "ready" });
      if (url.endsWith("/chunks")) return Response.json({ success: true, status: "ready" });
      return Response.json({ code: "NOT_FOUND" }, { status: 404 });
    }) as typeof fetch;

    const result = await uploadSource({
      notebookId: "nb_1",
      file: new File(["Text"], "genau-am-limit.md", { type: "text/markdown" }),
      parse: async () => ({ chunks: chunks(MAX_SOURCE_CHUNKS), text: "Text" }),
      fetchImpl
    });

    expect(result.chunksCount).toBe(MAX_SOURCE_CHUNKS);
    expect(urls.filter((u) => u.endsWith("/chunks"))).toHaveLength(MAX_SOURCE_CHUNKS / 50);
  });
});
