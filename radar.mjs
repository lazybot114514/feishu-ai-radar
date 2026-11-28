#!/usr/bin/env node
/**
 * 飞书 AI 热点雷达 (Feishu AI Radar)
 * - 纯 Node.js 内置模块，零第三方依赖
 * - 100% 抓取公开 RSS / 官方公开 API，不碰谷歌账号登录态，0 封号风险
 * - 支持飞书自定义机器人 Webhook（含可选 HMAC-SHA256 签名校验）
 * - 支持可选接入任意官方 OpenAI 兼容 API（如 DeepSeek / Kimi）自动翻译 + 提炼公众号选题角度
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const HISTORY_FILE = path.join(DATA_DIR, 'sent_history.json');

// ======================== 1. 读取 .env 配置 ========================
function loadEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadEnv(path.join(__dirname, '.env'));

const ARGS = new Set(process.argv.slice(2));
const IS_DRY_RUN = ARGS.has('--dry-run');
const IS_TEST = ARGS.has('--test');
const IS_FORCE = ARGS.has('--force'); // 忽略已推送历史，重新抓取

const CONFIG = {
  webhookUrl: (process.env.FEISHU_WEBHOOK_URL || '').trim(),
  webhookSecret: (process.env.FEISHU_WEBHOOK_SECRET || '').trim(),
  lookbackHours: Number(process.env.LOOKBACK_HOURS || 48),
  githubDays: Number(process.env.GITHUB_LOOKBACK_DAYS || 7),
  maxPerSection: Number(process.env.MAX_PER_SECTION || 5),
  autoTranslate: (process.env.AUTO_TRANSLATE || 'true').toLowerCase() !== 'false',
  llmBaseUrl: (process.env.LLM_BASE_URL || '').trim().replace(/\/$/, ''),
  llmApiKey: (process.env.LLM_API_KEY || '').trim(),
  llmModel: (process.env.LLM_MODEL || 'deepseek-chat').trim(),
};

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) FeishuAIRadar/1.0';

// 通用信源的 AI 关键词过滤（用于 HN、36kr 等综合平台）
const AI_KEYWORD_RE =
  /\b(ai|llm|llms|gpt|claude|anthropic|openai|gemini|deepseek|qwen|kimi|minimax|mistral|llama|agent|agents|mcp|rag|vibe\s*coding|cursor|codex|antigravity|copilot|diffusion|sora|seedance|midjourney|hugging\s*face|transformer|nvidia|cuda|agi|inference|reasoning|multimodal|robotics|embodied)\b|人工智能|大模型|智能体|算力|具身智能|千问|混元|豆包|智谱|宇树|生视频|生图|提示词|开源模型/i;

// ======================== 2. 工具函数 ========================
async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        'User-Agent': USER_AGENT,
        ...(options.headers || {}),
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

function decodeHtml(str = '') {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeFeishuMd(str = '') {
  return str.replace(/\[/g, '【').replace(/\]/g, '】').replace(/\r?\n/g, ' ').trim();
}

function parseRssOrAtom(xml, sourceName) {
  const items = [];
  const isAtom = /<feed[\s>]/i.test(xml) && /<entry[\s>]/i.test(xml);
  const blockRegex = isAtom ? /<entry\b[\s\S]*?<\/entry>/gi : /<item\b[\s\S]*?<\/item>/gi;
  const blocks = xml.match(blockRegex) || [];

  for (const block of blocks) {
    const pick = (tag) => {
      const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i'));
      return m ? decodeHtml(m[1]) : '';
    };

    const title = pick('title');
    let link = '';
    if (isAtom) {
      const altLink = block.match(/<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i);
      const anyLink = block.match(/<link[^>]*href=["']([^"']+)["']/i);
      link = (altLink && altLink[1]) || (anyLink && anyLink[1]) || pick('link');
    } else {
      link = pick('link') || pick('guid');
    }
    link = decodeHtml(link);

    const dateStr = pick('pubDate') || pick('published') || pick('updated') || pick('dc:date');
    const publishedAt = dateStr ? Date.parse(dateStr) : NaN;
    const summary = (pick('description') || pick('summary') || '').slice(0, 140);

    if (title && link && /^https?:\/\//i.test(link)) {
      items.push({
        source: sourceName,
        title,
        link,
        summary,
        publishedAt: Number.isNaN(publishedAt) ? Date.now() : publishedAt,
      });
    }
  }
  return items;
}

function formatTimeAgo(ts) {
  if (!ts || Number.isNaN(ts)) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60000));
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}小时前`;
  return `${Math.floor(diffHr / 24)}天前`;
}

function loadHistory() {
  if (IS_FORCE || !fs.existsSync(HISTORY_FILE)) return new Set();
  try {
    const arr = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

function saveHistory(set) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  // 只保留最近 800 条已推送链接，防止文件无限增长
  const arr = Array.from(set).slice(-800);
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(arr, null, 2), 'utf8');
}

// ======================== 3. 抓取各路公开信源 ========================
async function fetchRssSource(name, url, { requireAiKeyword = false, lookbackHours = CONFIG.lookbackHours } = {}) {
  const res = await fetchWithTimeout(url);
  const xml = await res.text();
  const cutoff = Date.now() - lookbackHours * 3600 * 1000;
  let items = parseRssOrAtom(xml, name).filter((it) => it.publishedAt >= cutoff);
  if (requireAiKeyword) {
    items = items.filter((it) => AI_KEYWORD_RE.test(`${it.title} ${it.summary}`));
  }
  return items;
}

async function fetchHackerNews() {
  const cutoffSec = Math.floor((Date.now() - CONFIG.lookbackHours * 3600 * 1000) / 1000);
  const [frontRes, aiRes] = await Promise.all([
    fetchWithTimeout('https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=30'),
    fetchWithTimeout(
      `https://hn.algolia.com/api/v1/search_by_date?tags=story&numericFilters=points>40,created_at_i>${cutoffSec}&hitsPerPage=50`
    ),
  ]);
  const [frontData, aiData] = await Promise.all([frontRes.json(), aiRes.json()]);
  const seen = new Set();
  const merged = [];

  for (const hit of [...(frontData.hits || []), ...(aiData.hits || [])]) {
    if (!hit.objectID || seen.has(hit.objectID)) continue;
    seen.add(hit.objectID);
    const title = (hit.title || '').trim();
    if (!AI_KEYWORD_RE.test(title)) continue;
    const points = hit.points || 0;
    const comments = hit.num_comments || 0;
    if (points < 35) continue;
    const link = hit.url || `https://news.ycombinator.com/item?id=${hit.objectID}`;
    merged.push({
      source: 'Hacker News',
      title,
      link,
      meta: `🔥${points}赞 · 💬${comments}评`,
      score: points,
      publishedAt: (hit.created_at_i || 0) * 1000,
    });
  }
  return merged.sort((a, b) => b.score - a.score);
}

async function fetchGithubRising() {
  const sinceDate = new Date(Date.now() - CONFIG.githubDays * 86400 * 1000).toISOString().slice(0, 10);
  // GitHub Search API 限制单条查询最多 5 个 OR
  const q = encodeURIComponent(`(ai OR llm OR agent OR mcp) created:>${sinceDate}`);
  const url = `https://api.github.com/search/repositories?q=${q}&sort=stars&order=desc&per_page=10`;
  const res = await fetchWithTimeout(url, {
    headers: { Accept: 'application/vnd.github+json' },
  });
  const data = await res.json();
  return (data.items || [])
    .filter((repo) => (repo.stargazers_count || 0) >= 50)
    .map((repo) => ({
      source: 'GitHub',
      title: repo.full_name,
      summary: (repo.description || '无简介').slice(0, 220),
      link: repo.html_url,
      meta: `⭐${repo.stargazers_count.toLocaleString()}`,
      score: repo.stargazers_count,
      publishedAt: Date.parse(repo.created_at),
    }));
}

async function fetchHuggingFacePapers() {
  const res = await fetchWithTimeout('https://huggingface.co/api/daily_papers?limit=15');
  const data = await res.json();
  return (Array.isArray(data) ? data : [])
    .map((entry) => {
      const p = entry.paper || entry;
      const upvotes = p.upvotes || entry.upvotes || 0;
      return {
        source: 'HF Papers',
        title: (p.title || entry.title || '').replace(/\s+/g, ' ').trim(),
        link: p.id ? `https://huggingface.co/papers/${p.id}` : 'https://huggingface.co/papers',
        meta: `👍${upvotes}`,
        score: upvotes,
        publishedAt: Date.parse(entry.publishedAt || p.publishedAt || '') || Date.now(),
      };
    })
    .filter((it) => it.title)
    .sort((a, b) => b.score - a.score);
}

// ======================== 4. 汇总并去重 ========================
async function collectAllHotspots() {
  const jobs = [
    // 1) 大厂官方发布（放宽到 7 天，避免错过重磅博客）
    { key: 'official', label: 'OpenAI', fn: () => fetchRssSource('OpenAI', 'https://openai.com/news/rss.xml', { lookbackHours: 168 }) },
    { key: 'official', label: 'Anthropic', fn: () => fetchRssSource('Anthropic', 'https://raw.githubusercontent.com/Olshansk/rss-feeds/main/feeds/feed_anthropic_news.xml', { lookbackHours: 168 }) },
    { key: 'official', label: 'Google AI', fn: () => fetchRssSource('Google AI', 'https://blog.google/technology/ai/rss/', { lookbackHours: 168 }) },
    { key: 'official', label: 'DeepMind', fn: () => fetchRssSource('DeepMind', 'https://deepmind.google/blog/rss.xml', { lookbackHours: 168 }) },

    // 2) 海外极客与外媒
    { key: 'global', label: 'Hacker News', fn: fetchHackerNews },
    { key: 'global', label: 'TechCrunch AI', fn: () => fetchRssSource('TechCrunch', 'https://techcrunch.com/category/artificial-intelligence/feed/') },
    { key: 'global', label: 'The Verge AI', fn: () => fetchRssSource('The Verge', 'https://www.theverge.com/rss/ai-artificial-intelligence/index.xml') },

    // 3) GitHub 近期飙升开源项目
    { key: 'github', label: 'GitHub', fn: fetchGithubRising },

    // 4) 中文 AI 媒体（全部验证返回标准 XML）
    { key: 'cn', label: '量子位', fn: () => fetchRssSource('量子位', 'https://www.qbitai.com/feed') },
    { key: 'cn', label: 'IT之家', fn: () => fetchRssSource('IT之家', 'https://www.ithome.com/rss/', { requireAiKeyword: true }) },
    { key: 'cn', label: '爱范儿', fn: () => fetchRssSource('爱范儿', 'https://www.ifanr.com/feed', { requireAiKeyword: true }) },
    { key: 'cn', label: '少数派', fn: () => fetchRssSource('少数派', 'https://sspai.com/feed', { requireAiKeyword: true }) },
    { key: 'cn', label: 'Solidot', fn: () => fetchRssSource('Solidot', 'https://www.solidot.org/index.rss', { requireAiKeyword: true }) },

    // 5) 前沿高赞论文
    { key: 'papers', label: 'HF Papers', fn: fetchHuggingFacePapers },
  ];

  const buckets = { official: [], global: [], github: [], cn: [], papers: [] };
  const stats = { ok: [], failed: [] };

  const results = await Promise.allSettled(jobs.map((j) => j.fn()));
  results.forEach((res, idx) => {
    const job = jobs[idx];
    if (res.status === 'fulfilled') {
      buckets[job.key].push(...res.value);
      stats.ok.push(`${job.label}(${res.value.length})`);
    } else {
      stats.failed.push(`${job.label}: ${res.reason?.message || 'failed'}`);
    }
  });

  const history = loadHistory();
  const seenRun = new Set();

  const dedupeAndSlice = (arr, limit, { sortByScore = false, maxPerSource = 0 } = {}) => {
    const filtered = arr.filter((it) => {
      if (history.has(it.link) || seenRun.has(it.link)) return false;
      seenRun.add(it.link);
      return true;
    });
    filtered.sort((a, b) => {
      if (sortByScore && (b.score || 0) !== (a.score || 0)) {
        return (b.score || 0) - (a.score || 0);
      }
      return (b.publishedAt || 0) - (a.publishedAt || 0);
    });
    if (!maxPerSource) return filtered.slice(0, limit);
    const picked = [];
    const sourceCount = new Map();
    for (const it of filtered) {
      const cnt = sourceCount.get(it.source) || 0;
      if (cnt >= maxPerSource) continue;
      picked.push(it);
      sourceCount.set(it.source, cnt + 1);
      if (picked.length >= limit) break;
    }
    return picked;
  };

  const selected = {
    official: dedupeAndSlice(buckets.official, CONFIG.maxPerSection, { maxPerSource: 2 }),
    global: dedupeAndSlice(buckets.global, CONFIG.maxPerSection + 1, { sortByScore: true, maxPerSource: 4 }),
    github: dedupeAndSlice(buckets.github, 4, { sortByScore: true }),
    cn: dedupeAndSlice(buckets.cn, CONFIG.maxPerSection + 1, { maxPerSource: 2 }),
    papers: dedupeAndSlice(buckets.papers, 3, { sortByScore: true }),
  };

  return { selected, stats, history };
}

// ======================== 5. 免费免 Key 英译中（MyMemory 公开接口） ========================
const HAS_ZH_RE = /[\u4e00-\u9fa5]/;

async function translateEnToZh(text) {
  if (!text || HAS_ZH_RE.test(text)) return text;
  const trimmed = text.slice(0, 350);
  try {
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(trimmed)}&langpair=en|zh-CN`;
    const res = await fetchWithTimeout(url, {}, 8000);
    const data = await res.json();
    const out = data?.responseData?.translatedText?.trim();
    if (out && !/MYMEMORY WARNING|QUERY LENGTH LIMIT/i.test(out)) {
      return out;
    }
  } catch {
    // 翻译失败时静默回退原文，不影响推送
  }
  return text;
}

async function enrichChineseTranslations(selected) {
  if (!CONFIG.autoTranslate) return;
  const tasks = [];
  for (const it of [...selected.official, ...selected.global, ...selected.papers]) {
    if (!HAS_ZH_RE.test(it.title)) {
      tasks.push(async () => {
        const zh = await translateEnToZh(it.title);
        if (zh && zh !== it.title) it.zhTitle = zh;
      });
    }
  }
  for (const it of selected.github) {
    if (it.summary && !HAS_ZH_RE.test(it.summary)) {
      tasks.push(async () => {
        const zh = await translateEnToZh(it.summary);
        if (zh && zh !== it.summary) it.zhSummary = zh;
      });
    }
  }
  // 每次并发 4 条，避免触发免费接口限流
  for (let i = 0; i < tasks.length; i += 4) {
    await Promise.all(tasks.slice(i, i + 4).map((fn) => fn()));
  }
}

// ======================== 6. 可选：官方 API 提炼选题角度 ========================
async function maybeGenerateTopicPicks(selected) {
  if (!CONFIG.llmApiKey || !CONFIG.llmBaseUrl) return null;

  const allItems = [
    ...selected.official,
    ...selected.global,
    ...selected.github,
    ...selected.cn,
  ].slice(0, 18);

  if (allItems.length === 0) return null;

  const listText = allItems
    .map((it, i) => `${i + 1}. [${it.source}] ${it.title}${it.meta ? ` (${it.meta})` : ''}${it.summary ? ` - ${it.summary}` : ''}`)
    .join('\n');

  const prompt = `你是一个泛AI公众号的资深选题编辑（读者是爱折腾AI工具、关心模型性价比与实操落地的职场人/极客）。
请从下面今天抓取到的热点里，挑出最值得写成公众号文章的 3 个选题，严格按以下格式输出（不要废话、不要AI套话、说人话）：

1. **标题方向**（一句话说清核心看点）
   切入角度：一句话点明怎么写最容易爆（比如实测对比国产平替 / 避坑省钱 / 奇观拆解+抄作业）

今日热点清单：
${listText}`;

  try {
    const res = await fetchWithTimeout(
      `${CONFIG.llmBaseUrl}/chat/completions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${CONFIG.llmApiKey}`,
        },
        body: JSON.stringify({
          model: CONFIG.llmModel,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.6,
        }),
      },
      30000
    );
    const data = await res.json();
    return data?.choices?.[0]?.message?.content?.trim() || null;
  } catch (err) {
    console.warn('[WARN] 可选 LLM 选题提炼失败，将直接发送原始热点卡片:', err.message);
    return null;
  }
}

// ======================== 6. 组装飞书交互卡片 ========================
function buildSectionMd(title, items) {
  if (!items || items.length === 0) return null;
  const lines = items.map((it, i) => {
    const displayTitle = escapeFeishuMd(it.zhTitle || it.title);
    const badge = it.meta ? `  ${it.meta}` : '';
    const timeTag = it.publishedAt ? ` · ${formatTimeAgo(it.publishedAt)}` : '';
    const descText = it.zhSummary || it.summary;
    const desc = it.source === 'GitHub' && descText ? `\n   ↳ ${escapeFeishuMd(descText)}` : '';
    return `${i + 1}. **[${it.source}]** [${displayTitle}](${it.link})${badge}${timeTag}${desc}`;
  });
  return `**${title}**\n${lines.join('\n')}`;
}

function buildFeishuCard(selected, topicPicks, stats) {
  const nowStr = new Date().toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  const totalCount =
    selected.official.length +
    selected.global.length +
    selected.github.length +
    selected.cn.length +
    selected.papers.length;

  const elements = [];

  if (topicPicks) {
    elements.push({
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: `**🎯 今日建议选题（AI 预筛）**\n${topicPicks}`,
      },
    });
    elements.push({ tag: 'hr' });
  }

  const sections = [
    buildSectionMd('🏛️ 大厂官方发布（近7天）', selected.official),
    buildSectionMd('🔥 海外极客热议 & 科技快讯', selected.global),
    buildSectionMd('🛠️ GitHub 近7天飙升开源 AI 项目', selected.github),
    buildSectionMd('🇨🇳 国内 AI 圈动态', selected.cn),
    buildSectionMd('📄 HuggingFace 每日高赞论文', selected.papers),
  ].filter(Boolean);

  sections.forEach((md, idx) => {
    elements.push({
      tag: 'div',
      text: { tag: 'lark_md', content: md },
    });
    if (idx < sections.length - 1) {
      elements.push({ tag: 'hr' });
    }
  });

  if (elements.length === 0) {
    elements.push({
      tag: 'div',
      text: { tag: 'lark_md', content: '过去一段时间内暂无未推送过的新增 AI 热点。' },
    });
  }

  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: `共抓取 ${totalCount} 条新热点 · 推送时间 ${nowStr} · 成功源 ${stats.ok.length} 个`,
      },
    ],
  });

  return {
    config: { wide_screen_mode: true },
    header: {
      template: 'wathet',
      title: {
        tag: 'plain_text',
        content: `📡 AI 公众号热点雷达 | ${nowStr}`,
      },
    },
    elements,
  };
}

// ======================== 7. 发送飞书 Webhook ========================
function generateFeishuSign(secret) {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const stringToSign = `${timestamp}\n${secret}`;
  const sign = crypto.createHmac('sha256', stringToSign).update('').digest('base64');
  return { timestamp, sign };
}

async function sendToFeishu(card) {
  if (!CONFIG.webhookUrl) {
    throw new Error('未配置 FEISHU_WEBHOOK_URL，请先在 .env 文件中填入飞书自定义机器人 Webhook 地址。');
  }

  const payload = {
    msg_type: 'interactive',
    card,
  };

  if (CONFIG.webhookSecret) {
    const { timestamp, sign } = generateFeishuSign(CONFIG.webhookSecret);
    payload.timestamp = timestamp;
    payload.sign = sign;
  }

  const res = await fetchWithTimeout(CONFIG.webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const data = await res.json();
  if (data.code !== 0 && data.StatusCode !== 0) {
    throw new Error(`飞书接口返回错误: ${JSON.stringify(data)}`);
  }
  return data;
}

// ======================== 8. 主流程 ========================
async function main() {
  if (IS_TEST) {
    console.log('🧪 正在发送飞书连接测试卡片...');
    const testCard = {
      config: { wide_screen_mode: true },
      header: {
        template: 'green',
        title: { tag: 'plain_text', content: '✅ AI 热点雷达 · 飞书连接测试成功' },
      },
      elements: [
        {
          tag: 'div',
          text: {
            tag: 'lark_md',
            content:
              '收到这条卡片说明你的飞书自定义机器人 Webhook（以及签名校验）已经配置成功！\n\n接下来运行正常抓取，就会把大厂发布、Hacker News 热议、GitHub 飙升项目、中文 AI 媒体和 HF 高赞论文定时推到这里。',
          },
        },
      ],
    };
    const res = await sendToFeishu(testCard);
    console.log('✅ 测试推送成功:', JSON.stringify(res));
    return;
  }

  console.log(`📡 开始抓取全球 AI 热点（窗口：新闻 ${CONFIG.lookbackHours}h / GitHub ${CONFIG.githubDays}天）...`);
  const { selected, stats, history } = await collectAllHotspots();

  console.log(`✅ 抓取完成 | 成功源: ${stats.ok.join(', ')}`);
  if (stats.failed.length > 0) {
    console.log(`⚠️ 跳过失败源: ${stats.failed.join('; ')}`);
  }

  const totalCount =
    selected.official.length +
    selected.global.length +
    selected.github.length +
    selected.cn.length +
    selected.papers.length;

  if (totalCount === 0) {
    console.log('ℹ️ 本轮没有比上次更新的新热点，跳过推送。如需强制重推请加 --force 参数。');
    return;
  }

  if (CONFIG.autoTranslate) {
    console.log('🌐 正在免费将英文标题与项目简介翻译为中文...');
    await enrichChineseTranslations(selected);
  }
  const topicPicks = await maybeGenerateTopicPicks(selected);
  const card = buildFeishuCard(selected, topicPicks, stats);

  if (IS_DRY_RUN) {
    console.log('\n================ 预览模式 (--dry-run，未实际推送) ================');
    for (const el of card.elements) {
      if (el.tag === 'div' && el.text?.content) {
        console.log('\n' + el.text.content);
      }
    }
    console.log('\n=================================================================');
    return;
  }

  const res = await sendToFeishu(card);
  console.log(`🚀 飞书推送成功（共 ${totalCount} 条）:`, JSON.stringify(res));

  // 更新去重历史
  [
    ...selected.official,
    ...selected.global,
    ...selected.github,
    ...selected.cn,
    ...selected.papers,
  ].forEach((it) => history.add(it.link));
  saveHistory(history);
}

main().catch((err) => {
  console.error('❌ 运行失败:', err.message);
  process.exit(1);
});
