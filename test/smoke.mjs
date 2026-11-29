/**
 * 冒烟测试：在 Node 里用最小 mock 跑一遍 client 入口。
 * 目的不是“证明能出声”，而是把接线错误（宿主 API 拼错、字段读错、状态机走不通）
 * 在装进 Folia 之前就暴露出来。
 *
 *   node test/smoke.mjs
 */

import assert from 'node:assert/strict';

/* ───────────── 宿主 mock ───────────── */

const calls = [];
const handlers = new Map();
let playback = { song: null, state: 'playing', position: 12.5, duration: 210, liked: false, canLike: true };
let deckList = [];
let snapshotDuration = 210;
let loadHandler = null; // 需要模拟慢载入/竞态时替换
const audioContexts = [];

const wait = ms => new Promise(r => setTimeout(r, ms));

class MockAudioContext {
    constructor() {
        this.state = 'running';
        audioContexts.push(this);
    }
    suspend() {
        this.state = 'suspended';
        return Promise.resolve();
    }
    resume() {
        this.state = 'running';
        return Promise.resolve();
    }
}

const makeDeck = (url, opts = {}) => ({
    currentSrc: url,
    src: url,
    muted: opts.muted === true,
    volume: 1,
    paused: opts.paused === true,
    currentTime: opts.t ?? 0,
    duration: opts.dur ?? 0,
    readyState: opts.readyState ?? 4,
    getAttribute: () => url,
    pause() {
        this.paused = true;
    },
    play() {
        this.paused = false;
        return Promise.resolve();
    },
    dispatchEvent: () => true,
});

/** 只放一个 deck（大多数步骤用） */
const setDeck = (url, opts) => {
    deckList = url ? [makeDeck(url, opts)] : [];
};
/** 模拟 Folia 换曲时的两个 deck：退下来的旧 deck + 正在起播的新 deck */
const setDecks = list => {
    deckList = list.map(d => makeDeck(d.url, d));
};

let lastTrackKey = null;
let snapshotOverride = null;
let defaultPos = 5;

const hifi = {
    async load(request) {
        calls.push(['hifi.load', request]);
        lastTrackKey = request.trackKey;
        if (loadHandler) return loadHandler(request);
        return { ok: true };
    },
    async configure(config) {
        calls.push(['hifi.configure', config]);
    },
    async stop() {
        calls.push(['hifi.stop']);
    },
    async play() {
        calls.push(['hifi.play']);
    },
    async pause() {
        calls.push(['hifi.pause']);
    },
    async seek(seconds) {
        calls.push(['hifi.seek', seconds]);
    },
    async getSnapshot() {
        if (snapshotOverride) return snapshotOverride();
        return {
            volume: 88,
            trackKey: lastTrackKey,
            processRunning: true,
            status: 'playing',
            paused: false,
            positionSec: (defaultPos += 0.5),
            audioDevice: 'auto',
            exclusive: false,
            durationSec: snapshotDuration,
        };
    },
    async getRuntimeStatus() {
        return { available: true, version: '0.42.0', path: 'C:/mpv/mpv.exe' };
    },
    async listDevices() {
        return [{ name: 'wasapi/{0.0.0.00000000}.{dac}', description: 'USB DAC' }];
    },
    onState(cb) {
        handlers.set('hifi.state', cb);
        return () => handlers.delete('hifi.state');
    },
    onClock(cb) {
        handlers.set('hifi.clock', cb);
        return () => handlers.delete('hifi.clock');
    },
    onError(cb) {
        handlers.set('hifi.error', cb);
        return () => handlers.delete('hifi.error');
    },
};

/* 模拟 Folia 的「信号链路」弹窗：标题 + 脚注，插件应往里补一块说明 */
const makeEl = (tag = 'div') => ({
    tag,
    style: { cssText: '' },
    children: [],
    childElementCount: 0,
    textContent: '',
    parentElement: null,
    setAttribute(k, v) {
        this[k] = v;
    },
    append(...nodes) {
        this.children.push(...nodes);
        this.childElementCount = this.children.length;
    },
    replaceChildren(...nodes) {
        this.children = [...nodes];
        this.childElementCount = nodes.length;
    },
    remove() {
        const parent = this.parentElement;
        if (!parent) return;
        const i = parent.children.indexOf(this);
        if (i >= 0) parent.children.splice(i, 1);
    },
});

const signalNote = makeEl();
signalNote.textContent = '只反映 Folia 自己的转码，看不到服务器端转码和设备实际格式。';
const signalTitle = makeEl();
signalTitle.textContent = '信号链路';
const signalContent = makeEl();
signalContent.children = [signalTitle, signalNote];
signalContent.childElementCount = 2;
signalContent.textContent = `信号链路 Legend ${signalNote.textContent}`;
signalTitle.parentElement = signalContent;
signalNote.parentElement = signalContent;

globalThis.window = { AudioContext: MockAudioContext, electron: { hifi } };
globalThis.Event = class Event {
    constructor(type) {
        this.type = type;
    }
};
const docHandlers = new Map();
globalThis.document = {
    body: {
        contains: () => true,
        querySelectorAll: sel => (String(sel).includes('div') ? [signalTitle] : []),
    },
    querySelectorAll(selector) {
        if (selector === 'audio[data-playback-deck]') return deckList.slice();
        if (selector === 'div') return [signalTitle];
        return [];
    },
    addEventListener(type, cb) {
        if (!docHandlers.has(type)) docHandlers.set(type, []);
        docHandlers.get(type).push(cb);
    },
    removeEventListener(type, cb) {
        const list = docHandlers.get(type) || [];
        const i = list.indexOf(cb);
        if (i >= 0) list.splice(i, 1);
    },
    createElement: () => makeEl(),
};

const defaults = {
    enabled: true,
    yieldMode: 'muted',
    exclusive: true,
    device: '',
    softwareVolume: false,
    driftToleranceMs: 400,
    domainFilter: '',
    signalOverlay: true,
};
let settingValues = { ...defaults };

const settingsAccess = {
    get: () => ({ ...settingValues }),
    set(patch) {
        settingValues = { ...settingValues, ...patch };
        handlers.get('settings.change')?.();
    },
    reset() {},
    onChange(cb) {
        handlers.set('settings.change', cb);
        return () => handlers.delete('settings.change');
    },
    schema: [],
};

const registered = { commands: [], panelTabs: [], sections: [] };

const folium = {
    modId: 'online-dac-bridge',
    host: { folium: { major: 1, minor: 6 }, folia: '0.8.2' },
    env: { context: 'main' },
    log: {
        info: () => {},
        warn: (m, d) => calls.push(['log.warn', m, d]),
        error: (m, d) => calls.push(['log.error', m, d]),
    },
    registries: {
        settingsSections: {
            register(def) {
                registered.sections.push(def);
                return { id: `online-dac-bridge:${def.id}`, settings: settingsAccess, unregister() {} };
            },
        },
        commands: {
            register(def) {
                registered.commands.push(def);
                return { id: `online-dac-bridge:${def.id}`, unregister() {} };
            },
        },
        playerPanelTabs: {
            register(def) {
                registered.panelTabs.push(def);
                return { id: `online-dac-bridge:${def.id}`, unregister() {} };
            },
        },
    },
    events: {
        on(type, cb) {
            handlers.set(`event.${type}`, cb);
            return () => handlers.delete(`event.${type}`);
        },
    },
    playback: {
        getState: () => ({ ...playback }),
        getVolume: () => 0.8,
        seek: seconds => calls.push(['playback.seek', seconds]),
        toggle: () => calls.push(['playback.toggle']),
        play: () => calls.push(['playback.play']),
        pause: () => calls.push(['playback.pause']),
    },
    ui: { toast: (m, o) => calls.push(['toast', m, o?.type]) },
    rpc: { call: async () => null },
    storage: { get: async () => undefined, set: async () => {}, has: async () => false },
    every: () => () => {},
    onDispose: () => {},
    icon: async () => null,
};

const songA = { id: '1901371647', title: '元气女孩', artist: 'Hanser', album: null, source: 'netease', ref: 'r1' };
const songB = { id: '1803877379', title: '二次元凶', artist: 'Hanser', album: null, source: 'netease', ref: 'r2' };
const emitSong = song => handlers.get('event.playback.songChanged')({ song });
const loadCalls = () => calls.filter(c => c[0] === 'hifi.load');
const errors = () => calls.filter(c => c[0] === 'log.error');

/* ───────────── 跑 ───────────── */

const { default: activate } = await import('../mods/online-dac-bridge/client.mjs');

const dispose = activate(folium);
assert.equal(typeof dispose, 'function', 'activate 应返回 disposer');
assert.equal(registered.commands.length, 6, '应注册 6 个命令（含刷新设备与设备自检）');
assert.equal(registered.panelTabs.length, 1, '应注册 1 个状态面板');
assert.ok(registered.sections.length >= 1, '应注册设置段');
assert.deepEqual(
    registered.commands.map(c => c.id).sort(),
    ['devices', 'diagnose', 'probe-device', 'refresh-devices', 'release', 'toggle'],
);

/* 0. 启动后会异步读一次本机设备表，并把「输出设备」重注册成下拉 */
await wait(120);
const lastSection = registered.sections[registered.sections.length - 1];
const deviceField = lastSection.settings.find(f => f.key === 'device');
assert.equal(deviceField.type, 'select', '「输出设备」应是下拉而不是文本框');
assert.ok(deviceField.options.length >= 2, '设备表读回后下拉应包含 auto + 实际设备');
assert.equal(
    deviceField.options.some(o => o.value === 'wasapi/{0.0.0.00000000}.{dac}'),
    true,
    '下拉里应包含从 mpv 读到的设备全名',
);
assert.equal(deviceField.options[0].value, '', '第一项应是 auto');
assert.equal(typeof deviceField.label, 'object', 'label 必须是 FoliumLabel 对象，不能是裸字符串');

/* 1. 在线歌曲出现、直链还没写进 deck → 进入等待，不碰 mpv */
emitSong(songA);
await wait(60);
assert.equal(loadCalls().length, 0, '还没有直链时不应载入 mpv');

/* 2. 直链出现 → 轮询发现并接管 */
setDeck('https://music.163.com/song/media/outer/url?id=1901371647.mp3', { paused: false, t: 12.5, dur: 210 });
await wait(420);
assert.equal(loadCalls().length, 1, '直链出现后应载入一次');

const configure = calls.find(c => c[0] === 'hifi.configure');
const load = loadCalls()[0];
assert.ok(configure, '应下发 mpv 引擎配置');
assert.equal(load[1].source.kind, 'navidrome', '复用远程 URL 通道');
assert.equal(load[1].source.url.includes('music.163.com'), true);
assert.equal(load[1].source.url.includes('_odac='), false, '默认不改写直链：部分 CDN 校验签名，追加参数会被拒');
assert.equal(load[1].paused, false);
assert.equal(configure[1].exclusive, true, '独占应透传');
assert.equal(configure[1].audioDevice, 'auto', '空设备名应回落 auto');
assert.equal(configure[1].volume, 88, '音量沿用会话当前值');
assert.equal(calls.some(c => c[0] === 'hifi.play'), true, '应在播放态调 play');

/* 2a. 打开「信号链路」弹窗时，插件往里补一块「本曲实际链路」说明（不动原有内容） */
await wait(300);
assert.equal(
    signalContent.children.some(c => c['data-odac-signal'] === '1'),
    true,
    '应在信号链路弹窗里注入真实链路说明卡',
);
assert.equal(signalContent.children.includes(signalTitle), true, '原有标题必须保留');
assert.equal(signalContent.children.includes(signalNote), true, '原有脚注必须保留');

/* 2b. 同一首歌被宿主再通知（封面/歌词/主题各推一轮）→ 不能重来 */
const beforeRepeat = loadCalls().length;
emitSong(songA);
emitSong(songA);
await wait(140);
assert.equal(loadCalls().length, beforeRepeat, '同一首歌重复通知不应再次载入');
assert.equal(errors().length, 0, '重复通知不该产生错误（旧版会在这里把 load 挤成 LOAD_FAILED）');

/* 2c. 切歌瞬间只有退下来的旧 deck（时长对不上宿主）→ 必须等，不能抓旧的；
       新 deck 出现后才载入，并且从 deck 自己的位置起播（不是宿主的残留位置）。 */
playback.position = 0.2;
playback.duration = 187;
setDeck('https://music.163.com/old-song-1803877379.flac', { paused: false, t: 0.2, dur: 300 });
const beforePick = loadCalls().length;
emitSong({ id: '8888888', title: '新歌', artist: 'h', album: null, source: 'netease', ref: 'r8' });
await wait(320);
assert.equal(loadCalls().length, beforePick, '只有时长对不上的旧 deck 时不应载入（旧版会在这里把上一首交给 mpv）');

setDecks([
    { url: 'https://music.163.com/old-song-1803877379.flac', paused: false, t: 0.5, dur: 300 },
    { url: 'https://music.163.com/new-song-8888888.flac', paused: false, t: 0.9, dur: 187 },
]);
await wait(300);
const picked = loadCalls().slice(beforePick).pop();
assert.ok(picked, '新 deck 出现后应载入');
assert.equal(picked[1].source.url.includes('new-song-8888888'), true, '应挑时长对得上的那个 deck');
assert.equal(picked[1].source.url.includes('old-song'), false);
assert.equal(Math.abs(picked[1].startSec - 0.9) < 0.01, true, '起播位置应取 deck 自己的 currentTime');

/* 2d. 自动切歌：旧 deck 停在曲尾（t≈dur），宿主还报着旧时长 → 不能选它，起播位置也不能是曲尾 */
playback.position = 250;
playback.duration = 252;
setDecks([{ url: 'https://music.163.com/finished-1111.flac', paused: false, t: 251.4, dur: 252 }]);
const beforeAuto = loadCalls().length;
emitSong({ id: '1111', title: '刚放完', artist: 'a', album: null, source: 'netease', ref: 'r9' });
await wait(320);
assert.equal(loadCalls().length, beforeAuto, '停在曲尾的 deck 不该被当成新歌载入（旧版会从曲尾起播，一秒就 EOF）');

setDecks([
    { url: 'https://music.163.com/finished-1111.flac', paused: false, t: 251.8, dur: 252 },
    { url: 'https://music.163.com/next-2222.flac', paused: false, t: 0.3, dur: 198 },
]);
playback.position = 0.3;
playback.duration = 198;
snapshotDuration = 198;
await wait(320);
const auto = loadCalls().slice(beforeAuto).pop();
assert.ok(auto, '新 deck 出现后应自动载入');
assert.equal(auto[1].source.url.includes('next-2222'), true, '应选新曲对应的 deck');
assert.ok(auto[1].startSec < 2, `起播位置应接近 0，实际 ${auto[1].startSec}`);

/* 2e. 暂停 → 播放：会话还在就只补 play；会话被宿主收掉则自动重新载入 */
handlers.get('event.playback.stateChanged')({ state: 'paused' });
await wait(40);
assert.equal(calls.some(c => c[0] === 'hifi.pause'), true, '暂停应镜像到 mpv');

playback.state = 'playing';
const beforeResume = loadCalls().length;
let fakePos = 10;
snapshotOverride = () => ({
    volume: 88,
    trackKey: lastTrackKey,
    processRunning: true,
    status: 'playing',
    paused: false,
    positionSec: (fakePos += 0.5),
    audioDevice: 'auto',
    exclusive: false,
    durationSec: snapshotDuration,
});
const playsBefore = calls.filter(c => c[0] === 'hifi.play').length;
handlers.get('event.playback.stateChanged')({ state: 'playing' });
await wait(1600);
assert.equal(loadCalls().length, beforeResume, '会话还在且在推进时不该重新载入');
assert.ok(calls.filter(c => c[0] === 'hifi.play').length > playsBefore, '应补一次 play 让它真的出声');

/* 2f. 暂停期间 HiFi 会话被宿主收掉（mpv 已退）→ 恢复播放时自动重新载入 */
snapshotOverride = () => ({
    volume: 88,
    trackKey: null,
    processRunning: false,
    status: 'idle',
    paused: true,
    audioDevice: 'auto',
    exclusive: false,
    durationSec: null,
});
const beforeHeal = loadCalls().length;
handlers.get('event.playback.stateChanged')({ state: 'playing' });
await wait(1700);
assert.ok(loadCalls().length > beforeHeal, '会话没了时应按当前进度自动重新载入（旧版这里就再也不响）');
snapshotOverride = null;
await wait(2600); // 等重建后的二次核对跑完，别让它漏进下一个用例

/* 2g. 宿主调 el.play()（就是播放键那条路）→ 即使元素没真的播起来，也要把 mpv 拉起来 */
const deckEl = deckList[0];
assert.ok(deckEl, '此时应有 deck');
const playsBeforeDeck = calls.filter(c => c[0] === 'hifi.play').length;
deckEl.paused = true;
deckEl.play();
await wait(80);
assert.ok(
    calls.filter(c => c[0] === 'hifi.play').length > playsBeforeDeck,
    'el.play() 必须触发 hifi.play()（按钮不生效时靠这条顶住）',
);

/* 2h. 点播放键（没有 aria-label 的方块按钮），宿主毫无反应 → 走 seek 路径把播放拉起来 */
playback.state = 'paused';
for (const deck of deckList) deck.paused = true; // 上一用例把元素播起来了，这里回到暂停态
const fakeButton = { clientWidth: 56, clientHeight: 56, querySelector: () => ({}) };
const fakeTarget = {
    tagName: 'BUTTON',
    className: 'col-start-2 row-start-2 flex',
    closest: selector => (selector === 'button, [role="button"]' ? fakeButton : null),
};
const beforeSeek = calls.filter(c => c[0] === 'playback.seek').length;
for (const handler of docHandlers.get('click') || []) handler({ target: fakeTarget });
await wait(1250);
assert.ok(
    calls.filter(c => c[0] === 'playback.seek').length > beforeSeek,
    '播放键无效时应通过 seek 拉起播放（现场验证过的路径）',
);
playback.state = 'playing';

/* 2i. 播放/停止时点按钮：不能被 seek 拉回来 */
const seeksBeforeStop = calls.filter(c => c[0] === 'playback.seek').length;

// a) 本来就在播、点完宿主状态没变（假点击）→ 不插手
playback.state = 'playing';
for (const handler of docHandlers.get('click') || []) handler({ target: fakeTarget });
await wait(520);
assert.equal(
    calls.filter(c => c[0] === 'playback.seek').length,
    seeksBeforeStop,
    '播放中点击按钮不应触发 seek 拉起',
);

// b) 播放中点了停止：点击前 playing，点击后变 paused → 宿主自己处理了，绝不能拉回来
for (const handler of docHandlers.get('click') || []) handler({ target: fakeTarget });
playback.state = 'paused';
for (const deck of deckList) deck.paused = true;
await wait(520);
assert.equal(
    calls.filter(c => c[0] === 'playback.seek').length,
    seeksBeforeStop,
    '从播放切到暂停/停止后不应被 seek 拉回来（这正是「点停止又自己播放」的原因）',
);
playback.state = 'playing';

/* 2j. 上一首的 deck 还挂着 playing（不是当前曲目）→ 不能因此挡住拉起 */
await wait(2200); // 越过 2 秒冷却
playback.state = 'paused';
playback.duration = 212;
setDecks([
    { url: 'https://music.163.com/old-999.flac', paused: false, t: 25.2, dur: 99 },
    { url: 'https://music.163.com/cur-888.flac', paused: true, t: 88.8, dur: 212 },
]);
const beforeSeekOldDeck = calls.filter(c => c[0] === 'playback.seek').length;
for (const handler of docHandlers.get('click') || []) handler({ target: fakeTarget });
await wait(1250);
assert.ok(
    calls.filter(c => c[0] === 'playback.seek').length > beforeSeekOldDeck,
    '旧 deck 在 playing 不应挡住拉起（现场「第一次好、第二次不行」的原因）',
);
playback.state = 'playing';
playback.duration = 198; // 复原，别影响后面的时钟校正用例

/* 3. mpv 时钟偏了 2 秒 → 把宿主进度拉过去 */
const active = loadCalls().pop();
handlers.get('hifi.clock')({ trackKey: active[1].trackKey, positionSec: 40, paused: false });
assert.equal(
    calls.some(c => c[0] === 'playback.seek' && Math.abs(c[1] - 40) < 0.01),
    true,
    '应校正宿主时钟',
);

/* 4. 快速切歌：第一笔载入还挂着就被第二笔顶掉 → 迟到的失败必须被丢弃 */
loadHandler = request =>
    new Promise(resolve => {
        if (String(request.songKey).endsWith('5555')) {
            setTimeout(() => resolve({ ok: false, errorCode: 'LOAD_FAILED', detail: 'superseded' }), 260);
        } else {
            resolve({ ok: true });
        }
    });
const errorsBeforeRace = errors().length;
setDeck('https://music.163.com/song/media/outer/url?id=5555.flac', { paused: false, t: 0.2 });
emitSong({ id: '5555', title: '慢歌', artist: 'q', album: null, source: 'netease', ref: 'r7' });
await wait(40);
playback.position = 0.3;
setDeck('https://music.163.com/song/media/outer/url?id=1803877379.flac', { paused: false, t: 0.3 });
emitSong({ ...songB, ref: 'r3' });
await wait(480);
assert.equal(errors().length, errorsBeforeRace, '被顶掉的那次失败不应写成错误状态');
assert.equal(calls.some(c => c[0] === 'hifi.play'), true, '新的一次接管仍应起播');
loadHandler = null;

/* 4b. 载入被宿主切歌流程收掉（detail=stopped）→ 自动重试一次并成功 */
let stoppedOnce = false;
loadHandler = request => {
    if (String(request.songKey).endsWith('3333') && !stoppedOnce) {
        stoppedOnce = true;
        return Promise.resolve({ ok: false, errorCode: 'LOAD_FAILED', detail: 'stopped' });
    }
    return Promise.resolve({ ok: true });
};
const errorsBeforeRetry = errors().length;
setDeck('https://music.163.com/retry.flac', { paused: false, t: 0.2 });
emitSong({ id: '3333', title: 'c', artist: 'z', album: null, source: 'netease', ref: 'r6' });
await wait(760);
assert.equal(
    loadCalls().filter(c => String(c[1].songKey).endsWith('3333')).length,
    2,
    '被 stopped 打断后应自动重试一次',
);
assert.equal(
    errors().length,
    errorsBeforeRetry,
    `重试成功后不应留在错误状态，实际多出：${JSON.stringify(errors().slice(-2))}`,
);
loadHandler = null;

/* 5. 切到本地歌 → 停 mpv、还设备 */
emitSong({ id: 'l1', title: '本地歌', artist: 'x', album: null, source: 'local', ref: 'r4' });
await wait(80);
assert.equal(calls.some(c => c[0] === 'hifi.stop'), true, '切本地歌应停 mpv');

/* 6. 域名白名单 */
settingValues = { ...defaults, domainFilter: 'qq.com' };
setDeck('https://music.163.com/other.mp3', { paused: false, t: 0 });
const beforeFilter = loadCalls().length;
emitSong({ id: '2', title: 'b', artist: 'y', album: null, source: 'netease', ref: 'r5' });
await wait(420);
assert.equal(loadCalls().length, beforeFilter, '域名不在白名单时不应接管');
settingValues = { ...defaults };

/* 7. 卸载 → 交还 */
dispose();
await wait(60);
assert.equal(calls.some(c => c[0] === 'hifi.stop'), true, '卸载时应停 mpv');

console.log('smoke: 全部通过');
console.log(`  hifi.load ${loadCalls().length} 次，configure ${calls.filter(c => c[0] === 'hifi.configure').length} 次`);
console.log(`  错误状态 ${errors().length} 条，toast ${calls.filter(c => c[0] === 'toast').length} 条`);
