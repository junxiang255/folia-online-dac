'use strict';

/**
 * 在线直通桥 / main 入口（Folia 主进程，Node）
 *
 * 职责只有三件：
 *   1. 探测环境：Folia 自带的 mpv 在哪、什么版本、能列出哪些输出设备；
 *   2. 直连兜底：万一某一版 Folia 的 preload 不再暴露 hifi 命名空间，本模组自己
 *      拉起同一份 mpv（WASAPI 独占 + 命名管道 IPC）接管在线直链；
 *   3. 诊断落盘：把一次排查需要的全部事实写进模组数据目录。
 *
 * 正常路径不放这里：client 直接调 Folia 的 hifi:load 更好（它带 sourceBridge、
 * 设备校验与状态广播），本文件只在需要时被 client 用 folium.rpc.call 唤醒。
 */

const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const BASE_ARGS = [
    '--idle=yes',
    '--no-config',
    '--no-video',
    '--audio-display=no',
    '--load-scripts=no',
    '--ytdl=no',
    '--osc=no',
    '--input-default-bindings=no',
    '--input-terminal=no',
    '--input-media-keys=no',
    '--media-controls=no',
    '--terminal=no',
    '--msg-level=all=warn',
    '--keep-open=yes',
    '--gapless-audio=weak',
    '--prefetch-playlist=yes',
    '--replaygain=no',
    '--af=',
    '--audio-pitch-correction=no',
    '--audio-normalize-downmix=no',
    '--audio-channels=auto',
    '--volume=100',
    '--volume-max=100',
    '--audio-fallback-to-null=no',
    '--audio-client-name=online-dac-bridge',
];

const OBSERVED = ['time-pos', 'pause', 'duration', 'eof-reached', 'audio-out-params', 'current-ao', 'audio-device'];

/** Folia 下载的 mpv 运行时：%APPDATA%\Folia\hifi-runtime\mpv\<version>\mpv.exe */
const findMpv = () => {
    const candidates = [];
    const appData = process.env.APPDATA;
    if (appData) {
        const root = path.join(appData, 'Folia', 'hifi-runtime', 'mpv');
        try {
            if (fs.existsSync(root)) {
                const versions = fs
                    .readdirSync(root)
                    .filter(v => fs.existsSync(path.join(root, v, 'mpv.exe')))
                    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
                for (const v of versions) candidates.push(path.join(root, v, 'mpv.exe'));
            }
        } catch {
            /* 目录读不到就继续找别的 */
        }
    }
    const local = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'mpv', 'mpv.exe');
    if (local) candidates.push(local);
    for (const c of candidates) {
        try {
            if (fs.existsSync(c)) return c;
        } catch {
            /* ignore */
        }
    }
    return null;
};

const quote = value => (/[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value);

/** 跑一次 mpv 的只读子命令（--version / --audio-device=help），带超时。 */
const runMpv = (exe, args, timeoutMs = 8000) =>
    new Promise(resolve => {
        let out = '';
        let err = '';
        let settled = false;
        const done = result => {
            if (settled) return;
            settled = true;
            resolve(result);
        };
        let child;
        try {
            child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (error) {
            done({ ok: false, code: 'SPAWN_FAILED', detail: String(error && error.message) });
            return;
        }
        const timer = setTimeout(() => {
            try {
                child.kill();
            } catch {
                /* ignore */
            }
            done({ ok: false, code: 'TIMEOUT', stdout: out, stderr: err });
        }, timeoutMs);
        child.stdout.on('data', chunk => {
            out += String(chunk);
        });
        child.stderr.on('data', chunk => {
            err += String(chunk);
        });
        child.on('error', error => {
            clearTimeout(timer);
            done({ ok: false, code: 'SPAWN_FAILED', detail: String(error && error.message) });
        });
        child.on('close', code => {
            clearTimeout(timer);
            done({ ok: code === 0, code: code === 0 ? 'OK' : `EXIT_${code}`, stdout: out, stderr: err });
        });
    });

/** 解析 `mpv --audio-device=help` 的设备表。 */
const parseDevices = text =>
    String(text || '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .map(line => {
            const m = line.match(/^'([^']+)'(?:\s*\((.+)\))?$/);
            if (!m) return null;
            return { name: m[1], description: m[2] || '' };
        })
        .filter(Boolean);

/**
 * 直连 mpv 会话：命名管道 IPC，JSON 行协议。只在 client 拿不到 window.electron.hifi 时使用。
 */
const createDirectSession = deps => {
    const { log } = deps;
    let proc = null;
    let socket = null;
    let requestId = 0;
    const pending = new Map();
    const state = {
        running: false,
        positionSec: 0,
        durationSec: null,
        paused: true,
        audioOutParams: null,
        currentAo: null,
        audioDevice: null,
        exclusive: null,
        error: null,
    };
    let pipePath = null;

    const send = (command, timeoutMs = 5000) =>
        new Promise((resolve, reject) => {
            if (!socket || socket.destroyed) {
                reject(new Error('mpv IPC 未连接'));
                return;
            }
            requestId += 1;
            const id = requestId;
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(new Error(`mpv IPC 超时：${JSON.stringify(command)}`));
            }, timeoutMs);
            pending.set(id, { resolve, reject, timer });
            try {
                socket.write(`${JSON.stringify({ command, request_id: id })}\n`);
            } catch (error) {
                clearTimeout(timer);
                pending.delete(id);
                reject(error);
            }
        });

    const setProp = (name, value) => send(['set_property', name, value]).catch(error => log('warn', `set_property ${name} 失败`, String(error)));

    const onLine = line => {
        let msg;
        try {
            msg = JSON.parse(line);
        } catch {
            return;
        }
        if (msg.event === 'property-change' && msg.name) {
            switch (msg.name) {
                case 'time-pos':
                    if (typeof msg.data === 'number') state.positionSec = msg.data;
                    break;
                case 'duration':
                    state.durationSec = typeof msg.data === 'number' ? msg.data : null;
                    break;
                case 'pause':
                    state.paused = msg.data !== false;
                    break;
                case 'audio-out-params':
                    state.audioOutParams = msg.data || null;
                    break;
                case 'current-ao':
                    state.currentAo = typeof msg.data === 'string' ? msg.data : null;
                    break;
                case 'audio-device':
                    state.audioDevice = typeof msg.data === 'string' ? msg.data : null;
                    break;
                default:
                    break;
            }
            return;
        }
        if (msg.event === 'end-file' && msg.reason === 'error') {
            state.error = `end-file:${msg.reason}`;
            return;
        }
        if (typeof msg.request_id === 'number' && pending.has(msg.request_id)) {
            const entry = pending.get(msg.request_id);
            pending.delete(msg.request_id);
            clearTimeout(entry.timer);
            if (msg.error && msg.error !== 'success') entry.reject(new Error(String(msg.error)));
            else entry.resolve(msg.data);
        }
    };

    const start = async ({ exclusive, audioDevice }) => {
        if (proc) return;
        const exe = findMpv();
        if (!exe) throw new Error('找不到 mpv：先在 Folia 设置里下载或指定 mpv');
        pipePath = `\\\\.\\pipe\\online-dac-bridge-${process.pid}-${Date.now().toString(36)}`;
        const args = [
            ...BASE_ARGS,
            '--audio-device=auto',
            `--audio-exclusive=${exclusive === false ? 'no' : 'yes'}`,
            `--input-ipc-server=${pipePath}`,
        ];
        log('info', '直连 mpv 启动', `${exe} ${args.join(' ')}`);
        proc = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        state.running = true;
        proc.stderr.on('data', chunk => {
            const text = String(chunk).trim();
            if (text) log('warn', 'mpv', text.slice(0, 400));
        });
        proc.on('close', () => {
            state.running = false;
            proc = null;
            socket = null;
            for (const [, entry] of pending) {
                clearTimeout(entry.timer);
                entry.reject(new Error('mpv 已退出'));
            }
            pending.clear();
        });

        await new Promise((resolve, reject) => {
            const deadline = Date.now() + 6000;
            const attempt = () => {
                const sock = net.connect(pipePath);
                sock.once('connect', () => {
                    socket = sock;
                    let buffer = '';
                    sock.on('data', chunk => {
                        buffer += String(chunk);
                        let idx;
                        while ((idx = buffer.indexOf('\n')) >= 0) {
                            const line = buffer.slice(0, idx).trim();
                            buffer = buffer.slice(idx + 1);
                            if (line) onLine(line);
                        }
                    });
                    sock.on('error', error => log('warn', 'mpv IPC 错误', String(error))); 
                    resolve();
                });
                sock.once('error', () => {
                    sock.destroy();
                    if (Date.now() > deadline) reject(new Error('连不上 mpv 的命名管道'));
                    else setTimeout(attempt, 150);
                });
            };
            attempt();
        });

        for (let i = 0; i < OBSERVED.length; i += 1) {
            await send(['observe_property', i + 1, OBSERVED[i]]).catch(() => {});
        }
        const device = String(audioDevice || '').trim();
        if (device && device !== 'auto') {
            await setProp('audio-device', device);
            state.audioDevice = device;
        }
        state.exclusive = exclusive !== false;
    };

    const load = async ({ url, startSec, paused }) => {
        await send(['loadfile', url, 'replace']);
        const start = Number(startSec);
        if (Number.isFinite(start) && start > 0.05) {
            await send(['seek', start, 'absolute']);
        }
        state.paused = paused === true;
        if (paused !== true) await send(['set_property', 'pause', false]).catch(() => {});
    };

    const stop = async () => {
        if (!proc) return;
        try {
            await send(['quit'], 1500);
        } catch {
            /* ignore */
        }
        setTimeout(() => {
            if (proc) {
                try {
                    proc.kill();
                } catch {
                    /* ignore */
                }
                proc = null;
                state.running = false;
            }
        }, 1800);
    };

    return {
        start,
        load,
        stop,
        play: () => setProp('pause', false),
        pause: () => setProp('pause', true),
        seek: seconds => send(['seek', Number(seconds) || 0, 'absolute']),
        state: () => ({ ...state }),
    };
};

module.exports = function activate(api) {
    const log = (level, message, details) => {
        try {
            if (level === 'error') api.log.error(`[odac-main] ${message}`, details);
            else if (level === 'warn') api.log.warn(`[odac-main] ${message}`, details);
            else api.log.info(`[odac-main] ${message}`, details);
        } catch {
            /* ignore */
        }
    };

    const direct = createDirectSession({ log });

    /** 一次把排查要的事实全拿到。 */
    const envReport = async () => {
        const mpvPath = findMpv();
        let version = null;
        let devices = [];
        if (mpvPath) {
            const v = await runMpv(mpvPath, ['--version']);
            if (v.ok) version = (String(v.stdout).split(/\r?\n/)[0] || '').trim();
            const d = await runMpv(mpvPath, ['--audio-device=help']);
            devices = parseDevices(d.ok ? d.stdout : d.stderr);
        }
        return {
            mod: api.manifest.id,
            version: api.manifest.version,
            folia: api.host && api.host.folia,
            platform: process.platform,
            arch: process.arch,
            mpvPath,
            mpvVersion: version,
            devices,
            directState: direct.state(),
        };
    };

    /** 一段静音 PCM：自检时真的开一次输出，但不吵耳朵。 */
    const silenceWav = (seconds = 0.4, sampleRate = 48000) => {
        const channels = 2;
        const bits = 16;
        const bytesPerSample = bits / 8;
        const frames = Math.floor(sampleRate * seconds);
        const dataSize = frames * channels * bytesPerSample;
        const buffer = Buffer.alloc(44 + dataSize);
        buffer.write('RIFF', 0);
        buffer.writeUInt32LE(36 + dataSize, 4);
        buffer.write('WAVE', 8);
        buffer.write('fmt ', 12);
        buffer.writeUInt32LE(16, 16);
        buffer.writeUInt16LE(1, 20);
        buffer.writeUInt16LE(channels, 22);
        buffer.writeUInt32LE(sampleRate, 24);
        buffer.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
        buffer.writeUInt16LE(channels * bytesPerSample, 32);
        buffer.writeUInt16LE(bits, 34);
        buffer.write('data', 36);
        buffer.writeUInt32LE(dataSize, 40);
        return buffer; // data 区全 0 = 静音
    };

    /**
     * 设备自检：用同一份 mpv 对指定设备真的开一次输出（0.4 秒静音），
     * 再从 mpv 自己的日志里读回它实际协商到的格式。
     * 独占能拿到设备时会看到 `s16 @ 44100hz (exclusive) -> ok` 这样的行；
     * 共享则会被拉成设备的混音格式（常见是 float @ 48k/384k），那就是「被重采样」的直接证据。
     */
    const probeDevice = async ({ device, exclusive = true } = {}) => {
        const exe = findMpv();
        if (!exe) return { ok: false, code: 'MPV_NOT_FOUND' };
        const workDir = api.storage.paths.cache;
        try {
            fs.mkdirSync(workDir, { recursive: true });
        } catch (error) {
            return { ok: false, code: 'NO_CACHE_DIR', detail: String(error && error.message) };
        }
        const wavPath = path.join(workDir, 'probe-silence.wav');
        const logPath = path.join(workDir, `probe-${Date.now().toString(36)}.log`);
        try {
            if (!fs.existsSync(wavPath)) fs.writeFileSync(wavPath, silenceWav());
        } catch (error) {
            return { ok: false, code: 'WRITE_FAILED', detail: String(error && error.message) };
        }
        const target = String(device || '').trim() || 'auto';
        const args = [
            '--no-config',
            '--no-video',
            '--idle=no',
            '--really-quiet',
            ...(process.platform === 'win32' ? ['--ao=wasapi'] : []),
            `--audio-device=${target}`,
            `--audio-exclusive=${exclusive === false ? 'no' : 'yes'}`,
            '--length=0.4',
            `--log-file=${logPath}`,
            '--msg-level=ao=v',
            wavPath,
        ];
        const result = await runMpv(exe, args, 15000);
        let text = '';
        try {
            text = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
            if (fs.existsSync(logPath)) fs.unlinkSync(logPath);
        } catch {
            text = '';
        }
        const match = text.match(/\[ao\/[^\]]+\] Trying (.+?) -> (ok|failed)/);
        const line = match ? `${match[1]} -> ${match[2]}` : null;
        const opened = Boolean(match && match[2] === 'ok');
        if (!line) log('warn', '设备自检没读到 ao 协商行', String(result.stderr || '').slice(-400));
        return {
            ok: opened,
            device: target,
            exclusive: exclusive !== false,
            line,
            exitCode: result.code,
            detail: opened ? null : String(result.stderr || '').slice(-600) || null,
        };
    };

    const writeReport = async () => {        const report = await envReport();
        const target = path.join(api.storage.paths.data, 'diagnosis.json');
        const payload = { at: new Date().toISOString(), ...report };
        try {
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, JSON.stringify(payload, null, 2), 'utf8');
            log('info', '诊断已写入', target);
            return target;
        } catch (error) {
            log('error', '诊断写盘失败', String(error));
            return null;
        }
    };

    api.rpc.handle('env.report', async () => envReport());
    api.rpc.handle('env.devices', async () => (await envReport()).devices);
    api.rpc.handle('env.writeReport', async () => writeReport());
    api.rpc.handle('device.probe', async request => probeDevice(request || {}));

    api.rpc.handle('direct.start', async options => {
        try {
            await direct.start(options || {});
            return { ok: true, state: direct.state() };
        } catch (error) {
            return { ok: false, error: String(error && error.message) };
        }
    });
    api.rpc.handle('direct.load', async request => {
        try {
            await direct.load(request || {});
            return { ok: true, state: direct.state() };
        } catch (error) {
            return { ok: false, error: String(error && error.message) };
        }
    });
    api.rpc.handle('direct.control', async ({ action, value } = {}) => {
        try {
            if (action === 'play') await direct.play();
            else if (action === 'pause') await direct.pause();
            else if (action === 'seek') await direct.seek(value);
            else if (action === 'stop') await direct.stop();
            return { ok: true, state: direct.state() };
        } catch (error) {
            return { ok: false, error: String(error && error.message) };
        }
    });
    api.rpc.handle('direct.state', async () => direct.state());

    api.onDispose(() => {
        void direct.stop();
    });

    log('info', 'main 入口就绪', { mpv: findMpv() });
};
