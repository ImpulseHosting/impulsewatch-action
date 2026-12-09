import { appendFileSync } from "node:fs";

const DEFAULT_API_BASE_URL = "https://api.impulsewatch.io";
const DEFAULT_HEARTBEAT_BASE_URL = "https://hb.impulsewatch.io";

function getInput(name, fallback = "") {
  const key = `INPUT_${name.replace(/ /g, "_").toUpperCase()}`;
  const val = process.env[key];
  return val !== undefined && val !== "" ? val.trim() : fallback;
}

function setOutput(name, value) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (outPath) {
    // Strip CR/LF and NUL characters so API responses cannot inject extra GITHUB_OUTPUT keys (Mythos §5).
    const cleanName = String(name || "").replace(/[^a-zA-Z0-9_-]/g, "");
    const cleanVal = String(value ?? "").replace(/[\r\n\0]+/g, " ").trim();
    if (cleanName) {
      appendFileSync(outPath, `${cleanName}=${cleanVal}\n`, "utf8");
    }
  }
}

function safeId(id, label = "id") {
  const clean = String(id || "").trim();
  if (!clean || !/^[a-zA-Z0-9._-]{1,128}$/.test(clean) || clean.includes("..")) {
    throw new TypeError(`Invalid ${label}`);
  }
  return encodeURIComponent(clean);
}

async function apiRequest(fetchImpl, baseUrl, apiKey, method, path, body = undefined) {
  if (!apiKey) throw new Error("api_key input (or IMPULSEWATCH_API_KEY) is required.");
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
    "User-Agent": "impulsewatch-github-action/1.0.1",
  };
  const init = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}${path}`, init);
  const text = await res.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!res.ok) {
    const msg = (parsed && typeof parsed === "object" && (parsed.error || parsed.message)) || `HTTP ${res.status}`;
    throw new Error(`ImpulseWatch API HTTP ${res.status}: ${msg}`);
  }
  return parsed;
}

export async function runAction(opts = {}) {
  const action = (opts.action ?? getInput("action")).toLowerCase();
  const apiKey = opts.apiKey ?? getInput("api_key", process.env.IMPULSEWATCH_API_KEY || "");
  const baseUrl = opts.baseUrl ?? getInput("api_base_url", DEFAULT_API_BASE_URL);
  const heartbeatBaseUrl = opts.heartbeatBaseUrl ?? DEFAULT_HEARTBEAT_BASE_URL;
  const fetchImpl = opts.fetch ?? globalThis.fetch;

  if (action === "heartbeat-ping") {
    const token = opts.heartbeatToken ?? getInput("heartbeat_token");
    if (!token) throw new Error("heartbeat_token input is required for heartbeat-ping");
    const res = await fetchImpl(`${heartbeatBaseUrl.replace(/\/+$/, "")}/ping/${safeId(token, "heartbeat_token")}`, {
      method: "POST",
      headers: { "User-Agent": "impulsewatch-github-action/1.0.1" },
    });
    if (!res.ok) throw new Error(`Heartbeat ping failed with HTTP ${res.status}`);
    return { ok: true, action };
  }

  if (action === "maintenance-start") {
    const title = opts.title ?? getInput("title", "CI/CD Deployment");
    const mins = Math.max(1, Math.min(240, parseInt(opts.durationMinutes ?? getInput("duration_minutes", "15"), 10) || 15));
    const idsRaw = opts.monitorIds ?? getInput("monitor_ids", "");
    const monitorIds = idsRaw ? idsRaw.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const now = new Date();
    const ends = new Date(now.getTime() + mins * 60 * 1000);
    const created = await apiRequest(fetchImpl, baseUrl, apiKey, "POST", "/v1/maintenance-windows", {
      title,
      starts_at: now.toISOString(),
      ends_at: ends.toISOString(),
      monitor_ids: monitorIds,
      message: "Automated CI/CD deployment maintenance window",
    });
    const windowId = String(created?.id || created?.window?.id || "");
    if (windowId) setOutput("window_id", windowId);
    return { ok: true, action, windowId };
  }

  if (action === "maintenance-end") {
    const windowId = opts.windowId ?? getInput("window_id");
    if (!windowId) throw new Error("window_id input is required for maintenance-end");
    await apiRequest(fetchImpl, baseUrl, apiKey, "DELETE", `/v1/maintenance-windows/${safeId(windowId, "window_id")}`);
    return { ok: true, action, windowId };
  }

  if (action === "wait-healthy") {
    const idsRaw = opts.monitorIds ?? getInput("monitor_ids", "");
    const targetIds = new Set(idsRaw ? idsRaw.split(",").map((s) => s.trim()).filter(Boolean) : []);
    const res = await apiRequest(fetchImpl, baseUrl, apiKey, "GET", "/v1/monitors");
    const monitors = Array.isArray(res?.monitors) ? res.monitors : Array.isArray(res) ? res : [];
    const checked = targetIds.size > 0 ? monitors.filter((m) => targetIds.has(String(m.id))) : monitors;
    const unhealthy = checked.filter((m) => String(m.status || "").toLowerCase() !== "up");
    if (unhealthy.length > 0) {
      setOutput("healthy", "false");
      throw new Error(
        `Post-deploy health gate failed: ${unhealthy.map((m) => `${m.name || m.id} (${m.status})`).join(", ")}`,
      );
    }
    setOutput("healthy", "true");
    return { ok: true, action, checkedCount: checked.length, healthy: true };
  }

  throw new Error(`Unsupported action "${action}". Expected maintenance-start, maintenance-end, heartbeat-ping, or wait-healthy.`);
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  runAction().catch((err) => {
    console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
