// Record the English sample flight search after the spoken request ends.
// Run NODE_PATH="$HOME/.agents/skills/pptx/node_modules" node scripts/preview/flight-en.cjs
// Requires Node 20+, Playwright, Chrome (CHROME_PATH), FFmpeg, flight-en.html and voice/flight-en.wav.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright');
const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const output = process.env.FLIGHT_OUTPUT || '/tmp/crossdive-v3/base';
const voice = path.join(__dirname, 'voice/flight-en.wav');
const viewport = { width: 432, height: 960 };
const fps = 30, length = 14.5, poster = 12.5, hold = 12.6;
const enterDestination = Math.round(4.6 * fps);
const taps = new Map([
  [4.1, 'to'], [5.3, 'bos'], [6.05, 'date'], [6.9, 'friday'], [7.67, 'search'],
  [9.18, 'stops'], [9.92, 'nonstop'], [10.56, 'apply'], [11.98, 'selected']
].map(([t, id]) => [Math.round(t * fps), id]));
async function record(page, dir) {
  await page.goto(pathToFileURL(path.join(__dirname, 'flight-en.html')).href);
  await page.evaluate(async () => {
    await document.fonts.ready;
    // Keep mobile content and fixed overlays inside the same capture rectangle on desktop Chrome.
    document.documentElement.style.cssText = 'position:relative;width:432px;height:960px;overflow:hidden;transform:translateZ(0)';
    document.body.style.cssText = 'width:432px;height:960px';
    document.querySelector('main').style.height = '924px';
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setDeviceMetricsOverride', {...viewport, deviceScaleFactor: 2, mobile: true,
    screenWidth: viewport.width, screenHeight: viewport.height});
  const actions = [...taps];
  const firstMotion = actions[0][0] - 12;
  for (let frame = 0; frame < hold * fps; frame++) {
    const t = frame / fps;
    if (frame > 0 && frame < firstMotion) {
      fs.linkSync(path.join(dir,'000.png'), path.join(dir,`${String(frame).padStart(3,'0')}.png`));
      continue;
    }
    const action = actions.find(([at]) => frame >= at - 12 && frame <= at + 7);
    const pt = await page.evaluate(({t,action}) => {
      window.tick(t);
      if (action) return window.pointAt(action[1],t-action[0]/30);
    }, {t,action});
    if (taps.has(frame)) {
      console.log(frame, taps.get(frame), pt);
      await page.touchscreen.tap(pt.x, pt.y);
    }
    if (frame === enterDestination) {
      if (!(await page.locator('#query').evaluate(el => document.activeElement === el))) {
        throw Error('The destination field did not receive focus');
      }
      await page.keyboard.insertText('Boston');
    }
    if (taps.has(frame)) await page.evaluate(t => window.tick(t), t);
    const {data} = await cdp.send('Page.captureScreenshot', {format: 'png', optimizeForSpeed: true, captureBeyondViewport: false});
    const png = Buffer.from(data, 'base64');
    if (!frame && (png.readUInt32BE(16) !== 864 || png.readUInt32BE(20) !== 1920)) throw Error('Expected 864 × 1920 capture');
    fs.writeFileSync(path.join(dir, `${String(frame).padStart(3, '0')}.png`), png);
  }
  if (!await page.locator('#itinerary').isVisible()) throw Error('Missing final itinerary');
}
async function main() {
  fs.mkdirSync(output, {recursive:true});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crossdive-flight-en-'));
  try {
    const browser = await chromium.launch({headless: true, executablePath: chrome, args: ['--disable-background-networking']});
    try {
      const page = await browser.newPage({viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 2, offline: true, locale: 'en-US'});
      await record(page, dir);
    } finally { await browser.close(); }
    const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], {cwd: dir});
    ffmpeg('-framerate', String(fps), '-i', '%03d.png', '-i', voice,
      '-vf', `tpad=stop_mode=clone:stop_duration=${length - hold},setsar=1`, '-af', 'apad', '-t', String(length),
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '16', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-ar', '48000',
      '-movflags', '+faststart', 'flight-en.mp4');
    ffmpeg('-i', `${Math.round(poster * fps)}.png`, '-frames:v', '1', '-compression_level', '9', 'flight-en.png');
    for (const file of ['flight-en.mp4', 'flight-en.png']) {
      fs.renameSync(path.join(dir, file), path.join(output, file));
      console.log(file, fs.statSync(path.join(output, file)).size, 'bytes');
    }
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
