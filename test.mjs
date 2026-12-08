import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runAction } from "./index.mjs";

describe("ImpulseWatch GitHub Action", () => {
  it("opens and closes deploy maintenance windows and validates post-deploy health", async () => {
    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, method: init.method });
      if (url.includes("/v1/maintenance-windows") && init.method === "POST") {
        return new Response(JSON.stringify({ id: "mw_deploy_42" }), { status: 201 });
      }
      if (url.includes("/v1/maintenance-windows/mw_deploy_42") && init.method === "DELETE") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.includes("/v1/monitors")) {
        return new Response(
          JSON.stringify({ monitors: [{ id: "m1", name: "API", status: "up" }] }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    };

    const start = await runAction({
      action: "maintenance-start",
      apiKey: "iw_ci_key",
      title: "Release v2.4",
      durationMinutes: "10",
      fetch: mockFetch,
    });
    assert.equal(start.windowId, "mw_deploy_42");

    const gate = await runAction({
      action: "wait-healthy",
      apiKey: "iw_ci_key",
      monitorIds: "m1",
      fetch: mockFetch,
    });
    assert.equal(gate.healthy, true);

    const end = await runAction({
      action: "maintenance-end",
      apiKey: "iw_ci_key",
      windowId: "mw_deploy_42",
      fetch: mockFetch,
    });
    assert.equal(end.ok, true);
  });
});
