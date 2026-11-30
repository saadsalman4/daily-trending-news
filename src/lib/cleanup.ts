import "server-only";
import { deleteImages } from "./ingest/images";
import { getSupabase, IMAGE_BUCKET } from "./supabase";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export type CleanupResult = {
  weekStart: string;
  imagesDeleted: number;
  foldersCleared: number;
  articlesDeleted: number;
  runsDeleted: number;
  done: boolean;
  errors: string[];
  ms: number;
};

/** Monday 00:00 UTC of the week containing `now`, as YYYY-MM-DD. */
export function currentWeekStart(now = new Date()): string {
  const utc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const daysFromMonday = (utc.getUTCDay() + 6) % 7;
  utc.setUTCDate(utc.getUTCDate() - daysFromMonday);
  return utc.toISOString().slice(0, 10);
}

type Entry = { name: string; folder: boolean };

async function listAll(prefix: string): Promise<Entry[]> {
  const storage = getSupabase().storage.from(IMAGE_BUCKET);
  const all: Entry[] = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await storage.list(prefix, {
      limit: 1000,
      offset,
      sortBy: { column: "name", order: "asc" },
    });
    if (error) throw new Error(error.message);
    const batch = data ?? [];
    for (const item of batch) all.push({ name: item.name, folder: !item.id });
    if (batch.length < 1000) break;
  }
  return all;
}

async function deleteFiles(paths: string[], deadline: number, deleted: { images: number }): Promise<boolean> {
  for (let i = 0; i < paths.length; i += 100) {
    if (Date.now() > deadline) return false;
    const batch = paths.slice(i, i + 100);
    await deleteImages(batch);
    deleted.images += batch.length;
  }
  return true;
}

/** Deletes every object under a day folder. False means the time budget ran out. */
async function deleteTree(prefix: string, deadline: number, deleted: { images: number }): Promise<boolean> {
  const entries = await listAll(prefix);
  const files: string[] = [];
  for (const entry of entries) {
    const path = `${prefix}/${entry.name}`;
    if (entry.folder) {
      const finished = await deleteTree(path, deadline, deleted);
      if (!finished) return false;
    } else {
      files.push(path);
    }
  }
  return deleteFiles(files, deadline, deleted);
}

async function deleteArticlesBefore(cutoffIso: string): Promise<number> {
  const supabase = getSupabase();
  let deleted = 0;
  for (;;) {
    const { data, error } = await supabase.from("articles").select("id").lt("published_at", cutoffIso).limit(500);
    if (error) throw new Error(error.message);
    if (!data?.length) break;
    const { error: deleteError } = await supabase
      .from("articles")
      .delete()
      .in(
        "id",
        data.map((row) => row.id),
      );
    if (deleteError) throw new Error(deleteError.message);
    deleted += data.length;
  }
  return deleted;
}

/**
 * Drops article rows and mirrored images from before this week (Monday 00:00 UTC).
 * Image paths are `YYYY-MM-DD/...`, so old days can be removed even when no
 * article row still points at them. Push subscriptions are left alone.
 */
export async function cleanupBeforeCurrentWeek(budgetMs = 270_000): Promise<CleanupResult> {
  const started = Date.now();
  const deadline = started + budgetMs;
  const weekStart = currentWeekStart();
  const result: CleanupResult = {
    weekStart,
    imagesDeleted: 0,
    foldersCleared: 0,
    articlesDeleted: 0,
    runsDeleted: 0,
    done: false,
    errors: [],
    ms: 0,
  };
  const deleted = { images: 0 };

  try {
    const root = await listAll("");
    let storageDone = true;
    for (const entry of root) {
      if (DAY.test(entry.name) && entry.name >= weekStart) continue;
      if (Date.now() > deadline) {
        storageDone = false;
        break;
      }
      const finished = entry.folder
        ? await deleteTree(entry.name, deadline, deleted)
        : await deleteFiles([entry.name], deadline, deleted);
      if (!finished) {
        storageDone = false;
        break;
      }
      if (entry.folder) result.foldersCleared += 1;
    }
    result.imagesDeleted = deleted.images;

    const cutoff = `${weekStart}T00:00:00.000Z`;
    result.articlesDeleted = await deleteArticlesBefore(cutoff);
    const { error: runsError, count } = await getSupabase()
      .from("fetch_runs")
      .delete({ count: "exact" })
      .lt("started_at", cutoff);
    if (runsError) result.errors.push(runsError.message);
    else result.runsDeleted = count ?? 0;

    result.done = storageDone;
  } catch (e) {
    result.errors.push(e instanceof Error ? e.message : String(e));
    result.imagesDeleted = deleted.images;
  }

  result.ms = Date.now() - started;
  return result;
}
