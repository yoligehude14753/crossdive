// Record the localized, offline course-to-watch demo, with click cues and narration.
// NODE_PATH="$HOME/.agents/skills/pptx/node_modules" node scripts/preview/watch.cjs [--preview]
// Requires Chrome, Playwright, ffmpeg, ffprobe, route-map.js and both voice/watch WAVs.
'use strict';
const {chromium}=require('playwright'), fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const {execFileSync:exec}=require('node:child_process'),{pathToFileURL}=require('node:url');
const output=process.env.WATCH_OUTPUT||'/tmp/crossdive-v3/base',preview=path.dirname(output),fps=30,onlyPreview=process.argv.includes('--preview');
const viewport={width:432,height:960}, actions=['openCourse','options','send','forerunner'];
const chrome=process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const lerp=(a,b,p)=>a+(b-a)*p, clamp=n=>Math.min(Math.max(0,n),1),smooth=n=>(n=clamp(n),n*n*(3-2*n));
async function render(br,zh){
  const id=zh?'watch-zh':'watch', wav=path.join(__dirname,'voice',id+'.wav');
  const speech=Number(exec('ffprobe',['-v','error','-show_entries','format=duration','-of','csv=p=0',wav],{encoding:'utf8'}));
  const first=Math.ceil((speech+.25)*fps),clicks=[.79,3.18,4.82,7.09].map(t=>first+Math.round(t*fps)),end=first+Math.round(9.94*fps);
  const page=await br.newPage({viewport,deviceScaleFactor:2,isMobile:true,hasTouch:true,offline:true,locale:zh?'zh-CN':'en-US'});
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),id+'-frames-'));
  const ff=(...args)=>exec('ffmpeg',['-v','error','-y',...args],{cwd:folder});
  try {
    page.on('pageerror',e=>console.error(id,e));
    const url=pathToFileURL(path.join(__dirname,'watch.html'));url.searchParams.set('lang',zh?'zh':'en');
    await page.goto(url.href);await page.evaluate(async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));if(!document.querySelector('#listArt svg'))throw Error('Missing terrain')});
    const cdp=await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride',{...viewport,deviceScaleFactor:2,mobile:true,screenWidth:viewport.width,screenHeight:viewport.height});
    const snap=async()=>{const {data}=await cdp.send('Page.captureScreenshot',{format:'png',optimizeForSpeed:true,captureBeyondViewport:false});const b=Buffer.from(data,'base64');if(b.readUInt32BE(16)!==864||b.readUInt32BE(20)!==1920)throw Error('Unexpected resolution '+b.readUInt32BE(16)+' × '+b.readUInt32BE(20));return b};
    const tick=(f,pt)=>page.evaluate(([t,p])=>window.tick(t,p),[f/fps,pt]);
    let last=null;const frames=new Map([[0,'list'],[clicks[0]+26,'detail'],[clicks[1]+18,'menu'],[clicks[2]+21,'device'],[clicks[3]+45,'pending']]);
    let prev=[328,633],next=null,at=0;
    for(let f=0;f<end;f++){
      const hit=clicks.indexOf(f), nextAt=clicks[at], lastAt=clicks[at-1]??-999;
      const movingAt=at===0?first:nextAt-(at===3?28:21);
      const moving=at<4&&f>=movingAt,active=moving||f-lastAt<=22||f===0||frames.has(f);
      const file=path.join(folder,`${String(f).padStart(3,'0')}.png`);
      if(onlyPreview&&!frames.has(f)&&hit<0&&f!==movingAt&&f!==lastAt+20)continue;
      if(!active){if(!onlyPreview)fs.linkSync(last,file);continue}
      if(moving&&!next){const rect=await page.locator('#'+actions[at]).boundingBox({timeout:1500});if(!rect)throw Error('Missing target '+actions[at]);const offset=[[.30,.69],[.50,.50],[.66,.50],[.73,.47]][at];next=[rect.x+rect.width*offset[0],rect.y+rect.height*offset[1]];if(at===0)next=[zh?116:123,450];}
      let pt=null;
      if(moving){const q=smooth((f-movingAt)/(nextAt-movingAt-3));pt=[lerp(prev[0],next[0],q)+(at%2?-17:15)*Math.sin(q*Math.PI),lerp(prev[1],next[1],q)+7*Math.sin(q*Math.PI),clamp((f-movingAt)/4),-1]}
      else if(f-lastAt<=20)pt=[...prev,1-clamp((f-lastAt-12)/8),(f-lastAt)/fps];
      if(hit>=0){await tick(f,pt);const [x,y]=next;const idAt=await page.evaluate(([x,y])=>document.elementFromPoint(x,y).closest('button')?.id,[x,y]);if(idAt!==actions[at])throw Error(`Wrong hotspot ${idAt} for ${actions[at]} at ${x},${y}`);await page.touchscreen.tap(x,y);prev=next;next=null;at++;pt=[...prev,1,0];if((await page.evaluate(()=>window.getStep()))!==at) throw Error('Missed '+idAt);console.log(id,idAt,(f/fps).toFixed(2),x,y)}
      await tick(f,pt);
      if(onlyPreview&&!frames.has(f))continue;
      const png=await snap();if(!onlyPreview){fs.writeFileSync(file,png);last=file}
      if(frames.has(f)){const name=frames.get(f);fs.writeFileSync(path.join(preview,`${id}-${name}.png`),png)}
    }
    if(at!==4)throw Error('Not queued');
    if(!onlyPreview){ff('-framerate',String(fps),'-i','%03d.png','-i',wav,'-af','apad','-t',String(end/fps),'-c:v','libx264','-threads','4','-preset','fast','-crf','16','-pix_fmt','yuv420p','-c:a','aac','-ar','48000','-b:a','96k','-movflags','+faststart',id+'.mp4');fs.copyFileSync(path.join(folder,id+'.mp4'),path.join(output,id+'.mp4'))}
    console.log(id,{speech,firstMove:first/fps,clicks:clicks.map(f=>f/fps),total:end/fps});
  }finally{await page.close();fs.rmSync(folder,{recursive:true,force:true})}
}
(async()=>{fs.mkdirSync(output,{recursive:true});const browser=await chromium.launch({headless:true,executablePath:chrome,args:['--disable-background-networking']});try{await Promise.all([render(browser,true),render(browser,false)])}finally{await browser.close()}})().catch(e=>{console.error(e);process.exitCode=1});
