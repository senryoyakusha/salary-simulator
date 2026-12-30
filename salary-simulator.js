"use strict";

const osUrl = "https://os.senryoyakusha.com/api/integrations/salary-simulator";
const liffId = "2010338156-BlUG050h";
const liffSdkUrl = "https://static.line-scdn.net/liff/edge/versions/2.31.1/sdk.js";
const requestTimeoutMs = 12_000;
const byId = id => document.getElementById(id);
const form = byId("quote-form");
const result = byId("result-box");
const status = byId("quote-status");
const submit = byId("calculate");
const tabs = [...document.querySelectorAll("[data-mode]")];
const yen = new Intl.NumberFormat("ja-JP", { style: "currency", currency: "JPY" });
const rate = new Intl.NumberFormat("ja-JP", { style: "percent", maximumFractionDigits: 1 });
const hours = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 2 });
let mode = "contractor";
let access = null;
let verifiedToken = null;
let lastVerifiedToken = null;
let accessRequest = null;
let inFlight = null;

function withinDeadline(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function loadLiff(signal) {
  if (window.liff) return;
  const script = document.createElement("script");
  script.src = liffSdkUrl;
  try {
    await withinDeadline(new Promise((resolve, reject) => {
      script.onload = resolve;
      script.onerror = () => reject(new Error("line_sdk_unavailable"));
      document.head.append(script);
    }), signal);
    if (!window.liff) throw new Error("line_sdk_unavailable");
  } catch (error) {
    script.remove();
    throw error;
  }
}

async function requestOs(input, accessToken, signal) {
  if (!accessToken) throw new Error("line_credentials_required");
  const response = await fetch(osUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...input, accessToken, version: 2 }),
    cache: "no-store",
    signal,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error ?? "service_unavailable");
  if (!data || typeof data !== "object") throw new Error("service_unavailable");
  return data;
}

const messages = {
  staff_access_required: "OSの本人連携と在籍状況を確認してください。",
  line_credentials_required: "LINEから給与シミュレーターを開き直してください。",
  line_sdk_unavailable: "LINEの本人確認に必要なファイルを読み込めませんでした。",
  manager_scope_required: "現在の店舗・対象月に対する管理者試算の権限を確認できません。",
  invalid_simulation_inputs: "入力値を確認してください。店舗総売上には管理者本人の売上を含めます。",
  missing_plan: "対象月を含む確定済みの経営計画を確認できません。",
  missing_plan_conditions: "確定計画の経費・税・人件費または管理者条件が不足しています。",
  reward_terms_unavailable: "対象月の報酬条件を確認できません。",
};

function clearResult(message = "条件を確認して試算してください。") {
  inFlight?.abort();
  inFlight = null;
  submit.disabled = false;
  form.removeAttribute("aria-busy");
  result.replaceChildren();
  status.textContent = message;
}

function setGroup(id, enabled) {
  const group = byId(id);
  group.hidden = !enabled;
  group.disabled = !enabled;
}

function selectMode(next) {
  if (!access || (next === "simulate" && !access.stores.length)) return;
  mode = next;
  tabs.forEach(tab => {
    const selected = tab.dataset.mode === mode;
    tab.classList.toggle("active", selected);
    tab.setAttribute("aria-pressed", String(selected));
  });
  setGroup("personal-fields", mode !== "simulate");
  setGroup("contractor-fields", mode === "contractor");
  setGroup("employee-fields", mode === "employee");
  setGroup("manager-fields", mode === "simulate");
  byId("period").min = mode === "simulate" ? "2026-12" : "2020-01";
  clearResult();
}

function setStoreCapacity() {
  const store = access?.stores.find(item => item.id === byId("store").value);
  byId("store-capacity").textContent = store?.seats == null ? "店舗マスタの席数を確認できません。" : `店舗マスタの席数 ${store.seats}席`;
}

function inputs() {
  const data = new FormData(form);
  const text = key => String(data.get(key) ?? "");
  const amount = key => text(key).trim() === "" ? null : Number(text(key));
  const minutes = key => Math.round(amount(key) * 60);
  const month = text("month");
  if (mode === "simulate") return { action: mode, month, store: text("store"), storeSales: amount("storeSales"), mySales: amount("mySales") };
  const sales = { action: mode, month, designated: amount("designated"), free: amount("free"), retail: amount("retail"),
    transportation: amount("transportation"), workMinutes: minutes("workHours") };
  if (mode === "employee") return { ...sales, grade: text("grade"), basicPay: amount("basicPay"), leaveDays: amount("leaveDays"),
    overtimeHourly: amount("overtimeHourly"), shortageDeduction: amount("shortageDeduction") };
  return { ...sales, taskMinutes: minutes("taskHours"), ecommerce: amount("ecommerce"), haircampHours: amount("haircampHours"),
    specialUnits: Object.fromEntries([...data].flatMap(([name, value]) => name.startsWith("special:") && value !== ""
      ? [[name.slice(8), Number(value)]] : [])) };
}

function money(amount) {
  return typeof amount === "number" && Number.isFinite(amount) ? yen.format(amount) : "未確認";
}

function row(label, value) {
  const line = document.createElement("div");
  line.className = "result-row";
  const name = document.createElement("span");
  name.className = "result-label";
  name.textContent = label;
  const text = document.createElement("span");
  text.className = "result-val";
  text.textContent = value;
  line.append(name, text);
  result.append(line);
}

function mainEstimate(amount, label) {
  const heading = document.createElement("p");
  heading.className = "trial-note";
  heading.textContent = label;
  const total = document.createElement("p");
  total.id = "quote-total";
  total.textContent = money(amount);
  result.append(heading, total);
}

function specialUnitFields(special) {
  const group = byId("special-units");
  const prior = new Map([...group.querySelectorAll("input")].map(field => [field.name, field.value]));
  group.replaceChildren();
  for (const item of special ?? []) {
    if (!item.requiresUnits) continue;
    const line = document.createElement("div");
    line.className = "form-group";
    const label = document.createElement("label");
    const field = document.createElement("input");
    field.name = `special:${item.key}`;
    field.id = field.name;
    field.type = "number";
    field.min = "0";
    field.max = "10000";
    field.step = "any";
    field.inputMode = "decimal";
    field.required = true;
    field.value = prior.get(field.name) ?? "";
    label.htmlFor = field.id;
    label.textContent = `${item.label}の試算数量`;
    line.append(label, field);
    group.append(line);
  }
}

function renderQuote(data) {
  result.replaceChildren();
  status.textContent = "";
  if (mode === "simulate") {
    mainEstimate(data.managerCore, "管理者報酬本体（支給見込み）");
    row("対象店舗・対象月", `${data.storeName} ・ ${data.month}`);
    row("参照した経営計画", data.planName);
    row("席数・適用報酬率", `${data.seats}席 ・ ${rate.format(data.rate)}`);
    row("店舗総売上（計画基準）", money(data.storeSales));
    row("管理者本人の売上", money(data.managerSales));
    row("生産性（計画1人あたり）", money(data.productivity));
    row("管理者用利益", money(data.managerProfit));
    row("最低保証額", money(data.minimum));
    row("管理者報酬差引後の店舗営業利益", money(data.operatingProfit));
    if (data.managerTransfer !== data.managerCore) row("計画上の別途費用・控除を含む見込み", money(data.managerTransfer));
    if (data.hypotheticalManager) status.textContent = "計画に管理者枠がない店舗のため、管理者を1人仮定しています。";
    return;
  }

  mainEstimate(data.gross, mode === "contractor" ? "支給見込み（税込・源泉徴収前）" : "支給見込み（額面）");
  if (mode === "contractor") {
    specialUnitFields(data.special);
    for (const [label, field] of [["指名技術報酬", "designated"], ["フリー技術報酬", "free"], ["ボーナス報酬", "bonus"],
      ["店販・EC報酬", "retail"], ["材料費控除", "material"], ["保証給の補填", "guarantee"], ["作業時間報酬", "task"],
      ["交通費", "transportation"], ["係報酬", "duty"], ["HAIR CAMP控除", "haircamp"]]) row(label, money(data[field]));
    for (const item of data.special ?? []) row(item.label, money(item.amount));
    status.textContent = data.gross === null ? "係報酬または個別報酬の条件を確認してください。"
      : "立替精算・個人注文・税の源泉徴収は今回の試算範囲外です。";
    return;
  }

  row("基本給", money(data.basicPay) + (data.basicPaySource === "os" ? "（OS月次）" : data.basicPaySource === "input" ? "（仮入力）" : ""));
  row(data.flex ? "フレックスの月間清算時間" : "月間基準時間", `${hours.format(data.monthlyCeilingMinutes / 60)}時間`);
  row("超過時間", `${hours.format(data.excessMinutes / 60)}時間`);
  row("有休反映後の不足時間", `${hours.format(data.shortageMinutes / 60)}時間`);
  for (const [label, field] of [["技術売上歩合", "technical"], ["店販報酬", "retail"], ["残業手当", "overtime"],
    ["交通費", "transportation"], ["係手当", "duty"], ["不足時間控除", "shortage"]]) row(label, money(data[field]));
  status.textContent = data.gross === null ? "未確認の基本給・手当・控除があるため、額面合計は未表示です。"
    : "所得税・社会保険料や歩合分の時間外割増は、実際の給与明細で確認してください。";
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (!access || !verifiedToken || !liff.isLoggedIn() || liff.getAccessToken() !== verifiedToken) {
    await initialize();
    return;
  }
  clearResult("OSで試算しています…");
  const controller = new AbortController();
  const accessToken = verifiedToken;
  const timer = setTimeout(() => controller.abort(new Error("quote_timeout")), requestTimeoutMs);
  inFlight = controller;
  submit.disabled = true;
  form.setAttribute("aria-busy", "true");
  try {
    const data = await withinDeadline(requestOs(inputs(), accessToken, controller.signal), controller.signal);
    if (inFlight !== controller || controller.signal.aborted) return;
    if (!liff.isLoggedIn() || liff.getAccessToken() !== accessToken) {
      await initialize();
      return;
    }
    renderQuote(data);
  } catch (error) {
    if (inFlight === controller) {
      status.textContent = error?.message === "quote_timeout"
        ? "時間内に試算を取得できませんでした。「試算する」で再試行できます。"
        : messages[error?.message] ?? "試算を取得できませんでした。「試算する」で再試行できます。";
    }
  } finally {
    clearTimeout(timer);
    if (inFlight === controller) {
      inFlight = null;
      submit.disabled = false;
      form.removeAttribute("aria-busy");
    }
  }
});

form.addEventListener("input", event => {
  if (event.target === byId("period")) byId("special-units").replaceChildren();
  if (event.target === byId("store")) setStoreCapacity();
  clearResult();
});
tabs.forEach(tab => tab.addEventListener("click", () => selectMode(tab.dataset.mode)));

async function initialize() {
  accessRequest?.abort();
  const controller = new AbortController();
  accessRequest = controller;
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(new Error("access_timeout")), requestTimeoutMs);
  verifiedToken = null;
  access = null;
  clearResult();
  byId("main-app").style.display = "none";
  byId("auth-error").style.display = "none";
  byId("checking-auth").style.display = "block";
  try {
    await loadLiff(signal);
    await withinDeadline(liff.init({ liffId }), signal);
    if (!liff.isLoggedIn()) {
      liff.login();
      return;
    }
    const token = liff.getAccessToken();
    const next = await withinDeadline(requestOs({ action: "access" }, token, signal), signal);
    if (accessRequest !== controller || signal.aborted) return;
    if (!liff.isLoggedIn() || liff.getAccessToken() !== token) throw new Error("line_credentials_required");
    if (!Array.isArray(next.stores) || !next.currentMonth) throw new Error("service_unavailable");
    if (lastVerifiedToken && lastVerifiedToken !== token) {
      form.reset();
      byId("special-units").replaceChildren();
    }
    verifiedToken = token;
    lastVerifiedToken = token;
    access = next;
    byId("period").value = access.currentMonth;
    byId("store").replaceChildren();
    for (const item of access.stores) {
      const option = document.createElement("option");
      option.value = item.id;
      option.textContent = item.name;
      byId("store").append(option);
    }
    tabs.find(tab => tab.dataset.mode === "simulate").hidden = !access.stores.length;
    setStoreCapacity();
    selectMode("contractor");
    byId("main-app").style.display = "block";
  } catch (error) {
    if (accessRequest !== controller) return;
    byId("auth-error-text").textContent = error?.message === "access_timeout"
      ? "時間内に本人確認できませんでした。再試行してください。"
      : messages[error?.message] ?? "利用状況を確認できませんでした。再試行してください。";
    byId("auth-error").style.display = "block";
  } finally {
    clearTimeout(timer);
    if (accessRequest === controller) byId("checking-auth").style.display = "none";
  }
}

byId("retry-access").addEventListener("click", initialize);
window.addEventListener("DOMContentLoaded", initialize);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && verifiedToken &&
      (!liff.isLoggedIn() || liff.getAccessToken() !== verifiedToken)) initialize();
});
