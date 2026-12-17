import { z } from "zod";

// ---------------------------------------------------------------------------
// Chunk & Vector Ingestion Schemas (Decision #7, #22, #58 - Sub-Issues #96, #97)
// ---------------------------------------------------------------------------

/**
 * Obergrenze der Chunks je Quelle (Issue #426), gilt in den Profilen demo und full.
 * Begründung: Das Demo-Profil erlaubt insgesamt 5.000 Chunks je Notebook
 * (`maxChunksPerNotebook`), eine einzelne Quelle darf das nicht sprengen. Eine Quelle
 * an der Wortgrenze (500.000 Wörter) ergibt bei 800 Tokens je Chunk normalerweise
 * unter 1.000 Chunks; 5.000 lässt genug Luft für viele kleine Abschnitte oder
 * PDF-Seiten, verhindert aber, dass z. B. tausende Ein-Wort-Abschnitte unbegrenzt
 * viele Chunk-Zeilen und Vektoren erzeugen. Weil `chunkIndex` unten auf
 * `MAX_CHUNKS_PER_SOURCE - 1` begrenzt ist, kann eine Quelle auch über mehrere
 * Batches hinweg nie mehr als diese Zahl verschiedener Chunks ansammeln.
 */
export const MAX_CHUNKS_PER_SOURCE = 5_000;

export const IngestChunkItemSchema = z.object({
  id: z.string().min(1).optional(),
  chunkIndex: z
    .number()
    .int()
    .nonnegative()
    .max(
      MAX_CHUNKS_PER_SOURCE - 1,
      `chunkIndex darf höchstens ${MAX_CHUNKS_PER_SOURCE - 1} sein (maximal ${MAX_CHUNKS_PER_SOURCE} Chunks je Quelle).`
    ),
  text: z.string().min(1, "Chunk text darf nicht leer sein."),
  tokenCount: z.number().int().nonnegative().optional(),
  pageNumber: z.number().int().positive().nullable().optional(),
  startOffset: z.number().int().nonnegative().nullable().optional(),
  endOffset: z.number().int().nonnegative().nullable().optional(),
  // Vector can be provided either pre-quantized (int8 numbers array + scale) or raw float32 array
  vector: z
    .union([
      z.object({
        quantized: z.array(z.number().int().min(-128).max(127)),
        scale: z.number().positive(),
        model: z.string().min(1).optional(),
        dimensions: z.number().int().positive().optional()
      }),
      z.object({
        float32: z.array(z.number()),
        model: z.string().min(1).optional()
      })
    ])
    .optional()
});
export type IngestChunkItem = z.infer<typeof IngestChunkItemSchema>;

export const IngestChunksBodySchema = z.object({
  chunks: z
    .array(IngestChunkItemSchema)
    .min(1, "Mindestens ein Chunk erforderlich.")
    .max(
      MAX_CHUNKS_PER_SOURCE,
      `Höchstens ${MAX_CHUNKS_PER_SOURCE} Chunks je Quelle und Anfrage.`
    ),
  model: z.string().min(1).default("text-embedding-3-small"),
  markReady: z.boolean().default(true)
});
export type IngestChunksBody = z.infer<typeof IngestChunksBodySchema>;

export const IngestChunksResponseSchema = z.object({
  success: z.boolean(),
  sourceId: z.string(),
  notebookId: z.string(),
  chunksIngested: z.number().int().nonnegative(),
  vectorsIngested: z.number().int().nonnegative(),
  status: z.enum(["uploading", "processing", "ready", "error"])
});
export type IngestChunksResponse = z.infer<typeof IngestChunksResponseSchema>;
