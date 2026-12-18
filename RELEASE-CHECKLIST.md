# Release checklist — crossdive 0.1.1

> 代码已就绪：`./scripts/gate.sh --fast` → GATE PASS（341 测试：339 pass / 2 skip / 0 fail、隐私扫描 CLEAN、83 files / 1.9 MB）。完整 `./scripts/gate.sh` 多一段运行时 smoke，需要带辅助功能/录屏权限的桌面会话。
> 0.1.1 已于 **2026-12-18** 发布到 npm（`npm view crossdive version` = 0.1.1）。下面是**发布前必须人工确认**的项，按顺序做；后续版本照这张表复核。

## 0. 必须先补的三件事（0.1.1 已全部完成）

> 一键回归：`./scripts/gate.sh`（含 build+test、隐私扫描、打包检查、运行时 smoke）；`--fast` 跳过 smoke。

- [x] **Android 真机复跑** — 2026-12-17 13:39 已通过（display 95 / 720×1600 / 10fps / 中文输入 / handoff / 无残留）
  复跑命令（换机器或回归时用）：手机解锁 → 开发者选项 → 无线调试（保持屏幕常亮）
  ```bash
  adb mdns services                      # 记下 IP:端口
  adb pair <ip:port> <6位配对码>          # 首次或重新配对
  adb connect <ip:port>
  npx tsx scripts/w4-probe.ts            # 只读：设备 + 控件树 + 截图
  npx tsx src/cli.ts phone bg start      # 应打印 previewUrl
  curl -s http://127.0.0.1:27190/health
  npx tsx src/cli.ts screen --device android
  npx tsx src/cli.ts phone bg handoff && npx tsx src/cli.ts phone bg stop
  ```
  验收：`/health` ok、`/stream` 能播、`bg stop` 后 `adb shell ps -A | grep app_process` 无残留。

- [x] **Esc×2 急停** — 2026-12-17 14:01 实测：helper 跑着时发两次 Esc（150ms 间隔），收到 `{"event":"emergency_stop","reason":"esc_double_tap"}`，`EmergencyStop` 立即 aborted、Overlay 收起。macOS 侧只过滤自身标记的合成事件，System Events 发的 Esc 与真人按键走同一条 HID 通路。
- [x] **`mcpName` 填真实 GitHub 用户名** — 已填 `"mcpName": "io.github.yoligehude14753/crossdive"`（`package.json:32`），与 `server.json.name` 一字不差。

## 1. 占位符替换

```bash
grep -rn "<user>\|<repo_url>" server.json .claude-plugin/plugin.json LAUNCH.md README.md   # 0.1.1 上无输出
```
- `server.json` → `name` / `repository.url` 已为 `io.github.yoligehude14753/crossdive`
- `.claude-plugin/plugin.json` → `author.url` / `homepage` / `repository` 已替换
- `LAUNCH.md` / `README.md` 中原有的 `<user>` / `<repo_url>` 已全部替换，上面这条 grep 预期为空
- Date / version 检查：`package.json` version = `0.1.1` = `package-lock.json` version = `server.json.version`（两处：顶层 + `packages[0].version`）= `plugin.json.version` = `CROSSDIVE_VERSION`（`src/contracts.ts`）= `dist/src/contracts.js`

## 2. 隐私与内部痕迹（公开发布前跑）

```bash
# 本机私有术语与标识不进仓库：黑名单放在 scripts/deny-tokens.txt（已 gitignore）
./scripts/gate.sh --fast        # 第 2 项即隐私扫描，deny-tokens.txt 存在时会报 CLEAN
```
预期：输出 `CLEAN`。扫描范围是 `src helpers skills tests` 与根目录元数据文件；`internal/` 与黑名单文件本身不在公开面。
- [x] `internal/` 已在 `.gitignore`（第 12 行），`git status` 看不到 `REPORT-*.md`
- [ ] 录 `assets/demo-desktop.*` 与 `assets/demo-phone.*`（脚本 `scripts/record-desktop-demo.sh` / `scripts/record-phone-demo.sh` 已就绪，需空 Space）
- [ ] 录制后逐帧确认无私人窗口/姓名/卡号/通知
- [ ] `tests/fixtures/` 里只有假数据

## 3. 打包自检

```bash
npm run clean && npm run build && npm test
npm pack --dry-run        # 实测 1.9 MB / 83 files（含 assets/demo.gif）
npm pack && tar tzf crossdive-0.1.1.tgz | head -30
```
- [ ] 含 `dist/src/cli.js`（带 shebang）、`helpers/{macos-helper.m,win-helper.ps1,android-helper.dex}`、`skills/crossdive/SKILL.md`
- [ ] 不含 `dist/tests`、`internal`、`.cache`
- [ ] 全新环境验证：`cd $(mktemp -d) && npx -y ./crossdive-0.1.1.tgz demo`

## 4. npm 发布

**已发布：2026-12-18 `crossdive@0.1.1`（npm，tag `latest`）。** 下面的命令与检查项按 0.1.1 跑过一遍，后续版本按此检查。

```bash
npm login
npm publish --access public
npx -y crossdive@0.1.1 --version    # 0.1.1
npx -y crossdive@0.1.1 doctor       # 全新环境秒装
npx -y crossdive@0.1.1 init --all
```
- [x] `npx -y crossdive@0.1.1 --version` → `0.1.1`；`--help`、`init --json`、`doctor --json` 三个子命令在干净 npx 缓存下正常输出（本机跑 `doctor` 时 `android` 项因没装 adb 为 `ok:false`、`exitCode 1`，属设备环境）
- [x] `npm view crossdive version` 返回 `0.1.1`（2026-12-18）
- [x] 打 tag `v0.1.1` 并推 GitHub，Release 附 `crossdive-0.1.1.zip` 作离线备选
- [ ] 后续版本：重复以上四步，并把版本号同步到 `package.json` / `server.json` / `plugin.json` / `src/contracts.ts`

## 5. 生态提交（LAUNCH.md 有逐站细节）

- [ ] Official MCP Registry：`mcp-publisher login github && mcp-publisher publish`（先确认 `mcpName` 已填）
- [ ] Glama / mcp.so / MCP Market / Smithery
- [ ] 6 个 Awesome PR（每条一行文案已在 LAUNCH.md）
- [ ] 5–6 个 Roadmap Issue

## 6. 首发内容

- [x] `assets/demo.gif` — 已录（3.8 s / 33 KB / 1000×650 / 12fps，空白文档全屏铺底，展示顶部胶囊条 + 0.4 s 红色波纹 + `Demo 2` 标签）；换机器用 `./scripts/record-desktop-demo.sh` / `./scripts/record-phone-demo.sh` 重录
- [ ] 15 秒双屏录屏（左 Windows/Mac 宿主 + 右 `:27190/stream`）→ README 第一屏 + 小红书/X/Reddit
- [ ] HN / r/LocalLLaMA / r/ClaudeAI / r/cursor / X / V2EX / 小红书 文案按 LAUNCH.md 时间线发

## 7. 已知限制（必须写进 README 的 Troubleshooting，别让用户踩）

1. macOS 首次运行要授予**辅助功能**和**录屏**两项权限，否则控件树/截图为空（`doctor` 会给精确路径）。
2. Android 后台虚拟屏的 `/tree` 在 HyperOS/A14+ 上返回 `supported:false` → 走截图视觉模式，属预期。
3. adb 无线调试的 serial 含空格和括号，脚本里调用必须整体加引号：`adb -s "adb-xxxx (2)._adb-tls-connect._tcp"`。
4. Windows 的 `.ps1` 必须保持纯 ASCII（PS 5.1 无 BOM 时按 ANSI 读），中文 UI 文案用 `\uXXXX`。
5. 无 Xcode、只有 CommandLineTools 的 macOS 上 `swiftc` 编译 `import AppKit` 会因 `SwiftBridging` 重复定义失败 —— 本项目已改用 clang/ObjC 绕开，无需用户处理。
