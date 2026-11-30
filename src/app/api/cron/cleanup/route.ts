import { revalidateTag } from "next/cache";
import { ARTICLES_TAG } from "@/lib/articles";
import { cleanupBeforeCurrentWeek } from "@/lib/cleanup";
import { isSupabaseConfigured } from "@/lib/supabase";

// Vercel Hobby allows up to 300s with Fluid Compute.
export const maxDuration = 300;

// Called by Vercel Cron (see vercel.json) every Sunday.
// Trigger it manually with:
//   curl -H "Authorization: Bearer $CRON_SECRET" https://<your-app>/api/cron/cleanup
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!isSupabaseConfigured()) {
    return Response.json({ error: "Supabase env vars are missing" }, { status: 500 });
  }

  const result = await cleanupBeforeCurrentWeek((maxDuration - 30) * 1000);
  if (result.articlesDeleted > 0) revalidateTag(ARTICLES_TAG, { expire: 0 });
  return Response.json(result);
}
