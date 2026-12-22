import { randomUUID } from "node:crypto";
import { createDbClient, auditLog } from "@llm-gateway/db";

let dbClient: ReturnType<typeof createDbClient> | undefined;

function getDb() {
  if (!dbClient) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is required");
    dbClient = createDbClient(connectionString);
  }
  return dbClient;
}

export async function recordAuditEvent(entry: {
  actorId: string;
  action: string;
  targetType: string;
  targetId: string;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  const db = getDb();
  await db.insert(auditLog).values({
    id: randomUUID(),
    actorId: entry.actorId,
    action: entry.action,
    targetType: entry.targetType,
    targetId: entry.targetId,
    metadata: entry.metadata ?? null,
  });
}
