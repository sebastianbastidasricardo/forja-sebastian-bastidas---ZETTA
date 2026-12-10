/**
 * Follow-up bot — un solo mensaje breve de seguimiento, SOLO a quien lo amerita.
 *
 * Selección (determinista, conservadora):
 *  • Su último mensaje fue hace entre 3 h (darle aire) y 20 h (la ventana de
 *    24 h de Meta/WhatsApp se mide desde el último mensaje del CLIENTE — se
 *    envía con margen antes de que cierre).
 *  • La conversación terminó con respuesta del bot (si terminó con el cliente
 *    hablando, eso es un pendiente del agente, no un follow-up).
 *  • Y es un lead que VALE el toque: venta abierta detectada por el Analista
 *    (sale_opportunity), 4+ mensajes del cliente (engagement alto), o mandó
 *    una keyword del evento (REGISTRO/QUIERO — intención de registro).
 *  • Nunca a conversaciones pausadas (takeover del dueño), nunca con un ticket
 *    humano abierto (open_ticket_id), nunca por el canal instagram oficial
 *    (apagado), y UNA sola vez por conversación de por vida (followup_sends
 *    es el claim). Cap por corrida y cap diario.
 *
 * El mensaje lo redacta el modelo rápido en la voz del bot (breve, no pushy),
 * se persiste como mensaje del asistente (visible en la Bandeja) y sale por el
 * adapter del canal. Corre en el cron frecuente de scheduled().
 */
import type { Env } from "../env";
import { isPro } from "../config";
import { Db } from "../db/client";
import { MessagesRepo } from "../db/messages";
import { ConversationsRepo } from "../db/conversations";
import { resolveAgentConfig } from "../settings-loader";
import { SettingsRepo, SETTING_KEYS } from "../db/settings";
import { notifyOwner } from "../tools/handoffHuman";
import { workModel } from "../llm/work-model";
import { pickAdapter } from "../replies/sender";
import type { ChannelId } from "../channels/shared";
import { ensureFollowupScheduleTable } from "../tools/scheduleFollowup";

/** Ventana de elegibilidad medida desde el último mensaje del cliente. */
export const MIN_IDLE_MS = 3 * 60 * 60 * 1000; // 3 h
export const MAX_IDLE_MS = 20 * 60 * 60 * 1000; // 20 h (margen vs. las 24 h)
/** Ventana de 24h de WhatsApp (medida desde el último mensaje del cliente). */
const WA_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Canales con ventana de 24h para mensajes iniciados por el negocio. */
const WINDOWED: ReadonlySet<string> = new Set([
  "twilio",
  "whatsapp",
  "kapso",
  "ycloud",
  "manychat",
  "messenger",
  "zernio",
]);

// "scheduled" = el cliente pidió que le escribieran a una hora (Parte 2).
export type FollowupReason = "hot" | "active" | "keyword" | "scheduled";

/**
 * Horario diurno respetuoso para el Cazador AUTOMÁTICO (toque de 3-20h): solo
 * escribe entre estas horas en la zona del negocio; fuera de la franja espera a
 * la mañana (no vamos a escribir a las 3am a quien no lo pidió).
 * ⚠️ Los seguimientos AGENDADOS por el cliente (reason "scheduled") NO respetan
 * esto: si el cliente pidió una hora, se honra aunque sea de madrugada — él lo
 * autorizó y el bot es 24/7.
 */
const DAYTIME_START_HOUR = 8; // 8:00am
const DAYTIME_END_HOUR = 21; // hasta las 20:59 (9pm)

/** Hora (0-23) en una zona IANA, o -1 si no se puede determinar. */
function hourInTz(now: number, tz: string): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour: "2-digit",
      hour12: false,
    }).formatToParts(new Date(now));
    const h = Number(parts.find((p) => p.type === "hour")?.value ?? NaN);
    if (!Number.isFinite(h)) return -1;
    return h === 24 ? 0 : h; // algunas plataformas dan "24" a medianoche
  } catch {
    return -1;
  }
}

/** ¿Es horario nocturno para escribir AUTOMÁTICAMENTE? Si no se puede saber la
 *  hora, devuelve false (mejor enviar que bloquear por un error de zona). */
export function isNightTime(now: number, tz: string): boolean {
  const h = hourInTz(now, tz);
  if (h < 0) return false;
  return h < DAYTIME_START_HOUR || h >= DAYTIME_END_HOUR;
}

export interface FollowupCandidate {
  id: string;
  channel: string;
  channel_user_id: string;
  display_name: string | null;
  reason: FollowupReason;
  /** Último mensaje del cliente (ms). Base del claim por episodio. */
  last_user_at: number;
}

interface CandidateRow {
  id: string;
  channel: string;
  channel_user_id: string;
  display_name: string | null;
  sale_opportunity: number | null;
  user_msgs: number;
  kw_hits: number;
  last_user_at: number;
  /** sent_at del último follow-up a esta conversación (null si nunca). */
  last_followup_at: number | null;
}

/** Conversaciones que ameritan follow-up ahora mismo. */
export async function pickFollowupCandidates(
  env: Env,
  now: number,
  limit: number,
): Promise<FollowupCandidate[]> {
  const db = new Db(env.DB);
  const rows = await db.all<CandidateRow>(
    `SELECT * FROM (
       SELECT c.id, c.channel, c.channel_user_id, c.display_name,
         i.sale_opportunity,
         f.sent_at AS last_followup_at,
         (SELECT MAX(created_at) FROM messages m WHERE m.conversation_id = c.id AND m.role = 'user') AS last_user_at,
         (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.role = 'user') AS user_msgs,
         (SELECT role FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS last_role,
         (SELECT COUNT(*) FROM keyword_hits k WHERE k.conversation_id = c.id) AS kw_hits
       FROM conversations c
       LEFT JOIN conversation_insights i ON i.conversation_id = c.id
       LEFT JOIN followup_sends f ON f.conversation_id = c.id
       WHERE c.channel NOT IN ('instagram', 'test')
         AND c.open_ticket_id IS NULL
         AND (c.paused_until IS NULL OR c.paused_until < ?)
     )
     WHERE last_user_at IS NOT NULL
       AND last_user_at <= ? AND last_user_at >= ?
       AND last_role = 'assistant'
       AND (COALESCE(sale_opportunity, 0) = 1 OR user_msgs >= 4 OR kw_hits > 0)
       -- Re-activación por EPISODIO: elegible si nunca se le hizo follow-up, O si
       -- el cliente volvió a escribir DESPUÉS del último follow-up (nuevo interés).
       -- Así el Cazador no queda "quemado" de por vida: un toque por cada vez que
       -- el cliente reengancha y se enfría — nunca spam (necesita actividad nueva).
       AND (last_followup_at IS NULL OR last_user_at > last_followup_at)
       -- Si hay un seguimiento AGENDADO pendiente (Parte 2), el default de 3-20h
       -- NO dispara: manda la hora que pidió el cliente (la atiende el scheduled pass).
       AND id NOT IN (SELECT conversation_id FROM followup_schedule)
     ORDER BY COALESCE(sale_opportunity, 0) DESC, user_msgs DESC
     LIMIT ?`,
    [now, now - MIN_IDLE_MS, now - MAX_IDLE_MS, limit],
  );
  return rows.map((r) => ({
    id: r.id,
    channel: r.channel,
    channel_user_id: r.channel_user_id,
    display_name: r.display_name,
    reason:
      (r.sale_opportunity ?? 0) === 1 ? "hot" : r.kw_hits > 0 ? "keyword" : "active",
    last_user_at: r.last_user_at,
  }));
}

const REASON_HINT: Record<FollowupReason, string> = {
  hot: "Quedó una venta o interés abierto sin cerrar.",
  keyword: "Preguntó por algo puntual (mandó una palabra clave de interés) y luego se enfrió.",
  active: "Hizo varias preguntas (interés alto) y luego dejó de responder.",
  scheduled:
    "TE PIDIÓ EXPRESAMENTE que le escribieras en este momento (dejó agendado este seguimiento). Retómalo con naturalidad, cumpliendo lo que quedaron.",
};

export interface RunFollowupsResult {
  sent: number;
  skipped: number;
  errors: number;
}

export async function runFollowups(
  env: Env,
  opts: { now?: number; limit?: number; dailyCap?: number } = {},
): Promise<RunFollowupsResult> {
  // Cazador de ventas = superpoder Forja+ (Pro). Mismo gate que runReengage/
  // runOutreach: en free no corre. Ver skill/references/tiers-forja.md.
  const empty: RunFollowupsResult = { sent: 0, skipped: 0, errors: 0 };
  if (!isPro(env)) return empty;

  const now = opts.now ?? Date.now();
  const limit = opts.limit ?? 6;
  const dailyCap = opts.dailyCap ?? 30;
  const db = new Db(env.DB);

  // Toggle del dueño (default ON): puede apagar el Cazador desde el panel sin
  // bajar de tier. "0" = apagado; ausente/"1" = encendido.
  const settings = new SettingsRepo(db);
  if ((await settings.get(SETTING_KEYS.salesHunter)) === "0") return empty;

  // Respeta la pausa global del bot (el dueño lo apagó a propósito).
  const cfg = await resolveAgentConfig(env, []);
  if (cfg.botPaused) return { sent: 0, skipped: 0, errors: 0 };

  // Voz REAL del negocio (no hardcodeada): nombre del bot, tono y contexto del
  // dueño. Así un follow-up de una cafetería suena a la cafetería, no a Santi.
  const botName = (await settings.get(SETTING_KEYS.botName)) || env.BOT_NAME;
  const tone = ((await settings.get(SETTING_KEYS.tone)) || "").trim();
  // Voz de marca COMPLETA (la misma que usa el bot en vivo): sin esto el Cazador
  // sonaba distinto (más largo/robótico) que el bot normal. Reportado por Sebas.
  const brandVoice = ((await settings.get(SETTING_KEYS.brandVoice)) || "").trim();
  const bizContext = (cfg.businessContext || "").slice(0, 800);

  // La tabla de seguimientos agendados (Parte 2) puede no existir en bots viejos.
  await ensureFollowupScheduleTable(db);

  // Zona horaria del negocio (business_hours manda sobre el env, igual que el
  // "hoy" del agente). Define si AHORA es horario nocturno para el pase automático.
  let tz = env.BOT_TIMEZONE || env.CALCOM_TIMEZONE || "America/Mexico_City";
  try {
    const rawBH = await settings.get(SETTING_KEYS.businessHours);
    if (rawBH) {
      const parsed = JSON.parse(rawBH);
      if (parsed?.timezone) tz = parsed.timezone;
    }
  } catch {
    /* setting ausente/malformado → cae al env */
  }
  const night = isNightTime(now, tz);

  // Cap diario global — el follow-up es un toque fino, no una campaña.
  const sentToday =
    (
      await db.first<{ n: number }>(
        "SELECT COUNT(*) as n FROM followup_sends WHERE sent_at > ?",
        [now - WA_WINDOW_MS],
      )
    )?.n ?? 0;
  if (sentToday >= dailyCap) return { sent: 0, skipped: 0, errors: 0 };

  const msgs = new MessagesRepo(db);
  const convs = new ConversationsRepo(db);
  const llm = await workModel(env, "fast", "followups");

  let sent = 0;
  let skipped = 0;
  let errors = 0;

  // Entrega UN follow-up: claim atómico por episodio + gate de intención (SKIP) +
  // envío por el adapter del canal. Lo usan los dos pases (agendado y por ventana).
  async function deliverOne(cand: FollowupCandidate): Promise<void> {
    // Claim ANTES de enviar (atómico, por EPISODIO): INSERT si nunca se le hizo
    // follow-up; si ya existe, solo re-clama cuando el cliente escribió DESPUÉS
    // del último (last_user_at > sent_at) — nuevo episodio. Si no (mismo episodio
    // o tick concurrente ya lo tomó), changes=0 y saltamos: imposible duplicar.
    const claim = await db.run(
      `INSERT INTO followup_sends (conversation_id, reason, sent_at) VALUES (?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET reason = excluded.reason, sent_at = excluded.sent_at
       WHERE followup_sends.sent_at < ?`,
      [cand.id, cand.reason, now, cand.last_user_at],
    );
    if ((claim.meta.changes ?? 0) === 0) {
      skipped++;
      return;
    }

    try {
      const history = await msgs.lastN(cand.id, 6);
      const transcript = history
        .map((m) => `${m.role === "user" ? "Cliente" : "Tú"}: ${m.content.slice(0, 300)}`)
        .join("\n");

      const result = await llm.generate({
        prompt: `Eres ${botName}, el asistente de ${env.BUSINESS_NAME}. Escribes UN mensaje de seguimiento por WhatsApp, en primera persona.

${brandVoice ? `TU VOZ (síguela al pie de la letra):\n${brandVoice}\n` : tone ? `Tu tono es ${tone}.\n` : ""}
REGLA DE ORO: escribe como UNA PERSONA por WhatsApp, MUY corto — UNA sola frase (máximo dos frases cortas). NADA de párrafos ni de 3 o más líneas: un mensaje largo se ve robótico. Cálido, al grano y nunca pushy.

Este cliente mostró interés y luego dejó de responder. ${REASON_HINT[cand.reason]}
${cand.display_name ? `Se llama ${cand.display_name}.` : ""}
${bizContext ? `\nSobre el negocio (para que suenes tú, NO lo copies literal):\n${bizContext}\n` : ""}
Últimos mensajes:
${transcript}

PRIMERO evalúa si vale la pena reescribir. Responde ÚNICAMENTE con la palabra SKIP (en mayúsculas, sola, sin nada más) si se cumple CUALQUIERA de estas:
- El cliente ya dijo claramente que NO le interesa, que no quiere, que ya no, o pidió que no le escriban.
- La conversación ya quedó cerrada o resuelta y no hay nada real que retomar (ya se despidió, ya agendó, ya compró, o fue solo un saludo/"gracias" sin interés real).
- Volver a escribirle se sentiría molesto o fuera de lugar.
Si NO aplica ninguna (sí hay un interés abierto que vale un toque amable), entonces escribe UN solo mensaje de seguimiento CORTÍSIMO (una frase, máximo dos frases muy cortas — JAMÁS un párrafo ni 3+ líneas), en el mismo idioma en que te escribió el cliente: retoma con naturalidad lo último que hablaron y pregúntale, al grano, si le quedó alguna duda o si le ayudas a avanzar. NO inventes precios, ofertas ni datos que no estén arriba. NO repitas links que ya le mandaste salvo que sea natural. Responde SOLO con el mensaje (o con SKIP), sin comillas ni explicación.`,
      });

      const text = result.text.trim();
      if (!text) throw new Error("empty followup text");

      // Gate de intención (Parte 1): el modelo juzgó, leyendo la conversación,
      // que el cliente ya declinó / no quiere / la charla quedó cerrada → NO
      // escribimos. El claim en followup_sends YA quedó puesto arriba, así que
      // esta conversación no se vuelve a evaluar cada 15 min (cero costo repetido).
      if (/^skip\b/i.test(text)) {
        await db.run("UPDATE followup_sends SET reason = ? WHERE conversation_id = ?", [
          "skipped-declined",
          cand.id,
        ]);
        console.log(`[followup] skip (cliente declinó / conversación cerrada): ${cand.id}`);
        skipped++;
        return;
      }

      // llm.modelId DESPUÉS de generar: si hubo failover, el costo es del otro.
      await msgs.append(cand.id, "assistant", text, { modelUsed: llm.modelId });
      await convs.touchLastMessage(cand.id, now);

      const adapter = pickAdapter(cand.channel as ChannelId);
      await adapter.sendReply(
        {
          channel: cand.channel as ChannelId,
          channelUserId: cand.channel_user_id,
          chunks: [text],
          interChunkDelayMs: 0,
        },
        env,
      );
      sent++;

      // Aviso al dueño SOLO en leads calientes (venta abierta detectada): que
      // sepa que el bot está re-enganchando una venta y pueda entrarle a cerrar.
      // Los toques "active"/"keyword"/"scheduled" no avisan para no hacer ruido.
      if (cand.reason === "hot") {
        await notifyOwner(env, {
          reason: "Cazador de ventas · venta caliente re-enganchada",
          summary: `Le escribí a ${cand.display_name ?? "un cliente"} por ${cand.channel}: tenía una venta abierta y se había enfriado.\n\nMi mensaje:\n"${text}"`,
          ticketId: `hunter:${cand.id}`,
        }).catch((e) => console.error("[followup] notifyOwner failed:", e));
      }
    } catch (e) {
      // El claim se queda (no reintentamos a este cliente): mejor un follow-up
      // perdido que un cliente recibiendo dos toques por errores transitorios.
      errors++;
      console.error(`[followup] failed for ${cand.id}:`, e);
    }
  }

  // ── PASE 1 · Seguimientos AGENDADOS (hora pedida por el cliente, Parte 2) ──
  // Disparan cuando llega scheduled_at, SIN esperar el default de 3h. La fila se
  // borra al procesarla (una vez). Respeta pausa/ticket y la ventana de 24h.
  const dueCap = Math.min(limit, dailyCap - sentToday);
  if (dueCap > 0) {
    const due = await db.all<{
      id: string;
      channel: string;
      channel_user_id: string;
      display_name: string | null;
      last_user_at: number | null;
    }>(
      `SELECT c.id, c.channel, c.channel_user_id, c.display_name,
         (SELECT MAX(created_at) FROM messages m WHERE m.conversation_id = c.id AND m.role = 'user') AS last_user_at
       FROM followup_schedule s
       JOIN conversations c ON c.id = s.conversation_id
       WHERE s.scheduled_at <= ?
         AND c.channel NOT IN ('instagram', 'test')
         AND c.open_ticket_id IS NULL
         AND (c.paused_until IS NULL OR c.paused_until < ?)
       ORDER BY s.scheduled_at ASC
       LIMIT ?`,
      [now, now, dueCap],
    );
    for (const row of due) {
      if (sentToday + sent >= dailyCap) break;
      // Procesado: se borra la fila (una sola vez, pase lo que pase con el envío).
      await db.run("DELETE FROM followup_schedule WHERE conversation_id = ?", [row.id]);
      const lastUserAt = row.last_user_at ?? now;
      // Si la ventana de 24h ya cerró (canal con ventana), no se puede texto libre
      // → lo tomará el no-shows (plantilla). No se envía aquí.
      if (WINDOWED.has(row.channel) && now - lastUserAt >= WA_WINDOW_MS) {
        skipped++;
        continue;
      }
      await deliverOne({
        id: row.id,
        channel: row.channel,
        channel_user_id: row.channel_user_id,
        display_name: row.display_name,
        reason: "scheduled",
        last_user_at: lastUserAt,
      });
    }
  }

  // ── PASE 2 · Seguimientos por VENTANA (3-20h, lo de siempre) ──
  // Respeta el horario diurno: de noche NO escribe automáticamente (nadie pidió
  // esta hora) — espera a la mañana. No reclama ni toca a los candidatos, así
  // siguen elegibles para el primer tick diurno. Los agendados (PASE 1) ya se
  // enviaron arriba sin este filtro, porque el cliente autorizó esa hora.
  const windowCap = dailyCap - sentToday - sent;
  if (!night && windowCap > 0) {
    const candidates = await pickFollowupCandidates(env, now, Math.min(limit, windowCap));
    for (const cand of candidates) {
      if (sentToday + sent >= dailyCap) break;
      await deliverOne(cand);
    }
  }

  if (sent > 0) console.log(`[followup] sent=${sent} skipped=${skipped} errors=${errors}`);
  return { sent, skipped, errors };
}
