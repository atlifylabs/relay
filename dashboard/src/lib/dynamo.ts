import {
  DynamoDBClient,
  PutItemCommand,
  ScanCommand,
} from "@aws-sdk/client-dynamodb";
import type { NodeSnapshot } from "@/lib/types";

let cachedClient: DynamoDBClient | null = null;

function getClient(): DynamoDBClient {
  if (cachedClient) return cachedClient;
  const region = process.env.METRICS_AWS_REGION?.trim() || "us-west-2";
  const accessKeyId = process.env.METRICS_AWS_ACCESS_KEY_ID?.trim() || "";
  const secretAccessKey = process.env.METRICS_AWS_SECRET_ACCESS_KEY?.trim() || "";
  cachedClient = new DynamoDBClient({
    region,
    credentials:
      accessKeyId && secretAccessKey
        ? { accessKeyId, secretAccessKey }
        : undefined,
  });
  return cachedClient;
}

function getTableName(): string {
  return process.env.METRICS_DYNAMODB_TABLE?.trim() || "atlify-relay-metrics";
}

export async function putNodeSnapshot(
  region: string,
  snapshot: NodeSnapshot,
): Promise<void> {
  const client = getClient();
  const receivedAt = Date.now();
  await client.send(
    new PutItemCommand({
      TableName: getTableName(),
      Item: {
        region: { S: region },
        received_at: { N: String(receivedAt) },
        payload: { S: JSON.stringify(snapshot) },
      },
    }),
  );
}

export interface StoredNodeRecord {
  region: string;
  receivedAt: number;
  snapshot: NodeSnapshot;
}

export async function scanNodeSnapshots(): Promise<StoredNodeRecord[]> {
  const client = getClient();
  const res = await client.send(
    new ScanCommand({
      TableName: getTableName(),
      Limit: 32,
    }),
  );
  const out: StoredNodeRecord[] = [];
  for (const item of res.Items ?? []) {
    const region = item.region?.S;
    const payload = item.payload?.S;
    const receivedAt = Number(item.received_at?.N ?? 0);
    if (!region || !payload) continue;
    try {
      const snapshot = JSON.parse(payload) as NodeSnapshot;
      out.push({ region, receivedAt, snapshot });
    } catch {
      // skip corrupted record
    }
  }
  return out;
}
