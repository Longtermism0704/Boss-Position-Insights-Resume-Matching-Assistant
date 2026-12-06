/*
 * content.js  —— 在 BOSS 直聘岗位页运行
 * 职责：
 *  1) 从页面 DOM 提取岗位信息（用户已登录，这是唯一稳定来源）
 *  2) 注入右侧浮动面板（岗位总结 / 公司情报 / 简历分析）
 *  3) 与 background 通信（读/存配置、请后端抓公司信息、调大模型）
 * 数据结构统一交给 window.BossInsight.engine 处理。
 */
(function () {
  "use strict";
  const NS = (window.BossInsight = window.BossInsight || {});
  const engine = NS.engine;
  if (!engine) { console.warn("[BOSS洞察] engine 未加载"); return; }

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const WATERMARK_RE = /来自\s*BOSS\s*直聘|来自BOSS直聘|BOSS直聘/gi;
  const cleanText = (s) => (s || "").replace(WATERMARK_RE, "").replace(/\s+/g, " ").trim();
  const text = (el) => (el ? cleanText(el.textContent || "") : "");

  // 全局状态
  const state = {
    job: null,        // 原始岗位数据
    facts: null,      // 引擎结构化后
    summary: null,    // 规则总结
    company: null,    // 公司情报（后端返回）
    resume: null,     // 解析后的简历
    match: null,      // 匹配结果
    suggestions: null,
    llm: null,        // 大模型分析结果（可选）
    activeTab: "job",
    dirty: { job: true, company: true, resume: true } // 各 tab 是否需要重渲染
  };

  /* ============================================================
   * 1. 岗位信息提取（多选择器降级）
   * ============================================================ */
  function pick(selectors, root = document) {
    for (const s of selectors) {
      const el = $(s, root);
      if (el && text(el)) return text(el);
    }
    return "";
  }
  function pickAll(selectors, root = document) {
    for (const s of selectors) {
      const els = $$(s, root).map(text).filter(Boolean);
      if (els.length) return els;
    }
    return [];
  }

  // 公司名净化：剔除岗位名/职级/编号等误抓，返回 "" 表示不可信
  function sanitizeCompany(raw, title) {
    let s = (raw || "").replace(/\s+/g, " ").trim();
    if (!s) return "";
    s = s.replace(/^公司[：:]\s*/, "").replace(/\s*查看.*$/, "").trim();
    // 明显是岗位词 / 任职类别 → 丢弃
    if (/工程师|经理|专员|助理|开发|实施|运营|销售|产品|设计|测试|架构师|顾问|实习生|主管|总监|岗位|职位|招聘/i.test(s)) return "";
    // 含岗位编号 (A90476) → 丢弃
    if (/[（(]\s*[A-Za-z]\d{3,}\s*[)）]/.test(s)) return "";
    // 与岗位标题高度重合 → 丢弃
    if (title && (s === title || title.includes(s) && s.length >= title.length * 0.6)) return "";
    // 长度过短或过长 → 可疑
    if (s.length < 2 || s.length > 40) return "";
    // 完全没有任何中日文或字母数字（纯数字/纯符号）→ 丢弃
    if (!/[\u4e00-\u9fa5A-Za-z0-9]/.test(s)) return "";
    return s;
  }

  // 按"标签文字"反查旁边的值：适用于「公司名称 / 法定代表人 / 成立日期 ...」这种字段卡片
  // 只扫描一次，产出 { 标签: 值 } 映射，供多个字段复用（避免每字段全页扫描）
  const LABEL_KEYS = ["公司名称", "企业名称", "公司全称", "法定代表人", "法人代表", "法人", "成立日期", "成立时间", "注册时间", "企业类型", "公司类型", "经营状态", "登记状态", "注册资本", "注册资金"];
  function scanLabels() {
    const map = {};
    // 性能优化：先定位包含"公司名称"字样的最小区域，只在该区域内扫描；
    // 找不到再退回全 body 扫描（仍用 TreeWalker 只取文本节点，避免枚举所有元素属性）
    let scope = document.body;
    try {
      const cand = Array.from(document.body.getElementsByTagName("div"))
        .find((d) => d.textContent && d.textContent.includes("公司名称") && d.textContent.length < 600);
      if (cand) scope = cand;
    } catch (e) { /* fallback body */ }

    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT, null);
    let el = walker.currentNode;
    while ((el = walker.nextNode())) {
      if (el.childElementCount !== 0) continue;           // 只看叶子节点
      const own = cleanText(el.textContent);
      if (!own || own.length > 12) continue;
      const k = own.replace(/[:：\s]/g, "");
      if (!LABEL_KEYS.includes(k) || map[k]) continue;    // 已取过就跳过
      let val = "";
      let sib = el.nextElementSibling;
      while (sib && !val) { val = cleanText(sib.textContent); sib = sib.nextElementSibling; }
      if (!val && el.parentElement) {
        const kids = el.parentElement.children;
        const idx = Array.prototype.indexOf.call(kids, el);
        for (let j = idx + 1; j < kids.length && !val; j++) val = cleanText(kids[j].textContent);
      }
      if (!val && el.parentElement) {
        const pt = cleanText(el.parentElement.textContent);
        if (pt.startsWith(own)) val = pt.slice(own.length).replace(/^[:：\s]+/, "").trim();
      }
      if (val && val !== own) {
        val = val.split(/\s{2,}/)[0].trim();
        if (val && val.length <= 60) map[k] = val;
      }
    }
    return map;
  }
  function byLabel(labelTexts, map) {
    map = map || scanLabels();
    for (const L of labelTexts) { if (map[L]) return map[L]; }
    return "";
  }

  function extractJob() {
    // BOSS 页面结构会变，这里给出多套选择器降级
    const title = pick([".job-banner .name h1", ".job-primary .name h1", ".job-name", "h1.name", "[class*='job-name']", "[class*='jobName']"]);
    const salary = pick([".job-banner .salary", ".job-primary .salary", ".salary", ".job-salary", "[class*='salary']"]);
    const city = pick([".job-banner .text-city", ".job-primary .text-city", ".job-area", ".location-address", ".text-city", "[class*='text-city']", "[class*='job-area']"]);
    const experience = pick([".job-banner .text-experiece", ".job-primary .text-experiece", ".job-experience", ".text-experiece", "[class*='text-experiece']"]);
    const education = pick([".job-banner .text-degree", ".job-primary .text-degree", ".job-degree", ".text-degree", "[class*='text-degree']"]);

    // 公司名：优先用「工商信息」区块按标签反查（最准），再多套选择器 + 兜底
    const labelMap = scanLabels();
    let company = byLabel(["公司名称", "企业名称", "公司全称"], labelMap);
    if (!company) {
      company = pick([
        ".company-info .company-name", ".sider-company .company-name", ".company-info a.company-name",
        ".company-title", ".job-banner .company-name", ".company-info .name", ".sider-company .name",
        ".sider-company .company-info a", ".company-info a[href*='/gongsi/']",
        "[class*='company-name']", "[class*='company-title']"
      ]);
    }
    // 公司名常常在 <a> 的 title 属性里，可见文本为空（如 logo 链接）
    if (!company) {
      const cands = $$(".sider-company a[href*='/gongsi/'], .company-info a[href*='/gongsi/'], a.job-detail-company-logo-custompage, a.job-detail-company_custompage, a[href*='/gongsi/']");
      for (const a of cands) {
        const t = (a.getAttribute("title") || "").trim() || text(a) || (a.getAttribute("aria-label") || "").trim();
        if (t && t.length >= 2 && !/^http/.test(t)) { company = t; break; }
      }
    }
    // 再兜底：sider-company 区域里 gongsi 链接的 title（不要盲取区域文本，易误抓"公司基本信息"）
    if (!company) {
      const sc = $(".sider-company");
      if (sc) {
        const a2 = sc.querySelector("a[href*='/gongsi/']");
        const t = a2 && ((a2.getAttribute("title") || "").trim() || text(a2));
        if (t && t.length >= 2 && t.length <= 40) company = t;
      }
    }
    if (!company) {
      // 兜底：公司主页链接文本
      const g = $("a[href*='/gongsi/'], a[href*='gongsi']");
      if (g) company = text(g) || (g.getAttribute("title") || "");
    }
    if (!company) {
      // 兜底：JSON-LD
      try {
        const lds = $$("script[type='application/ld+json']");
        for (const s of lds) {
          const j = JSON.parse(s.textContent);
          const c = j.hiringOrganization || (j.hiringOrganization && j.hiringOrganization.name) || (j.organization && j.organization.name);
          if (typeof c === "string" && c) { company = c; break; }
          if (c && c.name) { company = c.name; break; }
        }
      } catch (e) { /* ignore */ }
    }
    if (!company) {
      // 兜底：从 document.title 拆（BOSS 常见格式：职位-公司-BOSS直聘 / 公司-职位-BOSS直聘）
      const dt = (document.title || "").replace(/\s*-\s*BOSS直聘.*$/i, "").trim();
      const segs = dt.split(/\s*[-_|·]\s*/).filter(Boolean);
      if (segs.length >= 2) {
        // 取形似公司/含"公司/科技/集团/有限"的段
        const cand = segs.find((s) => /公司|科技|集团|有限|股份|网络|信息|传媒|文化|bank|inc|ltd/i.test(s));
        company = cand || segs[segs.length - 1];
      }
    }
    if (!company) {
      // 兜底：侧栏公司简介标题
      const t = pick([".company-info h3", ".company-info h2", ".sider-company h3", ".company-info .company-info-title"]);
      if (t) company = t;
    }

    // 净化：若抓到的"公司名"其实是岗位名/职级词，判为失败，避免拿去乱搜
    company = sanitizeCompany(company, title);

    // 标签（技能/福利）
    const tags = pickAll([".job-banner .job-keyword-list span", ".job-keyword-list li", ".tag-all .tag-item", ".job-tags span", ".info-primary .tag-all span", "[class*='job-keyword'] span"]);

    // 职位描述：多种容器
    let description = "";
    const descSel = [
      ".job-sec-text", ".job-detail-section .job-sec-text",
      ".job-detail .job-sec-text", ".detail-content .job-sec-text",
      ".job-sec .text", ".job-detail-section", "[class*='job-detail'] [class*='text']",
      "[class*='job-sec']", "[class*='desc']"
    ];
    for (const s of descSel) {
      const el = $(s);
      if (el && text(el).length > 40) { description = text(el); break; }
    }
    // 描述段落合并（有些页面拆成多段）
    if (!description) {
      const paras = $$(".job-detail-section p, .job-sec-text p, [class*='job-detail'] p").map(text).filter(Boolean);
      if (paras.length) description = paras.join("\n");
    }

    // 公司页链接（用于后续抓公司）
    let companyLink = "";
    const a = $(".company-info a, .sider-company a, a[href*='/gongsi/']");
    if (a && a.href) companyLink = a.href;

    // 公司规模/行业（侧栏有时有）
    const companyMeta = pickAll([".company-info .company-tag-list li", ".sider-company .company-tag-list li", ".company-info p"]);

    // 公司简介 / 公司介绍（BOSS 岗位页自带的公司说明，最直接的公司信息）
    let companyIntro = "";
    // 策略1：找标题为"公司介绍/公司简介/企业介绍/公司信息"的区块，取其正文
    const introTitles = ["公司介绍", "公司简介", "企业介绍", "公司信息", "企业简介", "公司概况"];
    const allEls = document.body.getElementsByTagName("*");
    for (let i = 0; i < allEls.length; i++) {
      const el = allEls[i];
      if (el.childElementCount !== 0) continue;
      const t = cleanText(el.textContent).replace(/[:：\s]/g, "");
      if (!introTitles.includes(t)) continue;
      // 往后找正文：同容器后续兄弟，或父容器的下一块
      let para = el.nextElementSibling;
      while (para && cleanText(para.textContent).length < 20) para = para.nextElementSibling;
      if (para) { companyIntro = cleanText(para.textContent); break; }
      const pe = el.parentElement && el.parentElement.nextElementSibling;
      if (pe && cleanText(pe.textContent).length > 20) { companyIntro = cleanText(pe.textContent); break; }
    }
    // 策略2：类名兜底
    if (!companyIntro) {
      for (const s of [".company-intro", ".job-company-intro", ".company-info-box .text", "[class*='company-intro']", "[class*='companyIntro']", ".company-detail .text"]) {
        const el = $(s);
        if (el && text(el).length > 30) { companyIntro = text(el); break; }
      }
    }
    // 清洗：去掉"公司介绍"等标题前缀，限制长度
    if (companyIntro) {
      companyIntro = companyIntro.replace(/^(公司介绍|公司简介|企业介绍|公司信息|企业简介|公司概况)[:：\s]*/, "").trim().slice(0, 2000);
    }

    // 「工商信息」区块字段（按标签反查）：法人/成立日期/企业类型/经营状态/注册资本
    const gsInfo = {
      legalPerson: byLabel(["法定代表人", "法人代表", "法人"], labelMap),
      establishDate: byLabel(["成立日期", "成立时间", "注册时间"], labelMap),
      companyType: byLabel(["企业类型", "公司类型"], labelMap),
      status: byLabel(["经营状态", "登记状态"], labelMap),
      capital: byLabel(["注册资本", "注册资金"], labelMap)
    };
    const metaPills = [];
    if (gsInfo.companyType) metaPills.push(gsInfo.companyType);
    if (gsInfo.status) metaPills.push(gsInfo.status);
    if (gsInfo.capital) metaPills.push("注册资本 " + gsInfo.capital);
    if (gsInfo.legalPerson) metaPills.push("法人 " + gsInfo.legalPerson);
    if (gsInfo.establishDate) metaPills.push("成立 " + gsInfo.establishDate);
    if (metaPills.length) companyMeta.push(...metaPills);

    return {
      title, salary, company, city, experience, education,
      tags, description, companyLink, companyMeta,
      companyGs: gsInfo,
      companyIntro,
      url: location.href,
      jobId: (location.pathname.match(/job_detail\/([^.]+)\.html/) || [])[1] || "",
      capturedAt: Date.now()
    };
  }

  /* ============================================================
   * 2. 面板 UI
   * ============================================================ */
  const PANEL_ID = "boss-insight-panel";
  let panel, bodyEl, badgesEl;
  let paneEls = {};

  function scoreColor(n) {
    if (n >= 80) return "#12b76a";
    if (n >= 60) return "#f79009";
    if (n >= 40) return "#f04438";
    return "#b42318";
  }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m])); }
  function li(arr) { return (arr || []).map((x) => `<li>${esc(x)}</li>`).join(""); }

  function buildPanel() {
    if ($("#" + PANEL_ID)) return;
    panel = document.createElement("div");
    panel.id = PANEL_ID;
    panel.innerHTML = `
      <div class="bi-header">
        <div class="bi-title">🧭 岗位洞察</div>
        <div class="bi-header-actions">
          <button class="bi-icon-btn" id="bi-refresh" title="重新抓取">⟳</button>
          <button class="bi-icon-btn" id="bi-settings" title="设置">⚙</button>
          <button class="bi-icon-btn" id="bi-close" title="收起">✕</button>
        </div>
      </div>
      <div class="bi-tabs">
        <button class="bi-tab active" data-tab="job">岗位总结</button>
        <button class="bi-tab" data-tab="company">公司情报</button>
        <button class="bi-tab" data-tab="resume">简历分析</button>
      </div>
      <div class="bi-body" id="bi-body">
        <div class="bi-pane" data-pane="job"></div>
        <div class="bi-pane" data-pane="company" style="display:none"></div>
        <div class="bi-pane" data-pane="resume" style="display:none"></div>
      </div>
      <div class="bi-foot">
        <span id="bi-status">就绪</span>
        <span class="bi-score-chip" id="bi-scorechip" style="display:none"></span>
      </div>`;
    document.body.appendChild(panel);

    bodyEl = $("#bi-body", panel);
    badgesEl = $("#bi-scorechip", panel);
    // 每个 tab 独立的渲染容器（切 tab 只 toggle display，不重建）
    paneEls = {
      job: panel.querySelector('.bi-pane[data-pane="job"]'),
      company: panel.querySelector('.bi-pane[data-pane="company"]'),
      resume: panel.querySelector('.bi-pane[data-pane="resume"]')
    };

    $("#bi-close", panel).onclick = () => {
      panel.classList.toggle("bi-collapsed");
    };
    $("#bi-refresh", panel).onclick = () => { captureJob(); invalidateAll(); render(true); };
    $("#bi-settings", panel).onclick = openSettings;
    $$(".bi-tab", panel).forEach((b) => {
      b.onclick = () => switchTab(b.dataset.tab);
    });
  }

  // 切换 Tab：只显示目标 pane，首次访问才渲染
  function switchTab(tab) {
    state.activeTab = tab;
    $$(".bi-tab", panel).forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    for (const k in paneEls) paneEls[k].style.display = (k === tab) ? "block" : "none";
    if (state.dirty[tab]) renderPane(tab);
    renderScoreChip();
  }

  function setStatus(s) { const el = $("#bi-status"); if (el) el.textContent = s; }

  // 标记某 tab 需要重新渲染
  function invalidate(tab) { state.dirty[tab] = true; }
  function invalidateAll() { state.dirty.job = state.dirty.company = state.dirty.resume = true; }

  // 渲染指定 tab 到它的 pane
  function renderPane(tab) {
    const el = paneEls[tab];
    if (!el) return;
    if (tab === "job") renderJob(el);
    else if (tab === "company") renderCompany(el);
    else if (tab === "resume") renderResume(el);
    state.dirty[tab] = false;
  }

  // 兼容旧调用：render(force) 重渲染当前 tab（force=全部失效）
  function render(force) {
    buildPanel();
    if (force) invalidateAll();
    renderPane(state.activeTab);
    renderScoreChip();
  }

  function renderScoreChip() {
    if (!badgesEl) return;
    if (state.match) {
      badgesEl.style.display = "inline-block";
      badgesEl.style.background = scoreColor(state.match.total);
      badgesEl.textContent = "匹配 " + state.match.total;
    } else { badgesEl.style.display = "none"; }
  }

  /* ---------- Tab: 岗位总结 ---------- */
  function renderJob(root) {
    root = root || paneEls.job;
    const bodyEl = root;
    const f = state.facts, s = state.summary;
    if (!f) { bodyEl.innerHTML = `<div class="bi-empty">未能从当前页面抓到岗位信息。<br>请确认你打开的是 BOSS 岗位详情页。</div>`; return; }
    const sp = f.salaryParsed;
    bodyEl.innerHTML = `
      <div class="bi-card">
        <div class="bi-jobtitle">${esc(f.title || "(未识别标题)")}</div>
        <div class="bi-company">${esc(f.company || "")}</div>
        <div class="bi-basicrow">
          ${f.salary ? `<span class="bi-pill sal">${esc(f.salary)}</span>` : ""}
          ${f.city ? `<span class="bi-pill">${esc(f.city)}</span>` : ""}
          ${f.experience ? `<span class="bi-pill">${esc(f.experience)}</span>` : ""}
          ${f.education ? `<span class="bi-pill">${esc(f.education)}</span>` : ""}
        </div>
        ${sp ? `<div class="bi-annual">年包估算：约 ${(sp.annualMid / 1000).toFixed(0)}K（${sp.months}薪，中位值估算）</div>` : ""}
      </div>

      <div class="bi-card">
        <div class="bi-sect-title">🎯 核心技能关键词</div>
        <div class="bi-tagwrap">${(f.skills.length ? f.skills : ["未识别"]).map((x) => `<span class="bi-tag">${esc(x)}</span>`).join("")}</div>
      </div>

      ${s.responsibilities.length ? `<div class="bi-card"><div class="bi-sect-title">📋 岗位职责（提炼）</div><ul>${li(s.responsibilities)}</ul></div>` : ""}
      ${s.requirements.length ? `<div class="bi-card"><div class="bi-sect-title">✅ 任职要求（提炼）</div><ul>${li(s.requirements)}</ul></div>` : ""}
      ${s.redFlags.length ? `<div class="bi-card warn"><div class="bi-sect-title">⚠️ 需注意 / 待确认</div><ul>${li(s.redFlags)}</ul></div>` : ""}
      ${s.questions.length ? `<div class="bi-card"><div class="bi-sect-title">💬 面试可问的问题</div><ul>${li(s.questions)}</ul></div>` : ""}

      <div class="bi-actions">
        <button class="bi-btn primary" id="bi-llm-job">✨ 用大模型深度总结</button>
      </div>
      <div id="bi-job-llm"></div>
    `;
    const btn = $("#bi-llm-job", bodyEl);
    if (btn) btn.onclick = () => runLlmJob();
    if (state.llm && state.llm.job) $("#bi-job-llm", bodyEl).innerHTML = renderLlmJobCard(state.llm.job);
    else if (state.llm && state.llm.jobLoading) $("#bi-job-llm", bodyEl).innerHTML = `<div class="bi-loading">大模型分析中…</div>`;
  }

  function renderLlmJobCard(j) {
    const block = (t, arr) => arr && arr.length ? `<div class="bi-card"><div class="bi-sect-title">${t}</div><ul>${li(arr)}</ul></div>` : "";
    return `
      ${j.oneLine ? `<div class="bi-card"><div class="bi-sect-title">📌 一句话概括</div><div>${esc(j.oneLine)}</div></div>` : ""}
      ${block("🧠 岗位真正要的人", j.who)}
      ${block("⚠️ 隐藏风险/潜台词", j.risks)}
      ${block("💬 建议提问", j.questions)}
      ${block("🎯 准备重点", j.prep)}
    `;
  }

  /* ---------- Tab: 公司情报 ---------- */
  function renderCompany(root) {
    root = root || paneEls.company;
    const bodyEl = root;
    const c = state.company;
    const f = state.facts;
    const name = (f && f.company) || state.companyNameOverride || "";
    if (!name) {
      bodyEl.innerHTML = `
        <div class="bi-card">
          <div class="bi-sect-title">🏢 未自动识别到公司名称</div>
          <div class="bi-muted">页面结构可能有变。请手动输入公司全称，我据此生成查询入口：</div>
          <input id="bi-company-manual" class="bi-textarea" style="margin:8px 0" placeholder="输入公司全称，如：某某科技有限公司"/>
          <button class="bi-btn primary" id="bi-company-byinput">生成查询入口</button>
        </div>`;
      $("#bi-company-byinput", bodyEl).onclick = () => {
        const v = $("#bi-company-manual", bodyEl).value.trim();
        if (!v) return;
        state.companyNameOverride = v;
        renderPane("company");
      };
      return;
    }
      // 纯浏览器版：不依赖后端，规则研判 + 平台直达
      const q = encodeURIComponent(name);
      const links = [
        { text: "天眼查（工商/司法/招投标）", url: `https://www.tianyancha.com/search?key=${q}` },
        { text: "企查查（工商/风险/招投标）", url: `https://www.qcc.com/web/search?key=${q}` },
        { text: "中国政府采购网（招投标）", url: `https://search.ccgp.gov.cn/bxsearch?searchtype=1&page_index=1&bidSort=0&pinMu=0&bidType=0&kw=${q}` },
        { text: "国家企业信用信息公示系统", url: "https://www.gsxt.gov.cn/index.html" },
        { text: "看准网/职友集（员工评价·薪资）", url: `https://www.jobui.com/company/search/?jobKw=${q}` },
        { text: "脉脉（口碑·在职信息，需登录）", url: `https://maimai.cn/web/search_center?type=company&query=${q}` },
        { text: "必应搜索（新闻/官方动态）", url: `https://cn.bing.com/search?q=${q}` }
      ];
      const hint = engine.ruleCompanyHints(name, f);
      bodyEl.innerHTML = `
        <div class="bi-card">
          <div class="bi-sect-title">🏢 ${esc(name)}</div>
          ${hint.industry.length ? `<div class="bi-tagwrap" style="margin-bottom:8px">${hint.industry.map(x => `<span class="bi-tag">${esc(x)}</span>`).join("")}</div>` : ""}
          ${(() => {
            const gs = (state.job && state.job.companyGs) || {};
            const items = [
              ["法定代表人", gs.legalPerson], ["注册资本", gs.capital],
              ["成立日期", gs.establishDate], ["企业类型", gs.companyType], ["经营状态", gs.status]
            ].filter(x => x[1]);
            if (!items.length) return "";
            return `<div class="bi-kvlist" style="margin-bottom:8px">${items.map(([k, v]) => `<div class="bi-kv"><span class="bi-k">${esc(k)}</span><span class="bi-v">${esc(v)}</span></div>`).join("")}</div><div class="bi-disclaimer" style="padding:0 0 6px">以上为岗位页「工商信息」区块自动带出。</div>`;
          })()}
          <div class="bi-header-actions">
            <button class="bi-btn small" id="bi-copy-company">📋 复制公司名</button>
            <button class="bi-btn small primary" id="bi-ai-company">✨ AI 快速研判（不查网站·需Key）</button>
          </div>
        </div>
        ${(() => {
          const intro = (f && f.companyIntro) || "";
          if (!intro) return `<div class="bi-card"><div class="bi-sect-title">📝 公司简介</div><div class="bi-muted">本页未抓取到公司简介（部分岗位页没有该区块）。可点下方平台核实。</div></div>`;
          return `<div class="bi-card"><div class="bi-sect-title">📝 公司简介（来自本岗位页）</div><div class="bi-intro">${esc(intro)}</div></div>`;
        })()}
        <div class="bi-card">
          <div class="bi-sect-title">⚡ 快速研判（规则版 · 免 API）</div>
          ${hint.business.length ? `<ul>${hint.business.map(x=>`<li>${esc(x)}</li>`).join("")}</ul>` : `<div class="bi-muted">${esc(hint.note)}</div>`}
        </div>
        <div class="bi-card">
          <div class="bi-sect-title">🔍 去这些平台核实（点开即搜）</div>
          <div class="bi-muted">工商/招投标/口碑等一手数据在这些平台，登录后以原始页面为准。</div>
          <div class="bi-quicklinks">
            ${links.map((l) => `<a class="bi-quicklink" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.text)} <span>↗</span></a>`).join("")}
          </div>
        </div>
        <div class="bi-card">
          <div class="bi-sect-title">❓ 该重点核实什么</div>
          <ul>${hint.todo.map(x=>`<li>${esc(x)}</li>`).join("")}</ul>
        </div>
        <div class="bi-card">
          <div class="bi-sect-title">✍️ 粘贴你查到的线索（可选）</div>
          <div class="bi-muted">把查到的关键信息贴进来（注册时间、规模、融资、中标、风评、薪资等），点「AI 综合研判」帮你梳理。</div>
          <textarea id="bi-manual-company" class="bi-textarea" rows="5" placeholder="例：成立于2015年，C轮融资，800人，主营SaaS；脉脉上评价加班多、年终缩水…">${esc((c && c.manualNotes) || "")}</textarea>
          <div class="bi-header-actions" style="margin-top:8px">
            <button class="bi-btn" id="bi-save-manual">保存线索</button>
            <button class="bi-btn primary" id="bi-llm-company">✨ AI 综合研判（含你粘贴的线索）</button>
          </div>
        </div>
        <div id="bi-company-llm">${state.llm && state.llm.company ? renderLlmCompanyCard(state.llm.company) : (state.llm && state.llm.companyLoading ? '<div class="bi-loading">研判中…</div>' : (state.llm && state.llm.companyError ? `<div class="bi-card warn" style="color:#b42318">${esc(state.llm.companyError)}</div>` : ""))}</div>
        <div class="bi-disclaimer">规则版为基于公司名+JD 的推断，未联网核实；工商、司法、招投标、薪酬请以各平台原始页面为准。</div>`;
      $("#bi-copy-company", bodyEl).onclick = () => {
        try { navigator.clipboard.writeText(name); setStatus("已复制公司名：" + name); } catch (e) { setStatus("复制失败，请手动选择"); }
      };
      $("#bi-ai-company", bodyEl).onclick = () => { state.company = state.company || { name }; runLlmCompany(); };
      $("#bi-save-manual", bodyEl).onclick = () => {
        const v = $("#bi-manual-company", bodyEl).value.trim();
        state.company = state.company || { name, sources: [] };
        state.company.manualNotes = v;
        setStatus("已保存线索");
      };
      $("#bi-llm-company", bodyEl).onclick = () => {
        const v = $("#bi-manual-company", bodyEl).value.trim();
        state.company = state.company || { name, sources: [] };
        state.company.manualNotes = v;
        runLlmCompany();
      };
  }

  function renderLlmCompanyCard(j) {
    const block = (t, arr) => arr && arr.length ? `<div class="bi-card"><div class="bi-sect-title">${t}</div><ul>${li(arr)}</ul></div>` : "";
    return `
      ${j.verdict ? `<div class="bi-card"><div class="bi-sect-title">🧭 综合研判</div><div>${esc(j.verdict)}</div></div>` : ""}
      ${block("💼 业务与产品", j.business)}
      ${block("👍 利好信号", j.pros)}
      ${block("⚠️ 风险信号", j.risks)}
      ${block("❓ 建议核实", j.todo)}
    `;
  }

  /* ---------- Tab: 简历分析 ---------- */
  function renderResume(root) {
    root = root || paneEls.resume;
    const bodyEl = root;
    const r = state.resume, m = state.match;
    bodyEl.innerHTML = `
      <div class="bi-card">
        <div class="bi-sect-title">📄 上传简历</div>
        <div class="bi-muted">支持 .pdf / .docx / .txt / .md（全部在浏览器本地解析，不上传）。旧版 .doc 请另存为 docx，或直接粘贴文本。</div>
        <input type="file" id="bi-resume-file" accept=".pdf,.docx,.txt,.md,.doc" />
        <div class="bi-or">或 直接粘贴简历文本：</div>
        <textarea id="bi-resume-text" class="bi-textarea" rows="8" placeholder="粘贴简历全文…">${r ? esc(r.raw) : ""}</textarea>
        <button class="bi-btn primary" id="bi-analyze">分析并与岗位匹配</button>
      </div>
      <div id="bi-resume-result"></div>
    `;
    $("#bi-resume-file", bodyEl).onchange = onResumeFile;
    $("#bi-analyze", bodyEl).onclick = () => {
      const t = $("#bi-resume-text", bodyEl).value.trim();
      if (!t) { setStatus("请先粘贴或上传简历"); return; }
      analyzeResume(t);
    };
    if (r && m) {
      $("#bi-resume-result", bodyEl).innerHTML = renderResumeResult();
      bindResumeLlmBtn();
    }
  }

  function bindResumeLlmBtn() {
    const scope = paneEls.resume || bodyEl;
    const btn = $("#bi-llm-resume", scope);
    if (btn) btn.onclick = () => runLlmResume();
    const genBtn = $("#bi-gen-resume", scope);
    if (genBtn) genBtn.onclick = () => runGenerateResume();
  }

  function renderResumeResult() {
    const r = state.resume, m = state.match, tips = state.suggestions || [];
    const bar = (b) => `
      <div class="bi-bar">
        <div class="bi-bar-label"><span>${esc(b.name)}</span><span>${b.score}</span></div>
        <div class="bi-bar-track"><div class="bi-bar-fill" style="width:${b.score}%;background:${scoreColor(b.score)}"></div></div>
        <div class="bi-bar-note">${esc(b.note)}</div>
      </div>`;
    const tipLi = tips.map((t) => `<li class="bi-tip lvl-${t.level}"><span class="bi-tip-tag">${esc(t.tag)}</span>${esc(t.text)}</li>`).join("");
    return `
      <div class="bi-card">
        <div class="bi-overall">
          <div class="bi-ring" style="--val:${m.total};--col:${scoreColor(m.total)}">
            <div class="bi-ring-inner"><b>${m.total}</b><span>匹配分</span></div>
          </div>
          <div class="bi-overall-meta">
            <div>简历解析：${r.charCount} 字 · 约 ${r.years != null ? r.years + " 年经验" : "经验未识别"} · ${esc(r.educationRaw || "学历未识别")}</div>
            <div class="bi-muted">识别技能：${r.skills.length ? r.skills.map(esc).join("、") : "无"}</div>
          </div>
        </div>
        ${m.breakdown.map(bar).join("")}
      </div>

      <div class="bi-card">
        <div class="bi-sect-title">🔑 关键词覆盖</div>
        <div class="bi-kw"><span class="bi-kw-h">已命中</span> ${m.matchedSkills.length ? m.matchedSkills.map((x) => `<span class="bi-tag ok">${esc(x)}</span>`).join("") : "<span class='bi-muted'>无</span>"}</div>
        <div class="bi-kw"><span class="bi-kw-h">缺失</span> ${m.missingSkills.length ? m.missingSkills.map((x) => `<span class="bi-tag miss">${esc(x)}</span>`).join("") : "<span class='bi-muted'>无</span>"}</div>
      </div>

      <div class="bi-card">
        <div class="bi-sect-title">💡 简历修改建议（规则版）</div>
        <ul class="bi-tips">${tipLi}</ul>
      </div>

      <div class="bi-card">
        <div class="bi-sect-title">📄 生成新简历（可下载 Word）</div>
        <div class="bi-muted">让大模型基于你的简历 + 当前岗位，重写一份**只优化表达、不编造经历**的完整简历，生成 .docx 下载。需先配置 API Key。</div>
        <div class="bi-header-actions" style="margin-top:8px">
          <button class="bi-btn primary" id="bi-gen-resume">✨ 生成新简历并下载</button>
        </div>
        <div id="bi-gen-result" style="margin-top:8px">${
          state.llm && state.llm.genLoading ? '<div class="bi-loading">大模型正在重写简历…（10-30秒）</div>'
          : (state.llm && state.llm.genError ? `<div class="bi-card warn" style="color:#b42318">${esc(state.llm.genError)}</div>` : "")
        }</div>
      </div>

      <div class="bi-actions">
        <button class="bi-btn" id="bi-llm-resume">💡 只要改写建议（不生成整份）</button>
      </div>
      <div id="bi-resume-llm">${
        state.llm && state.llm.resume ? renderLlmResumeCard(state.llm.resume)
        : (state.llm && state.llm.resumeLoading ? '<div class="bi-loading">大模型分析中…（可能需要 10-30 秒）</div>'
        : (state.llm && state.llm.resumeError ? `<div class="bi-card warn" style="color:#b42318">${esc(state.llm.resumeError)}</div>` : ""))
      }</div>
    `;
  }

  function renderLlmResumeCard(j) {
    const block = (t, arr) => arr && arr.length ? `<div class="bi-card"><div class="bi-sect-title">${t}</div><ul>${li(arr)}</ul></div>` : "";
    return `
      ${j.verdict ? `<div class="bi-card"><div class="bi-sect-title">🧭 总体评价</div><div>${esc(j.verdict)}</div></div>` : ""}
      ${block("✍️ 逐条改写建议", j.rewrites)}
      ${block("📈 需要补充的量化/证据", j.evidence)}
      ${block("🎯 面试前要准备的点", j.interviewPrep)}
    `;
  }

  /* ============================================================
   * 3. 交互逻辑
   * ============================================================ */
  function captureJob() {
    state.job = extractJob();
    state.facts = engine.buildJobFacts(state.job);
    state.summary = engine.ruleJobSummary(state.facts);
    setStatus(state.facts.title ? "已抓取岗位" : "未识别岗位，请刷新页面");
  }

  function analyzeResume(rawText) {
    const resume = engine.parseResumeText(rawText);
    state.resume = resume;
    state.match = engine.matchResumeToJob(resume, state.facts);
    state.suggestions = engine.ruleSuggestions(resume, state.facts, state.match);
    // 持久化简历以便下次自动带出
    chrome.storage.local.set({ lastResumeText: rawText });
    renderPane("resume");
    renderScoreChip();
    setStatus("已生成匹配分析");
  }

  function onResumeFile(e) {
    const file = e.target.files[0];
    if (!file) return;
    const name = file.name.toLowerCase();
    const reader = new FileReader();
    if (name.endsWith(".txt") || name.endsWith(".md")) {
      reader.onload = () => { $("#bi-resume-text", bodyEl).value = reader.result; analyzeResume(reader.result); };
      reader.readAsText(file, "utf-8");
    } else if (name.endsWith(".docx")) {
      setStatus("解析 docx 中…");
      reader.onload = async () => {
        try {
          const buf = new Uint8Array(reader.result);
          const t = await docxToText(buf);
          if (t && t.trim().length > 10) { $("#bi-resume-text", bodyEl).value = t; analyzeResume(t); }
          else setStatus("docx 内容为空，请直接粘贴简历文本");
        } catch (err) { setStatus("docx 解析失败：" + err.message + "，请直接粘贴文本"); }
      };
      reader.readAsArrayBuffer(file);
    } else if (name.endsWith(".pdf")) {
      setStatus("解析 PDF 中…");
      reader.onload = async () => {
        try {
          const buf = new Uint8Array(reader.result);
          const t = await pdfToText(buf);
          if (t && t.trim().length > 20) { $("#bi-resume-text", bodyEl).value = t; analyzeResume(t); }
          else setStatus("PDF 无可提取文字（可能是扫描件/图片版）。请复制文字粘贴到下方文本框。");
        } catch (err) {
          setStatus("PDF 解析失败：" + err.message + "。请复制文字粘贴到下方文本框，或另存为 docx。");
        }
      };
      reader.readAsArrayBuffer(file);
    } else if (name.endsWith(".doc")) {
      setStatus("旧版 .doc 不支持：请在 Word 里另存为 .docx，或直接粘贴文本");
    } else {
      setStatus("不支持的文件类型，请用 txt/md/docx，或直接粘贴");
    }
  }

  /* ---------- 浏览器内 docx 文本抽取（docx=zip，用 DecompressionStream 解压） ---------- */
  async function pdfToText(uint8) {
    const lib = window.pdfjsLib;
    if (!lib) throw new Error("PDF 解析库未加载");
    // worker 指向扩展内文件
    try {
      lib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("lib/pdf.worker.min.js");
    } catch (e) { /* ignore */ }
    const pdf = await lib.getDocument({ data: uint8 }).promise;
    let out = "";
    const pages = Math.min(pdf.numPages, 20);
    for (let i = 1; i <= pages; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      // 按 y 坐标近似分行
      let lastY = null;
      let line = "";
      for (const item of content.items) {
        const y = item.transform ? item.transform[5] : null;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 4) {
          out += line.trim() + "\n";
          line = "";
        }
        line += item.str;
        if (item.hasEOL) { out += line.trim() + "\n"; line = ""; }
        lastY = y;
      }
      if (line.trim()) out += line.trim() + "\n";
      out += "\n";
    }
    return out.replace(/\n{3,}/g, "\n\n").trim();
  }

  async function docxToText(uint8) {
    const xml = await readZipXml(uint8, "word/document.xml");
    return xml
      .replace(/<w:p[ >]/g, "\n<w:p ")
      .replace(/<w:tab\/>/g, "\t")
      .replace(/<w:br\/>/g, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"').replace(/&#\d+;/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/[ \t]{2,}/g, " ")
      .trim();
  }
  async function readZipXml(uint8, wanted) {
    const dv = new DataView(uint8.buffer, uint8.byteOffset, uint8.byteLength);
    // 找 EOCD
    let eocd = -1;
    for (let i = uint8.length - 22; i >= 0 && i >= uint8.length - 66000; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("不是有效的 docx");
    const count = dv.getUint16(eocd + 10, true);
    let off = dv.getUint32(eocd + 16, true);
    const dec = new TextDecoder("utf-8");
    for (let n = 0; n < count; n++) {
      if (dv.getUint32(off, true) !== 0x02014b50) break;
      const method = dv.getUint16(off + 10, true);
      const compSize = dv.getUint32(off + 20, true);
      const nameLen = dv.getUint16(off + 28, true);
      const extraLen = dv.getUint16(off + 30, true);
      const commentLen = dv.getUint16(off + 32, true);
      const localOff = dv.getUint32(off + 42, true);
      const name = dec.decode(uint8.subarray(off + 46, off + 46 + nameLen));
      if (name === wanted) {
        if (dv.getUint32(localOff, true) !== 0x04034b50) throw new Error("zip 头损坏");
        const lNameLen = dv.getUint16(localOff + 26, true);
        const lExtraLen = dv.getUint16(localOff + 28, true);
        const dataStart = localOff + 30 + lNameLen + lExtraLen;
        const data = uint8.subarray(dataStart, dataStart + compSize);
        if (method === 0) return dec.decode(data);
        if (method === 8) {
          const ds = new DecompressionStream("deflate-raw");
          const stream = new Blob([data]).stream().pipeThrough(ds);
          const out = await new Response(stream).arrayBuffer();
          return dec.decode(new Uint8Array(out));
        }
        throw new Error("不支持的压缩方式");
      }
      off += 46 + nameLen + extraLen + commentLen;
    }
    throw new Error("docx 内未找到文档正文");
  }

  /* ---------- 大模型调用（经 background 发请求，规避页面 CSP） ---------- */
  function callLlm(messages, opts = {}) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: "LLM_CHAT", messages, opts }, (resp) => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        if (resp && resp.ok) resolve(resp.data);
        else reject(new Error((resp && resp.error) || "大模型请求失败"));
      });
    });
  }

  function jobText(f) {
    return [`岗位：${f.title || ""}`, `公司：${f.company || ""}`, `薪资：${f.salary || ""} 城市：${f.city || ""} 经验：${f.experience || ""} 学历：${f.education || ""}`, `技能：${(f.skills || []).join("、")}`, `描述：${(f.description || "").slice(0, 2500)}`].join("\n");
  }

  async function runLlmJob() {
    state.llm = state.llm || {};
    state.llm.jobLoading = true; renderPane("job");
    try {
      const data = await callLlm([
        { role: "system", content: "你是资深招聘顾问，擅长透过 JD 看穿岗位真实需求与潜台词。只输出 JSON。" },
        { role: "user", content: `分析以下岗位，输出 JSON：oneLine(一句话概括),who(数组3-5条真正想招的人),risks(数组2-4条隐藏风险/潜台词),questions(数组4-6条应提问题),prep(数组3-5条面试准备重点)。\n\n${jobText(state.facts)}` }
      ]);
      state.llm.job = data;
    } catch (e) { setStatus("大模型失败：" + e.message); }
    state.llm.jobLoading = false; renderPane("job");
  }

  async function runLlmCompany() {
    state.llm = state.llm || {};
    const cfg = await new Promise((r) => chrome.runtime.sendMessage({ type: "GET_CONFIG" }, (c) => r(c || {})));
    if (!cfg || !cfg.apiKey) {
      state.llm.companyError = "还没配置大模型 API Key。点面板右上角 ⚙ 填入 Key（如 DeepSeek）后再点。上方『规则版快速研判』和平台直达不填 Key 也能用。";
      state.activeTab = "company"; switchTab("company");
      return;
    }
    state.llm.companyLoading = true; state.llm.companyError = ""; state.activeTab = "company"; renderPane("company");
    try {
      const notes = (state.company && state.company.manualNotes) || "";
      const hint = engine.ruleCompanyHints(state.facts.company, state.facts);
      const intro = (state.facts.companyIntro || "").slice(0, 1500);
      const gs = (state.job && state.job.companyGs) || {};
      const gsLine = [gs.capital && ("注册资本 " + gs.capital), gs.establishDate && ("成立 " + gs.establishDate), gs.companyType, gs.status].filter(Boolean).join("，");
      const data = await callLlm([
        { role: "system", content: "你是尽调分析师，判断公司是否值得加入。信息不足处标注需核实，不得编造。只输出 JSON。" },
        { role: "user", content: `公司：${state.facts.company}\n岗位：${state.facts.title}\n岗位技能：${(state.facts.skills || []).join("、")}\nJD摘要：${(state.facts.description || "").slice(0, 800)}\n\n【公司简介（来自BOSS岗位页，真实文案）】\n${intro || "(页面未提供)"}\n\n【工商信息（页面带出）】${gsLine || "(无)"}\n\n【用户补充线索】\n${notes || "(无)"}\n\n请基于以上真实信息输出 JSON：verdict(2-3句综合研判:这家公司做什么/什么阶段/是否值得聊),business(数组,业务与产品,尽量具体到它做什么产品/服务/客户),pros(数组,利好信号),risks(数组,风险信号),todo(数组,建议候选人自行核实的事项)。只根据已知信息推断，严禁编造具体融资额/人数/客户名。` }
      ]);
      state.llm.company = data; state.activeTab = "company"; renderPane("company");
    } catch (e) { state.llm.companyError = "AI 研判失败：" + e.message; state.llm.companyLoading = false; renderPane("company"); }
  }

  async function runLlmResume() {
    state.llm = state.llm || {};
    // 先检查是否配置了 Key，给出明确提示
    const cfg = await new Promise((r) => chrome.runtime.sendMessage({ type: "GET_CONFIG" }, (c) => r(c || {})));
    if (!cfg || !cfg.apiKey) {
      state.llm.resumeError = "还没配置大模型 API Key。点面板右上角 ⚙ 设置里填入 Key（如 DeepSeek），再回来点这个按钮。不填 Key 时，上方『规则版修改建议』已经可用。";
      renderPane("resume");
      return;
    }
    state.llm.resumeLoading = true; state.llm.resumeError = ""; renderPane("resume");
    try {
      const data = await callLlm([
        { role: "system", content: "你是顶级简历顾问，针对具体岗位给可直接落地的改写建议。只输出 JSON，不编造经历。" },
        { role: "user", content: `目标岗位：${state.facts.title} @ ${state.facts.company}\n岗位技能：${(state.facts.skills || []).join("、")}\n匹配分：${state.match && state.match.total}；缺失关键词：${(state.match && state.match.missingSkills || []).join("、")}\n\n简历全文：\n"""${(state.resume.raw || "").slice(0, 4000)}"""\n\n输出 JSON：verdict(2-3句总体评价),rewrites(数组4-8条,格式"原句→改为:xxx，理由"),evidence(数组3-5条需补充的量化证据),interviewPrep(数组3-5条面试准备)。` }
      ], { maxTokens: 2000 });
      state.llm.resume = data;
    } catch (e) { state.llm.resumeError = "大模型请求失败：" + e.message; setStatus("大模型失败"); }
    state.llm.resumeLoading = false; renderPane("resume");
  }

  /* ---------- 生成新简历并下载 Word ---------- */
  async function runGenerateResume() {
    state.llm = state.llm || {};
    const cfg = await new Promise((r) => chrome.runtime.sendMessage({ type: "GET_CONFIG" }, (c) => r(c || {})));
    if (!cfg || !cfg.apiKey) {
      state.llm.genError = "还没配置 API Key。点右上角 ⚙ 填入 Key（如 DeepSeek）后再点。";
      renderPane("resume");
      return;
    }
    state.llm.genLoading = true; state.llm.genError = ""; renderPane("resume");
    try {
      const data = await callLlm([
        { role: "system", content: "你是顶级中文简历顾问。严格基于候选人真实经历重写简历：只优化表达、结构、专业术语与量化呈现，绝不编造不存在的公司、项目、数字、证书。只输出 JSON。" },
        { role: "user", content: `目标岗位：${state.facts.title} @ ${state.facts.company}
岗位技能要求：${(state.facts.skills || []).join("、")}
岗位描述摘要：${(state.facts.description || "").slice(0, 1200)}

候选人原始简历：
"""${(state.resume.raw || "").slice(0, 4000)}"""

请把这份简历重写成一份针对该岗位优化的完整简历，输出 JSON（字段严格如下）：
{
 "name": "姓名（原简历有就保留，没有留空）",
 "contact": "联系方式行，如 手机 · 邮箱 · 城市 · 求职意向（从原简历提取，缺失留空）",
 "summary": "2-3句个人简介，突出与岗位最匹配的优势（不编造）",
 "skills": "技能，用『、』分隔的一行字符串（只保留原简历真实有的，按岗位相关度排序）",
 "experiences": [{"company":"公司","role":"职位","period":"起止时间(如2020.03-2024.06)","points":["工作内容/成果1","2"]}],
 "projects": [{"name":"项目名","role":"角色","period":"时间","points":["要点1","2"]}],
 "educations": [{"school":"学校","major":"专业","degree":"学历","period":"时间"}]
}
要求：
1. **整份简历控制在 2 页以内**（A4）。工作经历最多保留 3 段（最近的、最有价值的），项目经历最多 3 段（挑与目标岗位最相关的），每段 points 3-4 条。
2. 每段 points 每条以动词开头（负责/主导/设计/搭建/优化/推动…），一条讲清一件事，尽量量化（沿用原简历真实数字，绝不虚构新数字）。
3. 语言精炼、去掉空话和重复；与目标岗位强相关的内容前置，无关的弱经历可精简或省略。
4. 只输出 JSON，不要多余文字。` }
      ], { maxTokens: 2600 });

      state.llm.genData = data;
      const fileName = buildFileName(data);
      await buildResumeDocx(data, fileName);
      state.llm.genLoading = false;
      state.llm.genError = "";
      renderPane("resume");
      setStatus("已生成并下载：" + fileName);
    } catch (e) {
      state.llm.genLoading = false;
      state.llm.genError = "生成失败：" + e.message;
      renderPane("resume");
    }
  }

  function buildFileName(data) {
    const name = (data && data.name || "简历").replace(/[\\/:*?"<>|]/g, "");
    return `${name}-${state.facts.company || "定制"}-简历.docx`;
  }

  async function buildResumeDocx(data, fileName) {
    // docx 库已在 manifest 中静态加载（content script 世界），直接取
    let lib = (typeof window !== "undefined" && window.docx) || (typeof globalThis !== "undefined" && globalThis.docx);
    if (!lib || !lib.Document) {
      // 兜底：若未加载，尝试动态注入（注入到 content script 世界）
      try { await loadScript(chrome.runtime.getURL("lib/docx.umd.js")); } catch (e) { /* ignore */ }
      lib = (typeof window !== "undefined" && window.docx) || globalThis.docx;
    }
    if (!lib || !lib.Document) throw new Error("docx 生成库未加载（请重新加载扩展后再试）");
    const { Document, Packer, Paragraph, TextRun, AlignmentType, BorderStyle,
      TabStopType, TabStopPosition, Table, TableRow, TableCell, WidthType, convertInchesToTwip } = lib;

    const ACCENT = "1F6F6F";
    const children = [];
    const FONT = "微软雅黑";

    const sanitize = (s) => String(s == null ? "" : s)
      .replace(/\[([^\]]+)\]\((?:[^)]*)\)/g, "$1")   // [text](url) -> text
      .replace(/https?:\/\/[^\s)]+/g, "")            // 裸 URL 去掉
      .replace(/\*\*([^*]+)\*\*/g, "$1")             // **bold** -> bold
      .replace(/`([^`]+)`/g, "$1")                   // `code` -> code
      .replace(/[*_#>`]/g, "")                       // 残缺 markdown 符号
      .trim();
    const text = (t, opts = {}) => new TextRun({
      text: sanitize(t),
      bold: !!opts.bold, italics: !!opts.italics,
      size: opts.size || 20, color: opts.color || "222222",
      font: FONT
    });

    // 普通段落（可配行距/段后）
    const P = (t, opts = {}) => new Paragraph({
      children: Array.isArray(t) ? t : [text(t, opts)],
      spacing: { after: opts.after != null ? opts.after : 60, before: opts.before || 0, line: opts.line || 276 },
      alignment: opts.center ? AlignmentType.CENTER : (opts.right ? AlignmentType.RIGHT : AlignmentType.JUSTIFIED),
      indent: opts.indent ? { firstLine: convertInchesToTwip(0.0), left: convertInchesToTwip(0.0) } : undefined
    });

    // 章节标题：大字 + 底部粗横线
    const sectionTitle = (t) => new Paragraph({
      children: [text(t, { bold: true, size: 26, color: ACCENT })],
      spacing: { before: 260, after: 100 },
      border: { bottom: { color: ACCENT, space: 3, style: BorderStyle.SINGLE, size: 10 } }
    });

    // 项目符号：用真 bullet（docx 原生）
    const bullet = (t) => new Paragraph({
      children: [text(t, { size: 20 })],
      bullet: { level: 0 },
      spacing: { after: 50, line: 276 },
      indent: { left: convertInchesToTwip(0.25), hanging: convertInchesToTwip(0.18) }
    });

    // 一行两端对齐（左标题 + 右时间）用 tab stop 实现
    const titleWithDate = (left, right) => new Paragraph({
      tabStops: [{ type: TabStopType.RIGHT, position: TabStopPosition.MAX }],
      children: [
        text(left, { bold: true, size: 22, color: "1a1a1a" }),
        text("\t" + (right || ""), { size: 19, color: "666666" })
      ],
      spacing: { before: 120, after: 40, line: 264 }
    });

    // ===== 头部：姓名 + 联系方式 =====
    if (data.name) children.push(new Paragraph({
      children: [text(data.name, { bold: true, size: 44, color: "111111" })],
      alignment: AlignmentType.CENTER, spacing: { after: 80 }
    }));
    if (data.contact) children.push(new Paragraph({
      children: [text(data.contact, { size: 20, color: "555555" })],
      alignment: AlignmentType.CENTER, spacing: { after: 40 },
      border: { bottom: { color: "BBBBBB", space: 6, style: BorderStyle.SINGLE, size: 6 } }
    }));

    if (data.summary) { children.push(sectionTitle("个人简介")); children.push(P(data.summary)); }
    if (data.skills) { children.push(sectionTitle("专业技能")); children.push(P(data.skills)); }

    // 教育经历放工作经历之前（内容多时不会被冲到末页孤悬）
    if (Array.isArray(data.educations) && data.educations.length) {
      children.push(sectionTitle("教育经历"));
      for (const ed of data.educations) {
        const left = [ed.school, ed.major, ed.degree].filter(Boolean).join("  ·  ");
        children.push(titleWithDate(left, ed.period));
      }
    }

    if (Array.isArray(data.experiences) && data.experiences.length) {
      children.push(sectionTitle("工作经历"));
      for (const e of data.experiences) {
        children.push(titleWithDate([e.company, e.role].filter(Boolean).join("  ·  "), e.period));
        (e.points || []).forEach((p) => children.push(bullet(p)));
      }
    }
    if (Array.isArray(data.projects) && data.projects.length) {
      children.push(sectionTitle("项目经历"));
      for (const pr of data.projects) {
        children.push(titleWithDate([pr.name, pr.role].filter(Boolean).join("  ·  "), pr.period));
        (pr.points || []).forEach((p) => children.push(bullet(p)));
      }
    }

    const doc = new Document({
      styles: { default: { document: { run: { font: FONT, size: 20 } } } },
      sections: [{
        properties: {
          page: {
            margin: {
              top: convertInchesToTwip(0.6), bottom: convertInchesToTwip(0.6),
              left: convertInchesToTwip(0.7), right: convertInchesToTwip(0.7)
            }
          }
        },
        children
      }]
    });
    const blob = await Packer.toBlob(doc);
    downloadBlob(blob, fileName);
  }

  function downloadBlob(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = fileName;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1500);
  }

  // 动态注入脚本（懒加载大库用）
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error("脚本加载失败: " + src));
      (document.head || document.documentElement).appendChild(s);
    });
  }

  async function openSettings() {
    const cfg = await new Promise((r) => chrome.runtime.sendMessage({ type: "GET_CONFIG" }, (c) => r(c || {})));
    const wrap = document.createElement("div");
    wrap.className = "bi-modal-mask";
    wrap.innerHTML = `
      <div class="bi-modal">
        <div class="bi-modal-h">⚙ 设置</div>
        <label class="bi-field"><span>大模型 Base URL</span>
          <input id="cfg-base" placeholder="https://api.deepseek.com/v1" value="${esc(cfg.apiBase || "")}"/></label>
        <label class="bi-field"><span>API Key（可留空，仅用规则）</span>
          <input id="cfg-key" type="password" placeholder="sk-..." value="${esc(cfg.apiKey || "")}"/></label>
        <label class="bi-field"><span>模型名</span>
          <input id="cfg-model" placeholder="deepseek-chat" value="${esc(cfg.model || "deepseek-chat")}"/></label>
        <div class="bi-modal-tip">不填 Key 也能用全部规则功能（岗位总结、简历解析、匹配打分、修改建议）。填了 Key 才启用『✨ 大模型分析』，请求由插件后台直连你配置的接口，Key 只存本机浏览器。<br><br>已预置可选域名：DeepSeek / OpenAI / 通义(dashscope) / Kimi / 智谱。若用其他接口域名，需在 manifest 的 host_permissions 里补充该域名。</div>
        <div class="bi-modal-actions">
          <button class="bi-btn" id="cfg-cancel">取消</button>
          <button class="bi-btn primary" id="cfg-save">保存</button>
        </div>
      </div>`;
    document.body.appendChild(wrap);
    $("#cfg-cancel", wrap).onclick = () => wrap.remove();
    $("#cfg-save", wrap).onclick = () => {
      const c = {
        apiBase: $("#cfg-base", wrap).value.trim(),
        apiKey: $("#cfg-key", wrap).value.trim(),
        model: $("#cfg-model", wrap).value.trim() || "deepseek-chat"
      };
      chrome.runtime.sendMessage({ type: "SET_CONFIG", config: c }, () => { wrap.remove(); setStatus("设置已保存"); });
    };
  }

  /* ============================================================
   * 4. 启动
   * ============================================================ */
  async function boot() {
    // 仅在岗位详情页运行
    if (!/\/job_detail\//.test(location.href)) return;
    buildPanel();
    captureJob();
    render();  // 立即渲染岗位总结，避免等待 storage 回调
    // 恢复上次简历
    chrome.storage.local.get(["lastResumeText"], (r) => {
      if (r.lastResumeText) {
        state.resume = engine.parseResumeText(r.lastResumeText);
        if (state.facts) {
          state.match = engine.matchResumeToJob(state.resume, state.facts);
          state.suggestions = engine.ruleSuggestions(state.resume, state.facts, state.match);
          invalidate("resume"); // 简历已恢复，下次切到简历 tab 时渲染
        }
      }
      renderScoreChip();
    });
    // SPA 路由变化时重抓（BOSS 是单页应用）
    // 优化：用低频(2s)检查 + 仅在页面可见时检查，避免每 1.2s 常驻轮询拖累
    let lastUrl = location.href;
    const urlWatcher = setInterval(() => {
      if (document.hidden) return;               // 页面在后台时不检查
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        if (/\/job_detail\//.test(location.href)) {
          setTimeout(() => { state.llm = null; state.company = null; captureJob(); render(); }, 600);
        }
      }
    }, 2000);
    window.addEventListener("pagehide", () => clearInterval(urlWatcher), { once: true });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
