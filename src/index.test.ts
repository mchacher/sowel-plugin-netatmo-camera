import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlugin } from "./index.js";

const PREFIX = "integration.netatmo_camera.";
const RELAY = "https://relay.invalid";

interface Discovered {
  friendlyName: string;
  data: { key: string; enumValues?: string[] }[];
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
let levels: string[];
let emitted: { type: string; alarmId?: string }[];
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
  levels = [];
  emitted = [];
  requests = [];
  answers = {};
  vi.stubGlobal("fetch", vi.fn(fakeNetatmo));

  const log =
    (level: string) =>
    (...args: unknown[]) => {
      logged.push(args);
      levels.push(level);
    };
  const logger = {
    info: log("info"),
    warn: log("warn"),
    error: log("error"),
    debug: log("debug"),
    child: () => logger,
  };
  plugin = createPlugin({
    logger,
    eventBus: { emit: (event) => void emitted.push(event as { type: string }) },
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

  it("says what each model can detect", async () => {
    await plugin.start();
    const kinds = (name: string) => discovered.get(name)?.data.find((d) => d.key === "detection")?.enumValues;
    expect(kinds("Garage")).toEqual(["human", "animal", "vehicle"]);
    expect(kinds("Portail")).toEqual(["human", "animal", "vehicle"]);
    expect(kinds("Salon")).toEqual(["human", "animal"]);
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

describe("after an order (R13, R14)", () => {
  const salon = { id: "1", integrationId: "netatmo_camera", sourceDeviceId: "Salon", name: "Salon" };
  const reads = () => requests.filter((r) => r.url.endsWith("/api/homestatus")).length;
  const status = (monitoring: string) =>
    json({ body: { home: { id: "home", modules: [{ id: "m-npc", type: "NPC", monitoring }] } } });
  const monitoring = () => data.get("Salon")?.monitoring;

  beforeEach(async () => {
    vi.useFakeTimers();
    await plugin.start();
    requests = [];
  });
  afterEach(() => vi.useRealTimers());

  it("reads the state at once, and stops there when it is the one asked", async () => {
    answers["/api/homestatus"] = () => status("on");
    await plugin.executeOrder(salon, "monitoring", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(monitoring()).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reads()).toBe(1);
  });

  it("reads again while Netatmo still answers the former state, or fails", async () => {
    const replies = [() => status("off"), () => json({}, 503), () => status("on")];
    answers["/api/homestatus"] = () => (replies.shift() ?? (() => status("on")))();
    await plugin.executeOrder(salon, "monitoring", true);
    await vi.advanceTimersByTimeAsync(2_900);
    expect(monitoring()).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(monitoring()).toBe(true);
    expect(reads()).toBe(3);
  });

  it("gives up after 15 s, with the state the camera reports", async () => {
    answers["/api/homestatus"] = () => status("off");
    await plugin.executeOrder(salon, "monitoring", true);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(reads()).toBe(5);
    expect(monitoring()).toBe(false);
    expect(levels).toContain("warn");
  });

  it("follows the last order only", async () => {
    answers["/api/homestatus"] = () => status("off");
    await plugin.executeOrder(salon, "monitoring", true);
    await vi.advanceTimersByTimeAsync(100);
    await plugin.executeOrder(salon, "monitoring", false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reads()).toBe(2);
    expect(levels).not.toContain("warn");
  });

  it("drops an answer older than the one already published", async () => {
    let answerOld = (_: Response) => {};
    const old = new Promise<Response>((resolve) => (answerOld = resolve));
    const replies = [() => old, () => status("on")];
    answers["/api/homestatus"] = () => replies.shift()!() as Response;
    const poll = plugin.refresh!();
    await vi.advanceTimersByTimeAsync(0);
    await plugin.executeOrder(salon, "monitoring", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(monitoring()).toBe(true);
    answerOld(status("off"));
    await poll;
    expect(monitoring()).toBe(true);
  });

  it("stops reading once the plugin is stopped", async () => {
    answers["/api/homestatus"] = () => status("off");
    await plugin.executeOrder(salon, "monitoring", true);
    await vi.advanceTimersByTimeAsync(0);
    await plugin.stop();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reads()).toBe(1);
  });

  it.each([
    [{ code: 7, message: "Already on" }, false],
    [{ code: 6, message: "Device unreachable" }, true],
  ])("tells a refusal from a camera already in that state (%o)", async (error, refused) => {
    answers["/api/setstate"] = () => json({ status: "ok", body: { errors: [{ id: "m-npc", ...error }] } });
    const order = plugin.executeOrder(salon, "monitoring", true);
    await (refused ? expect(order).rejects.toThrow("Device unreachable") : expect(order).resolves.toBeUndefined());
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

  it("still reads the states when the events are refused", async () => {
    answers["/api/getevents"] = () => json({ error: { code: 13 } }, 403);
    await plugin.start();
    expect(data.get("Garage")).toMatchObject({ monitoring: true });
    expect(plugin.getStatus()).toBe("connected");
  });
});

describe("number of calls (R15, R16)", () => {
  const MIN = 60_000;
  const calls = (path?: string) =>
    requests.filter((r) => (path ? r.url.endsWith(`/api/${path}`) : r.url.includes("/api/"))).length;
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  /** Half a minute at a time, each poll ending before the next. */
  const pass = async (minutes: number) => {
    for (let i = 0; i < minutes * 2; i++) {
      await vi.advanceTimersByTimeAsync(MIN / 2);
      await settle();
    }
  };
  const limited = () => json({ error: { code: 26, message: "User usage reached" } }, 403);
  const alarms = () => emitted.filter((e) => e.type.startsWith("system.alarm."));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  });
  afterEach(() => void vi.useRealTimers());

  it("starts with one call of each kind", async () => {
    await plugin.start();
    expect([calls("homesdata"), calls("homestatus"), calls("getevents"), calls()]).toEqual([1, 1, 1, 3]);
  });

  it("makes about 55 calls an hour with three cameras", async () => {
    await plugin.start();
    requests = [];
    await pass(60);
    expect(calls("getevents")).toBe(40);
    expect(calls("homestatus")).toBe(13);
    expect(calls("homesdata")).toBe(1);
    expect(calls()).toBe(54);
  });

  it("does not poll faster because of an interval saved with an earlier version", async () => {
    settings.set(`${PREFIX}polling_interval`, "30");
    await plugin.start();
    requests = [];
    await pass(60);
    expect(calls()).toBe(54);
  });

  it("stays under 100 calls an hour while Netatmo answers nothing", async () => {
    await plugin.start();
    for (const path of ["homesdata", "homestatus", "getevents"]) {
      answers[`/api/${path}`] = () => json({ error: { code: 27 } }, 503);
    }
    await pass(60);
    requests = [];
    await pass(60);
    expect(calls()).toBeLessThan(100);
  });

  it("reads everything on a manual refresh", async () => {
    await plugin.start();
    requests = [];
    await plugin.refresh?.();
    expect([calls("homesdata"), calls("homestatus"), calls("getevents")]).toEqual([1, 1, 1]);
  });

  it("reads the states at the next poll when an order was not seen applied", async () => {
    await plugin.start();
    const salon = { id: "1", integrationId: "netatmo_camera", sourceDeviceId: "Salon", name: "Salon" };
    await plugin.executeOrder(salon, "monitoring", true); // the fake camera stays off
    await pass(1);
    requests = [];
    await pass(0.5);
    expect(calls("homestatus")).toBe(1);
  });

  it("stops reading for 15 minutes when the limit is reached, then goes on without an alarm", async () => {
    await plugin.start();
    answers["/api/getevents"] = limited;
    requests = [];
    await pass(1.5);
    expect(calls()).toBe(1);
    await expect(plugin.refresh!()).rejects.toThrow("call limit is reached, next try in 15 min");
    delete answers["/api/getevents"];
    await pass(14.5);
    expect(calls()).toBe(1);
    await pass(1.5);
    expect(calls()).toBeGreaterThan(1);
    expect(alarms()).toEqual([]);
  });

  it("raises the alarm when the limit is still reached after the pause", async () => {
    await plugin.start();
    for (const path of ["homesdata", "homestatus", "getevents"]) answers[`/api/${path}`] = limited;
    await pass(20);
    expect(alarms()).toHaveLength(1);
    expect(alarms()[0]).toMatchObject({ message: expect.stringContaining("call limit") });
  });

  it("waits the time Netatmo asks for on a 429", async () => {
    await plugin.start();
    answers["/api/getevents"] = () =>
      new Response(JSON.stringify({ error: { code: 11 } }), { status: 429, headers: { "Retry-After": "240" } });
    requests = [];
    await pass(5);
    expect(calls()).toBe(1);
    await pass(1);
    expect(calls()).toBeGreaterThan(1);
  });

  it("still sends an order during the pause", async () => {
    await plugin.start();
    answers["/api/getevents"] = limited;
    await pass(1.5);
    const salon = { id: "1", integrationId: "netatmo_camera", sourceDeviceId: "Salon", name: "Salon" };
    await plugin.executeOrder(salon, "monitoring", true);
    expect(calls("setstate")).toBe(1);
  });

  it("waits for the end of the pause to start again when the limit stops the start", async () => {
    answers["/api/homesdata"] = limited;
    await plugin.start();
    requests = [];
    await pass(14.5);
    expect(calls()).toBe(0);
    delete answers["/api/homesdata"];
    await pass(1);
    expect(plugin.getStatus()).toBe("connected");
  });
});

describe("poll alarm", () => {
  const MIN = 60_000;
  const PATHS = ["/api/homesdata", "/api/homestatus", "/api/getevents"];
  const down = (status = 503) => {
    for (const path of PATHS) answers[path] = () => json({ error: { code: 27 } }, status);
  };
  const up = () => PATHS.forEach((path) => delete answers[path]);
  const alarms = () =>
    emitted.filter((e) => e.type.startsWith("system.alarm.")).map((e) => `${e.type} ${e.alarmId}`);
  const RAISED = "system.alarm.raised poll-fail:netatmo_camera";
  const RESOLVED = "system.alarm.resolved poll-fail:netatmo_camera";

  /** Lets the time pass poll by poll, each one ending before the next. */
  const pass = async (minutes: number) => {
    for (let i = 0; i < minutes; i++) {
      await vi.advanceTimersByTimeAsync(MIN);
      await settle();
    }
  };
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
  });
  afterEach(() => void vi.useRealTimers());

  it("says nothing of a single failed poll", async () => {
    await plugin.start();
    down();
    await pass(2);
    expect(plugin.getStatus()).toBe("connected");
    expect(levels).toContain("warn");
    expect(levels).not.toContain("error");
    up();
    await pass(1);
    expect(plugin.getStatus()).toBe("connected");
    expect(alarms()).toEqual([]);
  });

  it("raises one alarm after 10 minutes of failures, and resolves it once", async () => {
    await plugin.start();
    down();
    await pass(11); // one poll every 90 s: the first failure is at 1:30, the last at 10:30
    expect(alarms()).toEqual([]);
    expect(plugin.getStatus()).toBe("connected");

    await pass(1);
    expect(alarms()).toEqual([RAISED]);
    expect(plugin.getStatus()).toBe("error");

    await pass(15);
    expect(alarms()).toEqual([RAISED]);

    up();
    await pass(3);
    expect(alarms()).toEqual([RAISED, RESOLVED]);
    expect(plugin.getStatus()).toBe("connected");
  });

  it("emits nothing when Netatmo comes back before 10 minutes", async () => {
    await plugin.start();
    down();
    await pass(9);
    up();
    await pass(2);
    expect(alarms()).toEqual([]);
  });

  it("starts counting again after a success", async () => {
    await plugin.start();
    down();
    await pass(9);
    up();
    await pass(3);
    down();
    await pass(11);
    expect(alarms()).toEqual([]);
    await pass(1);
    expect(alarms()).toEqual([RAISED]);
  });

  it("is not raised early by repeated manual refreshes", async () => {
    await plugin.start();
    down();
    for (let i = 0; i < 30; i++) await plugin.refresh?.();
    await pass(9);
    for (let i = 0; i < 30; i++) await plugin.refresh?.();
    expect(alarms()).toEqual([]);
    expect(plugin.getStatus()).toBe("connected");
  });

  it("needs two failures when the interval is longer than 10 minutes", async () => {
    settings.set(`${PREFIX}polling_interval`, "1800");
    await plugin.start();
    down();
    await pass(59);
    expect(alarms()).toEqual([]);
    await pass(1);
    expect(alarms()).toEqual([RAISED]);
  });

  it("treats a refused access like any other failure", async () => {
    await plugin.start();
    down(403);
    await pass(11);
    expect(alarms()).toEqual([]);
    await pass(1);
    expect(alarms()).toEqual([RAISED]);
  });

  it("does not carry a run of failures over a restart", async () => {
    await plugin.start();
    down();
    await pass(10);
    await plugin.stop();
    up();
    await plugin.start();
    down();
    await pass(10);
    expect(alarms()).toEqual([]);
  });

  it("closes an open alarm at the first good poll after a restart", async () => {
    await plugin.start();
    down();
    await pass(12);
    await plugin.stop();
    await plugin.start(); // still down: the plugin tries to start again by itself
    expect(alarms()).toEqual([RAISED]);
    up();
    await pass(1);
    expect(alarms()).toEqual([RAISED, RESOLVED]);
    expect(plugin.getStatus()).toBe("connected");
  });

  it("ignores a poll that fails because the plugin was stopped", async () => {
    await plugin.start();
    let refuse = (_: Error) => {};
    vi.stubGlobal("fetch", () => new Promise((_, reject) => (refuse = reject)));
    const poll = plugin.refresh?.();
    await plugin.stop();
    refuse(new Error("cut"));
    const before = levels.length;
    await poll;
    expect(levels).toHaveLength(before);
    expect(alarms()).toEqual([]);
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
