import type { Env } from "../../env";
import { traductor, type Traductor } from "../i18n";
import { Db } from "../../db/client";
import { NOT_TEST_CONV, NOT_TEST_REF, NOT_TEST_REF_NULLABLE } from "../../db/testFilter";
import { layout } from "./layout";
import { costOfUsage, type ModelId } from "../../pricing";
import { resolveAgentConfig, type AgentConfig } from "../../settings-loader";
import { buildTools } from "../../tools";
import { resolveProvider, modelIdFor } from "../../llm/provider";
import { handoffNotifyStatus } from "../../tools/handoffHuman";
import { connectionsSummary } from "./conexiones";
import { KbDocsRepo, FIXTURE_CHUNKS } from "../../kb/docs";
import { InsightsRepo } from "../../db/insights";
import { SuggestionsRepo } from "../../db/suggestions";
import { channelLabel } from "../../channels/labels";
import { getNiche } from "../../niches";

function esc(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!),
  );
}

/** Short relative time (ej. "hace 5 min", "hace 2 h", "hace 3 d"). */
function ago(ms: number | null | undefined, tr: Traductor): string {
  if (!ms) return "—";
  const min = Math.floor((Date.now() - ms) / 60_000);
  if (min < 1) return tr("conversations.ahora");
  if (min < 60) return tr("overview.haceMinutos").replace("{n}", String(min));
  const h = Math.floor(min / 60);
  if (h < 24) return tr("overview.haceHoras").replace("{n}", String(h));
  return tr("overview.haceDias").replace("{n}", String(Math.floor(h / 24)));
}

/** Two-letter avatar initials from a display name (or channel-id fallback). */
function initialsOf(label: string): string {
  const parts = label.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  return parts.slice(0, 2).map((w) => w[0]?.toUpperCase() ?? "").join("") || "?";
}

/** "auto" or the concrete model id the agent is pinned to. */
function agentModelLabel(env: Env, cfg: AgentConfig): string {
  if (cfg.modelOverride === "auto") return "auto";
  const provider = resolveProvider(env);
  return modelIdFor(env, provider, cfg.modelOverride === "haiku" ? "fast" : "smart");
}

// Single-letter day-of-week labels, indexed like Date#getUTCDay() (0 = domingo).
function dowLetters(tr: Traductor): string[] {
  return tr("overview.letrasDias").split(",");
}

export async function renderOverview(env: Env): Promise<string> {
  const tr = traductor(env);
  const db = new Db(env.DB);
  const niche = getNiche(env);
  const oneDay = Date.now() - 86_400_000;
  const sevenDays = Date.now() - 7 * 86_400_000;
  const thirtyDays = Date.now() - 30 * 86_400_000;

  const todayMsgs = (await db.first<{ n: number }>(
    `SELECT COUNT(*) as n FROM messages WHERE created_at > ? AND ${NOT_TEST_REF}`, [oneDay],
  ))?.n ?? 0;
  const todayConvs = (await db.first<{ n: number }>(
    `SELECT COUNT(DISTINCT conversation_id) as n FROM messages WHERE created_at > ? AND ${NOT_TEST_REF}`, [oneDay],
  ))?.n ?? 0;
  const todayLeads = (await db.first<{ n: number }>(
    `SELECT COUNT(*) as n FROM leads WHERE created_at > ? AND ${NOT_TEST_REF_NULLABLE}`, [oneDay],
  ))?.n ?? 0;

  const monthMsgs = (await db.first<{ n: number }>(
    `SELECT COUNT(*) as n FROM messages WHERE created_at > ? AND ${NOT_TEST_REF}`, [thirtyDays],
  ))?.n ?? 0;

  const tokenUsage = await db.all<{ model_used: string; input: number; output: number; cached: number }>(
    `SELECT model_used,
            SUM(COALESCE(input_tokens, 0)) as input,
            SUM(COALESCE(output_tokens, 0)) as output,
            SUM(COALESCE(cached_input_tokens, 0)) as cached
     FROM messages WHERE created_at > ? AND ${NOT_TEST_REF} GROUP BY model_used`,
    [thirtyDays],
  );
  let totalCost = 0;
  for (const row of tokenUsage) {
    if (!row.model_used) continue;
    totalCost += costOfUsage(row.model_used as ModelId, {
      input: row.input,
      output: row.output,
      cached: row.cached,
    });
  }

  const openTickets = (await db.first<{ n: number }>(
    `SELECT COUNT(*) as n FROM tickets WHERE status != 'resolved' AND ${NOT_TEST_REF}`,
  ))?.n ?? 0;

  // --- Actividad 7 días ---------------------------------------------------------
  const activityRows = await db.all<{ day: string; msgs: number }>(
    `SELECT date(created_at / 1000, 'unixepoch') as day, COUNT(*) as msgs
     FROM messages WHERE created_at > ? AND ${NOT_TEST_REF} GROUP BY day ORDER BY day ASC`,
    [sevenDays],
  );
  const activityByDay = new Map(activityRows.map((r) => [r.day, r.msgs]));
  const activityDays = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(Date.now() - (6 - i) * 86_400_000);
    const key = d.toISOString().slice(0, 10);
    return { dow: d.getUTCDay(), msgs: activityByDay.get(key) ?? 0, isToday: i === 6 };
  });
  const activityMax = Math.max(...activityDays.map((d) => d.msgs), 1);

  // --- Estado del agente ----------------------------------------------------------
  const toolNames = Object.keys(buildTools({ env, getConversationId: () => null }));
  const agentCfg = await resolveAgentConfig(env, toolNames);
  const kbDocs = await new KbDocsRepo(db).list();
  const totalKbDocs = kbDocs.length + FIXTURE_CHUNKS.length;
  const insight7d = await new InsightsRepo(db).stats(sevenDays);
  const resolvedPct7d =
    insight7d.analyzed > 0 ? Math.round((insight7d.resolvedNoHuman / insight7d.analyzed) * 100) : null;

  // --- Conversaciones recientes -----------------------------------------------------
  const recentConvs = await db.all<{
    id: string;
    display_name: string | null;
    channel_user_id: string | null;
    channel: string;
    last_message_at: number | null;
    last_msg: string | null;
  }>(
    `SELECT c.id, c.display_name, c.channel_user_id, c.channel, c.last_message_at,
       (SELECT content FROM messages WHERE conversation_id = c.id ORDER BY created_at DESC LIMIT 1) as last_msg
     FROM conversations c WHERE ${NOT_TEST_CONV} ORDER BY c.last_message_at DESC LIMIT 5`,
  );

  // --- Mejoras sugeridas -------------------------------------------------------------
  const proposedSuggestions = await new SuggestionsRepo(db).listProposed();

  // --- Primeros pasos (solo bots sin ninguna conversación aún) -----------------------
  // Home vacío = dueño perdido. Si nunca hubo un mensaje, mostramos hacia dónde ir en
  // vez de un dashboard en ceros.
  const isNewBot = recentConvs.length === 0;

  // --- Markup: actividad + estado del agente -----------------------------------------
  const dow = dowLetters(tr);
  // Área de actividad (7 días reales). SVG server-rendered con los MISMOS datos
  // (activityDays); el <script> del body anima el trazo y pinta el tooltip al
  // pasar el mouse. Cero librerías, cero datos inventados.
  const actVals = activityDays.map((d) => d.msgs);
  const actLabels = activityDays.map((d) => esc(d.isToday ? tr("comun.hoy").toUpperCase() : (dow[d.dow] ?? "")));
  const ac = (() => {
    const W = 640, H = 170, P = 16, cmax = Math.max(activityMax, 1) * 1.15;
    const X = (i: number) => P + (i * (W - 2 * P)) / Math.max(actVals.length - 1, 1);
    const Y = (v: number) => H - 26 - (v / cmax) * (H - 44);
    const line = actVals.map((v, i) => `${i ? "L" : "M"}${X(i).toFixed(1)} ${Y(v).toFixed(1)}`).join(" ");
    const area = `${line} L${X(actVals.length - 1).toFixed(1)} ${H - 26} L${P} ${H - 26} Z`;
    let grid = "";
    for (let g = 0; g < 4; g++) {
      const gy = 14 + (g * (H - 40)) / 3;
      grid += `<line x1="${P}" y1="${gy.toFixed(1)}" x2="${W - P}" y2="${gy.toFixed(1)}" stroke="var(--line)" stroke-width="1" stroke-dasharray="3 6"/>`;
    }
    const dots = actVals
      .map((v, i) => {
        const last = i === actVals.length - 1;
        return `<circle class="ov-pt" data-v="${v}" data-l="${actLabels[i]}" cx="${X(i).toFixed(1)}" cy="${Y(v).toFixed(1)}" r="11" fill="transparent"/>${last ? `<circle cx="${X(i).toFixed(1)}" cy="${Y(v).toFixed(1)}" r="4" fill="var(--accent-2)" stroke="var(--bg)" stroke-width="2"/>` : ""}`;
      })
      .join("");
    return { W, H, line, area, grid, dots };
  })();
  const activityChart = `
    <div class="card bg-panel border border-line" style="animation-delay:.22s;padding:18px">
      <div class="flex items-center justify-between mb-1.5">
        <div class="font-display font-semibold text-[15px] text-cream flex items-center gap-2">
          <i data-lucide="trending-up" width="16" height="16" class="text-accent2"></i>
          ${esc(tr("overview.actividad7Dias"))}
        </div>
        <span class="text-[11px] text-dim">${esc(tr("overview.mensajesPorDia"))}</span>
      </div>
      <div class="ov-chartwrap" style="position:relative">
        <svg class="ov-chart" viewBox="0 0 ${ac.W} ${ac.H}" preserveAspectRatio="none" style="width:100%;height:170px;display:block;overflow:visible">
          <defs><linearGradient id="ovArea" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--accent)" stop-opacity=".30"/><stop offset="1" stop-color="var(--accent)" stop-opacity="0"/></linearGradient></defs>
          ${ac.grid}
          <path d="${ac.area}" fill="url(#ovArea)"/>
          <path class="ov-line" d="${ac.line}" fill="none" stroke="var(--accent-2)" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
          ${ac.dots}
        </svg>
        <div class="ov-tip"></div>
      </div>
      <div class="flex justify-between mt-2 text-[10.5px]">
        ${actLabels.map((l, i) => `<span class="${i === actLabels.length - 1 ? "text-accent2 font-semibold" : "text-dim"}">${l}</span>`).join("")}
      </div>
    </div>`;

  // Donut de "resueltas sin humano" (dato real resolvedPct7d; null = sin datos).
  const DC = 213.6; // circunferencia de r=34
  const donutTo = resolvedPct7d === null ? DC : (DC * (1 - resolvedPct7d / 100)).toFixed(1);
  const agentStatus = `
    <div class="card bg-panel border border-line flex flex-col" style="animation-delay:.26s;padding:18px">
      <div class="font-display font-semibold text-[15px] text-cream flex items-center gap-2 mb-3">
        <i data-lucide="activity" width="16" height="16" class="text-accent2"></i>
        ${esc(tr("overview.estadoDelAgente"))}
      </div>
      <div class="flex items-center gap-4 mb-1">
        <svg width="84" height="84" viewBox="0 0 84 84" style="flex:none">
          <circle cx="42" cy="42" r="34" fill="none" stroke="var(--panel2)" stroke-width="10"/>
          <circle class="ov-donut" cx="42" cy="42" r="34" fill="none" stroke="var(--ok)" stroke-width="10" stroke-linecap="round"
            transform="rotate(-90 42 42)" stroke-dasharray="${DC}" stroke-dashoffset="${DC}" data-to="${donutTo}"/>
          <text x="42" y="47" text-anchor="middle" fill="var(--cream)" font-family="'Space Grotesk'" font-size="19" font-weight="700">${resolvedPct7d === null ? "—" : `${resolvedPct7d}%`}</text>
        </svg>
        <div class="text-[12px] text-muted" style="line-height:1.5">${esc(tr("overview.resueltasSinHumano"))}</div>
      </div>
      <div class="flex items-center justify-between" style="padding:11px 0;border-top:1px solid var(--line);font-size:12.5px">
        <span class="text-muted">${esc(tr("overview.modeloActivo"))}</span>
        <span class="font-mono text-[11.5px] text-accent2" style="background:var(--panel2);border:1px solid var(--line);border-radius:6px;padding:2px 8px">${esc(agentModelLabel(env, agentCfg))}</span>
      </div>
      <div class="flex items-center justify-between" style="padding:11px 0;border-top:1px solid var(--line);font-size:12.5px">
        <span class="text-muted">${esc(tr("overview.toolsActivas"))}</span>
        <span class="font-semibold">${agentCfg.enabledToolNames.length} <span class="text-dim font-normal">${esc(tr("overview.deTotal"))} ${toolNames.length}</span></span>
      </div>
      <div class="flex items-center justify-between" style="padding:11px 0;border-top:1px solid var(--line);font-size:12.5px">
        <span class="text-muted">${esc(tr("overview.docsConocimiento"))}</span>
        <span class="font-semibold">${totalKbDocs} <span class="text-dim font-normal">(${FIXTURE_CHUNKS.length} ${esc(tr("overview.precargados"))})</span></span>
      </div>
      <a href="/admin/agente" class="bigbtn font-display font-bold text-[12.5px] cursor-pointer flex items-center justify-center gap-2"
         style="background:linear-gradient(135deg,var(--accent),#6b78ff);color:#fff;border:1px solid transparent;padding:12px;margin-top:16px">
        <i data-lucide="settings-2" width="16" height="16"></i> ${esc(tr("overview.ajustarAgente"))}
      </a>
    </div>`;

  // --- Markup: conversaciones recientes + mejoras sugeridas --------------------------
  const convRows =
    recentConvs
      .map((c) => {
        const label = c.display_name ?? c.channel_user_id ?? "—";
        const name = esc(label);
        const initials = initialsOf(label);
        const preview = esc((c.last_msg ?? "").replace(/\s+/g, " ").slice(0, 60)) || "—";
        const chanColor = c.channel === "twilio" || c.channel === "whatsapp" ? "var(--ok)" : "var(--accent-2)";
        return `
        <a href="/admin/conversations?c=${encodeURIComponent(c.id)}" class="convrow flex items-center gap-3" style="padding:11px 10px;border-radius:12px;cursor:pointer">
          <div class="flex items-center justify-center flex-none" style="width:38px;height:38px;border-radius:11px;background:linear-gradient(135deg,${chanColor},${chanColor}88);font-size:12.5px;font-weight:700;color:#fff;font-family:'Space Grotesk'">${initials}</div>
          <div class="flex-1" style="min-width:0">
            <div class="flex items-center gap-2">
              <span class="text-[13px] font-semibold text-cream">${name}</span>
              <span style="font-size:9px;letter-spacing:.03em;color:${chanColor};border:1px solid ${chanColor};border-radius:5px;padding:0 6px">${esc(channelLabel(c.channel))}</span>
            </div>
            <div class="text-[12px] text-muted mt-0.5" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${preview}</div>
          </div>
          <div class="text-[10px] text-dim flex-none">${esc(ago(c.last_message_at, tr))}</div>
          <i data-lucide="chevron-right" width="16" height="16" class="arr flex-none" style="color:var(--accent2);opacity:0;transform:translateX(-4px);transition:all .15s ease"></i>
        </a>`;
      })
      .join("") || `<div class="text-center text-[12.5px] text-dim" style="padding:32px 16px">${esc(tr("overview.sinConversaciones"))}</div>`;

  const recentConversations = `
    <div class="card bg-panel border border-line" style="animation-delay:.3s;padding:8px">
      <div class="flex items-center justify-between" style="padding:11px 10px 8px">
        <div class="font-display font-semibold text-[15px] text-cream flex items-center gap-2">
          <i data-lucide="messages-square" width="16" height="16" class="text-accent2"></i>
          ${esc(tr("overview.conversacionesRecientes"))}
        </div>
        <a href="/admin/conversations" class="flex items-center gap-1 text-[11.5px] text-accent2">${esc(tr("comun.verTodas"))} <i data-lucide="arrow-right" width="13" height="13"></i></a>
      </div>
      <div class="flex flex-col" style="gap:2px">${convRows}</div>
    </div>`;

  const suggestionItems =
    proposedSuggestions.length === 0
      ? `<p class="text-[12px] text-dim">${esc(tr("overview.sinMejorasPendientes"))}</p>`
      : proposedSuggestions
          .slice(0, 2)
          .map(
            (s) =>
              `<div class="text-[12.5px] text-cream mb-2 flex gap-2.5" style="border:1px solid var(--linelit);border-radius:11px;background:var(--panel);padding:11px 13px;line-height:1.45"><i data-lucide="lightbulb" width="15" height="15" style="color:var(--accent-2);flex:none;margin-top:1px"></i><span>${esc(s.title)}</span></div>`,
          )
          .join("");

  const suggestedImprovements = `
    <div class="card bg-panel border border-line p-[18px] relative overflow-hidden" style="animation-delay:.34s;background:linear-gradient(160deg,var(--panel2),var(--panel));border-color:var(--linelit)">
      <div class="flex items-center gap-2 mb-1">
        <i data-lucide="sparkles" width="16" height="16" class="text-accent2"></i>
        <span class="font-display font-semibold text-[15px] text-cream">${esc(tr("overview.mejorasSugeridas"))}</span>
      </div>
      <div class="text-[11px] text-dim mb-3.5">
        ${esc(
          tr(
            proposedSuggestions.length === 1
              ? "overview.sugerenciaDetectada"
              : "overview.sugerenciasDetectadas",
          ).replace("{n}", String(proposedSuggestions.length)),
        )}
      </div>
      ${suggestionItems}
      <a href="/admin/mejoras" class="flex items-center gap-1 text-[11.5px] mt-2.5 text-accent2">${esc(tr("comun.verTodas"))} <i data-lucide="arrow-right" width="13" height="13"></i></a>
    </div>`;

  const gettingStartedStep = (n: number, icon: string, href: string, title: string, desc: string): string => `
    <a href="${href}" class="cfgcard" style="display:flex;flex-direction:column;gap:7px;padding:15px;border:1px solid var(--line);background:var(--panel);text-decoration:none">
      <div style="display:flex;align-items:center;gap:8px">
        <div style="width:22px;height:22px;flex:none;display:flex;align-items:center;justify-content:center;border:1px solid var(--linelit);background:var(--raise);color:var(--accent);font-size:10.5px;font-weight:700">${n}</div>
        <i data-lucide="${icon}" width="15" height="15" class="text-accent"></i>
      </div>
      <div class="font-display font-semibold text-[13px] text-cream">${title}</div>
      <div class="text-[11.5px] text-dim" style="line-height:1.45">${desc}</div>
    </a>`;

  // Home de un bot nuevo: sin esto, la primera pantalla que ve el dueño es puro
  // cero (mensajes, clientes, leads) sin decirle qué hacer al respecto.
  const gettingStarted = isNewBot
    ? `
    <section class="card p-[18px]" style="animation-delay:0s;border:1px solid var(--accent);background:linear-gradient(160deg,var(--accent-soft),var(--panel))">
      <div class="font-display font-semibold text-[16px] text-cream flex items-center gap-2 mb-1">
        <i data-lucide="rocket" width="17" height="17" class="text-accent"></i>
        ${esc(tr("overview.primerosPasos"))}
      </div>
      <p class="text-[12.5px] text-muted mb-4" style="line-height:1.5;max-width:640px">
        ${esc(tr("overview.primerosPasosTexto"))}
      </p>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-[10px]">
        ${gettingStartedStep(1, "plug-zap", "/admin/conexiones", esc(tr("overview.pasoCanal")), esc(tr("overview.pasoCanalDesc")))}
        ${gettingStartedStep(2, "book-open", "/admin/kb", esc(tr("overview.pasoKb")), esc(tr("overview.pasoKbDesc")))}
        ${gettingStartedStep(3, "sliders-horizontal", "/admin/config", esc(tr("overview.pasoConfig")), esc(tr("overview.pasoConfigDesc")))}
      </div>
    </section>`
    : "";

  // Sparkline de los mensajes (7 días reales, mismos datos que el área grande).
  const msgSpark = (() => {
    const w = 120, h = 30, p = 3;
    const mx = Math.max(...actVals, 1), mn = Math.min(...actVals, 0), rng = (mx - mn) || 1;
    const pts = actVals.map((v, i) => [p + (i * (w - 2 * p)) / Math.max(actVals.length - 1, 1), h - p - ((v - mn) / rng) * (h - 2 * p)]);
    const d = pts.map((pt, i) => `${i ? "L" : "M"}${pt[0].toFixed(1)} ${pt[1].toFixed(1)}`).join(" ");
    const last = pts[pts.length - 1];
    return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" style="width:100%;height:30px;display:block;margin-top:12px"><defs><linearGradient id="ovSpark" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--accent-2)" stop-opacity=".3"/><stop offset="1" stop-color="var(--accent-2)" stop-opacity="0"/></linearGradient></defs><path d="${d} L${last[0].toFixed(1)} ${h} L${p} ${h} Z" fill="url(#ovSpark)"/><path d="${d}" fill="none" stroke="var(--accent-2)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  })();

  const kpiCard = (icon: string, bg: string, color: string, label: string, valueHtml: string, sub: string, extra = "", delay = ".02s"): string => `
    <div class="card bg-panel border border-line lift" style="animation-delay:${delay};padding:16px 17px">
      <div class="flex items-center gap-2 text-muted" style="font-size:12px;font-weight:500">
        <span style="width:30px;height:30px;border-radius:9px;display:grid;place-items:center;background:${bg};color:${color};flex:none"><i data-lucide="${icon}" width="16" height="16"></i></span>
        ${label}
      </div>
      <div class="font-display font-bold" style="font-size:32px;line-height:1;margin-top:13px">${valueHtml}</div>
      <div class="text-[11px] text-dim mt-2">${sub}</div>
      ${extra}
    </div>`;

  const pill = (ok: boolean, text: string, href?: string): string => {
    const col = ok ? "var(--ok)" : "var(--bad)";
    const inner = `<i data-lucide="${ok ? "check" : "alert-triangle"}" width="13" height="13"></i> ${text}`;
    const style = `display:inline-flex;align-items:center;gap:7px;font-size:11.5px;font-weight:600;color:${col};border:1px solid ${ok ? "rgba(45,212,143,.4)" : "rgba(240,72,106,.4)"};background:${ok ? "rgba(45,212,143,.08)" : "rgba(240,72,106,.08)"};border-radius:999px;padding:6px 12px;text-decoration:none`;
    return href ? `<a href="${href}" style="${style}">${inner}</a>` : `<span style="${style}">${inner}</span>`;
  };

  const body = `
    <div class="flex flex-col gap-[22px]">
      <style>
        .card.lift{transition:transform .16s ease,border-color .16s ease}
        .card.lift:hover{transform:translateY(-3px);border-color:var(--linelit)}
        .ov-tip{position:absolute;opacity:0;pointer-events:none;transform:translate(-50%,-120%);background:#0c1326;border:1px solid var(--linelit);border-radius:9px;padding:5px 9px;font-size:11.5px;white-space:nowrap;transition:opacity .12s;z-index:5}
        .ov-tip b{font-family:'Space Grotesk';font-size:13px;color:var(--cream)}
        .ov-pt{cursor:pointer}
      </style>
      ${gettingStarted}
      <section class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-[14px]">
        ${kpiCard("message-circle", "rgba(74,134,232,.16)", "#6ea4f7", esc(tr("overview.mensajesHoy")), `<span data-countup="${todayMsgs}">${todayMsgs}</span>`, esc(tr("overview.ultimas24h")), msgSpark, ".02s")}
        ${kpiCard("users", "rgba(157,134,255,.16)", "#b3a0ff", esc(tr("overview.clientesUnicos")), `<span data-countup="${todayConvs}">${todayConvs}</span>`, esc(tr("overview.conversacionesDistintasHoy")), "", ".06s")}
        ${kpiCard(niche.navIcon, "rgba(45,212,143,.14)", "var(--ok)", esc(tr(niche.kpiLabelKey).toUpperCase()), `<span class="text-ok" data-countup="${todayLeads}">${todayLeads}</span>`, esc(tr("overview.nuevosHoy")), "", ".1s")}
        ${kpiCard("coins", "rgba(251,191,36,.14)", "#fbbf24", esc(tr("overview.costoDelMes")), `<span style="font-size:20px;color:var(--muted)">$</span>${totalCost.toFixed(2)}`, esc(tr("overview.costoPie").replace("{n}", String(monthMsgs))), "", ".14s")}
      </section>

      <section class="card bg-panel border border-line" style="animation-delay:.18s;padding:16px 18px">
        <div class="flex items-center justify-between">
          <div class="font-display font-semibold text-[15px] text-cream flex items-center gap-2">
            <i data-lucide="heart-pulse" width="16" height="16" class="text-accent2"></i>
            ${esc(tr("overview.saludDelBot"))}
          </div>
          <a href="/admin/tickets" class="flex items-center gap-1 text-[11.5px] text-accent2">
            ${esc(tr("overview.verTickets"))} <i data-lucide="arrow-right" width="13" height="13"></i>
          </a>
        </div>
        <div class="mt-3" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
          ${pill(openTickets === 0, esc(tr("overview.ticketsAbiertos").replace("{n}", String(openTickets))))}
          ${(() => {
            // Cuando el bot escala a humano, ¿alguien se entera? Si falta configurar, sale en rojo.
            const notify = handoffNotifyStatus(env);
            return notify.ok
              ? pill(true, esc(tr("overview.handoffAvisa").replace("{n}", notify.channels.join(" + "))))
              : pill(false, esc(tr("overview.handoffSinAviso")));
          })()}
          ${(() => {
            const conn = connectionsSummary(env);
            return pill(conn.connected > 0, esc(tr("overview.canalesConectados").replace("{n}", `${conn.connected}/${conn.total}`)), "/admin/conexiones");
          })()}
        </div>
      </section>

      <section class="grid grid-cols-1 lg:grid-cols-[1.55fr_1fr] gap-[14px]">
        ${activityChart}
        ${agentStatus}
      </section>

      <section class="grid grid-cols-1 lg:grid-cols-[1.55fr_1fr] gap-[14px]">
        ${recentConversations}
        ${suggestedImprovements}
      </section>
    </div>
    <script>
    (function(){
      var reduce = matchMedia('(prefers-reduced-motion:reduce)').matches;
      // números que cuentan hacia su valor REAL (el texto final = dato de la base)
      document.querySelectorAll('[data-countup]').forEach(function(el){
        var to = parseFloat(el.getAttribute('data-countup')) || 0;
        if (reduce || to <= 0) { el.textContent = to.toLocaleString('es'); return; }
        var dur = 850, t0 = null;
        function step(ts){ if(!t0)t0=ts; var p=Math.min((ts-t0)/dur,1); var e=1-Math.pow(1-p,3);
          el.textContent = Math.round(to*e).toLocaleString('es'); if(p<1) requestAnimationFrame(step); }
        requestAnimationFrame(step);
      });
      // dónut de resueltas
      var dn = document.querySelector('.ov-donut');
      if (dn) { var dto = parseFloat(dn.getAttribute('data-to'));
        if (reduce) { dn.style.strokeDashoffset = dto; }
        else { requestAnimationFrame(function(){ requestAnimationFrame(function(){
          dn.style.transition='stroke-dashoffset 1.1s cubic-bezier(.16,1,.3,1)'; dn.style.strokeDashoffset=dto; }); }); } }
      // trazo del área
      var ln = document.querySelector('.ov-line');
      if (ln && !reduce && ln.getTotalLength) { var L = ln.getTotalLength();
        ln.style.strokeDasharray = L; ln.style.strokeDashoffset = L;
        ln.getBoundingClientRect(); ln.style.transition='stroke-dashoffset 1s ease'; ln.style.strokeDashoffset = 0; }
      // tooltip de la gráfica
      var wrap = document.querySelector('.ov-chartwrap');
      if (wrap) { var svg = wrap.querySelector('.ov-chart'), tip = wrap.querySelector('.ov-tip');
        wrap.querySelectorAll('.ov-pt').forEach(function(c){
          c.addEventListener('mouseenter', function(){
            var cr = svg.getBoundingClientRect(), wr = wrap.getBoundingClientRect(), vb = svg.viewBox.baseVal;
            tip.style.left = ((+c.getAttribute('cx')/vb.width)*cr.width + (cr.left-wr.left)) + 'px';
            tip.style.top  = ((+c.getAttribute('cy')/vb.height)*cr.height + (cr.top-wr.top)) + 'px';
            tip.innerHTML = '<b>' + c.getAttribute('data-v') + '</b> · ' + c.getAttribute('data-l');
            tip.style.opacity = 1;
          });
          c.addEventListener('mouseleave', function(){ tip.style.opacity = 0; });
        }); }
    })();
    </script>`;

  return layout({ title: esc(tr("nav.overview")), activeTab: "overview", body, env });
}
