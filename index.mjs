import { appendFileSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

async function apiRequest(fetchImpl, baseUrl, apiKey, method, path, body = undefined, timeoutMs = 20000) {
  if (!apiKey) throw new Error("api_key input (or IMPULSEWATCH_API_KEY) is required.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
      "User-Agent": "impulsewatch-github-action/1.1.0",
    };
    const init = { method, headers, signal: controller.signal };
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
  } finally {
    clearTimeout(timer);
  }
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
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await fetchImpl(`${heartbeatBaseUrl.replace(/\/+$/, "")}/ping/${safeId(token, "heartbeat_token")}`, {
        method: "POST",
        headers: { "User-Agent": "impulsewatch-github-action/1.1.0" },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`Heartbeat ping failed with HTTP ${res.status}`);
      return { ok: true, action };
    } finally {
      clearTimeout(timer);
    }
  }

  if (action === "maintenance-start") {
    const windowName = opts.name ?? opts.title ?? (getInput("name") || getInput("title", "CI/CD Deployment"));
    const mins = Math.max(1, Math.min(240, parseInt(opts.durationMinutes ?? getInput("duration_minutes", "15"), 10) || 15));
    const idsRaw = opts.monitorIds ?? getInput("monitor_ids", "");
    const monitorIds = idsRaw ? idsRaw.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const now = new Date();
    const ends = new Date(now.getTime() + mins * 60 * 1000);
    const created = await apiRequest(fetchImpl, baseUrl, apiKey, "POST", "/v1/maintenance-windows", {
      name: windowName,
      starts_at: now.toISOString(),
      ends_at: ends.toISOString(),
      monitor_ids: monitorIds,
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
    const rawTimeout = parseInt(String(opts.timeoutSeconds ?? getInput("timeout_seconds", "60")), 10);
    const timeoutSec = Number.isFinite(rawTimeout) ? Math.max(1, Math.min(600, rawTimeout)) : 60;
    const pollIntervalMs = Math.max(10, Number(opts.pollIntervalMs ?? 5000) || 5000);
    const deadline = Date.now() + timeoutSec * 1000;
    let lastUnhealthy = [];
    while (true) {
      const res = await apiRequest(fetchImpl, baseUrl, apiKey, "GET", "/v1/monitors");
      const monitors = Array.isArray(res?.monitors) ? res.monitors : Array.isArray(res) ? res : [];
      const checked = targetIds.size > 0 ? monitors.filter((m) => targetIds.has(String(m.id))) : monitors;
      const unhealthy = checked.filter((m) => String(m.status || "").toLowerCase() !== "up");
      lastUnhealthy = unhealthy;
      if (unhealthy.length === 0) {
        setOutput("healthy", "true");
        return { ok: true, action, checkedCount: checked.length, healthy: true };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, remaining)));
    }
    setOutput("healthy", "false");
    throw new Error(
      `Post-deploy health gate failed after ${timeoutSec}s: ${lastUnhealthy.map((m) => `${m.name || m.id} (${m.status})`).join(", ")}`,
    );
  }

  if (action === "record-deploy") {
    const repoFallback = String(process.env.GITHUB_REPOSITORY || "").split("/").pop() || "service";
    const service = opts.service ?? getInput("service", repoFallback);
    const environment = opts.environment ?? getInput("environment", "production");
    const commitSha = opts.commitSha ?? getInput("commit_sha", process.env.GITHUB_SHA || "");
    const prNumber = parseInt(String(opts.prNumber ?? getInput("pr_number", "0")), 10) || 0;
    const prTitle = opts.prTitle ?? getInput("pr_title", "");
    const author = opts.author ?? getInput("author", process.env.GITHUB_ACTOR || "");
    const filesRaw = opts.changedFiles ?? getInput("changed_files", "");
    const changedFiles = Array.isArray(filesRaw)
      ? filesRaw.map((s) => String(s).trim()).filter(Boolean)
      : String(filesRaw).split(",").map((s) => s.trim()).filter(Boolean);
    const diffSummary = opts.diffSummary ?? getInput("diff_summary", "");
    const idsRaw = opts.monitorIds ?? getInput("monitor_ids", "");
    const monitorIds = Array.isArray(idsRaw)
      ? idsRaw.map((s) => String(s).trim()).filter(Boolean)
      : String(idsRaw).split(",").map((s) => s.trim()).filter(Boolean);

    const created = await apiRequest(fetchImpl, baseUrl, apiKey, "POST", "/v1/deploys", {
      service,
      environment,
      commit_sha: commitSha,
      pr_number: prNumber,
      pr_title: prTitle,
      author,
      changed_files: changedFiles,
      diff_summary: diffSummary,
      monitor_ids: monitorIds,
    });
    const deployId = String(created?.deploy?.id || created?.id || "");
    if (deployId) setOutput("deploy_id", deployId);
    return { ok: true, action, deployId, deploy: created?.deploy || created };
  }

  if (action === "post-deploy-guard") {
    const waitSec = Math.max(0, Math.min(600, parseInt(String(opts.guardWaitSeconds ?? getInput("guard_wait_seconds", "0")), 10) || 0));
    if (waitSec > 0) {
      await new Promise((r) => setTimeout(r, waitSec * 1000));
    }
    const idsRaw = opts.monitorIds ?? getInput("monitor_ids", "");
    const targetIds = new Set(
      (Array.isArray(idsRaw) ? idsRaw : String(idsRaw).split(",")).map((s) => String(s).trim()).filter(Boolean),
    );
    const deployId = opts.deployId ?? getInput("deploy_id", "");
    const analyzeOnFail = String(opts.analyzeOnFailure ?? getInput("analyze_on_failure", "true")).toLowerCase() !== "false";

    const [incRes, anomRes] = await Promise.all([
      apiRequest(fetchImpl, baseUrl, apiKey, "GET", "/v1/incidents?status=open&limit=20"),
      apiRequest(fetchImpl, baseUrl, apiKey, "GET", "/v1/anomalies?status=open&limit=20").catch(() => ({ anomalies: [] })),
    ]);
    const openIncidents = (Array.isArray(incRes?.incidents) ? incRes.incidents : []).filter((inc) => {
      if (inc.resolved_at) return false;
      if (targetIds.size === 0) return true;
      if (inc.monitor_id && targetIds.has(String(inc.monitor_id))) return true;
      return Array.isArray(inc.affected_monitor_ids) && inc.affected_monitor_ids.some((id) => targetIds.has(String(id)));
    });
    const severeAnoms = (Array.isArray(anomRes?.anomalies) ? anomRes.anomalies : []).filter((a) => {
      if (a.status !== "open") return false;
      const sev = String(a.severity || "").toLowerCase();
      if (sev !== "critical" && sev !== "high") return false;
      if (targetIds.size === 0) return true;
      return a.source_id && targetIds.has(String(a.source_id));
    });

    if (openIncidents.length === 0 && severeAnoms.length === 0) {
      setOutput("healthy", "true");
      return { ok: true, action, healthy: true, openIncidents: 0, severeAnomalies: 0 };
    }

    setOutput("healthy", "false");
    let brief = null;
    let consoleUrl = "https://app.impulsewatch.io/#intelligence";
    if (analyzeOnFail) {
      try {
        const analysis = await apiRequest(fetchImpl, baseUrl, apiKey, "POST", "/v1/intelligence/analyze", {
          incident_id: openIncidents[0]?.id || "",
          anomaly_id: openIncidents.length === 0 ? (severeAnoms[0]?.id || "") : "",
          deploy_id: deployId,
          trigger_source: "github_action",
          notes: opts.notes ?? getInput("notes", "Post-deploy guard detected degradation after rollout."),
        });
        brief = analysis?.brief || null;
        if (analysis?.console_url) consoleUrl = String(analysis.console_url);
      } catch {
        // Guard still fails cleanly even if AI add-on/terms are not active.
      }
    }
    if (brief?.id) setOutput("brief_id", String(brief.id));
    if (brief?.summary) setOutput("brief_summary", String(brief.summary));
    if (brief?.severity) setOutput("severity", String(brief.severity));
    setOutput("console_url", consoleUrl);

    const detail = brief?.summary
      ? ` AI Root Cause: ${brief.summary} (${consoleUrl})`
      : ` (${openIncidents.length} open incident(s), ${severeAnoms.length} severe anomaly(ies) — ${consoleUrl})`;
    throw new Error(`Post-deploy guard failed.${detail}`);
  }

  if (action === "setup-audit") {
    const filesRaw = opts.configFiles ?? getInput("config_files", "");
    const configKind = opts.configKind ?? getInput("config_kind", "other");
    const idsRaw = opts.monitorIds ?? getInput("monitor_ids", "");
    const monitorId = opts.monitorId ?? String(idsRaw).split(",").map((s) => s.trim()).filter(Boolean)[0] ?? "";
    const notes = opts.notes ?? getInput("notes", "");
    const failSev = String(opts.failOnSeverity ?? getInput("fail_on_severity", "none")).toLowerCase();

    const files = [];
    if (opts.configContent) {
      files.push({ filename: opts.filename || `${configKind}.conf`, kind: configKind, content: String(opts.configContent) });
    } else {
      const paths = (Array.isArray(filesRaw) ? filesRaw : String(filesRaw).split(",")).map((s) => String(s).trim()).filter(Boolean);
      if (paths.length === 0) {
        throw new Error("config_files input is required for setup-audit.");
      }
      const realCwd = realpathSync(opts.workspaceDir || process.cwd());
      for (const rel of paths.slice(0, 10)) {
        const abs = path.resolve(realCwd, rel);
        let realAbs;
        try {
          realAbs = realpathSync(abs);
        } catch {
          throw new Error(`Config file not found or unreadable: ${rel}`);
        }
        if (!realAbs.startsWith(realCwd + path.sep)) {
          throw new Error(`Refusing path outside workspace: ${rel}`);
        }
        if (!statSync(realAbs).isFile()) {
          throw new Error(`Refusing non-regular file: ${rel}`);
        }
        files.push({ filename: rel, kind: configKind, content: readFileSync(realAbs, "utf8") });
      }
    }

    const res = await apiRequest(fetchImpl, baseUrl, apiKey, "POST", "/v1/intelligence/audit-setup", {
      monitor_id: monitorId,
      config_kind: configKind,
      files,
      notes,
      trigger_source: "github_action",
    });
    const brief = res?.brief || {};
    const sev = String(brief.severity || "medium").toLowerCase();
    const consoleUrl = String(res?.console_url || "https://app.impulsewatch.io/#intelligence");
    if (brief.id) setOutput("brief_id", String(brief.id));
    if (brief.summary) setOutput("brief_summary", String(brief.summary));
    setOutput("severity", sev);
    setOutput("console_url", consoleUrl);

    const rank = { low: 1, medium: 2, high: 3, critical: 4 };
    if (failSev !== "none" && rank[sev] >= (rank[failSev] || 99)) {
      throw new Error(`Setup audit failed (${sev}): ${brief.summary || "See console"} (${consoleUrl})`);
    }
    return { ok: true, action, brief, severity: sev, consoleUrl };
  }

  throw new Error(`Unsupported action "${action}". Expected maintenance-start, maintenance-end, heartbeat-ping, wait-healthy, record-deploy, post-deploy-guard, or setup-audit.`);
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  runAction().catch((err) => {
    console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
