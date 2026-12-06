/*
 * background.js —— service worker（纯浏览器版，无需本地后端）
 * 负责：配置存取 + 代理大模型请求（service worker 发起 fetch 不受页面 CSP 限制）。
 */
const DEFAULT_CONFIG = { apiBase: "", apiKey: "", model: "deepseek-chat" };

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === "GET_CONFIG") {
        const { config } = await chrome.storage.local.get("config");
        sendResponse({ ...DEFAULT_CONFIG, ...(config || {}) });
        return;
      }
      if (msg.type === "SET_CONFIG") {
        const { config } = await chrome.storage.local.get("config");
        const merged = { ...DEFAULT_CONFIG, ...(config || {}), ...(msg.config || {}) };
        await chrome.storage.local.set({ config: merged });
        sendResponse({ ok: true, config: merged });
        return;
      }
      if (msg.type === "LLM_CHAT") {
        const { config } = await chrome.storage.local.get("config");
        const cfg = { ...DEFAULT_CONFIG, ...(config || {}) };
        try {
          const data = await callLlm(cfg, msg.messages || [], msg.opts || {});
          sendResponse({ ok: true, data });
        } catch (e) {
          sendResponse({ ok: false, error: (e && e.message) || String(e) });
        }
        return;
      }
      sendResponse({ ok: false, error: "未知消息类型: " + msg.type });
    } catch (e) {
      sendResponse({ ok: false, error: (e && e.message) || String(e) });
    }
  })();
  return true; // async
});

async function callLlm(cfg, messages, { maxTokens = 1600, temperature = 0.4 } = {}) {
  if (!cfg || !cfg.apiKey) throw new Error("未配置大模型 API Key（点面板右上角 ⚙ 填写）");
  let base = (cfg.apiBase || "https://api.deepseek.com/v1").trim().replace(/\/+$/, "");
  if (/api\.deepseek\.com$/.test(base)) base += "/v1";
  const url = /\/chat\/completions$/.test(base) ? base : base + "/chat/completions";

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 60000);
  let resp;
  try {
    resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + cfg.apiKey },
      body: JSON.stringify({
        model: cfg.model || "deepseek-chat",
        messages, temperature, max_tokens: maxTokens,
        response_format: { type: "json_object" }
      }),
      signal: ctl.signal
    });
  } finally {
    clearTimeout(timer);
  }
  if (!resp.ok) {
    const t = await resp.text().catch(() => "");
    throw new Error("HTTP " + resp.status + " " + t.slice(0, 200));
  }
  const json = await resp.json();
  const content = json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  if (!content) throw new Error("大模型无返回内容（检查模型名/接口是否兼容 OpenAI 格式）");
  try { return JSON.parse(content); }
  catch { const m = content.match(/\{[\s\S]*\}/); if (m) { try { return JSON.parse(m[0]); } catch { } } return { raw: content }; }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get("config", (r) => {
    if (!r.config) chrome.storage.local.set({ config: DEFAULT_CONFIG });
  });
});
