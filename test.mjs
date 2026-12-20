import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runAction } from "./index.mjs";

describe("ImpulseWatch GitHub Action", () => {
  it("opens and closes deploy maintenance windows with `name` and polls in wait-healthy", async () => {
    const calls = [];
    let monitorPolls = 0;
    const mockFetch = async (url, init) => {
      calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
      if (url.includes("/v1/maintenance-windows") && init.method === "POST") {
        const body = JSON.parse(init.body);
        if (!body.name) {
          return new Response(JSON.stringify({ error: "maintenance_window: name is required" }), { status: 400 });
        }
        return new Response(JSON.stringify({ id: "mw_deploy_42", name: body.name }), { status: 201 });
      }
      if (url.includes("/v1/maintenance-windows/mw_deploy_42") && init.method === "DELETE") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.includes("/v1/monitors")) {
        monitorPolls += 1;
        return new Response(
          JSON.stringify({ monitors: [{ id: "m1", name: "API", status: monitorPolls < 2 ? "suspect" : "up" }] }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    };

    const start = await runAction({
      action: "maintenance-start",
      apiKey: "iw_ci_key",
      name: "Release v2.4",
      durationMinutes: "10",
      fetch: mockFetch,
    });
    assert.equal(start.windowId, "mw_deploy_42");
    assert.equal(calls[0].body.name, "Release v2.4");
    assert.equal("title" in calls[0].body, false);

    // Legacy `title` option still maps to `name`
    const startLegacy = await runAction({
      action: "maintenance-start",
      apiKey: "iw_ci_key",
      title: "Legacy Release",
      fetch: mockFetch,
    });
    assert.equal(startLegacy.windowId, "mw_deploy_42");
    assert.equal(calls[1].body.name, "Legacy Release");

    // wait-healthy polls until monitor recovers from suspect -> up
    const gate = await runAction({
      action: "wait-healthy",
      apiKey: "iw_ci_key",
      monitorIds: "m1",
      timeoutSeconds: 2,
      pollIntervalMs: 15,
      fetch: mockFetch,
    });
    assert.equal(gate.healthy, true);
    assert.equal(monitorPolls, 2);

    const end = await runAction({
      action: "maintenance-end",
      apiKey: "iw_ci_key",
      windowId: "mw_deploy_42",
      fetch: mockFetch,
    });
    assert.equal(end.ok, true);
  });

  it("supports record-deploy, post-deploy-guard (pass & fail with AI brief), and setup-audit", async () => {
    let simulateIncident = false;
    const mockFetch = async (url, init) => {
      if (url.includes("/v1/deploys") && init.method === "POST") {
        return new Response(JSON.stringify({ ok: true, deploy: { id: "dep_99", commit_sha: "abc1234" } }), { status: 201 });
      }
      if (url.includes("/v1/incidents")) {
        return new Response(JSON.stringify({
          incidents: simulateIncident ? [{ id: "inc_9", monitor_id: "m1", severity: "critical" }] : [],
        }), { status: 200 });
      }
      if (url.includes("/v1/anomalies")) {
        return new Response(JSON.stringify({ anomalies: [] }), { status: 200 });
      }
      if (url.includes("/v1/intelligence/analyze")) {
        return new Response(JSON.stringify({
          ok: true,
          brief: { id: "br_99", severity: "critical", summary: "Commit abc1234 exhausted DB pool" },
          console_url: "https://app.impulsewatch.io/#intelligence?brief=br_99",
        }), { status: 200 });
      }
      if (url.includes("/v1/intelligence/audit-setup")) {
        return new Response(JSON.stringify({
          ok: true,
          brief: { id: "br_audit_1", kind: "setup_audit", severity: "medium", summary: "Add HSTS header" },
          console_url: "https://app.impulsewatch.io/#intelligence?brief=br_audit_1",
        }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    };

    const dep = await runAction({
      action: "record-deploy",
      apiKey: "iw_ci_key",
      service: "checkout-api",
      commitSha: "abc1234",
      changedFiles: "services/pool.go,nginx.conf",
      fetch: mockFetch,
    });
    assert.equal(dep.deployId, "dep_99");

    const passGuard = await runAction({
      action: "post-deploy-guard",
      apiKey: "iw_ci_key",
      monitorIds: "m1",
      deployId: "dep_99",
      fetch: mockFetch,
    });
    assert.equal(passGuard.healthy, true);

    simulateIncident = true;
    await assert.rejects(
      () => runAction({ action: "post-deploy-guard", apiKey: "iw_ci_key", monitorIds: "m1", deployId: "dep_99", fetch: mockFetch }),
      /Commit abc1234 exhausted DB pool/,
    );

    const audit = await runAction({
      action: "setup-audit",
      apiKey: "iw_ci_key",
      configKind: "nginx",
      filename: "nginx.conf",
      configContent: "proxy_read_timeout 2s;",
      fetch: mockFetch,
    });
    assert.equal(audit.brief.id, "br_audit_1");
  });

  it("blocks symlink escapes and directory targets in setup-audit", async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "iw-action-test-"));
    const wsDir = path.join(tmpRoot, "workspace");
    const outsideFile = path.join(tmpRoot, "secret.txt");
    try {
      const { mkdirSync } = await import("node:fs");
      mkdirSync(wsDir);
      writeFileSync(outsideFile, "TOP_SECRET", "utf8");
      symlinkSync(outsideFile, path.join(wsDir, "escape.conf"));

      const mockFetch = async () => new Response(JSON.stringify({ ok: true, brief: { id: "b1" } }), { status: 200 });

      await assert.rejects(
        () => runAction({
          action: "setup-audit",
          apiKey: "iw_ci_key",
          workspaceDir: wsDir,
          configFiles: "escape.conf",
          fetch: mockFetch,
        }),
        /Refusing path outside workspace/,
      );

      await assert.rejects(
        () => runAction({
          action: "setup-audit",
          apiKey: "iw_ci_key",
          workspaceDir: wsDir,
          configFiles: ".",
          fetch: mockFetch,
        }),
        /Refusing path outside workspace/,
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
