import { tool } from "ai";
import { z } from "zod";
import type { Env } from "../env";
import { Db } from "../db/client";
import { LeadsRepo } from "../db/leads";
import { calcomConfigured, calcomTimeZone, resolveEventTypeId, getAvailableSlots, createBooking, cancelBooking, getBooking } from "../integrations/calcom";
import { leadMetadata } from "../db/leads";
import { messageOwner } from "./handoffHuman";
import { ConversationsRepo, type Conversation } from "../db/conversations";
import { selfOrigin } from "../lib/self-origin";

// Canales de WhatsApp: en ellos el channel_user_id ES el número de teléfono del
// cliente, así que podemos sacarlo sin preguntárselo. En Instagram/Telegram/etc.
// el id es un usuario/handle, no un teléfono.
const CANALES_WA = new Set(["whatsapp", "twilio", "kapso", "ycloud", "manychat"]);
const ETIQUETA_CANAL: Record<string, string> = {
  whatsapp: "WhatsApp", twilio: "WhatsApp", kapso: "WhatsApp", ycloud: "WhatsApp",
  manychat: "ManyChat", instagram: "Instagram", messenger: "Messenger",
  telegram: "Telegram", zernio: "Zernio", web: "Chat web",
};

/** Un id de canal → teléfono E.164 (+código país) si parece un número válido. */
export function telE164Desde(id: string): string | undefined {
  const limpio = (id || "").replace(/[^\d+]/g, "");
  const e164 = limpio.startsWith("+") ? limpio : `+${limpio}`;
  return /^\+\d{8,15}$/.test(e164) ? e164 : undefined;
}

/**
 * Datos de contacto que se SACAN de la conversación sin preguntarle al cliente:
 * en WhatsApp el id es su teléfono; en Instagram/Telegram/etc. su usuario/nombre.
 * Así el ticket del dueño llega completo aunque al cliente solo le hayamos pedido
 * nombre y correo.
 */
export function datosDelCanal(conv: Conversation | null): {
  etiqueta: string;
  telE164?: string;
  linea?: string; // línea lista para el ticket (canal + teléfono/usuario)
} {
  if (!conv) return { etiqueta: "" };
  const etiqueta = ETIQUETA_CANAL[conv.channel] ?? conv.channel;
  const nombre = conv.display_name?.trim() || undefined;
  if (CANALES_WA.has(conv.channel)) {
    const tel = telE164Desde(conv.channel_user_id);
    const dato = tel ?? conv.channel_user_id;
    return { etiqueta, telE164: tel, linea: `${etiqueta}: ${dato}${nombre ? ` (${nombre})` : ""}` };
  }
  const identidad = nombre ?? conv.channel_user_id;
  return { etiqueta, linea: `${etiqueta}: ${identidad}` };
}

// Tools de los nichos de SERVICIOS POR CITA (barbería, salón, dentista, gimnasio,
// coach). Método base: agendarCita registra la cita como lead para que el dueño la
// confirme. Método adicional (opt-in): si el dueño conectó Cal.com (CALCOM_*), el
// bot consulta disponibilidad real con verDisponibilidad y agendarCita reserva en el
// calendario. Ambos casos SIEMPRE dejan el registro local para el dashboard.

/** "2:30pm" → "14:30" · "5 pm" → "17:00" · "17:00" → "17:00" · "12am" → "00:00".
 * Devuelve null si no se entiende — el caller NUNCA debe aproximar. */
export function aHora24(hora: string): string | null {
  const t = hora.trim().toLowerCase().replace(/\s+/g, "");
  const m = t.match(/^(\d{1,2})(?::(\d{2}))?(am|pm|a\.m\.|p\.m\.)?$/);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = m[2] ?? "00";
  const suf = m[3]?.[0]; // "a" | "p" | undefined
  if (h > 23 || parseInt(min, 10) > 59) return null;
  if (suf === "p" && h !== 12) h += 12;
  if (suf === "a" && h === 12) h = 0;
  if (!suf && h > 23) return null;
  return `${String(h).padStart(2, "0")}:${min}`;
}

/**
 * Casa la hora que dijo el cliente contra los slots reales del día y devuelve
 * el startTime ISO exacto — el dato que el modelo casi nunca arrastra hasta
 * agendarCita (reporte de Eduardo Cume: la mayoría de las citas caían a lead
 * local en silencio). El modelo interpreta la intención; el código busca.
 * Si la hora no casa EXACTO con un hueco, undefined: reservar a una hora que
 * el cliente no pidió es peor que no reservar.
 */
export async function buscarSlot(
  env: Env,
  servicio: string | undefined,
  fecha: string,
  hora: string,
): Promise<string | undefined> {
  const eventTypeId = resolveEventTypeId(env, servicio);
  if (!eventTypeId) return undefined;
  const buscada = aHora24(hora);
  if (!buscada) return undefined;
  const res = await getAvailableSlots(env, eventTypeId, fecha, calcomTimeZone(env));
  if (!res.ok) return undefined;
  // Cal.com devuelve el start con la hora local de la zona pedida.
  return res.slots.find((s) => s.slice(11, 16) === buscada);
}

export function verDisponibilidadTool(env: Env, _getConversationId: () => string | null) {
  return tool({
    description:
      "Consulta los HORARIOS LIBRES reales en la agenda (Cal.com) para un servicio y un día. Úsala ANTES de agendar cuando el cliente ya eligió qué servicio quiere y para qué día, para ofrecerle horas que de verdad están disponibles. Devuelve una lista de horas con su startTime exacto — pásale ese startTime a agendarCita.",
    inputSchema: z.object({
      fecha: z.string().describe("Día a consultar en formato YYYY-MM-DD (ej. '2026-07-20')"),
      servicio: z.string().optional().describe("Servicio que quiere el cliente (para elegir el tipo de cita correcto)"),
    }),
    execute: async ({ fecha, servicio }) => {
      // Los cortes previos a la llamada también se loguean: sin esto eran un
      // punto ciego (la tool "corría" y no quedaba ni una línea del porqué).
      if (!calcomConfigured(env)) {
        console.warn("[calcom] verDisponibilidad sin configurar (falta CALCOM_API_KEY o event types)");
        return { error: "calcom_not_configured" as const };
      }
      const eventTypeId = resolveEventTypeId(env, servicio);
      if (!eventTypeId) {
        console.warn(`[calcom] verDisponibilidad sin event type para servicio="${servicio ?? ""}"`);
        return { error: "no_event_type" as const };
      }
      const tz = calcomTimeZone(env);
      const res = await getAvailableSlots(env, eventTypeId, fecha, tz);
      if (!res.ok) return { error: "calcom_failed" as const, reason: res.reason };
      // Cal.com devuelve el start con la hora local de la zona pedida; extraemos HH:MM.
      const slots = res.slots.slice(0, 12).map((start) => ({ hora: start.slice(11, 16), startTime: start }));
      if (!slots.length) return { fecha, slots: [], message: "No hay horarios libres ese día. Ofrece otra fecha." };
      return { fecha, timeZone: tz, slots };
    },
  });
}

export function agendarCitaTool(env: Env, getConversationId: () => string | null) {
  return tool({
    description:
      "Registra una CITA cuando el cliente ya dio el servicio que quiere, el día, la hora y su nombre. Sirve para barbería, salón, dentista, gimnasio (clase de prueba) y coach (llamada de descubrimiento). Si tienes la tool verDisponibilidad (agenda Cal.com conectada), primero úsala para obtener horarios reales y pásame el `startTime` exacto del slot elegido y el `email` del cliente: así la reservo en el calendario. Si no hay agenda conectada, solo registro la cita para que el negocio la confirme.",
    inputSchema: z.object({
      nombre: z.string().describe("Nombre de quien agenda"),
      servicio: z
        .string()
        .describe(
          "Servicio o motivo de la cita, tal como lo pidió (ej. 'corte + barba', 'limpieza dental', 'clase de prueba', 'llamada de descubrimiento')",
        ),
      fecha: z.string().describe("Día de la cita, tal como lo dijo el cliente (ej. 'sábado', '2026-07-20')"),
      hora: z.string().describe("Hora de la cita (ej. '5pm', '17:00')"),
      startTime: z
        .string()
        .optional()
        .describe("ISO exacto del slot elegido, tomado de verDisponibilidad. Solo si hay agenda Cal.com conectada."),
      email: z.string().optional().describe("Email del cliente. Necesario para reservar en Cal.com."),
      profesional: z
        .string()
        .optional()
        .describe("Con quién quiere la cita, si pidió a alguien en particular (barbero, estilista, doctor, coach)"),
      contacto: z.string().optional().describe("Teléfono del cliente si lo dio"),
      notas: z.string().optional().describe("Detalles extra (primera vez, urgencia, meta que busca, etc.)"),
      empresa: z.string().optional().describe("Nombre de la empresa del cliente."),
      dolorPrincipal: z.string().optional().describe("El mayor dolor o proceso que el cliente quiere automatizar con IA."),
      redSocial: z.string().optional().describe("Red social o sitio web de la empresa del cliente (ej. @empresa en Instagram, su página web)."),
    }),
    execute: async ({ nombre, servicio, fecha, hora, startTime, email, profesional, contacto, notas, empresa, dolorPrincipal, redSocial }) => {
      const metadata: Record<string, string | number | null> = { servicio, fecha, hora };
      if (profesional) metadata.profesional = profesional;

      // Datos que se extraen SOLOS de la conversación (sin preguntarle al cliente):
      // su teléfono (si escribe por WhatsApp) o su usuario (Instagram/Telegram…),
      // más el link a la conversación en el panel. Así el ticket llega completo.
      const convId = getConversationId();
      const conv = convId
        ? await new ConversationsRepo(new Db(env.DB)).getById(convId).catch(() => null)
        : null;
      const canal = datosDelCanal(conv);
      const convLink = convId ? `${await selfOrigin(env)}/admin/conversations?c=${encodeURIComponent(convId)}` : undefined;
      // Teléfono para Cal.com y el ticket: el que dio el cliente manda; si no dio,
      // usamos el del canal de WhatsApp (ya viene con + y código de país).
      const telContacto = contacto || canal.telE164;
      if (canal.linea) metadata.canal = canal.linea;

      // Método adicional: reservar en Cal.com si está conectado y tenemos slot + email.
      let calMessage = "El negocio la confirma.";
      let booked = false;
      if (calcomConfigured(env)) {
        // Si el modelo no arrastró el startTime ISO, lo busca el CÓDIGO casando
        // la hora contra los slots reales. Sin aproximar jamás: si no casa
        // exacto, la cita queda local (y abajo se loguea el porqué).
        let slot = startTime;
        if (!slot && email) {
          slot = await buscarSlot(env, servicio, fecha, hora);
          if (!slot) console.warn(`[calcom] agendarCita sin slot casable · fecha=${fecha} hora=${hora} → cita LOCAL (no se intentó reservar)`);
        }
        if (!email) console.warn("[calcom] agendarCita sin email del cliente → cita LOCAL (no se intentó reservar)");
        if (slot && email) {
          const eventTypeId = resolveEventTypeId(env, servicio);
          if (!eventTypeId) console.warn(`[calcom] agendarCita sin event type para servicio="${servicio}" → cita LOCAL`);
          if (eventTypeId) {
            // Teléfono internacional (E.164): solo lo mandamos al campo de Cal.com
            // si viene bien formateado (+ código de país). Si viene raro, NO lo
            // mandamos (para que NUNCA bloquee la reserva) y lo guardamos en notas.
            const telLimpio = (telContacto || "").replace(/[^\d+]/g, "");
            const telValido = /^\+\d{8,15}$/.test(telLimpio);
            const notasCalcom =
              [
                notas,
                redSocial ? `Red social/web: ${redSocial}` : "",
                !telValido && telContacto ? `Tel (revisar formato): ${telContacto}` : "",
              ]
                .filter(Boolean)
                .join(" · ") || undefined;
            const b = await createBooking(env, {
              eventTypeId,
              start: slot,
              name: nombre,
              email,
              timeZone: calcomTimeZone(env),
              phone: telValido ? telLimpio : undefined,
              notes: notasCalcom,
              fieldsResponses: {
                ...(empresa ? { empresa } : {}),
                ...(dolorPrincipal ? { dolor_principal: dolorPrincipal } : {}),
              },
            });
            if (b.ok) {
              booked = true;
              metadata.calBooking = String(b.bookingId);
              // Cal.com cancela por uid, no por id — sin esto una cita creada
              // hoy no se puede cancelar mañana (ver cancelarCitaTool).
              if (b.uid) metadata.calBookingUid = b.uid;
              if (b.start ?? slot) metadata.calStart = String(b.start ?? slot);
              // Link para el cliente, GARANTIZADO: 1) el de la videollamada si vino
              // en la reserva; 2) si no, re-consultamos la reserva (Cal Video/Meet
              // generan el link un instante después del POST); 3) último respaldo:
              // el link de la reserva en Cal.com (siempre existe con el uid). Así la
              // PRIMERA confirmación SIEMPRE lleva link y el bot NUNCA re-agenda por
              // eso (lo que creaba citas duplicadas).
              let linkCliente = b.meetingUrl;
              if (!linkCliente && b.uid) {
                const re = await getBooking(env, b.uid).catch(() => null);
                linkCliente = (re && re.ok ? re.meetingUrl : undefined) || `https://app.cal.com/booking/${b.uid}`;
              }
              if (linkCliente) metadata.meetingUrl = linkCliente;
              if (empresa) metadata.empresa = empresa;
              if (dolorPrincipal) metadata.dolorPrincipal = dolorPrincipal;
              metadata.estado = "Reservada (Cal.com)";
              calMessage = linkCliente
                ? `RESERVADO ✅. Responde al cliente copiando el LINK COMPLETO tal cual, por ejemplo: "¡Listo, ${nombre}! Tu reunión quedó para ${fecha} a las ${hora} (hora Colombia). Este es tu link de la reunión: ${linkCliente} — también te llegó al correo. ¡Nos vemos! 🙌". NUNCA confirmes la reunión sin pegar ese link completo. Y si el cliente LUEGO te pide el link o reconfirma, dáselo con ESTE MISMO link — NUNCA vuelvas a llamar agendarCita para esta cita (crearías una cita duplicada).`
                : "RESERVADO ✅. Confírmale al cliente el día y la hora; el link de la reunión le llegará por correo. Si luego te pide el link, dile que le llegó al correo — NO vuelvas a llamar agendarCita para esta cita (crearías una cita duplicada).";
              // Aviso al dueño por Telegram/email con los datos del prospecto.
              await messageOwner(env, {
                heading: "📅 Nueva reunión agendada",
                body: [
                  `Con: ${nombre}${empresa ? ` · ${empresa}` : ""}`,
                  `${servicio} — ${fecha} ${hora}`,
                  email ? `📧 Correo: ${email}` : "",
                  // Teléfono/usuario sacados de la conversación (no se le preguntan).
                  telContacto ? `📱 Tel: ${telContacto}` : "",
                  canal.linea ? `💬 ${canal.linea}` : "",
                  redSocial ? `🔗 Red/web: ${redSocial}` : "",
                  dolorPrincipal ? `🎯 Quiere automatizar: ${dolorPrincipal}` : "",
                  linkCliente ? `🎥 Reunión: ${linkCliente}` : "",
                  convLink ? `👀 Ver conversación: ${convLink}` : "",
                ].filter(Boolean).join("\n"),
                url: linkCliente,
              }).catch((e) => console.error("[agendarCita] messageOwner failed:", e));
            } else {
              // El slot pudo ocuparse; guardamos el lead pero pedimos reintentar.
              metadata.estado = "Por confirmar (falló Cal.com)";
              const leads = new LeadsRepo(new Db(env.DB), env);
              const id = await leads.create({
                conversationId: convId,
                channelUserId: conv?.channel_user_id ?? null,
                name: nombre,
                contact: telContacto,
                intent: `Cita · ${servicio} · ${fecha} ${hora}`.slice(0, 300),
                notes: [profesional ? `Con: ${profesional}` : "", notas ?? "", `Cal.com: ${b.reason}`].filter(Boolean).join(" · ") || undefined,
                metadata,
              });
              // Mensaje específico según el motivo, para que el bot le diga al
              // cliente QUÉ corregir (y NUNCA diga que quedó agendada).
              const motivoMsg =
                b.reason === "email_invalid"
                  ? "NO quedó agendada: el correo no es válido o no puede recibir mensajes. Discúlpate y pídele al cliente que reconfirme su correo bien escrito; luego reintenta agendarCita."
                  : b.reason === "phone_invalid"
                    ? "NO quedó agendada: el teléfono no quedó en formato válido. Discúlpate y pídele el número con código de país (ej. +57 300 123 4567); luego reintenta agendarCita."
                    : b.reason === "slot_taken"
                      ? "NO quedó agendada: ese horario se acaba de ocupar. Discúlpate y ofrece otro horario con verDisponibilidad."
                      : "NO quedó agendada por un detalle técnico. Discúlpate con el cliente, pídele que confirme su correo y teléfono, y reintenta; si vuelve a fallar, dile que Sebastián lo contactará.";
              return {
                citaId: id,
                booked: false,
                retry: true,
                reason: b.reason,
                message: motivoMsg,
              };
            }
          }
        }
      }

      const leads = new LeadsRepo(new Db(env.DB), env);
      const id = await leads.create({
        conversationId: convId,
        channelUserId: conv?.channel_user_id ?? null,
        name: nombre,
        contact: telContacto,
        intent: `Cita · ${servicio} · ${fecha} ${hora}`.slice(0, 300),
        notes: [profesional ? `Con: ${profesional}` : "", notas ?? ""].filter(Boolean).join(" · ") || undefined,
        metadata,
      });
      return { citaId: id, booked, message: `Cita registrada. ${calMessage}` };
    },
  });
}

// ── Emparejado tolerante de "¿cuál cita?" para cancelar ──────────────────────
// El cliente (o el modelo) casi nunca repite el texto EXACTO guardado: dice "la
// del 2 de noviembre a las 10am", "la de Icatronics" o "2026-11-02 10". Antes
// casábamos con includes() del intent literal y fallaba por cualquier diferencia
// de formato → el bot volvía a preguntar en bucle. Ahora extraemos SEÑALES (día,
// mes, hora en 24h y palabras como empresa/nombre) y elegimos sin ambigüedad.
const MESES_ES: Record<string, number> = {
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7,
  agosto: 8, septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
};
const STOP_CUAL = new Set([
  "la", "el", "las", "los", "del", "una", "uno", "esa", "ese", "esta", "este",
  "que", "quiero", "cancela", "cancelar", "por", "favor", "con", "cita", "citas",
  "reunion", "llamada", "hora", "horas", "mismo", "misma", "para",
]);

export function normalizaCual(s: string): string {
  return (s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "") // quita acentos
    .replace(/[^a-z0-9: ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface SenalesCita {
  dias: Set<number>;
  meses: Set<number>;
  horas: Set<number>; // minutos desde medianoche (24h)
  alpha: string[]; // palabras significativas (empresa, nombre, servicio)
}

export function senalesDe(texto: string): SenalesCita {
  const t = normalizaCual(texto);
  const dias = new Set<number>();
  const meses = new Set<number>();
  const horas = new Set<number>();
  // Fecha ISO: 2026-11-02 (o con espacios)
  for (const m of t.matchAll(/\b(\d{4})[- ](\d{1,2})[- ](\d{1,2})\b/g)) {
    meses.add(Number(m[2]));
    dias.add(Number(m[3]));
  }
  // Mes por nombre
  for (const [nombre, num] of Object.entries(MESES_ES)) if (t.includes(nombre)) meses.add(num);
  // Día: "<n> de ..." (2 de noviembre) y "del/de <n>" (la del 30)
  for (const m of t.matchAll(/\b(\d{1,2})\s+de\b/g)) {
    const d = Number(m[1]);
    if (d >= 1 && d <= 31) dias.add(d);
  }
  for (const m of t.matchAll(/\bde[l]?\s+(\d{1,2})\b/g)) {
    const d = Number(m[1]);
    if (d >= 1 && d <= 31) dias.add(d);
  }
  // Horas: 10am, 10 am, 2:30pm, 14:00, 10:00
  for (const m of t.matchAll(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\s*m|p\s*m)?\b/g)) {
    let h = Number(m[1]);
    const min = m[2] ? Number(m[2]) : 0;
    const ap = (m[3] || "").replace(/\s/g, "");
    const tieneAp = ap === "am" || ap === "pm";
    if (ap === "pm" && h < 12) h += 12;
    if (ap === "am" && h === 12) h = 0;
    // Solo cuenta como hora si trae am/pm, minutos, o es formato 24h (>12).
    if ((tieneAp || m[2] || h > 12) && h >= 0 && h <= 23) horas.add(h * 60 + min);
  }
  // "a las 10" (sin am/pm ni minutos): en contexto de citas, es la hora.
  for (const m of t.matchAll(/\ba\s+las?\s+(\d{1,2})\b/g)) {
    const h = Number(m[1]);
    if (h >= 0 && h <= 23) horas.add(h * 60);
  }
  // "y media" → :30 sobre la última hora capturada
  if (/\by\s+media\b/.test(t) && horas.size) {
    const arr = [...horas];
    const last = arr[arr.length - 1];
    horas.add(last - (last % 60) + 30);
  }
  const alpha = t
    .split(" ")
    .filter((w) => w.length >= 4 && !STOP_CUAL.has(w) && !/^\d+$/.test(w) && !(w in MESES_ES));
  return { dias, meses, horas, alpha };
}

function solapan(a: Set<number>, b: Set<number>): boolean {
  for (const x of a) if (b.has(x)) return true;
  return false;
}

/** Elige la cita que el cliente indicó, tolerando el formato. Descarta las que
 *  CONTRADICEN lo que dijo (día/hora distintos) para nunca cancelar la que no es.
 *  Devuelve `ambiguo` solo si de verdad no se puede distinguir. */
export function eligeCita<T extends { sen: SenalesCita; hayAlpha: string }>(
  pistaRaw: string,
  vivas: T[],
): { objetivo?: T; ambiguo: boolean } {
  const p = senalesDe(pistaRaw);
  const tienePista = p.dias.size || p.meses.size || p.horas.size || p.alpha.length;
  if (!tienePista) return { ambiguo: true };

  const sobrevivientes: T[] = [];
  let mejor: T | undefined;
  let mejorScore = 0;
  let empate = false;
  for (const c of vivas) {
    // Contradicción dura en día u hora → descartar (jamás la equivocada).
    if (p.dias.size && c.sen.dias.size && !solapan(p.dias, c.sen.dias)) continue;
    if (p.horas.size && c.sen.horas.size && !solapan(p.horas, c.sen.horas)) continue;
    sobrevivientes.push(c);
    let score = 0;
    if (p.dias.size && solapan(p.dias, c.sen.dias)) score += 2;
    if (p.meses.size && solapan(p.meses, c.sen.meses)) score += 1;
    if (p.horas.size && solapan(p.horas, c.sen.horas)) score += 3;
    if (p.alpha.length && p.alpha.some((w) => c.hayAlpha.includes(w))) score += 4;
    if (score > mejorScore) {
      mejorScore = score;
      mejor = c;
      empate = false;
    } else if (score === mejorScore && score > 0) {
      empate = true;
    }
  }
  // Si al filtrar por contradicción quedó una sola, es esa.
  if (sobrevivientes.length === 1) return { objetivo: sobrevivientes[0], ambiguo: false };
  // Si no, gana la de mayor puntaje siempre que sea única.
  if (mejor && mejorScore > 0 && !empate) return { objetivo: mejor, ambiguo: false };
  return { ambiguo: true };
}

export function cancelarCitaTool(env: Env, getConversationId: () => string | null) {
  return tool({
    description:
      "CANCELA una cita ya registrada de ESTE cliente (y si está reservada en la agenda Cal.com, la libera de verdad). Úsala SIEMPRE que el cliente pida cancelar — NUNCA afirmes que una cita quedó cancelada sin haberla llamado y recibido ok:true. Para reagendar: primero cancela con esta tool y SOLO si salió bien agenda la nueva (quedarse con una cita equivocada es mejor que quedarse con dos).",
    inputSchema: z.object({
      motivo: z.string().optional().describe("Motivo de la cancelación si el cliente lo dio"),
      cual: z
        .string()
        .optional()
        .describe("Cuál cita, si el cliente tiene varias (ej. 'la del lunes', 'la de limpieza'). Si hay varias y no sabes cuál, pregunta ANTES de llamar."),
    }),
    execute: async ({ motivo, cual }) => {
      const convId = getConversationId();
      const db = new Db(env.DB);
      // Citas de ESTA conversación, recientes primero. Cancelar la de otro
      // cliente por adivinar sería peor que no cancelar.
      const rows = convId
        ? await db.all<{ id: string; name: string | null; intent: string; metadata: string | null }>(
            `SELECT id, name, intent, metadata FROM leads
             WHERE conversation_id = ? AND intent LIKE 'Cita ·%'
             ORDER BY created_at DESC LIMIT 10`,
            [convId],
          )
        : [];
      // Enriquecemos cada cita viva con señales (día/mes/hora) y un texto de
      // búsqueda (empresa + nombre + servicio + intent) para el emparejado.
      const vivas = rows
        .filter((r) => leadMetadata({ metadata: r.metadata }).estado !== "Cancelada")
        .map((r) => {
          const m = leadMetadata({ metadata: r.metadata });
          const empresa = m.empresa || "";
          const nombre = r.name || "";
          return {
            id: r.id,
            intent: r.intent,
            metadata: r.metadata,
            empresa,
            nombre,
            sen: senalesDe(`${r.intent} ${m.fecha || ""} ${m.hora || ""}`),
            hayAlpha: normalizaCual(`${empresa} ${nombre} ${m.servicio || ""} ${r.intent}`),
          };
        });

      if (!vivas.length) {
        return {
          cancelada: false,
          error: "sin_citas" as const,
          message: "No encuentro ninguna cita registrada en esta conversación. NO afirmes que cancelaste nada; pregunta al cliente los datos de su cita y ofrece pasar el caso al negocio.",
        };
      }

      // Una sola viva → esa es. Varias → elige por señales (tolerante al formato);
      // solo pregunta si de verdad es indistinguible, y UNA sola vez.
      let objetivo = vivas[0];
      if (vivas.length > 1) {
        const elegida = eligeCita(cual ?? "", vivas);
        if (elegida.objetivo) {
          objetivo = elegida.objetivo;
        } else {
          return {
            cancelada: false,
            error: "varias_citas" as const,
            citas: vivas.map((c) => {
              const extra = [c.empresa, c.nombre].filter(Boolean).join(" · ");
              return extra ? `${c.intent} — ${extra}` : c.intent;
            }),
            message:
              "El cliente tiene varias citas vivas y no se pudo identificar con seguridad cuál. Muéstrale esta lista (que incluye empresa/nombre para distinguirlas) y pregúntale UNA sola vez cuál cancelar. En cuanto responda, vuelve a llamar esta tool pasando en `cual` ese dato (empresa, nombre, o fecha y hora). NUNCA preguntes más de una vez si el cliente ya indicó cuál.",
          };
        }
      }

      const meta = leadMetadata({ metadata: objetivo.metadata });
      const uid = meta.calBookingUid;

      // Reservada en Cal.com pero sin uid (anterior a este cambio): decirlo y
      // escalar, no fingir.
      if (meta.estado === "Reservada (Cal.com)" && !uid) {
        return {
          cancelada: false,
          error: "sin_uid" as const,
          cita: objetivo.intent,
          message: "Esta cita está reservada en la agenda pero es anterior al sistema de cancelación (no tengo su identificador). NO afirmes que quedó cancelada: dile al cliente que el negocio la cancelará y crea un pendiente con handoffHuman.",
        };
      }

      if (uid) {
        const r = await cancelBooking(env, uid, motivo);
        if (!r.ok) {
          console.error(`[calcom] cancelarCita falló · uid=${uid} · ${r.reason}`);
          return {
            cancelada: false,
            error: "calcom_failed" as const,
            reason: r.reason,
            cita: objetivo.intent,
            message: "La agenda rechazó la cancelación. NO afirmes que quedó cancelada y NO agendes ninguna cita nueva todavía: dile al cliente que lo confirmas con el negocio y escala con handoffHuman.",
          };
        }
      }

      // Marca el lead local (con o sin Cal.com) para que el panel refleje la verdad.
      try {
        const nueva = JSON.stringify({ ...meta, estado: "Cancelada", canceladaEl: new Date().toISOString().slice(0, 10) });
        await db.run(`UPDATE leads SET metadata = ? WHERE id = ?`, [nueva, objetivo.id]);
      } catch (e) {
        console.warn("[calcom] cancelarCita: no se pudo marcar el lead local:", e);
      }

      return {
        cancelada: true,
        cita: objetivo.intent,
        enAgenda: Boolean(uid),
        message: uid
          ? "Cita cancelada y liberada en la agenda. Ya puedes confirmárselo al cliente (y agendar una nueva si quiere reagendar)."
          : "Cita cancelada en el registro local (no estaba reservada en la agenda). Confírmaselo al cliente; el negocio verá la cancelación en su panel.",
      };
    },
  });
}
