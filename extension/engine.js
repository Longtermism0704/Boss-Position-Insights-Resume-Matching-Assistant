/*
 * 规则引擎（无大模型也能工作的部分）
 * 暴露到 window.BossInsight.engine
 * 纯函数，无外部依赖，可被 content script 与后端复用。
 */
(function (global) {
  "use strict";

  /* ---------- 词库 ---------- */
  // 常见技能/关键词词典（用于简历-岗位匹配与命中统计）
  const SKILL_DICT = [
    // 编程语言
    "JavaScript", "TypeScript", "Python", "Java", "Go", "Golang", "C++", "C#", "PHP", "Ruby", "Rust", "Scala", "Kotlin", "Swift", "Objective-C", "Dart", "Shell", "Node.js", "Node",
    // 前端
    "React", "Vue", "Vue2", "Vue3", "Angular", "Svelte", "Next.js", "Nuxt", "Webpack", "Vite", "Rollup", "Babel", "ESLint", "HTML", "CSS", "Sass", "Less", "Tailwind", "小程序", "Taro", "uni-app", "Flutter", "React Native", "Electron",
    // 后端/框架
    "Spring", "Spring Boot", "Spring Cloud", "MyBatis", "Django", "Flask", "FastAPI", "Express", "Koa", "NestJS", "gRPC", "Dubbo", "RESTful", "GraphQL",
    // 数据/中间件
    "MySQL", "PostgreSQL", "Oracle", "Redis", "MongoDB", "Elasticsearch", "Kafka", "RabbitMQ", "RocketMQ", "ClickHouse", "HBase", "Hive", "Spark", "Flink", "Hadoop", "Zookeeper", "Nginx",
    // 运维/云
    "Docker", "Kubernetes", "K8s", "Jenkins", "Git", "GitLab", "CI/CD", "Linux", "AWS", "阿里云", "腾讯云", "华为云", "Prometheus", "Grafana", "Ansible", "Terraform", "DevOps", "SRE",
    // 数据/AI
    "机器学习", "深度学习", "TensorFlow", "PyTorch", "Pandas", "NumPy", "数据分析", "数据挖掘", "NLP", "CV", "大模型", "LLM", "RAG", "Prompt",
    // 产品/软技能
    "Axure", "Figma", "Sketch", "PRD", "数据分析", "项目管理", "PMP", "Scrum", "敏捷", "需求分析", "用户研究", "竞品分析", "供应链", "财务", "运营", "增长", "SEO", "SEM", "投放", "GMV", "转化率", "用户增长", "B端", "C端", "SaaS",
    // 通用
    "团队管理", "带团队", "跨部门", "沟通", "英语", "四六级", "证书", "CPA", "CFA", "法考"
  ];

  // 学历层级
  const EDU_RANK = {
    "博士": 5, "硕士": 4, "研究生": 4, "MBA": 4, "本科": 3, "学士": 3,
    "大专": 2, "专科": 2, "高职": 2, "高中": 1, "中专": 1, "初中": 0
  };

  const CITY_LIST = ["北京", "上海", "广州", "深圳", "杭州", "成都", "武汉", "南京", "西安", "苏州", "天津", "重庆", "长沙", "郑州", "青岛", "合肥", "厦门", "福州", "济南", "东莞", "佛山", "宁波", "无锡", "remote", "远程"];

  /* ---------- 工具 ---------- */
  function uniq(arr) { return Array.from(new Set(arr)); }
  function norm(s) { return (s || "").replace(/\s+/g, " ").trim(); }
  function escapeReg(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

  function findSkills(text) {
    if (!text) return [];
    const lower = text.toLowerCase();
    const hits = [];
    for (const kw of SKILL_DICT) {
      const k = kw.toLowerCase();
      // 英文用边界匹配，中文用包含
      if (/[a-z]/i.test(kw)) {
        const re = new RegExp("(^|[^a-z0-9+#.])" + escapeReg(k) + "([^a-z0-9+#.]|$)", "i");
        if (re.test(text)) hits.push(kw);
      } else if (lower.includes(k)) {
        hits.push(kw);
      }
    }
    // 去重并按长度降序（避免 Vue 覆盖 Vue3 之类重复统计时保留）
    return uniq(hits);
  }

  function parseSalary(str) {
    // 例: "15-25K·14薪" / "20-40K" / "1.5-2.5万"
    if (!str) return null;
    const s = str.replace(/\s/g, "");
    let m = s.match(/(\d+(?:\.\d+)?)[-~](\d+(?:\.\d+)?)K/i);
    if (m) {
      let months = 12;
      const mm = s.match(/(\d+)薪/);
      if (mm) months = parseInt(mm[1], 10);
      const lo = parseFloat(m[1]) * 1000;
      const hi = parseFloat(m[2]) * 1000;
      return { min: lo, max: hi, months, mid: (lo + hi) / 2, annualMid: ((lo + hi) / 2) * months };
    }
    m = s.match(/(\d+(?:\.\d+)?)[-~](\d+(?:\.\d+)?)万/);
    if (m) {
      let months = 12;
      const mm = s.match(/(\d+)薪/);
      if (mm) months = parseInt(mm[1], 10);
      const lo = parseFloat(m[1]) * 10000;
      const hi = parseFloat(m[2]) * 10000;
      return { min: lo, max: hi, months, mid: (lo + hi) / 2, annualMid: ((lo + hi) / 2) * months };
    }
    return null;
  }

  function parseExperience(str) {
    // 例: "3-5年" "5-10年" "1年以内" "经验不限" "应届"
    if (!str) return { raw: "", minYears: null, maxYears: null, type: "unknown" };
    const s = str.replace(/\s/g, "");
    if (/不限/.test(s)) return { raw: str, minYears: 0, maxYears: null, type: "any" };
    if (/应届|在校|实习/.test(s)) return { raw: str, minYears: 0, maxYears: 1, type: "graduate" };
    if (/年以内/.test(s)) {
      const m = s.match(/(\d+)/);
      return { raw: str, minYears: 0, maxYears: m ? parseInt(m[1], 10) : 1, type: "junior" };
    }
    const m = s.match(/(\d+)[-~](\d+)年/);
    if (m) return { raw: str, minYears: parseInt(m[1], 10), maxYears: parseInt(m[2], 10), type: "range" };
    const m2 = s.match(/(\d+)年以上/);
    if (m2) return { raw: str, minYears: parseInt(m2[1], 10), maxYears: null, type: "min" };
    return { raw: str, minYears: null, maxYears: null, type: "unknown" };
  }

  function eduRank(text) {
    if (!text) return null;
    let best = null;
    for (const k in EDU_RANK) {
      if (text.includes(k)) {
        if (best === null || EDU_RANK[k] > best) best = EDU_RANK[k];
      }
    }
    return best;
  }

  /* ---------- 岗位信息结构化 ---------- */
  const WATERMARK_RE = /来自\s*BOSS\s*直聘|BOSS直聘/gi;
  function cleanWatermark(s) { return (s || "").replace(WATERMARK_RE, "").replace(/\s+/g, " ").trim(); }

  // 标签清洗：去水印、去空、去明显噪声（如"软件实施经历"这种整句、职位名）
  function cleanTags(tags) {
    const out = [];
    for (let t of (tags || [])) {
      t = cleanWatermark(t).trim();
      if (!t) continue;
      if (t.length > 16) continue;              // 标签不会很长
      if (/经历|经验|要求|职责|岗位|直聘/gi.test(t)) continue;
      if (/相关专业|以上学历|及以上|年经验|优先|熟悉|精通|掌握/.test(t)) continue; // 要求类短语，非技能
      if (/(经理|专员|主管|总监|助理|实习生|工程师)$/.test(t) && !/^(ERP|SAP|运维|实施)$/i.test(t)) continue; // 纯职位名
      if (/实施经理|实施经|施经理/.test(t)) continue; // 水印切碎的残留
      if (!/[\u4e00-\u9fa5A-Za-z0-9]/.test(t)) continue;
      out.push(t);
    }
    return uniq(out);
  }

  function buildJobFacts(job) {
    // job: { title, company, salary, city, experience, education, tags[], description, companyInfo{} }
    const desc = cleanWatermark(norm(job.description || ""));
    const skillsFromDesc = findSkills(desc);
    const skillsFromTags = cleanTags(job.tags);
    // 标签里若有非词典词，也纳入（用户看到的岗位标签本身有价值），但过滤噪声
    const allSkills = uniq([...skillsFromTags, ...skillsFromDesc]);

    return {
      title: norm(job.title),
      company: norm(job.company),
      salary: norm(job.salary),
      salaryParsed: parseSalary(job.salary),
      city: norm(job.city),
      experience: norm(job.experience),
      experienceParsed: parseExperience(job.experience),
      education: norm(job.education),
      educationRank: eduRank(job.education),
      tags: skillsFromTags,
      skills: allSkills,
      description: desc,
      descLength: desc.length,
      responsibilities: extractResponsibilities(desc),
      requirements: extractRequirements(desc),
      companyIntro: cleanWatermark(norm(job.companyIntro || "")),
      companyGs: job.companyGs || {},
      companyInfo: job.companyInfo || {}
    };
  }

  function extractResponsibilities(desc) {
    return extractSection(desc, ["岗位职责", "工作职责", "职位职责", "岗位描述", "工作内容", "职责描述"], ["任职要求", "岗位要求", "职位要求", "任职资格", "要求", "任职条件"]);
  }
  function extractRequirements(desc) {
    return extractSection(desc, ["任职要求", "岗位要求", "职位要求", "任职资格", "任职条件"], ["岗位职责", "工作职责", "福利", "薪资", "加分项"]);
  }
  function extractSection(text, starts, ends) {
    if (!text) return [];
    let startIdx = -1, usedStart = "";
    for (const s of starts) {
      const i = text.indexOf(s);
      if (i >= 0 && (startIdx === -1 || i < startIdx)) { startIdx = i; usedStart = s; }
    }
    if (startIdx === -1) return [];
    let seg = text.slice(startIdx + usedStart.length);
    let endIdx = seg.length;
    for (const e of ends) {
      const j = seg.indexOf(e);
      if (j >= 0 && j < endIdx) endIdx = j;
    }
    seg = seg.slice(0, endIdx);
    // 拆分条目
    return seg
      .split(/[；;。\n]|(?:\d+[、.])|(?:[•·])/)
      .map((x) => norm(x.replace(/^[-—\s]+/, "")))
      .filter((x) => x.length >= 3)
      .slice(0, 20);
  }

  /* ---------- 简历解析（纯规则，从纯文本） ---------- */
  function parseResumeText(text) {
    text = text || "";
    const lines = text.split(/\r?\n/).map(norm).filter(Boolean);
    const skills = findSkills(text);

    // 学历：取最高
    let eduBest = null, eduRaw = "";
    for (const k in EDU_RANK) {
      if (text.includes(k)) {
        if (eduBest === null || EDU_RANK[k] > eduBest) { eduBest = EDU_RANK[k]; eduRaw = k; }
      }
    }

    // 工作年限估算：找 "X年经验" 或 "X年工作"；否则按经历年份跨度
    let years = null;
    const ym = text.match(/(\d+)\s*年(?:以上)?(?:工作)?经验/);
    if (ym) years = parseInt(ym[1], 10);
    if (years === null) {
      const yms = text.match(/(\d{1,2})\s*年/g) || [];
      const nums = yms.map((x) => parseInt(x, 10)).filter((n) => n >= 1 && n <= 40);
      if (nums.length) years = Math.max(...nums);
    }

    // 城市
    const city = CITY_LIST.find((c) => text.includes(c)) || "";

    // 邮箱、电话（脱敏展示）
    const email = (text.match(/[\w.+-]+@[\w-]+\.[\w.-]+/) || [])[0] || "";
    const phone = (text.match(/1[3-9]\d{9}/) || [])[0] || "";

    // 段落识别
    const hasProject = /项目(经历|经验|描述)/.test(text);
    const hasWork = /工作(经历|经验)|就职|任职/.test(text);
    const hasEdu = /教育(经历|背景)|学历/.test(text);
    const hasSelfEval = /自我评价|个人评价|自我介绍|个人总结/.test(text);

    // 量化成果检测（数字+%或万等）
    const quantHits = (text.match(/(\d+(?:\.\d+)?\s*(?:%|万|亿|k|K|人|个|倍|x))/g) || []).slice(0, 20);

    return {
      raw: text,
      charCount: text.length,
      skills,
      educationRank: eduBest,
      educationRaw: eduRaw,
      years,
      city,
      email, phone,
      sections: { hasWork, hasProject, hasEdu, hasSelfEval },
      quantHits,
      lineCount: lines.length
    };
  }

  /* ---------- 简历 vs 岗位 匹配 ---------- */
  function matchResumeToJob(resume, jobFacts) {
    const jobSkills = jobFacts.skills || [];
    const resumeSkills = resume.skills || [];
    const resumeLower = (resume.raw || "").toLowerCase();

    const matched = [], missing = [];
    for (const s of jobSkills) {
      const hit = resumeSkills.some((r) => r.toLowerCase() === s.toLowerCase()) ||
        (resumeLower.includes(s.toLowerCase()) && s.length >= 2);
      (hit ? matched : missing).push(s);
    }

    const skillScore = jobSkills.length ? matched.length / jobSkills.length : 0;

    // 经验匹配
    let expScore = 0.6, expNote = "经验信息不足，按中性计";
    const jExp = jobFacts.experienceParsed;
    if (jExp && resume.years != null) {
      if (jExp.minYears != null && jExp.maxYears != null) {
        if (resume.years >= jExp.minYears && resume.years <= jExp.maxYears) { expScore = 1; expNote = "经验区间完全匹配"; }
        else if (resume.years < jExp.minYears) { expScore = Math.max(0.2, resume.years / jExp.minYears * 0.8); expNote = `经验偏少（要求${jExp.minYears}-${jExp.maxYears}年，你约${resume.years}年）`; }
        else { expScore = 0.85; expNote = "经验高于要求（可谈薪，但注意是否 overqualified）"; }
      } else if (jExp.minYears != null) {
        expScore = resume.years >= jExp.minYears ? 1 : Math.max(0.3, resume.years / jExp.minYears);
        expNote = resume.years >= jExp.minYears ? "满足最低年限" : `年限略低于要求${jExp.minYears}年`;
      } else if (jExp.type === "any" || jExp.type === "graduate") { expScore = 0.9; expNote = "岗位不限经验"; }
    }

    // 学历匹配
    let eduScore = 0.7, eduNote = "学历信息不足，按中性计";
    if (jobFacts.educationRank != null && resume.educationRank != null) {
      if (resume.educationRank >= jobFacts.educationRank) { eduScore = 1; eduNote = "学历符合要求"; }
      else { eduScore = 0.4; eduNote = `学历低于要求（要求${jobFacts.education || "本科"}）`; }
    }

    // 城市匹配
    let cityScore = 0.6, cityNote = "城市未判定";
    if (jobFacts.city && resume.city) {
      if (jobFacts.city.includes(resume.city) || resume.city.includes(jobFacts.city)) { cityScore = 1; cityNote = "城市匹配"; }
      else { cityScore = 0.3; cityNote = `城市不一致（岗位在${jobFacts.city}，简历在${resume.city}）`; }
    }

    // 综合
    const total = skillScore * 0.55 + expScore * 0.25 + eduScore * 0.12 + cityScore * 0.08;

    return {
      total: Math.round(total * 100),
      breakdown: [
        { name: "技能匹配", score: Math.round(skillScore * 100), weight: 0.55, note: `命中 ${matched.length}/${jobSkills.length} 项岗位关键词` },
        { name: "经验匹配", score: Math.round(expScore * 100), weight: 0.25, note: expNote },
        { name: "学历匹配", score: Math.round(eduScore * 100), weight: 0.12, note: eduNote },
        { name: "城市匹配", score: Math.round(cityScore * 100), weight: 0.08, note: cityNote }
      ],
      matchedSkills: matched,
      missingSkills: missing,
      notes: [expNote, eduNote, cityNote]
    };
  }

  /* ---------- 修改建议（规则） ---------- */
  function ruleSuggestions(resume, jobFacts, match) {
    const tips = [];
    const sec = resume.sections || {};

    if (!sec.hasWork) tips.push({ level: "high", tag: "结构", text: "简历缺少明确的『工作经历』段落。HR 首先看这段，建议补上，每段用『公司｜岗位｜时间』开头。" });
    if (!sec.hasProject) tips.push({ level: "high", tag: "结构", text: "缺少『项目经历』。技术/产品岗尤其看重项目，建议每个项目写：背景→你的职责→技术栈→量化结果。" });
    if (!sec.hasSelfEval) tips.push({ level: "low", tag: "结构", text: "可加 2–3 行『自我评价』，突出与目标岗位最相关的优势。" });

    if ((resume.quantHits || []).length < 3) tips.push({ level: "high", tag: "量化", text: `全篇量化成果偏少（仅 ${(resume.quantHits || []).length} 处）。把『负责X』改成『主导X，使指标从A提升到B（+N%）』，至少补 3–5 个数字。` });

    if (match.missingSkills && match.missingSkills.length) {
      tips.push({
        level: "high", tag: "关键词",
        text: `岗位要求但简历未体现的关键词：${match.missingSkills.slice(0, 12).join("、")}。若确有相关经验，用岗位原词写进简历（利于 ATS/HR 初筛）。切忌编造。`
      });
    }
    if (match.matchedSkills && match.matchedSkills.length) {
      tips.push({
        level: "mid", tag: "强化",
        text: `已命中：${match.matchedSkills.slice(0, 12).join("、")}。建议把这些词前置到『技能』或各段首句，让 6 秒扫读时第一眼看到。`
      });
    }

    const jExp = jobFacts.experienceParsed;
    if (jExp && jExp.type === "range" && resume.years != null && resume.years < jExp.minYears) {
      tips.push({ level: "mid", tag: "经验", text: `岗位要求 ${jExp.minYears}-${jExp.maxYears} 年，你约 ${resume.years} 年。可强调『等效经验』：独立负责过的项目复杂度、带过的团队、拿到的结果，弥补年限。` });
    }
    if (jobFacts.educationRank != null && resume.educationRank != null && resume.educationRank < jobFacts.educationRank) {
      tips.push({ level: "mid", tag: "学历", text: "学历低于要求时，突出证书、竞赛、开源或个人作品等硬证据，弱化学历权重。" });
    }

    tips.push({ level: "low", tag: "格式", text: "控制在 1–2 页，倒序排列经历；删除与目标岗位无关的中学/久远经历；统一字体字号，导出 PDF。" });

    return tips;
  }

  /* ---------- 岗位总结（规则版） ---------- */
  function ruleJobSummary(jobFacts) {
    const parts = [];
    const sp = jobFacts.salaryParsed;
    if (sp) parts.push(`薪资 ${jobFacts.salary}（年约 ${(sp.annualMid / 1000).toFixed(0)}K${sp.months !== 12 ? "，" + sp.months + "薪" : ""}）`);
    if (jobFacts.city) parts.push(`地点 ${jobFacts.city}`);
    if (jobFacts.experience) parts.push(`经验 ${jobFacts.experience}`);
    if (jobFacts.education) parts.push(`学历 ${jobFacts.education}`);

    return {
      headline: [jobFacts.company, jobFacts.title].filter(Boolean).join(" · "),
      basics: parts,
      coreSkills: jobFacts.skills.slice(0, 15),
      responsibilities: jobFacts.responsibilities,
      requirements: jobFacts.requirements,
      redFlags: detectJobRedFlags(jobFacts),
      questions: generateInterviewQuestions(jobFacts)
    };
  }

  function detectJobRedFlags(jobFacts) {
    const flags = [];
    const d = jobFacts.description || "";
    if (jobFacts.descLength && jobFacts.descLength < 120) flags.push("职位描述很短（<120字），信息不足，实际工作内容可能需向 HR 确认。");
    if (/外包|驻场|派遣/.test(d) || /外包|驻场/.test(jobFacts.title)) flags.push("描述含『外包/驻场/派遣』字样，注意用工形式与转正机会。");
    if (/大小周|996|单休|加班/.test(d)) flags.push("提及加班/大小周/单休，注意工作强度。");
    if (/急招|高薪诚聘|无经验可|包吃住|月入/.test(d)) flags.push("含招聘话术式表述，需核实真实岗位与薪酬结构。");
    if (!jobFacts.experience || /不限/.test(jobFacts.experience) && /3|5|经验/.test(d) === false) { /* 忽略 */ }
    if (jobFacts.salaryParsed && jobFacts.salaryParsed.max > 0 && (jobFacts.salaryParsed.months > 12)) flags.push(`年终另发 ${jobFacts.salaryParsed.months - 12} 个月，年包构成需确认是否含绩效浮动。`);
    return flags;
  }

  function generateInterviewQuestions(jobFacts) {
    // 只取真实技能词（词典里的），避免把"智慧码头/toB/信创项目"这类标签当技能套模板
    const dictSet = new Set(SKILL_DICT.map((x) => x.toLowerCase()));
    const coreSkills = (jobFacts.skills || []).filter((s) => dictSet.has(s.toLowerCase())).slice(0, 3);
    const title = jobFacts.title || "这个岗位";

    // 针对技能的多句式模板（不用同一句套到底）
    const skillTemplates = [
      (s) => `请举一个你用 ${s} 解决实际问题的例子：当时背景是什么、你具体做了什么、结果如何？`,
      (s) => `你在项目中是怎么用 ${s} 的？遇到过最棘手的问题是什么，怎么定位和解决的？`,
      (s) => `如果让你在新项目里从零搭建 ${s} 相关的东西，你会怎么设计？有哪些坑要避开？`,
      (s) => `你觉得用好 ${s} 的关键是什么？有没有踩过坑、后来怎么改进的？`
    ];

    const qs = [];
    coreSkills.forEach((s, idx) => qs.push(skillTemplates[idx % skillTemplates.length](s)));

    // 通用专业/项目问题（不同角度，不重复句式）
    qs.push(`结合你过往经历，说一个你最有成就感的项目：你在其中的角色和具体贡献是什么？`);
    qs.push(`讲一次你在${title}相关工作中和他人意见不一致的情况，你是怎么推动达成一致的？`);

    // 反问 HR / 团队 / 业务（这部分才是真正有价值的"该问的问题"）
    qs.push("这个岗位入职后前 3–6 个月，最希望我交付的具体成果是什么？怎么衡量做得好？");
    qs.push("团队目前的分工和协作方式是怎样的？这个岗位是新增编制还是接替？");
    qs.push("这个业务/产品现在处于什么阶段，你们最想解决的核心问题是什么？");

    return qs.slice(0, 8);
  }

  /* ---------- 公司情报：规则版推断（不查任何网站，基于公司名+JD，明确标注为推断） ---------- */
  function ruleCompanyHints(name, jobFacts) {
    name = (name || "").trim();
    const d = (jobFacts && jobFacts.description) || "";
    const title = (jobFacts && jobFacts.title) || "";
    const text = name + " " + d + " " + title;

    // 从公司名/描述猜测行业
    const industryMap = [
      { re: /银行|农商|信用社/, tag: "金融/银行" },
      { re: /保险|人寿|财险/, tag: "保险" },
      { re: /证券|基金|资管/, tag: "证券基金" },
      { re: /科技|信息技术|软件|网络|数据|智能|云|数字/, tag: "科技/IT" },
      { re: /机器人|RPA|自动化|智能装备/, tag: "智能制造/RPA" },
      { re: /医疗|生物|医药|健康|基因/, tag: "医疗健康" },
      { re: /教育|培训|学院|学堂/, tag: "教育" },
      { re: /传媒|文化|影视|广告|公关/, tag: "传媒文化" },
      { re: /地产|置业|建设|建筑|工程/, tag: "地产/建筑" },
      { re: /汽车|新能源|电池/, tag: "汽车/新能源" },
      { re: /物流|供应链|运输|货运/, tag: "物流供应链" },
      { re: /游戏|互动|娱乐/, tag: "游戏娱乐" },
      { re: /电商|商贸|零售|贸易/, tag: "电商/商贸" },
      { re: /咨询|服务|外包/, tag: "咨询/服务外包" }
    ];
    const industries = [];
    for (const it of industryMap) if (it.re.test(text)) industries.push(it.tag);

    const biz = [];
    if (industries.length) biz.push(`从公司名与岗位描述判断，主营业务可能涉及：${Array.from(new Set(industries)).join("、")}。（推断，需核实）`);
    if (/RPA|机器人流程自动化|automation/i.test(text)) biz.push("岗位/公司涉及 RPA（机器人流程自动化），通常是给企业做流程自动化/数字员工的产品或服务商。");
    if (/SaaS|B端|toB|企业服务/i.test(text)) biz.push("偏 B 端 / 企业服务（SaaS），客户多为企业/机构。");
    if (/外包|驻场|派遣/i.test(d)) biz.push("描述含『外包/驻场/派遣』：可能是人力外包或驻场交付模式，注意用工主体与晋升通道。");
    if (/C轮|B轮|A轮|融资|上市|IPO/i.test(d) || /创投|资本/.test(name)) biz.push("招聘/描述提及融资或资本，注意用企业查询核实实际融资与经营状态。");

    // 规模线索（来自侧栏 meta）
    const meta = (jobFacts && jobFacts.companyInfo) || {};

    // 该核实什么（这是最实用的部分）
    const todo = [
      "工商信息：成立时间、注册资本、参保人数（参保人数≈真实在职规模，比『500-999人』这种口径更实）",
      "经营状态与风险：是否失信/被执行/经营异常、有无大量开庭公告",
      "招投标：有无政府采购/大客户中标记录（判断业务真实性）",
      "融资与股东：最近一轮融资时间、投资方背景、股权是否频繁变更",
      "员工口碑：脉脉/看准网的加班、年终、裁员、管理风格评价"
    ];

    return {
      headline: name || "(未识别公司名)",
      industry: Array.from(new Set(industries)),
      business: biz,
      todo,
      note: "以上为基于『公司名称 + 岗位描述』的规则推断，未联网核实任何工商数据，仅供参考；关键信息请以下方平台原始页面为准。"
    };
  }

  const engine = {
    SKILL_DICT, EDU_RANK,
    findSkills, parseSalary, parseExperience, eduRank,
    buildJobFacts, parseResumeText, matchResumeToJob, ruleSuggestions,
    ruleJobSummary, detectJobRedFlags, generateInterviewQuestions,
    ruleCompanyHints
  };

  if (typeof module !== "undefined" && module.exports) module.exports = engine;
  (global.BossInsight = global.BossInsight || {}).engine = engine;
})(typeof window !== "undefined" ? window : globalThis);
