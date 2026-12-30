import { NextResponse } from "next/server";
import { collectFleetSnapshot } from "@/lib/metrics";

export const dynamic = "force-dynamic";

export async function GET() {
  const snapshot = await collectFleetSnapshot();
  return NextResponse.json(snapshot, {
    headers: {
      "Cache-Control": "public, s-maxage=5, stale-while-revalidate=10",
    },
  });
}
