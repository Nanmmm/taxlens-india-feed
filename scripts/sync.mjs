#!/usr/bin/env node
/**
 * TaxLens India — Automated RSS/Feed Sync Script (Zero-dependency Node 22 ESM)
 *
 * Fetches live Indian Income Tax updates (CBDT Notifications, Circulars, Rules 2026,
 * Orders, Forms) and SC / HC / ITAT judgments from verified public feeds, merges and
 * deduplicates against the existing curated baseline in updates.json, and writes a
 * clean, CORS-friendly static JSON feed consumed by TaxLens India HTML app.
 *
 * Disclaimer: Always verify statutory citations & due dates against official Gazette
 * PDFs on https://www.incometaxindia.gov.in/
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_FILE = path.join(ROOT, 'updates.json');
const SEED_FILE = path.join(ROOT, 'seed-baseline.json');

const MAX_UPDATES = 120;
const MAX_CASES = 80;
const FETCH_TIMEOUT_MS = 12000;

const FEEDS = [
  {
    name: 'TaxGuru Income Tax',
    key: 'taxguru',
    url: 'https://taxguru.in/category/income-tax/feed/',
    mode: 'auto', // contains both updates & judgments
  },
  {
    name: 'Google News — CBDT Notifications & Circulars',
    key: 'gnews_cbdt',
    url: 'https://news.google.com/rss/search?q=CBDT+notification+OR+circular+%22income+tax%22&hl=en-IN&gl=IN&ceid=IN:en',
    mode: 'update_first',
  },
  {
    name: 'Google News — SC / HC / ITAT Judgments',
    key: 'gnews_cases',
    url: 'https://news.google.com/rss/search?q=%22Supreme+Court%22+OR+%22High+Court%22+OR+ITAT+%22income+tax%22&hl=en-IN&gl=IN&ceid=IN:en',
    mode: 'case_first',
  },
  {
    name: 'CBDT Official Circulars RSS (best-effort)',
    key: 'cbdt_circulars',
    url: 'https://www.incometaxindia.gov.in/_layouts/15/dit/pages/viewer.aspx?grp=Circular&rss=1',
    mode: 'official',
    officialCat: 'circular',
  },
  {
    name: 'CBDT Official Notifications RSS (best-effort)',
    key: 'cbdt_notifications',
    url: 'https://www.incometaxindia.gov.in/_layouts/15/dit/pages/viewer.aspx?grp=Notification&rss=1',
    mode: 'official',
    officialCat: 'notification',
  },
];

// Known 1961 -> 2025 section bridge for quick cross-tagging
const OLD_TO_NEW = {
  '3': '3',
  '10': '11',
  '16': '19',
  '44AB': '63',
  '48': '72',
  '54F': '86',
  '68': '102',
  '69A': '103',
  '80C': '123',
  '80D': '126',
  '80G': '133',
  '80P': '149',
  '80TTA': '153',
  '87A': '156',
  '90': '159',
  '92C': '165',
  '115BAC': '202',
  '115BAA': '200',
  '115JB': '206',
  '139': '263',
  '147': '279',
  '148': '280',
  '148A': '281',
  '149': '282',
  '151': '284',
  '192': '392',
  '194C': '393',
  '194H': '393',
  '194I': '393',
  '194J': '393',
  '194Q': '393',
  '194S': '393',
  '194T': '393',
  '195': '393',
  '206C': '394',
  '244A': '437',
  '263': '377',
  '271B': '428',
  '285BA': '508',
  '285BB': '510',
  '297': '536',
};

function decodeEntities(str = '') {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function cleanText(raw = '') {
  return decodeEntities(raw)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function safeHttpsUrl(url = '') {
  const u = decodeEntities(url).trim();
  if (!/^https?:\/\//i.test(u)) return '';
  try {
    const parsed = new URL(u);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.href;
    return '';
  } catch {
    return '';
  }
}

function parseIsoDate(raw = '') {
  if (!raw) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(0, 10);
}

function stripPublisherSuffix(title = '') {
  // Remove leading "Income Tax | " from TaxGuru and trailing " - Publisher" from Google News
  let t = title.replace(/^\s*Income\s+Tax\s*\|\s*/i, '').trim();
  t = t.replace(/\s+-\s+(TaxGuru|LiveLaw|Bar and Bench|Taxmann|CAclubindia|A2Z Taxcorp LLP|Economic Times|The Economic Times|Moneycontrol|NDTV Profit|CNBCTV18|Mint|Livemint|Business Standard|Financial Express|SAG Infotech(?: Official Tax Blog)?|ClearTax|Taxsutra|DTI|Taxo)\s*$/i, '').trim();
  return t;
}

function normFingerprint(str = '') {
  return str
    .toLowerCase()
    .replace(/\b(income[- ]tax|cbdt|act|2025|1961|the|of|for|in|on|under|by|to|and|with|no|u\/s|reporting|filing|procedure|guidelines|notifies|prescribes)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 72);
}

function titleTokens(str = '') {
  const stop = new Set(['income', 'tax', 'cbdt', 'act', '2025', '1961', 'the', 'of', 'for', 'in', 'on', 'under', 'by', 'to', 'and', 'with', 'no', 'notifies', 'prescribes', 'from', 'its', 'are', 'that', 'this', 'its', 'new', 'india', 'indian', 'it']);
  return new Set(
    str
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 1 && !stop.has(w))
  );
}

function isNearDuplicate(aTitle, bTitle) {
  const A = titleTokens(aTitle);
  const B = titleTokens(bTitle);
  if (A.size < 3 || B.size < 3) return false;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / Math.min(A.size, B.size) >= 0.62;
}

function shortId(prefix, key) {
  return `${prefix}-${crypto.createHash('sha1').update(key).digest('hex').slice(0, 10)}`;
}

function extractTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return m ? m[1] : '';
}

function parseRssItems(xml = '') {
  const items = [];
  const itemMatches = xml.match(/<item\b[\s\S]*?<\/item>/gi) || [];
  for (const block of itemMatches) {
    const title = cleanText(extractTag(block, 'title'));
    const link = safeHttpsUrl(extractTag(block, 'link'));
    const pubDate = parseIsoDate(cleanText(extractTag(block, 'pubDate')) || cleanText(extractTag(block, 'dc:date')));
    const descRaw = extractTag(block, 'description') || extractTag(block, 'content:encoded');
    const description = cleanText(descRaw).slice(0, 420);
    const categories = [...block.matchAll(/<category(?:\s[^>]*)?>([\s\S]*?)<\/category>/gi)].map((m) => cleanText(m[1]));
    const source = cleanText(extractTag(block, 'source'));
    if (title && link) {
      items.push({ title, link, pubDate, description, categories, source });
    }
  }
  return items;
}

function extractSections(text = '') {
  const found = new Set();
  const re = /\b(?:sec(?:tion)?s?\.?|u\/s|§)\s*(\d{1,3}[A-Z]{0,3})\b/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const s = m[1].toUpperCase();
    if (Number(s.match(/^\d+/)[0]) >= 1 && Number(s.match(/^\d+/)[0]) <= 536) {
      found.add(s);
    }
  }
  return [...found].slice(0, 5);
}

function extractForms(text = '') {
  const found = new Set();
  const re = /\b(Form\s+(?:No\.?\s*)?\d{1,3}[A-Z]{0,2}(?:\([A-Z]\))?|ITR-[1-7U]|SFT-\d{4})\b/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const clean = m[1].replace(/\s+No\.?\s*/i, ' ').replace(/\s+/g, ' ').trim();
    found.add(clean);
  }
  return [...found].slice(0, 4);
}

function detectCourt(text = '') {
  if (/\b(Supreme Court|Hon'?ble SC|\bSC\b(?!\s*\/\s*ST)|SLP\b)/i.test(text)) {
    return { court: 'SC', bench: 'Supreme Court of India' };
  }
  const hcMatch = text.match(/\b(Delhi|Bombay|Madras|Karnataka|Gujarat|Calcutta|Telangana|Kerala|Punjab\s*(?:&|and)\s*Haryana|Rajasthan|Allahabad|Orissa|Madhya Pradesh|Andhra Pradesh|Gauhati|Patna|Jharkhand|Himachal Pradesh|Uttarakhand|Chhattisgarh|J&K|Goa)\s+(?:High Court|HC)\b/i);
  if (hcMatch || /\bHigh Court\b|\bHC\b/i.test(text)) {
    return {
      court: 'HC',
      bench: hcMatch ? `${hcMatch[1].replace(/\s+/g, ' ')} High Court` : 'High Court',
    };
  }
  const itatMatch = text.match(/\bITAT\s+(Delhi|Mumbai|Bangalore|Bengaluru|Chennai|Kolkata|Ahmedabad|Pune|Hyderabad|Chandigarh|Jaipur|Lucknow|Surat|Indore|Rajkot|Nagpur|Cochin|Kochi|Visakhapatnam|Raipur|Cuttack|Panaji|Agra|Amritsar|Jodhpur|Patna|Ranchi|Guwahati|Dehradun)\b/i);
  if (itatMatch || /\bITAT\b|\bAppellate Tribunal\b/i.test(text)) {
    return {
      court: 'ITAT',
      bench: itatMatch ? `ITAT ${itatMatch[1]}` : 'ITAT',
    };
  }
  return null;
}

function detectOutcome(text = '') {
  if (/\b(remand|fresh assessment|set aside.{0,25}fresh|de novo|restore[sd]? to)\b/i.test(text)) {
    return 'Remanded / Mixed';
  }
  if (/\b(revenue(?:'s)? appeal (?:allowed|succeed)|in favour of revenue|upheld.{0,25}(?:addition|disallowance|penalty|notice)|dismisses assessee|includes public holidays|validates)\b/i.test(text)) {
    return 'Revenue Favour';
  }
  if (/\b(wins|delet(?:ed|es)|quash(?:ed|es)|sets? aside|cannot justify|alone cannot|does not bar|allow(?:ed|s)|relief|cannot deny|not sustainable|unsustainable|void ab initio|dismisses revenue|cannot be taxed|entitled to|cannot override|in favour of assessee|eligible u\/s)\b/i.test(text)) {
    return 'Assessee Favour';
  }
  return 'Remanded / Mixed';
}

function detectTopic(text = '') {
  if (/\b(147|148|148A|149|151|280|281|reassessment|faceless)\b/i.test(text)) return 'Reassessment';
  if (/\b(TDS|TCS|192|194|195|392|393|394|withholding)\b/i.test(text)) return 'TDS / TCS';
  if (/\b(capital gain|54F|54|50C|72|86|CGAS|indexation)\b/i.test(text)) return 'Capital Gains';
  if (/\b(68|69A?|69B|69C|unexplained|cash deposit)\b/i.test(text)) return 'Unexplained Income';
  if (/\b(DTAA|treaty|foreign tax credit|Form 67|Form 41|90|159|non-resident|transfer pricing)\b/i.test(text)) return 'DTAA / FTC';
  if (/\b(80P|co-?op|trust|12A|12AB|80G|charitable)\b/i.test(text)) return 'Exemptions / 80P';
  if (/\b(refund|244A|interest|437)\b/i.test(text)) return 'Refund & Interest';
  if (/\b(penalty|271|270A|428|prosecution)\b/i.test(text)) return 'Penalty';
  if (/\b(appeal|CIT\(A\)|revised return|139|263)\b/i.test(text)) return 'Appeals';
  return 'Direct Tax';
}

function extractRef(text = '', fallbackSource = '') {
  const patterns = [
    /\b(Notification\s+No\.?\s*\d+\/\d{4})\b/i,
    /\b(Circular\s+No\.?\s*\d+\/\d{4})\b/i,
    /\b(Order\s+(?:u\/s\s+\d+\s+)?No\.?\s*\d+\/\d{4})\b/i,
    /\b(F\.?\s*No\.?\s*[\d/-]+[A-Z]*)\b/i,
    /\b(G\.S\.R\.?\s*\d+\(E\)|S\.O\.?\s*\d+\(E\))\b/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) return m[1].replace(/\s+/g, ' ').trim();
  }
  return fallbackSource ? `Via ${fallbackSource}` : 'CBDT / Tax Update';
}

function detectUpdateCat(text = '', officialCat = '') {
  if (officialCat) return officialCat;
  if (/\b(amendment rules|rules,?\s*2026|rule\s+\d+[A-Z]?|form\s+(?:no\.?\s*)?\d{2,3}|corrigendum)\b/i.test(text)) return 'rules';
  if (/\bcircular\b/i.test(text)) return 'circular';
  if (/\b(removal of difficulties|order\s+u\/s\s+119|office memorandum)\b/i.test(text)) return 'order';
  if (/\b(faq|guideline|procedure for filing|standard operating procedure|sop)\b/i.test(text)) return 'guidance';
  if (/\bpress release\b/i.test(text)) return 'press_release';
  return 'notification';
}

function isRegulatoryUpdate(title = '', desc = '', mode = '') {
  if (mode === 'official') return true;
  const hay = `${title} ${desc}`;
  // Must explicitly look like CBDT/official regulatory news, NOT a random blog or case law
  const hasRegSignal = /\b(CBDT|notification|circular|amendment rules|income[- ]tax rules|rules,?\s*2026|prescribes?\s+form|notifies?\s+(?:form|procedure|guidelines|scheme|protocol|tolerance|cii|rule)|corrigendum|removal of difficulties|DTAA\s+protocol|F\.\s*No\.|G\.S\.R\.|S\.O\.\s*\d|e-filing portal|due date extend|extension of.{0,20}deadline|cost inflation index|finance act|DGIT|CBDT\s+FAQ)\b/i.test(hay);
  const isCommentaryNoise = /\b(webinar|course|workshop|quiz|podcast|salary structure tips|how to save tax|best tax saving|opinion:|budget expectations|career|vacancy|hiring|exam|ca final|ca inter|mcqs?|calculator)\b/i.test(title);
  return hasRegSignal && !isCommentaryNoise;
}

function detectAct(text = '') {
  const has2025 = /\b(2025|rules,?\s*2026|tax year|ty\s*2026|form\s+16[678]|form\s+173|form\s+180|form\s+41A?|sec(?:tion)?\.?\s*(?:393|394|263|280|508|510|536|202|206))\b/i.test(text);
  const has1961 = /\b(1961|ay\s*202[0-6]|sec(?:tion)?\.?\s*(?:148A?|151|153D|194[A-Z]|206C|80[A-Z]|115BA|285B|69A?|54F|50C))\b/i.test(text);
  if (has2025 && has1961) return 'both';
  if (has2025) return '2025';
  if (has1961) return '1961';
  return '2025';
}

function splitSectionsByAct(secs = []) {
  const secsOld = [];
  const secsNew = [];
  for (const s of secs) {
    if (OLD_TO_NEW[s]) {
      secsOld.push(s);
      secsNew.push(OLD_TO_NEW[s]);
    } else {
      const n = parseInt(s, 10);
      if (!Number.isNaN(n) && n >= 260) {
        secsNew.push(s);
      } else {
        secsOld.push(s);
      }
    }
  }
  return {
    secsOld: [...new Set(secsOld)].slice(0, 3),
    secsNew: [...new Set(secsNew)].slice(0, 3),
  };
}

function cleanSnippet(desc = '', title = '') {
  if (!desc) return '';
  let s = desc.trim();
  // Google News descriptions often repeat the exact title
  if (s.toLowerCase().startsWith(title.slice(0, 40).toLowerCase())) {
    s = s.slice(title.length).trim();
  }
  s = s.replace(/\s*(TaxGuru|LiveLaw|Bar and Bench|The Economic Times|Economic Times|Moneycontrol|SAG Infotech)\s*$/i, '').trim();
  if (s.length < 25) return '';
  return s.length > 260 ? `${s.slice(0, 257).trimEnd()}…` : s;
}

async function fetchFeed(feed) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(feed.url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; TaxLensIndiaFeed/1.0; +https://github.com/Nanmmm/taxlens-india-feed)',
        Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
      },
    });
    if (!res.ok) {
      return { name: feed.name, key: feed.key, status: `HTTP ${res.status}`, ok: false, items: [] };
    }
    const xml = await res.text();
    const items = parseRssItems(xml);
    return { name: feed.name, key: feed.key, status: `OK (${items.length} items)`, ok: items.length > 0, items };
  } catch (err) {
    return { name: feed.name, key: feed.key, status: `ERR ${err.name === 'AbortError' ? 'timeout' : err.message}`, ok: false, items: [] };
  } finally {
    clearTimeout(timer);
  }
}

function loadJsonIfExists(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch (err) {
    console.warn(`Warning: could not read ${filePath}: ${err.message}`);
  }
  return fallback;
}

async function main() {
  const seed = loadJsonIfExists(SEED_FILE, { updates: [], cases: [] });
  const prev = loadJsonIfExists(OUT_FILE, { updates: [], cases: [] });

  const updatesByKey = new Map();
  const casesByKey = new Map();
  const seenUpdateUrls = new Set();
  const seenCaseUrls = new Set();

  // Preserve curated baseline first, then previously synced items
  const addUpdate = (u, isCurated = false) => {
    if (!u || !u.title) return;
    const fp = normFingerprint(u.title);
    const refFp = u.ref && /notification|circular|order|f\.?\s*no/i.test(u.ref) ? u.ref.toLowerCase().replace(/[^a-z0-9]/g, '') : '';
    const key = refFp ? `ref:${refFp}` : `t:${fp}`;
    if (u.url && seenUpdateUrls.has(u.url) && !isCurated) return;
    if (updatesByKey.has(key)) {
      if (isCurated) updatesByKey.set(key, u);
      return;
    }
    if (!isCurated) {
      for (const [ek, existing] of updatesByKey.entries()) {
        if (Math.abs(new Date(existing.date || 0) - new Date(u.date || 0)) <= 7 * 86400000) {
          const samePrimaryForm = (existing.forms || []).length && (u.forms || []).length && existing.forms[0] === u.forms[0] && /cbdt|notifies|prescribes|procedure|guideline|form/i.test(u.title);
          if (samePrimaryForm || isNearDuplicate(existing.title, u.title)) {
            // Merge any newly discovered sections/forms onto the better entry
            if (!existing.secs?.length && u.secs?.length) existing.secs = u.secs;
            if (!existing.forms?.length && u.forms?.length) existing.forms = u.forms;
            const existingHasRef = /notification|circular|order|f\.?\s*no/i.test(existing.ref || '');
            const newHasRef = /notification|circular|order|f\.?\s*no/i.test(u.ref || '');
            if (existing.autoSynced && !existingHasRef && newHasRef) {
              u.secs = [...new Set([...(u.secs || []), ...(existing.secs || [])])].slice(0, 5);
              u.forms = [...new Set([...(u.forms || []), ...(existing.forms || [])])].slice(0, 4);
              updatesByKey.set(ek, u);
            }
            return;
          }
        }
      }
    }
    updatesByKey.set(key, u);
    if (u.url) seenUpdateUrls.add(u.url);
  };

  const addCase = (c, isCurated = false) => {
    if (!c || !c.title) return;
    const fp = normFingerprint(c.title);
    const key = `c:${fp}`;
    if (c.url && seenCaseUrls.has(c.url) && !isCurated) return;
    if (casesByKey.has(key)) {
      if (isCurated) casesByKey.set(key, c);
      return;
    }
    if (!isCurated) {
      for (const existing of casesByKey.values()) {
        if (Math.abs(new Date(existing.date || 0) - new Date(c.date || 0)) <= 7 * 86400000 && isNearDuplicate(existing.title, c.title)) {
          return;
        }
      }
    }
    casesByKey.set(key, c);
    if (c.url) seenCaseUrls.add(c.url);
  };

  for (const u of seed.updates || []) addUpdate(u, true);
  for (const c of seed.cases || []) addCase(c, true);
  for (const u of prev.updates || []) addUpdate(u, false);
  for (const c of prev.cases || []) addCase(c, false);

  const beforeUpdates = updatesByKey.size;
  const beforeCases = casesByKey.size;

  const sourceReports = [];
  const results = [];
  let lastHost = '';
  for (const feed of FEEDS) {
    const host = new URL(feed.url).host;
    if (host === lastHost) {
      await new Promise((r) => setTimeout(r, 1500));
    }
    lastHost = host;
    results.push(await fetchFeed(feed));
  }

  const todayIso = new Date().toISOString().slice(0, 10);

  for (let i = 0; i < FEEDS.length; i++) {
    const feed = FEEDS[i];
    const res = results[i];
    let addedU = 0;
    let addedC = 0;

    for (const item of res.items) {
      const cleanTitle = stripPublisherSuffix(item.title);
      if (!cleanTitle || cleanTitle.length < 18) continue;
      const date = item.pubDate || todayIso;
      // Ignore very old items (> 400 days old)
      if (date < '2025-11-01') continue;

      const combined = `${cleanTitle} ${item.description}`;
      const courtInfo = detectCourt(cleanTitle) || (feed.mode === 'case_first' ? detectCourt(combined) : null);
      const isCase = Boolean(courtInfo) && !/\b(CBDT\s+notifies|CBDT\s+prescribes|Notification\s+No\.|Circular\s+No\.)\b/i.test(cleanTitle);

      if (isCase && feed.mode !== 'official') {
        const secs = extractSections(combined);
        const { secsOld, secsNew } = splitSectionsByAct(secs);
        const snippet = cleanSnippet(item.description, cleanTitle);
        const c = {
          id: shortId('rc', item.link || cleanTitle),
          court: courtInfo.court,
          bench: courtInfo.bench,
          date,
          outcome: detectOutcome(combined),
          topic: detectTopic(combined),
          title: cleanTitle,
          parties: `${courtInfo.bench}${item.source ? ` · ${item.source}` : ''}`,
          secsOld,
          secsNew,
          holding: snippet || `Reported ${courtInfo.bench} ruling dated ${date}. Open judgment summary for full facts and citations.`,
          facts: `Indexed automatically from ${item.source || feed.name}.`,
          takeaway: 'Verify full text & operative order before citing in submissions.',
          url: item.link,
          source: item.source || feed.name,
          autoSynced: true,
        };
        const prevSize = casesByKey.size;
        addCase(c, false);
        if (casesByKey.size > prevSize) addedC++;
      } else if (isRegulatoryUpdate(cleanTitle, item.description, feed.mode)) {
        const secs = extractSections(combined);
        const forms = extractForms(combined);
        const snippet = cleanSnippet(item.description, cleanTitle);
        const ref = extractRef(combined, item.source || (feed.key === 'taxguru' ? 'TaxGuru' : ''));
        const u = {
          id: shortId('ru', item.link || cleanTitle),
          date,
          ref,
          gazette: item.source || feed.name,
          cat: detectUpdateCat(combined, feed.officialCat),
          act: detectAct(combined),
          title: cleanTitle,
          eff: 'Per official notification/circular',
          sum: snippet || cleanTitle,
          detail: snippet || `Live regulatory update fetched from ${item.source || feed.name}. Verify text against official PDF on incometaxindia.gov.in.`,
          pts: forms.length ? [`Forms mentioned: ${forms.join(', ')}`] : [],
          secs,
          forms,
          url: item.link,
          source: item.source || feed.name,
          autoSynced: true,
        };
        const prevSize = updatesByKey.size;
        addUpdate(u, false);
        if (updatesByKey.size > prevSize) addedU++;
      }
    }

    sourceReports.push({
      name: res.name,
      ok: res.ok,
      status: res.status,
      addedUpdates: addedU,
      addedCases: addedC,
    });
  }

  // Sort newest-first, prefer curated items on equal dates
  const sortItems = (arr) =>
    arr.sort((a, b) => {
      const dc = (b.date || '').localeCompare(a.date || '');
      if (dc !== 0) return dc;
      return (a.autoSynced ? 1 : 0) - (b.autoSynced ? 1 : 0);
    });

  // Always retain curated items even when capping
  const capKeepCurated = (arr, limit) => {
    const curated = arr.filter((x) => !x.autoSynced);
    const synced = arr.filter((x) => x.autoSynced).slice(0, Math.max(0, limit - curated.length));
    return sortItems([...curated, ...synced]);
  };

  const finalUpdates = capKeepCurated(sortItems([...updatesByKey.values()]), MAX_UPDATES);
  const finalCases = capKeepCurated(sortItems([...casesByKey.values()]), MAX_CASES);

  const hashPayload = JSON.stringify({
    u: finalUpdates.map((x) => [x.id, x.date, x.title]),
    c: finalCases.map((x) => [x.id, x.date, x.title]),
  });
  const contentHash = crypto.createHash('sha256').update(hashPayload).digest('hex').slice(0, 16);

  // Preserve previous lastSyncedAt if content didn't change so git stays clean
  const changed = prev.contentHash !== contentHash;
  const output = {
    schemaVersion: 1,
    contentHash,
    lastSyncedAt: changed ? new Date().toISOString() : (prev.lastSyncedAt || new Date().toISOString()),
    totalUpdates: finalUpdates.length,
    totalCases: finalCases.length,
    sources: sourceReports,
    updates: finalUpdates,
    cases: finalCases,
  };

  if (changed || !fs.existsSync(OUT_FILE)) {
    fs.writeFileSync(OUT_FILE, JSON.stringify(output, null, 2) + '\n', 'utf8');
  }

  console.log(JSON.stringify({
    changed,
    contentHash,
    updates: finalUpdates.length,
    newUpdatesAdded: updatesByKey.size - beforeUpdates,
    cases: finalCases.length,
    newCasesAdded: casesByKey.size - beforeCases,
    sources: sourceReports,
  }, null, 2));
}

main().catch((err) => {
  console.error('Sync failed:', err);
  process.exit(1);
});
