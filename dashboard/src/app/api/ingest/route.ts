import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { putNodeSnapshot } from "@/lib/dynamo";
import type { NodeSnapshot } from "@/lib/types";

export const dynamic = "force-dynamic";

const REGION_RE = /^[a-z0-9-]{2,32}$/;
const MAX_BODY_BYTES = 256 * 1024;

function tokenMatches(authHeader: string | null, expected: string): boolean {
  if (!authHeader || !expected || !authHeader.startsWith("Bearer ")) {
    return false;
  }
  const provided = authHeader.slice(7).trim();
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function POST(request: Request) {
  const expected = process.env.ATLIFY_METRICS_TOKEN?.trim() ?? "";
  if (!tokenMatches(request.headers.get("authorization"), expected)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const raw = await request.text();
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "invalid payload size" }, { status: 413 });
  }

  let body: NodeSnapshot;
  try {
    body = JSON.parse(raw) as NodeSnapshot;
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }

  if (!body || typeof body.region !== "string" || !REGION_RE.test(body.region)) {
    return NextResponse.json({ error: "invalid region" }, { status: 400 });
  }
  if (!body.relay || !body.quota || !body.host || !Array.isArray(body.series)) {
    return NextResponse.json({ error: "incomplete snapshot" }, { status: 400 });
  }

  await putNodeSnapshot(body.region, body);
  return NextResponse.json({ ok: true, region: body.region });
}
