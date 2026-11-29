/**
 * 在线歌曲DAC独占 / online-dac-bridge
 * Folium 1.6 · client 入口（运行在主窗口渲染进程）
 *
 * 做什么：
 *   在线歌曲（网易云 / QQ / 酷狗 / Spotify / YT Music …）在 Folia 里始终由 Web 引擎出声，
 *   信号链路因此停在「Web 引擎 → 系统混音器」。本模组把当前在线曲目的**音频直链**交给
 *   Folia 自带的 HiFi 会话（mpv + WASAPI 独占），并让 Web 引擎退位：只保留时钟与歌词，
 *   不再占用输出设备。于是 DAC 拿到的是 mpv 直接送出的采样流。
 *
 * 通路：
 *   renderer ──window.electron.hifi.load({source:{kind:'navidrome',url}})──▶ main
 *   main ──sourceBridge（本机 127.0.0.1 转发，隐藏直链与凭据）──▶ mpv
 *   mpv ──WASAPI 独占──▶ DAC
 *
 * 说明：
 *   - source.kind 写 'navidrome' 只是复用 Folia 已有的「远程 URL 交给 mpv」通道，
 *     并不代表服务器来自 Navidrome；Folia 对它的处理就是 registerRemote + loadfile。
 *   - 在线源本身是 16/44.1 或 24/48 的有损／无损流，直通 ≠ 提升码率。
 *     直通能保证的是：解码后的 PCM 不再经过 Web Audio 的增益、重采样与系统混音器。
 */

const MOD_VERSION = '0.1.27';

/** Folia 本地/局域网源：不归本模组管，交给 Folia 自己的播放引擎设置。 */
const OWN_ENGINE_SOURCES = new Set(['local', 'navidrome']);

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const nowMs = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

/** preload 暴露的 HiFi 会话（Folia 0.8+）。旧版或导出窗口里没有。 */
const hifiNs = () => {
    try {
        const api = typeof window !== 'undefined' ? window.electron : null;
        return api && api.hifi && typeof api.hifi.load === 'function' ? api.hifi : null;
    } catch {
        return null;
    }
};

const isHttpUrl = value => {
    if (typeof value !== 'string' || value === '') return false;
    try {
        const u = new URL(value);
        return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
        return false;
    }
};

const hostOf = url => {
    try {
        return new URL(url).host.toLowerCase();
    } catch {
        return '';
    }
};

const fileNameOf = url => {
    try {
        const u = new URL(url);
        const last = u.pathname.split('/').filter(Boolean).pop();
        return last && last.length <= 180 ? decodeURIComponent(last) : 'stream';
    } catch {
        return 'stream';
    }
};

/** Folia 的 trackKey 只要求非空、≤256 字符、无控制字符；这里给每次载入一个唯一值。 */
const newTrackKey = seed => `${seed}#${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const cacheBust = url => {
    // 部分平台对同一 URL 的 Range 请求会走缓存；切歌复用地址时加个一次性参数更稳。
    try {
        const u = new URL(url);
        u.searchParams.set('_odac', Date.now().toString(36));
        return u.toString();
    } catch {
        return url;
    }
};

export default function activate(folium) {
    /* ─────────────────────────── 日志 ─────────────────────────── */

    const log = (msg, details) => {
        try {
            folium.log.info(`[odac] ${msg}`, details);
        } catch {
            /* 日志失败不影响播放 */
        }
    };
    const warn = (msg, details) => {
        try {
            folium.log.warn(`[odac] ${msg}`, details);
        } catch {
            /* ignore */
        }
    };
    const fail = (msg, details) => {
        try {
            folium.log.error(`[odac] ${msg}`, details);
        } catch {
            /* ignore */
        }
    };

    /* ─────────────────────────── 设置 ─────────────────────────── */

    /** 本机输出设备表（mpv 视角）。空 = 只有 auto 一项。 */
    let deviceList = [];
    /** settingsSections 句柄；设备表变化时整段重注册，「输出设备」才会跟着变成新的下拉项。 */
    let section = null;
    let settingsDisposer = null;

    /** select 的选项：auto + 每个设备（显示中文描述，存设备全名）。 */
    const deviceOptions = () => {
        const options = [{ value: '', label: { 'zh-CN': 'auto（跟随系统默认）', en: 'auto (system default)' } }];
        const seen = new Set(['']);
        for (const entry of deviceList) {
            const name = typeof entry === 'string' ? entry : String((entry && entry.name) || '');
            if (!name || seen.has(name)) continue;
            // mpv 自己也会列一条 'auto'，上面已经有「auto（跟随系统默认）」，别再重复一项。
            if (name.toLowerCase() === 'auto') continue;
            seen.add(name);
            const desc = entry && typeof entry === 'object' && entry.description ? String(entry.description) : '';
            options.push({ value: name, label: { 'zh-CN': desc || name, en: desc || name } });
        }
        // 手填过、却不在当前设备表里的名字也留着，别让下拉把它吞掉。
        const current = section ? String(section.settings.get().device || '') : '';
        if (current && !seen.has(current)) {
            options.push({ value: current, label: { 'zh-CN': `${current}（当前）`, en: `${current} (current)` } });
        }
        return options;
    };

    const bridgeSettings = () => [
        {
            key: 'enabled',
            type: 'boolean',
            label: { 'zh-CN': '启用在线直通', en: 'Enable online passthrough' },
            description: {
                'zh-CN': '关闭后在线歌曲回到 Folia 原本的 Web 引擎播放。',
                en: 'When off, online songs play through the web engine again.',
            },
            group: { 'zh-CN': '总开关', en: 'Main switch' },
            defaultValue: true,
        },
        {
            key: 'yieldMode',
            type: 'select',
            label: { 'zh-CN': 'Web 引擎让位方式', en: 'How the web engine yields' },
            description: {
                'zh-CN': 'Web 引擎必须真的停止输出，WASAPI 独占才拿得到设备。从轻到重三档，越下面越彻底。',
                en: 'The web engine has to stop output before exclusive WASAPI can take the device. Lighter to heavier.',
            },
            group: { 'zh-CN': '总开关', en: 'Main switch' },
            defaultValue: 'audio-context',
            options: [
                { value: 'audio-context', label: { 'zh-CN': 'A · 挂起 Web Audio（最轻）', en: 'A · Suspend Web Audio (lightest)' } },
                { value: 'muted', label: { 'zh-CN': 'B · 静音播放器，时钟照走', en: 'B · Mute the player, keep the clock' } },
                { value: 'virtual-deck', label: { 'zh-CN': 'C · 播放器空转，时钟由 mpv 驱动（最彻底）', en: 'C · Idle the player, clock driven by mpv (heaviest)' } },
            ],
        },
        {
            key: 'exclusive',
            type: 'boolean',
            label: { 'zh-CN': '独占输出设备', en: 'Exclusive output device' },
            description: {
                'zh-CN': 'WASAPI 独占：绕过系统混音器，独占期间别的程序听不到声音。',
                en: 'WASAPI exclusive: bypasses the system mixer; other apps stay silent while it holds the device.',
            },
            group: { 'zh-CN': '输出', en: 'Output' },
            defaultValue: true,
        },
        {
            key: 'device',
            type: 'select',
            label: { 'zh-CN': '输出设备', en: 'Output device' },
            description: {
                'zh-CN': '从本机播放设备里选：启动时会自动读一次，点命令「在线直通：刷新设备列表」可重新读取。只列出 mpv 能打开的设备。',
                en: 'Pick from the devices on this machine. Read once at startup; run "refresh device list" to read again. Only devices mpv can open are listed.',
            },
            group: { 'zh-CN': '输出', en: 'Output' },
            defaultValue: '',
            options: deviceOptions(),
        },
        {
            key: 'softwareVolume',
            type: 'boolean',
            label: { 'zh-CN': '软件音量', en: 'Software volume' },
            description: {
                'zh-CN': '开启后 Folia 的音量滑杆调 mpv 的增益；关闭时音量固定 100%，交给你 DAC 或功放。',
                en: 'On: the Folia volume slider drives mpv gain. Off: fixed at 100%, volume goes to your DAC or amp.',
            },
            group: { 'zh-CN': '输出', en: 'Output' },
            defaultValue: false,
        },
        {
            key: 'driftToleranceMs',
            type: 'number',
            label: { 'zh-CN': '时钟校正阈值（毫秒）', en: 'Clock correction threshold (ms)' },
            description: {
                'zh-CN': 'Web 时钟与 mpv 位置差超过这个值就把播放进度拉到 mpv 上，保证歌词对准出声。',
                en: 'When the web clock drifts further than this from mpv, the player is seeked back to mpv so lyrics match the sound.',
            },
            group: { 'zh-CN': '同步', en: 'Sync' },
            defaultValue: 400,
            min: 100,
            max: 3000,
            step: 50,
        },
        {
            key: 'domainFilter',
            type: 'text',
            label: { 'zh-CN': '只接管这些域名', en: 'Only these domains' },
            description: {
                'zh-CN': '逗号分隔，例如 music.163.com,qq.com。留空 = 接管所有在线源的 http(s) 直链。',
                en: 'Comma separated, e.g. music.163.com,qq.com. Empty = take over every http(s) stream of online sources.',
            },
            group: { 'zh-CN': '范围', en: 'Scope' },
            defaultValue: '',
        },
        {
            key: 'cacheBust',
            type: 'boolean',
            label: { 'zh-CN': '给直链追加防缓存参数', en: 'Append a cache-busting query' },
            description: {
                'zh-CN': '默认关闭。部分平台（网易云等）会校验直链签名，追加参数反而会被拒（报 SOURCE_UNREACHABLE）。',
                en: 'Off by default. Some CDNs sign the URL and reject modified queries (shows up as SOURCE_UNREACHABLE).',
            },
            group: { 'zh-CN': '范围', en: 'Scope' },
            defaultValue: false,
        },
        {
            key: 'signalOverlay',
            type: 'boolean',
            label: { 'zh-CN': '在「信号链路」弹窗里标注真实输出', en: 'Annotate the signal-path dialog' },
            description: {
                'zh-CN': 'Folia 那个弹窗按内部分流判定，在线歌永远显示「Web 引擎」。开启后本模组会在弹窗里补一块说明，写明这条曲目实际走的是 mpv/WASAPI 以及当前格式。原有内容不动。',
                en: 'Folia always labels online songs as "Web engine". When on, this mod appends a block showing the real route (mpv/WASAPI and format). Nothing else is touched.',
            },
            group: { 'zh-CN': '界面', en: 'Interface' },
            defaultValue: true,
        },
    ];

    const bindSettingsChange = () => {
        if (settingsDisposer) {
            try {
                settingsDisposer();
            } catch {
                /* ignore */
            }
            settingsDisposer = null;
        }
        if (!section) return;
        settingsDisposer = section.settings.onChange(onSettingsChanged);
    };

    /** 立刻重注册整段设置（值原样保留），让下拉拿到最新的设备表。 */
    const registerBridgeSection = (devices) => {
        if (Array.isArray(devices)) deviceList = devices;
        const previous = section ? section.settings.get() : null;
        if (section) {
            try {
                section.unregister();
            } catch {
                /* ignore */
            }
        }
        section = folium.registries.settingsSections.register({
            id: 'bridge',
            label: { 'zh-CN': '在线歌曲DAC独占', en: 'Online song DAC exclusive' },
            description: {
                'zh-CN': '在线歌曲改用 HiFi 引擎（mpv）独占输出；Web 引擎只留时钟与歌词。',
                en: 'Send online songs through the HiFi engine (mpv, exclusive WASAPI); the web engine keeps only the clock and lyrics.',
            },
            settings: bridgeSettings(),
        });
        if (previous) {
            try {
                section.settings.set(previous);
            } catch {
                /* ignore */
            }
        }
        bindSettingsChange();
        return section;
    };

    /* ─────────────────────────── 设置 ─────────────────────────── */
    const _unusedSettingsMarker = null;

    const S = () => section.settings.get();

    /** 设置变化：开关或档位改了就把当前曲目重走一遍。 */
    const onSettingsChanged = () => {
        const song = folium.playback.getState().song;
        if (!S().enabled) {
            void detach('设置关闭');
            state.phase = 'disabled';
            return;
        }
        if (state.phase === 'attached') {
            restoreWebEngine();
            void yieldWebEngine();
            scheduleSignalScan();
        } else if (isOnlineSong(song) && state.phase !== 'arming') {
            void handleSongChanged(song);
        }
        scheduleSignalScan();
    };

    /**
     * 读本机的播放设备。
     * 先让主进程跑一次 `mpv --audio-device=help`（几秒钟的只读子进程，不起常驻 mpv），
     * 拿不到再问 HiFi 会话（那条会拉起 mpv）。读到就重注册设置段，让下拉换成新列表。
     */
    const refreshDevices = async ({ announce = false } = {}) => {
        let list = [];
        try {
            list = await folium.rpc.call('env.devices');
        } catch (error) {
            warn('主进程读设备表失败', error);
        }
        if (!Array.isArray(list) || list.length === 0) {
            const hifi = hifiNs();
            if (hifi) {
                try {
                    list = await hifi.listDevices();
                } catch (error) {
                    warn('HiFi 会话读设备表失败', error);
                }
            }
        }
        if (!Array.isArray(list) || list.length === 0) {
            if (announce) warn('没读到本机播放设备（mpv 还没就绪？）');
            return 0;
        }
        const signature = value =>
            value
                .map(d => (typeof d === 'string' ? d : String((d && d.name) || '')))
                .filter(Boolean)
                .join('|');
        const same = signature(list) === signature(deviceList);
        deviceList = list;
        if (!same) registerBridgeSection();
        if (announce) log(`设备表：${list.length} 个`);
        return list.length;
    };

    /* ─────────────────────── 运行状态 ─────────────────────── */

    const state = {
        /** idle | arming | attached | failed | disabled */
        phase: 'idle',
        songKey: null,
        trackKey: null,
        url: null,
        host: '',
        fileName: '',
        error: null,
        /** mpv 侧快照 */
        mpv: { status: null, positionSec: 0, durationSec: null, paused: true, audioOutParams: null, currentAo: null, audioDevice: null, exclusive: null },
        /** Web 引擎让位的实际结果 */
        yield: { mode: null, engaged: false, audioContexts: 0, suspended: 0, deckPaused: false, deckMuted: false },
        lastDriftMs: 0,
        lastRealignAt: 0,
        attachStartedAt: 0,
        loadCount: 0,
        /** 本次曲目已经为「被宿主流程打断」重试过几次 */
        retryCount: 0,
        /** mpv 报来的最新位置，C 档用它驱动播放器时钟 */
        sessionPosition: null,
        /** 上次挑 deck 时各候选的打分摘要，供面板/诊断说明「为什么选它」 */
        decks: [],
        deckPick: null,
        /** 被时长判据排除掉的候选，说明「为什么不选它」 */
        rejects: [],
        /** mpv 与宿主时长对不上时只记一次警告，别刷屏 */
        mismatchLogged: false,
        /** 最近一次 getSnapshot 读到的 mpv 时长 */
        mpvDurationSec: null,
        /** 上一条真正交给 mpv 的地址与曲目：换歌时排除它，避免自动切歌瞬间拿旧地址 */
        prevAttachedUrl: null,
        prevSongKey: null,
        lastConfig: null,
        /** 最近发生的事，给面板/诊断看：宿主到底有没有响应那一下点击 */
        timeline: [],
    };

    /** 往时间线里记一条（最多留 20 条），面板显示最后几条。 */
    const noteEvent = text => {
        try {
            const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
            state.timeline.push(`${stamp} ${text}`);
            if (state.timeline.length > 20) state.timeline.shift();
        } catch {
            /* ignore */
        }
    };

    /* ──────────────── Web 引擎让位（三个档位） ──────────────── */

    /**
     * 原型级 play 钩子。
     * 实例包装（el.play = …）挡不住 `HTMLMediaElement.prototype.play.call(el)` 这种写法，
     * 有些组件库就这么调。这里连原型一起接，只对带 data-playback-deck 的元素生效。
     */
    const originalPrototypePlay = { value: null };
    const patchMediaPrototype = () => {
        if (typeof HTMLMediaElement === 'undefined' || !HTMLMediaElement.prototype) return;
        const original = HTMLMediaElement.prototype.play;
        if (typeof original !== 'function') return;
        originalPrototypePlay.value = original;
        try {
            HTMLMediaElement.prototype.play = function patchedPrototypePlay(...args) {
                const result = original.apply(this, args);
                try {
                    if (this && typeof this.hasAttribute === 'function' && this.hasAttribute('data-playback-deck')) {
                        noteEvent('原型 play() 被调用');
                        const follow = () => {
                            followPlayback();
                        };
                        if (result && typeof result.then === 'function') result.then(follow, follow);
                        else follow();
                    }
                } catch {
                    /* ignore */
                }
                return result;
            };
        } catch (error) {
            warn('无法接管 HTMLMediaElement.prototype.play', error);
        }
    };
    const unpatchMediaPrototype = () => {
        if (!originalPrototypePlay.value) return;
        try {
            HTMLMediaElement.prototype.play = originalPrototypePlay.value;
        } catch {
            /* ignore */
        }
        originalPrototypePlay.value = null;
    };

    /**
     * 记录所有 AudioContext 实例。Folia 的 Web 引擎用自己的 AudioContext 播音频，
     * suspend 它等于让这条链路停下，设备随之释放。
     * 插件可能在宿主创建 AudioContext 之后才激活，所以这里既抓新实例，也尝试从
     * Folia 的全局时钟对象上找线索（找不到就靠 B/C 两档兜底）。
     */
    const audioContexts = new Set();
    /** 只恢复我们自己挂起的那些：Folia 在本地歌走 mpv 时也会主动 suspend，不能替它恢复。 */
    const suspendedByUs = new Set();
    const OriginalAudioContext = typeof window !== 'undefined' ? window.AudioContext || window.webkitAudioContext : null;
    let patchedAudioContext = false;

    const patchAudioContext = () => {
        if (patchedAudioContext || typeof window === 'undefined' || !OriginalAudioContext) return;
        const wrap = function PatchedAudioContext(...args) {
            const ctx = new OriginalAudioContext(...args);
            try {
                audioContexts.add(ctx);
            } catch {
                /* ignore */
            }
            return ctx;
        };
        wrap.prototype = OriginalAudioContext.prototype;
        try {
            window.AudioContext = wrap;
            if (window.webkitAudioContext) window.webkitAudioContext = wrap;
            patchedAudioContext = true;
            log('AudioContext 已接入，可挂起 Web 音频链路');
        } catch (error) {
            warn('无法接管 AudioContext', error);
        }
    };

    const unpatchAudioContext = () => {
        if (!patchedAudioContext) return;
        try {
            window.AudioContext = OriginalAudioContext;
            if (window.webkitAudioContext) window.webkitAudioContext = OriginalAudioContext;
        } catch {
            /* ignore */
        }
        patchedAudioContext = false;
    };

    /** 播放器里所有 <audio data-playback-deck>；Folia 用两个 deck 做无缝换曲。 */
    const deckEls = () => {
        try {
            return Array.from(document.querySelectorAll('audio[data-playback-deck]'));
        } catch {
            return [];
        }
    };

    /** 只读快照，给面板显示用（不参与挑选，也不改状态）。 */
    const describeDecks = () => {
        try {
            return deckEls().map(el => {
                const dur = Number(el.duration) || 0;
                const t = Number(el.currentTime) || 0;
                return `${el.paused ? 'paused' : 'playing'}@${t.toFixed(1)}s/${dur > 0 ? `${dur.toFixed(0)}s` : '?'}`;
            });
        } catch {
            return [];
        }
    };

    const deckBackup = new WeakMap(); // el → { muted, volume, patchedPlay, patchedPause, hooked, origPlay, origPause }
    let deckGuardTimer = null;
    let virtualDeckTimer = null;

    /**
     * 给播放器元素的 play/pause 包一层。
     * 关键点：不管元素自己有没有真的播起来（浏览器可能拒绝、宿主可能没接上），
     * 只要有人调了 el.play()，就说明「用户要播放」——这时直接把 mpv 拉起来。
     * 「点进度条能播、点播放键不能」正是差在这层：进度条走 seek 会调 play，按钮那条路没走到，
     * 所以我们不再依赖事件（事件只在播成功之后才发）。
     */
    const ensureDeckHooks = el => {
        const back = deckBackup.get(el);
        if (!back) return;
        // 已经是我们这层包装就不用再套（避免叠加）；被 release 还原过则重新装。
        if (back.hooked && back.wrappedPlay && el.play === back.wrappedPlay) return;
        try {
            const origPlay = back.origPlay || el.play;
            const origPause = back.origPause || el.pause;
            const wrappedPlay = function patchedDeckPlay(...args) {
                noteEvent('实例 play() 被调用');
                let result;
                try {
                    result = origPlay.apply(this, args);
                } catch (error) {
                    warn('播放器元素 play 抛错，仍尝试驱动 mpv', error);
                    followPlayback();
                    throw error;
                }
                const follow = () => {
                    followPlayback();
                };
                if (result && typeof result.then === 'function') result.then(follow, follow);
                else follow();
                return result;
            };
            const wrappedPause = function patchedDeckPause(...args) {
                const out = origPause.apply(this, args);
                const hifi = hifiNs();
                if (hifi && state.phase === 'attached') {
                    try {
                        const p = hifi.pause();
                        if (p && typeof p.catch === 'function') p.catch(() => {});
                    } catch {
                        /* ignore */
                    }
                }
                return out;
            };
            back.origPlay = origPlay;
            back.origPause = origPause;
            back.wrappedPlay = wrappedPlay;
            back.wrappedPause = wrappedPause;
            el.play = wrappedPlay;
            el.pause = wrappedPause;
            back.hooked = true;
        } catch (error) {
            warn('无法接管播放器元素的 play/pause', error);
        }
    };

    const engageDeckGuard = mode => {
        const els = deckEls();
        for (const el of els) {
            if (!deckBackup.has(el)) {
                deckBackup.set(el, {
                    muted: el.muted,
                    volume: el.volume,
                    patchedPlay: false,
                    patchedPause: false,
                    hooked: false,
                    origPlay: null,
                    origPause: null,
                });
            }
            const back = deckBackup.get(el);
            if (mode === 'muted') {
                el.muted = true; // 时钟继续走，声卡不再有这路输出
                ensureDeckHooks(el);
            } else if (mode === 'virtual-deck') {
                // 真停：元素不再解码输出；play/pause 变桩，宿主调它不会把声音拉回来。
                try {
                    el.pause();
                } catch {
                    /* ignore */
                }
                try {
                    if (!back.patchedPlay) {
                        el.play = () => Promise.resolve();
                        back.patchedPlay = true;
                    }
                    if (!back.patchedPause) {
                        el.pause = () => {};
                        back.patchedPause = true;
                    }
                } catch {
                    warn('无法影子化播放器元素', el);
                }
            } else {
                ensureDeckHooks(el);
            }
        }
        state.yield.deckMuted = mode === 'muted';
        state.yield.deckPaused = mode === 'virtual-deck';
    };

    const releaseDeckGuard = () => {
        if (deckGuardTimer !== null) {
            clearInterval(deckGuardTimer);
            deckGuardTimer = null;
        }
        if (virtualDeckTimer !== null) {
            clearInterval(virtualDeckTimer);
            virtualDeckTimer = null;
        }
        for (const el of deckEls()) {
            const back = deckBackup.get(el);
            if (!back) continue;
            try {
                if (back.patchedPlay) delete el.play;
                if (back.patchedPause) delete el.pause;
                if (back.hooked) {
                    // 还原成元素自己（原型上的）方法
                    el.play = back.origPlay;
                    el.pause = back.origPause;
                    back.hooked = false;
                    back.wrappedPlay = null;
                    back.wrappedPause = null;
                }
                el.muted = back.muted;
                el.volume = back.volume;
            } catch {
                /* ignore */
            }
            deckBackup.delete(el);
        }
        state.yield.deckMuted = false;
        state.yield.deckPaused = false;
    };

    /**
     * C 档的时钟注入：元素已停，但 Folia 的进度、歌词都读元素的 currentTime /
     * timeupdate 事件。按 mpv 的位置写回并派发事件，界面就跟着真声音走。
     */
    const startVirtualClock = () => {
        if (virtualDeckTimer !== null) return;
        virtualDeckTimer = setInterval(() => {
            if (state.phase !== 'attached') return;
            const pos = state.sessionPosition ?? null;
            if (typeof pos !== 'number' || !Number.isFinite(pos)) return;
            for (const el of deckEls()) {
                try {
                    if (Math.abs(el.currentTime - pos) > 0.05) el.currentTime = pos;
                    el.dispatchEvent(new Event('timeupdate'));
                    // 宿主偶尔会因为元素 pause 掉把状态写成 paused，这里把「正在播放」补回去。
                    if (!state.mpv.paused && el.paused) el.dispatchEvent(new Event('playing'));
                } catch {
                    /* ignore */
                }
            }
        }, 250);
    };

    const suspendAudioContexts = () => {
        let suspended = 0;
        for (const ctx of audioContexts) {
            try {
                if (ctx.state === 'running') {
                    ctx.suspend().catch(() => {});
                    suspendedByUs.add(ctx);
                    suspended += 1;
                }
            } catch {
                /* ignore */
            }
        }
        state.yield.audioContexts = audioContexts.size;
        state.yield.suspended = suspended;
        return suspended;
    };

    const resumeAudioContexts = () => {
        for (const ctx of suspendedByUs) {
            try {
                if (ctx.state === 'suspended') ctx.resume().catch(() => {});
            } catch {
                /* ignore */
            }
        }
        suspendedByUs.clear();
        state.yield.suspended = 0;
    };

    /**
     * 让位：按设置档位执行。A 档若一个 AudioContext 都没抓到（插件激活晚了），
     * 自动降级到 B 档，否则会变成「Web 与 mpv 一起出声」。
     */
    const yieldWebEngine = () => {
        const mode = String(S().yieldMode || 'audio-context');
        let effective = mode;
        if (mode === 'audio-context') {
            const suspended = suspendAudioContexts();
            if (suspended === 0) {
                warn('没有可挂起的 AudioContext（插件晚于宿主创建），降级为静音让位');
                effective = 'muted';
            }
        }
        if (effective === 'muted' || mode === 'muted') engageDeckGuard('muted');
        if (effective === 'virtual-deck' || mode === 'virtual-deck') {
            engageDeckGuard('virtual-deck');
            startVirtualClock();
        }
        // 新 deck 由 React 重渲染插入时，把当前的让位继续施加到它身上。
        if (deckGuardTimer === null && (effective === 'muted' || effective === 'virtual-deck')) {
            deckGuardTimer = setInterval(() => {
                if (state.phase === 'attached') engageDeckGuard(effective === 'virtual-deck' ? 'virtual-deck' : 'muted');
            }, 700);
        }
        state.yield.mode = effective;
        state.yield.engaged = true;
        log(`Web 引擎让位：${effective}`, { suspended: state.yield.suspended, contexts: state.yield.audioContexts });
        return effective;
    };

    const restoreWebEngine = () => {
        resumeAudioContexts();
        releaseDeckGuard();
        state.yield.engaged = false;
        state.yield.mode = null;
    };

    /* ───────────────────── 直链发现 ───────────────────── */

    /**
     * Folia 用两个 <audio data-playback-deck="a|b"> 做无缝换曲。切歌那一瞬：
     *   - 新 deck 可能还没拿到 src（要等宿主取地址）；
     *   - 退下来的旧 deck 还留着上一首的 src，甚至还在播尾音。
     * 只按「有 http 源」取，就把上一首交给了 mpv —— 前一两秒是别的歌，正是这个。
     *
     * 判据（可靠性从高到低）：
     *   1. **时长必须对得上**：deck 的 duration 与宿主的 duration 差 ≤ 2s（两边都有值时才判）。
     *      这是唯一能真正区分「两首都还活着」的信号；旧歌和宿主当前曲的时长几乎不可能相同。
     *   2. 未暂停 + 已可播（readyState ≥ 2）优先。
     *   3. 位置贴近宿主进度加分。
     * 全部被排除就返回 null，让轮询继续等 —— 宁可多等 120ms，也不硬塞一个旧 deck。
     */
    const pickDeck = (relaxed = false, excludeUrl = null) => {
        let host = {};
        try {
            host = folium.playback.getState() || {};
        } catch {
            host = {};
        }
        const hostPos = Number(host.position) || 0;
        const hostDur = Number(host.duration) || 0;
        const scored = [];
        const seen = [];
        const reject = why => {
            state.rejects = [...(state.rejects || []).slice(-3), why];
        };
        for (const el of deckEls()) {
            const raw = el.currentSrc || el.src || el.getAttribute('src') || '';
            if (!isHttpUrl(raw)) continue;
            const paused = el.paused === true;
            const ready = Number(el.readyState) || 0;
            const time = Number(el.currentTime) || 0;
            const dur = Number(el.duration) || 0;
            seen.push(`${paused ? 'paused' : 'playing'}@${time.toFixed(1)}s/${dur > 0 ? `${dur.toFixed(0)}s` : '?'}`);
            // 刚交给 mpv 的那条地址：自动切歌时它往往还挂在 deck 上，别拿它当新歌。
            if (excludeUrl && raw === excludeUrl) {
                reject('这条地址刚交给过 mpv');
                continue;
            }
            // 停在曲尾的 deck 几乎一定是退下来的上一首：它的 currentTime 会让我们从"末尾"起播，一秒就 EOF。
            if (!relaxed && dur > 5 && time > dur - 3) {
                reject(`deck 停在曲尾 ${time.toFixed(0)}s/${dur.toFixed(0)}s`);
                continue;
            }
            if (!relaxed && hostDur > 5 && dur > 5 && Math.abs(dur - hostDur) > 2) {
                reject(`duration ${dur.toFixed(0)}s ≠ host ${hostDur.toFixed(0)}s`);
                continue;
            }
            const score = (paused ? 0 : 1000) + (ready >= 2 ? 200 : 0) - Math.abs(time - hostPos) * 10;
            scored.push({ url: raw, score, time, dur, paused, ready });
        }
        state.decks = seen;
        if (scored.length === 0) {
            state.deckPick = null;
            return null;
        }
        scored.sort((a, b) => b.score - a.score);
        state.deckPick = scored[0].url;
        return scored[0];
    };

    /** 只关心地址的调用点。 */
    const pickDeckUrl = () => {
        const pick = pickDeck(false);
        return pick ? pick.url : null;
    };

    /** 换了歌就把上一条交给 mpv 的地址排除掉（同一首重播时除外）。 */
    const excludeForCurrentSong = () =>
        state.prevAttachedUrl && state.prevSongKey && state.prevSongKey !== state.songKey ? state.prevAttachedUrl : null;

    let urlTimer = null;
    let urlDeadline = 0;

    const stopUrlWatch = () => {
        if (urlTimer !== null) {
            clearInterval(urlTimer);
            urlTimer = null;
        }
    };

    /** 在 attach() 之后等直链出现：宿主先切歌、后取地址，中间有几百毫秒到数秒的间隔。 */
    const watchForUrl = (songKey, timeoutMs = 12000) => {
        stopUrlWatch();
        urlDeadline = nowMs() + timeoutMs;
        urlTimer = setInterval(() => {
            if (state.phase !== 'arming' || state.songKey !== songKey) {
                stopUrlWatch();
                return;
            }
            // 等新 deck 真正就绪再抓：切歌瞬间唯一可见的往往是退下来的那一首。
            const waited = nowMs() - (state.attachStartedAt || 0);
            const pick = pickDeck(waited > 3000, excludeForCurrentSong());
            if (pick) {
                stopUrlWatch();
                void attach(songKey, pick.url, pick.time);
                return;
            }
            if (nowMs() > urlDeadline) {
                stopUrlWatch();
                setFailed('no-audio-url', '等不到在线歌曲的直链（可能被加密或走了 blob:）');
            }
        }, 120);
    };

    /* ───────────────────── HiFi 会话控制 ───────────────────── */

    /** 每次接管发一个凭据：只有最新一次的结果允许落地，迟到的失败不许再改状态。 */
    let attemptSeq = 0;
    let liveAttempt = 0;

    const setFailed = (code, message, detail = null) => {
        state.phase = 'failed';
        state.error = { code, message, detail, at: Date.now() };
        fail(`接管失败：${code}${detail ? `（${detail}）` : ''}`, message);
        try {
            folium.ui.toast(`在线直通失败：${message}`, { type: 'error', durationMs: 6000 });
        } catch {
            /* ignore */
        }
    };

    const detach = async reason => {
        liveAttempt = 0; // 正在进行的接管作废，别让它稍后把状态写回来
        const hifi = hifiNs();
        if (state.trackKey && hifi) {
            try {
                await hifi.stop();
            } catch {
                /* ignore */
            }
        }
        stopUrlWatch();
        restoreWebEngine();
        removeSignalCard();
        state.phase = 'idle';
        state.trackKey = null;
        state.url = null;
        state.error = null;
        state.mpv.status = null;
        if (reason) log(`释放：${reason}`);
    };

    const buildEngineConfig = async hifi => {
        const cfg = S();
        let volume = 100;
        let sessionDevice = 'auto';
        try {
            const snap = await hifi.getSnapshot();
            if (snap && typeof snap.volume === 'number') volume = clamp(snap.volume, 0, 100);
            // 设置里没指定设备时沿用会话已有的设备，别把用户在 Folia HiFi 设置里选的那只 DAC 改回 auto。
            if (snap && typeof snap.audioDevice === 'string' && snap.audioDevice.trim() !== '') sessionDevice = snap.audioDevice;
        } catch {
            /* 首次没有会话，取默认 */
        }
        return {
            mpvPath: null, // null = 用 Folia 自己那份 mpv（hifi-runtime）
            audioDevice: String(cfg.device || '').trim() || sessionDevice,
            exclusive: cfg.exclusive === true,
            dsdMode: 'pcm',
            softwareVolume: cfg.softwareVolume === true,
            volume,
            muted: false,
        };
    };

    /** 放弃当前这次接管：把可能已经起播的 mpv 停掉，免得它和恢复后的 Web 引擎一起出声。 */
    const abandonSession = async hifi => {
        liveAttempt = 0;
        state.trackKey = null;
        try {
            await hifi.stop();
        } catch {
            /* ignore */
        }
    };

    /**
     * 预让位：一发现是在线歌就先让 Web 引擎闭嘴，再去拿直链。
     * 从切歌到 mpv 出声有几百毫秒（等直链 + configure + loadfile），
     * 不提前按住的话，这段窗口里听到的就是 Web 引擎那一路 —— 表现是
     * 「开头一秒是别的歌（或上一首的尾巴），之后才对」。
     * 这里只做最轻的一档，重档位留给 attach 里按设置执行。
     */
    const preYield = () => {
        if (state.yield.engaged) return;
        const mode = String(S().yieldMode || 'audio-context');
        if (mode === 'audio-context' && suspendAudioContexts() > 0) {
            state.yield.mode = 'audio-context';
            state.yield.engaged = true;
            return;
        }
        engageDeckGuard('muted');
        state.yield.mode = 'muted';
        state.yield.engaged = true;
    };

    /** 已经一致的引擎参数就别再下发一次：每次 configure 都会碰 mpv，白白拉长空档。 */
    const ensureEngine = async (hifi, wanted, snapBefore = null) => {
        let snap = snapBefore;
        if (!snap) {
            try {
                snap = await hifi.getSnapshot();
            } catch {
                snap = null;
            }
        }
        const same =
            snap &&
            snap.exclusive === wanted.exclusive &&
            String(snap.audioDevice || '') === String(wanted.audioDevice || '');
        if (same) return false;
        await hifi.configure(wanted);
        return true;
    };

    const attach = async (songKey, rawUrl, startAt = null) => {
        if (state.phase === 'attached' && state.songKey === songKey) return;
        const hifi = hifiNs();
        if (!hifi) {
            setFailed('hifi-unavailable', '这一版 Folia 没有可用的 HiFi 会话接口（需要 0.8+）');
            return;
        }

        const filter = String(S().domainFilter || '')
            .split(',')
            .map(s => s.trim().toLowerCase())
            .filter(Boolean);
        const host = hostOf(rawUrl);
        if (filter.length > 0 && !filter.some(f => host === f || host.endsWith(`.${f}`))) {
            state.phase = 'idle';
            log(`直链域名不在白名单，跳过：${host}`);
            return;
        }

        const attempt = ++attemptSeq;
        liveAttempt = attempt;
        const live = () => attempt === liveAttempt;

        stopUrlWatch();
        state.phase = 'attached';
        state.songKey = songKey;
        state.host = host;
        state.fileName = fileNameOf(rawUrl);
        state.url = rawUrl;
        state.error = null;
        state.mismatchLogged = false;

        const playback = folium.playback.getState();
        // 宿主的 position 在切歌瞬间可能还是上一首的（会让我们从新歌中段起播）；
        // deck 自己报的位置才是 Web 引擎真实的播放点。
        const deckPos = Number(startAt);
        const hostPos = Math.max(0, Number(playback.position) || 0);
        let startSec = Number.isFinite(deckPos) && deckPos >= 0 ? deckPos : hostPos;
        const knownDur = Number(state.mpv.durationSec) || 0;
        if (knownDur > 5 && startSec > knownDur - 1) startSec = 0;
        // 自动切歌时宿主和 deck 都可能还停在上一首的中后段：这种位置不可信，从 0 起播。
        // 否则 mpv 一上来就在曲尾，几十毫秒后 EOF —— 表现就是「切歌后没声音，得手动点一下」。
        if (startSec > 8 && hostPos < 3) startSec = 0;
        if (startSec > 8 && Math.abs(startSec - hostPos) > 8) startSec = 0;
        const paused = playback.state !== 'playing';
        const trackKey = newTrackKey(songKey);

        // 先让位，再起 mpv：设备空出来独占才拿得到。
        yieldWebEngine();

        const engineConfig = await buildEngineConfig(hifi);
        if (!live()) return; // 期间又切了歌：这次作废，别去碰新会话
        state.lastConfig = engineConfig;
        try {
            if (await ensureEngine(hifi, engineConfig)) log('引擎参数与设置不符，已下发 configure');
        } catch (error) {
            warn('configure 被拒绝，按当前会话设置继续', error);
        }
        if (!live()) return;

        // 部分平台会校验直链签名，默认原样交给桥；需要强制刷新时才追加参数。
        const targetUrl = S().cacheBust === true ? cacheBust(rawUrl) : rawUrl;

        let result;
        try {
            result = await hifi.load({
                trackKey,
                songKey,
                startSec,
                paused,
                loopFile: false,
                source: { kind: 'navidrome', url: targetUrl, fileName: state.fileName },
            });
        } catch (error) {
            // 被更晚的一次接管取代时，失败只是"上一笔没赶上"，不是真的坏：
            // 这条路径曾经把状态写成 failed，同时让恢复的 Web 引擎和正在出声的 mpv 叠在一起。
            if (!live()) {
                log('上一次载入的结果已被新的接管取代，忽略', { songKey });
                return;
            }
            await abandonSession(hifi);
            restoreWebEngine();
            setFailed('load-threw', `交给 mpv 时出错：${error && error.message ? error.message : String(error)}`);
            return;
        }

        if (!live()) {
            log('上一次载入的结果已被新的接管取代，忽略', { songKey, ok: result && result.ok });
            return;
        }

        if (!result || result.ok !== true) {
            const code = result?.errorCode || 'load-refused';
            const detail = result?.detail ?? null;
            // 'stopped' 通常是宿主自己的切歌流程在这几百毫秒里把会话收了一次（它会 reset HiFi 适配器）。
            // 这种打断值得再试一次，而不是直接判失败、把 Web 引擎放回来和 mpv 叠声。
            if (detail === 'stopped' && state.retryCount < 1) {
                state.retryCount += 1;
                state.phase = 'arming';
                state.trackKey = null;
                log('载入被宿主的切歌流程打断，350ms 后重试一次', { code, detail });
                setTimeout(() => {
                    if (S().enabled === true && state.songKey === songKey) void attach(songKey, rawUrl);
                }, 350);
                return;
            }
            await abandonSession(hifi);
            restoreWebEngine();
            setFailed(code, `mpv 拒绝载入（${code}）`, detail);
            return;
        }

        state.trackKey = trackKey;
        state.loadCount += 1;
        state.attachStartedAt = Date.now();
        state.prevAttachedUrl = rawUrl;
        state.prevSongKey = songKey;
        scheduleSignalScan();
        log('已接管在线直链', { host, trackKey, startSec, paused, detail: result.detail ?? null });

        if (!paused) {
            try {
                await hifi.play();
            } catch (error) {
                warn('play 调用失败', error);
            }
        }

        // 起播对齐：网络首包有延迟，mpv 往往比宿主晚几百毫秒到 1 秒才开声。
        // 这段误差存在时，逐字歌词会整段压平（Folia 的逐字高亮按连续时钟推进）。
        // 开声后补一次 seek 到宿主当前位置，把这段起播误差当场吃掉，别等它慢慢漂回来。
        setTimeout(() => {
            if (attempt !== liveAttempt || state.phase !== 'attached') return;
            let host = {};
            try {
                host = folium.playback.getState() || {};
            } catch {
                host = {};
            }
            if (host.state !== 'playing') return;
            const at = Math.max(0, Number(host.position) || 0);
            try {
                const result = hifi.seek(at);
                if (result && typeof result.catch === 'function') result.catch(() => {});
                noteEvent(`起播对齐：mpv seek 到 ${at.toFixed(1)}s`);
            } catch (error) {
                warn('起播对齐 seek 失败', error);
            }
        }, 800);

        // attach 时宿主可能正处在「切歌的一瞬」（state 还是 paused），于是我们按暂停载入；
        // 之后宿主自己转为 playing 却不会再发事件，mpv 就一直停着 —— 这就是「切歌后无声、手动点一下才响」。
        // 这里补一次核对：宿主在播而 mpv 暂停，就再 play 一次。
        setTimeout(async () => {
            if (attempt !== liveAttempt || state.phase !== 'attached') return;
            try {
                const host = folium.playback.getState();
                if (host.state !== 'playing') return;
                const snap = await hifi.getSnapshot();
                if (!snap || snap.trackKey !== trackKey) return;
                if (snap.paused === true) {
                    log('mpv 还停在暂停，补一次 play');
                    await hifi.play();
                }
            } catch (error) {
                warn('播放状态核对失败', error);
            }
        }, 1200);

        // 抓没抓错 deck：远程流起播后 mpv 才报得出时长，拿它和宿主比一次。
        // 对不上就把这次接管作废、改挑另一个 deck —— 别让界面和声音各放一首。
        setTimeout(async () => {
            if (attempt !== liveAttempt) return;
            try {
                const snap = await hifi.getSnapshot();
                const mpvDur = Number(snap && snap.durationSec);
                const hostDur = Number(folium.playback.getState().duration);
                state.mpvDurationSec = Number.isFinite(mpvDur) && mpvDur > 0 ? mpvDur : null;
                if (!(mpvDur > 5) || !(hostDur > 5)) return;
                if (Math.abs(mpvDur - hostDur) <= 5) return;
                warn('mpv 时长与宿主不一致，判定抓错了 deck', {
                    mpvDur,
                    hostDur,
                    picked: state.deckPick,
                    decks: state.decks,
                });
                await abandonSession(hifi);
                state.phase = 'arming';
                const better = pickDeckUrl();
                if (better && better !== rawUrl) {
                    log('改挑另一个 deck 重试', { url: better.slice(0, 60) });
                    void attach(songKey, better);
                } else {
                    setFailed('deck-mismatch', '两个 deck 都指向别的曲目，暂时放弃直通', `${Math.round(mpvDur)}s vs ${Math.round(hostDur)}s`);
                }
            } catch (error) {
                warn('时长校验失败', error);
            }
        }, 1400);
    };

    /**
     * mpv 已经到末尾、宿主却还在播：把当前这首重新载入一次。
     * 自动切歌最容易走到这里——上一首的会话正好在 EOF，新歌的 load 被它挡了一下。
     */
    let reviving = false;
    const reviveCurrent = async reason => {
        if (reviving || state.phase !== 'attached') return;
        const url = state.url;
        const key = state.songKey;
        if (!url || !key) return;
        reviving = true;
        warn(`mpv 提前到末尾（${reason}），重新载入当前曲目`);
        try {
            liveAttempt = 0;
            state.trackKey = null;
            state.phase = 'arming';
            state.retryCount = 0;
            await attach(key, url, 0);
        } catch (error) {
            warn('重新载入失败', error);
        } finally {
            setTimeout(() => {
                reviving = false;
            }, 1500);
        }
    };

    /* ───────────────────── 时钟与状态同步 ───────────────────── */

    let ignoreSeekUntil = 0;
    /** 我们发起的 seek 会触发宿主的 seeked 事件，别把它再镜像回 mpv 造成二次跳转。 */
    let suppressMirrorUntil = 0;

    /**
     * 时钟校正方向：**让 mpv 跟随宿主**，而不是把宿主拽回 mpv。
     *
     * 宿主那一侧驱动着界面进度、歌词行与逐字高亮。用 `playback.seek()` 去拽宿主，
     * 每拽一次逐字动画就被打断一次，看起来就退化成"一段一段跳"（现场：偏差 1004 ms、歌词不逐字）。
     * 所以：
     *   · 日常偏差 → `hifi.seek(宿主位置)`，界面与歌词完全平滑，声音追上；
     *   · 偏差大到离谱（> 5 s，说明不是同一段音频）→ 才反过来把宿主拉回 mpv。
     */
    const realign = (mpvPos, hostPos) => {
        // 两边根本不是同一首时（deck 抓错、或宿主已经切歌），怎么校正都不对：等时长校验换掉这次接管。
        const hostDur = Number(folium.playback.getState().duration);
        const mpvDur = Number(state.mpv.durationSec ?? state.mpvDurationSec);
        if (mpvDur > 5 && hostDur > 5 && Math.abs(mpvDur - hostDur) > 5) {
            if (!state.mismatchLogged) {
                state.mismatchLogged = true;
                warn('mpv 与宿主的曲目时长不符，暂停时钟校正', { mpvDur, hostDur });
            }
            return;
        }
        const signed = mpvPos - hostPos;
        const drift = Math.abs(signed);
        const tol = clamp(Number(S().driftToleranceMs) || 400, 100, 3000) / 1000;
        state.lastDriftMs = Math.round(drift * 1000);
        if (drift <= tol) return;
        if (nowMs() < ignoreSeekUntil) return;
        if (Date.now() - state.lastRealignAt < 2500) return;
        state.lastRealignAt = Date.now();

        const hifi = hifiNs();
        if (!hifi || state.phase !== 'attached') return;

        if (drift > 5) {
            // 差得太多：这是"另一段内容"，把宿主拉回 mpv 才是对的。
            ignoreSeekUntil = nowMs() + 1500;
            suppressMirrorUntil = nowMs() + 1500;
            try {
                folium.playback.seek(mpvPos);
                noteEvent(`偏差 ${state.lastDriftMs}ms 过大，宿主跟随 mpv`);
            } catch (error) {
                warn('宿主 seek 失败', error);
            }
            return;
        }

        try {
            const result = hifi.seek(Math.max(0, hostPos));
            if (result && typeof result.catch === 'function') result.catch(() => {});
            noteEvent(`mpv 跟随宿主（差 ${state.lastDriftMs}ms）`);
        } catch (error) {
            warn('mpv seek 校正失败', error);
        }
    };

    /* ───────────────────── 事件接线 ───────────────────── */

    const disposers = [];
    const on = disposer => {
        if (typeof disposer === 'function') disposers.push(disposer);
    };

    // 宿主侧播放事件
    on(folium.events.on('playback.songChanged', ({ song }) => {
        void handleSongChanged(song);
    }));

    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    /** 读 mpv 当前进度；会话不是这一条曲目时给 null。 */
    const readSessionPos = async (hifi, trackKey) => {
        try {
            const snap = await hifi.getSnapshot();
            if (!snap || snap.trackKey !== trackKey) return null;
            return typeof snap.positionSec === 'number' ? snap.positionSec : null;
        } catch {
            return null;
        }
    };

    /** 收掉当前会话，按给定位置重新拉起 mpv（恢复播放、会话丢失时用）。 */
    const rebuildSession = async (songKey, url, at) => {
        liveAttempt = 0;
        state.trackKey = null;
        state.phase = 'arming';
        state.retryCount = 0;
        await attach(songKey, url, Math.max(0, Number(at) || 0));
    };

    /**
     * 暂停之后再点播放。
     *
     * 只发一个 play() 是不够的：宿主在暂停期间可能把会话收掉，mpv 也可能停在「末尾/设备丢失」
     * 这种 play 命令救不回来的状态。所以判据不看 paused 字段，而是看**位置有没有真的推进**：
     *
     *   play() → 500ms 读 pos1 → 700ms 读 pos2
     *     pos2 - pos1 > 0.1  → 真的在走，收工
     *     否则               → 重建会话（按宿主当前位置），再核对一次
     *     仍不动             → 回退 Web 引擎出声，并在面板报 resume-failed
     *
     * 最后一档是刻意的：「直通恢复不了」也不能让用户面对一片死寂。
     */
    /**
     * 只跟随：宿主已经说自己在播了，就把 mpv 也放起来。
     * 不做位置校验、不重建会话、不回退——"拉起"是另一条路，只给真实用户操作用。
     */
    const followPlayback = () => {
        const hifi = hifiNs();
        if (!hifi || state.phase !== 'attached') return;
        try {
            const result = hifi.play();
            if (result && typeof result.catch === 'function') result.catch(() => {});
        } catch {
            /* ignore */
        }
    };

    /**
     * 拉起（仅限用户操作）：play() → 位置是否推进 → 重建 → 回退 Web。
     * allowRebuild 为 false 时退化成"只跟随"。
     */
    const ensurePlaying = async (depth = 0, allowRebuild = false) => {
        const hifi = hifiNs();
        if (!hifi) return;
        if (state.phase === 'failed') {
            // 上一轮已经判失败：把当前曲目重新走一遍接管流程。
            void handleSongChanged(folium.playback.getState().song);
            return;
        }
        if (state.phase !== 'attached') return;
        const url = state.url;
        const songKey = state.songKey;
        if (!url || !songKey) return;

        // 没有"允许重建"的授权就只跟随一下，绝不擅自动位置、动会话。
        if (allowRebuild !== true) {
            followPlayback();
            return;
        }

        const host = folium.playback.getState();
        const at = Math.max(0, Number(host.position) || 0);
        // 注意：这里**不再要求** host.state === 'playing'。
        // 宿主的播放状态字段偶尔不跟着更新（按钮都变成 ▶ 了、元素其实已经 play），
        // 而「播放器元素真的开始播」比状态字段可信 —— 下面用位置推进来判断到底有没有响。

        // 长暂停期间已经把设备交还了：直接重建，别在空会话上折腾。
        if (sessionSuspendedByPause) {
            sessionSuspendedByPause = false;
            log('暂停期间会话已交还，按当前位置重建');
            await rebuildSession(songKey, url, at);
            return;
        }

        try {
            await hifi.play();
        } catch (error) {
            warn('play 调用失败', error);
        }

        const trackKey = state.trackKey;
        const startedAttempt = liveAttempt;
        noteEvent(`ensurePlaying d${depth}`);
        const p1 = await readSessionPos(hifi, trackKey);
        await sleep(700);
        const p2 = await readSessionPos(hifi, trackKey);
        noteEvent(`位置 ${p1 === null ? '—' : p1.toFixed(1)} → ${p2 === null ? '—' : p2.toFixed(1)}`);
        // 期间又有更新的一次接管（切歌/重建）：这次判定作废，别去动它的会话。
        if (liveAttempt !== startedAttempt) return;
        if (p1 !== null && p2 !== null && p2 - p1 > 0.1) {
            noteEvent('位置在推进，恢复完成');
            return; // 位置在推进，确实响了
        }

        warn('恢复播放后位置没有推进，重建会话', { p1, p2, depth });
        noteEvent('位置没动，重建会话');
        if (depth < 1) {
            await rebuildSession(songKey, url, at);
            await sleep(1200);
            if (state.phase === 'attached') await ensurePlaying(depth + 1, true);
            return;
        }

        // 两次都没推动：只记一笔，保持现状。
        // 之前这里会 setFailed + restoreWebEngine，结果是 phase 变成 failed，
        // 之后用户再怎么点播放都被 `phase !== 'attached'` 挡住 —— 比没声音更糟。
        warn('恢复播放两次都没让位置推进，先保持现状（会话仍在）', { p1, p2 });
        noteEvent('两次未推进，保持现状（不下线）');
    };

    /** 暂停超过这么久就把设备交还：挂着一个抢独占的 mpv 对别的程序不友好，恢复时重建也更干净。 */
    const PAUSE_RELEASE_MS = 20000;
    let pauseTimer = null;
    let sessionSuspendedByPause = false;

    /** 最近一次用户操作（点击/键盘）、最近一次暂停的时刻，用来识别「宿主状态抖动」。 */
    let lastUserActionAt = 0;
    let lastPauseAt = 0;

    on(folium.events.on('playback.stateChanged', ({ state: playState }) => {
        noteEvent(`宿主状态 ${playState}`);
        const hifi = hifiNs();
        if (!hifi) return;
        if (playState === 'playing') {
            if (pauseTimer !== null) {
                clearTimeout(pauseTimer);
                pauseTimer = null;
            }
            // 刚暂停 3 秒内又收到 playing、而用户没有任何操作：当作宿主状态抖动，不跟着放。
            const userActive = Date.now() - lastUserActionAt < 5000;
            if (lastPauseAt > 0 && Date.now() - lastPauseAt < 3000 && !userActive) {
                noteEvent('暂停后 3 秒内的 playing 被忽略（疑似状态抖动）');
                return;
            }
            followPlayback();
            return;
        }
        if (state.phase !== 'attached') return;
        try {
            if (playState === 'paused') {
                lastPauseAt = Date.now();
                void hifi.pause();
                if (pauseTimer !== null) clearTimeout(pauseTimer);
                pauseTimer = setTimeout(async () => {
                    pauseTimer = null;
                    if (state.phase !== 'attached') return;
                    const host = folium.playback.getState();
                    if (host.state !== 'paused') return;
                    sessionSuspendedByPause = true;
                    log('暂停超过 20 秒，收掉 HiFi 会话把设备交还');
                    try {
                        await hifi.stop();
                    } catch {
                        /* ignore */
                    }
                }, PAUSE_RELEASE_MS);
            } else if (playState === 'stopped') {
                void detach('宿主停止');
            }
        } catch (error) {
            warn('镜像播放状态失败', error);
        }
    }));

    /**
     * 直接听播放器元素本人的 `play` 事件。
     * 宿主的状态字段有时不跟着更新（界面停在暂停），但用户确实点了播放——
     * 此时元素会派发 play。媒体事件不冒泡，所以在捕获阶段接。
     */
    const onDeckPlay = event => {
        const el = event && event.target;
        if (!el || typeof el.hasAttribute !== 'function' || el.tagName !== 'AUDIO') return;
        if (!el.hasAttribute('data-playback-deck')) return;
        noteEvent('deck 播放事件');
        if (pauseTimer !== null) {
            clearTimeout(pauseTimer);
            pauseTimer = null;
        }
        lastPauseAt = 0; // 用户/宿主明确又开始播了，抖动保护作废
        log('播放器元素开始播放，跟进 mpv');
        followPlayback();
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('play', onDeckPlay, true);
    }

    /**
     * 分三级把播放拉起来，每级给 300ms：
     *   ① 官方 `playback.play()`——状态会跟着改，最理想；
     *   ② `playback.toggle()`——有的宿主里 play 被吞、toggle 走另一条通路；
     *   ③ `seek(position + 0.35s)`——一定能出声的那条，但它只让声音出来，
     *      界面可能仍显示暂停（mpv 在播、按钮是 ▶）。
     * 只有键盘（空格/媒体键）会走到这里；鼠标点击已经不再自动拉起。
     */
    const kickstartPlayback = at => {
        const hifi = hifiNs();
        const stateOf = () => {
            try {
                return folium.playback.getState().state;
            } catch {
                return 'unknown';
            }
        };

        const viaSeek = () => {
            noteEvent('改用 seek 拉起（界面状态可能不跟随）');
            try {
                folium.playback.seek(Math.max(0, Number(at) || 0) + 0.35);
            } catch (error) {
                warn('seek 拉起失败', error);
            }
            setTimeout(() => {
                if (state.phase !== 'attached') return;
                const el = deckEls()[0];
                if (el && el.paused !== false) {
                    try {
                        const result = el.play();
                        if (result && typeof result.catch === 'function') result.catch(() => {});
                    } catch {
                        /* ignore */
                    }
                }
                if (hifi) void ensurePlaying(0, true);
            }, 300);
        };

        noteEvent('宿主没响应，逐级尝试拉起');
        try {
            folium.playback.play();
        } catch (error) {
            warn('playback.play() 抛错', error);
        }
        setTimeout(() => {
            if (stateOf() === 'playing') {
                noteEvent('playback.play() 生效');
                return;
            }
            noteEvent('play 未生效，试 toggle');
            try {
                folium.playback.toggle();
            } catch (error) {
                warn('playback.toggle() 抛错', error);
            }
            setTimeout(() => {
                if (stateOf() === 'playing') {
                    noteEvent('toggle 生效');
                    return;
                }
                viaSeek();
            }, 300);
        }, 300);
    };

    /** 拉起过一次之后的冷却（键盘路径用）。 */
    let lastKickAt = 0;

    /**
     * 这个按钮像不像播放页底部那个播放键？
     * 用几何位置把关，而不是 class 名：class 随时会被改，位置（底部、偏左、约 40–80px 的方块）稳得多。
     * 之前没有这层把关，判据只剩「点完没反应 + 是个图标按钮」，于是点收藏、点空白都开始播放。
     */
    const isLikelyTransportButton = button => {
        try {
            if (!button || typeof button.getBoundingClientRect !== 'function') return false;
            const rect = button.getBoundingClientRect();
            if (!rect || !rect.width || !rect.height) return false;
            if (rect.width < 28 || rect.height < 28) return false;
            if (rect.width > 160 || rect.height > 160) return false;
            const vw = (typeof window !== 'undefined' && window.innerWidth) || 0;
            const vh = (typeof window !== 'undefined' && window.innerHeight) || 0;
            if (!vw || !vh) return false;
            const cx = (rect.left + rect.right) / 2 / vw;
            const cy = (rect.top + rect.bottom) / 2 / vh;
            return cx >= 0.18 && cx <= 0.52 && cy >= 0.78;
        } catch {
            return false;
        }
    };

    /**
     * 鼠标点击：宿主响应了就完全跟随；宿主一点没动、而且点的是底部那个播放键 → 才拉起。
     * 「点任意位置都播放」正是因为没有最后这道位置把关。
     */
    const onDocumentClickForPlay = event => {
        const target = event && event.target;
        if (!target || typeof target.closest !== 'function') return;
        const labelled = target.closest('[aria-label]');
        const label = labelled ? String(labelled.getAttribute('aria-label') || '') : '';
        const button = target.closest('button, [role="button"]');
        const cls = typeof target.className === 'string' ? target.className.slice(0, 28) : '';
        noteEvent(`点击 <${target.tagName || '?'}> label=${label || '无'}${cls ? ` class=${cls}` : ''}`);

        let beforeState = 'unknown';
        try {
            beforeState = folium.playback.getState().state;
        } catch {
            beforeState = 'unknown';
        }
        const byLabel = /播放|play/i.test(label) && !/暂停|pause/i.test(label);

        setTimeout(() => {
            if (state.phase !== 'attached') return;
            const hifi = hifiNs();
            if (!hifi) return;
            let host = {};
            try {
                host = folium.playback.getState() || {};
            } catch {
                host = {};
            }
            if (host.state !== beforeState) return; // 宿主处理了这次点击
            if (beforeState === 'playing') return; // 点之前就在播：这是暂停/停止
            if (host.state === 'playing') return;
            const hostDur = Number(host.duration) || 0;
            const currentDeckPlaying = deckEls().some(el => {
                const dur = Number(el.duration) || 0;
                if (hostDur > 5 && dur > 5 && Math.abs(dur - hostDur) > 2) return false;
                return el.paused !== true;
            });
            if (currentDeckPlaying) return;
            if (state.mpv.paused !== true) return; // mpv 已经在走
            if (Date.now() - lastKickAt < 2000) return; // 刚拉过，别和用户抢
            if (!byLabel && !isLikelyTransportButton(button)) return;
            noteEvent('播放键位置命中且宿主无响应，逐级拉起');
            lastKickAt = Date.now();
            lastUserActionAt = Date.now();
            kickstartPlayback(host.position);
        }, 350);
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('click', onDocumentClickForPlay, true);
    }

    /**
     * 键盘入口：空格 / 媒体播放键。
     * 这两个键是「播放/暂停」两用，所以必须比较**按键前后**的宿主状态：
     *   状态变了（playing→paused、paused→playing）→ 宿主自己处理了，绝不插手；
     *   状态没变且按之前不是 playing → 才认为按键被吞了，去拉起。
     * 之前只看「按完在不在播」，于是用空格暂停也会被当成"没响应"而拉起 —— 停不下来。
     */
    let lastUserKeyAt = 0;
    const onUserKey = event => {
        const key = event && (event.key || event.code);
        if (key !== ' ' && key !== 'Spacebar' && key !== 'MediaPlayPause') return;
        if (Date.now() - lastUserKeyAt < 250) return;
        lastUserKeyAt = Date.now();
        noteEvent(`键盘 ${key === ' ' || key === 'Spacebar' ? '空格' : '媒体播放键'}`);

        let beforeState = 'unknown';
        try {
            beforeState = folium.playback.getState().state;
        } catch {
            beforeState = 'unknown';
        }

        setTimeout(() => {
            if (state.phase !== 'attached') return;
            let host = {};
            try {
                host = folium.playback.getState() || {};
            } catch {
                host = {};
            }
            if (host.state !== beforeState) {
                noteEvent('键盘：宿主已处理，不插手');
                return;
            }
            if (beforeState === 'playing') return; // 按之前就在播：这是暂停，别拉回来
            lastUserActionAt = Date.now();
            kickstartPlayback(host.position);
        }, 220);
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('keydown', onUserKey, true);
    }

    on(folium.events.on('playback.seeked', ({ position }) => {
        const hifi = hifiNs();
        if (!hifi || state.phase !== 'attached') return;
        ignoreSeekUntil = nowMs() + 700;
        if (nowMs() < suppressMirrorUntil) return; // 这是我们自己校正打出来的回环
        try {
            void hifi.seek(Math.max(0, Number(position) || 0));
        } catch (error) {
            warn('镜像 seek 失败', error);
        }
    }));

    on(folium.events.on('playback.volumeChanged', () => {
        const cfg = S();
        const hifi = hifiNs();
        if (!hifi || state.phase !== 'attached' || cfg.softwareVolume !== true) return;
        const v = Math.round(clamp(folium.playback.getVolume() ?? 1, 0, 1) * 100);
        void Promise.resolve()
            .then(() => hifi.configure({ ...(state.lastConfig || {}), softwareVolume: true, volume: v }))
            .catch(error => warn('同步音量失败', error));
    }));

    const isOnlineSong = song => {
        if (!song) return false;
        if (!song.source) return false;
        return !OWN_ENGINE_SOURCES.has(song.source);
    };

    const songKeyOf = song => {
        const id = song && song.id != null ? String(song.id) : `${song?.title || ''}|${song?.artist || ''}`;
        return `${song?.source || 'unknown'}:${id}`.slice(0, 200);
    };

    const handleSongChanged = async song => {
        const enabled = S().enabled === true;

        if (!enabled) {
            if (state.phase === 'attached' || state.phase === 'arming') await detach('已关闭在线直通');
            state.phase = 'disabled';
            return;
        }
        if (!isOnlineSong(song)) {
            if (state.phase === 'attached' || state.phase === 'arming') await detach('切到本地或 Navidrome 歌曲');
            state.phase = 'idle';
            state.songKey = null;
            return;
        }
        if (!hifiNs()) {
            setFailed('hifi-unavailable', '这一版 Folia 没有可用的 HiFi 会话接口（需要 0.8+）');
            return;
        }

        const nextKey = songKeyOf(song);
        // 同一首歌宿主会通知多轮（封面、歌词、主题各推一次）。已经在处理就别重来：
        // 重来会把挂起的 load 挤成 LOAD_FAILED，随后恢复的 Web 引擎和正在出声的 mpv 会叠在一起。
        if (nextKey === state.songKey && (state.phase === 'arming' || state.phase === 'attached')) {
            log('同一首在线歌再次通知，保持现状', { song: nextKey, phase: state.phase });
            return;
        }

        // 先把 Web 引擎按住：从这一刻到 mpv 出声之间的空档不该有声音。
        preYield();

        // 真的换歌了：先把旧会话收掉，再等新直链。
        if (state.trackKey) {
            liveAttempt = 0;
            state.trackKey = null;
            try {
                await hifiNs().stop();
            } catch {
                /* ignore */
            }
        }

        state.phase = 'arming';
        state.songKey = nextKey;
        state.error = null;
        state.retryCount = 0;
        state.attachStartedAt = Date.now();
        log('在线歌曲出现，等待直链', { song: state.songKey, source: song.source });

        // 统一走轮询：切歌瞬间唯一可见的 deck 往往还是上一首，宁可多等 120ms 再确认。
        watchForUrl(state.songKey);
    };

    // HiFi 会话推送
    const hifiBind = () => {
        const hifi = hifiNs();
        if (!hifi) return;

        on(hifi.onState(next => {
            if (!next || (state.trackKey && next.trackKey && next.trackKey !== state.trackKey)) return;
            state.mpv = {
                status: next.status ?? null,
                positionSec: next.positionSec ?? 0,
                durationSec: next.durationSec ?? null,
                paused: next.paused !== false,
                audioOutParams: next.audioOutParams ?? null,
                currentAo: next.currentAo ?? null,
                audioDevice: next.audioDevice ?? null,
                exclusive: next.exclusive ?? null,
            };
            if (next.errorCode && next.errorCode !== 'NONE' && next.trackKey && next.trackKey === state.trackKey) {
                // 只认当前这次接管自己的错；上一个失败项残留的 errorCode 不算。
                setFailed(next.errorCode, `HiFi 会话报错：${next.errorCode}`);
            }
            // 会话到末尾、宿主还在播：说明这次自动切歌被上一首的 EOF 卡住了，重新载入当前曲目。
            if (next.status === 'ended' && state.phase === 'attached' && next.trackKey && next.trackKey === state.trackKey) {
                let hostPlaying = false;
                try {
                    hostPlaying = folium.playback.getState().state === 'playing';
                } catch {
                    hostPlaying = false;
                }
                if (hostPlaying) void reviveCurrent('会话已到末尾');
            }
        }));

        on(hifi.onClock(update => {
            if (!update || update.trackKey !== state.trackKey) return;
            state.mpv.positionSec = update.positionSec ?? 0;
            state.mpv.paused = update.paused === true;
            state.sessionPosition = update.positionSec ?? 0;
            const hostState = folium.playback.getState();
            if (hostState.state === 'playing') realign(state.mpv.positionSec, Number(hostState.position) || 0);
        }));

        on(hifi.onError(event => {
            const code = event && (event.code || event.errorCode || 'HIFI_ERROR');
            setFailed(String(code), `mpv 报告：${code}${event && event.detail ? ` — ${event.detail}` : ''}`);
        }));
    };

    /* ─────────── 信号链路弹窗：标注这条曲目的真实输出 ─────────── */

    /**
     * Folia 那个弹窗按内部 playbackRoute 判定：在线歌永远显示「Web 引擎」，
     * 哪怕声音已经从 mpv 出去了。playbackRoute 是宿主内部 store，模组没有写入口，
     * 所以这里只做一件事——在弹窗里补一块说明，讲清这条曲目的真实链路。
     * 宿主原有的标题、卡片、脚注一律不动。
     */
    const SIGNAL_ANCHOR = '只反映 Folia 自己的转码';
    let signalObserver = null;
    let signalCard = null;
    let signalTimer = null;
    let signalScanTimer = null;
    let signalProbeTimer = null;

    const signalRows = () => {
        const out = state.mpv.audioOutParams;
        const ao = state.mpv.currentAo || '—';
        const mode = state.mpv.exclusive === true ? '（独占）' : state.mpv.exclusive === false ? '（共享）' : '';
        return [
            ['实际输出', `${ao}${mode}`],
            ['格式', out ? `${out.samplerate} Hz · ${out.format || '?'} · ${out.channelCount || '?'}ch` : '未上报'],
            ['设备', state.mpv.audioDevice || '—'],
            ['Web 引擎', state.yield.engaged ? `已让位（${state.yield.mode}）` : '仍在输出'],
        ];
    };

    const paintSignalCard = () => {
        if (!signalCard) return;
        if (typeof document !== 'undefined' && document.body && !document.body.contains(signalCard)) {
            // 弹窗被关掉了：卡片已脱离文档，别再空转定时器。
            removeSignalCard();
            return;
        }
        signalCard.replaceChildren();
        const head = document.createElement('div');
        head.textContent = `在线歌曲DAC独占 v${MOD_VERSION} · 本曲实际链路`;
        head.style.cssText = 'font-weight:600;letter-spacing:.2px;margin-bottom:6px;';
        signalCard.append(head);
        for (const [label, value] of signalRows()) {
            const line = document.createElement('div');
            line.style.cssText = 'display:flex;gap:8px;align-items:baseline;';
            const key = document.createElement('span');
            key.textContent = label;
            key.style.cssText = 'flex:0 0 68px;opacity:.55;';
            const val = document.createElement('span');
            val.textContent = value;
            val.style.cssText = 'flex:1 1 auto;word-break:break-all;';
            line.append(key, val);
            signalCard.append(line);
        }
        const note = document.createElement('div');
        note.textContent = '下面那块是 Folia 对 Web 引擎的判定；本曲的声音不经过它。';
        note.style.cssText = 'margin-top:6px;opacity:.5;font-size:11px;';
        signalCard.append(note);
    };

    const removeSignalCard = () => {
        if (signalTimer !== null) {
            clearInterval(signalTimer);
            signalTimer = null;
        }
        if (signalCard) {
            try {
                signalCard.remove();
            } catch {
                /* ignore */
            }
            signalCard = null;
        }
    };

    /**
     * 找「信号链路」弹窗的内容容器。
     * 之前的写法只在 [role="dialog"] 里找，且必须找到含脚注的祖先——两条都不满足就整块放弃，
     * 于是「这里没有框」。现在：dialogs 找不到就回退 body；脚注找不到就退回标题的上级容器。
     */
    const findSignalContainer = () => {
        if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
        const roots = [];
        const dialogs = document.querySelectorAll('[role="dialog"]');
        if (dialogs && dialogs.length > 0) roots.push(...dialogs);
        if (document.body) roots.push(document.body);

        for (const root of roots) {
            if (!root || typeof root.querySelectorAll !== 'function') continue;
            const nodes = root.querySelectorAll('div, p, span, h1, h2, h3, section');
            for (const el of nodes) {
                if (el.childElementCount !== 0) continue;
                const text = el.textContent ? el.textContent.trim() : '';
                if (text !== '信号链路') continue;
                let node = el.parentElement;
                let fallback = null;
                for (let depth = 0; depth < 12 && node; depth += 1) {
                    if (!fallback && node.childElementCount >= 2) fallback = node;
                    if (node.textContent && node.textContent.includes(SIGNAL_ANCHOR)) return node;
                    node = node.parentElement;
                }
                if (fallback && fallback.parentElement) return fallback.parentElement;
                if (fallback) return fallback;
            }
        }
        return null;
    };

    const ensureSignalCard = () => {
        if (typeof document === 'undefined' || !document.body) return;
        if (S().signalOverlay !== true || state.phase !== 'attached') {
            removeSignalCard();
            return;
        }
        if (signalCard && document.body.contains(signalCard)) {
            paintSignalCard();
            return;
        }
        const container = findSignalContainer();
        if (!container) return;
        const card = document.createElement('div');
        card.setAttribute('data-odac-signal', '1');
        card.style.cssText = [
            'margin:12px 0 4px',
            'padding:10px 12px',
            'border-radius:12px',
            'background:rgba(110,231,168,.10)',
            'box-shadow:inset 0 0 0 1px rgba(110,231,168,.35)',
            'font-size:12px',
            'line-height:1.6',
            'color:inherit',
        ].join(';');
        container.append(card);
        signalCard = card;
        paintSignalCard();
        if (signalTimer === null) signalTimer = setInterval(paintSignalCard, 600);
    };

    const scheduleSignalScan = () => {
        if (signalScanTimer !== null) return;
        signalScanTimer = setTimeout(() => {
            signalScanTimer = null;
            ensureSignalCard();
        }, 200);
    };

    const onDocumentClick = () => scheduleSignalScan();

    const startSignalWatcher = () => {
        if (typeof document === 'undefined') return;
        // 只盯 body 的直接子节点：模态是 portal，挂载/卸载都在这一层。
        // 不用 subtree，否则歌词与频谱每帧的 DOM 变动都会把扫描排起来。
        if (typeof MutationObserver === 'function' && document.body) {
            signalObserver = new MutationObserver(() => scheduleSignalScan());
            signalObserver.observe(document.body, { childList: true });
        }
        if (typeof document.addEventListener === 'function') {
            document.addEventListener('click', onDocumentClick, true);
        }
        // 兜底探针：弹窗若是「已存在只是切换显示」而不产生 DOM 增删，MutationObserver 就看不到；
        // 每 1.5 秒轻量确认一次（只在接管中、且卡片不在文档里时才真的扫）。
        if (signalProbeTimer === null) {
            signalProbeTimer = setInterval(() => {
                if (state.phase !== 'attached' || S().signalOverlay !== true) return;
                if (signalCard && document.body && document.body.contains(signalCard)) return;
                ensureSignalCard();
            }, 1500);
        }
    };

    const stopSignalWatcher = () => {
        if (signalObserver) {
            try {
                signalObserver.disconnect();
            } catch {
                /* ignore */
            }
            signalObserver = null;
        }
        if (signalProbeTimer !== null) {
            clearInterval(signalProbeTimer);
            signalProbeTimer = null;
        }
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('click', onDocumentClick, true);
        }
        if (signalScanTimer !== null) {
            clearTimeout(signalScanTimer);
            signalScanTimer = null;
        }
        removeSignalCard();
    };

    /* ───────────────────── UI：状态面板 ───────────────────── */

    const panelTab = folium.registries.playerPanelTabs.register({
        id: 'status',
        label: { 'zh-CN': '在线直通', en: 'Online DAC' },
        order: 620,
        mount(container) {
            const css = `
                display:flex;flex-direction:column;gap:10px;padding:12px;font-size:12px;line-height:1.55;
                color:var(--folium-text,#e8e8ec);font-family:inherit;
            `;
            const row = (label, value, tone) => {
                const line = document.createElement('div');
                line.style.cssText = 'display:flex;gap:8px;align-items:baseline;';
                const k = document.createElement('span');
                k.textContent = label;
                k.style.cssText = 'flex:0 0 92px;color:var(--folium-muted,#9a9aa6);';
                const v = document.createElement('span');
                v.textContent = value;
                v.style.cssText = `flex:1 1 auto;word-break:break-all;${tone === 'ok' ? 'color:#6ee7a8;' : tone === 'bad' ? 'color:#f28b82;' : ''}`;
                line.append(k, v);
                return line;
            };
            const box = document.createElement('div');
            box.style.cssText = css;
            const title = document.createElement('div');
            title.textContent = `在线歌曲DAC独占 v${MOD_VERSION}`;
            title.style.cssText = 'font-size:13px;font-weight:600;letter-spacing:.2px;';
            const sub = document.createElement('div');
            sub.textContent = '在线歌曲 → mpv → WASAPI → DAC';
            sub.style.cssText = 'color:var(--folium-muted,#9a9aa6);margin-top:-6px;';
            const body = document.createElement('div');
            body.style.cssText = 'display:flex;flex-direction:column;gap:4px;';
            box.append(title, sub, body);
            container.append(box);

            const tone = () => (state.phase === 'attached' ? 'ok' : state.phase === 'failed' ? 'bad' : '');
            const paint = () => {
                const out = state.mpv.audioOutParams;
                const fmt = out ? `${out.samplerate} Hz · ${out.format || '?'} · ${out.channelCount || '?'}ch` : '未上报';
                let hostDur = 0;
                try {
                    hostDur = Number(folium.playback.getState().duration) || 0;
                } catch {
                    hostDur = 0;
                }
                const mpvDur = Number(state.mpv.durationSec ?? state.mpvDurationSec);
                const durText = `${Number.isFinite(mpvDur) && mpvDur > 0 ? mpvDur.toFixed(1) : '—'} / 宿主 ${hostDur > 0 ? hostDur.toFixed(1) : '—'}`;
                const durTone = Number.isFinite(mpvDur) && mpvDur > 5 && hostDur > 5 && Math.abs(mpvDur - hostDur) > 5 ? 'bad' : '';
                body.replaceChildren(
                    row('状态', `${state.phase}${state.error ? `（${state.error.code}${state.error.detail ? ` / ${state.error.detail}` : ''}）` : ''}`, tone()),
                    row('曲目', state.songKey || '—'),
                    row('直链', state.host ? `${state.host}/${state.fileName}` : '—'),
                    row('mpv 输出', `${state.mpv.currentAo || '—'} ${state.mpv.exclusive ? '（独占）' : '（共享）'}`),
                    row('输出格式', fmt),
                    row('mpv 位置', `${Number(state.mpv.positionSec || 0).toFixed(1)}s${state.mpv.paused ? '（暂停）' : ''} · ${state.mpv.status || '—'}`),
                    row('时长', durText, durTone),
                    row('deck 候选', describeDecks().join(' · ') || '—'),
                    row('设备', state.mpv.audioDevice || '—'),
                    row('Web 让位', `${state.yield.mode || '—'}${state.yield.engaged ? ' 已挂起' : ''} · AC ${state.yield.suspended}/${state.yield.audioContexts}`),
                    row('时钟偏差', `${state.lastDriftMs} ms`),
                );
                const timeline = document.createElement('div');
                timeline.style.cssText =
                    'margin-top:8px;padding-top:8px;border-top:1px solid rgba(255,255,255,.10);font-size:11px;line-height:1.55;opacity:.7;white-space:pre-wrap;word-break:break-all;';
                timeline.textContent = state.timeline.length
                    ? state.timeline
                          .slice(-6)
                          .map(line => `· ${line}`)
                          .join('\n')
                    : '· 暂无事件';
                body.append(timeline);
            };
            paint();
            const timer = setInterval(paint, 700);

            return () => {
                clearInterval(timer);
                box.remove();
            };
        },
    });

    /* ───────────────────── 命令 ───────────────────── */

    folium.registries.commands.register({
        id: 'toggle',
        label: { 'zh-CN': '在线直通：开关', en: 'Online DAC: toggle' },
        description: { 'zh-CN': '切换在线歌曲是否交给 HiFi 引擎独占输出', en: 'Toggle handing online songs to the HiFi engine' },
        run() {
            const next = S().enabled !== true;
            section.settings.set({ enabled: next });
            if (!next) void detach('命令关闭');
            else void handleSongChanged(folium.playback.getState().song);
            return next ? '在线直通已开启' : '在线直通已关闭（回到 Web 引擎）';
        },
    });

    folium.registries.commands.register({
        id: 'diagnose',
        label: { 'zh-CN': '在线直通：诊断', en: 'Online DAC: diagnose' },
        description: { 'zh-CN': '报告当前的直链、让位结果、mpv 输出格式与时钟偏差', en: 'Report the stream URL, yield result, mpv output format and clock drift' },
        async run() {
            const hifi = hifiNs();
            let runtime = '不可用';
            let devices = '—';
            if (hifi) {
                try {
                    const status = await hifi.getRuntimeStatus();
                    runtime = status ? `${status.available ? '可用' : '不可用'} ${status.version || ''} ${status.path || ''}`.trim() : '未知';
                } catch (error) {
                    runtime = `查询失败：${error && error.message}`;
                }
                try {
                    const list = await hifi.listDevices();
                    devices = Array.isArray(list) ? list.map(d => d.name || d.device || d).join(', ') : '—';
                } catch {
                    devices = '查询失败';
                }
            }
            const out = state.mpv.audioOutParams;
            let mainEnv = '主进程未响应';
            try {
                const report = await folium.rpc.call('env.report');
                if (report) {
                    mainEnv = `${report.mpvVersion || '未检测到 mpv'}${report.mpvPath ? ` @ ${report.mpvPath}` : ''}；设备表 ${Array.isArray(report.devices) ? report.devices.length : 0} 个；main v${report.version}`;
                }
            } catch (error) {
                mainEnv = `主进程调用失败：${error && error.message ? error.message : String(error)}`;
            }
            return [
                `阶段：${state.phase}`,
                `曲目：${state.songKey || '—'}`,
                `直链：${state.url ? `${state.host}/${state.fileName}` : '—'}`,
                `mpv 运行时：${runtime}`,
                `主进程：${mainEnv}`,
                `输出：${state.mpv.currentAo || '—'} ${state.mpv.exclusive ? '独占' : '共享'} / ${out ? `${out.samplerate}Hz ${out.format} ${out.channelCount}ch` : '未上报'}`,
                `Web 让位：${state.yield.mode || '—'}，挂起 AudioContext ${state.yield.suspended}/${state.yield.audioContexts}，deck 静音=${state.yield.deckMuted}，deck 空转=${state.yield.deckPaused}`,
                `时钟偏差：${state.lastDriftMs}ms`,
                `deck 候选：${state.decks.length ? state.decks.join(' · ') : '—'}（选中 ${state.deckPick ? state.deckPick.slice(0, 72) : '—'}）`,
                `被排除：${state.rejects && state.rejects.length ? state.rejects.join(' · ') : '无'}`,
                `最近事件：\n${state.timeline.length ? state.timeline.join('\n') : '无'}`,
                `时长比对：mpv ${state.mpv.durationSec ?? state.mpvDurationSec ?? '—'}s / 宿主 ${folium.playback.getState().duration ?? '—'}s`,
                `本次载入次数：${state.loadCount}`,
                `设备表：${devices}`,
                state.error ? `最近错误：${state.error.code} — ${state.error.message}${state.error.detail ? `（detail: ${state.error.detail}）` : ''}` : '最近错误：无',
            ].join('\n');
        },
    });

    folium.registries.commands.register({
        id: 'refresh-devices',
        label: { 'zh-CN': '在线直通：刷新设备列表', en: 'Online DAC: refresh devices' },
        description: {
            'zh-CN': '重新读取本机播放设备，更新「输出设备」下拉（插拔 DAC 后用）',
            en: 'Re-read the output devices on this machine and update the dropdown',
        },
        async run() {
            const count = await refreshDevices({ announce: true });
            return count > 0 ? `已读取 ${count} 个输出设备，去设置里选` : '没读到设备：先在 Folia 里正常播一首让 mpv 跑起来一次';
        },
    });

    folium.registries.commands.register({
        id: 'probe-device',
        label: { 'zh-CN': '在线直通：设备独占自检', en: 'Online DAC: probe device' },
        description: {
            'zh-CN': '对「输出设备」选中的那只 DAC 真的开一次独占输出（0.4 秒静音），读回 mpv 实际协商到的格式',
            en: 'Really open an exclusive stream on the selected DAC (0.4 s of silence) and report the format mpv negotiated',
        },
        async run() {
            const device = String(S().device || '');
            let result = null;
            try {
                result = await folium.rpc.call('device.probe', { device, exclusive: true });
            } catch (error) {
                return `自检调用失败：${error && error.message ? error.message : String(error)}`;
            }
            if (!result) return '主进程没有响应';
            if (result.ok) return `独占成功\n${result.line}\n设备：${result.device}`;
            const raw = result.line || result.code || '未知原因';
            const hints = !device
                ? '\n提示：先在下拉里选具体的 DAC，不要用 auto。'
                : '\n提示：这只设备可能被别的程序独占着，或它本身是虚拟/混音设备（Voicemeeter、虚拟声卡、蓝牙）。';
            return `独占失败：${raw}${hints}`;
        },
    });

    folium.registries.commands.register({
        id: 'devices',
        label: { 'zh-CN': '在线直通：列出 DAC 设备', en: 'Online DAC: list devices' },
        description: { 'zh-CN': '列出 mpv 能看到的输出设备，填进「输出设备」设置', en: 'List the output devices mpv can see' },
        async run() {
            const hifi = hifiNs();
            if (!hifi) return '没有可用的 HiFi 会话接口';
            const list = await hifi.listDevices();
            if (!Array.isArray(list) || list.length === 0) return '设备表为空：先在 Folia 设置 → 播放控制里让 mpv 跑起来一次';
            return list.map(d => `${d.name}${d.description ? ` — ${d.description}` : ''}`).join('\n');
        },
    });

    folium.registries.commands.register({
        id: 'release',
        label: { 'zh-CN': '在线直通：交还设备', en: 'Online DAC: release device' },
        description: { 'zh-CN': '立刻停止 mpv、恢复 Web 引擎（排查双声或设备被占用时用）', en: 'Stop mpv and give the device back to the web engine' },
        async run() {
            await detach('命令交还');
            return '已交还输出设备，Web 引擎恢复';
        },
    });

    /* ───────────────────── 启动 ───────────────────── */

    patchAudioContext();
    patchMediaPrototype();
    hifiBind();
    startSignalWatcher();

    // 先建设置段（device 下拉此刻只有 auto），再异步读一次本机设备表，读到就重注册。
    registerBridgeSection();
    void refreshDevices();

    // 启动时如果正在播在线歌，直接接上。
    const bootSong = folium.playback.getState().song;
    if (S().enabled === true && isOnlineSong(bootSong)) void handleSongChanged(bootSong);
    else state.phase = S().enabled === true ? 'idle' : 'disabled';

    log(`已加载 v${MOD_VERSION}`, { hifi: Boolean(hifiNs()), folio: folium.host && folium.host.folia });

    return () => {
        // 模组停用：一定要把设备与 Web 引擎还回去。
        for (const dispose of disposers.splice(0)) {
            try {
                dispose();
            } catch {
                /* ignore */
            }
        }
        stopUrlWatch();
        if (deckGuardTimer !== null) {
            clearInterval(deckGuardTimer);
            deckGuardTimer = null;
        }
        if (virtualDeckTimer !== null) {
            clearInterval(virtualDeckTimer);
            virtualDeckTimer = null;
        }
        const hifi = hifiNs();
        if (hifi) {
            void Promise.resolve()
                .then(() => hifi.stop())
                .catch(() => {});
        }
        restoreWebEngine();
        stopSignalWatcher();
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('play', onDeckPlay, true);
            document.removeEventListener('click', onDocumentClickForPlay, true);
            document.removeEventListener('keydown', onUserKey, true);
        }
        unpatchMediaPrototype();
        unpatchAudioContext();
        try {
            panelTab.unregister();
        } catch {
            /* ignore */
        }
        log('已卸载，设备已交还');
    };
}
