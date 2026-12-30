import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../salary-simulator.js", import.meta.url), "utf8");

function harness({ failDependency, fetch } = {}) {
  const nodes = new Map();
  const timers = new Map();
  const tabs = ["contractor", "employee", "simulate"].map(mode => ({
    dataset: { mode }, classList: { toggle() {} }, setAttribute() {}, addEventListener() {},
  }));
  function node() {
    return {
      style: {}, handlers: new Map(), replaceChildren() {}, setAttribute() {}, removeAttribute() {},
      addEventListener(type, callback) { this.handlers.set(type, callback); },
      querySelectorAll() { return []; }, append() {}, remove() {}, reset() {},
    };
  }
  const context = vm.createContext({
    AbortController, Error, fetch, FormData: class extends Map { constructor() { super(); } },
    setTimeout(callback) { const timer = Symbol(); timers.set(timer, callback); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
    addEventListener() {},
    document: {
      createElement: node, querySelectorAll: () => tabs, addEventListener() {},
      getElementById(id) { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); },
      head: { append(element) { queueMicrotask(() => element.onerror()); } },
    },
  });
  if (!failDependency) {
    context.liff = { init: async () => {}, isLoggedIn: () => true, getAccessToken: () => "current-token" };
  }
  context.window = context;
  vm.runInContext(source, context);
  return { nodes, timers, initialize: context.initialize };
}

const access = () => Response.json({ stores: [], currentMonth: "2026-12" });

test("salary simulator offers an explicit retry when the LIFF SDK cannot load", async () => {
  const h = harness({ failDependency: true, fetch: () => assert.fail("API must wait for identity") });
  await h.initialize();
  assert.match(h.nodes.get("auth-error-text").textContent, /必要なファイル/);
  assert.equal(h.nodes.get("auth-error").style.display, "block");
  assert.equal(typeof h.nodes.get("retry-access").handlers.get("click"), "function");
});

test("salary simulation retains canonical request and recovers from a missed response", async () => {
  const expired = Promise.withResolvers();
  let quotes = 0;
  const h = harness({ fetch: (_url, init) => {
    const payload = JSON.parse(init.body);
    assert.equal(payload.version, 2);
    assert.equal(payload.accessToken, "current-token");
    if (payload.action === "access") return Promise.resolve(access());
    assert.equal(payload.action, "contractor");
    if (++quotes === 1) return expired.promise;
    return Promise.resolve(Response.json({ gross: 1000, special: [] }));
  } });
  await h.initialize();
  const submit = h.nodes.get("quote-form").handlers.get("submit");
  const first = submit({ preventDefault() {} });
  for (const expire of h.timers.values()) expire();
  await first;
  assert.match(h.nodes.get("quote-status").textContent, /時間内/);
  assert.equal(h.nodes.get("calculate").disabled, false);
  await submit({ preventDefault() {} });
  expired.resolve(Response.json({ gross: null, special: [] }));
  await Promise.resolve();
  assert.match(h.nodes.get("quote-status").textContent, /今回の試算範囲外/);
  assert.equal(quotes, 2);
});
