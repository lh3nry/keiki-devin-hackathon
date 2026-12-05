import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { initialLedger, MockLedger, type LedgerState } from "./ledger.ts";
import { tools, type ToolName } from "./tools.ts";

const envelope = z.object({
  input: z.record(z.string(), z.unknown()),
  context: z.object({
    phone: z.string().min(1),
    channel: z.union([z.string().min(1), z.object({
      isDirect: z.boolean().optional(),
      messageId: z.string().min(1).optional(),
      inboundText: z.string().optional(),
    })]).optional(),
  }),
});

type ToolAuth = { signingSecret: string } | { apiKey: string };

function verified(request: IncomingMessage, raw: Buffer, auth: ToolAuth) {
  if ("apiKey" in auth) {
    const key = request.headers["x-orchid-api-key"];
    if (typeof key !== "string") return false;
    const received = Buffer.from(key);
    const expected = Buffer.from(auth.apiKey);
    return received.length === expected.length && timingSafeEqual(received, expected);
  }
  const timestamp = request.headers["x-keiki-timestamp"];
  const signature = request.headers["x-keiki-signature"];
  if (typeof timestamp !== "string" || !/^\d{10}$/.test(timestamp) ||
      Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
      typeof signature !== "string" || !/^sha256=[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac("sha256", auth.signingSecret).update(timestamp + ".").update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"));
}

export function createToolServer(path: string, auth: ToolAuth, allowedTools: readonly ToolName[]) {
  if (!("apiKey" in auth ? auth.apiKey : auth.signingSecret)) {
    throw new Error("Set KEIKI_SIGNING_SECRET or KEIKI_API_KEY for tool authentication.");
  }
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE IF NOT EXISTS ledgers (thread TEXT PRIMARY KEY, state TEXT NOT NULL)");
  const read = db.prepare("SELECT state FROM ledgers WHERE thread = ?");
  const save = db.prepare("INSERT INTO ledgers VALUES (?, ?) ON CONFLICT(thread) DO UPDATE SET state = excluded.state");

  function dispatch(name: ToolName, body: unknown) {
    const { input, context } = envelope.parse(body);
    const channel = typeof context.channel === "object" ? context.channel : undefined;
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = read.get(context.phone);
      const state = row ? JSON.parse(String(row.state)) as LedgerState : initialLedger();
      const result = tools[name].run(new MockLedger(state), input, {
        direct: channel?.isDirect === true,
        id: channel?.messageId,
        reply: channel?.inboundText,
      });
      save.run(context.phone, JSON.stringify(state));
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  const server = createServer(async (request, response) => {
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    };
    const name = request.url?.match(/^\/tools\/([a-z_]+)$/)?.[1] as ToolName | undefined;
    if (request.method !== "POST" || !name || !allowedTools.includes(name)) return send(404, { error: "Unknown tool." });
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 65_536) return send(413, { error: "Request too large." });
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks);
      if (!verified(request, raw, auth)) return send(401, { error: "Invalid Keiki webhook credentials." });
      return send(200, dispatch(name, JSON.parse(raw.toString("utf8"))));
    } catch (error) {
      return send(400, { error: error instanceof Error && !("code" in error) ? error.message : "The tool call failed." });
    }
  });
  server.on("close", () => db.close());
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { agents } = await import("../agent/hosted.ts");
  const scenario = process.env.GROUP_PAYMENTS_SCENARIO;
  const agent = Object.entries(agents).find(([key]) => key === scenario)?.[1];
  if (!agent) throw new Error("Set GROUP_PAYMENTS_SCENARIO to fund, trip or santa.");
  const path = process.env.GROUP_PAYMENTS_DB;
  if (!path) throw new Error("Set GROUP_PAYMENTS_DB to a persistent SQLite file.");
  const signingSecret = process.env.KEIKI_SIGNING_SECRET;
  const auth = signingSecret ? { signingSecret } : { apiKey: process.env.KEIKI_API_KEY ?? "" };
  createToolServer(path, auth, agent.tools).listen(Number(process.env.PORT ?? 8787), "0.0.0.0");
}
