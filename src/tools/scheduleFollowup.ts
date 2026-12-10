/**
 * Tool programarSeguimiento (Cazador · Parte 2) — el cliente pide que le escriban
 * MÁS TARDE ("en una hora", "a las 8pm", "mañana") y el agente agenda ese toque.
 *
 * DOS formas de decir CUÁNDO:
 *  • minutosDesdeAhora — para horas RELATIVAS ("en 1 hora", "en 30 min"). No
 *    depende del país: un "en una hora" es el mismo instante en todo el mundo.
 *  • horaLocalCliente + zonaHorariaCliente — para horas ESPECÍFICAS ("a las 8pm").
 *    Esa hora es la del CLIENTE, así que se interpreta en SU zona (IANA). Aquí se
 *    convierte a un instante exacto de forma DETERMINISTA (sin que el modelo haga
 *    la cuenta de horas entre países). El agente debe saber/preguntar el país
 *    antes de usar esta forma (ver custom_instructions).
 *
 * Reglas de la ventana de 24h de WhatsApp (canales "windowed"):
 *  • Dentro de ~20h  → hora exacta.
 *  • "mañana" (>20h y ≤28h) → se fija en la HORA 20 (último momento seguro).
 *  • Muy lejos (>28h) → farFuture: no agenda (fuera de 24h exige plantilla → no-shows).
 * En canales sin ventana (Telegram) se respeta la hora tal cual (tope 7 días).
 */
import { tool } from "ai";
import { z } from "zod";
import type { Env } from "../env";
import { Db } from "../db/client";

const HOUR_MS = 60 * 60 * 1000;
const WINDOW_SAFE_MS = 20 * HOUR_MS; // último momento seguro dentro de la ventana de 24h
const NEAR_FUTURE_MAX_MS = 28 * HOUR_MS; // más allá = "muy lejos" → no-shows
const MAX_MS = 7 * 24 * HOUR_MS; // tope duro: 7 días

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

/** ¿Es una zona IANA válida? (Intl lanza si no.) */
function isValidTz(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Offset (ms) de una zona IANA respecto a UTC en un instante dado. */
function tzOffsetMs(tz: string, atUtcMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(new Date(atUtcMs));
  const m: Record<string, string> = {};
  for (const p of parts) m[p.type] = p.value;
  const h = m.hour === "24" ? "00" : m.hour;
  const asUtc = Date.UTC(+m.year, +m.month - 1, +m.day, +h, +m.minute, +m.second);
  return asUtc - atUtcMs;
}

/** Convierte una hora de reloj ("AAAA-MM-DDTHH:mm" en la zona `tz`) al instante UTC. */
function wallClockToUtc(wall: string, tz: string): number {
  const cleaned = wall.trim().replace(/z$/i, "");
  const asIfUtc = Date.parse(cleaned.length <= 16 ? `${cleaned}:00Z` : `${cleaned}Z`);
  if (!Number.isFinite(asIfUtc)) return NaN;
  const offset = tzOffsetMs(tz, asIfUtc);
  return asIfUtc - offset;
}

/** Crea la tabla si no existe (bots viejos: `forjabot update` no re-corre schema.sql). */
export async function ensureFollowupScheduleTable(db: Db): Promise<void> {
  await db.run(
    `CREATE TABLE IF NOT EXISTS followup_schedule (
       conversation_id TEXT PRIMARY KEY,
       scheduled_at INTEGER NOT NULL,
       motivo TEXT,
       created_at INTEGER NOT NULL
     )`,
  );
}

export function programarSeguimientoTool(env: Env, getConversationId: () => string | null) {
  return tool({
    description:
      'Programa un SEGUIMIENTO para escribirle al cliente MÁS TARDE, cuando ÉL MISMO lo pide (ej. "escríbeme en una hora", "a las 8 de la noche", "mejor mañana"). NO la uses para responder ya mismo ni para citas/reuniones (eso es agendarCita). CÓMO decir cuándo: para horas RELATIVAS ("en 1 hora", "en 30 min") usa minutosDesdeAhora (no importa el país). Para una HORA ESPECÍFICA ("a las 8pm") usa horaLocalCliente + zonaHorariaCliente — esa hora es la del CLIENTE, así que PRIMERO debes saber de qué país/ciudad es (pregúntale si no lo sabes, no asumas). Tras agendar, confírmale al cliente con naturalidad.',
    inputSchema: z.object({
      minutosDesdeAhora: z
        .number()
        .int()
        .min(1)
        .max(7 * 24 * 60)
        .optional()
        .describe('Para horas RELATIVAS: minutos desde AHORA (ej. 60 = "en una hora").'),
      horaLocalCliente: z
        .string()
        .optional()
        .describe(
          'Para una HORA ESPECÍFICA: la hora en el RELOJ DEL CLIENTE, formato "AAAA-MM-DDTHH:mm" (ej. "2026-11-20T20:00" para las 8pm). Requiere zonaHorariaCliente.',
        ),
      zonaHorariaCliente: z
        .string()
        .optional()
        .describe(
          'Zona IANA del cliente según su país/ciudad (ej. America/Bogota, America/Mexico_City, Europe/Madrid, America/Argentina/Buenos_Aires). Obligatoria si usas horaLocalCliente.',
        ),
      motivo: z
        .string()
        .max(200)
        .optional()
        .describe("En pocas palabras, qué pidió o sobre qué es el seguimiento (para tu registro)."),
    }),
    execute: async ({ minutosDesdeAhora, horaLocalCliente, zonaHorariaCliente, motivo }) => {
      const convId = getConversationId();
      if (!convId) return { error: "no_conversation" as const };
      const db = new Db(env.DB);
      await ensureFollowupScheduleTable(db);

      const now = Date.now();

      // 1) Calcular el instante objetivo (target) según la forma que usó el agente.
      let target: number;
      if (horaLocalCliente) {
        if (!zonaHorariaCliente || !isValidTz(zonaHorariaCliente)) {
          // El agente no dio (o dio mal) la zona → que pregunte el país otra vez.
          return { error: "falta_zona" as const, note: "Pregúntale al cliente de qué país es y reintenta." };
        }
        target = wallClockToUtc(horaLocalCliente, zonaHorariaCliente);
        if (!Number.isFinite(target)) return { error: "hora_invalida" as const };
        // Si la hora ya pasó en el reloj del cliente, se asume el próximo día.
        let guard = 0;
        while (target <= now && guard++ < 7) target += 24 * HOUR_MS;
      } else if (typeof minutosDesdeAhora === "number") {
        target = now + minutosDesdeAhora * 60 * 1000;
      } else {
        return { error: "sin_hora" as const, note: "Da minutosDesdeAhora, o horaLocalCliente+zonaHorariaCliente." };
      }

      if (target > now + MAX_MS) target = now + MAX_MS; // tope duro de 7 días

      // 2) Ajustar a la ventana de 24h de WhatsApp (solo canales con ventana).
      const conv = await db.first<{ channel: string }>(
        "SELECT channel FROM conversations WHERE id = ?",
        [convId],
      );
      const windowed = WINDOWED.has(conv?.channel ?? "");
      let scheduledAt = target;
      if (windowed) {
        if (target > now + NEAR_FUTURE_MAX_MS) {
          return {
            farFuture: true as const,
            note: "Fuera de la ventana de 24h de WhatsApp — no se puede texto libre tan tarde; lo retomará el seguimiento de días (no-shows).",
          };
        }
        if (target > now + WINDOW_SAFE_MS) {
          scheduledAt = now + WINDOW_SAFE_MS; // "mañana" → hora 20
        }
      }

      await db.run(
        `INSERT INTO followup_schedule (conversation_id, scheduled_at, motivo, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           scheduled_at = excluded.scheduled_at,
           motivo = excluded.motivo,
           created_at = excluded.created_at`,
        [convId, scheduledAt, (motivo ?? "").slice(0, 200), now],
      );

      return { ok: true as const, scheduledAt };
    },
  });
}
