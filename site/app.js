// Silent CrossDive demo carousel. Open index.html locally or over HTTP.
// Uses voice.js for time-aligned transcription and waveform samples.
// setup.js owns the install dialog and clipboard actions.
'use strict';
(() => {
  const $ = s => document.querySelector(s);
  const all = s => [...document.querySelectorAll(s)];
  const video = $('#film'), stage = $('#showcase');
  const scenes = all('[data-scene]'), levels = all('.wave b');
  const waveform = $('.wave'), transcript = $('#transcript'), phase = $('#phase');
  const strings = all('[data-zh]').map(e => [e,e.textContent]);
  const labels = all('[data-alternative]').map(e => [e,e.getAttribute('aria-label')]);
  const description = $('meta[name="description"]'), enDescription = description.content, enTitle = document.title;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const params = new URLSearchParams(location.search);
  // 演示视频体积大，线上走 GitHub Release 资产；file:// 与 127.0.0.1 读同目录。
  const offline = location.protocol === 'file:' || ['127.0.0.1','localhost'].includes(location.hostname);
  const mediaBase = offline ? 'media/player/'
    : 'https://github.com/yoligehude14753/crossdive/releases/download/v0.1.1/';
  let saved;
  try {saved = localStorage.getItem('crossdive-language');} catch {}
  let zh = (params.get('lang') || saved || navigator.language.split('-')[0]) === 'zh';
  let selected = scenes.find(item => item.dataset.scene === params.get('scene')) || scenes[0];
  let cues = [], frame, wantsPlay = !reduced.matches, inView = true;
  const tr = (en,cn) => zh ? cn : en;
  const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
  function label(button, text) {
    button.setAttribute('aria-label',text);
    button.title = text;
  }
  function controls() {
    const stopped = video.paused || video.ended;
    const action = stopped ? tr('Play','播放') : tr('Pause','暂停');
    label($('#surface'), `${action} · ${selected.querySelector('.name span').textContent}`);
    stage.classList.toggle('paused',stopped);
  }
  function render() {
    if (!cues.length) return;
    const t = video.currentTime || 0, duration = Number.isFinite(video.duration) ? video.duration : 0;
    const cue = cues.findLast(c => c.start <= t) || cues[0];
    const offset = Math.max(0,t-cue.start);
    const state = video.error ? 'error' : video.ended ? 'ended' : t < cue.end ? 'listening' : 'working';
    const sample = Math.round(offset*20);
    const text = cue.words.filter(([at]) => at <= offset).map(([,word]) => word).join('');
    setText(transcript, text);
    if (stage.dataset.state !== state) stage.dataset.state = state;
    setText(phase, {listening:tr('Listening','正在听'),working:tr('Working','正在执行'),ended:tr('Finished','演示结束'),error:tr('Unable to load demo','无法加载演示')}[state]);
    if (waveform.dataset.frame !== state+sample) {
      waveform.dataset.frame = state+sample;
      levels.forEach((bar,i) => {
        const amplitude = (cue.level[sample+i-3] || 0)/99;
        bar.style.height = (state === 'listening' ? 4 + amplitude*[9,15,13,21,14,16,8][i] : [5,10,16,22,14,9,5][i])+'px';
      });
    }
    const ratio = duration ? t/duration : 0;
    selected.style.setProperty('--progress',ratio);
  }
  function tick() {
    cancelAnimationFrame(frame);
    render();
    if (!video.paused && !video.ended) frame = requestAnimationFrame(tick);
  }
  function sync() {
    if (!wantsPlay || document.hidden || $('#setup').open || !inView) video.pause();
    else video.play().catch(controls);
  }
  function select(item, play) {
    selected = item;
    const scene = item.dataset.scene;
    const file = scene === 'travel' ? tr('flight-en','train') : scene+(zh ? '-zh' : '');
    stage.dataset.scene = scene;
    stage.classList.toggle('portrait',scene === 'travel');
    scenes.forEach(button => {
      button.setAttribute('aria-pressed', String(button === item));
      button.style.removeProperty('--progress');
    });
    cues = recordings[file];
    video.dataset.file = file;
    video.poster = `media/poster/${file}.webp`;
    video.src = `${mediaBase}${file}.mp4`;
    video.load();
    wantsPlay = play;
    controls();render();sync();
  }
  function language() {
    document.documentElement.lang = tr('en','zh-Hans');
    document.title = tr(enTitle,'CrossDive — 动动嘴，让本地 agent 替你操作所有设备');
    description.content = tr(enDescription,description.dataset.zhDescription);
    strings.forEach(([e,en]) => e.textContent = tr(en,e.dataset.zh));
    labels.forEach(([e,en]) => e.setAttribute('aria-label',tr(en,e.dataset.alternative)));
    const change = $('#language span');
    change.textContent = tr('中文','EN');change.lang = tr('zh-Hans','en');
    label($('#language'),tr('切换到中文','Switch to English'));
    window.refreshSetup(zh);
    select(selected,wantsPlay);
  }
  function updateURL() {
    const url = new URL(location.href);
    url.searchParams.set('lang',tr('en','zh'));
    if (selected === scenes[0]) url.searchParams.delete('scene');
    else url.searchParams.set('scene',selected.dataset.scene);
    try {history.replaceState(null,'',url);} catch {}
  }
  $('#language').onclick = () => {
    zh = !zh;
    try {localStorage.setItem('crossdive-language',tr('en','zh'));} catch {}
    language();updateURL();
  };
  scenes.forEach((button,i) => {
    button.onclick = () => {select(button,true);updateURL();};
    button.onkeydown = event => {
      if (!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(event.key)) return;
      event.preventDefault();
      const n = scenes.length;
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? n-1 : (i+(/Left|Up/.test(event.key)?-1:1)+n)%n;
      scenes[next].focus({preventScroll:true}); scenes[next].click();
    };
  });
  function toggle() { wantsPlay = video.paused; if (video.ended) video.currentTime = 0; sync(); }
  $('#surface').onclick = toggle;
  video.onplaying = () => {controls();tick();};
  video.onpause = () => {cancelAnimationFrame(frame);controls();render();};
  video.onloadedmetadata = video.onseeked = video.ontimeupdate = render;
  video.onerror = () => {controls();render();};
  video.onended = () => {
    if (!wantsPlay || reduced.matches) {wantsPlay=false;controls();render();return;}
    select(scenes[(scenes.indexOf(selected)+1)%scenes.length],true);
    updateURL();
  };
  document.addEventListener('setupopen',()=>video.pause());
  document.addEventListener('setupclose',sync);
  document.addEventListener('visibilitychange',sync);
  reduced.addEventListener('change',()=>{wantsPlay=!reduced.matches;sync();});
  new IntersectionObserver(([entry])=>{inView=entry.isIntersecting;sync();}).observe(stage);
  language();
})();
