import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  RuntimeManager,
  normalizeExtraTunnelProviders,
  PARALLEL_TUNNEL_PROVIDER_IDS,
  MAX_EXTRA_TUNNEL_PROVIDERS,
} from "../../desktop/runtime-manager.cjs";
import { root, temporary } from "./backend-test-helpers.mjs";

test("normalizeExtraTunnelProviders keeps fixed providers, drops primary, caps at 2", () => {
  assert.deepEqual(
    normalizeExtraTunnelProviders(["frp_custom", "cloudflare_auth", "frp_custom", "tunnl_gg"], "frp_custom"),
    ["cloudflare_auth"]
  );
  assert.deepEqual(
    normalizeExtraTunnelProviders(
      ["cloudflare_auth", "frp_custom", "tailscale_funnel", "extra"],
      "cloudflare_quick"
    ),
    ["cloudflare_auth", "frp_custom"]
  );
  assert.equal(MAX_EXTRA_TUNNEL_PROVIDERS, 2);
  assert.deepEqual([...PARALLEL_TUNNEL_PROVIDER_IDS], [
    "cloudflare_auth",
    "frp_custom",
    "tailscale_funnel",
  ]);
});

function fakeChild(provider) {
  const child = new EventEmitter();
  child.pid = 40000 + Math.floor(Math.random() * 10000);
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => {
    child.exitCode = 0;
    child.emit("exit", 0);
  };
  if (provider) child._tunnelProvider = provider;
  return child;
}

test("killTunnelByProvider leaves the other tunnel child running", async (t) => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.killProcessTree = async () => {};

  const frp = fakeChild("frp_custom");
  const cf = fakeChild("cloudflare_auth");
  manager._registerTunnelChild(frp, "frp_custom");
  manager.activeProvider = "frp_custom";
  manager._registerTunnelChild(cf, "cloudflare_auth");
  manager._setTunnelSlot("frp_custom", { status: "connected", origin: "https://frp.example", child: frp });
  manager._setTunnelSlot("cloudflare_auth", {
    status: "connected",
    origin: "https://cf.example",
    child: cf,
  });

  assert.equal(manager.trackedTunnelChildren.size, 2);
  await manager.killTunnelByProvider("cloudflare_auth");
  assert.equal(cf.exitCode, 0);
  assert.equal(frp.exitCode, null);
  assert.equal(manager.trackedTunnelChildren.has(frp), true);
  assert.equal(manager.trackedTunnelChildren.has(cf), false);
  assert.equal(manager.tunnelSlots.has("cloudflare_auth"), false);
  assert.equal(manager.tunnelSlots.get("frp_custom")?.status, "connected");
});

test("spawnTunnelByProvider preserveOthers does not kill sibling tunnels", async (t) => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.killProcessTree = async () => {};

  const frp = fakeChild("frp_custom");
  manager.activeProvider = "frp_custom";
  manager._registerTunnelChild(frp, "frp_custom");
  manager._setTunnelSlot("frp_custom", { status: "connected", origin: "https://frp.example", child: frp });

  let spawned = null;
  manager.spawnCloudflareAuthTunnel = async () => {
    spawned = fakeChild("cloudflare_auth");
    manager._registerTunnelChild(spawned, "cloudflare_auth");
    return "https://cf.example";
  };

  const origin = await manager.spawnTunnelByProvider("cloudflare_auth", manager.generation, 21125, {
    preserveOthers: true,
  });
  assert.equal(origin, "https://cf.example");
  assert.equal(frp.exitCode, null);
  assert.ok(spawned);
  assert.equal(manager.trackedTunnelChildren.has(frp), true);
  assert.equal(manager.trackedTunnelChildren.has(spawned), true);
});

test("getTunnelsSnapshot lists primary and extras for UI", async (t) => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.phase = "connected";
  manager.activeProvider = "frp_custom";
  manager.publicOrigin = "https://frp.example";
  manager.connectedAt = "2026-12-14T05:00:00.000Z";
  manager.sessionForcedLocal = false;
  manager.settings.connectionMode = "tunnel";
  manager._setTunnelSlot("cloudflare_auth", {
    status: "connected",
    origin: "https://cf.example",
    connectedAt: "2026-12-14T05:01:00.000Z",
  });
  manager._setTunnelSlot("tailscale_funnel", {
    status: "error",
    origin: "",
    errorMessage: "not ready",
  });

  const snap = manager.getSnapshot();
  assert.ok(Array.isArray(snap.tunnels));
  assert.equal(snap.tunnels[0].provider, "frp_custom");
  assert.equal(snap.tunnels[0].role, "primary");
  const extras = snap.tunnels.filter((t) => t.role === "extra");
  assert.equal(extras.length, 2);
  assert.deepEqual(
    extras.map((t) => t.provider).sort(),
    ["cloudflare_auth", "tailscale_funnel"]
  );
  assert.deepEqual(snap.settings.extraTunnelProviders, []);
});

test("default extraTunnelProviders preserves single-tunnel behavior", async (t) => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  assert.deepEqual(manager.settings.extraTunnelProviders, []);
  let killedAll = false;
  const original = manager.killTunnelOnly.bind(manager);
  manager.killTunnelOnly = async (...args) => {
    killedAll = true;
    return original(...args);
  };
  manager.spawnFrpCustomTunnel = async () => "https://frp.example";
  await manager.spawnTunnelByProvider("frp_custom", manager.generation, 21125, {});
  assert.equal(killedAll, true);
});
