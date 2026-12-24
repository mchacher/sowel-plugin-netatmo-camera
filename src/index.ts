/**
 * Sowel Plugin: Netatmo Camera
 *
 * Binds Netatmo Security cameras into Sowel's `camera` equipment type
 * (spec 133, mchacher/sowel): Presence (`NOC`), Outdoor Camera Original
 * (`NOC2`) and Indoor Camera Advance (`NPC`). The last two have no live view,
 * see specs/002-noc2-npc-sign-in/spec.md.
 *
 * Auth mirrors sowel-plugin-legrand-energy's proven bridge pattern (same
 * Netatmo OAuth server, client_id/client_secret/refresh_token), but with
 * a separate dev app (different, Security-scoped permissions).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { isSupportedCameraType, capabilitiesFor } from "./capability-map.js";
import { detectionsOf, newEvents, type NetatmoTopEvent } from "./event-dedup.js";

// ============================================================
// Local type definitions (mirrors src/shared/plugin-api.ts + related)
// ============================================================

interface Logger {
  child(bindings: Record<string, unknown>): Logger;
  info(obj: Record<string, unknown>, msg: string): void;
  info(msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  warn(msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
  error(msg: string): void;
  debug(obj: Record<string, unknown>, msg: string): void;
  debug(msg: string): void;
}

interface EventBus {
  emit(event: unknown): void;
}

interface SettingsManager {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

interface DiscoveredDevice {
  friendlyName: string;
  manufacturer?: string;
  model?: string;
  data: { key: string; type: string; category: string; unit?: string; enumValues?: string[] }[];
  orders: {
    key: string;
    type: string;
    category?: string;
    dispatchConfig?: Record<string, unknown>;
    min?: number;
    max?: number;
    enumValues?: string[];
    unit?: string;
  }[];
}

interface DeviceManager {
  upsertFromDiscovery(integrationId: string, source: string, discovered: DiscoveredDevice): void;
  updateDeviceData(
    integrationId: string,
    sourceDeviceId: string,
    payload: Record<string, unknown>,
    sourceTimestamp?: number,
  ): void;
  removeStaleDevices(integrationId: string, activeIds: Set<string>): void;
}

interface Device {
  id: string;
  integrationId: string;
  sourceDeviceId: string;
  name: string;
}

interface PluginDeps {
  logger: Logger;
  eventBus: EventBus;
  settingsManager: SettingsManager;
  deviceManager: DeviceManager;
  pluginDir: string;
}

type IntegrationStatus = "connected" | "disconnected" | "not_configured" | "error";

interface IntegrationSettingDef {
  key: string;
  label: string;
  type: "text" | "password" | "number" | "boolean";
  required: boolean;
  placeholder?: string;
  defaultValue?: string;
}

interface IntegrationPlugin {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly apiVersion?: number;
  getStatus(): IntegrationStatus;
  isConfigured(): boolean;
  getSettingsSchema(): IntegrationSettingDef[];
  start(options?: { pollOffset?: number }): Promise<void>;
  stop(): Promise<void>;
  executeOrder(device: Device, orderKey: string, value: unknown): Promise<void>;
  refresh?(): Promise<void>;
  getPollingInfo?(): { lastPollAt: string; intervalMs: number } | null;
  getOAuthUrl?(): string | null;
  handleOAuthCallback?(code: string): Promise<void>;
}

// ============================================================
// Netatmo API types
// ============================================================

interface NetatmoTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

interface NetatmoModule {
  id: string;
  type: string;
  name: string;
}

interface NetatmoHome {
  id: string;
  name: string;
  modules: NetatmoModule[];
}

interface NetatmoModuleStatus {
  id: string;
  type: string;
  monitoring?: "on" | "off";
  floodlight?: "auto" | "on" | "off";
  siren_status?: "sound" | "no_sound";
  vpn_url?: string;
  is_local?: boolean;
  sd_status?: number;
  alim_status?: number;
}

// ============================================================
// Constants
// ============================================================

const INTEGRATION_ID = "netatmo_camera";
const SETTINGS_PREFIX = `integration.${INTEGRATION_ID}.`;
const BASE_URL = "https://api.netatmo.com";
const REQUEST_TIMEOUT_MS = 15_000;
// What each supported model needs. The `cameraextnoc2` scopes are absent from
// the developer portal's token generator, which is why the plugin signs in
// through Netatmo's page (spec 002). Unknown names are refused as a whole.
const OAUTH_SCOPES = ["camera", "presence", "camerapro", "cameraextnoc2"].flatMap((family) => [
  `read_${family}`,
  `write_${family}`,
  `access_${family}`,
]);
const REFRESH_MARGIN_S = 300;
// From 1 March 2027 Netatmo allows 100 calls per user per hour, maybe shared
// by all the applications of an account. Three reads at three paces take about 55 of them,
// whatever the number of cameras (R15).
const DEFAULT_POLL_INTERVAL_S = 90; // detections
const MIN_POLL_INTERVAL_S = 90;
/** A state read is due at the first poll after this: 4 min 30 s by default. */
const STATUS_INTERVAL_MS = 4 * 60_000;
/** Names and list of the cameras. */
const HOMES_INTERVAL_MS = 60 * 60_000;
/** The list is not urgent: after a failure it waits, to spare calls in an outage. */
const HOMES_RETRY_MS = 10 * 60_000;
/** Netatmo counts over an hour and does not say when calls are accepted again. */
const LIMIT_PAUSE_MS = 15 * 60_000;
/** Too many calls at once: a shorter matter, unless Netatmo gives a delay. */
const BURST_PAUSE_MS = 60_000;
/** Netatmo's error code for the hourly limit, sent with HTTP 403. */
const LIMIT_ERROR_CODE = 26;
// Netatmo answers 503 now and then and recovers by the next poll. Measured in
// time and not in polls, because the polling interval is a user setting.
const POLL_ALARM_AFTER_MS = 10 * 60_000;
// After an order, the state is read at once, then again after each of these
// waits until it shows what was asked (R13).
const ORDER_READ_WAITS_MS = [0, 1_000, 2_000, 4_000, 8_000];
const POLL_ALARM_ID = `poll-fail:${INTEGRATION_ID}`;
// Local-vs-relay URL freshness is re-checked on its own, faster cycle,
// decoupled from the main state/events poll (spec 001, 2026-08-04 finding:
// Romain's local network path to the camera is intermittently unreachable
// despite being configured to stay open — a real characteristic to design
// around, not a one-off). This re-check only pings the camera/relay
// directly (pingLocal), it never calls the Netatmo REST API, so running it
// well above the main poll rate doesn't add to Netatmo rate-limit
// exposure.
const URL_REFRESH_INTERVAL_MS = 15_000;

// ============================================================
// Device mapping
// ============================================================

function mapCameraToDiscovered(mod: NetatmoModule): DiscoveredDevice {
  const caps = capabilitiesFor(mod.type);

  const data: DiscoveredDevice["data"] = [
    { key: "snapshot_url", type: "text", category: "camera_snapshot_url" },
    { key: "monitoring", type: "boolean", category: "camera_monitoring" },
    { key: "detection", type: "text", category: "camera_detection", enumValues: [...caps.detects] },
  ];
  if (caps.hasHls) {
    data.push({ key: "stream_url", type: "text", category: "camera_stream_url", unit: "hls" });
  }
  const orders: DiscoveredDevice["orders"] = [
    { key: "monitoring", type: "boolean", category: "set_camera_monitoring" },
  ];

  if (caps.hasFloodlight) {
    data.push({
      key: "light_mode",
      type: "enum",
      category: "camera_light_mode",
      enumValues: ["auto", "on", "off"],
    });
    orders.push({
      key: "light_mode",
      type: "enum",
      category: "set_camera_light_mode",
      enumValues: ["auto", "on", "off"],
    });
  }
  if (caps.hasSiren) {
    orders.push({ key: "siren", type: "boolean", category: "trigger_camera_siren" });
  }

  return {
    friendlyName: mod.name || mod.id,
    manufacturer: "Netatmo",
    model: mod.type,
    data,
    orders,
  };
}

// ============================================================
// OAuth + API bridge
// ============================================================

/** Netatmo refuses further calls for a while. */
class NetatmoLimitError extends Error {
  constructor(readonly until: number) {
    const minutes = Math.max(1, Math.ceil((until - Date.now()) / 60_000));
    super(`Netatmo's call limit is reached, next try in ${minutes} min`);
  }
}

class NetatmoBridge {
  /** No read is sent before this time, once Netatmo has reported its limit. */
  private pausedUntil = 0;
  private logger: Logger;
  private clientId: string;
  private clientSecret: string;
  private accessToken: string | null = null;
  private refreshToken: string;
  private tokenExpiresAt = 0;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private tokenFilePath: string;
  private onRefreshTokenUpdated: ((newToken: string) => void) | null = null;

  constructor(
    clientId: string,
    clientSecret: string,
    refreshToken: string,
    logger: Logger,
    tokenFilePath: string,
    onRefreshTokenUpdated?: (newToken: string) => void,
  ) {
    this.logger = logger;
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.refreshToken = refreshToken;
    this.tokenFilePath = tokenFilePath;
    this.onRefreshTokenUpdated = onRefreshTokenUpdated ?? null;
    this.loadTokensFromFile();
  }

  async authenticate(): Promise<void> {
    await this.doRefreshToken();
    this.scheduleRefresh();
  }

  disconnect(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.accessToken = null;
  }

  /** The error to report while the calls are paused, null otherwise. */
  get limit(): NetatmoLimitError | null {
    return Date.now() < this.pausedUntil ? new NetatmoLimitError(this.pausedUntil) : null;
  }

  /** The error of a refused call. Pauses the reads when it is the call limit (R16). */
  private async failure(endpoint: string, res: Response): Promise<Error> {
    const text = await res.text();
    let code: unknown;
    try {
      code = (JSON.parse(text) as { error?: { code?: unknown } }).error?.code;
    } catch {
      /* not JSON: a plain failure */
    }
    if (code !== LIMIT_ERROR_CODE && res.status !== 429) {
      return new Error(`API ${endpoint} failed (${res.status}): ${text}`);
    }
    const asked = Number(res.headers.get("Retry-After")) * 1000;
    const pause = asked > 0 ? asked : code === LIMIT_ERROR_CODE ? LIMIT_PAUSE_MS : BURST_PAUSE_MS;
    this.pausedUntil = Date.now() + pause;
    this.logger.warn({ endpoint, status: res.status, pauseMs: pause }, "Netatmo call limit reached, reads paused");
    return new NetatmoLimitError(this.pausedUntil);
  }

  async getHomesData(): Promise<{ body: { homes: NetatmoHome[] } }> {
    return this.apiPost("/api/homesdata", {});
  }

  async getHomeStatus(homeId: string): Promise<{ body: { home: { id: string; modules: NetatmoModuleStatus[] } } }> {
    return this.apiPost("/api/homestatus", { home_id: homeId });
  }

  /** `POST api/setstate` — confirmed live (2026-08-04): requires a raw
   * JSON body (unlike the other endpoints below, which are form-encoded),
   * and the `home: { id, modules: [...] }` wrapper is required for
   * `monitoring` too, not just `floodlight`/`siren_status`. A per-module
   * `body.errors` entry comes with HTTP 200 and a top-level `status: "ok"`.
   * Code 7 (`"Already on"`) is not a failure; any other entry is a refusal
   * and throws (R14). */
  async setState(homeId: string, moduleId: string, patch: Record<string, unknown>): Promise<void> {
    if (this.accessToken && this.tokenExpiresAt > 0 && Date.now() > this.tokenExpiresAt - 60_000) {
      await this.doRefreshToken();
    }
    const res = await this.rawFetch(`${BASE_URL}/api/setstate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ home: { id: homeId, modules: [{ id: moduleId, ...patch }] } }),
    });
    if (!res.ok) throw await this.failure("/api/setstate", res);
    const data = (await res.json()) as {
      body?: { errors?: { id: string; command: string; code: number; message: string }[] };
    };
    const refusal = data.body?.errors?.find((e) => e.code !== 7);
    if (refusal) throw new Error(`Netatmo refused the order: ${refusal.message} (code ${refusal.code})`);
  }

  /** The recent events of the whole home, in one call whatever the number of
   * cameras: Netatmo answers with the same list when asked for one of them.
   * There is no server-side "since" filter (unlike `geteventsuntil`'s
   * `event_id` cursor), so the caller drops the ids it has already seen. */
  async getEvents(homeId: string): Promise<NetatmoTopEvent[]> {
    const res = await this.apiPost<{ body: { home: { events: NetatmoTopEvent[] } } }>("/api/getevents", {
      home_id: homeId,
    });
    return res.body?.home?.events ?? [];
  }

  /** Resolve the camera's LAN-local base URL, when the plugin (running on
   * the Sowel host) can actually reach it.
   *
   * Confirmed live (2026-08-04): `{vpn_url}/command/ping` returns whatever
   * `local_url` the camera last reported to Netatmo's cloud — this is the
   * camera's own belief about its LAN address, unconditionally, NOT a
   * reachability check from the caller's position. On Romain's setup the
   * dev VM and the camera are on different subnets with no route between
   * them, so blindly trusting `local_url` produced an address the VM
   * can't fetch at all (confirmed: even `curl` from the VM host times out
   * against it, not just from inside the container).
   *
   * So this now verifies reachability with a second, direct ping against
   * the candidate `local_url` itself before trusting it — falls back to
   * `vpn_url` (always reachable, it's Netatmo's relay) on any failure,
   * exactly as before. */
  async pingLocal(vpnUrl: string): Promise<string | null> {
    const candidate = await this.pingOnce(`${vpnUrl}/command/ping`);
    if (!candidate) return null;
    const verified = await this.pingOnce(`${candidate}/command/ping`);
    return verified ? candidate : null;
  }

  private async pingOnce(pingUrl: string): Promise<string | null> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2_000);
      try {
        const res = await fetch(pingUrl, { signal: controller.signal });
        if (!res.ok) return null;
        const data = (await res.json()) as { local_url?: string };
        return data.local_url ?? null;
      } finally {
        clearTimeout(timeout);
      }
    } catch {
      return null;
    }
  }

  private async doRefreshToken(): Promise<void> {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: this.refreshToken,
      client_id: this.clientId,
      client_secret: this.clientSecret,
    });
    const res = await this.rawFetch(`${BASE_URL}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Token refresh failed (${res.status}): ${text}`);
    }
    const data = (await res.json()) as NetatmoTokenResponse;
    this.accessToken = data.access_token;
    this.refreshToken = data.refresh_token;
    this.tokenExpiresAt = Date.now() + data.expires_in * 1000;
    this.saveTokensToFile();
    if (this.onRefreshTokenUpdated) this.onRefreshTokenUpdated(data.refresh_token);
    this.logger.info({ expiresIn: data.expires_in }, "Access token refreshed");
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    const msUntilRefresh = Math.max(this.tokenExpiresAt - Date.now() - REFRESH_MARGIN_S * 1000, 60_000);
    this.refreshTimer = setTimeout(async () => {
      try {
        await this.doRefreshToken();
        this.scheduleRefresh();
      } catch (err) {
        this.logger.warn({ err } as Record<string, unknown>, "Token refresh failed, retrying in 30s");
        this.refreshTimer = setTimeout(async () => {
          try {
            await this.doRefreshToken();
            this.scheduleRefresh();
          } catch (e) {
            this.logger.error({ err: e } as Record<string, unknown>, "Token refresh retry failed");
          }
        }, 30_000);
      }
    }, msUntilRefresh);
  }

  private loadTokensFromFile(): void {
    try {
      if (fs.existsSync(this.tokenFilePath)) {
        const saved = JSON.parse(fs.readFileSync(this.tokenFilePath, "utf-8")) as {
          refreshToken?: string;
          accessToken?: string;
          expiresAt?: number;
        };
        // The settings hold the reference: a file left by an earlier sign-in
        // must not bring its token back (spec 002, R5).
        if (saved.refreshToken !== this.refreshToken) return;
        if (saved.accessToken && saved.expiresAt && saved.expiresAt > Date.now()) {
          this.accessToken = saved.accessToken;
          this.tokenExpiresAt = saved.expiresAt;
        }
      }
    } catch {
      /* no saved tokens */
    }
  }

  private saveTokensToFile(): void {
    try {
      const dir = path.dirname(this.tokenFilePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        this.tokenFilePath,
        JSON.stringify({
          refreshToken: this.refreshToken,
          accessToken: this.accessToken,
          expiresAt: this.tokenExpiresAt,
        }),
        { mode: 0o600 },
      );
      // `mode` only applies to a file being created.
      fs.chmodSync(this.tokenFilePath, 0o600);
    } catch (err) {
      this.logger.error({ err } as Record<string, unknown>, "Failed to persist tokens");
    }
  }

  private async apiPost<T>(endpoint: string, params: Record<string, unknown>): Promise<T> {
    if (this.limit) throw this.limit;
    if (this.accessToken && this.tokenExpiresAt > 0 && Date.now() > this.tokenExpiresAt - 60_000) {
      await this.doRefreshToken();
    }
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) body.set(k, String(v));
    }
    const res = await this.rawFetch(`${BASE_URL}${endpoint}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
    });
    if (!res.ok) throw await this.failure(endpoint, res);
    return (await res.json()) as T;
  }

  private async rawFetch(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
  }
}

// ============================================================
// Plugin implementation
// ============================================================

class NetatmoCameraPlugin implements IntegrationPlugin {
  readonly id = INTEGRATION_ID;
  readonly name = "Netatmo Camera";
  readonly description = "Netatmo Security cameras — snapshot, live view, monitoring, spot light, detections";
  readonly icon = "Camera";
  readonly apiVersion = 2;

  private logger: Logger;
  private eventBus: EventBus;
  private settingsManager: SettingsManager;
  private deviceManager: DeviceManager;
  private bridge: NetatmoBridge | null = null;
  private status: IntegrationStatus = "disconnected";
  private homeId = "";
  private pollIntervalMs = DEFAULT_POLL_INTERVAL_S * 1000;
  private pollInterval: ReturnType<typeof setInterval> | null = null;
  private urlRefreshInterval: ReturnType<typeof setInterval> | null = null;
  private lastPollAt: string | null = null;
  private polling = false;
  /** When the list of cameras is due again, and when their state was last read. */
  private homesDueAt = 0;
  private statusReadAt = 0;
  // `homestatus` reads are numbered: an answer older than the one already
  // published is dropped, or a slow poll would undo what an order just read.
  private statusAsked = 0;
  private statusPublished = 0;
  /** Last order per camera and key: a newer one ends the wait of the previous. */
  private orderWaits = new Map<string, symbol>();
  /** The current run of failed polls, null when the last one succeeded. */
  private failing: { since: number; count: number } | null = null;
  private alarmRaised = false;
  private retryTimeout: ReturnType<typeof setTimeout> | null = null;
  private retryCount = 0;
  private dataDir: string;

  // Camera tracking: sourceDeviceId (friendly name used with deviceManager) -> Netatmo module id + home id
  private cameraModuleIds = new Map<string, string>();
  private seenEventIds = new Map<string, Set<string>>(); // per camera module id
  // vpn_url per module id, captured on each full poll — lets the faster
  // URL-refresh cycle re-check local reachability without calling
  // homestatus again.
  private cameraVpnUrls = new Map<string, { type: string; vpnUrl: string }>();

  constructor(deps: PluginDeps) {
    this.logger = deps.logger;
    this.eventBus = deps.eventBus;
    this.settingsManager = deps.settingsManager;
    this.deviceManager = deps.deviceManager;
    this.dataDir = path.resolve(deps.pluginDir, "..", "..", "data");
  }

  getStatus(): IntegrationStatus {
    if (!this.isConfigured()) return "not_configured";
    if (this.status === "connected" && this.alarmRaised) return "error";
    return this.status;
  }

  isConfigured(): boolean {
    return (
      Boolean(this.getSetting("client_id")) &&
      Boolean(this.getSetting("client_secret")) &&
      Boolean(this.getSetting("refresh_token"))
    );
  }

  getSettingsSchema(): IntegrationSettingDef[] {
    return [
      { key: "client_id", label: "Client ID", type: "text", required: true, placeholder: "From dev.netatmo.com" },
      { key: "client_secret", label: "Client Secret", type: "password", required: true },
      {
        key: "redirect_uri",
        label: "Redirect URI",
        type: "text",
        required: true,
        placeholder: "http://your-sowel-address/api/v1/plugins/netatmo_camera/oauth/callback",
      },
      {
        key: "refresh_token",
        label: "Refresh Token (filled in when you connect)",
        type: "password",
        required: false,
        placeholder: "Leave empty",
      },
      {
        key: "polling_interval",
        label: "Polling interval (seconds)",
        type: "number",
        required: false,
        defaultValue: String(DEFAULT_POLL_INTERVAL_S),
        placeholder: `Min ${MIN_POLL_INTERVAL_S}, default ${DEFAULT_POLL_INTERVAL_S}`,
      },
    ];
  }

  async start(options?: { pollOffset?: number }): Promise<void> {
    this.stopPolling();
    this.failing = null;
    if (this.bridge) {
      this.bridge.disconnect();
      this.bridge = null;
    }

    if (!this.isConfigured()) {
      this.status = "not_configured";
      return;
    }

    const clientId = this.getSetting("client_id")!;
    const clientSecret = this.getSetting("client_secret")!;
    const refreshToken = this.getSetting("refresh_token")!;
    const pollingIntervalSec = parseInt(this.getSetting("polling_interval") ?? String(DEFAULT_POLL_INTERVAL_S), 10);
    this.pollIntervalMs =
      (isNaN(pollingIntervalSec) ? DEFAULT_POLL_INTERVAL_S : Math.max(pollingIntervalSec, MIN_POLL_INTERVAL_S)) *
      1000;

    try {
      this.bridge = new NetatmoBridge(
        clientId,
        clientSecret,
        refreshToken,
        this.logger,
        path.join(this.dataDir, "netatmo-camera-tokens.json"),
        (newToken) => {
          this.settingsManager.set(`${SETTINGS_PREFIX}refresh_token`, newToken);
        },
      );

      await this.bridge.authenticate();

      const homesData = await this.bridge.getHomesData();
      const homes = homesData.body.homes;
      if (homes.length === 0) throw new Error("No homes found");
      this.homeId = homes[0].id;
      this.logger.info({ homeId: this.homeId, homeName: homes[0].name }, "Using Netatmo home");

      this.seenEventIds.clear();
      this.discoverCameras(homes);
      this.statusReadAt = 0;
      await this.poll();

      const offset = options?.pollOffset ?? 0;
      const startInterval = () => {
        this.pollInterval = setInterval(() => this.safePoll(), this.pollIntervalMs);
        this.urlRefreshInterval = setInterval(() => this.safeRefreshUrls(), URL_REFRESH_INTERVAL_MS);
      };
      if (offset > 0) {
        setTimeout(startInterval, offset);
      } else {
        startInterval();
      }

      this.status = "connected";
      this.retryCount = 0;
      this.eventBus.emit({ type: "system.integration.connected", integrationId: this.id });
      this.logger.info({ pollIntervalMs: this.pollIntervalMs }, "Netatmo Camera started");
    } catch (err) {
      this.status = "error";
      this.logger.error({ err } as Record<string, unknown>, "Failed to start Netatmo Camera");
      this.scheduleRetry(err instanceof NetatmoLimitError ? err.until - Date.now() : 0);
    }
  }

  async stop(): Promise<void> {
    this.cancelRetry();
    this.stopPolling();
    if (this.bridge) {
      this.bridge.disconnect();
      this.bridge = null;
    }
    this.status = "disconnected";
    this.eventBus.emit({ type: "system.integration.disconnected", integrationId: this.id });
    this.logger.info("Netatmo Camera stopped");
  }

  getOAuthUrl(): string | null {
    const clientId = this.getSetting("client_id");
    const redirectUri = this.getSetting("redirect_uri");
    if (!clientId || !redirectUri) return null;
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: OAUTH_SCOPES.join(" "),
      response_type: "code",
    });
    return `${BASE_URL}/oauth2/authorize?${params.toString()}`;
  }

  async handleOAuthCallback(code: string): Promise<void> {
    const clientId = this.getSetting("client_id");
    const clientSecret = this.getSetting("client_secret");
    const redirectUri = this.getSetting("redirect_uri");
    if (!clientId || !clientSecret || !redirectUri) {
      throw new Error("Fill in the client ID, client secret and redirect URI first");
    }

    const res = await fetch(`${BASE_URL}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
        scope: OAUTH_SCOPES.join(" "),
      }).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      this.logger.warn({ status: res.status }, "Netatmo refused the sign-in");
      throw new Error(
        `Netatmo refused the sign-in (${res.status}): check the client secret and the redirect URI`,
      );
    }
    const tokens = (await res.json()) as NetatmoTokenResponse;
    this.settingsManager.set(`${SETTINGS_PREFIX}refresh_token`, tokens.refresh_token);
    this.logger.info("Signed in to Netatmo");

    this.cancelRetry();
    this.retryCount = 0;
    await this.start();
  }

  async executeOrder(device: Device, orderKey: string, value: unknown): Promise<void> {
    if (!this.bridge) throw new Error("Not connected");
    const moduleId = this.cameraModuleIds.get(device.sourceDeviceId) ?? device.sourceDeviceId;

    switch (orderKey) {
      case "monitoring":
        await this.sendOrder(moduleId, { monitoring: value ? "on" : "off" });
        return;
      case "light_mode":
        await this.sendOrder(moduleId, { floodlight: value as NetatmoModuleStatus["floodlight"] });
        return;
      default:
        throw new Error(`Unknown order: ${orderKey}`);
    }
  }

  private async sendOrder(
    moduleId: string,
    patch: Pick<NetatmoModuleStatus, "monitoring"> | Pick<NetatmoModuleStatus, "floodlight">,
  ): Promise<void> {
    await this.bridge!.setState(this.homeId, moduleId, patch);
    // Not awaited: Netatmo took the order, the caller need not wait for the camera.
    void this.readUntilApplied(moduleId, patch);
  }

  /** Reads the cameras until one shows what an order asked, so that Sowel does
   * not wait for the next poll to say so (R13). Never throws. */
  private async readUntilApplied(moduleId: string, patch: Partial<NetatmoModuleStatus>): Promise<void> {
    const bridge = this.bridge;
    const [key, wanted] = Object.entries(patch)[0] as [keyof NetatmoModuleStatus, unknown];
    const waitKey = `${moduleId}:${key}`;
    const wait = Symbol(waitKey);
    this.orderWaits.set(waitKey, wait);
    const current = () => this.bridge === bridge && this.orderWaits.get(waitKey) === wait;
    const sentAt = Date.now();

    for (const [i, ms] of ORDER_READ_WAITS_MS.entries()) {
      if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
      if (!current()) return;
      try {
        const modules = await this.pollCameraStatus();
        if (!current()) return;
        if (modules.find((m) => m.id === moduleId)?.[key] === wanted) {
          this.orderWaits.delete(waitKey);
          this.logger.info({ moduleId, key, wanted, afterMs: Date.now() - sentAt, reads: i + 1 }, "Order applied");
          return;
        }
      } catch (err) {
        this.logger.debug({ err } as Record<string, unknown>, "Camera state read failed after an order");
      }
    }
    if (!current()) return;
    this.orderWaits.delete(waitKey);
    this.statusReadAt = 0; // the next poll reads the states, without waiting for their turn
    this.logger.warn({ moduleId, key, wanted, afterMs: Date.now() - sentAt }, "Order accepted but not applied yet");
  }

  async refresh(): Promise<void> {
    if (!this.bridge || this.status !== "connected") throw new Error("Not connected");
    if (this.bridge.limit) throw this.bridge.limit;
    await this.poll(true);
  }

  getPollingInfo(): { lastPollAt: string; intervalMs: number } | null {
    if (!this.lastPollAt) return null;
    return { lastPollAt: this.lastPollAt, intervalMs: this.pollIntervalMs };
  }

  // ============================================================
  // Polling
  // ============================================================

  /** Reads the detections, and at a slower pace the states and the list of
   * cameras (R15). `all` reads everything now. */
  private async poll(all = false): Promise<void> {
    const bridge = this.bridge;
    // While the calls are paused, nothing is tried, so nothing fails either.
    if (this.polling || !bridge || bridge.limit) return;
    this.polling = true;

    try {
      const now = Date.now();
      this.lastPollAt = new Date(now).toISOString();

      const reads: [string, () => Promise<unknown>][] = [["events", () => this.pollEvents()]];
      if (all || now - this.statusReadAt >= STATUS_INTERVAL_MS) {
        reads.unshift(["states", () => this.pollCameraStatus()]);
      }
      if (all || now >= this.homesDueAt) {
        this.homesDueAt = now + HOMES_RETRY_MS;
        reads.unshift(["cameras", async () => this.discoverCameras((await bridge.getHomesData()).body.homes)]);
      }

      const failures: { read: string; err: unknown }[] = [];
      let answered = false;
      for (const [read, run] of reads) {
        try {
          await run();
          answered = true;
        } catch (err) {
          failures.push({ read, err });
        }
        // A poll cut short by a stop or a restart says nothing about Netatmo.
        if (this.bridge !== bridge) return;
        if (bridge.limit) break;
      }

      // One read refused on its own is not an outage.
      if (!answered) return this.onPollFailure(failures[0].err);
      for (const { read, err } of failures) this.logger.warn({ err, read }, "Netatmo read failed");
      this.onPollSuccess();
    } finally {
      this.polling = false;
    }
  }

  private onPollSuccess(): void {
    this.failing = null;
    if (!this.alarmRaised) return;
    this.alarmRaised = false;
    this.eventBus.emit({
      type: "system.alarm.resolved",
      alarmId: POLL_ALARM_ID,
      source: "Netatmo Camera",
      message: "Communication rétablie",
    });
  }

  /** Raises the alarm once per outage. An alarm still open when the plugin is
   * restarted stays open until a poll succeeds; Sowel closes it on unload. */
  private onPollFailure(err: unknown): void {
    const now = Date.now();
    this.failing ??= { since: now, count: 0 };
    this.failing.count++;

    // Two failures at least: with a long interval, the first one proves nothing.
    const lasting = this.failing.count >= 2 && now - this.failing.since >= POLL_ALARM_AFTER_MS;
    if (!this.alarmRaised && !lasting) {
      this.logger.warn({ err } as Record<string, unknown>, "Camera poll failed, trying again at the next one");
      return;
    }

    this.logger.error({ err } as Record<string, unknown>, "Camera poll cycle failed");
    if (this.alarmRaised) return;
    this.alarmRaised = true;
    this.eventBus.emit({
      type: "system.alarm.raised",
      alarmId: POLL_ALARM_ID,
      level: "error",
      source: "Netatmo Camera",
      message: `Poll en échec : ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  private discoverCameras(homes: NetatmoHome[]): void {
    const home = homes.find((h) => h.id === this.homeId);
    if (!home) throw new Error(`Home ${this.homeId} not found`);

    const activeIds = new Set<string>();

    for (const mod of home.modules ?? []) {
      if (!isSupportedCameraType(mod.type)) continue;

      const discovered = mapCameraToDiscovered(mod);
      this.deviceManager.upsertFromDiscovery(INTEGRATION_ID, INTEGRATION_ID, discovered);

      const name = mod.name || mod.id;
      this.cameraModuleIds.set(name, mod.id);
      activeIds.add(name);
    }

    this.deviceManager.removeStaleDevices(INTEGRATION_ID, activeIds);
    this.homesDueAt = Date.now() + HOMES_INTERVAL_MS;
  }

  /** Publishes the state of the cameras, and returns what Netatmo answered. */
  private async pollCameraStatus(): Promise<NetatmoModuleStatus[]> {
    const asked = ++this.statusAsked;
    const status = await this.bridge!.getHomeStatus(this.homeId);
    const modules = status.body.home.modules;
    if (asked < this.statusPublished) return modules;
    this.statusPublished = asked;
    this.statusReadAt = Date.now();

    const cameras = modules.flatMap((mod) => {
      if (!isSupportedCameraType(mod.type)) return [];
      const name = [...this.cameraModuleIds.entries()].find(([, id]) => id === mod.id)?.[0];
      return name ? [{ mod, name }] : [];
    });
    // The states first, all at once: the media addresses below can take
    // seconds, and a newer read may publish in the meantime.
    for (const { mod, name } of cameras) {
      const state: Record<string, unknown> = {};
      if (mod.monitoring !== undefined) state.monitoring = mod.monitoring === "on";
      if (mod.floodlight !== undefined) state.light_mode = mod.floodlight;
      if (Object.keys(state).length > 0) this.deviceManager.updateDeviceData(INTEGRATION_ID, name, state);
    }
    for (const { mod, name } of cameras) {
      if (!mod.vpn_url) continue;
      this.cameraVpnUrls.set(mod.id, { type: mod.type, vpnUrl: mod.vpn_url });
      this.deviceManager.updateDeviceData(INTEGRATION_ID, name, await this.mediaUrls(mod.type, mod.vpn_url));
    }
    return modules;
  }

  private async pollEvents(): Promise<void> {
    const topEvents = await this.bridge!.getEvents(this.homeId);
    for (const [friendlyName, moduleId] of this.cameraModuleIds) {
      const flat = detectionsOf(topEvents, moduleId);

      // Sowel dates a value from its arrival, so a detection made before the
      // first read would look like it just happened, and could trigger a
      // recipe. The first read only notes what is already there (spec 002, R11).
      const seen = this.seenEventIds.get(moduleId);
      if (!seen) {
        this.seenEventIds.set(moduleId, new Set(flat.map((e) => e.id)));
        continue;
      }
      const fresh = newEvents(flat, seen);

      for (const event of fresh) {
        this.deviceManager.updateDeviceData(INTEGRATION_ID, friendlyName, { detection: event.type }, event.time);
        seen.add(event.id);
      }

      // Bound memory: keep only the most recent ids.
      if (seen.size > 500) {
        const sorted = flat.filter((e) => seen.has(e.id)).sort((a, b) => b.time - a.time);
        seen.clear();
        for (const e of sorted.slice(0, 200)) seen.add(e.id);
      }
    }
  }

  private safePoll(): void {
    this.poll().catch((err) => this.logger.error({ err } as Record<string, unknown>, "Poll failed"));
  }

  // ============================================================
  // Retry + helpers
  // ============================================================

  private scheduleRetry(minDelayMs = 0): void {
    this.cancelRetry();
    this.retryCount++;
    const delaySec = Math.max(Math.min(30 * Math.pow(2, this.retryCount - 1), 600), Math.ceil(minDelayMs / 1000));
    this.logger.warn({ retryCount: this.retryCount, delaySec }, "Scheduling retry");
    this.retryTimeout = setTimeout(() => {
      this.retryTimeout = null;
      this.start().catch((err) => this.logger.error({ err } as Record<string, unknown>, "Retry failed"));
    }, delaySec * 1000);
  }

  private cancelRetry(): void {
    if (this.retryTimeout) {
      clearTimeout(this.retryTimeout);
      this.retryTimeout = null;
    }
  }

  private stopPolling(): void {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
    if (this.urlRefreshInterval) {
      clearInterval(this.urlRefreshInterval);
      this.urlRefreshInterval = null;
    }
  }

  private safeRefreshUrls(): void {
    this.refreshLocalUrls().catch((err) =>
      this.logger.warn({ err } as Record<string, unknown>, "URL refresh failed"),
    );
  }

  /** Re-checks local reachability for each known camera and updates
   * camera_snapshot_url/camera_stream_url if the resolved base changed —
   * runs on its own faster cycle (URL_REFRESH_INTERVAL_MS), independent
   * of the main poll. Only pings the camera/relay directly, no Netatmo
   * REST API calls, so this is cheap to run often. */
  private async refreshLocalUrls(): Promise<void> {
    if (!this.bridge) return;
    for (const [friendlyName, moduleId] of this.cameraModuleIds) {
      const known = this.cameraVpnUrls.get(moduleId);
      // Only the relay serves these models: nothing to check again.
      if (!known || !capabilitiesFor(known.type).hasHls) continue;
      this.deviceManager.updateDeviceData(
        INTEGRATION_ID,
        friendlyName,
        await this.mediaUrls(known.type, known.vpnUrl),
      );
    }
  }

  /** The addresses Sowel fetches the camera's media from. */
  private async mediaUrls(type: string, vpnUrl: string): Promise<Record<string, string>> {
    if (!capabilitiesFor(type).hasHls) return { snapshot_url: `${vpnUrl}/live/snapshot_720.jpg` };
    const base = (await this.bridge?.pingLocal(vpnUrl)) ?? vpnUrl;
    return {
      snapshot_url: `${base}/live/snapshot_720.jpg`,
      stream_url: `${base}/live/files/high/index.m3u8`,
    };
  }

  private getSetting(key: string): string | undefined {
    return this.settingsManager.get(`${SETTINGS_PREFIX}${key}`);
  }
}

// ============================================================
// Plugin entry point
// ============================================================

export function createPlugin(deps: PluginDeps): IntegrationPlugin {
  return new NetatmoCameraPlugin(deps);
}
