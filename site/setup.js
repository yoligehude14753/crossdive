// CrossDive setup dialog, generated install commands and clipboard controls.
// Load with defer in index.html and call refreshSetup(zh) after changing locale.
// Requires the native dialog element and the local CrossDive source ZIP.
(() => {
'use strict';
const dialog = document.querySelector('#setup');
const one = selector => dialog.querySelector(selector);
const all = selector => [...dialog.querySelectorAll(selector)];
const agent = one('#agent');
let zh = document.documentElement.lang.startsWith('zh'), device = 'desktop';
const localize = (en, cn) => zh ? cn : en;
const copyIcon = '<svg aria-hidden="true"><use href="#copy"/></svg>';
const checkIcon = '<svg aria-hidden="true"><path d="m4 12 5 5L20 6"/></svg>';
const source = new URL(one('a[download]').href);
const windows = /^Win/i.test(navigator.userAgentData?.platform || navigator.platform) || /\bWindows NT\b/i.test(navigator.userAgent);
const zip = source.protocol === 'file:'
  ? decodeURIComponent(source.pathname).replace(/^\/([A-Z]:\/)/i, '$1')
  : source.href;
function installPrompt() {
  const targets = 'Codex=codex, Claude Code=claude, Cursor=cursor, WorkBuddy AI / WorkBuddy=workbuddy (~/.workbuddy-ai/skills and ~/.workbuddy/skills), Qoder=qoder, Antigravity (AGY)=agy (~/.gemini/config/skills), Gemini=gemini (~/.gemini/skills), Agent Skills (shared)=agents (~/.agents/skills, SKILL.md only), Claude Desktop=claude-desktop (MCP only)';
  const init = 'node dist/src/cli.js init --target <host> --no-mcp --json';
  const desktop = 'node dist/src/cli.js init --target claude-desktop --json';
  return localize(
    `Install CrossDive for this agent only from the source ZIP at ${zip}
Extract it into a folder you’ll keep. In the directory containing package.json, use Node.js 20+ to run npm ci and then npm run build, stopping on failure. On Windows use npm.cmd. Identify this host (${targets}). If it supports skills, replace <host> in ${init} and run it. Respect CLAUDE_CONFIG_DIR, CODEX_HOME and WORKBUDDY_CONFIG_DIR (fallback CODEBUDDY_CONFIG_DIR). Without an override, workbuddy installs both ~/.workbuddy-ai/skills and ~/.workbuddy/skills. For another skills host, replace --target <host> with --skills-dir followed by the quoted absolute directory it scans for skills. Ask if unsure. Never install for all hosts. For Claude Desktop only, run ${desktop} instead. For another MCP-only client, configure only its local stdio server with the absolute Node executable, the absolute dist/src/cli.js path and mcp. For MCP, restart as needed and call get_screen_state for device desktop.
For a skill install, check ok and warnings. Only if ok=true, use the exact absolute shim.path returned by init (including the Windows .cmd filename, quoted with a leading & in PowerShell) to run permissions --check --only accessibility --json. On macOS inspect the accessibility entry in items even on exit 2. Only if that grant is missing, run permissions --open accessibility and tell me which app to enable. Follow restartRequired and recheck after approval. On Windows read windowsAccess.status. Continue only for available (0). For permission-denied (2), ask me to switch to a normal window. For unavailable (1), report the reason and let me unlock or handle UAC if needed. Never elevate. Recheck once the Windows desktop is accessible again. Stop on probe errors. After a successful check, run screen --device desktop --json once.
Use only this turn’s successful desktop read (CLI JSON stdout or MCP result). Require readStatus=readable and actual window or control details. Report only what was returned, omitting sensitive data. A title or Pane alone verifies only the outer window. If evidence is missing, report the failure. Never infer results from installation, exit code, history, cached data or another tool. Skip clicks, typing, screenshots, phone, voice and model setup.`,
    `请只为当前助手安装 CrossDive，源码 ZIP 在 ${zip}
解压到长期保留的目录。在含 package.json 的目录用 Node.js 20 或以上版本依次执行 npm ci 和 npm run build，Windows 用 npm.cmd，失败就停止。识别当前宿主（${targets}），支持 Skill 时将 ${init} 中的 <host> 换成对应标识再执行。沿用 CLAUDE_CONFIG_DIR、CODEX_HOME 和 WORKBUDDY_CONFIG_DIR（后者未设时看 CODEBUDDY_CONFIG_DIR）。未指定配置目录时，workbuddy 同时安装到 ~/.workbuddy-ai/skills 和 ~/.workbuddy/skills。其他 Skill 宿主将 --target <host> 换成 --skills-dir，后接用引号包住的宿主实际扫描的 Skill 目录绝对路径。无法确定就先问我，不要安装到所有宿主。仅 Claude Desktop 改用 ${desktop}。其他仅支持 MCP 的客户端只配置当前客户端的本地 stdio 服务，用 Node 绝对路径启动，参数为 dist/src/cli.js 绝对路径和 mcp。MCP 客户端按需重启后调用 get_screen_state 读取 desktop。
安装 Skill 后先查看 ok 和 warnings。仅在 ok=true 时使用本次返回的 shim.path 绝对路径（Windows 保留 .cmd 文件名，PowerShell 在带引号的路径前加 &），执行 permissions --check --only accessibility --json。macOS 即使退出码为 2 也要检查 items 中的 accessibility 项。仅当确认缺少权限时执行 permissions --open accessibility，告诉我该给哪个应用授权，按 restartRequired 提示重启并复查。Windows 查看 windowsAccess.status，仅在 available（0）时继续。permission-denied（2）请我切换到普通窗口，unavailable（1）请说明原因，必要时等我解锁或处理 UAC。不要提权，恢复后重新检查。探测出错就停止并说明。通过后执行一次 screen --device desktop --json。
只认本轮成功读取 desktop 的 CLI 标准输出 JSON 或 MCP 返回。仅在 readStatus=readable 且有实际窗口或控件信息时简述所见，省略敏感内容。只有标题或 Pane 就只报外层窗口。缺少证据时说明原因，不得用安装结果、退出码、历史、缓存或其他工具代替。不要点击、输入、截图或配置手机、语音、模型。`
  );
}
function renderSetup() {
  one('#install-prompt').textContent = installPrompt();
  const flags = agent.value === 'claude-desktop' ? '' : ' --no-mcp';
  const init = `node dist/src/cli.js init --target ${agent.value}${flags} --json`;
  // PowerShell 5.1 cannot parse &&. Let cmd handle the chain and use npm.cmd directly.
  one('#init-cmd').textContent = windows
    ? `cmd.exe /d /c "npm.cmd ci && npm.cmd run build && ${init}"`
    : `npm ci && npm run build && ${init}`;
}
const resetCopy = btn => {
  clearTimeout(btn.timer);
  btn.classList.remove('copied');
  if (btn.dataset.copy) {
    btn.removeAttribute('title');
    btn.textContent = btn.dataset.copy === 'install-prompt' ? localize('Copy install prompt', '复制安装提示词') : localize('Copy terminal command', '复制终端命令');
    return;
  }
  btn.innerHTML = copyIcon;
  btn.title = localize('Copy', '复制');
  btn.setAttribute('aria-label', btn.title);
};
function chooseDevice(next) {
  device = next;
  all('[data-device]').forEach(el => el.setAttribute('aria-pressed', String(el.dataset.device === device)));
  all('[data-guide]').forEach(el => el.hidden = el.dataset.guide !== device);
}
all('[data-device]').forEach(btn => btn.onclick = () => chooseDevice(btn.dataset.device));
agent.onchange = () => {
  renderSetup();
  resetCopy(one('[data-copy="init-cmd"]'));
  resetCopy(one('#init-cmd + .copy'));
};
function selectAndCopy(pre) {
  const details = pre.closest('details');
  if (details) details.open = true;
  const range = document.createRange(), sel = getSelection();
  range.selectNodeContents(pre); sel.removeAllRanges(); sel.addRange(range);
  try {if (document.execCommand('copy')) {sel.removeAllRanges(); return true}} catch {}
  return false;
}
all('.copy, [data-copy]').forEach(btn => btn.onclick = async () => {
  const pre = btn.dataset.copy ? document.getElementById(btn.dataset.copy) : btn.previousElementSibling;
  resetCopy(btn);
  let ok = false;
  try {
    await Promise.race([navigator.clipboard.writeText(pre.textContent), new Promise((_, fail) => setTimeout(fail, 750))]);
    ok = true;
  } catch {ok = selectAndCopy(pre)}
  if (ok) {
    if (btn.dataset.copy) btn.textContent = localize('Copied', '已复制');
    else btn.innerHTML = checkIcon;
    btn.classList.add('copied');
    btn.title = localize('Copied', '已复制');
  } else {
    btn.title = localize('Text selected. Copy manually.', '已选中文本，请手动复制');
    pre.scrollIntoView({block: 'center'});
    btn.innerHTML = '<span>'+localize('Ctrl C','手动复制')+'</span>';
  }
  if (!btn.dataset.copy) btn.setAttribute('aria-label',btn.title);
  btn.timer = setTimeout(() => resetCopy(btn), 1800);
});

window.refreshSetup = chinese => {
  zh = chinese;
  renderSetup();
  all('.copy, [data-copy]').forEach(resetCopy);
};
window.refreshSetup(zh);

function openSetup(manual = false) {
  if (!dialog.open) {
    dialog.showModal();
    document.dispatchEvent(new Event('setupopen'));
  }
  dialog.scrollTop = manual ? one('#manual').offsetTop - one('.dialog-top').offsetHeight : 0;
}
const isSetupLink = () => location.hash === '#start' || location.hash === '#manual';
function followLink() {
  if (isSetupLink()) openSetup(location.hash === '#manual');
  else if (dialog.open) dialog.close();
}
document.querySelector('#begin').addEventListener('click', () => openSetup());
one('.close').addEventListener('click', () => dialog.close());
dialog.addEventListener('click', event => {
  if (event.target !== dialog) return;
  const bounds = dialog.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right ||
      event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
});
dialog.addEventListener('close', () => {
  if (isSetupLink()) history.replaceState(history.state, '', location.href.split('#')[0]);
  document.dispatchEvent(new Event('setupclose'));
});
window.addEventListener('hashchange', followLink);
if (isSetupLink()) document.addEventListener('DOMContentLoaded', followLink, {once: true});
})();
