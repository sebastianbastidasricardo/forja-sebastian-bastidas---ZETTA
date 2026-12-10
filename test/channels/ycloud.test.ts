import { describe, it, expect, vi, beforeEach } from "vitest";

// Mocks de DB/settings para probar la coexistencia sin tocar D1.
const { setPausedUntil, getOrCreate, resolveTakeoverMs } = vi.hoisted(() => ({
  setPausedUntil: vi.fn(async () => {}),
  getOrCreate: vi.fn(async () => ({ id: "ycloud:5218145803756" })),
  resolveTakeoverMs: vi.fn(async () => 3_600_000),
}));
vi.mock("../../src/db/client", () => ({ Db: class {} }));
vi.mock("../../src/db/conversations", () => ({
  ConversationsRepo: class {
    getOrCreate = getOrCreate;
    setPausedUntil = setPausedUntil;
  },
}));
vi.mock("../../src/db/settings", () => ({ resolveTakeoverMs }));

import {
  parseYCloudEvents,
  verifyYCloudSignature,
  ycloudOwnerTakeover,
  normalizeYCloudEvents,
  serveYCloudMedia,
} from "../../src/channels/ycloud";

// Link REAL de YCloud: ya viene firmado por ellos (sig+payload). El proxy lo
// descarga tal cual con X-API-Key; NO se reconstruye desde el id.
const YC_IMG_LINK =
  "https://api.ycloud.com/v2/whatsapp/media/download/IMG1?sig=t%3D1762224357%2Cs%3Ddeadbeef&payload=eyJhIjoxfQ";
const YC_AUD_LINK =
  "https://api.ycloud.com/v2/whatsapp/media/download/AUD1?sig=t%3D1762224357%2Cs%3Dcafe&payload=eyJiIjoyfQ";

function b64url(s: string): string {
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const ORIGIN = "https://bot.example.workers.dev";
const env = { YCLOUD_WEBHOOK_SECRET: "whsec", YCLOUD_API_KEY: "k", DASHBOARD_BASE_URL: ORIGIN } as any;

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function inbound(message: any) {
  return { id: "evt_1", type: "whatsapp.inbound_message.received", apiVersion: "v2", whatsappInboundMessage: message };
}

function echo(to = "+52 81 4580 3756") {
  return {
    id: "evt_e",
    type: "whatsapp.smb.message.echoes",
    whatsappMessage: { wamid: "wamid.x", status: "sent", from: "+528100000000", to, type: "text", customerProfile: { name: "Joe" } },
  };
}

describe("parseYCloudEvents", () => {
  it("parsea texto entrante y normaliza el número; dedup por wamid", async () => {
    const out = await parseYCloudEvents(
      inbound({ id: "id1", wamid: "wamid.1", from: "+52 1 55 1234 5678", type: "text", text: { body: "hola" }, customerProfile: { name: "Joe" } }) as any,
      env,
      ORIGIN,
    );
    expect(out).toHaveLength(1);
    expect(out[0].channel).toBe("ycloud");
    expect(out[0].channelUserId).toBe("5215512345678");
    expect(out[0].text).toBe("hola");
    expect(out[0].displayName).toBe("Joe");
    expect(out[0].providerMessageId).toBe("wamid.1");
  });

  it("imagen → imageUrl firmada por el proxy (empaca el link real en u) + caption", async () => {
    const out = await parseYCloudEvents(
      inbound({ wamid: "wamid.2", from: "5215512345678", type: "image", image: { id: "IMG1", link: YC_IMG_LINK, caption: "mira" } }) as any,
      env,
      ORIGIN,
    );
    expect(out[0].text).toBe("mira");
    expect(out[0].imageUrl).toContain(`${ORIGIN}/webhooks/ycloud/media/IMG1`);
    expect(out[0].imageUrl).toMatch(/[?&]sig=/);
    expect(out[0].imageUrl).toMatch(/[?&]exp=/);
    // El link COMPLETO de YCloud viaja en `u` (base64url), no se reconstruye del id.
    expect(out[0].imageUrl).toContain(`u=${b64url(YC_IMG_LINK)}`);
  });

  it("audio → audioUrl firmada (Forja transcribe; YCloud no transcribe)", async () => {
    const out = await parseYCloudEvents(
      inbound({ wamid: "wamid.3", from: "5215512345678", type: "audio", audio: { id: "AUD1", link: YC_AUD_LINK } }) as any,
      env,
      ORIGIN,
    );
    expect(out[0].text).toBeUndefined();
    expect(out[0].audioUrl).toContain(`${ORIGIN}/webhooks/ycloud/media/AUD1`);
    expect(out[0].audioUrl).toContain(`u=${b64url(YC_AUD_LINK)}`);
  });

  it("media SIN link no produce audioUrl/imageUrl (no se puede descargar)", async () => {
    const out = await parseYCloudEvents(
      inbound({ wamid: "wamid.4", from: "5215512345678", type: "audio", audio: { id: "AUD1" } }) as any,
      env,
      ORIGIN,
    );
    expect(out).toHaveLength(0);
  });

  it("ignora eventos que no son inbound (echoes/status)", async () => {
    expect(await parseYCloudEvents(echo() as any, env, ORIGIN)).toHaveLength(0);
  });
});

describe("serveYCloudMedia (proxy firmado del media entrante)", () => {
  async function signedU(u: string, exp: number): Promise<string> {
    return hmacHex("whsec", `${u}.${exp}`);
  }

  it("rechaza petición sin u/exp/sig → 400", async () => {
    const r = await serveYCloudMedia("IMG1", null, null, null, env);
    expect(r.status).toBe(400);
  });

  it("rechaza firma inválida → 403", async () => {
    const u = b64url(YC_AUD_LINK);
    const exp = Date.now() + 60_000;
    const r = await serveYCloudMedia("AUD1", String(exp), "deadbeef", u, env);
    expect(r.status).toBe(403);
  });

  it("rechaza link expirado → 410", async () => {
    const u = b64url(YC_AUD_LINK);
    const exp = Date.now() - 1000;
    const r = await serveYCloudMedia("AUD1", String(exp), await signedU(u, exp), u, env);
    expect(r.status).toBe(410);
  });

  it("guard SSRF: firma válida pero destino NO-YCloud → 403", async () => {
    const u = b64url("https://evil.example.com/steal");
    const exp = Date.now() + 60_000;
    const r = await serveYCloudMedia("x", String(exp), await signedU(u, exp), u, env);
    expect(r.status).toBe(403);
  });
});

describe("verifyYCloudSignature (tipo Stripe, anti-replay)", () => {
  it("acepta firma válida con timestamp reciente", async () => {
    const t = "1762224357";
    const raw = JSON.stringify({ a: 1 });
    const s = await hmacHex("whsec", `${t}.${raw}`);
    const nowMs = Number(t) * 1000 + 1000;
    expect(await verifyYCloudSignature(raw, `t=${t},s=${s}`, "whsec", nowMs)).toBe(true);
  });

  it("rechaza timestamp viejo (replay)", async () => {
    const t = "1000000000"; // muy viejo
    const raw = "{}";
    const s = await hmacHex("whsec", `${t}.${raw}`);
    const nowMs = 1762224357000;
    expect(await verifyYCloudSignature(raw, `t=${t},s=${s}`, "whsec", nowMs)).toBe(false);
  });

  it("rechaza firma incorrecta y fail-closed sin secret/header", async () => {
    const t = "1762224357";
    const nowMs = Number(t) * 1000;
    expect(await verifyYCloudSignature("{}", `t=${t},s=deadbeef`, "whsec", nowMs)).toBe(false);
    expect(await verifyYCloudSignature("{}", `t=${t},s=x`, undefined, nowMs)).toBe(false);
    expect(await verifyYCloudSignature("{}", null, "whsec", nowMs)).toBe(false);
  });
});

describe("ycloudOwnerTakeover (coexistencia)", () => {
  beforeEach(() => {
    setPausedUntil.mockClear();
    getOrCreate.mockClear();
  });

  it("echo del business app → pausa la conversación del cliente (to)", async () => {
    const paused = await ycloudOwnerTakeover(echo("+52 81 4580 3756") as any, env);
    expect(paused).toBe(true);
    expect(getOrCreate).toHaveBeenCalledWith("ycloud", "528145803756", "Joe");
    expect(setPausedUntil).toHaveBeenCalledWith("ycloud:5218145803756", expect.any(Number));
  });

  it("un evento que no es echo → NO pausa", async () => {
    const paused = await ycloudOwnerTakeover(inbound({ from: "1", type: "text", text: { body: "x" } }) as any, env);
    expect(paused).toBe(false);
    expect(setPausedUntil).not.toHaveBeenCalled();
  });
});

describe("normalizeYCloudEvents", () => {
  it("evento único → lista de 1", () => {
    expect(normalizeYCloudEvents(inbound({ from: "1", type: "text", text: { body: "a" } }))).toHaveLength(1);
  });
  it("array o { items: [...] } → expande", () => {
    expect(normalizeYCloudEvents([{}, {}])).toHaveLength(2);
    expect(normalizeYCloudEvents({ items: [{}] })).toHaveLength(1);
  });
});
