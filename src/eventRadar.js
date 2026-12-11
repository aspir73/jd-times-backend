/**
 * 이벤트 레이더 (2026-12-12 사용자 요청): 글로벌 행사·제품 공개 일정을 관리하고, 일정에 맞춰 뉴스 피드를 켜고 끄며,
 * 출시 전·중·후 기사를 모아 분석한다.
 *
 * - 일정: src/eventCatalog.js(기본) + KV `event_radar:v1`(앱에서 추가·수정·숨김한 것). KV는 사용자가 고칠 때만 쓴다.
 * - 자동 피드: 기간(시작 leadDays 전 ~ 끝 trailDays 뒤)에 든 이벤트 중 중요도순 최대 MAX_ACTIVE_FEEDS개.
 *   feeds.type='EVENT' 행을 처음 필요할 때 한 번 만들어 어드민이 구독하고, 단계가 바뀌면 검색어만 바꾼다.
 *   기간이 끝나면 수집에서 건너뛸 뿐 아무것도 지우지 않는다(사용자가 구독 해제한 이벤트 피드는 다시 넣지 않음).
 *   구독자가 있는 보통 피드라 시트 내보내기·Top 10·원문 링크 변환에 그대로 들어간다.
 * - 분석: 보관 기사 제목에서 이벤트 기사를 찾아 발행일 기준 전/중/후로 나누고, 같은 소식을 묶고, 기업·주제별로 센다.
 */
import { BUILTIN_EVENTS } from './eventCatalog.js';
import { shortIdsFor } from './shortLink.js';
import { isJunkTitle } from './utils/articleText.js';

export const STORE_KEY = 'event_radar:v1';
export const MAX_ACTIVE_FEEDS = 2; // 구글 요청·실행당 외부 요청 50개 한도 때문
export const EVENT_FEED_CATEGORY = '이벤트 레이더';
const MAX_CUSTOM_EVENTS = 40;
const DAY_MS = 24 * 3600 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const KINDS = new Set(['expo', 'conference', 'product', 'regulation']);

export function kstDay(ms) {
  return new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

function dayDiff(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

function addDays(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/**
 * @returns {{phase:'upcoming'|'pre'|'live'|'post'|'done'|'watch', dday:number|null}}
 * dday = 시작일까지 남은 날 (지났으면 음수)
 */
export function eventPhase(ev, today) {
  if (ev.tbd || !ev.start) return { phase: 'watch', dday: null };
  const end = ev.end || ev.start;
  const dday = dayDiff(today, ev.start);
  if (today > end) return { phase: dayDiff(end, today) <= (ev.trailDays ?? 7) ? 'post' : 'done', dday };
  if (today >= ev.start) return { phase: 'live', dday };
  return { phase: dday <= (ev.leadDays ?? 14) ? 'pre' : 'upcoming', dday };
}

// ------------------------------------------------------------ 일정 저장

async function readStore(env) {
  const s = env.RSS_CACHE ? await env.RSS_CACHE.get(STORE_KEY, 'json') : null;
  return { custom: s?.custom || [], overrides: s?.overrides || {} };
}

/** 기본 일정 + 사용자가 추가한 일정에 수정 사항을 덮은 목록 (숨긴 것 제외) */
export async function listEvents(env) {
  const { custom, overrides } = await readStore(env);
  return [...BUILTIN_EVENTS.map((e) => ({ ...e, builtin: true })), ...custom]
    .map((e) => ({ ...e, ...(overrides[e.id] || {}) }))
    .filter((e) => !e.hidden)
    // 날짜 미정이던 항목에 날짜를 넣으면 검색어가 없으므로 찾는 말로 만들어 준다
    .map((e) => (!e.queries && !e.tbd && e.start ? { ...e, queries: queriesFor(e.match) } : e));
}

export class EventInputError extends Error {}

function cleanText(v, max) {
  return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** 검색어에 넣을 말에서 구글 검색 문법 기호를 뗀다 */
function queryTerm(t) {
  return `"${t.replace(/["()]/g, ' ').trim()}"`;
}

function queriesFor(terms) {
  const base = `(${terms.map(queryTerm).join(' OR ')}) -주가 -증권 -특징주`;
  return { pre: `when:2d ${base}`, live: `when:1d ${base}`, post: `when:2d ${base}` };
}

export function buildCustomEvent(input, now = Date.now()) {
  const name = cleanText(input?.name, 80);
  if (!name) throw new EventInputError('NAME_REQUIRED');
  const start = cleanText(input?.start, 10);
  const end = cleanText(input?.end, 10) || start;
  if (start && (!DATE_RE.test(start) || Number.isNaN(Date.parse(start)))) throw new EventInputError('INVALID_DATE');
  if (end && (!DATE_RE.test(end) || end < start)) throw new EventInputError('INVALID_DATE');
  const terms = (Array.isArray(input?.keywords) ? input.keywords : String(input?.keywords || '').split(','))
    .map((t) => cleanText(t, 40).replace(/["()]/g, ''))
    .filter((t) => t.length >= 2)
    .slice(0, 6);
  const match = terms.length ? terms : [name];
  return {
    id: `my-${now.toString(36)}`,
    name,
    kind: KINDS.has(input?.kind) ? input.kind : 'product',
    company: cleanText(input?.company, 40) || undefined,
    start: start || undefined,
    end: start ? end : undefined,
    tbd: !start,
    dateStatus: input?.dateStatus === 'confirmed' ? 'confirmed' : 'expected',
    watch: cleanText(input?.watch, 200) || undefined,
    priority: 7,
    leadDays: 14,
    trailDays: 7,
    match,
    exclude: [],
    queries: queriesFor(match),
  };
}

export async function addEvent(env, input) {
  const store = await readStore(env);
  if (store.custom.length >= MAX_CUSTOM_EVENTS) throw new EventInputError('TOO_MANY_EVENTS');
  const ev = buildCustomEvent(input);
  store.custom.push(ev);
  await env.RSS_CACHE.put(STORE_KEY, JSON.stringify(store));
  return ev;
}

/** 날짜 확정·변경 또는 숨기기 */
export async function updateEvent(env, id, input) {
  const store = await readStore(env);
  if (![...BUILTIN_EVENTS, ...store.custom].some((e) => e.id === id)) return null;
  const patch = { ...(store.overrides[id] || {}) };
  if (input?.hidden !== undefined) patch.hidden = !!input.hidden;
  if (input?.start !== undefined) {
    const start = cleanText(input.start, 10);
    const end = cleanText(input.end, 10) || start;
    if (!DATE_RE.test(start) || Number.isNaN(Date.parse(start)) || !DATE_RE.test(end) || end < start) {
      throw new EventInputError('INVALID_DATE');
    }
    Object.assign(patch, { start, end, tbd: false, dateNote: '' });
  }
  if (input?.dateStatus !== undefined) patch.dateStatus = input.dateStatus === 'confirmed' ? 'confirmed' : 'expected';
  store.overrides[id] = patch;
  await env.RSS_CACHE.put(STORE_KEY, JSON.stringify(store));
  return { id, ...patch };
}

// ------------------------------------------------------------ 자동 피드

/** 지금 자동 피드를 켤 이벤트 (진행 중 → 중요도 → 가까운 순, 최대 MAX_ACTIVE_FEEDS개) */
export function pickActiveEvents(events, today) {
  return events
    .map((e) => ({ ...e, ...eventPhase(e, today) }))
    .filter((e) => e.queries && ['pre', 'live', 'post'].includes(e.phase))
    .sort(
      (a, b) =>
        Number(b.phase === 'live') - Number(a.phase === 'live') ||
        (b.priority ?? 0) - (a.priority ?? 0) ||
        Math.abs(a.dday) - Math.abs(b.dday)
    )
    .slice(0, MAX_ACTIVE_FEEDS);
}

export function eventFeedTitle(ev) {
  return `📅 ${ev.name}`;
}

function googleRssUrl(query) {
  return `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=ko&gl=KR&ceid=KR:ko`;
}

/**
 * 활성 이벤트의 피드를 만들거나 검색어를 단계에 맞게 바꾼다. 바뀐 게 없으면 D1에 쓰지 않는다.
 * @returns {Promise<{activeFeedIds:Set<number>, created:string[], updated:string[]}>}
 */
export async function syncEventFeeds(env, ownerId, now = Date.now()) {
  const today = kstDay(now);
  const active = pickActiveEvents(await listEvents(env), today);
  const result = { activeFeedIds: new Set(), created: [], updated: [] };
  for (const ev of active) {
    const keyword = ev.queries[ev.phase];
    // 같은 검색어를 쓰는 다른 피드와 주소가 겹치지 않게 이벤트 ID를 덧붙인다 (구글은 모르는 매개변수를 무시)
    const url = `${googleRssUrl(keyword)}&jdt_event=${encodeURIComponent(ev.id)}`;
    const title = eventFeedTitle(ev);
    let feed = await env.DB.prepare(`SELECT id, rss_url FROM feeds WHERE type = 'EVENT' AND rss_url LIKE ?`)
      .bind(`%&jdt_event=${encodeURIComponent(ev.id)}`)
      .first();
    if (!feed) {
      if (!ownerId) continue;
      await env.DB.prepare(`INSERT INTO feeds (title, type, keyword, rss_url, category) VALUES (?, 'EVENT', ?, ?, ?)`)
        .bind(title, keyword, url, EVENT_FEED_CATEGORY)
        .run();
      feed = await env.DB.prepare('SELECT id, rss_url FROM feeds WHERE rss_url = ?').bind(url).first();
      await env.DB.prepare(
        `INSERT INTO user_feeds (user_id, feed_id, title, category, keyword) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id, feed_id) DO NOTHING`
      )
        .bind(ownerId, feed.id, title, EVENT_FEED_CATEGORY, keyword)
        .run();
      result.created.push(ev.id);
    } else if (feed.rss_url !== url) {
      await env.DB.batch([
        env.DB.prepare('UPDATE feeds SET keyword = ?, rss_url = ? WHERE id = ?').bind(keyword, url, feed.id),
        env.DB.prepare('UPDATE user_feeds SET keyword = ? WHERE feed_id = ?').bind(keyword, feed.id),
      ]);
      result.updated.push(ev.id);
    }
    result.activeFeedIds.add(feed.id);
  }
  return result;
}

// ------------------------------------------------------------ 기사 찾기·분석

const isAscii = (s) => /^[\x20-\x7e]+$/.test(s);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 제목이 이 이벤트의 기사인지: match 중 하나가 있고 exclude는 없을 것. 영문 말은 앞뒤가 영문자가 아니어야 한다 */
export function titleMatcher(ev) {
  const patterns = (ev.match || []).map((t) =>
    isAscii(t)
      ? // 'CES27'처럼 뒤에 숫자가 붙는 것은 같은 행사로 본다. 대문자 약어(CES·IFA·MWC)는 대소문자를 가린다
        new RegExp(`(?<![A-Za-z])${escapeRe(t)}(?![A-Za-z])`, t === t.toUpperCase() && t.length <= 5 ? '' : 'i')
      : new RegExp(escapeRe(t))
  );
  const excludes = (ev.exclude || []).map((t) => t.toLowerCase());
  return (title) => {
    const s = String(title || '');
    const low = s.toLowerCase();
    return patterns.some((re) => re.test(s)) && !excludes.some((x) => low.includes(x));
  };
}

const COMPANIES = [
  ['삼성', /삼성|Samsung|SmartThings|스마트싱스|갤럭시/i],
  ['LG', /(?<![A-Za-z])LG(?![A-Za-z])|ThinQ|씽큐/],
  ['구글', /구글|Google|Gemini|제미나이/i],
  ['애플', /애플|Apple|HomeKit|HomeView|홈팟/i],
  ['아마존', /아마존|Amazon|Alexa|알렉사/i],
  ['중국 업체', /샤오미|Xiaomi|하이얼|Haier|TCL|하이센스|Hisense|메이디|Midea|로보락|Roborock|드리미|Dreame|에코백스|Ecovacs|화웨이|Huawei/i],
  ['엔비디아', /엔비디아|Nvidia/i],
  ['통신 3사', /SK텔레콤|SKT|(?<![A-Za-z])KT(?![A-Za-z])|LG유플러스|LGU\+/],
];

const TOPICS = [
  ['AI홈·스마트홈', /AI\s?홈|스마트\s?홈|smart home|Matter|매터|SmartThings|스마트싱스|ThinQ|씽큐/i],
  ['로봇', /로봇|휴머노이드|robot|humanoid/i],
  ['AI·에이전트', /에이전트|agent|온디바이스|생성형|(?<![A-Za-z])AI(?![A-Za-z])/i],
  ['TV·디스플레이', /(?<![A-Za-z])TV(?![A-Za-z])|디스플레이|OLED|display/i],
  ['가전', /가전|냉장고|세탁기|청소기|에어컨|appliance/i],
  ['공조·에너지', /HVAC|공조|히트펌프|냉각|에너지|heat pump|energy/i],
  ['모바일·웨어러블', /스마트폰|갤럭시|아이폰|웨어러블|안경|글라스|phone|wearable|glasses/i],
  ['보안·개인정보', /보안|해킹|개인정보|취약점|security|privacy/i],
];

function countGroups(groups, defs) {
  return defs
    .map(([name, re]) => ({ name, count: groups.filter((g) => re.test(g.title)).length }))
    .filter((c) => c.count > 0)
    .sort((a, b) => b.count - a.count);
}

function titleTokens(title) {
  return new Set(
    String(title || '')
      .replace(/\s+[-|]\s+[^-|]{1,30}$/, '') // 끝의 ' - 언론사'
      .toLowerCase()
      .split(/[^0-9a-z가-힣]+/)
      .filter((t) => t.length >= 2)
  );
}

/** 제목 낱말이 절반 이상 겹치면 같은 소식으로 묶는다. 입력 순서(최신순)의 첫 기사가 대표 */
export function groupSameStory(articles) {
  const groups = [];
  for (const a of articles) {
    const tokens = titleTokens(a.title);
    let found = null;
    for (const g of groups) {
      let shared = 0;
      for (const t of tokens) if (g.tokens.has(t)) shared++;
      const union = tokens.size + g.tokens.size - shared;
      if (shared >= 3 && shared / union >= 0.4) {
        found = g;
        break;
      }
    }
    if (found) found.sources.add(a.source || '');
    else groups.push({ ...a, tokens, sources: new Set([a.source || '']) });
  }
  return groups.map(({ tokens, sources, ...a }) => ({ ...a, outlets: sources.size }));
}

const SQL_TIME = (day) => `${day} 00:00:00`;

/** 이벤트 기사 후보를 SQL로 좁힌 뒤 제목 규칙으로 거른다 */
export async function findEventArticles(env, ev, ownerId, { today, limit = 400 }) {
  const lookback = ev.tbd || !ev.start ? addDays(today, -45) : addDays(ev.start, -((ev.leadDays ?? 14) + 21));
  // 먼 미래 행사는 최근 45일을 본다
  const from = lookback > addDays(today, -45) ? addDays(today, -45) : lookback;
  // 대문자 약어(CES·IFA·MWC)는 대소문자를 가리는 instr로 — LIKE는 'services'·'prices'까지 걸려 조회 상한을 다 채운다
  const acronym = (t) => /^[A-Z0-9]{2,5}$/.test(t);
  const likes = ev.match.map((t) => (acronym(t) ? 'instr(title, ?) > 0' : 'title LIKE ?')).join(' OR ');
  const { results } = await env.DB.prepare(
    `SELECT article_id, title, link, original_link, source, feed_title, pub_date_epoch, first_seen_at
       FROM archived_articles
      WHERE first_seen_at >= ? AND (${likes})
        AND feed_id IN (SELECT feed_id FROM user_feeds WHERE user_id = ?)
      ORDER BY first_seen_at DESC LIMIT ?`
  )
    .bind(SQL_TIME(from), ...ev.match.map((t) => (acronym(t) ? t : `%${t}%`)), ownerId, limit * 2)
    .all();
  const matches = titleMatcher(ev);
  const seen = new Set();
  return (results || [])
    .filter((r) => matches(r.title) && !isJunkTitle(r.title, r.source))
    .map((r) => {
      const seenMs = Date.parse(`${String(r.first_seen_at).replace(' ', 'T')}Z`);
      const ms = Number(r.pub_date_epoch) || seenMs;
      return {
        articleId: r.article_id,
        title: r.title,
        link: r.original_link || r.link,
        source: r.source || '',
        feedTitle: r.feed_title || '',
        publishedAt: ms,
        day: kstDay(ms),
      };
    })
    .filter((a) => a.day >= from) // 오래전에 발행된 글이 이번에 수집된 것은 뺀다
    .filter((a) => {
      const key = a.title.replace(/\s+/g, '');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => b.publishedAt - a.publishedAt)
    .slice(0, limit);
}

export function analyzeArticles(ev, articles, today) {
  const end = ev.end || ev.start;
  const bucket = (a) => (ev.tbd || !ev.start || a.day < ev.start ? 'pre' : a.day <= end ? 'live' : 'post');
  const byPhase = { pre: [], live: [], post: [] };
  for (const a of articles) byPhase[bucket(a)].push(a);
  const phases = {};
  const allGroups = [];
  for (const key of ['pre', 'live', 'post']) {
    // 여러 매체가 쓴 소식을 위로, 같으면 최신순
    const groups = groupSameStory(byPhase[key]).sort((a, b) => b.outlets - a.outlets || b.publishedAt - a.publishedAt);
    allGroups.push(...groups);
    phases[key] = { articles: byPhase[key].length, stories: groups.length, items: groups.slice(0, 40) };
  }
  const daily = [];
  for (let i = 13; i >= 0; i--) {
    const day = addDays(today, -i);
    daily.push({ day, count: articles.filter((a) => a.day === day).length });
  }
  return {
    total: articles.length,
    stories: allGroups.length,
    last7: articles.filter((a) => a.day > addDays(today, -7)).length,
    prev7: articles.filter((a) => a.day <= addDays(today, -7) && a.day > addDays(today, -14)).length,
    daily,
    companies: countGroups(allGroups, COMPANIES),
    topics: countGroups(allGroups, TOPICS),
    phases,
  };
}

function publicEvent(ev, today, activeIds) {
  const { queries, match, exclude, hidden, ...rest } = ev;
  const { phase, dday } = eventPhase(ev, today);
  return { ...rest, phase, dday, keywords: match, collecting: activeIds.has(ev.id) };
}

const PHASE_ORDER = { live: 0, pre: 1, post: 2, upcoming: 3, watch: 4, done: 5 };

/** 일정표 화면: 가까운 순. 지난 행사는 맨 아래 */
export async function getEventList(env, ownerId, now = Date.now()) {
  const today = kstDay(now);
  const events = await listEvents(env);
  const activeIds = new Set(pickActiveEvents(events, today).map((e) => e.id));
  const list = events
    .map((e) => publicEvent(e, today, activeIds))
    .sort(
      (a, b) =>
        Number(a.phase === 'done') - Number(b.phase === 'done') ||
        Number(a.phase === 'watch') - Number(b.phase === 'watch') ||
        (a.start || '9999').localeCompare(b.start || '9999') ||
        PHASE_ORDER[a.phase] - PHASE_ORDER[b.phase]
    );
  return { today, events: list, maxActiveFeeds: MAX_ACTIVE_FEEDS };
}

export async function getEventDetail(env, ownerId, id, now = Date.now()) {
  const today = kstDay(now);
  const events = await listEvents(env);
  const ev = events.find((e) => e.id === id);
  if (!ev) return null;
  const activeIds = new Set(pickActiveEvents(events, today).map((e) => e.id));
  const analysis = analyzeArticles(ev, await findEventArticles(env, ev, ownerId, { today }), today);
  const shown = Object.values(analysis.phases).flatMap((p) => p.items);
  const ids = await shortIdsFor(env, shown);
  for (const item of shown) item.shortId = ids.get(item.articleId) || null;
  return { today, event: publicEvent(ev, today, activeIds), ...analysis };
}

// ------------------------------------------------------------ 새 일정 신호

const SIGNAL_LIKES = ['초청장', '언팩', '공개 예정', '출시 예정', '공개한다', '개최한다', 'launch event', 'unveil', 'invite', 'save the date'];
const SIGNAL_COMPANY = /삼성|Samsung|(?<![A-Za-z])LG(?![A-Za-z])|구글|Google|애플|Apple|아마존|Amazon|샤오미|Xiaomi|오픈AI|OpenAI|메타|Meta(?![a-z])/;
const SIGNAL_DATE = /\d{1,2}월\s?\d{1,2}일|\d{1,2}일\s?(?:공개|출시|개최)|내년\s?\d{1,2}월|초청장|(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan\.?|Feb\.?|Aug\.?|Sept?\.?|Oct\.?|Nov\.?|Dec\.?)\s\d{1,2}|save the date|launch event/i;
const SIGNAL_NOISE = /주가|특징주|증권|할인|특가|쿠폰|분양|채용|모집|장학|stock|shares|deal/i;

/** 제목에 주요 기업 + 공개 일정(날짜·초청장)이 함께 있는 최근 기사 — 일정표에 넣을 후보 */
export function isScheduleSignal(title) {
  const s = String(title || '');
  return SIGNAL_COMPANY.test(s) && SIGNAL_DATE.test(s) && !SIGNAL_NOISE.test(s);
}

export async function getScheduleSignals(env, ownerId, now = Date.now()) {
  const from = SQL_TIME(addDays(kstDay(now), -7));
  const { results } = await env.DB.prepare(
    `SELECT article_id, title, link, original_link, source, pub_date_epoch, first_seen_at
       FROM archived_articles
      WHERE first_seen_at >= ? AND (${SIGNAL_LIKES.map(() => 'title LIKE ?').join(' OR ')})
        AND feed_id IN (SELECT feed_id FROM user_feeds WHERE user_id = ?)
      ORDER BY first_seen_at DESC LIMIT 300`
  )
    .bind(from, ...SIGNAL_LIKES.map((t) => `%${t}%`), ownerId)
    .all();
  const items = (results || [])
    .filter((r) => isScheduleSignal(r.title) && !isJunkTitle(r.title, r.source))
    .map((r) => ({
      articleId: r.article_id,
      title: r.title,
      link: r.original_link || r.link,
      source: r.source || '',
      publishedAt: Number(r.pub_date_epoch) || Date.parse(`${String(r.first_seen_at).replace(' ', 'T')}Z`),
    }));
  return { items: groupSameStory(items).sort((a, b) => b.outlets - a.outlets || b.publishedAt - a.publishedAt).slice(0, 15) };
}
