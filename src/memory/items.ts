import { createHash } from "node:crypto";
import { recordRedactions } from "./counters.js";
import type { MemoryDb } from "./db.js";
import { sanitize } from "./sanitize.js";
import type { MemoryCategory, MemoryKind } from "./types.js";

// Which distillation tier (or person) wrote a memory item.
export const MEMORY_ORIGINS = ["rule", "llm", "agent", "user", "import"] as const;
export type MemoryOrigin = (typeof MEMORY_ORIGINS)[number];

// Case, punctuation, markdown backticks, and whitespace never make two facts
// different, so they are stripped before hashing and comparing.
export function normalizeMemoryText(text: string): string {
  return text
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function contentHash(text: string): string {
  return createHash("sha256").update(normalizeMemoryText(text)).digest("hex").slice(0, 32);
}

function wordSet(text: string): Set<string> {
  return new Set(normalizeMemoryText(text).split(" ").filter((word) => word.length > 1));
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / (left.size + right.size - shared);
}

// Word-overlap threshold for treating two items as the same fact restated.
// Deliberately high: a false merge loses a fact, a missed merge only costs a
// near-duplicate row. Vector similarity replaces this in Phase 3.
const NEAR_DUPLICATE_JACCARD = 0.8;

export interface MemoryItemInput {
  kind: MemoryKind;
  category?: MemoryCategory;
  text: string;
  importance: number;
  origin: MemoryOrigin;
  sourceCheckpointId?: string | null;
  supersedes?: number;
}

export interface UpsertResult {
  id: number;
  /** True when an existing active item was reinforced instead of a new row being inserted. */
  reinforced: boolean;
  /** Set when a credential in the text was replaced before storing it. */
  redacted?: true;
}

function findDuplicate(memory: MemoryDb, input: MemoryItemInput, hash: string): { id: number; archived: boolean } | undefined {
  // Exact matches include forgotten (archived) items, so a fact the user
  // asked to forget is not brought back by a later restatement, a backfill
  // over old transcripts, or a re-import.
  const exact = memory.db
    .prepare("SELECT id, status FROM memory_items WHERE content_hash = ? AND status IN ('active', 'archived') ORDER BY status = 'active' DESC LIMIT 1")
    .get(hash) as { id: number; status: string } | undefined;
  if (exact) return { id: exact.id, archived: exact.status === "archived" };
  const words = wordSet(input.text);
  const candidates = memory.db
    .prepare("SELECT id, text FROM memory_items WHERE status = 'active' AND kind = ? AND category IS ?")
    .all(input.kind, input.category ?? null) as Array<{ id: number; text: string }>;
  for (const candidate of candidates) {
    if (jaccard(words, wordSet(candidate.text)) >= NEAR_DUPLICATE_JACCARD) return { id: candidate.id, archived: false };
  }
  return undefined;
}

// Single write path for memory items. A fact that is already stored (same
// normalized text, or a near-identical restatement of the same kind and
// category) is reinforced: it keeps its id, its last_reinforced_at moves to
// when it was restated (never backwards, so a backfill over old checkpoints
// can't make a fact look fresher or staler than it is), and it keeps the
// higher importance. Credentials are redacted here, so no caller can store one.
// `now` is when the fact was stated, e.g. the checkpoint's time.
export function upsertMemoryItem(memory: MemoryDb, item: MemoryItemInput, now = new Date().toISOString()): UpsertResult {
  const clean = sanitize(item.text);
  const input = { ...item, text: clean.text };
  const redacted = Object.keys(clean.redactions).length > 0 ? { redacted: true as const } : {};
  recordRedactions(memory, clean.redactions);
  const hash = contentHash(input.text);
  const duplicate = findDuplicate(memory, input, hash);
  if (duplicate !== undefined) {
    if (!duplicate.archived) {
      memory.db
        .prepare(
          "UPDATE memory_items SET last_reinforced_at = MAX(last_reinforced_at, ?), importance = MAX(importance, ?) WHERE id = ?",
        )
        .run(now, input.importance, duplicate.id);
    }
    return { id: duplicate.id, reinforced: true, ...redacted };
  }
  const result = memory.db
    .prepare(
      `INSERT INTO memory_items (kind, category, text, importance, status, source_checkpoint_id, created_at, last_reinforced_at, origin, content_hash)
       VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
    )
    .run(
      input.kind,
      input.category ?? null,
      input.text,
      input.importance,
      input.sourceCheckpointId ?? null,
      now,
      now,
      input.origin,
      hash,
    );
  const id = Number(result.lastInsertRowid);
  if (input.supersedes !== undefined) {
    memory.db
      .prepare("UPDATE memory_items SET status = 'superseded', superseded_by = ? WHERE id = ? AND status = 'active'")
      .run(id, input.supersedes);
  }
  return { id, reinforced: false, ...redacted };
}
