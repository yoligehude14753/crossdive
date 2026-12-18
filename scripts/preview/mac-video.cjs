// Record a two-second ripple trim and a one-second fade in the offline Mac editor.
// Run NODE_PATH="/tmp/cd-mail-capture/node_modules:$HOME/.agents/skills/pptx/node_modules" node scripts/preview/mac-video.cjs
// Needs Chrome, Playwright, lucide-static@0.468.0, FFmpeg, mac-video-source.mp4 and both mac-video WAVs.
'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {execFileSync}=require('node:child_process'), {pathToFileURL}=require('node:url');
const {chromium}=require('playwright');
const fps=30,viewport={width:1440,height:810},output=process.env.MAC_VIDEO_OUTPUT || '/tmp/crossdive-v3/base';
fs.mkdirSync(output,{recursive:true});
const source=process.env.MAC_VIDEO_SOURCE||path.join(__dirname,'mac-video-source.mp4');
const chrome=process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const iconPath=path.dirname(require.resolve('lucide-static/icons/inbox.svg'));
const duration=file=>Number(execFileSync('ffprobe',['-v','error','-show_entries','format=duration','-of','csv=p=0',file]));
const iconNames='audio-lines arrow-down-to-line battery-full captions chevron-down chevron-left chevron-right chevrons-up-down circle-check clapperboard contrast crop expand film folder-open gallery-horizontal gauge info layout-grid list list-video mouse-pointer-2 move-horizontal music-2 panel-bottom panel-left panel-right pause play rotate-ccw scissors search settings-2 share skip-back skip-forward sliders-horizontal type volume-2 wand-sparkles wifi'.split(' ');
const icons=Object.fromEntries(iconNames.map(name=>[name,fs.readFileSync(path.join(iconPath,name+'.svg'),'utf8')]));
const ease=n=>{n=Math.max(0,Math.min(1,n));return n*n*(3-2*n)};
function makeFootage(dir){
  const seconds=Math.floor(Math.min(11,duration(source))*fps)/fps;
  const ff=(...args)=>execFileSync('ffmpeg',['-y','-v','error','-i',source,...args],{cwd:dir});
  ff('-vf','fps=30,scale=1066:600:force_original_aspect_ratio=increase,crop=1066:600','-t','5.8','-q:v','2','-start_number','0','frame-%03d.jpg');
  ff('-vf','fps=2,scale=376:212:force_original_aspect_ratio=increase,crop=376:212','-q:v','2','-start_number','0','thumb-%03d.jpg');
  const media=type=>fs.readdirSync(dir).filter(f=>f.startsWith(type+'-')).sort().map(f=>pathToFileURL(path.join(dir,f)).href);
  const thumbs=media('thumb'),frames=media('frame');
  if(!thumbs.length||frames.length<140)throw Error('The editor needs at least five seconds of source footage.');
  const pick=n=>thumbs[Math.round(n*(thumbs.length-1))];
  return {frames,film:{seconds,title:['Lake Tahoe','太浩湖'],thumbs:[.25,.95,.05,.71,.48,.62].map(pick),timeline:thumbs.filter((_,i)=>i%2===0)}};
}
async function render(browser,lang,work,footage){
  const name=lang==='zh'?'mac-video-zh':'mac-video',voice=path.join(__dirname,'voice',name+'.wav');
  const delay=.1,first=Math.ceil((duration(voice)+delay+.22)*fps),total=first+255;
  const page=await browser.newPage({viewport,deviceScaleFactor:1,offline:true,locale:lang==='zh'?'zh-CN':'en-US'});
  page.on('pageerror',err=>console.error('Editor page:',err.message));
  const url=pathToFileURL(path.join(__dirname,'mac-video.html'));url.searchParams.set('lang',lang);await page.goto(url.href);
  await page.evaluate(({film,icons})=>window.start(film,icons),{film:footage.film,icons});
  const cdp=await page.context().newCDPSession(page);
  const point=async sel=>{const b=await page.locator(sel).boundingBox();if(!b)throw Error(`Control ${sel} not visible`);return [b.x+b.width/2,b.y+b.height/2]};
  const initial=[864,536],edge=await point('#trimHandle'),end=[edge[0]+176,edge[1]],drawer=await point('#transitions'),play=await point('#play'),drop=[58,695];
  const dir=path.join(work,lang);fs.mkdirSync(dir);
  const mix=(a,b,t,arc=0)=>{const k=ease(t);return [a[0]+(b[0]-a[0])*k,a[1]+(b[1]-a[1])*k+Math.sin(Math.PI*k)*arc]};
  let transition;const saved=n=>path.join(dir,`${String(n).padStart(3,'0')}.png`);
  for(let n=0;n<total;n++){
    const f=n-first,t=n/fps;let cursor;
    if(f<23)cursor=mix(initial,edge,f/21,25);
    else if(f<60)cursor=mix(edge,end,(f-25)/29);
    else if(f<100)cursor=mix(end,drawer,(f-66)/26,-20);
    else if(f<125)cursor=mix(drawer,transition,(f-102)/16,10);
    else if(f<163)cursor=mix(transition,drop,(f-127)/31,-47);
    else if(f<194)cursor=mix(drop,play,(f-166)/23,-18);
    else cursor=mix(play,[920,551],(f-198)/15,4);
    await page.mouse.move(...cursor);
    if(f===23||f===125)await page.mouse.down();
    if(f===60||f===163)await page.mouse.up();
    if(f===98){await page.mouse.click(...drawer);transition=await point('#effect0')}
    if(f===194)await page.locator('#play').click();
    const preroll=Math.min(t,first/fps),srcTime=f<23?preroll:f<60?2*ease((f-25)/29):2+Math.max(0,f-194)/fps;
    await page.evaluate(params=>window.draw(params),{t,x:cursor[0],y:cursor[1],source:footage.frames[Math.min(footage.frames.length-1,Math.round(srcTime*fps))],preroll,frame:f<0?1:0});
    if (process.env.CHECK_EDIT && ![0,27,54,64,101,129,144,166,174,197,211,249].includes(f)) continue;
    const {data}=await cdp.send('Page.captureScreenshot',{format:'png',optimizeForSpeed:true,clip:{x:0,y:0,width:1440,height:810,scale:4/3},captureBeyondViewport:true});
    const img=Buffer.from(data,'base64');
    if(!n&&(img.readUInt32BE(16)!==1920||img.readUInt32BE(20)!==1080))throw Error(`Unexpected capture ${img.readUInt32BE(16)}×${img.readUInt32BE(20)}`);
    fs.writeFileSync(saved(n),img);
    if([0,27,54,64,101,129,144,166,174,197,211,249].includes(f))fs.writeFileSync(`/tmp/cd-${name}-${f}.png`,img);
  }
  const state=await page.evaluate(()=>window.result());if(state.trim!==2||!state.haveFade||!state.playing)throw Error(JSON.stringify(state));await page.close();
  if(process.env.CHECK_EDIT){console.log('CHECK',name,state);return}
  const ff=(...args)=>execFileSync('ffmpeg',['-y','-v','error',...args],{cwd:dir});
  ff('-framerate',String(fps),'-i','%03d.png','-i',voice,'-af',`adelay=${delay*1000}:all=1,apad`,'-t',String(total/fps),'-c:v','libx264','-preset','fast','-crf','18','-pix_fmt','yuv420p','-c:a','aac','-b:a','96k','-ar','48000','-movflags','+faststart','out.mp4');
  ff('-i',saved(first+248),'-frames:v','1','-compression_level','9','cover.png');
  ff('-i','out.mp4','-vf',`select='eq(n,10)+eq(n,${first+54})+eq(n,${first+144})+eq(n,${first+249})',scale=760:-2,tile=2x2`,'-frames:v','1',`/tmp/cd-${name}-review.png`);
  for(const [a,b] of [['out.mp4','.mp4'],['cover.png','.png']])fs.copyFileSync(path.join(dir,a),path.join(output,name+b));
  console.log(name,{sound:duration(voice),editStart:first/fps,duration:total/fps,bytes:fs.statSync(path.join(output,name+'.mp4')).size,...state});
}
(async()=>{
  const work=fs.mkdtempSync(path.join(os.tmpdir(),'crossdive-mac-video-'));
  const browser=await chromium.launch({headless:true,executablePath:chrome,args:['--disable-background-networking']});
  try{const footage=makeFootage(work);await Promise.all(['en','zh'].map(l=>render(browser,l,work,footage)))}
  finally{await browser.close();fs.rmSync(work,{recursive:true,force:true})}
})().catch(err=>{console.error(err);process.exitCode=1});
