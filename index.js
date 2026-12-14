// 记忆册 (Memory Book) v0.3 — a long-term memory extension for
// SillyTavern / TauriTavern.
//
// One chat, one book. The book lives in chat metadata as structured items
// ({id, mod, text, born, seen, lock?...}); status stays plain text. It is
// mirrored into a single constant World Info entry (after character,
// order -500, recursion off both ways) preceded by a fixed usage preamble.
// Small extractions (default every 6 rounds) merge only incremental
// +/-/~/>/-/! line operations via applyOps, which records before/after
// for the Diff panel and rollback; every 4th extraction is a big
// recompilation. A generate_interceptor adds scene-dependent injection
// (cm_live: present people / items / away-return diffs, cm_radar:
// suspense trigger notes) and, once the book is large, the World Info
// entry shrinks to a spine while live detail rides cm_live.
// Locked lines (📌 in every rendering: editor, prompt book and injection
// alike) are never overwritten by extraction; conflicts surface in the
// panel for adoption. Original code; no part is copied from any existing
// memory extension. Host APIs verified against TT 2.5.1 source; see NOTES.md.
import { extension_settings, getContext} from '../../../extensions.js';

const MODULE_NAME = 'chi_memory_book';
const PANEL_ID = 'chi_memory_settings';
const LOG_PREFIX = '[记忆册]';
const ENTRY_COMMENT = '记忆册（插件自动维护，请勿手动修改）';
const BOOK_META_KEY = 'chi_memory_book';
const LAYERED_MIN_CHARS = 2500;
const LIVE_MAX_CHARS = 1200;
const RADAR_COOLDOWN = 16;

const MODULES = [
{ id: 'status', label: '当前状态', hint: '故事内时间、地点、在场人物、正在进行的事，含状态墓碑'},
{ id: 'people', label: '人物台账', hint: '每人一行，以姓名为键：别名、身份、关系、好感与态度分开记'},
{ id: 'infogap', label: '信息差', hint: 'L0-L4 分级三栏：真相/不知情者以为/表面口径，每条带 [I编号]'},
{ id: 'suspense', label: '悬念簿', hint: '未兑现事项与伏笔，每条带 [S编号]、埋设/提及轮次与触发词'},
{ id: 'debts', label: '旧账', hint: '人情、承诺、梁子与微承诺，每条带 [D编号]'},
{ id: 'items', label: '物品', hint: '有剧情分量的物品五栏：名称｜持有者｜位置｜状态｜关联，每条带 [W编号]'},
{ id: 'timeline', label: '时间线', hint: '按故事内时间记大事，行尾标知情名单'},
{ id: 'resolved', label: '已兑现', hint: '已解决的悬念与还清的旧账，防止重复触发'},
{ id: 'forbidden', label: '禁止事项', hint: '由信息差派生：谁绝不能知道/提及什么，放册子末尾'},
];

// Modules whose lines carry code-assigned short IDs so the extraction model
// only copies a few characters to update a line. People are keyed by name
// ('P:'+name internally); status stays plain text.
const ID_PREFIX = { infogap: 'I', suspense: 'S', debts: 'D', items: 'W', timeline: 'T', resolved: 'X', forbidden: 'F'};
const PREFIX_MODULE = Object.fromEntries(Object.entries(ID_PREFIX).map(([m, p]) => [p, m]));

const DEFAULT_SMALL_PROMPT = `你是剧情记忆增量整理员。当前为第 {{currentTurn}} 轮，运行模式：{{modeNote}}。
请对照阅读，只提取「新增」与「发生实质变化」的内容。严禁重写未变化的旧条目。本次新增总字数控制在 {{wordBudget}}。

### 核心规则
1. 只记已发生的客观事实与明确对话，禁止脑补动机或后续发展。
2. 死锚锁定：涉及关键道具、正式约定、重要原话，必须按此格式记录：
[锚: 物品或约定内容 | 位置或状态 | 原话:"原句"]（无原话写 无）
代码会自动给死锚编号成 [锚A编号: ...]，之后引用只写「锚:A编号」，不要重抄内容。
若旧死锚在新剧情中被转移或毁坏，用 ~ 更新为 [锚已转移:...] 或 [锚已销毁:...]。
3. 状态墓碑：当重要状态（受伤、中毒、伪装、敌对对峙等）在新剧情中解除时，在当前状态里追加一条：
+ [已解除@T{{currentTurn}}: 旧状态 -> 新状态，勿再按旧状态演]
4. 存疑与冲突：角色推测、传言、未证实的转述必须标 [存疑@T{{currentTurn}} 来源]。若新剧情与旧册事实矛盾，不要删改旧条目，保留双方并注轮次，同时在悬念簿新增一条 [冲突待查]。
5. 信息差三栏：L0全员公开 / L1多数人 / L2少数人 / L3仅当事人 / L4一人独占。每条必须写全：
[L等级] 事项｜知情: 名单｜真相:...｜不知情者以为:...｜表面口径:...
若有人新得知，更新该条 ID；秘密变化时同步增删末尾的「禁止事项」。
6. 悬念与旧账：
- 悬念簿每条末尾带 @T埋设轮次/提T最近提及轮次，并写触发词栏（见悬念簿段）。刚被提及但短期不宜再反复提的，更新并加 [冷却·暂不主动提]。
- 旧账中随口答应的小事（如请吃饭、带东西）单独标 [微承诺]。
- 悬念解开或旧账还清时，用 > [ID] 简述结果，不要直接删除。
7. 物品只记对剧情有分量的东西（送出的、藏起的、弄坏的、偷来的、带着秘密的、被许诺过的），杯子衣服之类日常物不记。

### 输出格式（严格遵守，只输出有变动的模块，无变动写"无"，禁止输出解释）

## 当前状态
（仅当时间、地点、在场人、正在做的事有变化时，直接重写这4行覆盖；若有刚解除的状态，追加 + [已解除...] 行；有人离开场景加一行「离 姓名｜去向」，回来加「归 姓名」，不在场的人事后听说了某事加「闻 姓名｜事件编号如T3」）
时间：...
地点：...
在场：...
当前：...
+ [已解除@T{{currentTurn}}:...]
离 姓名｜去向
归 姓名
闻 姓名｜T编号

## 人物台账
（+ 新增人物；~ 按姓名整行更新已有变化的人物；未变的不输出。每行七栏：姓名｜别名（逗号分隔，没有写无）｜身份｜与主角关系｜好感｜态度｜要紧细节。别名写原文里实际用过的称呼）
+ 姓名｜别名｜身份｜与主角关系｜好感｜态度｜要紧细节或[锚:...]
~ 姓名｜别名｜身份｜与主角关系｜好感｜态度｜要紧细节或[锚:...]

## 信息差
（+ 新增条目；~ [I编号] 整行更新；- [I编号] 删除完全失效条目）
+ [L等级] 事项｜知情: 名单｜真相:...｜不知情者以为:...｜表面口径:...
~ [I编号] [L等级] 事项｜知情: 名单｜真相:...｜不知情者以为:...｜表面口径:...

## 悬念簿
（+ 新增；~ [S编号] 更新进度或标[冷却·暂不主动提]；> [S编号] 移入已兑现。每条末尾写触发词栏：｜触:词1|词2+词3，用原文里会出现的具体名词（物件、地点、外号），两到三组；不要用主角名，不要用「事情」「那天」这类泛词）
+ 悬念内容或[冲突待查] @T{{currentTurn}}/提T{{currentTurn}}｜触:词1|词2+词3
~ [S编号] 更新后内容 @T原轮/提T{{currentTurn}} [冷却·暂不主动提]｜触:词1|词2
> [S编号] 兑现结果@T{{currentTurn}}

## 旧账
（+ 新增人情/恩怨/[微承诺]；~ [D编号] 更新；> [D编号] 移入已兑现）
+ 谁欠谁｜事由或[微承诺]内容 @T{{currentTurn}}/提T{{currentTurn}}
> [D编号] 还清或兑现结果@T{{currentTurn}}

## 物品
（只记有剧情分量的东西。每行五栏：名称｜持有者｜位置｜状态｜关联。原话、刻字、数字写在死锚里，关联栏只写「锚:A编号」或相关条目编号，不要重抄。~ 更新时没变的栏写 = 。藏匿处属于秘密时，位置写「见I编号」。同名物品不要重复新增，用 ~ [W编号] 更新）
+ 名称｜持有者｜位置｜状态｜关联
~ [W编号] 名称｜持有者｜位置｜状态｜关联
- [W编号]

## 时间线
（仅追加影响后续的大事，带故事内时间；每行末尾写知情栏：｜知:当场知道的人（全员知道写「全员」））
+ [故事内时间] 事件简述｜知:名单

## 已兑现
（一般写"无"：悬念/旧账兑现用 > 自动移入这里，不要手写新增；仅当有不经悬念簿直接了结的大事才 + 一行）
无

## 禁止事项
（仅当信息差新增或变动时增删，写明谁绝不能知道/提及什么）
+ 角色名：绝不能知道[I编号]的...，绝不能主动提及"..."
- 角色名：解除对[I编号]的禁止

---

{{book}}


{{transcript}}`;

const DEFAULT_BIG_PROMPT = `你是剧情记忆总编。当前已进行到第 {{currentTurn}} 轮，运行模式：{{modeNote}}。
请对进行一次全局整理、去重与压缩，输出重编后的完整记忆册。

### 重编与压缩规则（严禁违反）
1. 死锚绝对保留：所有 [锚A编号:...] 与 [锚:...] 标签内的文字、位置、原话必须一字不改保留，除非已被标记为 [锚已转移] 或 [锚已销毁]。物品关联栏的「锚:A编号」引用不要展开重抄。
2. 禁止事项重算：根据最新「信息差」模块中 L2~L4 的所有秘密，重新梳理并生成完整准确的「禁止事项」清单，确保与信息差一一对应，绝不遗漏。
3. 墓碑核销：查看「当前状态」中的 [已解除@T...] 墓碑，若距今已超过 8 轮（当前 {{currentTurn}} 减标记轮次 > 8），直接删除；未满 8 轮的保留。
4. 悬念与旧账维护：
- 若某条悬念距离上次提及超过 24 轮且仍未解决，在末尾加上 [逾期]。
- 若某条悬念/旧账在上次大总结时标了 [冷却·暂不主动提]，而近期剧情已隔开，可去掉冷却标签。
- 「已兑现」区只保留最近 10 条核心已解决事项（每条压成 15 字以内），更早的归档清理；但若其中含未转移的 [锚]，保留该锚。
- 悬念每条保留或补齐末尾触发词栏：｜触:词1|词2+词3（具体名词，不要主角名和泛词）。
5. 角色折叠控体积：
- 长期未出场且当前主线无关联的次要人物，压缩为单行存根：
姓名｜别名｜身份｜与主角关系｜简注(含关联#ID)
- 同阵营无独立剧情的路人合并为一条群像（如：黑水帮众｜无｜特征｜已知成员｜无｜无｜简注）。
6. 物品清理：物品超过 20 件时，只保留有关联栏（锚/条目编号）或最近 30 轮动过的，其余删除；同物异名（怀表、那块表）合并为一条，保留原 [W编号]。
7. 时间线压缩：合并同一时间段内的琐碎连续动作，只保留影响后续走向的关键节点；每行保留末尾知情栏 ｜知:名单。
8. 冲突保留：标有 [存疑] 且尚未证伪的双版本冲突继续保留，不可擅自二选一。
9. 编号保留：所有 [I编号]/[S编号]/[D编号]/[W编号]/[T编号]/[X编号]/[F编号] 原样保留，不要重新编号；新条目不要自创编号，代码会分配。

### 输出格式（直接输出完整新册子，严格按以下九个标题顺序，不输出任何多余说明）

## 当前状态
时间：...
地点：...
在场：...
当前：...
（如有未满8轮的 [已解除@T...] 保留在此；有人正离场可加「离 姓名｜去向」行）

## 人物台账
（每行一人，七栏：姓名｜别名｜身份｜与主角关系｜好感｜态度｜要紧细节）

## 信息差
（保留原有 [I编号]，严格保持三栏格式）

## 悬念簿
（保留原有 [S编号]，标注 @T埋设/提T最近、[逾期]/[冷却·暂不主动提] 与末尾 ｜触:触发词）

## 旧账
（保留原有 [D编号]，微承诺标 [微承诺]）

## 物品
（保留原有 [W编号]，五栏：名称｜持有者｜位置｜状态｜关联；超过20件按规则清理）

## 时间线
（按时间顺序排列，一行一条，保留 [T编号] 与末尾 ｜知:名单）

## 已兑现
（保留原有 [X编号]，简短记录已解决的悬念与还清的旧账，防止重复触发）

## 禁止事项
（根据信息差 L2~L4 派生的行为与台词红线，保留原有 [F编号]）

---

{{book}}`;

// Format rules the parser depends on. Appended by code to every prompt
// (built-in or custom) so a custom prompt cannot lose them.
const FORMAT_APPENDIX = `

---

### 格式硬规则（代码解析依赖，不可省略）
- 模块标题用「## 模块名」；小提炼每行行首写操作符：+ 新增、~ 更新、> 移入已兑现、- 删除。新增行不要自创编号，代码自动分配 [I编号]/[S编号]/[D编号]/[W编号]/[T编号]/[X编号]/[F编号]；~ > - 必须带已有编号（如 ~ [S3] ...），人物台账按姓名整行更新。
- 带📌的行是用户确认过的事实，不要对它用 ~ > - 。如果新剧情和它矛盾，另起一行写：! ID｜新说法｜第几楼（ID 如 I3 或人物姓名）。
- 物品五栏：名称｜持有者｜位置｜状态｜关联。~ 更新时没变的栏写 = 表示不变。关联栏引用死锚只写「锚:A编号」；新死锚写 [锚: 内容 | 位置或状态 | 原话:"原句"]，代码编号。
- 悬念每条末尾写触发词栏：｜触:词1|词2+词3（| 是任一命中，+ 是同时命中；用具体名词，两到三组，不要主角名和泛词）。
- 人物每行七栏：姓名｜别名（逗号分隔，没有写无）｜身份｜与主角关系｜好感｜态度｜要紧细节。
- 时间线每行末尾写知情栏：｜知:当场知道的人（全员知道写「全员」）。
- 当前状态里：有人离开场景加一行「离 姓名｜去向」，回来加「归 姓名」，不在场的人事后听说了某事加「闻 姓名｜事件编号如T3」。
- 信息差三栏：[L等级] 事项｜知情: 名单｜真相:...｜不知情者以为:...｜表面口径:...`;

const INJECT_PREAMBLE = `
以下记忆册记录了本故事至今的客观事实、人物关系与信息壁垒。你在生成回复时必须按以下规则调用，严禁违背：

1. 信息差与禁止事项（最高优先级）：
- 认真核对「信息差」中的与两栏。不知情的角色只能按「以为的样子」思考和说话，绝不能表现出读心术或上帝视角。
- 知情者面对不知情者时，必须严格使用「表面口径」圆场，除非剧情明确推进到坦白/揭穿节点。
- 严格遵守末尾「禁止事项」清单，清单中列出的禁区词汇与秘密绝不可越界泄露。
2. 死锚与状态墓碑：
- 所有标有 [锚A编号:...] 或 [锚:...] 的物品位置、约定和原话为绝对事实，描写时必须精准对齐，不可擅自更换部位或篡改台词；物品关联栏的「锚:A编号」指向对应死锚。
- 带📌的行是已确认事实，优先于其它条目。
- 看到「当前状态」中的 [已解除:...] 时，表明该状态已经结束，严禁再按旧状态描写（如伤已治好就不要再写继续流血）。
3. 存疑与未知：
- 标有 [存疑] 的条目代表「传言或角色猜测」，角色提及它时必须表现出不确定、试探或怀疑，不能当成已证实的铁律。
4. 冷却与微承诺：
- 标有 [冷却·暂不主动提] 的悬念或旧账，本轮不要主动挑起或反复复读，除非玩家主动问及。
- 标有 [微承诺] 的日常小约定，可在气氛合适或闲聊冷场时由角色自然捡起兑现，增强真实感。
5. 已兑现区：
- 「已兑现」中的事项代表已经发生且解决完毕，不可再当作未解决的悬念重新演一遍。

---
（以下为当前记忆册正文）`;

const defaultSettings = Object.freeze({
settingsVersion: 3,
enabled: true,
smallEveryRounds: 6, // 3-30
bigEverySmalls: 4, // big summary replaces every Nth small extraction
keepRecentRounds: 12,
wordBudget: '250字以内',
subApiUrl: '',
subApiKey: '',
subApiModel: '',
promptSmall: '', // empty = built-in v0.3 small prompt
promptBig: '', // empty = built-in v0.3 big prompt
prompt: '', // legacy v0.1 single prompt, kept only for migration
modules: { status: true, people: true, infogap: true, suspense: true, debts: true, items: true, timeline: true, resolved: true, forbidden: true},
});

let settingsCache = null;
let extracting = false;
let generating = false;
let interceptorSeen = false;
let spineSyncTriggered = false;
let lastDivergenceNotified = '';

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

function cloneData(value) {
if (value === null || value === undefined) return value;
try {
if (typeof structuredClone === 'function') return structuredClone(value);
} catch (e) { /* fall through */}
return JSON.parse(JSON.stringify(value));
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
// v0.1 -> v0.2 migration: the old default interval (12) becomes 6 unless
// the user had picked something else; a custom v0.1 prompt is dropped
// because its whole-book format no longer matches incremental merging.
// v0.3 adds the items module (default on, filled from defaults above).
if ((stored.settingsVersion || 1) < 2) {
if (merged.smallEveryRounds === 12) merged.smallEveryRounds = 6;
merged.prompt = '';
}
merged.settingsVersion = 3;
merged.smallEveryRounds = clampInt(merged.smallEveryRounds, 3, 30, 6);
merged.bigEverySmalls = clampInt(merged.bigEverySmalls, 2, 20, 4);
merged.keepRecentRounds = clampInt(merged.keepRecentRounds, 0, 100, 12);
for (const key of ['subApiUrl', 'subApiKey', 'subApiModel', 'promptSmall', 'promptBig', 'prompt', 'wordBudget']) {
if (typeof merged[key]!== 'string') merged[key] = '';
}
if (!merged.wordBudget.trim()) merged.wordBudget = defaultSettings.wordBudget;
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

// ---------- book data (chat metadata), v0.3 items model ----------

function emptyBook() {
return {
version: 3,
owner: '', // chatMetadata.integrity of the chat this book belongs to
status: '', // current-status plain text (four lines + tombstones)
items: {}, // id -> {id, mod, text, born, seen, lock?, hist?, awaySince?, where?, back?, trig?}
seq: {}, // prefix letter -> highest number ever assigned (never reused)
cursor: 0, // messages already folded into the book
cursorHash: '', // fingerprint of the last folded message
hashes: [], // fingerprint per folded message index
log: [], // patches {from,to,kind,changes:[{id,before,after,kind}]} for diff/rollback
conflicts: [], // [{id, op, floor}] blocked by a lock or reported via '!'
dead: [], // ids hand-deleted in the editor; rollback must not resurrect
fired: {}, // suspense id -> floor where the radar last fired
smallsSinceBig: 0,
pendingVerify: false, // folded history changed beyond rollback reach
lorebookName: '',
entryUid: null,
updatedAt: 0,
lastExtractAt: 0,
lastChanges: null, // summary of the latest extraction for the Diff panel
};
}

function moduleLines(text) {
return String(text || '').split('\n').map((l) => l.trim()).filter((l) => l && l!== '无');
}

function lineIdOf(line, prefix) {
const m = String(line).match(new RegExp(`^\\[${prefix}(\\d+)\\]`));
return m? Number(m[1]): null;
}

function stripIdPrefix(line, prefix) {
return String(line).replace(new RegExp(`^\\[${prefix}\\d+\\]\\s*`), '').trim();
}

function personNameOf(line) {
const stripped = String(line).replace(/^[+~>!📌-]\s*/, '').replace(/^\[[A-Z]\d+\]\s*/, '');
return stripped.split(/[｜|]/)[0].trim();
}

function itemsOfModule(book, moduleId) {
return Object.values(book.items || {})
.filter((it) => it && it.mod === moduleId)
.sort((a, b) => (a.born || 0) - (b.born || 0));
}

function lockedItems(book) {
return Object.values(book.items || {}).filter((it) => it && it.lock);
}

// Dead anchors: model writes [锚: content]; code registers [锚A#: content]
// (seq.A) so items can reference 锚:A# without recopying the content.
// Identical anchor content reuses its number.
function anchorMapOf(book) {
const map = new Map();
const scan = (text) => {
const re = /\[锚(A\d+)[:：]\s*([^\]]*)\]/g;
let m;
while ((m = re.exec(String(text || '')))!== null) map.set(m[2].trim(), m[1]);
};
scan(book.status);
for (const it of Object.values(book.items || {})) scan(it.text);
return map;
}

function registerAnchors(book, text) {
const map = anchorMapOf(book);
return String(text || '').replace(/\[锚[:：]\s*([^\]]*)\]/g, (whole, content) => {
const key = content.trim();
if (map.has(key)) return `[锚${map.get(key)}: ${key}]`;
book.seq.A = (book.seq.A || 0) + 1;
const id = `A${book.seq.A}`;
map.set(key, id);
return `[锚${id}: ${key}]`;
});
}

function maxSeqInText(text, prefix) {
let max = 0;
const re = new RegExp(`\\[${prefix}(\\d+)\\]`, 'g');
let m;
while ((m = re.exec(String(text || '')))!== null) max = Math.max(max, Number(m[1]));
return max;
}

// Give every line of an ID module a unique [X#] prefix (migration / big
// recompile repair). Existing unique IDs are kept; missing or duplicate
// IDs are assigned past both the text maximum and the book sequence.
function ensureLineIds(lines, prefix, seqFloor = 0) {
let next = Math.max(seqFloor, ...lines.map((l) => lineIdOf(l, prefix) || 0)) + 1;
const seen = new Set();
return lines.map((line) => {
const id = lineIdOf(line, prefix);
if (id!== null &&!seen.has(id)) {
seen.add(id);
return { id: `${prefix}${id}`, text: stripIdPrefix(line, prefix)};
}
const assigned = next;
next += 1;
seen.add(assigned);
return { id: `${prefix}${assigned}`, text: stripIdPrefix(line, prefix)};
});
}

// v0.1/v0.2 modules-text book -> v0.3 items. Nothing is dropped: existing
// IDs are kept, seq is set to each prefix maximum, anchors get numbers.
function migrateModulesToItems(book) {
const modules = (book.modules && typeof book.modules === 'object')? book.modules: {};
const items = {};
const seq = {...(book.seq || {})};
const status = String(modules.status || '').trim();
book.status = status === '无'? '': status;
for (const line of moduleLines(modules.people)) {
const name = personNameOf(line);
if (!name) continue;
items[`P:${name}`] = { id: `P:${name}`, mod: 'people', text: line, born: 0, seen: 0};
}
for (const [moduleId, prefix] of Object.entries(ID_PREFIX)) {
const lines = moduleLines(modules[moduleId]);
for (const { id, text} of ensureLineIds(lines, prefix, seq[prefix] || 0)) {
items[id] = { id, mod: moduleId, text, born: 0, seen: 0};
seq[prefix] = Math.max(seq[prefix] || 0, Number(id.slice(1)));
}
}
book.items = items;
book.seq = seq;
book.status = registerAnchors(book, book.status);
for (const it of Object.values(book.items)) {
it.text = registerAnchors(book, it.text);
if (it.mod === 'suspense') refreshTrig(it);
}
delete book.modules;
return book;
}

function ensureBookShape(book) {
const fresh = emptyBook();
for (const key of Object.keys(fresh)) {
if (book[key] === undefined) book[key] = fresh[key];
}
if (!book.items || typeof book.items!== 'object') book.items = {};
if (!book.seq || typeof book.seq!== 'object') book.seq = {};
for (const key of ['hashes', 'log', 'conflicts', 'dead']) {
if (!Array.isArray(book[key])) book[key] = [];
}
if (!book.fired || typeof book.fired!== 'object') book.fired = {};
if (typeof book.status!== 'string') book.status = '';
if (typeof book.owner!== 'string') book.owner = '';
book.cursor = clampInt(book.cursor, 0, Number.MAX_SAFE_INTEGER, 0);
return book;
}

function getBook(context) {
const meta = context && context.chatMetadata;
if (!meta || typeof meta!== 'object') return null;
if (!meta[BOOK_META_KEY] || typeof meta[BOOK_META_KEY]!== 'object') {
meta[BOOK_META_KEY] = emptyBook();
}
const book = meta[BOOK_META_KEY];
const needsMigration = (book.version || 1) < 3 || (book.modules && typeof book.modules === 'object');
ensureBookShape(book);
if (needsMigration) {
migrateModulesToItems(book);
// Old cursorHash used a truncated fingerprint; hashes start empty and
// the baseline is re-established from the current chat on first check.
book.cursorHash = '';
book.hashes = [];
book.version = 3;
persistBook(context);
}
book.version = 3;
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

function renderItemLine(item) {
// 📌 marks locked lines in every rendering (editor, prompt, injection).
const pin = item.lock? '📌': '';
if (item.mod === 'people') return `${pin}${item.text}`;
return `${pin}[${item.id}] ${item.text}`;
}

function assembleBookText(book, settings) {
const parts = [];
for (const m of MODULES) {
if (settings && settings.modules &&!settings.modules[m.id]) continue;
let body = '';
if (m.id === 'status') {
body = String(book.status || '').trim();
parts.push(`## 当前状态（截至第 ${book.cursor || 0} 楼）\n${body || '无'}`);
continue;
}
body = itemsOfModule(book, m.id).map(renderItemLine).join('\n');
parts.push(`## ${m.label}\n${body || '无'}`);
}
return parts.join('\n\n');
}

function bookHasContent(book) {
if (String(book.status || '').trim()) return true;
return Object.keys(book.items || {}).length > 0;
}

function splitModuleSections(text) {
const labels = MODULES.map((m) => m.label);
const pattern = new RegExp(`^##\\s*(${labels.join('|')})(?:（截至第\\s*\\d+\\s*楼）)?\\s*$`, 'gm');
const hits = [];
let match;
while ((match = pattern.exec(text))!== null) {
hits.push({ label: match[1], start: match.index, bodyStart: match.index + match[0].length});
}
if (!hits.length) return null;
const sections = {};
for (let i = 0; i < hits.length; i++) {
const end = i + 1 < hits.length? hits[i + 1].start: text.length;
const mod = MODULES.find((m) => m.label === hits[i].label);
if (mod) sections[mod.id] = text.slice(hits[i].bodyStart, end);
}
return sections;
}

// Parse a whole-book text (big summary / editor) into a cloned book with
// items. Sections absent from the text keep their previous content;
// disabled modules are never overwritten. Pinned lines keep a _pin flag
// for the editor/big apply step. Returns null when too few headings hit.
// Third argument: minHits number, or an options object {minHits, settings}.
function parseBookText(text, previous, options = 1) {
const opts = typeof options === 'number'? { minHits: options}: (options || {});
const minHits = opts.minHits || 1;
const settings = opts.settings || null;
const sections = splitModuleSections(String(text || ''));
if (!sections || Object.keys(sections).length < minHits) return null;
let book = cloneData(previous);
if (book.modules && typeof book.modules === 'object') {
ensureBookShape(book);
migrateModulesToItems(book);
}
ensureBookShape(book);
book._sectionsPresent = Object.keys(sections);
const floor = book.cursor || 0;
const awayLines = [];

for (const [moduleId, body] of Object.entries(sections)) {
if (settings && settings.modules &&!settings.modules[moduleId]) continue;
const rawLines = moduleLines(body);
if (moduleId === 'status') {
const kept = [];
for (const line of rawLines) {
if (/^(离|归|闻)\s/.test(line)) awayLines.push(line);
else kept.push(line.replace(/^📌/, ''));
}
book.status = kept.join('\n');
continue;
}
// Replace this module's items with the parsed lines.
const oldById = {};
for (const it of itemsOfModule(book, moduleId)) oldById[it.id] = it;
for (const id of Object.keys(oldById)) delete book.items[id];
if (moduleId === 'people') {
for (const raw of rawLines) {
const pin = raw.startsWith('📌');
const line = raw.replace(/^📌/, '').trim();
const name = personNameOf(line);
if (!name) continue;
const id = `P:${name}`;
const old = oldById[id];
book.items[id] = {
...(old? cloneData(old): { born: floor}),
id, mod: 'people', text: line,
seen: old && old.text === line? (old.seen || 0): floor,
};
if (pin) book.items[id]._pin = true;
else delete book.items[id]._pin;
if (old && old.lock) book.items[id].lock = old.lock;
else delete book.items[id].lock;
}
continue;
}
const prefix = ID_PREFIX[moduleId];
const stripped = rawLines.map((raw) => ({
pin: raw.startsWith('📌'),
line: raw.replace(/^📌/, '').trim(),
}));
const withIds = ensureLineIds(stripped.map((s) => s.line), prefix, book.seq[prefix] || 0);
withIds.forEach(({ id, text: lineText}, i) => {
const old = oldById[id];
const item = {
...(old? cloneData(old): { born: floor}),
id, mod: moduleId, text: lineText,
seen: old && old.text === lineText? (old.seen || 0): floor,
};
if (stripped[i].pin) item._pin = true;
else delete item._pin;
if (old && old.lock) item.lock = old.lock;
else delete item.lock;
if (moduleId === 'items' && old) recordItemHist(item, old, floor);
if (moduleId === 'suspense') refreshTrig(item);
book.items[id] = item;
book.seq[prefix] = Math.max(book.seq[prefix] || 0, Number(id.slice(1)));
});
}
book.status = registerAnchors(book, book.status);
for (const it of Object.values(book.items)) it.text = registerAnchors(book, it.text);
for (const line of awayLines) applyAwayLine(book, line, floor, []);
return book;
}

// ---------- people / items column parsing ----------

// Seven columns: 姓名｜别名｜身份｜关系｜好感｜态度｜细节.
// Legacy six columns (no alias) and folded stubs still parse.
function parsePerson(text) {
const cols = String(text || '').split(/[｜|]/).map((c) => c.trim());
const person = { name: cols[0] || '', alias: [], identity: '', relation: '', favor: '', attitude: '', details: ''};
if (cols.length >= 7) {
person.alias = cols[1] && cols[1]!== '无'
? cols[1].split(/[,，、/]/).map((a) => a.trim()).filter(Boolean)
: [];
person.identity = cols[2];
person.relation = cols[3];
person.favor = cols[4];
person.attitude = cols[5];
person.details = cols.slice(6).join('｜');
} else if (cols.length === 6) {
person.identity = cols[1];
person.relation = cols[2];
person.favor = cols[3];
person.attitude = cols[4];
person.details = cols[5];
} else {
person.identity = cols[1] || '';
person.relation = cols[2] || '';
person.details = cols.slice(3).join('｜');
}
return person;
}

function personSpineLine(item) {
const p = parsePerson(item.text);
return [p.name, p.identity, p.relation].filter(Boolean).join('｜');
}

// Five columns: 名称｜持有者｜位置｜状态｜关联. '=' means unchanged on '~'.
function itemColumns(text) {
const cols = String(text || '').split(/[｜|]/).map((c) => c.trim());
while (cols.length < 5) cols.push('');
if (cols.length > 5) cols.splice(4, cols.length - 4, cols.slice(4).join('｜'));
return cols;
}

function mergeItemColumns(oldText, newText) {
const oldCols = itemColumns(oldText);
const newCols = itemColumns(newText);
return newCols.map((c, i) => (c === '=' || c === ''? oldCols[i]: c)).join('｜');
}

function recordItemHist(item, before, floor) {
const oldCols = itemColumns(before.text);
const newCols = itemColumns(item.text);
if (oldCols[1] === newCols[1] && oldCols[2] === newCols[2]) return;
item.hist = [...(before.hist || []), { floor, holder: newCols[1], place: newCols[2]}].slice(-3);
}

// ---------- suspense trigger radar parsing ----------

function trigStringOf(text) {
const m = String(text || '').match(/[｜|]\s*触[:：]\s*([^｜|]*?(?:[|｜][^｜|]*?)*)$/);
if (!m) return '';
// The trigger column runs to end of line; groups are split by | inside it,
// so capture everything after 触: and let parseTrig split it.
const idx = String(text).search(/[｜|]\s*触[:：]/);
return idx >= 0? String(text).slice(idx).replace(/^[｜|]\s*触[:：]\s*/, '').trim(): '';
}

function refreshTrig(item) {
const trig = trigStringOf(item.text);
if (trig) item.trig = trig;
else delete item.trig;
return item;
}

function stripTrig(text) {
const idx = String(text || '').search(/[｜|]\s*触[:：]/);
return (idx >= 0? String(text).slice(0, idx): String(text || '')).trim();
}

const parseTrig = (s) => String(s || '').split(/[|｜]/)
.map((g) => g.split('+').map((w) => w.trim()).filter((w) => w.length >= 2))
.filter((g) => g.length);

const trigHit = (groups, text) => groups.some((g) => g.every((w) => text.includes(w)));

// Words appearing in more than half of the recent messages are too common
// to be a trigger; drop them from their groups.
function filterCommonWords(groups, recentTexts) {
if (!Array.isArray(recentTexts) || recentTexts.length < 8) return groups;
const windowTexts = recentTexts.slice(-20);
return groups
.map((g) => g.filter((w) => {
const n = windowTexts.filter((t) => String(t).includes(w)).length;
return n / windowTexts.length <= 0.5;
}))
.filter((g) => g.length);
}

function pickRadar(items, text, fired, floor, recentTexts) {
const list = Array.isArray(items)? items: Object.values(items || {});
return list
.filter((s) => s && s.mod === 'suspense' && (s.trig || trigStringOf(s.text)))
.filter((s) => {
const groups = filterCommonWords(parseTrig(s.trig || trigStringOf(s.text)), recentTexts);
return groups.length && trigHit(groups, text);
})
.filter((s) => fired[s.id] === undefined || fired[s.id] === floor || floor - fired[s.id] >= RADAR_COOLDOWN)
.sort((a, b) => (a.born || 0) - (b.born || 0))[0] || null;
}

function surfaceWordingOf(book, suspenseText) {
const ref = String(suspenseText || '').match(/\[(I\d+)\]/);
if (!ref) return '';
const gap = book.items[ref[1]];
if (!gap) return '';
const m = gap.text.match(/表面口径[:：]\s*([^｜|]*)/);
return m? m[1].trim(): '';
}

function buildRadarText(book, coreChat, floor) {
const messages = (coreChat || []).map(normalizeMessage).filter((m) => m.mes);
if (!messages.length) return '';
const lastUserIdx = messages.map((m) => m.is_user).lastIndexOf(true);
const parts = [];
if (lastUserIdx > 0) parts.push(messages[lastUserIdx - 1].mes);
if (lastUserIdx >= 0) parts.push(messages[lastUserIdx].mes);
else parts.push(messages[messages.length - 1].mes);
// Common-word window excludes the two messages being matched, so a
// trigger word in the current scene does not count against itself.
const windowEnd = lastUserIdx > 0? lastUserIdx - 1: Math.max(0, lastUserIdx);
const recentTexts = messages.slice(0, windowEnd).slice(-20).map((m) => m.mes);
const hitItem = pickRadar(itemsOfModule(book, 'suspense'), parts.join('\n'), book.fired, floor, recentTexts);
if (!hitItem) return '';
book.fired[hitItem.id] = floor;
const sentence = stripTrig(hitItem.text);
const surface = surfaceWordingOf(book, hitItem.text);
let note = `（给叙述者的备注，不要在正文里提及）当前场景碰到了一个未了的伏笔：「${sentence}」。可以让它自然露一个细节，不必揭开；时机不合适就忽略。`;
if (surface) note += `若被问起，表面口径是：${surface}`;
return note;
}

function normalizeMessage(message) {
if (!message || typeof message!== 'object') return { name: '', mes: '', is_user: false};
const mes = String(message.mes ?? message.content ?? '');
const isUser = Boolean(message.is_user) || message.role === 'user';
return { name: String(message.name || ''), mes, is_user: isUser};
}

// ---------- applyOps: the single mutation path ----------

function pushConflict(book, conflict) {
book.conflicts = (book.conflicts || []).filter((c) => c.id!== conflict.id);
book.conflicts.push(conflict);
return conflict;
}

// ops: {kind:'+'|'~'|'>'|'-'|'!', mod, id?, text?}
// Locked items refuse ~/ > /- and land in book.conflicts (latest per id).
// A '+' whose first 10 chars match a locked line becomes a conflict too.
// Returns {changes:[{id,before,after,kind}], conflicts:[new conflicts]}.
function applyOps(book, ops, floor) {
const changes = [];
const conflicts = [];
const addConflict = (id, op) => {
const conflict = { id, op: cloneData(op), floor};
pushConflict(book, conflict);
conflicts.push(conflict);
};

for (const op of ops || []) {
if (!op ||!op.kind ||!op.mod) continue;

// '!' = model reports a contradiction with a locked line.
if (op.kind === '!') {
addConflict(op.id || '', op);
continue;
}

// Status is plain text, addressed as a pseudo-item for diff/rollback.
if (op.mod === 'status') {
const before = { id: 'STATUS', mod: 'status', text: book.status || ''};
const afterText = String(op.text || '');
if (before.text === afterText) continue;
book.status = afterText;
changes.push({ id: 'STATUS', before, after: { id: 'STATUS', mod: 'status', text: afterText}, kind: op.kind});
continue;
}

let kind = op.kind;
let targetId = op.id || null;

// People are keyed by name; '+' on an existing name is an update.
if (op.mod === 'people' && (kind === '+' || kind === '~')) {
const name = personNameOf(op.text || '');
if (!name) continue;
targetId = `P:${name}`;
if (book.items[targetId]) kind = '~';
else kind = '+';
}
// Same-name item '+' becomes an update instead of a duplicate.
if (op.mod === 'items' && kind === '+') {
const name = itemColumns(op.text)[0];
const existing = itemsOfModule(book, 'items').find((it) => itemColumns(it.text)[0] === name && name);
if (existing) {
kind = '~';
targetId = existing.id;
}
}

if (kind === '+') {
const text = String(op.text || '').trim();
if (!text) continue;
const lockedTwin = lockedItems(book).find((it) => it.mod === op.mod
&& it.text.slice(0, 10) === text.slice(0, 10) && text.slice(0, 10).length >= 4);
if (lockedTwin) {
addConflict(lockedTwin.id, op);
continue;
}
if (['timeline', 'resolved', 'forbidden'].includes(op.mod)
&& itemsOfModule(book, op.mod).some((it) => it.text === text)) continue;
let id;
if (op.mod === 'people') {
id = targetId;
} else {
const prefix = ID_PREFIX[op.mod];
if (!prefix) continue;
book.seq[prefix] = (book.seq[prefix] || 0) + 1;
id = `${prefix}${book.seq[prefix]}`;
}
const item = { id, mod: op.mod, text, born: floor, seen: floor};
if (op.mod === 'suspense') refreshTrig(item);
book.items[id] = item;
changes.push({ id, before: null, after: cloneData(item), kind: '+'});
continue;
}

// ~ > - need an existing target.
const before = targetId? book.items[targetId]: null;
if (!before) continue; // unknown ID: dropped
if ((book.dead || []).includes(before.id)) continue;
if (before.lock) {
addConflict(before.id, {...op, kind, id: before.id});
continue;
}
if (kind === '-') {
delete book.items[before.id];
changes.push({ id: before.id, before: cloneData(before), after: null, kind: '-'});
continue;
}
if (kind === '>') {
// Move into resolved under a fresh X id; the change record keeps the
// old item as `before` so undo/rollback can restore it in place.
book.seq.X = (book.seq.X || 0) + 1;
const newId = `X${book.seq.X}`;
const note = String(op.text || '').trim() || stripTrig(before.text);
const after = { id: newId, mod: 'resolved', text: note, born: before.born || floor, seen: floor};
delete book.items[before.id];
book.items[newId] = after;
changes.push({ id: newId, before: cloneData(before), after: cloneData(after), kind: '>'});
continue;
}
if (kind === '~') {
let text = String(op.text || '').trim();
if (!text) continue;
if (op.mod === 'items') text = mergeItemColumns(before.text, text);
const after = {...cloneData(before), text, seen: floor};
delete after._pin;
if (op.mod === 'items') recordItemHist(after, before, floor);
if (op.mod === 'suspense') refreshTrig(after);
book.items[before.id] = after;
changes.push({ id: before.id, before: cloneData(before), after: cloneData(after), kind: '~'});
continue;
}
}
return { changes, conflicts};
}

function trimLog(book) {
// Keep the last 20 patches; big-summary patches only the latest one.
let keptBig = false;
const kept = [];
const log = book.log || [];
for (let i = log.length - 1; i >= 0; i--) {
const patch = log[i];
if (patch.kind === 'big') {
if (keptBig) continue;
keptBig = true;
}
kept.unshift(patch);
}
book.log = kept.slice(-20);
}

function recordPatch(book, patch) {
if (patch.changes && patch.changes.length) {
book.log.push(patch);
trimLog(book);
}
book.lastChanges = {
kind: patch.kind,
from: patch.from,
to: patch.to,
at: Date.now(),
changes: cloneData(patch.changes || []),
conflictCount: (patch.conflicts || []).length,
};
}

// ---------- away / return / heard (离 / 归 / 闻) ----------

function parseKnows(text) {
const m = String(text || '').match(/[｜|]\s*知[:：]\s*([^｜|]*)$/);
if (!m) return [];
return m[1].split(/[,，、]/).map((n) => n.trim()).filter(Boolean);
}

function stripKnows(text) {
return String(text || '').replace(/[｜|]\s*知[:：][^｜|]*$/, '').trim();
}

function ensurePerson(book, name, floor) {
const id = `P:${name}`;
if (!book.items[id]) {
book.items[id] = { id, mod: 'people', text: name, born: floor, seen: floor};
}
return book.items[id];
}

// Process one 离/归/闻 line. Mutates the people/timeline item and pushes a
// change record (so diff/rollback see it). Returns true if it applied.
function applyAwayLine(book, line, floor, changes) {
const text = String(line || '').trim();
let m = text.match(/^离\s+([^｜|]+?)(?:[｜|]\s*(.*))?$/);
if (m) {
const name = m[1].trim();
if (!name || name === '姓名') return false;
const person = ensurePerson(book, name, floor);
const before = cloneData(person);
person.awaySince = floor;
person.where = (m[2] || '').trim();
delete person.back;
person.seen = floor;
changes.push({ id: person.id, before, after: cloneData(person), kind: '~'});
return true;
}
m = text.match(/^归\s+([^｜|]+?)\s*$/);
if (m) {
const name = m[1].trim();
const person = book.items[`P:${name}`];
if (!person) return false;
const before = cloneData(person);
person.back = { since: person.awaySince ?? floor, at: floor};
delete person.awaySince;
person.seen = floor;
changes.push({ id: person.id, before, after: cloneData(person), kind: '~'});
return true;
}
m = text.match(/^闻\s+([^｜|]+?)[｜|]\s*\[?([A-Z]\d+)\]?\s*$/);
if (m) {
const name = m[1].trim();
const event = book.items[m[2]];
if (!event || event.mod!== 'timeline') return false;
const knows = parseKnows(event.text);
if (knows.includes('全员') || knows.includes(name)) return true;
const before = cloneData(event);
event.text = `${stripKnows(event.text)}｜知:${[...knows, name].join('、')}`;
event.seen = floor;
changes.push({ id: event.id, before, after: cloneData(event), kind: '~'});
return true;
}
return false;
}

// ---------- incremental merge (small extraction) ----------

// Strip a leading operation marker (+ ~ > - !) from an output line.
// Returns null for lines that are not operations (instructions echoed
// back in parentheses, blanks, the placeholder '无').
function parseOpLine(raw) {
const line = String(raw || '').trim();
if (!line || line === '无') return null;
if (line.startsWith('（') || line.startsWith('(')) return null;
const m = line.match(/^([+~>!-])\s*(.*)$/);
if (m && m[2].trim()) return { op: m[1], body: m[2].trim()};
return { op: '', body: line};
}

function parseConflictLine(body) {
// ! ID｜新说法｜第几楼 ; ID may be [I3], I3 or a person name.
const parts = String(body || '').split(/[｜|]/).map((p) => p.trim());
if (!parts.length ||!parts[0]) return null;
const idMatch = parts[0].match(/\[?([A-Z]\d+)\]?/);
const id = idMatch? idMatch[1]: `P:${parts[0]}`;
const floorMatch = parts.length > 2? parts[parts.length - 1].match(/\d+/): null;
return {
kind: '!',
mod: PREFIX_MODULE[id[0]] || 'people',
id,
text: parts.slice(1, floorMatch? -1: undefined).join('｜'),
reportedFloor: floorMatch? Number(floorMatch[0]): null,
};
}

// Merge a small-extraction incremental output into the book in place.
// Returns {changes, conflicts, actions} or null when the output is
// unusable (no headings, or headings but no actionable line and not an
// explicit all-'无' report); on null the book is untouched. Disabled
// modules are skipped entirely so closing a module never clears it.
function mergeIncremental(book, text, settings, floor = 0) {
if (book.modules && typeof book.modules === 'object') {
ensureBookShape(book);
migrateModulesToItems(book);
}
ensureBookShape(book);
const sections = splitModuleSections(String(text || ''));
if (!sections) return null;

// First pass: translate sections into ops without mutating the book.
const ops = [];
const awayLines = [];
let sawNoChange = false;
let statusOp = null;

for (const [moduleId, body] of Object.entries(sections)) {
if (settings && settings.modules &&!settings.modules[moduleId]) continue;
const rawLines = String(body).split('\n');
if (rawLines.some((l) => l.trim() === '无')) sawNoChange = true;

if (moduleId === 'status') {
const base = [];
const appends = [];
for (const raw of rawLines) {
const parsed = parseOpLine(raw);
if (!parsed) continue;
if (/^(离|归|闻)\s/.test(parsed.body)) { awayLines.push(parsed.body); continue;}
if (parsed.op === '!') {
const c = parseConflictLine(parsed.body);
if (c) ops.push(c);
continue;
}
if (parsed.op === '+') appends.push(`+ ${parsed.body}`);
else if (parsed.op === '') base.push(parsed.body);
}
if (base.length || appends.length) {
const oldLines = moduleLines(book.status);
const oldTombstones = oldLines.filter((l) => l.startsWith('+'));
const merged = base.length? [...base]: [...oldLines];
for (const t of [...oldTombstones, ...appends]) {
if (!merged.includes(t)) merged.push(t);
}
statusOp = { kind: '~', mod: 'status', text: merged.join('\n')};
}
continue;
}

for (const raw of rawLines) {
const parsed = parseOpLine(raw);
if (!parsed) continue;
if (parsed.op === '!') {
const c = parseConflictLine(parsed.body);
if (c) ops.push(c);
continue;
}
if (!parsed.op) {
// A bare line in timeline/resolved counts as an addition (old habit).
if (moduleId === 'timeline' || moduleId === 'resolved') {
ops.push({ kind: '+', mod: moduleId, text: parsed.body});
}
continue;
}
if (moduleId === 'people') {
if (parsed.op === '-') {
const name = personNameOf(parsed.body);
if (name && book.items[`P:${name}`]) ops.push({ kind: '-', mod: 'people', id: `P:${name}`});
} else if (parsed.op === '+' || parsed.op === '~') {
ops.push({ kind: parsed.op, mod: 'people', text: parsed.body});
}
continue;
}
const prefix = ID_PREFIX[moduleId];
if (!prefix) continue;
if (parsed.op === '+') {
ops.push({ kind: '+', mod: moduleId, text: stripIdPrefix(parsed.body, prefix)});
continue;
}
// ~ > - : addressed by [ID]; forbidden also accepts the legacy
// "- 角色名：解除对[I3]的禁止" form, timeline/resolved exact text.
const idNum = lineIdOf(parsed.body, prefix);
if (idNum!== null && book.items[`${prefix}${idNum}`]) {
ops.push({
kind: parsed.op,
mod: moduleId,
id: `${prefix}${idNum}`,
text: stripIdPrefix(parsed.body, prefix),
});
continue;
}
if (moduleId === 'forbidden') {
const ref = parsed.body.match(/\[I\d+\]/);
const target = itemsOfModule(book, 'forbidden').find((it) => ref && it.text.includes(ref[0]));
if (target) {
ops.push({ kind: parsed.op === '+'? '+': parsed.op, mod: moduleId, id: target.id, text: parsed.body});
continue;
}
}
if (moduleId === 'timeline' || moduleId === 'resolved') {
const target = itemsOfModule(book, moduleId).find((it) => it.text === parsed.body);
if (target) ops.push({ kind: parsed.op, mod: moduleId, id: target.id, text: parsed.body});
}
}
}

const actions = ops.length + awayLines.length + (statusOp? 1: 0);
if (actions === 0 &&!sawNoChange) return null;

// Second pass: apply. Anchors register as ops land.
const allOps = statusOp? [statusOp,...ops]: ops;
for (const op of allOps) {
if (op.text) op.text = registerAnchors(book, op.text);
}
const { changes, conflicts} = applyOps(book, allOps, floor);
for (const line of awayLines) applyAwayLine(book, line, floor, changes);
return { changes, conflicts, actions};
}

// ---------- whole-book apply: big summary & editor ----------

function diffBooks(before, after) {
const changes = [];
if ((before.status || '')!== (after.status || '')) {
changes.push({
id: 'STATUS',
before: { id: 'STATUS', mod: 'status', text: before.status || ''},
after: { id: 'STATUS', mod: 'status', text: after.status || ''},
kind: '~',
});
}
const ids = new Set([...Object.keys(before.items || {}),...Object.keys(after.items || {})]);
for (const id of ids) {
const b = before.items[id] || null;
const a = after.items[id] || null;
if (JSON.stringify(b) === JSON.stringify(a)) continue;
changes.push({
id,
before: b? cloneData(b): null,
after: a? cloneData(a): null,
kind: !b? '+': !a? '-': '~',
});
}
return changes;
}

// Apply a parsed big-summary book: locked items are restored verbatim
// whatever the model output, locks never come from the model, and the
// sequence never goes backwards. Mutates `book`; returns changes.
function applyBigBook(book, parsed) {
const before = cloneData(book);
const nextItems = {};
for (const [id, item] of Object.entries(parsed.items)) {
const clean = cloneData(item);
delete clean._pin;
const old = book.items[id];
if (old && old.lock) clean.lock = old.lock;
else delete clean.lock;
nextItems[id] = clean;
}
for (const item of lockedItems(book)) {
nextItems[item.id] = cloneData(item); // locked: restored as-is
}
book.items = nextItems;
book.status = parsed.status;
for (const [prefix, value] of Object.entries(parsed.seq || {})) {
book.seq[prefix] = Math.max(book.seq[prefix] || 0, value || 0);
}
return diffBooks(before, book);
}

// Apply editor text: content changes become 'hand' locks, removing 📌
// unlocks, adding 📌 pins, hand-deleted ids go to book.dead, hand-added
// lines lock as 'hand'. Returns changes, or null on unparseable text.
function applyEditorText(book, text, settings) {
const parsed = parseBookText(text, book, { settings});
if (!parsed) return null;
const before = cloneData(book);
const present = new Set(parsed._sectionsPresent || []);
const nextItems = {};
for (const [id, item] of Object.entries(parsed.items)) {
const clean = cloneData(item);
const pin = Boolean(clean._pin);
delete clean._pin;
const old = book.items[id];
const sectionPresent = present.has(clean.mod)
&&!(settings && settings.modules &&!settings.modules[clean.mod]);
if (!old) {
clean.lock = pin? 'pin': 'hand';
} else if (!sectionPresent) {
if (old.lock) clean.lock = old.lock;
else delete clean.lock;
} else if (old.lock &&!pin) {
delete clean.lock; // 📌 removed: unlock (even if also edited)
} else if (clean.text!== old.text) {
clean.lock = 'hand';
} else if (old.lock) {
clean.lock = old.lock;
} else if (pin) {
clean.lock = 'pin';
} else {
delete clean.lock;
}
nextItems[id] = clean;
}
// Hand deletions: old item in a present, enabled section but gone now.
for (const item of Object.values(book.items)) {
if (nextItems[item.id]) continue;
const sectionPresent = present.has(item.mod)
&&!(settings && settings.modules &&!settings.modules[item.mod]);
if (sectionPresent) {
if (!book.dead.includes(item.id)) book.dead.push(item.id);
} else {
nextItems[item.id] = cloneData(item);
}
}
book.items = nextItems;
if (present.has('status') &&!(settings && settings.modules &&!settings.modules.status)) {
book.status = parsed.status;
}
for (const [prefix, value] of Object.entries(parsed.seq || {})) {
book.seq[prefix] = Math.max(book.seq[prefix] || 0, value || 0);
}
return diffBooks(before, book);
}

// ---------- Diff panel actions: undo / adopt / ignore ----------

function undoChange(book, index) {
const summary = book.lastChanges;
if (!summary ||!summary.changes ||!summary.changes[index]) return false;
const change = summary.changes[index];
if (change.undone) return false;
if (change.id === 'STATUS') {
book.status = change.before? change.before.text: '';
} else {
if (change.after && change.after.id!== (change.before && change.before.id)) {
delete book.items[change.after.id];
}
if (change.before) {
const restored = cloneData(change.before);
restored.lock = 'hand';
book.items[restored.id] = restored;
} else if (change.after) {
delete book.items[change.after.id];
}
}
change.undone = true;
return true;
}

function adoptConflict(book, conflictId, floor) {
const idx = (book.conflicts || []).findIndex((c) => c.id === conflictId);
if (idx < 0) return false;
const conflict = book.conflicts[idx];
book.conflicts.splice(idx, 1);
const target = book.items[conflict.id];
const wasPin = target && target.lock === 'pin';
if (target) delete target.lock; // apply past the lock, by user choice
let op = cloneData(conflict.op);
if (op.kind === '!') {
op = { kind: '~', mod: op.mod, id: conflict.id, text: op.text};
if (op.mod === 'people' && target) {
// New说法 for a person may be a fragment; only replace whole lines.
if (!op.text.includes('｜') &&!op.text.includes('|')) return true;
}
} else if (op.kind === '+' && target) {
op = { kind: '~', mod: op.mod, id: conflict.id, text: op.text};
}
applyOps(book, [op], floor);
const after = book.items[conflict.id];
if (after && wasPin) after.lock = 'pin'; // hand lock is released, pin stays
return true;
}

function ignoreConflict(book, conflictId) {
const before = (book.conflicts || []).length;
book.conflicts = (book.conflicts || []).filter((c) => c.id!== conflictId);
return book.conflicts.length!== before;
}

// ---------- layered injection: spine (World Info) + live (cm_live) ----------

function castFromStatus(status) {
const line = String(status || '').split('\n').find((l) => l.trim().startsWith('在场'));
if (!line) return [];
return line.replace(/^[^：:]*[：:]/, '')
.split(/[、,，/]/)
.map((n) => n.trim().replace(/[。；;]$/, ''))
.filter(Boolean);
}

// recent = last 4 coreChat messages. Mentioned twice, speaking, or in the
// cast list (and not away) means full; mentioned once means brief.
function tier(personItem, recent, cast) {
const person = parsePerson(personItem.text);
const names = [person.name,...person.alias].filter((n) => n && n.length >= 2);
const messages = (recent || []).map(normalizeMessage);
const spoke = messages.some((m) => m.name && m.name === person.name);
const n = messages.filter((m) => (m.name && m.name === person.name)
|| names.some((x) => m.mes.includes(x))).length;
if (spoke || n >= 2 || (cast.includes(person.name) &&!personItem.awaySince)) return 'full';
return n === 1? 'brief': 'spine';
}

function mentionCount(personItem, recent) {
const person = parsePerson(personItem.text);
const names = [person.name,...person.alias].filter((n) => n && n.length >= 2);
return (recent || []).map(normalizeMessage)
.filter((m) => (m.name && m.name === person.name) || names.some((x) => m.mes.includes(x))).length;
}

function isLayered(book, settings) {
return interceptorSeen && assembleBookText(book, settings).length > LAYERED_MIN_CHARS;
}

// Spine: what stays in the constant World Info entry when layered.
// People shrink to one line; infogap/forbidden/dead-anchor lines/locked
// items and timeline/debts/suspense/resolved stay whole (leaking or
// forgetting those is worse than the tokens).
function assembleSpineText(book, settings) {
const parts = [];
for (const m of MODULES) {
if (settings && settings.modules &&!settings.modules[m.id]) continue;
if (m.id === 'status') {
parts.push(`## 当前状态（截至第 ${book.cursor || 0} 楼）\n${String(book.status || '').trim() || '无'}`);
continue;
}
let lines;
if (m.id === 'people') {
lines = itemsOfModule(book, 'people').map((it) => (
it.lock || it.text.includes('[锚')? renderItemLine(it): personSpineLine(it)
));
} else if (m.id === 'items') {
lines = itemsOfModule(book, 'items')
.filter((it) => it.lock || /\[锚A\d+[:：]/.test(it.text))
.map(renderItemLine);
} else {
lines = itemsOfModule(book, m.id).map(renderItemLine);
}
parts.push(`## ${m.label}\n${lines.join('\n') || '无'}`);
}
return parts.join('\n\n');
}

function awayDiffText(book, personItem, floor) {
const back = personItem.back;
if (!back) return '';
if (floor - back.at > 8) return '';
if (back.at - back.since < 12) return '';
const name = parsePerson(personItem.text).name;
const events = itemsOfModule(book, 'timeline')
.filter((it) => (it.born || 0) > back.since)
.sort((a, b) => (a.born || 0) - (b.born || 0));
const heard = [];
const unknown = [];
for (const event of events) {
const knows = parseKnows(event.text);
if (knows.includes('全员') || knows.includes(name)) heard.push(event);
else unknown.push(event);
}
if (!heard.length &&!unknown.length) return '';
const lines = [`（记忆备注，不要在正文里提及）${name}离开了一段时间${personItem.where? `（去向：${personItem.where}）`: ''}，刚刚回来。`];
if (heard.length) {
lines.push(`他听说了：${heard.slice(-5).map((e) => stripKnows(e.text)).join('；')}`);
}
if (unknown.length) {
// Prefer the infogap "以为" wording so the model plays the old belief,
// not the hidden truth.
const beliefs = [];
for (const event of unknown.slice(-5)) {
const gap = itemsOfModule(book, 'infogap').find((g) => g.text.includes(`[${event.id}]`)
|| (g.text.includes(name) &&!parseKnows(g.text.replace('知情', '知')).includes(name)));
const m = gap && gap.text.match(/不知情者以为[:：]\s*([^｜|]*)/);
beliefs.push(m? m[1].trim(): stripKnows(event.text));
}
lines.push(`他不知道下列变化，言行仍按离开前的认识，他仍以为：${beliefs.join('；')}`);
}
return lines.join('\n');
}

// Live detail for cm_live (depth 4). When layered: full lines for people
// present, two lines (person + related items) for people mentioned,
// items held by present people or recently named. Away-return diffs are
// included either way. Capped at 1200 chars, brief lines cut first.
function buildLiveText(book, coreChat, settings, floor, layered) {
const messages = (coreChat || []).map(normalizeMessage);
const recent = messages.slice(-4);
const cast = castFromStatus(book.status);
const people = itemsOfModule(book, 'people');

// An away person judged full in the recent messages counts as returned.
let mutated = false;
for (const person of people) {
if (person.awaySince && tier(person, recent, cast) === 'full') {
person.back = { since: person.awaySince, at: floor};
delete person.awaySince;
mutated = true;
}
if (person.back && floor - person.back.at > 8) {
delete person.back;
delete person.where;
mutated = true;
}
}

const diffs = people.map((p) => awayDiffText(book, p, floor)).filter(Boolean);
const sections = [];
if (diffs.length) sections.push(diffs.join('\n\n'));

if (layered) {
const full = [];
const brief = [];
for (const person of people) {
const t = tier(person, recent, cast);
if (t === 'full') full.push(person);
else if (t === 'brief') brief.push(person);
}
full.sort((a, b) => mentionCount(b, recent) - mentionCount(a, recent));
const recentText = messages.slice(-6).map((m) => m.mes).join('\n');
const fullNames = full.map((p) => parsePerson(p.text).name);
const briefNames = brief.map((p) => parsePerson(p.text).name);
const itemLines = itemsOfModule(book, 'items').filter((it) => {
const cols = itemColumns(it.text);
if (fullNames.some((n) => cols[1].includes(n))) return true;
if (cols[0] && cols[0].length >= 2 && recentText.includes(cols[0])) return true;
return false;
}).map(renderItemLine);
const fullLines = full.map(renderItemLine);
if (fullLines.length) sections.push(`在场人物详情：\n${fullLines.join('\n')}`);
if (itemLines.length) sections.push(`相关物品：\n${itemLines.join('\n')}`);
const briefLines = [];
for (const person of brief) {
briefLines.push(renderItemLine(person));
const related = itemsOfModule(book, 'items')
.filter((it) => itemColumns(it.text)[1].includes(parsePerson(person.text).name))
.map(renderItemLine);
briefLines.push(...related);
}
void briefNames;
if (briefLines.length) sections.push({ brief: `被提及的人物：\n${briefLines.join('\n')}`});
}

const render = (withBrief) => sections
.map((s) => (typeof s === 'string'? s: (withBrief? s.brief: '')))
.filter(Boolean)
.join('\n\n');
let text = render(true);
if (text.length > LIVE_MAX_CHARS) text = render(false);
if (text.length > LIVE_MAX_CHARS) text = `${text.slice(0, LIVE_MAX_CHARS)}…`;
return { text, mutated};
}

// ---------- chat helpers, fingerprints, rollback ----------

function getChat(context) {
return context && Array.isArray(context.chat)? context.chat: [];
}

// Full-message fingerprint (v0.2 only hashed the first 200 chars).
function messageFingerprint(message) {
if (!message) return '';
const raw = `${message.name || ''}|${message.send_date || ''}|${String(message.mes || '')}`;
let h1 = 0;
let h2 = 5381;
for (let i = 0; i < raw.length; i++) {
const c = raw.charCodeAt(i);
h1 = ((h1 << 5) - h1 + c) | 0;
h2 = ((h2 * 33) ^ c) | 0;
}
return `${h1}.${h2}`;
}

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

function firstDivergence(book, chat) {
const hashes = book.hashes || [];
for (let i = 0; i < hashes.length; i++) {
if (!chat[i] || messageFingerprint(chat[i])!== hashes[i]) return i;
}
return -1;
}

// True only when folded (already extracted) history no longer matches.
// Swiping/editing the newest, unextracted floor never trips this.
function foldedRegionChanged(context, book) {
const chat = getChat(context);
if (book.cursor <= 0) return false;
if (chat.length < book.cursor) return true;
if (book.hashes && book.hashes.length) return firstDivergence(book, chat)!== -1;
if (!book.cursorHash) return false;
return messageFingerprint(chat[book.cursor - 1])!== book.cursorHash;
}

function revertPatch(book, patch) {
for (const change of [...(patch.changes || [])].reverse()) {
if (change.id === 'STATUS') {
book.status = change.before? change.before.text: '';
continue;
}
const currentId = change.after? change.after.id: change.id;
const current = book.items[currentId];
if (current && current.lock) continue; // user-locked: never rolled back
if (change.before && (book.dead || []).includes(change.before.id)) continue; // no resurrection
if (change.after && change.before && change.after.id!== change.before.id) {
delete book.items[change.after.id];
}
if (change.before) book.items[change.before.id] = cloneData(change.before);
else delete book.items[currentId];
}
}

// Roll the book back to `floor` by reverting patches. Returns false when
// the retained log does not reach that far (caller falls back to
// pendingVerify). Locked and hand-deleted items are skipped.
function rollbackTo(book, floor) {
while (book.log.length && book.log[book.log.length - 1].to > floor) {
const patch = book.log.pop();
revertPatch(book, patch);
book.cursor = patch.from;
}
if (book.cursor > floor &&!book.log.length) {
// No patch covers the gap; cursor stays so the caller can warn.
}
book.hashes = (book.hashes || []).slice(0, Math.min(book.hashes.length, book.cursor));
for (const [id, firedFloor] of Object.entries(book.fired || {})) {
if (firedFloor > floor) delete book.fired[id];
}
book.conflicts = (book.conflicts || []).filter((c) => (c.floor || 0) <= book.cursor);
return book.cursor <= floor;
}

function refreshHashes(book, chat) {
book.hashes = [];
for (let i = 0; i < book.cursor && i < chat.length; i++) {
book.hashes.push(messageFingerprint(chat[i]));
}
book.cursorHash = book.cursor > 0 && chat[book.cursor - 1]
? messageFingerprint(chat[book.cursor - 1])
: '';
}

// History check run at interceptor start, extraction start and chat
// change. Shorter chat auto-rolls-back; same-length edits inside the
// folded region ask (confirm) between rollback+re-extract and ignoring
// (baseline updated). Returns 'ok'|'rolled'|'pending'|'ignored'.
function checkHistory(context, book, { allowConfirm = true} = {}) {
const chat = getChat(context);
if (book.cursor <= 0) return 'ok';
if (!book.hashes.length && book.cursor <= chat.length) {
// Migrated book without a baseline: establish one from current chat.
refreshHashes(book, chat);
return 'ok';
}
if (chat.length < book.cursor) {
if (rollbackTo(book, chat.length)) {
refreshHashes(book, chat);
book.pendingVerify = true;
persistBook(context);
toast('info', '聊天变短，记忆册已回滚到当前长度，下次提炼重新补齐。');
return 'rolled';
}
book.pendingVerify = true;
persistBook(context);
const shortKey = `short:${book.cursor}:${chat.length}`;
if (lastDivergenceNotified!== shortKey) {
lastDivergenceNotified = shortKey;
toast('warning', '聊天变短但回滚记录不够，记忆册带着后续记忆，建议手动大总结。');
}
return 'pending';
}
const divergence = firstDivergence(book, chat);
if (divergence < 0 || divergence >= book.cursor) return 'ok';
const key = `${divergence}:${book.hashes[divergence]}`;
let rollback = false;
const confirmFn = typeof window!== 'undefined' && typeof window.confirm === 'function'
? window.confirm.bind(window)
: (typeof globalThis.confirm === 'function'? globalThis.confirm: null);
if (allowConfirm && confirmFn) {
rollback = confirmFn(`已提炼的第 ${divergence + 1} 楼被改过。确定 = 回滚记忆册并重新提炼；取消 = 忽略这次改动，册子保持原样。`);
} else {
if (lastDivergenceNotified!== key) {
lastDivergenceNotified = key;
toast('warning', '已提炼历史被改过，下次提炼会核销修正。');
}
book.pendingVerify = true;
persistBook(context);
return 'pending';
}
if (rollback) {
if (rollbackTo(book, divergence)) {
refreshHashes(book, chat);
book.pendingVerify = true;
persistBook(context);
return 'rolled';
}
book.pendingVerify = true;
persistBook(context);
toast('warning', '回滚记录不够远，已标记待核销，下次提炼修正。');
return 'pending';
}
// Ignore: accept the edited history as the new baseline.
refreshHashes(book, chat);
persistBook(context);
return 'ignored';
}

// markHistoryDirty only flags edits inside the folded region.
function historyDirty(context, book) {
return foldedRegionChanged(context, book);
}

// ---------- branch isolation ----------

function branchDecision(book, integrity, metaWorldInfo) {
if (!integrity) return { action: 'none', unbind: false};
if (!book.owner) return { action: 'claim', unbind: false};
if (book.owner === integrity) return { action: 'same', unbind: false};
const unbind = Boolean(metaWorldInfo) && metaWorldInfo === book.lorebookName
&& String(book.lorebookName || '').startsWith('记忆册-');
return { action: 'branch', unbind};
}

// On CHAT_CHANGED: claim ownership, or isolate a copied book (branch)
// so the two chats stop sharing memory and the injection entry.
function handleBranchIsolation(context) {
const meta = context && context.chatMetadata;
if (!meta || typeof meta!== 'object') return null;
let book = getBook(context);
if (!book) return null;
const integrity = typeof meta.integrity === 'string'? meta.integrity: '';
const decision = branchDecision(book, integrity, meta.world_info);
if (decision.action === 'claim') {
book.owner = integrity;
persistBook(context);
return { book, branched: false, unbound: false, rolledBack: false};
}
if (decision.action!== 'branch') {
return { book, branched: false, unbound: false, rolledBack: false};
}
const clone = cloneData(book);
clone.owner = integrity;
let unbound = false;
if (decision.unbind) {
delete meta.world_info;
clone.lorebookName = '';
clone.entryUid = null;
unbound = true;
}
meta[BOOK_META_KEY] = clone;
book = clone;
const chat = getChat(context);
let rolledBack = false;
if (book.cursor > chat.length) {
rolledBack = rollbackTo(book, chat.length);
if (rolledBack) {
refreshHashes(book, chat);
book.pendingVerify = true;
} else {
toast('warning', '分支带着分叉点之后的记忆，建议手动大总结一次。');
}
}
persistBook(context);
return { book, branched: true, unbound, rolledBack};
}

function chatIdentityOf(context) {
const meta = (context && context.chatMetadata) || {};
let chatId = '';
try {
chatId = typeof context.getCurrentChatId === 'function'? String(context.getCurrentChatId() || ''): '';
} catch (e) { /* noop */}
return `${meta.integrity || ''}|${chatId}`;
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
// Layered books mirror the spine; the rest rides cm_live per generation.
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

const body = isLayered(book, settings)
? assembleSpineText(book, settings)
: assembleBookText(book, settings);
const content = bookHasContent(book)? `${INJECT_PREAMBLE}\n\n${body}`: '';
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

function buildPrompt(settings, book, transcript, mode, pendingVerify, currentTurn) {
const template = mode === 'big'
? (settings.promptBig.trim()? settings.promptBig: DEFAULT_BIG_PROMPT)
: (settings.promptSmall.trim()? settings.promptSmall: DEFAULT_SMALL_PROMPT);
let modeNote = mode === 'big'? '大总结重编': '正常增量';
if (pendingVerify) {
modeNote += '；注意：部分历史改过。只修改新剧情明确推翻的条目，其余保留。';
}
const filled = template
.replaceAll('{{currentTurn}}', String(currentTurn))
.replaceAll('{{wordBudget}}', settings.wordBudget)
.replaceAll('{{modeNote}}', modeNote)
.replaceAll('{{book}}', assembleBookText(book, settings))
.replaceAll('{{transcript}}', transcript || '（无新剧情，仅整理旧册子）');
// Parser-critical format rules always ride at the end, custom prompt or not.
return filled + FORMAT_APPENDIX;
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

let book = getBook(context);
if (!book) return false;
checkHistory(context, book);
book = getBook(context);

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

const identityAtStart = chatIdentityOf(context);
const bookRefAtStart = book;
const cursorAtStart = book.cursor;
extracting = true;
refreshPanelStatus();
try {
const currentTurn = Math.floor(chat.length / 2);
const promptText = buildPrompt(settings, book, transcript, mode, book.pendingVerify, currentTurn);
const result = await generateSummaryText(context, settings, promptText);

// Async guard: if the chat changed under us, drop the result whole —
// cursor untouched, nothing applied to the wrong book.
const contextNow = getContextSafe();
if (!contextNow || chatIdentityOf(contextNow)!== identityAtStart
||!contextNow.chatMetadata || contextNow.chatMetadata[BOOK_META_KEY]!== bookRefAtStart) {
toast('warning', '提炼期间切换了聊天，本次结果未应用，游标未动。');
return false;
}
// Re-read the current book so hand edits made during generation (now
// hand-locked) are merged against, not overwritten.
book = getBook(contextNow);
const chatNow = getChat(contextNow);
let changes;
let conflicts = [];
if (mode === 'big') {
const parsed = parseBookText(String(result || ''), book, { minHits: 5, settings});
if (!parsed) throw new Error('模型输出格式不对，册子未更新、游标未推进');
changes = applyBigBook(book, parsed);
} else {
const merged = mergeIncremental(book, String(result || ''), settings, target);
if (!merged) throw new Error('模型输出格式不对，册子未更新、游标未推进');
changes = merged.changes;
conflicts = merged.conflicts;
}
recordPatch(book, { from: cursorAtStart, to: target, kind: mode, changes, conflicts});
book.cursor = target;
refreshHashes(book, chatNow);
book.pendingVerify = false;
book.smallsSinceBig = mode === 'big' ? 0 : Math.min(settings.bigEverySmalls, (book.smallsSinceBig || 0) + 1);
book.updatedAt = Date.now();
book.lastExtractAt = Date.now();
persistBook(contextNow);
await syncLorebookEntry(contextNow, book, settings);
const conflictNote = conflicts.length? `，${conflicts.length} 条与锁定行冲突待处理`: '';
toast('success', `${mode === 'big'? '大总结': '小提炼'}完成，记忆册已更新${conflictNote}`);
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
refreshDiff();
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
if (historyDirty(context, book) &&!book.pendingVerify) {
book.pendingVerify = true;
persistBook(context);
}
const eligible = eligibleCount(context, settings);
const pendingRounds = Math.floor((eligible - book.cursor) / 2);
if (pendingRounds <= 0) return;
if (pendingRounds >= settings.smallEveryRounds) {
// Aligned counting: the Nth extraction is a big summary instead of
// a small one (default 4 x 6 = ~24 rounds), then the count resets.
if ((book.smallsSinceBig || 0) >= settings.bigEverySmalls - 1) {
await runExtraction('big');
} else {
await runExtraction('small');
}
}
}

// ---------- generate interceptor: cm_live + cm_radar ----------

// Registered in manifest.json as "generate_interceptor". Runs before
// World Info scanning / in-chat injection (extensions.js
// runGenerationInterceptors). Never throws: a memory hiccup must not
// break generation.
function chiMemoryIntercept(coreChat, contextSize, abort, type) {
try {
const context = getContextSafe();
if (!context || typeof context.setExtensionPrompt!== 'function') return;
const setPrompt = (key, value, depth) => {
try { context.setExtensionPrompt(key, value, 1, depth, false, 0);} catch (e) { warn('setExtensionPrompt failed:', e);}
};
setPrompt('cm_live', '', 4);
setPrompt('cm_radar', '', 1);
if (type === 'quiet') return;
const settings = getSettings();
if (!settings.enabled) return;
const book = getBook(context);
if (!book) return;
const firstIntercept = !interceptorSeen;
interceptorSeen = true;
const chat = getChat(context);
const floor = chat.length || (coreChat || []).length;
const historyResult = checkHistory(context, book);
const layered = isLayered(book, settings);
if (historyResult === 'rolled') {
syncLorebookEntry(context, book, settings).catch((e) => warn('rollback sync failed:', e));
}
if (layered && (firstIntercept ||!spineSyncTriggered)) {
// First layered generation: shrink the World Info entry to the spine.
spineSyncTriggered = true;
syncLorebookEntry(context, book, settings).catch((e) => warn('spine sync failed:', e));
}
const live = buildLiveText(book, coreChat || [], settings, floor, layered);
if (live.text) setPrompt('cm_live', live.text, 4);
const radar = buildRadarText(book, coreChat || [], floor);
if (radar) setPrompt('cm_radar', radar, 1);
if (live.mutated || radar) persistBook(context);
} catch (e) {
warn('interceptor failed (generation continues):', e);
}
}

if (typeof globalThis!== 'undefined') {
globalThis.chiMemoryIntercept = chiMemoryIntercept;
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
<label for="cm_small_every">小提炼间隔（轮，3-30）</label>
<input id="cm_small_every" type="number" min="3" max="30" step="1" class="text_pole" />
</div>
<div class="cm-row">
<label for="cm_big_every">大总结：每 N 次小提炼（第 N 次改为大总结）</label>
<input id="cm_big_every" type="number" min="2" max="20" step="1" class="text_pole" />
</div>
<div class="cm-row">
<label for="cm_keep_recent">保留最近原文（轮，不提炼）</label>
<input id="cm_keep_recent" type="number" min="0" max="100" step="1" class="text_pole" />
</div>
<div class="cm-row">
<label for="cm_word_budget">小提炼新增字数目标</label>
<input id="cm_word_budget" type="text" class="text_pole" autocomplete="off" />
</div>
<div>册子模块（关掉的模块不注入、提炼时不更新，内容保留不清空）</div>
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
<summary>小提炼提示词（留空用内置 v0.3 版）</summary>
<div class="cm-hint">占位符：{{currentTurn}} 当前轮次、{{wordBudget}} 字数目标、{{modeNote}} 模式、{{book}} 旧册子、{{transcript}} 新剧情。输出须为增量格式（模块标题 + 行首 +/~/&gt;/-/!）。格式硬规则由代码自动追加在末尾，自定义也不会丢。</div>
<textarea id="cm_prompt_small" rows="10" class="text_pole"></textarea>
</details>
<details>
<summary>大总结提示词（留空用内置 v0.3 版）</summary>
<div class="cm-hint">占位符：{{currentTurn}}、{{modeNote}}、{{book}}。输出须为九模块完整册子。格式硬规则由代码自动追加在末尾。</div>
<textarea id="cm_prompt_big" rows="10" class="text_pole"></textarea>
</details>
<div class="cm-buttons">
<button type="button" id="cm_run_small" class="menu_button">现在小提炼</button>
<button type="button" id="cm_run_big" class="menu_button">现在大总结</button>
</div>
<div id="cm_status" class="cm-status"></div>
<details open>
<summary>上次变更与冲突（可撤销 / 采纳）</summary>
<div id="cm_diff" class="cm-diff"></div>
</details>
<details open>
<summary>当前聊天记忆册（可直接改，保存后立即生效；行首📌=锁定，删掉📌解锁，手改行自动锁定）</summary>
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
set('cm_word_budget', 'value', settings.wordBudget);
set('cm_prompt_small', 'value', settings.promptSmall);
set('cm_prompt_big', 'value', settings.promptBig);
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
const lockCount = lockedItems(book).length;
const lines = [
`聊天共 ${chat.length} 条消息（约 ${Math.floor(chat.length / 2)} 轮），已提炼到第 ${book.cursor} 条，保留最近 ${settings.keepRecentRounds} 轮原文，待提炼约 ${pendingRounds} 轮（满 ${settings.smallEveryRounds} 轮自动提炼）。`,
`已完成 ${book.smallsSinceBig || 0}/${settings.bigEverySmalls} 次小提炼，下一次${(book.smallsSinceBig || 0) >= settings.bigEverySmalls - 1 ? '是大总结' : '是小提炼'}。`,
book.lorebookName? `注入世界书：${book.lorebookName}${isLayered(book, settings)? '（分层注入中：书脊在世界书，详情随场景注入）': ''}`: '注入世界书：尚未创建（首次提炼或保存册子时创建）',
`锁定条目 ${lockCount} 条${lockCount > 15? '，偏多，册子可能变僵，建议清理一些📌': ''}。`,
];
if (book.pendingVerify) lines.push('已提炼历史被改动过，下次提炼会核销修正。');
if (book.conflicts && book.conflicts.length) lines.push(`有 ${book.conflicts.length} 条与锁定行冲突，在下方处理。`);
if (extracting) lines.push('正在提炼中…');
if (book.lastExtractAt) lines.push(`上次提炼：${new Date(book.lastExtractAt).toLocaleString()}`);
el.textContent = lines.join(' ');
}

function changeLineText(item) {
if (!item) return '（无）';
if (item.id === 'STATUS') return item.text.split('\n').join(' / ');
return renderItemLine(item);
}

function refreshDiff() {
const el = panelEl('cm_diff');
if (!el) return;
const context = getContextSafe();
if (!context ||!getChat(context).length) {
el.textContent = '当前没有打开的聊天。';
return;
}
const book = getBook(context);
const summary = book.lastChanges;
const parts = [];
if (summary && summary.changes && summary.changes.length) {
const counts = { '+': 0, '~': 0, '>': 0, '-': 0};
for (const c of summary.changes) {
if (counts[c.kind]!== undefined) counts[c.kind] += 1;
}
parts.push(`<div>上次${summary.kind === 'big'? '大总结': '小提炼'}：+${counts['+']} ~${counts['~']} &gt;${counts['>']} -${counts['-']}，冲突 ${summary.conflictCount || 0}</div>`);
summary.changes.forEach((change, index) => {
parts.push(`<div class="cm-diff-row">
<div class="cm-diff-before">改前：${escapeHtml(changeLineText(change.before))}</div>
<div class="cm-diff-after">改后：${escapeHtml(changeLineText(change.after))}</div>
${change.undone? '<span>已撤销</span>': `<button type="button" class="menu_button" data-cm-undo="${index}">撤销这一条</button>`}
</div>`);
});
} else {
parts.push('<div>还没有提炼变更记录。</div>');
}
if (book.conflicts && book.conflicts.length) {
parts.push('<div><b>与锁定行的冲突</b></div>');
for (const conflict of book.conflicts) {
const current = book.items[conflict.id];
parts.push(`<div class="cm-diff-row">
<div class="cm-diff-before">锁定版：${escapeHtml(current? renderItemLine(current): conflict.id)}</div>
<div class="cm-diff-after">新说法：${escapeHtml(conflict.op.text || '')}</div>
<button type="button" class="menu_button" data-cm-adopt="${escapeHtml(conflict.id)}">采纳新说法</button>
<button type="button" class="menu_button" data-cm-ignore="${escapeHtml(conflict.id)}">忽略</button>
</div>`);
}
}
el.innerHTML = parts.join('');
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
const changes = applyEditorText(book, editor.value, getSettings());
if (!changes) {
toast('error', '册子格式不对：需要保留模块标题');
return;
}
book.updatedAt = Date.now();
persistBook(context);
try {
await syncLorebookEntry(context, book, getSettings());
toast('success', '册子已保存并同步注入（手改行已锁定）');
} catch (e) {
warn('sync lorebook after manual edit failed:', e);
toast('error', `册子已存入元数据，但同步世界书失败：${e && e.message? e.message: e}`);
}
refreshPanelStatus();
refreshDiff();
refreshBookEditor();
}

function updateSetting(key, value) {
const settings = getSettings();
settings[key] = value;
saveSettings();
refreshPanelStatus();
}

async function afterPanelBookChange() {
const context = getContextSafe();
if (!context ||!getChat(context).length) return;
persistBook(context);
try {
await syncLorebookEntry(context, getBook(context), getSettings());
} catch (e) { warn('sync after panel change failed:', e);}
refreshPanelStatus();
refreshDiff();
refreshBookEditor();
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
on('cm_small_every', 'change', (e) => { updateSetting('smallEveryRounds', clampInt(e.target.value, 3, 30, 6)); syncPanelFromSettings();});
on('cm_big_every', 'change', (e) => { updateSetting('bigEverySmalls', clampInt(e.target.value, 2, 20, 4)); syncPanelFromSettings();});
on('cm_keep_recent', 'change', (e) => { updateSetting('keepRecentRounds', clampInt(e.target.value, 0, 100, 12)); syncPanelFromSettings();});
on('cm_sub_url', 'change', (e) => updateSetting('subApiUrl', e.target.value.trim()));
on('cm_sub_key', 'change', (e) => updateSetting('subApiKey', e.target.value.trim()));
on('cm_sub_model', 'change', (e) => updateSetting('subApiModel', e.target.value.trim()));
on('cm_word_budget', 'change', (e) => { updateSetting('wordBudget', e.target.value.trim() || defaultSettings.wordBudget); syncPanelFromSettings();});
on('cm_prompt_small', 'change', (e) => updateSetting('promptSmall', e.target.value));
on('cm_prompt_big', 'change', (e) => updateSetting('promptBig', e.target.value));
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
on('cm_reload_book', 'click', () => { refreshBookEditor(); refreshPanelStatus(); refreshDiff();});
panel.addEventListener('click', async (e) => {
const undo = e.target.closest && e.target.closest('[data-cm-undo]');
const adopt = e.target.closest && e.target.closest('[data-cm-adopt]');
const ignore = e.target.closest && e.target.closest('[data-cm-ignore]');
if (!undo &&!adopt &&!ignore) return;
const context = getContextSafe();
if (!context) return;
const book = getBook(context);
if (undo) undoChange(book, Number(undo.getAttribute('data-cm-undo')));
else if (adopt) adoptConflict(book, adopt.getAttribute('data-cm-adopt'), getChat(context).length);
else if (ignore) ignoreConflict(book, ignore.getAttribute('data-cm-ignore'));
await afterPanelBookChange();
});
}

function injectSettingsPanel() {
if (document.getElementById(PANEL_ID)) {
syncPanelFromSettings();
refreshPanelStatus();
refreshBookEditor();
refreshDiff();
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
refreshDiff();
return true;
}

// ---------- events & init ----------

function markHistoryDirty() {
try {
const context = getContextSafe();
if (!context) return;
const book = getBook(context);
// Only edits inside the folded region flag verification; swiping or
// editing the newest unextracted floor is normal play, not damage.
if (book && historyDirty(context, book)) {
book.pendingVerify = true;
persistBook(context);
refreshPanelStatus();
}
} catch (e) { warn('markHistoryDirty failed:', e);}
}

async function onChatChanged() {
try {
const context = getContextSafe();
if (!context) return;
const result = handleBranchIsolation(context);
if (result && result.book) {
checkHistory(context, result.book);
}
refreshPanelStatus();
refreshBookEditor();
refreshDiff();
if (context && getChat(context).length) {
// Whether or not this was a branch, the injection entry must match
// this chat's book (switching back used to leave the other book live).
await syncLorebookEntry(context, getBook(context), getSettings());
}
} catch (e) {
warn('chat changed handling failed:', e);
}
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
on(types.CHAT_CHANGED, () => { onChatChanged().catch((e) => warn('onChatChanged failed:', e));});
on(types.APP_READY, () => {
injectSettingsPanel();
refreshPanelStatus();
refreshBookEditor();
refreshDiff();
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
