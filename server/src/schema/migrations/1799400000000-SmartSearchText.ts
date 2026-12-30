import { Kysely, sql } from 'kysely';

/**
 * FL-1052: `smart_search_text`, optional multilingual text embeddings (768-d EmbeddingGemma) for
 * descriptions, OCR text, and video transcript summaries. Starts empty until enabled by an admin.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE public.smart_search_text (
      "assetId" uuid NOT NULL,
      embedding vector(768) NOT NULL,
      "modelKey" text NOT NULL,
      CONSTRAINT smart_search_text_pkey PRIMARY KEY ("assetId"),
      CONSTRAINT "smart_search_text_assetId_fkey" FOREIGN KEY ("assetId")
        REFERENCES public.asset (id) ON UPDATE CASCADE ON DELETE CASCADE
    )
  `.execute(db);

  await sql`
    CREATE INDEX smart_search_text_embedding_idx
      ON public.smart_search_text
      USING hnsw (embedding vector_cosine_ops)
      WITH (ef_construction = 128, m = 16)
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE IF EXISTS public.smart_search_text`.execute(db);
}
