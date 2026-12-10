/**
 * Tests de la tool programarSeguimiento (Cazador · Parte 2): guarda CUÁNDO
 * escribirle al cliente, respetando la ventana de 24h de WhatsApp.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createTestMiniflare } from "../helpers/miniflareSetup";
import { Db } from "../../src/db/client";
import { ConversationsRepo } from "../../src/db/conversations";
import { programarSeguimientoTool } from "../../src/tools/scheduleFollowup";
import type { Env } from "../../src/env";

const HOUR = 60 * 60 * 1000;

let env: Env;
let db: Db;
let convs: ConversationsRepo;

async function seedConv(channel: string): Promise<string> {
  const conv = await convs.getOrCreate(channel, "u1", "Cliente");
  return conv.id;
}

async function callTool(convId: string, minutosDesdeAhora: number, motivo?: string) {
  const t = programarSeguimientoTool(env, () => convId) as any;
  return (await t.execute({ minutosDesdeAhora, motivo }, { toolCallId: "t1", messages: [] })) as any;
}

async function callToolArgs(convId: string, args: Record<string, unknown>) {
  const t = programarSeguimientoTool(env, () => convId) as any;
  return (await t.execute(args, { toolCallId: "t1", messages: [] })) as any;
}

/** Hora de reloj ("AAAA-MM-DDTHH:mm") que corresponde al instante `ms` en la zona `tz`. */
function wallInTz(ms: number, tz: string): string {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(ms));
  const m: Record<string, string> = {};
  for (const x of p) m[x.type] = x.value;
  const hour = m.hour === "24" ? "00" : m.hour;
  return `${m.year}-${m.month}-${m.day}T${hour}:${m.minute}`;
}

async function scheduledAt(convId: string): Promise<number | null> {
  const row = await db.first<{ scheduled_at: number }>(
    "SELECT scheduled_at FROM followup_schedule WHERE conversation_id = ?",
    [convId],
  );
  return row?.scheduled_at ?? null;
}

beforeEach(async () => {
  const mf = await createTestMiniflare();
  const d1 = (await mf.getD1Database("DB")) as any;
  env = { DB: d1, BOT_NAME: "Zeta", BUSINESS_NAME: "Zetta", BOT_TIER: "pro" } as unknown as Env;
  db = new Db(d1);
  convs = new ConversationsRepo(db);
});

describe("programarSeguimiento", () => {
  it("WhatsApp dentro de la ventana: respeta la hora exacta (en 1 hora)", async () => {
    const conv = await seedConv("ycloud");
    const before = Date.now();
    const res = await callTool(conv, 60, "me pidió en una hora");
    expect(res.ok).toBe(true);
    const at = (await scheduledAt(conv))!;
    // ~1h desde ahora (tolerancia amplia por el tiempo de ejecución).
    expect(at).toBeGreaterThanOrEqual(before + 60 * 60 * 1000 - 5000);
    expect(at).toBeLessThanOrEqual(Date.now() + 60 * 60 * 1000 + 5000);
  });

  it('WhatsApp "mañana" (24h, fuera de ventana pero cerca): lo fija en la hora 20', async () => {
    const conv = await seedConv("ycloud");
    const before = Date.now();
    const res = await callTool(conv, 24 * 60); // 24h
    expect(res.ok).toBe(true);
    const at = (await scheduledAt(conv))!;
    // Clamp a ~20h (último momento seguro dentro de la ventana de 24h).
    expect(at).toBeGreaterThanOrEqual(before + 20 * HOUR - 5000);
    expect(at).toBeLessThanOrEqual(before + 20 * HOUR + 5000);
  });

  it("WhatsApp muy lejos (3 días): NO agenda, devuelve farFuture (lo toma el no-shows)", async () => {
    const conv = await seedConv("ycloud");
    const res = await callTool(conv, 3 * 24 * 60); // 72h
    expect(res.farFuture).toBe(true);
    expect(await scheduledAt(conv)).toBeNull(); // no se guardó nada
  });

  it("Telegram (sin ventana): respeta la hora tal cual aunque sea mañana", async () => {
    const conv = await seedConv("telegram");
    const before = Date.now();
    const res = await callTool(conv, 24 * 60); // 24h
    expect(res.ok).toBe(true);
    const at = (await scheduledAt(conv))!;
    expect(at).toBeGreaterThanOrEqual(before + 24 * HOUR - 5000);
  });

  it("hora específica + zona del cliente: calcula el instante exacto (Colombia y México dan el mismo si es '+2h')", async () => {
    const conv = await seedConv("ycloud");
    const target = Date.now() + 2 * HOUR; // 2h adelante (dentro de ventana)
    // "2h adelante en el reloj del cliente" = el mismo instante, sea cual sea su zona.
    for (const tz of ["America/Bogota", "America/Mexico_City", "Europe/Madrid"]) {
      const wall = wallInTz(target, tz);
      const res = await callToolArgs(conv, { horaLocalCliente: wall, zonaHorariaCliente: tz });
      expect(res.ok).toBe(true);
      const at = (await scheduledAt(conv))!;
      // Tolerancia 90s (la hora de reloj tiene precisión de minuto).
      expect(Math.abs(at - target)).toBeLessThanOrEqual(90 * 1000);
    }
  });

  it("hora específica SIN zona válida: pide la zona (falta_zona), no agenda", async () => {
    const conv = await seedConv("ycloud");
    const res = await callToolArgs(conv, { horaLocalCliente: "2026-12-01T20:00" });
    expect(res.error).toBe("falta_zona");
    expect(await scheduledAt(conv)).toBeNull();

    const res2 = await callToolArgs(conv, {
      horaLocalCliente: "2026-12-01T20:00",
      zonaHorariaCliente: "Zona/Inexistente",
    });
    expect(res2.error).toBe("falta_zona");
  });

  it("hora específica muy lejos (mañana en WhatsApp): farFuture → no-shows", async () => {
    const conv = await seedConv("ycloud");
    const target = Date.now() + 40 * HOUR; // pasado mañana-ish, fuera de ventana
    const wall = wallInTz(target, "America/Bogota");
    const res = await callToolArgs(conv, { horaLocalCliente: wall, zonaHorariaCliente: "America/Bogota" });
    expect(res.farFuture).toBe(true);
    expect(await scheduledAt(conv)).toBeNull();
  });

  it("una nueva petición REEMPLAZA la anterior (un solo pendiente por conversación)", async () => {
    const conv = await seedConv("ycloud");
    await callTool(conv, 60);
    await callTool(conv, 120);
    const rows = await db.all<{ n: number }>(
      "SELECT COUNT(*) AS n FROM followup_schedule WHERE conversation_id = ?",
      [conv],
    );
    expect(rows[0].n).toBe(1);
  });
});
