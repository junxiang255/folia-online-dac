# 在线歌曲DAC独占 · online-dac-bridge

Folia 播放器模组。让**在线歌曲**也走 HiFi 引擎：把流媒体直链交给 mpv，以 WASAPI 独占直接送到 DAC，
Web 引擎退居时钟与歌词。

`Folia ≥ 0.8` · Windows / macOS · MIT · v0.1.27

![在线歌曲DAC独占：Folia 的信号链路弹窗里，插件标出本曲实际走的是 mpv + WASAPI 独占](docs/screenshot-signal-path.png)

> **不会进模组市场，仅供本地使用。**
>
> 本模组依赖 Folia preload 暴露的 `window.electron.hifi`（Folium 契约之外的通道）、包装
> `HTMLMediaElement.prototype.play`、并读取宿主播放器元素的 `data-playback-deck` / 「信号链路」弹窗。
> 这几项在 folium-compound 的审查里都是红线，所以提交被拒（[folium-compound#239](https://github.com/chthollyphile/folium-compound/issues/239)，已关闭）。
>
> 不借私有通道，「在线歌走 DAC」这件事做不出来——两条音频输出路径（Web Audio / 宿主自己的 mpv 会话）都在宿主内部，
> Folium 目前一个都没对外开放。上游接口需求已提交：[folia-major#1378](https://github.com/chthollyphile/folia-major/issues/1378)
> （`folium.hifi.load({ url })` + 让 `playbackRoute` 可被模组请求为 `hifi`）。
> 接口落地后，这个模组可以只依赖公开 API 重做一版并重新提交。


> Folia 官方对 HiFi 直通的定位是「本地文件和 Navidrome」；在线歌曲始终走 Web Audio。
> 这个模组补的就是这一段。

## 它不做什么

- **不修改 Folia 本体**：不替换、不注入 app.asar 里的任何文件。全部通过 Folium 1.6 的公开接口
  （注册表、事件总线、`folium.playback`、`folium.rpc`）以及 preload 已经暴露的 `window.electron.hifi` 完成。
- **不碰宿主 UI**，唯一的例外是「信号链路」弹窗里 append 一个说明块（设置里可关，原内容不动）。
- **不内置任何平台凭据**：直链来自你自己登录的在线源，模组只把它转交给 mpv。


## 信号链路对比

改造前（Folia 默认，在线歌）：

```
在线流 → Chromium 解码 → Web Audio（音量/均衡/音效/ReplayGain）→ 系统混音器 → DAC
                             ↑ 信号链路面板显示「Web 引擎」
```

装本模组后：

```
在线流 → mpv（--no-config，不改采样率/格式）→ WASAPI 独占 → DAC
         ↳ Web 引擎只保留 currentTime 与歌词，不再占用输出设备
```

## 安装

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

（默认 PowerShell 执行策略会拦下本地脚本，所以带上 `-ExecutionPolicy Bypass`；
也可以手动把 `mods\online-dac-bridge\` 整个目录复制到 `%APPDATA%\Folia\mods\`。）

然后在 Folia **设置 → 模组** 里找到「在线歌曲DAC独占」，展开并启用（未签名模组需要你在这里确认一次）。
模组文件是在 Folia 运行时放进去的，需要**重启 Folia** 或在模组面板把它关一次再开。
启用后播一首在线歌，播放器面板多出「在线直通」页，命令面板里多出 4 条命令。

### 不想手点那一下

`enable.ps1` 会替你完成「关闭 Folia → 写启用登记 → 重启 Folia」：

```powershell
powershell -ExecutionPolicy Bypass -File .\enable.ps1 -Force -Restart
```

它写进 `mod-system.json` 的内容摘要与 Folia 自己的算法一致（`sha256` over
`相对路径 + "\0" + 文件内容 + "\0"`，文件按 `localeCompare` 排序，见 `tools/enable-mod.cjs`），
所以加载器认这份登记；改过任何一个字节摘要就变，Folia 会重新要求你确认。
必须先退出 Folia 再改这个文件——它在内存里有一份副本，退出时会写回覆盖。

前置条件：

- Folia ≥ 0.8.0（要 `window.electron.hifi` 这套会话接口）；
- Folia 设置 → 播放控制里已经能检测到 mpv（本机 `%APPDATA%\Folia\hifi-runtime\mpv\0.42.0\mpv.exe` 已存在）；
- 该 DAC 支持独占（绝大多数 USB DAC / 声卡都支持）。

## 设置项

| 设置 | 说明 |
| --- | --- |
| **启用在线直通** | 总开关。关掉即回到 Folia 原本的 Web 引擎。 |
| **Web 引擎让位方式** | WASAPI 独占要求设备空出来，Web 引擎必须先停手。三档从轻到重，见下。 |
| **独占输出设备** | 开 = WASAPI 独占；关 = 共享模式（不独占，但仍绕开 Web Audio）。 |
| **输出设备** | **下拉，直接从本机设备表里选**。启动时用 `mpv --audio-device=help` 读一次（只读子进程，不起常驻 mpv），插拔 DAC 后运行命令「在线直通：刷新设备列表」重读。显示的是设备描述，存的是 mpv 设备全名（`wasapi/{…}`）；`auto` 表跟随系统默认。 |
| **软件音量** | 开 = Folia 音量滑杆调 mpv 增益（不再是纯直通）；关 = mpv 固定 100%，音量交给 DAC/功放。 |
| **时钟校正阈值** | Web 时钟与 mpv 位置差超过这个值就把进度拉到 mpv 上，保证歌词对准出声。默认 400ms。 |
| **只接管这些域名** | 逗号分隔的域名白名单，留空接管全部在线源。 |
| **在「信号链路」弹窗里标注真实输出** | 见下节。可关。 |
| **给直链追加防缓存参数** | 默认关闭。部分平台（网易云等）会校验直链签名，追加 `?…` 会被 CDN 拒绝，表现成 `SOURCE_UNREACHABLE`。只有在怀疑拿到的是缓存旧地址时才打开。 |

### 三档让位，怎么选

| 档位 | 做法 | 适用 |
| --- | --- | --- |
| **A · 挂起 Web Audio** | `AudioContext.suspend()` | 最轻。插件加载得早、抓到了宿主的 AudioContext 时有效。抓不到会自动降级到 B。 |
| **B · 静音播放器** | 给 `<audio data-playback-deck>` 置 `muted`，时钟照走 | 默认兜底。大多数机器上足以让独占拿到设备，歌词与进度不受影响。 |
| **C · 播放器空转** | 真暂停 deck，把 `play/pause` 换成桩，用 mpv 的位置回写 `currentTime` 并派发 `timeupdate` | 最彻底。B 档仍被系统判定「设备占用」时用。 |

判断标准很简单：**只听到一遍声音**、DAC 的采样率指示灯跳到流本身的采样率。
如果两个声音叠在一起，说明让位没生效 → 往下换一档。

## 验证真的直通了

1. 播放器面板 →「在线直通」页：`mpv 输出` 应显示 `wasapi（独占）`，`输出格式` 显示实际采样率/位深；
2. 命令「在线直通：诊断」：看 `Web 让位` 行里 `deck 静音=True`（B）或 `deck 空转=True`（C）；
3. 硬件侧：DAC 上的采样率灯（44.1k / 48k / 96k…）跟歌曲一致，而不是恒定在系统混音采样率；
4. 反证：把总开关关掉再放同一首，音色/声场应能听出差别（Web 路径带音量与音效处理）。

### 设备独占自检

命令「**在线直通：设备独占自检**」会对「输出设备」里选中的那只 DAC 真的开一次输出（0.4 秒静音），
再把 mpv 日志里协商到的格式读回来。水月雨破晓 Pro（Dawn Pro）在 Windows 上的实测：

| 源 | 独占 | 共享 |
| --- | --- | --- |
| 16 bit / 44.1 kHz | `s16 @ 44100hz (exclusive) -> ok` | `float @ 384000hz (shared)` |
| 16 bit / 48 kHz | `s16 @ 48000hz (exclusive) -> ok` | 同上（被重采样） |
| 16 bit / 96 kHz | `s16 @ 96000hz (exclusive) -> ok` | 同上（被重采样） |
| 24 bit / 96 kHz | `s32 (32/32 bits) @ 96000hz (exclusive) -> ok` | 同上（被重采样） |

独占下采样率是**原样**进设备的；共享下不管源是多少，全被拉成设备的混音格式（这台机器上是 384 kHz float32）。
这就是这个模组存在的理由，也是为什么要开「独占输出设备」。


## 信号链路弹窗

Folia 原生的「信号链路」弹窗按内部 `playbackRoute` 判定：在线歌永远显示「Web 引擎」，
哪怕声音已经从 mpv 出去。`playbackRoute` 是宿主内部 store，模组没有写入口（Folium API 只暴露
播放控制、事件、注册表），所以本模组不去伪造那个状态，而是**在弹窗里补一块说明**：

```
┌ 在线歌曲DAC独占 v0.1.7 · 本曲实际链路 ────────────────┐
│ 实际输出   wasapi（独占）                        │
│ 格式       44100 Hz · s16 · 2ch                  │
│ 设备       auto                                  │
│ Web 引擎   已让位（muted）                       │
│ 下面那块是 Folia 对 Web 引擎的判定；本曲的声音不经过它。│
└──────────────────────────────────────────────────┘
```

原有标题、卡片、脚注一字不动。设置在「界面 → 在『信号链路』弹窗里标注真实输出」可以关掉。

触发方式刻意做得很轻：只在**点击**和 **body 直接子节点变化**（modal 是 portal，挂载/卸载都在这一层）
时扫一次，不挂 `subtree`——否则歌词与频谱每帧的 DOM 变动会把扫描一直排下去。

## 已知限制（都是物理或平台层面的，不是参数没调对）

- **码率上限由平台给**。网易云「无损」给你的是 16/44.1 FLAC 就是 16/44.1；直通不会变高，只是不再被二次处理。
- **加密/DRM 源无法直通**。`.mflac`、QQ 加密流、Spotify 的 Widevine 都只在各自客户端里可解，mpv 拿到的是密文 → 载入失败，模组会回退 Web 引擎。
- **VIP 试听片段**：平台只给 30 秒片段时，直通的也只是那 30 秒。
- **`blob:` 源不接管**。少数源在宿主里先转码成 Blob，此时拿不到可交给 mpv 的地址，模组会留在 Web 路径并在面板显示 `no-audio-url`。
- **独占期间别的程序没声音**，这是独占的定义；关掉独占或让位即可。
- **切歌会有极短空档**：旧 mpv 会话停止 → 新直链就绪 → 新会话起播，通常 100–400ms。

## 排错

| 现象 | 原因 / 处理 |
| --- | --- |
| **暂停之后再点播放没声音** | 宿主在暂停期间会把它那侧的 HiFi 会话收掉，或者干脆**不更新自己的播放状态**（按钮还停在 ▶，元素其实已经 play）。v0.1.13 起恢复由三路触发：宿主 `stateChanged`、播放器元素的 `play` 事件、以及每 2 秒的看门狗（元素在播而 mpv 停着就补 `play`）。是否真的响了以**位置有没有推进**为准：没推进就重建会话，两次都不动则回退 Web 出声并报 `resume-failed`。v0.1.15/0.1.16 又加了实例与原型级的 `play` 钩子，面板底部还有**事件时间线**可看断在哪一段。 |
| **歌放完自动切下一首后没声音，点一下才响** | 自动切歌瞬间上一首的 deck 停在曲尾（`251.4s / 252s`），而宿主 `duration` 还没更新，时长判据会放过它 —— 于是把「上一首的末尾」交给了 mpv，一秒就 EOF。v0.1.10 起：曲尾候选直接排除、换歌时排除上一条地址、起播位置不信任中后段、attach 后 1.2 秒补一次 `play`、会话 `ended` 而宿主仍播时自动重新载入。 |
| **开头约 1 秒是别的歌，之后正常** | 切歌瞬间新 deck 还没拿到 `src`，唯一可见的是还留着上一首地址的旧 deck，插件把**旧 deck** 交给了 mpv；1.4 秒后的时长校验再纠回来，于是听起来就是「前 1 秒别人的歌」。v0.1.4 起用**时长硬判据**（`deck.duration` 与宿主 `duration` 差 >2s 直接排除）并统一走轮询，等真正的当前 deck 就绪。诊断里的「被排除」一行会写 `duration 300s ≠ host 187s`，那就是它跳过旧 deck 的证据。 |
| **界面是新歌、出声全程是旧歌** | 同上，但发生在 v0.1.1 及更早（没有时长校验兜底）。 |
| 面板一直 `arming` | 宿主还没把 src 写进 deck，或该源走的是 `blob:`。看 8–12 秒后是否报 `no-audio-url`。 |
| `hifi-unavailable` | Folia < 0.8，或 `window.electron.hifi` 未暴露。 |
| `LOAD_FAILED / superseded` | 同一首歌被宿主反复通知，第二次载入把第一次挤掉了。v0.1.1 起每次接管带凭据、迟到的失败直接丢弃，正常不该再出现；若仍出现，把「诊断」输出发我。 |
| `LOAD_FAILED / stopped` | 宿主的切歌流程在这几百毫秒里把 HiFi 会话收了一次。v0.1.1 会自动重试一次；连续两次仍 `stopped` 说明被外部 reset，把「让位方式」换成 A 再试。 |
| `LOAD_FAILED / timeout` | 20 秒没等到音频输出：远程首包太慢，或被 CDN 拒（403 常常表现成超时）。换个音质档或换个源确认。 |
| `load-refused` + `CIRCUIT_OPEN` | mpv 连续失败被熔断：先在 Folia 设置里正常播一首本地歌让 HiFi 跑起来，再回来试。 |
| 声音叠在一起 | 让位不够：A→B→C 逐档换。 |
| 独占失败 / 设备被占 | 先在 Folia 设置里关掉「独占」，确认能出声；再检查是否有别的程序占着 DAC（浏览器标签、游戏、会议软件）。 |
| 歌词慢半拍 | 把「时钟校正阈值」降到 150–250ms；仍不准说明该源直链有服务端 seek 延迟。 |

## 结构

```
mods/online-dac-bridge/
  mod.json     清单（Folium 1，folia >= 0.8.0，权限 playback.control / filesystem.data）
  client.mjs   主逻辑：直链发现、让位、hifi 会话驱动、时钟校正、设置/命令/状态面板
  main.cjs     环境探测（mpv 路径/版本/设备表）、诊断落盘、直连 mpv 兜底（命名管道 IPC）
test/
  smoke.mjs    在 Node 里用 mock 宿主跑一遍接线，验证状态机与参数
tools/
  enable-mod.cjs  按 Folia 的规则算模组内容摘要并写入 mod-system.json（等价于点「启用」）
install.ps1    复制模组到 %APPDATA%\Folia\mods
enable.ps1     关闭 Folia → 写入启用登记 → 可选重启
```

自己跑一遍接线测试：

```powershell
node test/smoke.mjs
```

## 实现注记

- 交给 mpv 时 `source.kind` 写 `'navidrome'`，这是复用 Folia 已有的「远程 URL → 本机转发桥 → mpv」
  通道（`sourceBridge.registerRemote`）。Folia 会对它做 URL 校验、加一次性 token、隐藏直链，
  再用 `loadfile` 交给 mpv；对本模组来说这是唯一能触达 mpv 的公开路径。
- 引擎参数（独占、设备、软件音量）在下发前先比对会话现值，一致就跳过 `configure`，
  音量沿用会话当前值，不会把用户的 HiFi 音量重置。
- 时钟以 mpv 为准：`hifi:clock` 推送的位置与宿主 `position` 比较，超过阈值用 `playback.seek`
  把宿主拉过去；用户手动拖动进度条时反向镜像到 mpv，并有一段忽略窗口避免回环。
- 设备表用 `mpv --audio-device=help` 读（几秒钟的只读子进程），不依赖常驻 mpv；
  解析后重注册设置段，让「输出设备」变成下拉。mpv 自己列的那条 `auto` 会被去重。

## 许可

MIT，见 [LICENSE](LICENSE)。改动记录见 [CHANGELOG.md](CHANGELOG.md)。

