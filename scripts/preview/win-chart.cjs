// Record the monthly sales chart in the isolated Windows-style spreadsheet.
// Run NODE_PATH="/tmp/cd-mail-capture/node_modules:$HOME/.agents/skills/pptx/node_modules" node scripts/preview/win-chart.cjs
// Requires Chrome, Playwright, lucide-static@0.468.0, FFmpeg and ffprobe. Optional voice/*.wav or local macOS say.
'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url'),{execFileSync}=require('node:child_process'),{chromium}=require('playwright');
const fps=30,delay=.14,view={width:1280,height:720},dest=path.resolve(__dirname,'../../site/media');
const chrome=process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const iconPath=path.dirname(require.resolve('lucide-static/icons/inbox.svg'));
const interpolate=(a,b,t,bend=0)=>{t=Math.min(Math.max(t,0),1);t=t*t*(3-2*t);return [a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t+Math.sin(t*Math.PI)*bend]};
async function record(browser,lang){
 const zh=lang==='zh',name=zh?'win-chart-zh':'win-chart',title=zh?'月销售额':'Monthly Sales';
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cd-'+name+'-')),file=i=>path.join(dir,`${String(i).padStart(3,'0')}.png`);
 const ff=(...args)=>execFileSync('ffmpeg',['-y','-v','error',...args],{cwd:dir});
 const page=await browser.newPage({viewport:view,offline:true,locale:zh?'zh-CN':'en-US'});page.setDefaultTimeout(1800);
 const errors=[];page.on('pageerror',e=>errors.push(String(e)));
 try{
 let voice=path.join(__dirname,'voice',name+'.wav');
 if(!fs.existsSync(voice)){
  const aiff=path.join(dir,'request.aiff');voice=path.join(dir,'voice.wav');
  execFileSync('say',['-v',zh?'Tingting':'Samantha','-r',zh?'192':'174','-o',aiff,zh?'把这半年的销售额做成柱状图。':'Make a column chart of sales for the last six months.']);
  ff('-i',aiff,'-ar','16000','-ac','1',voice);
 }
 const speech=+execFileSync('ffprobe',['-v','error','-show_entries','format=duration','-of','csv=p=0',voice]);
 const start=Math.ceil((speech+delay+.24)*fps),duration=start+224,poster=start+207;
 const url=pathToFileURL(path.join(__dirname,'win-chart.html'));url.searchParams.set('lang',lang);await page.goto(url.href);
 assert.deepEqual(errors,[]);
 const names=await page.locator('i[data-icon]').evaluateAll(nodes=>[...new Set(nodes.map(n=>n.dataset.icon))]);
 const imgs=Object.fromEntries(names.map(n=>[n,fs.readFileSync(path.join(iconPath,n+'.svg'),'utf8')]));
 await page.evaluate(async imgs=>{document.querySelectorAll('i[data-icon]').forEach(i=>i.innerHTML=imgs[i.dataset.icon]);await document.fonts.ready},imgs);
 const widths=await page.evaluate(()=>{const v=[1,2,9].map(i=>{tab(i);const l=document.querySelector('.tools:not([hidden])');return l.scrollWidth-l.clientWidth});tab(1);return v});
 assert.equal(Math.max(...widths),0,`Ribbon overflow: ${lang} ${widths}`);
 const point=async id=>{const r=await page.locator('#'+id).boundingBox();if(!r)throw Error('Missing '+id);return[r.x+r.width*.5,r.y+r.height*.5]};
 const cdp=await page.context().newCDPSession(page);
 const loc={rest:[825,497],a:await point('B4'),b:await point('C10'),insert:await point('tab2'),out:await point('F12'),end:[490,610]};
 const pathKeys=[[0,'rest'],[20,'a',-35],[25,'a'],[53,'b'],[58,'b'],[78,'insert',-15],[86,'insert'],[101,'columns',-9],[108,'columns'],[119,'type',4],[133,'type'],[149,'title',-19],[168,'title'],[187,'out',12],[193,'out'],[204,'end']];
 for(let i=0;i<duration;i++){
  const t=i-start;
  if(i>0&&(t<=0||t>204)){fs.linkSync(file(i-1),file(i));continue}
  let cursor=loc.rest;
  if(t>=0)for(let n=1;n<pathKeys.length;n++){
   const [a,keyA]=pathKeys[n-1],[b,keyB,bend]=pathKeys[n];
   if(t<=b){cursor=interpolate(loc[keyA],loc[keyB],(t-a)/(b-a),bend);break}
  }
  await page.mouse.move(...cursor);
  if(t===25)await page.mouse.down();
  if(t===53)await page.mouse.up();
  if(t===84){await page.mouse.click(...cursor);loc.columns=await point('columns')}
  if(t===105){await page.mouse.click(...cursor);loc.type=await point('clustered')}
  if(t===131){await page.mouse.click(...cursor);loc.title=await point('chartTitle')}
  if(t===153)await page.mouse.dblclick(...cursor);
  if(t===159){await page.locator('#chartTitle').selectText();await page.keyboard.insertText(title)}
  if(t===166)await page.keyboard.press('Enter');
  if(t===191)await page.mouse.click(...cursor);
  assert.deepEqual(errors,[]);
  await page.evaluate(([x,y])=>window.cursorAt(x,y),cursor);
  const {data}=await cdp.send('Page.captureScreenshot',{format:'png',optimizeForSpeed:true,clip:{x:0,y:0,...view,scale:1.5},captureBeyondViewport:true});
  fs.writeFileSync(file(i),data,'base64');
  if(t===0||t===129||t===202)fs.copyFileSync(file(i),`/tmp/cd-${name}-${t}.png`);
 }
 assert.equal(await page.locator('#chartTitle').inputValue(),title);
 assert.equal(await page.locator('#chart').isVisible(),true);
 assert.deepEqual(await page.locator('#plot rect').evaluateAll(nodes=>nodes.map(n=>+n.dataset.amount)),[28600,39400,32800,52600,47100,68400]);
 ff('-framerate',String(fps),'-i','%03d.png','-i',voice,'-af',`adelay=${delay*1000}:all=1,apad`,'-t',String(duration/fps),'-c:v','libx264','-crf','15','-preset','fast','-pix_fmt','yuv420p','-c:a','aac','-b:a','96k','-ar','48000','-movflags','+faststart','out.mp4');
 ff('-i',file(poster),'-frames:v','1','-compression_level','9','poster.png');
 ff('-i','out.mp4','-vf',`select='eq(n,0)+eq(n,${start+55})+eq(n,${start+126})+eq(n,${poster})',scale=800:-2,tile=2x2`,'-frames:v','1',`/tmp/${name}-review.png`);
 for(const [from,ext]of[['out.mp4','mp4'],['poster.png','png']])fs.copyFileSync(path.join(dir,from),path.join(dest,name+'.'+ext));
 console.log(name,{voiceEnd:speech+delay,move:start/fps,duration:duration/fps,bytes:fs.statSync(path.join(dest,name+'.mp4')).size});
 }finally{await page.close();fs.rmSync(dir,{recursive:true,force:true})}
}
(async()=>{const browser=await chromium.launch({headless:true,executablePath:chrome,args:['--disable-background-networking']});try{await Promise.all(['zh','en'].map(lang=>record(browser,lang)))}finally{await browser.close()}})().catch(e=>{console.error(e);process.exitCode=1});
