// 记忆册 (Memory Book) — a long-term memory extension for SillyTavern / TauriTavern.
//
// One chat, one book. The book lives in chat metadata and is mirrored into a
// single constant World Info entry (after character, order -500, recursion
// off both ways) so it is always injected in full. Small extractions fold new
// rounds into the book; periodic big recompilations settle suspense items and
// old debts and compress expired material.
//
// Host APIs are taken from getContext() (scripts/st-context.js in TT 2.5.1)
// and verified against that source; see NOTES.md for the full provenance list.
// Original code; no part is copied from any existing memory extension.
import { extension_settings, getContext} from '../../../extensions.js';

const MODULE_NAME = 'chi_memory_book';
const PANEL_ID = 'chi_memory_settings';
const LOG_PREFIX = '[记忆册]';
const ENTRY_COMMENT = '记忆册（插件自动维护，请勿手动修改）';
const BOOK_META_KEY = 'chi_memory_book';

const MODULES = [
{ id: 'status', label: '当前状态', hint: '故事内时间、地点、在场人物、正在进行的事'},
{ id: 'people', label: '人物台账', hint: '每人一行：身份、与主角关系、好感与态度分开记'},
{ id: 'infogap', label: '信息差', hint: '谁知道什么、谁被蒙在鼓里，L0-L4 分级，每条带 known_by 名单'},
{ id: 'suspense', label: '悬念簿', hint: '未兑现事项与伏笔，兑现后核销移除'},
{ id: 'debts', label: '旧账', hint: '欠的人情、说过的话、可以翻的旧账'},
{ id: 'timeline', label: '时间线', hint: '按故事内时间记大事'},
];

const DEFAULT_PROMPT = `你是一名剧情记忆整理员，负责维护一本长期记忆册。册子分六个模块，你必须严格按模块标题输出，不要输出标题之外的任何解释文字。


## 当前状态
故事内时间、地点、在场人物、正在进行的事。只写最新状态，旧状态直接替换。


## 人物台账
每个重要人物一行：姓名｜身份｜与主角关系｜好感（亲近程度）｜态度（当前立场与情绪）。好感和态度必须分开写，不许合并成一个评价。人物没变就原样保留。


## 信息差
记录谁知道什么、谁不知道什么。按知情范围分级：L0 全员公开，L1 多数人知道，L2 少数人知道，L3 仅当事人知道，L4 只有一个人知道的秘密。每条格式：[L等级] 事项 —— known_by: 知道的人名单。秘密绝不许写成公开信息；有人新得知时更新名单并调整等级。


## 悬念簿
未兑现的事项、埋下的伏笔、没说完的话、答应了还没做的事。每条一行。已经兑现的直接删除，不要保留已完成项。


## 旧账
欠的人情、受过的恩惠、说过的承诺、结下的梁子。每条注明谁欠谁、因何而起。已经还清或了结的删除。


## 时间线
按故事内时间顺序记大事，一行一条，带故事内时间标记。只记影响后续剧情的事件，日常琐事不记。

整理规则：
1. 以旧册子为底稿，用新剧情增删改，不要推倒重写没变化的部分。
2. 只记已经发生的事实，不推测、不脑补人物没说出口的想法。
3. 人物会记错、传错话、按自己利益行事——信息差里要如实记录谁掌握的是错误信息。
4. 冲突信息不要擅自裁决，两个版本都保留并注明来源。
5. 语言简洁，用条目不用散文。没有内容的模块写「无」。
6. {{modeNote}}

旧册子：
{{book}}

新剧情（按时间顺序）：
{{transcript}}

现在输出更新后的完整册子：`;

const defaultSettings = Object.freeze({
enabled: true,
smallEveryRounds: 12, // 8-30
bigEverySmalls: 4, // big summary replaces every Nth small extraction
keepRecentRounds: 12,
subApiUrl: '',
subApiKey: '',
subApiModel: '',
prompt: '',
modules: { status: true, people: true, infogap: true, suspense: true, debts: true, timeline: true},
});

let settingsCache = null;
let extracting = false;
let generating = false;

function warn(...args) {
try { console.warn(LOG_PREFIX,...args);} catch (e) { /* noop */}
}

function toast(kind, message) {
try {
if (typeof window!== 'undefined' && window.toastr && typeof window.toastr[kind] === 'function') {
window.toastr[kind](message, '记忆册');
return;
}
} catch (e) { warn('toast failed:', e);}
warn(message);
}

function getContextSafe() {
try {
if (typeof getContext === 'function') return getContext();
} catch (e) { warn('getContext() failed:', e);}
try {
if (typeof window!== 'undefined' && window.SillyTavern && typeof window.SillyTavern.getContext === 'function') {
return window.SillyTavern.getContext();
}
} catch (e) { warn('SillyTavern.getContext() failed:', e);}
return null;
}

function getSettingsStore() {
const context = getContextSafe();
if (context && context.extensionSettings && typeof context.extensionSettings === 'object') {
return context.extensionSettings;
}
if (typeof extension_settings === 'object' && extension_settings!== null) return extension_settings;
return null;
}

function clampInt(value, min, max, fallback) {
const n = Math.round(Number(value));
if (!Number.isFinite(n)) return fallback;
return Math.min(max, Math.max(min, n));
}

function getSettings() {
if (settingsCache) return settingsCache;
const store = getSettingsStore();
let stored = {};
if (store) {
if (!store[MODULE_NAME] || typeof store[MODULE_NAME]!== 'object') store[MODULE_NAME] = {};
stored = store[MODULE_NAME];
}
const merged = {...defaultSettings, modules: {...defaultSettings.modules}};
for (const key of Object.keys(defaultSettings)) {
if (key!== 'modules' && Object.prototype.hasOwnProperty.call(stored, key)) merged[key] = stored[key];
}
if (stored.modules && typeof stored.modules === 'object') {
for (const m of MODULES) {
if (typeof stored.modules[m.id] === 'boolean') merged.modules[m.id] = stored.modules[m.id];
}
}
merged.enabled = Boolean(merged.enabled);
merged.smallEveryRounds = clampInt(merged.smallEveryRounds, 8, 30, 12);
merged.bigEverySmalls = clampInt(merged.bigEverySmalls, 2, 20, 4);
merged.keepRecentRounds = clampInt(merged.keepRecentRounds, 0, 100, 12);
for (const key of ['subApiUrl', 'subApiKey', 'subApiModel', 'prompt']) {
if (typeof merged[key]!== 'string') merged[key] = '';
}
settingsCache = merged;
return settingsCache;
}

function saveSettings() {
try {
const store = getSettingsStore();
if (store) store[MODULE_NAME] = JSON.parse(JSON.stringify(getSettings()));
} catch (e) { warn('write settings store failed:', e);}
try {
const context = getContextSafe();
if (context && typeof context.saveSettingsDebounced === 'function') context.saveSettingsDebounced();
} catch (e) { warn('saveSettingsDebounced failed:', e);}
}

// ---------- book data (chat metadata) ----------

function emptyBook() {
return {
version: 1,
modules: { status: '', people: '', infogap: '', suspense: '', debts: '', timeline: ''},
cursor: 0, // messages already folded into the book
cursorHash: '', // fingerprint of the last folded message
smallsSinceBig: 0,
pendingVerify: false, // a delete/edit/swipe touched folded history
lorebookName: '',
entryUid: null,
updatedAt: 0,
lastExtractAt: 0,
};
}

function getBook(context) {
const meta = context && context.chatMetadata;
if (!meta || typeof meta!== 'object') return null;
if (!meta[BOOK_META_KEY] || typeof meta[BOOK_META_KEY]!== 'object') {
meta[BOOK_META_KEY] = emptyBook();
}
const book = meta[BOOK_META_KEY];
const fresh = emptyBook();
for (const key of Object.keys(fresh)) {
if (book[key] === undefined) book[key] = fresh[key];
}
if (!book.modules || typeof book.modules!== 'object') book.modules = fresh.modules;
for (const m of MODULES) {
if (typeof book.modules[m.id]!== 'string') book.modules[m.id] = '';
}
book.cursor = clampInt(book.cursor, 0, Number.MAX_SAFE_INTEGER, 0);
return book;
}

function persistBook(context) {
try {
if (context && typeof context.saveMetadataDebounced === 'function') {
context.saveMetadataDebounced();
} else if (context && typeof context.saveMetadata === 'function') {
context.saveMetadata();
}
} catch (e) { warn('save metadata failed:', e);}
}

function assembleBookText(book, settings) {
const parts = [];
for (const m of MODULES) {
if (settings &&!settings.modules[m.id]) continue;
const body = (book.modules[m.id] || '').trim();
parts.push(`## ${m.label}\n${body || '无'}`);
}
return parts.join('\n\n');
}

function bookHasContent(book) {
return MODULES.some((m) => {
const body = (book.modules[m.id] || '').trim();
return body && body!== '无';
});
}

function parseBookText(text, previous) {
const modules = {...previous.modules};
const labels = MODULES.map((m) => m.label);
const pattern = new RegExp(`^##\\s*(${labels.join('|')})\\s*$`, 'gm');
const hits = [];
let match;
while ((match = pattern.exec(text))!== null) {
hits.push({ label: match[1], start: match.index, bodyStart: match.index + match[0].length});
}
if (!hits.length) return null;
for (let i = 0; i < hits.length; i++) {
const end = i + 1 < hits.length? hits[i + 1].start: text.length;
const body = text.slice(hits[i].bodyStart, end).trim();
const mod = MODULES.find((m) => m.label === hits[i].label);
if (mod) modules[mod.id] = body === '无'? '': body;
}
return modules;
}

// ---------- chat helpers ----------

function getChat(context) {
return context && Array.isArray(context.chat)? context.chat: [];
}

function messageFingerprint(message) {
if (!message) return '';
const raw = `${message.name || ''}|${message.send_date || ''}|${String(message.mes || '').slice(0, 200)}`;
let hash = 0;
for (let i = 0; i < raw.length; i++) {
hash = ((hash << 5) - hash + raw.charCodeAt(i)) | 0;
}
return String(hash);
}

// Messages eligible for extraction: everything except the most recent
// keepRecentRounds rounds (1 round = 1 user + 1 assistant message).
function eligibleCount(context, settings) {
const chat = getChat(context);
return Math.max(0, chat.length - settings.keepRecentRounds * 2);
}

function buildTranscript(context, fromIndex, toIndex) {
const chat = getChat(context);
const lines = [];
for (let i = fromIndex; i < toIndex && i < chat.length; i++) {
const message = chat[i];
if (!message || message.is_system) continue;
const text = String(message.mes || '').trim();
if (!text) continue;
lines.push(`${message.name || (message.is_user? '用户': '角色')}：${text}`);
}
return lines.join('\n\n');
}

// Detect deletes/edits inside already-folded history via the cursor
// fingerprint. Returns true when the folded region no longer matches.
function foldedRegionChanged(context, book) {
const chat = getChat(context);
if (book.cursor <= 0) return false;
if (chat.length < book.cursor) return true;
if (!book.cursorHash) return false;
return messageFingerprint(chat[book.cursor - 1])!== book.cursorHash;
}

// ---------- World Info mirror entry ----------

// Every field is set explicitly; names/defaults verified against
// newWorldInfoEntryDefinition in scripts/world-info.js (TT 2.5.1).
// position 1 = after character (world_info_position.after),
// role 0 = system (extension_prompt_roles.SYSTEM).
function fixedEntryFields(content, enabled) {
return {
key: [],
keysecondary: [],
comment: ENTRY_COMMENT,
content,
constant: true,
vectorized: false,
selective: false,
selectiveLogic: 0,
addMemo: false,
order: -500,
position: 1,
disable:!enabled,
ignoreBudget: true,
excludeRecursion: true,
preventRecursion: true,
matchPersonaDescription: false,
matchCharacterDescription: false,
matchCharacterPersonality: false,
matchCharacterDepthPrompt: false,
matchScenario: false,
matchCreatorNotes: false,
delayUntilRecursion: 0,
probability: 100,
useProbability: true,
depth: 4,
outletName: '',
group: '',
groupOverride: false,
groupWeight: 100,
scanDepth: null,
caseSensitive: null,
matchWholeWords: null,
useGroupScoring: null,
automationId: '',
role: 0,
sticky: 0,
cooldown: 0,
delay: 0,
characterFilterNames: [],
characterFilterTags: [],
characterFilterExclude: false,
triggers: [],
};
}

function uniqueLorebookName(context, base) {
let names = [];
try {
if (typeof context.getWorldInfoNames === 'function') names = context.getWorldInfoNames() || [];
} catch (e) { warn('getWorldInfoNames failed:', e);}
if (!names.includes(base)) return base;
for (let i = 2; i < 1000; i++) {
const candidate = `${base}-${i}`;
if (!names.includes(candidate)) return candidate;
}
return `${base}-${Date.now()}`;
}

// Ensure a chat-bound lorebook exists and mirror the book into its entry.
// Uses the chat lore slot (chatMetadata.world_info, METADATA_KEY in
// world-info.js); creates and binds a book when the chat has none.
async function syncLorebookEntry(context, book, settings) {
if (!context || typeof context.loadWorldInfo!== 'function' || typeof context.saveWorldInfo!== 'function') {
warn('World Info API unavailable; book kept in metadata only.');
return false;
}
const meta = context.chatMetadata;
let names = [];
try { names = context.getWorldInfoNames() || [];} catch (e) { /* keep empty */}

let lorebookName = '';
if (meta && typeof meta.world_info === 'string' && names.includes(meta.world_info)) {
lorebookName = meta.world_info;
} else if (book.lorebookName && names.includes(book.lorebookName)) {
lorebookName = book.lorebookName;
if (meta) meta.world_info = lorebookName;
} else {
let chatId = '';
try { chatId = typeof context.getCurrentChatId === 'function'? String(context.getCurrentChatId() || ''): '';} catch (e) { /* noop */}
const suffix = (chatId || String(Date.now())).replace(/[^a-z0-9 -]/gi, '_').replace(/_{2,}/g, '_').slice(0, 48);
lorebookName = uniqueLorebookName(context, `记忆册-${suffix}`);
await context.saveWorldInfo(lorebookName, { entries: {}}, true);
try {
if (typeof context.updateWorldInfoList === 'function') await context.updateWorldInfoList();
} catch (e) { warn('updateWorldInfoList failed:', e);}
if (meta) meta.world_info = lorebookName;
book.lorebookName = lorebookName;
book.entryUid = null;
persistBook(context);
}

const data = await context.loadWorldInfo(lorebookName);
if (!data || typeof data!== 'object') {
warn('loadWorldInfo returned nothing for', lorebookName);
return false;
}
if (!data.entries || typeof data.entries!== 'object') data.entries = {};

let uid = null;
if (book.entryUid!== null && data.entries[book.entryUid] && data.entries[book.entryUid].comment === ENTRY_COMMENT) {
uid = book.entryUid;
} else {
for (const [key, entry] of Object.entries(data.entries)) {
if (entry && entry.comment === ENTRY_COMMENT) { uid = Number(key); break;}
}
}
if (uid === null ||!Number.isInteger(uid)) {
uid = 0;
while (uid in data.entries) uid += 1;
}

const content = bookHasContent(book)
? `以下是本世界长期记忆，写作时必须遵守其中的信息差与知情范围，秘密不得让不知情者得知。\n\n${assembleBookText(book, settings)}`
: '';
const enabled = settings.enabled && Boolean(content);
data.entries[uid] = { uid,...fixedEntryFields(content, enabled)};
book.lorebookName = lorebookName;
book.entryUid = uid;
await context.saveWorldInfo(lorebookName, data, true);
persistBook(context);
return true;
}

// ---------- generation backends ----------

async function generateViaSubApi(settings, promptText) {
const base = settings.subApiUrl.trim().replace(/\/+$/, '');
const url = base.endsWith('/chat/completions')? base: `${base}/chat/completions`;
const controller = typeof AbortController!== 'undefined'? new AbortController(): null;
const timer = controller? setTimeout(() => controller.abort(), 180000): null;
try {
const response = await fetch(url, {
method: 'POST',
headers: {
'Content-Type': 'application/json',
Authorization: `Bearer ${settings.subApiKey.trim()}`,
},
body: JSON.stringify({
model: settings.subApiModel.trim(),
messages: [
{ role: 'system', content: '你是一名严谨的剧情记忆整理员，只输出册子正文。'},
{ role: 'user', content: promptText},
],
temperature: 0.3,
}),
signal: controller? controller.signal: undefined,
});
if (!response.ok) throw new Error(`副 API 返回 ${response.status}`);
const data = await response.json();
const text = data && data.choices && data.choices[0] && data.choices[0].message
? String(data.choices[0].message.content || '')
: '';
if (!text.trim()) throw new Error('副 API 返回空内容');
return text;
} finally {
if (timer) clearTimeout(timer);
}
}

async function generateSummaryText(context, settings, promptText) {
const useSubApi = settings.subApiUrl.trim() && settings.subApiKey.trim() && settings.subApiModel.trim();
if (useSubApi) return generateViaSubApi(settings, promptText);
if (context && typeof context.generateRaw === 'function') {
// generateRaw sends only our prompt (no chat context, no WI),
// verified in script.js. The book + transcript are inside the prompt.
return context.generateRaw({
prompt: promptText,
systemPrompt: '你是一名严谨的剧情记忆整理员，只输出册子正文。',
});
}
throw new Error('没有可用的生成接口：请配置副 API，或确认主 API 已连接');
}

// ---------- extraction ----------

function buildPrompt(settings, book, transcript, mode, pendingVerify) {
const template = settings.prompt.trim()? settings.prompt: DEFAULT_PROMPT;
const modeNote = mode === 'big'
? '本次是大总结：整本重编，悬念逐条核销，旧账逐条结算，过期内容压缩删除，人物台账与信息差全面校准。'
: '本次是小提炼：把新剧情增量并入旧册子，没变化的部分原样保留。';
const verifyNote = pendingVerify
? '\n注意：已提炼的历史被删除或修改过，旧册子中与新剧情矛盾的条目以新剧情为准修正，无法确认的条目删除。'
: '';
return template
.replaceAll('{{modeNote}}', modeNote + verifyNote)
.replaceAll('{{book}}', assembleBookText(book, settings))
.replaceAll('{{transcript}}', transcript || '（无新剧情，仅整理旧册子）');
}

async function runExtraction(mode, { manual = false} = {}) {
const settings = getSettings();
if (!settings.enabled &&!manual) return false;
if (extracting) {
if (manual) toast('info', '正在提炼中，请稍候');
return false;
}
const context = getContextSafe();
if (!context) { if (manual) toast('error', '酒馆上下文不可用'); return false;}
const chat = getChat(context);
if (!chat.length) { if (manual) toast('info', '当前没有打开的聊天'); return false;}
if (generating &&!manual) return false;

const book = getBook(context);
if (!book) return false;

if (foldedRegionChanged(context, book)) book.pendingVerify = true;
if (book.cursor > chat.length) book.cursor = chat.length;

const eligible = eligibleCount(context, settings);
const target = mode === 'big'? eligible: Math.max(book.cursor, eligible);
const from = Math.min(book.cursor, target);
const transcript = buildTranscript(context, from, target);
if (!transcript && mode!== 'big') {
if (manual) toast('info', '没有新的剧情可提炼（最近原文保留中）');
return false;
}
if (!transcript &&!bookHasContent(book)) {
if (manual) toast('info', '册子还是空的，也没有新剧情');
return false;
}

extracting = true;
refreshPanelStatus();
try {
const promptText = buildPrompt(settings, book, transcript, mode, book.pendingVerify);
const result = await generateSummaryText(context, settings, promptText);
const parsed = parseBookText(String(result || ''), book);
if (!parsed) throw new Error('模型输出没有按模块标题格式，册子未更新');
book.modules = parsed;
book.cursor = target;
book.cursorHash = target > 0? messageFingerprint(chat[target - 1]): '';
book.pendingVerify = false;
book.smallsSinceBig = mode === 'big' ? 0 : Math.min(settings.bigEverySmalls, (book.smallsSinceBig || 0) + 1);
book.updatedAt = Date.now();
book.lastExtractAt = Date.now();
persistBook(context);
await syncLorebookEntry(context, book, settings);
toast('success', mode === 'big'? '大总结完成，记忆册已更新': '小提炼完成，记忆册已更新');
return true;
} catch (e) {
// Cursor intentionally untouched: the same range retries next time.
warn('extraction failed:', e);
toast('error', `提炼失败，下次自动重试：${e && e.message? e.message: e}`);
return false;
} finally {
extracting = false;
refreshPanelStatus();
refreshBookEditor();
}
}

async function maybeAutoExtract() {
const settings = getSettings();
if (!settings.enabled || extracting || generating) return;
const context = getContextSafe();
if (!context) return;
const chat = getChat(context);
if (!chat.length) return;
const book = getBook(context);
if (!book) return;
if (foldedRegionChanged(context, book)) {
book.pendingVerify = true;
persistBook(context);
}
const eligible = eligibleCount(context, settings);
const pendingRounds = Math.floor((eligible - book.cursor) / 2);
if (pendingRounds <= 0) return;
if (pendingRounds >= settings.smallEveryRounds) {
// Aligned counting: the Nth extraction is a big summary instead of
// a small one (default 4 x 12 = ~48 rounds), then the count resets.
if ((book.smallsSinceBig || 0) >= settings.bigEverySmalls - 1) {
await runExtraction('big');
} else {
await runExtraction('small');
}
}
}

// ---------- settings panel ----------

function escapeHtml(text) {
return String(text)
.replaceAll('&', '&amp;')
.replaceAll('<', '&lt;')
.replaceAll('>', '&gt;')
.replaceAll('"', '&quot;');
}

function buildPanelHtml() {
const moduleChecks = MODULES.map((m) => `
<label class="checkbox_label" for="cm_mod_${m.id}" title="${escapeHtml(m.hint)}">
<input id="cm_mod_${m.id}" type="checkbox" data-cm-module="${m.id}" />
<span>${m.label}</span>
</label>`).join('');
return `
<div id="${PANEL_ID}">
<div class="inline-drawer">
<div class="inline-drawer-toggle inline-drawer-header">
<b>记忆册</b>
<div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
</div>
<div class="inline-drawer-content">
<label class="checkbox_label" for="cm_enabled">
<input id="cm_enabled" type="checkbox" />
<span>启用记忆册（关闭后停止提炼，注入条目停用）</span>
</label>
<div class="cm-row">
<label for="cm_small_every">小提炼间隔（轮，8-30）</label>
<input id="cm_small_every" type="number" min="8" max="30" step="1" class="text_pole" />
</div>
<div class="cm-row">
<label for="cm_big_every">大总结：每 N 次小提炼（第 N 次改为大总结）</label>
<input id="cm_big_every" type="number" min="2" max="20" step="1" class="text_pole" />
</div>
<div class="cm-row">
<label for="cm_keep_recent">保留最近原文（轮，不提炼）</label>
<input id="cm_keep_recent" type="number" min="0" max="100" step="1" class="text_pole" />
</div>
<div>册子模块（关掉的模块不注入、提炼时不更新）</div>
<div class="cm-modules">${moduleChecks}</div>
<details>
<summary>副 API（可选，不填用主 API）</summary>
<label class="cm-field"><span>API 地址（OpenAI 兼容，如 https://api.deepseek.com/v1）</span>
<input id="cm_sub_url" type="text" class="text_pole" autocomplete="off" /></label>
<label class="cm-field"><span>密钥（只存本地设置）</span>
<input id="cm_sub_key" type="password" class="text_pole" autocomplete="off" /></label>
<label class="cm-field"><span>模型名</span>
<input id="cm_sub_model" type="text" class="text_pole" autocomplete="off" /></label>
</details>
<details>
<summary>总结提示词（留空用内置古法版）</summary>
<div class="cm-hint">可用占位符：{{book}} 旧册子、{{transcript}} 新剧情、{{modeNote}} 本次模式说明。输出必须保留六个模块标题。</div>
<textarea id="cm_prompt" rows="10" class="text_pole"></textarea>
</details>
<div class="cm-buttons">
<button type="button" id="cm_run_small" class="menu_button">现在小提炼</button>
<button type="button" id="cm_run_big" class="menu_button">现在大总结</button>
</div>
<div id="cm_status" class="cm-status"></div>
<details open>
<summary>当前聊天记忆册（可直接改，保存后立即生效）</summary>
<textarea id="cm_book_editor" rows="16" class="text_pole"></textarea>
<div class="cm-buttons">
<button type="button" id="cm_save_book" class="menu_button">保存册子修改</button>
<button type="button" id="cm_reload_book" class="menu_button">重新读取</button>
</div>
</details>
</div>
</div>
</div>`;
}

function panelEl(id) {
const panel = document.getElementById(PANEL_ID);
return panel? panel.querySelector(`#${id}`): null;
}

function syncPanelFromSettings() {
const panel = document.getElementById(PANEL_ID);
if (!panel) return;
const settings = getSettings();
const set = (id, prop, value) => { const el = panelEl(id); if (el) el[prop] = value;};
set('cm_enabled', 'checked', settings.enabled);
set('cm_small_every', 'value', settings.smallEveryRounds);
set('cm_big_every', 'value', settings.bigEverySmalls);
set('cm_keep_recent', 'value', settings.keepRecentRounds);
set('cm_sub_url', 'value', settings.subApiUrl);
set('cm_sub_key', 'value', settings.subApiKey);
set('cm_sub_model', 'value', settings.subApiModel);
set('cm_prompt', 'value', settings.prompt);
panel.querySelectorAll('[data-cm-module]').forEach((el) => {
el.checked = Boolean(settings.modules[el.getAttribute('data-cm-module')]);
});
}

function refreshPanelStatus() {
const el = panelEl('cm_status');
if (!el) return;
const context = getContextSafe();
const settings = getSettings();
if (!context ||!getChat(context).length) {
el.textContent = '当前没有打开的聊天。';
return;
}
const book = getBook(context);
const chat = getChat(context);
const eligible = eligibleCount(context, settings);
const pendingRounds = Math.max(0, Math.floor((eligible - book.cursor) / 2));
const lines = [
`聊天共 ${chat.length} 条消息，已提炼到第 ${book.cursor} 条，待提炼约 ${pendingRounds} 轮。`,
`已完成 ${book.smallsSinceBig || 0}/${settings.bigEverySmalls} 次小提炼，下一次${(book.smallsSinceBig || 0) >= settings.bigEverySmalls - 1 ? '是大总结' : '是小提炼'}。`,
book.lorebookName? `注入世界书：${book.lorebookName}`: '注入世界书：尚未创建（首次提炼或保存册子时创建）',
];
if (book.pendingVerify) lines.push('已提炼历史被改动过，下次提炼会核销修正。');
if (extracting) lines.push('正在提炼中…');
if (book.lastExtractAt) lines.push(`上次提炼：${new Date(book.lastExtractAt).toLocaleString()}`);
el.textContent = lines.join(' ');
}

function refreshBookEditor() {
const editor = panelEl('cm_book_editor');
if (!editor || document.activeElement === editor) return;
const context = getContextSafe();
if (!context ||!getChat(context).length) { editor.value = ''; return;}
editor.value = assembleBookText(getBook(context), getSettings());
}

async function saveBookFromEditor() {
const editor = panelEl('cm_book_editor');
const context = getContextSafe();
if (!editor ||!context) return;
const book = getBook(context);
const parsed = parseBookText(editor.value, book);
if (!parsed) {
toast('error', '册子格式不对：需要保留等模块标题');
return;
}
book.modules = parsed;
book.updatedAt = Date.now();
persistBook(context);
try {
await syncLorebookEntry(context, book, getSettings());
toast('success', '册子已保存并同步注入');
} catch (e) {
warn('sync lorebook after manual edit failed:', e);
toast('error', `册子已存入元数据，但同步世界书失败：${e && e.message? e.message: e}`);
}
refreshPanelStatus();
}

function updateSetting(key, value) {
const settings = getSettings();
settings[key] = value;
saveSettings();
refreshPanelStatus();
}

function bindPanelEvents(panel) {
const on = (id, event, handler) => {
const el = panel.querySelector(`#${id}`);
if (el) el.addEventListener(event, handler);
};
on('cm_enabled', 'change', async (e) => {
updateSetting('enabled', e.target.checked);
const context = getContextSafe();
if (context && getChat(context).length) {
try { await syncLorebookEntry(context, getBook(context), getSettings());} catch (err) { warn('toggle sync failed:', err);}
}
});
on('cm_small_every', 'change', (e) => { updateSetting('smallEveryRounds', clampInt(e.target.value, 8, 30, 12)); syncPanelFromSettings();});
on('cm_big_every', 'change', (e) => { updateSetting('bigEverySmalls', clampInt(e.target.value, 2, 20, 4)); syncPanelFromSettings();});
on('cm_keep_recent', 'change', (e) => { updateSetting('keepRecentRounds', clampInt(e.target.value, 0, 100, 12)); syncPanelFromSettings();});
on('cm_sub_url', 'change', (e) => updateSetting('subApiUrl', e.target.value.trim()));
on('cm_sub_key', 'change', (e) => updateSetting('subApiKey', e.target.value.trim()));
on('cm_sub_model', 'change', (e) => updateSetting('subApiModel', e.target.value.trim()));
on('cm_prompt', 'change', (e) => updateSetting('prompt', e.target.value));
panel.querySelectorAll('[data-cm-module]').forEach((el) => {
el.addEventListener('change', async () => {
const settings = getSettings();
settings.modules[el.getAttribute('data-cm-module')] = el.checked;
saveSettings();
const context = getContextSafe();
if (context && getChat(context).length) {
try { await syncLorebookEntry(context, getBook(context), settings);} catch (err) { warn('module toggle sync failed:', err);}
}
refreshBookEditor();
});
});
on('cm_run_small', 'click', () => runExtraction('small', { manual: true}));
on('cm_run_big', 'click', () => runExtraction('big', { manual: true}));
on('cm_save_book', 'click', () => saveBookFromEditor());
on('cm_reload_book', 'click', () => { refreshBookEditor(); refreshPanelStatus();});
}

function injectSettingsPanel() {
if (document.getElementById(PANEL_ID)) {
syncPanelFromSettings();
refreshPanelStatus();
refreshBookEditor();
return true;
}
const container = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
if (!container) return false;
const wrapper = document.createElement('div');
wrapper.innerHTML = buildPanelHtml();
const panel = wrapper.firstElementChild;
if (!panel) return false;
container.appendChild(panel);
bindPanelEvents(panel);
syncPanelFromSettings();
refreshPanelStatus();
refreshBookEditor();
return true;
}

// ---------- events & init ----------

function markHistoryDirty() {
try {
const context = getContextSafe();
if (!context) return;
const book = getBook(context);
if (book && book.cursor > 0) {
book.pendingVerify = true;
if (book.cursor > getChat(context).length) book.cursor = getChat(context).length;
persistBook(context);
refreshPanelStatus();
}
} catch (e) { warn('markHistoryDirty failed:', e);}
}

function bindEvents() {
const context = getContextSafe();
if (!context ||!context.eventSource || typeof context.eventSource.on!== 'function') {
warn('eventSource unavailable; auto extraction disabled, manual buttons still work.');
return;
}
const types = context.eventTypes || context.event_types || {};
const on = (type, handler) => {
if (type) {
try { context.eventSource.on(type, handler);} catch (e) { warn('event bind failed:', type, e);}
}
};
on(types.GENERATION_STARTED, () => { generating = true;});
on(types.GENERATION_ENDED, () => {
generating = false;
// Small delay so the finished message is in chat before counting.
setTimeout(() => { maybeAutoExtract().catch((e) => warn('auto extract failed:', e));}, 800);
});
on(types.MESSAGE_RECEIVED, () => {
setTimeout(() => { maybeAutoExtract().catch((e) => warn('auto extract failed:', e));}, 800);
});
on(types.MESSAGE_DELETED, markHistoryDirty);
on(types.MESSAGE_EDITED, markHistoryDirty);
on(types.MESSAGE_SWIPED, markHistoryDirty);
on(types.CHAT_CHANGED, () => {
refreshPanelStatus();
refreshBookEditor();
});
on(types.APP_READY, () => {
injectSettingsPanel();
refreshPanelStatus();
refreshBookEditor();
});
}

function init() {
try {
getSettings();
bindEvents();
if (!injectSettingsPanel()) {
let attempts = 0;
const timer = setInterval(() => {
attempts += 1;
if (injectSettingsPanel() || attempts >= 20) clearInterval(timer);
}, 500);
}
} catch (e) {
warn('Initialization failed:', e);
}
}

try {
if (typeof window!== 'undefined' && window.jQuery) {
window.jQuery(() => init());
} else if (document.readyState === 'loading') {
document.addEventListener('DOMContentLoaded', init);
} else {
init();
}
} catch (e) {
warn('Bootstrap failed:', e);
}
