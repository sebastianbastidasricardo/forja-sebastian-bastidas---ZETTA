/**
 * Tests del Follow-up bot: selección conservadora (caliente / activo /
 * keyword), ventana 3-20h, exclusiones (pausadas, instagram, último mensaje
 * del cliente, ya enviado), claim único de por vida y caps. LLM + adapter
 * mockeados; D1 real via miniflare.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const generateTextMock = vi.fn();
const sendReplyMock = vi.fn();

vi.mock("ai", () => ({
  generateText: (...args: unknown[]) => generateTextMock(...args),
}));

vi.mock("../../src/llm/provider", () => ({
  // llm/work-model arma con estas dos la cadena de respaldo (el failover que
  // ya tenía el agente). Aquí: un solo candidato, el de createModel.
  envKeyFor: () => undefined,
  fallbackModel: () => null,
  createModel: () => ({
    provider: "anthropic",
    modelId: "modelo-test",
    model: {},
    supportsPromptCache: true,
  }),
}));

vi.mock("../../src/replies/sender", () => ({
  pickAdapter: () => ({ sendReply: (...a: unknown[]) => sendReplyMock(...a) }),
}));

import { createTestMiniflare } from "../helpers/miniflareSetup";
import { Db } from "../../src/db/client";
import { ConversationsRepo } from "../../src/db/conversations";
import { MessagesRepo } from "../../src/db/messages";
import { InsightsRepo } from "../../src/db/insights";
import {
  pickFollowupCandidates,
  runFollowups,
  MIN_IDLE_MS,
  MAX_IDLE_MS,
} from "../../src/followup/run";
import type { Env } from "../../src/env";

let env: Env;
let db: Db;
let convs: ConversationsRepo;
let msgs: MessagesRepo;
let insights: InsightsRepo;

// Hora fija DIURNA en Bogotá (18:00 UTC = 13:00 Bogotá) para que el pase de
// ventana no dependa de la hora real de la máquina (el horario nocturno lo
// filtra ahora el Cazador). Los tests de noche usan su propia hora.
const NOW = Date.UTC(2026, 10, 20, 18, 0, 0);
const IDLE_OK = NOW - MIN_IDLE_MS - 60 * 60 * 1000; // 4h atrás: dentro de la ventana

/** Conversación con user→assistant terminada hace `userAt`. */
async function seed(
  userId: string,
  opts: { channel?: string; userMsgs?: number; userAt?: number; endsWithUser?: boolean } = {},
): Promise<string> {
  const channel = opts.channel ?? "manychat";
  const userAt = opts.userAt ?? IDLE_OK;
  const conv = await convs.getOrCreate(channel, userId, `Lead ${userId}`);
  const n = opts.userMsgs ?? 1;
  for (let i = 0; i < n; i++) {
    await msgs.append(conv.id, "user", `pregunta ${i + 1}`, { createdAt: userAt - (n - i) * 1000 });
  }
  if (!opts.endsWithUser) {
    await msgs.append(conv.id, "assistant", "respuesta del bot", { createdAt: userAt + 500 });
  }
  await convs.touchLastMessage(conv.id, userAt + (opts.endsWithUser ? 0 : 500));
  return conv.id;
}

async function markHot(convId: string) {
  await insights.upsert({
    conversationId: convId,
    sentiment: "positive",
    resolution: "unresolved",
    botScore: 4,
    topics: [],
    summary: "interesado",
    missedKb: null,
    saleOpportunity: true,
  });
}

beforeEach(async () => {
  const mf = await createTestMiniflare();
  const d1 = (await mf.getD1Database("DB")) as any;
  env = {
    DB: d1,
    BOT_NAME: "Santi",
    BUSINESS_NAME: "Horizontes IA",
    BOT_LANGUAGE: "es",
    BOT_TIER: "pro",
    BOT_TIMEZONE: "America/Bogota",
    BUFFER_SECONDS: "8",
    MANYCHAT_API_KEY: "mc-test",
  } as unknown as Env;
  db = new Db(d1);
  convs = new ConversationsRepo(db);
  msgs = new MessagesRepo(db);
  insights = new InsightsRepo(db);
  generateTextMock.mockReset().mockResolvedValue({ text: "¿Quedaste con alguna duda? Aquí ando." });
  sendReplyMock.mockReset().mockResolvedValue(undefined);
});

describe("pickFollowupCandidates — selección", () => {
  it("elige calientes (sale_opportunity), activos (4+ msgs) y keywords; ignora al resto", async () => {
    const hot = await seed("hot");
    await markHot(hot);
    await seed("active", { userMsgs: 4 });
    const kw = await seed("kw");
    await db.run(
      "INSERT INTO keyword_hits (keyword, conversation_id, phase, created_at) VALUES ('REGISTRO', ?, 'pre', ?)",
      [kw, IDLE_OK],
    );
    await seed("quiet"); // 1 mensaje, sin señales → NO

    const c = await pickFollowupCandidates(env, NOW, 10);
    const byId = Object.fromEntries(c.map((x) => [x.id, x.reason]));
    expect(byId[hot]).toBe("hot");
    expect(byId["manychat:active"]).toBe("active");
    expect(byId[kw]).toBe("keyword");
    expect(byId["manychat:quiet"]).toBeUndefined();
    expect(c).toHaveLength(3);
  });

  it("respeta la ventana 3-20h y las exclusiones", async () => {
    const fresh = await seed("fresh", { userAt: NOW - 30 * 60 * 1000 }); // hace 30 min
    await markHot(fresh);
    const stale = await seed("stale", { userAt: NOW - MAX_IDLE_MS - 60 * 60 * 1000 }); // hace 21h
    await markHot(stale);
    const pending = await seed("pending", { endsWithUser: true }); // terminó hablando el cliente
    await markHot(pending);
    const ig = await seed("igdead", { channel: "instagram" });
    await markHot(ig);
    const paused = await seed("paused");
    await markHot(paused);
    await convs.setPausedUntil(paused, NOW + 60 * 60 * 1000);

    const c = await pickFollowupCandidates(env, NOW, 10);
    expect(c).toHaveLength(0);
  });

  it("salta conversaciones con ticket humano abierto y las vuelve a elegir al resolver", async () => {
    const { TicketsRepo } = await import("../../src/db/tickets");
    const tickets = new TicketsRepo(db);
    const convId = await seed("handoff");
    await markHot(convId);
    const ticketId = await tickets.create({
      conversationId: convId,
      category: "other",
      summary: "escalado",
      transcript: "",
    });
    await convs.setOpenTicket(convId, ticketId);

    expect(await pickFollowupCandidates(env, NOW, 10)).toHaveLength(0);

    await tickets.resolve(ticketId, "agente@ejemplo.com");
    const after = await pickFollowupCandidates(env, NOW, 10);
    expect(after.map((x) => x.id)).toEqual([convId]);
  });
});

describe("runFollowups — envío y garantías", () => {
  it("manda UN follow-up por candidato, lo persiste como assistant y lo registra", async () => {
    const hot = await seed("h1");
    await markHot(hot);

    const r = await runFollowups(env, { now: NOW });
    expect(r).toEqual({ sent: 1, skipped: 0, errors: 0 });
    expect(sendReplyMock).toHaveBeenCalledTimes(1);
    const [payload] = sendReplyMock.mock.calls[0];
    expect(payload.channelUserId).toBe("h1");
    expect(payload.chunks[0]).toContain("duda");

    const history = await msgs.lastN(hot, 5);
    expect(history[history.length - 1].role).toBe("assistant");
    expect(history[history.length - 1].content).toContain("duda");

    // El prompt llevó contexto real y la razón
    const prompt = (generateTextMock.mock.calls[0][0] as { prompt: string }).prompt;
    expect(prompt).toContain("pregunta 1");
    expect(prompt).toContain("venta o interés abierto");
  });

  it("si el modelo responde SKIP (cliente declinó/charla cerrada), NO escribe y no reintenta", async () => {
    generateTextMock.mockReset().mockResolvedValue({ text: "SKIP" });
    const hot = await seed("declino");
    await markHot(hot);

    const r = await runFollowups(env, { now: NOW });
    expect(r).toEqual({ sent: 0, skipped: 1, errors: 0 });
    expect(sendReplyMock).not.toHaveBeenCalled();

    // El claim quedó puesto → una segunda corrida no vuelve a evaluarlo (cero costo repetido).
    const r2 = await runFollowups(env, { now: NOW });
    expect(r2.sent).toBe(0);
    expect(generateTextMock).toHaveBeenCalledTimes(1);
  });

  it("NUNCA repite: la segunda corrida no le manda a nadie", async () => {
    const hot = await seed("h2");
    await markHot(hot);
    await runFollowups(env, { now: NOW });
    const r2 = await runFollowups(env, { now: NOW });
    expect(r2.sent).toBe(0);
    expect(sendReplyMock).toHaveBeenCalledTimes(1);
  });

  it("se RE-ACTIVA en un nuevo episodio: si el cliente vuelve a escribir días después, el Cazador puede tocar otra vez", async () => {
    const conv = await seed("vuelve");
    await markHot(conv);

    // Primer episodio: le escribe y lo registra (sent_at = NOW).
    const r1 = await runFollowups(env, { now: NOW });
    expect(r1.sent).toBe(1);

    // Mismo instante, sin actividad nueva → NO repite (mismo episodio).
    expect((await runFollowups(env, { now: NOW })).sent).toBe(0);

    // El cliente vuelve 2 días después con interés nuevo (y el bot le responde).
    const later = NOW + 2 * 24 * 60 * 60 * 1000;
    const newUserAt = later - MIN_IDLE_MS - 60 * 60 * 1000; // 4h antes de "later"
    await msgs.append(conv, "user", "oye, ahora sí quiero avanzar", { createdAt: newUserAt });
    await msgs.append(conv, "assistant", "¡genial! te cuento", { createdAt: newUserAt + 500 });
    await convs.touchLastMessage(conv, newUserAt + 500);

    // Nuevo episodio → el Cazador se re-activa y vuelve a tocar.
    const r2 = await runFollowups(env, { now: later });
    expect(r2.sent).toBe(1);
    expect(sendReplyMock).toHaveBeenCalledTimes(2);
  });

  it("si el envío falla, el claim se queda (no reintenta a ese cliente)", async () => {
    sendReplyMock.mockRejectedValueOnce(new Error("manychat 500"));
    const hot = await seed("h3");
    await markHot(hot);

    const r = await runFollowups(env, { now: NOW });
    expect(r.errors).toBe(1);
    const r2 = await runFollowups(env, { now: NOW });
    expect(r2.sent).toBe(0); // claimed — no double touch
  });

  it("PASE AGENDADO: dispara a la hora pedida aunque falten las 3h del default", async () => {
    // Último mensaje hace 30 min → el default (3-20h) NO lo tomaría.
    const conv = await seed("agenda", { userAt: NOW - 30 * 60 * 1000 });
    // El cliente pidió que le escribieran "ya" (scheduled_at vencido).
    await db.run(
      "INSERT INTO followup_schedule (conversation_id, scheduled_at, motivo, created_at) VALUES (?, ?, ?, ?)",
      [conv, NOW - 1000, "en 30 min", NOW - 30 * 60 * 1000],
    );

    const r = await runFollowups(env, { now: NOW });
    expect(r.sent).toBe(1);
    expect(sendReplyMock).toHaveBeenCalledTimes(1);

    // La fila agendada se consume (se borra al procesarla).
    const left = await db.first<{ n: number }>(
      "SELECT COUNT(*) AS n FROM followup_schedule WHERE conversation_id = ?",
      [conv],
    );
    expect(left?.n).toBe(0);
  });

  it("el default por VENTANA NO se adelanta si hay un agendado pendiente a futuro", async () => {
    const conv = await seed("espera");
    await markHot(conv); // sería candidato del default (venta caliente, 4h idle)
    // …pero tiene un seguimiento agendado para dentro de 5h.
    await db.run(
      "INSERT INTO followup_schedule (conversation_id, scheduled_at, motivo, created_at) VALUES (?, ?, ?, ?)",
      [conv, NOW + 5 * 60 * 60 * 1000, "a las 8", NOW],
    );

    const r = await runFollowups(env, { now: NOW });
    expect(r.sent).toBe(0); // no se adelanta: espera la hora agendada
    expect(sendReplyMock).not.toHaveBeenCalled();
  });

  it("HORARIO: de madrugada NO escribe automáticamente (espera a la mañana, sin reclamar)", async () => {
    const madrugada = Date.UTC(2026, 10, 21, 8, 0, 0); // 03:00 en Bogotá (UTC-5)
    const conv = await seed("noche", { userAt: madrugada - 4 * 60 * 60 * 1000 }); // 4h antes → en ventana
    await markHot(conv);

    const r = await runFollowups(env, { now: madrugada });
    expect(r.sent).toBe(0);
    expect(sendReplyMock).not.toHaveBeenCalled();

    // NO lo reclamó → sigue elegible para el primer tick diurno.
    const claimed = await db.first<{ n: number }>(
      "SELECT COUNT(*) AS n FROM followup_sends WHERE conversation_id = ?",
      [conv],
    );
    expect(claimed?.n).toBe(0);
  });

  it("HORARIO: un AGENDADO sí dispara de madrugada (el cliente autorizó esa hora)", async () => {
    const madrugada = Date.UTC(2026, 10, 21, 8, 0, 0); // 03:00 en Bogotá
    const conv = await seed("autoriza", { userAt: madrugada - 60 * 60 * 1000 });
    await db.run(
      "INSERT INTO followup_schedule (conversation_id, scheduled_at, motivo, created_at) VALUES (?, ?, ?, ?)",
      [conv, madrugada - 1000, "escríbeme en una hora", madrugada - 60 * 60 * 1000],
    );

    const r = await runFollowups(env, { now: madrugada });
    expect(r.sent).toBe(1); // honra la hora pedida aunque sea de madrugada
    expect(sendReplyMock).toHaveBeenCalledTimes(1);
  });

  it("respeta el cap diario", async () => {
    for (const u of ["c1", "c2", "c3"]) {
      const id = await seed(u);
      await markHot(id);
    }
    const r = await runFollowups(env, { now: NOW, dailyCap: 2 });
    expect(r.sent).toBe(2);
  });

  it("no hace nada con el bot pausado globalmente", async () => {
    const { SettingsRepo, SETTING_KEYS } = await import("../../src/db/settings");
    await new SettingsRepo(db).set(SETTING_KEYS.botPaused, "1");
    const hot = await seed("h4");
    await markHot(hot);
    const r = await runFollowups(env, { now: NOW });
    expect(r.sent).toBe(0);
    expect(sendReplyMock).not.toHaveBeenCalled();
  });

  it("el toggle del dueño en '0' apaga el Cazador (default: encendido)", async () => {
    const { SettingsRepo, SETTING_KEYS } = await import("../../src/db/settings");
    await new SettingsRepo(db).set(SETTING_KEYS.salesHunter, "0");
    const hot = await seed("h5");
    await markHot(hot);
    const r = await runFollowups(env, { now: NOW });
    expect(r.sent).toBe(0);
    expect(sendReplyMock).not.toHaveBeenCalled();
  });

  it("el prompt usa la voz del negocio, NO está hardcodeado a Santi/masterclass", async () => {
    const hot = await seed("h6");
    await markHot(hot);
    await runFollowups(env, { now: NOW });
    const prompt = (generateTextMock.mock.calls[0][0] as { prompt: string }).prompt;
    expect(prompt).not.toContain("masterclass");
    expect(prompt).not.toContain("como Santi");
    expect(prompt).toContain("Horizontes IA"); // = env.BUSINESS_NAME (la voz real del negocio)
  });
});
