import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlugin } from "./index.js";

const PREFIX = "integration.netatmo_camera.";
const RELAY = "https://relay.invalid";

interface Discovered {
  friendlyName: string;
  data: { key: string }[];
  orders: { key: string }[];
}

const MODULES = [
  { id: "m-noc", type: "NOC", name: "Portail", monitoring: "on", floodlight: "auto" },
  { id: "m-noc2", type: "NOC2", name: "Garage", monitoring: "on", floodlight: "off" },
  { id: "m-npc", type: "NPC", name: "Salon", monitoring: "off" },
  { id: "m-station", type: "NAMain", name: "Station" },
];

let dir: string;
let settings: Map<string, string>;
let discovered: Map<string, Discovered>;
let data: Map<string, Record<string, unknown>>;
let logged: unknown[][];
let requests: { url: string; body: string }[];
/** Overrides the default answer of a path. */
let answers: Record<string, (body: string) => Response>;
let plugin: ReturnType<typeof createPlugin>;

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

function fakeNetatmo(input: URL | RequestInfo, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const body = String(init?.body ?? "");
  requests.push({ url, body });
  const path = new URL(url).pathname;
  const custom = answers[path];
  if (custom) return Promise.resolve(custom(body));
  if (path === "/oauth2/token") {
    const grant = new URLSearchParams(body).get("grant_type");
    return Promise.resolve(
      json({ access_token: "ACCESS", refresh_token: `refresh-after-${grant}`, expires_in: 10800 }),
    );
  }
  if (path === "/api/homesdata") {
    const modules = MODULES.map(({ id, type, name }) => ({ id, type, name }));
    return Promise.resolve(json({ body: { homes: [{ id: "home", name: "Maison", modules }] } }));
  }
  if (path === "/api/homestatus") {
    const modules = MODULES.map((m) => ({ ...m, vpn_url: `${RELAY}/${m.id}` }));
    return Promise.resolve(json({ body: { home: { id: "home", modules } } }));
  }
  if (path === "/api/getevents") return Promise.resolve(json({ body: { home: { events: [] } } }));
  // Every camera answers a local ping, the NOC2 included.
  if (path.endsWith("/command/ping")) {
    return Promise.resolve(json({ local_url: `http://lan.invalid/${path.split("/")[1]}` }));
  }
  return Promise.resolve(json({ status: "ok" }));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "netatmo-camera-"));
  settings = new Map([
    [`${PREFIX}client_id`, "client"],
    [`${PREFIX}client_secret`, "SECRET"],
    [`${PREFIX}refresh_token`, "refresh-0"],
  ]);
  discovered = new Map();
  data = new Map();
  logged = [];
  requests = [];
  answers = {};
  vi.stubGlobal("fetch", vi.fn(fakeNetatmo));

  const log = (...args: unknown[]) => void logged.push(args);
  const logger = { info: log, warn: log, error: log, debug: log, child: () => logger };
  plugin = createPlugin({
    logger,
    eventBus: { emit: () => {} },
    settingsManager: { get: (k) => settings.get(k), set: (k, v) => void settings.set(k, v) },
    deviceManager: {
      upsertFromDiscovery: (_i, _s, d) => void discovered.set(d.friendlyName, d),
      updateDeviceData: (_i, id, payload) => void data.set(id, { ...data.get(id), ...payload }),
      removeStaleDevices: () => {},
    },
    pluginDir: join(dir, "plugins", "netatmo_camera"),
  });
});

afterEach(async () => {
  await plugin.stop();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

const keys = (list: { key: string }[] | undefined) => (list ?? []).map((x) => x.key).sort();
const tokenFile = () => join(dir, "data", "netatmo-camera-tokens.json");

describe("cameras", () => {
  it("discovers the three models and leaves the weather station out", async () => {
    await plugin.start();
    expect([...discovered.keys()].sort()).toEqual(["Garage", "Portail", "Salon"]);
  });

  it("gives each model its own data and orders", async () => {
    await plugin.start();
    expect(keys(discovered.get("Portail")?.data)).toContain("stream_url");
    expect(keys(discovered.get("Garage")?.data)).toEqual([
      "detection",
      "light_mode",
      "monitoring",
      "snapshot_url",
    ]);
    expect(keys(discovered.get("Garage")?.orders)).toEqual(["light_mode", "monitoring"]);
    expect(keys(discovered.get("Salon")?.data)).toEqual(["detection", "monitoring", "snapshot_url"]);
    expect(keys(discovered.get("Salon")?.orders)).toEqual(["monitoring"]);
  });

  it("uses the LAN for a Presence, and always the relay for the newer models", async () => {
    await plugin.start();
    expect(data.get("Portail")).toMatchObject({
      snapshot_url: "http://lan.invalid/m-noc/live/snapshot_720.jpg",
      stream_url: "http://lan.invalid/m-noc/live/files/high/index.m3u8",
    });
    expect(data.get("Garage")).toEqual({
      monitoring: true,
      light_mode: "off",
      snapshot_url: `${RELAY}/m-noc2/live/snapshot_720.jpg`,
    });
    expect(data.get("Salon")).toEqual({
      monitoring: false,
      snapshot_url: `${RELAY}/m-npc/live/snapshot_720.jpg`,
    });
  });

  it("sends a monitoring order to the module of the camera", async () => {
    await plugin.start();
    const device = { id: "1", integrationId: "netatmo_camera", sourceDeviceId: "Salon", name: "Salon" };
    await plugin.executeOrder(device, "monitoring", true);
    const sent = requests.find((r) => r.url.endsWith("/api/setstate"));
    expect(JSON.parse(sent?.body ?? "{}")).toEqual({
      home: { id: "home", modules: [{ id: "m-npc", monitoring: "on" }] },
    });
  });
});

describe("detections", () => {
  /** Netatmo answers with the events of the whole home, whatever the camera asked for. */
  let events: unknown[];
  const outdoor = (id: string, module_id: string, type: string, time: number) => ({
    id: `top-${id}`,
    type: "outdoor",
    time,
    module_id,
    subevents: [{ id, type, time }],
  });

  beforeEach(() => {
    events = [];
    answers["/api/getevents"] = () => json({ body: { home: { events } } });
  });

  it("gives a detection to the camera that made it, and to no other", async () => {
    await plugin.start();
    events = [
      outdoor("a", "m-noc2", "animal", 10),
      { id: "b", type: "movement", time: 11, module_id: "m-npc" },
    ];
    await plugin.refresh?.();
    expect(data.get("Garage")).toMatchObject({ detection: "animal" });
    expect(data.get("Salon")).toMatchObject({ detection: "movement" });
    expect(data.get("Portail")).not.toHaveProperty("detection");
  });

  it("does not present the detections made before the start as new", async () => {
    events = [outdoor("old", "m-noc2", "animal", 10)];
    await plugin.start();
    await plugin.refresh?.();
    expect(data.get("Garage")).not.toHaveProperty("detection");

    events = [outdoor("new", "m-noc2", "human", 20), ...events];
    await plugin.refresh?.();
    expect(data.get("Garage")).toMatchObject({ detection: "human" });
  });

  it("does not report what happened while it was stopped", async () => {
    await plugin.start();
    await plugin.stop();
    events = [outdoor("missed", "m-noc2", "animal", 10)];
    await plugin.start();
    await plugin.refresh?.();
    expect(data.get("Garage")).not.toHaveProperty("detection");
  });

  it("keeps reading the other cameras when events are refused for one", async () => {
    answers["/api/getevents"] = (body) =>
      new URLSearchParams(body).get("device_id") === "m-noc"
        ? json({ error: { code: 13 } }, 403)
        : json({ body: { home: { events } } });
    await plugin.start();
    events = [
      outdoor("a", "m-noc", "human", 5),
      { id: "b", type: "movement", time: 5, module_id: "m-npc" },
    ];
    await plugin.refresh?.();
    expect(data.get("Portail")).not.toHaveProperty("detection");
    expect(data.get("Salon")).toMatchObject({ detection: "movement" });
  });
});

describe("sign-in", () => {
  const redirect = "http://sowel.local:3000/api/v1/plugins/netatmo_camera/oauth/callback";

  it("asks for the scopes of the three models", () => {
    settings.set(`${PREFIX}redirect_uri`, redirect);
    const url = new URL(plugin.getOAuthUrl?.() ?? "");
    expect(url.origin + url.pathname).toBe("https://api.netatmo.com/oauth2/authorize");
    expect(url.searchParams.get("redirect_uri")).toBe(redirect);
    const scopes = url.searchParams.get("scope")?.split(" ") ?? [];
    expect(scopes).toHaveLength(12);
    expect(scopes).toEqual(
      expect.arrayContaining(["access_presence", "access_camerapro", "read_cameraextnoc2"]),
    );
    expect(url.href).not.toContain("SECRET");
  });

  it("has no address to offer without a redirect address", () => {
    expect(plugin.getOAuthUrl?.()).toBeNull();
  });

  it("stores the token and starts", async () => {
    settings.set(`${PREFIX}redirect_uri`, redirect);
    settings.delete(`${PREFIX}refresh_token`);
    expect(plugin.getStatus()).toBe("not_configured");

    await plugin.handleOAuthCallback?.("CODE");

    const exchange = new URLSearchParams(requests[0]?.body);
    expect(Object.fromEntries(exchange)).toMatchObject({
      grant_type: "authorization_code",
      code: "CODE",
      redirect_uri: redirect,
    });
    const renewal = new URLSearchParams(requests[1]?.body);
    expect(renewal.get("refresh_token")).toBe("refresh-after-authorization_code");
    expect(plugin.getStatus()).toBe("connected");
  });

  it("does not let an older token file override a new sign-in", async () => {
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(tokenFile(), JSON.stringify({ refreshToken: "old", accessToken: "OLD", expiresAt: Date.now() + 1e7 }));
    await plugin.start();
    expect(new URLSearchParams(requests[0]?.body).get("refresh_token")).toBe("refresh-0");
  });

  it("keeps the token in place when Netatmo refuses", async () => {
    settings.set(`${PREFIX}redirect_uri`, redirect);
    answers["/oauth2/token"] = () => json({ error: "invalid_grant" }, 400);
    await expect(plugin.handleOAuthCallback?.("CODE")).rejects.toThrow(/refused the sign-in \(400\)/);
    expect(settings.get(`${PREFIX}refresh_token`)).toBe("refresh-0");
    expect(existsSync(tokenFile())).toBe(false);
  });

  it("starts from the settings of 1.0.0, which have no redirect address", async () => {
    await plugin.start();
    expect(plugin.getStatus()).toBe("connected");
  });
});

it("writes the token file for its owner only", async () => {
  await plugin.start();
  expect(statSync(tokenFile()).mode & 0o777).toBe(0o600);
});

it("logs no secret and no media address", async () => {
  settings.set(`${PREFIX}redirect_uri`, "http://sowel.local/cb");
  await plugin.handleOAuthCallback?.("CODE");
  const all = JSON.stringify(logged);
  for (const secret of ["SECRET", "ACCESS", "CODE", "refresh-after", RELAY, "lan.invalid"]) {
    expect(all).not.toContain(secret);
  }
});

it("declares the same settings in the manifest and in the plugin", () => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "..", "manifest.json"), "utf-8"));
  expect(plugin.getSettingsSchema()).toEqual(manifest.settings);
});
