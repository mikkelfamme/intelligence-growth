import { describe, expect, it } from "vitest";
import { formatQueueReport, readQueueSnapshot, type QueueReader } from "../../src/server/queue-report";

// Efterligner PostgreSQL: fejler én forespørgsel i en transaktion, afvises alle følgende,
// indtil transaktionen afsluttes.
function fakeDatabase({ pgboss }: { pgboss: boolean }) {
  const statements: string[] = [];
  let aborted = false;
  const client: QueueReader = {
    async query(text: string) {
      statements.push(text);
      if (text === "commit" || text === "rollback") { aborted = false; return { rows: [] }; }
      if (aborted) throw new Error("current transaction is aborted, commands ignored until end of transaction block");
      if (text.startsWith("begin")) return { rows: [] };
      if (text.includes("to_regclass('pgboss.job')")) return { rows: [{ present: pgboss }] };
      if (text.includes("from pgboss.job")) {
        if (!pgboss) { aborted = true; throw new Error('relation "pgboss.job" does not exist'); }
        return { rows: [{ name: "general", state: "created", count: 2 }] };
      }
      if (text.includes("group by kind, state")) return { rows: [{ kind: "sync", state: "queued", count: 1, oldest: "2026-12-01T08:00:00Z", nextDue: null }] };
      if (text.includes("group by state")) return { rows: [{ state: "queued", count: 1 }, { state: "succeeded", count: 4 }] };
      if (text.startsWith("select id from growth_job")) return { rows: [{ id: "job-1" }] };
      throw new Error(`Uventet forespørgsel: ${text}`);
    },
  };
  return { client, statements };
}

describe("readQueueSnapshot", () => {
  it("læser køen, selvom pg-boss-skemaet ikke findes endnu", async () => {
    const { client, statements } = fakeDatabase({ pgboss: false });
    const snapshot = await readQueueSnapshot(client, null);
    expect(snapshot.bossAvailable).toBe(false);
    expect(snapshot.boss).toEqual([]);
    expect(snapshot.ids).toEqual(["job-1"]);
    expect(snapshot.rows).toHaveLength(1);
    expect(statements.some(text => text.includes("from pgboss.job"))).toBe(false);
    expect(statements.at(-1)).toBe("commit");
    expect(statements[0]).toBe("begin read only");
  });

  it("medtager pg-boss, når skemaet findes", async () => {
    const { client } = fakeDatabase({ pgboss: true });
    const snapshot = await readQueueSnapshot(client, ["sync"]);
    expect(snapshot.bossAvailable).toBe(true);
    expect(snapshot.boss).toEqual([{ name: "general", state: "created", count: 2 }]);
  });

  it("ruller tilbage og kaster videre ved en fejl", async () => {
    const statements: string[] = [];
    const client: QueueReader = {
      async query(text: string) {
        statements.push(text);
        if (text.startsWith("begin") || text === "rollback") return { rows: [] };
        throw new Error("forbindelsen blev afbrudt");
      },
    };
    await expect(readQueueSnapshot(client, null)).rejects.toThrow("forbindelsen blev afbrudt");
    expect(statements.at(-1)).toBe("rollback");
  });
});

describe("formatQueueReport", () => {
  it("forklarer, når pg-boss ikke er oprettet endnu", () => {
    const text = formatQueueReport([], [], [], false);
    expect(text).toContain("Ikke oprettet endnu");
  });
});
