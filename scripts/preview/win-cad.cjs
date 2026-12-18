// Capture CAD layer visibility and plotting through the local model interface.
// NODE_PATH="/tmp/cd-mail-capture/node_modules:$HOME/.agents/skills/pptx/node_modules" node scripts/preview/win-cad.cjs [--stills]
// Requires Chrome, Playwright, lucide-static, FFmpeg, ffprobe and the two local WAV files.
'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url'),{execFileSync}=require('node:child_process'),{chromium}=require('playwright');
const base=process.env.CAD_OUTPUT||'/tmp/crossdive-v3/base',chrome=process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const fps=30,view={width:1600,height:900},stills=process.argv.includes('--stills');fs.mkdirSync(base,{recursive:true});
const iconDir=path.dirname(require.resolve('lucide-static/icons/inbox.svg'));
const lerp=(a,b,t,bend)=>{t=t*t*(3-2*t);return [a[0]+(b[0]-a[0])*t+Math.sin(Math.PI*t)*bend,a[1]+(b[1]-a[1])*t+Math.sin(Math.PI*t)*bend*.55]};
async function render(browser,lang){
 const zh=lang==='zh',name=zh?'win-cad-zh':'win-cad',voice=path.join(__dirname,'voice',name+'.wav');
 const wav=Number(execFileSync('ffprobe',['-v','error','-show_entries','format=duration','-of','csv=p=0',voice]));
 const first=Math.ceil((wav+.24)*fps),end=first+350;
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'crossdive-cad-')),file=i=>path.join(temp,`${String(i).padStart(4,'0')}.png`);
 const page=await browser.newPage({viewport:view,deviceScaleFactor:1,offline:true,locale:zh?'zh-CN':'en-US'});page.setDefaultTimeout(3000);
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 try{
 const url=pathToFileURL(path.join(__dirname,'win-cad.html'));url.searchParams.set('lang',lang);await page.goto(url.href);assert.deepEqual(errors,[]);
 const icons=await page.evaluate(()=>{renderPlot();return [...new Set([...document.querySelectorAll('i[data-icon]')].map(x=>x.dataset.icon).concat(['lightbulb-off','zoom-in','zoom-out']))]});
 const map=Object.fromEntries(icons.map(n=>[n,fs.readFileSync(path.join(iconDir,n+'.svg'),'utf8')]));
 console.log(name,await page.evaluate(async map=>{window.iconMap=map;refresh();await document.fonts.ready;return {layers:document.querySelectorAll('#model path').length,ribbon:document.querySelector('#ribbon').scrollWidth}},map));
 const cdp=await page.context().newCDPSession(page);
 const locations={start:[1306,534],out:[561,333],rest:[1380,643]};
 const get=async(id,offset=.5)=>{const box=await page.locator('#'+id).boundingBox();if(!box)throw new Error('Missing '+id);return [box.x+box.width*offset,box.y+box.height/2]};
 locations.layerBtn=await get('layerBtn',.958);locations.printBtn=await get('printBtn');
 const keys=[[0,'start'],[26,'layerBtn',20],[38,'layerBtn'],[58,'light',-17],[86,'light'],[104,'out',4],[122,'out'],[148,'printBtn',-9],[165,'printBtn'],[193,'scale',34],[211,'scale'],[226,'hundred',-10],[246,'hundred'],[267,'previewBtn',-22],[290,'previewBtn'],[313,'rest',14],[350,'rest']];
 const clicks={31:'layerBtn',66:'light',110:'work',153:'printBtn',199:'scale',234:'hundred',276:'previewBtn'};
 const screenshots={0:'model',65:'layers',70:'off',120:'hidden',177:'plot',229:'scale',255:'selected',326:'preview'};
 let lastClick=-999,prevState='',cursor;
 for(let frame=0;frame<end;frame++){
  const t=frame-first;
  if(stills && !(t in clicks||t in screenshots))continue;
  let position=locations.start;
  if(t>0)for(let j=1;j<keys.length;j++){const [a,from]=keys[j-1],[b,to,bend=0]=keys[j];if(t<=b){position=lerp(locations[from],locations[to],(t-a)/(b-a),bend);break}}
  const age=(t-lastClick)/fps,key=JSON.stringify([position,age<=.44?age:null]);
  if(!stills&&frame>0&&prevState===key&&!(t in clicks)&&!(t in screenshots)){fs.linkSync(file(frame-1),file(frame));continue}
  prevState=key;cursor=position;await page.mouse.move(...cursor);
  if(t in clicks){const id=clicks[t];assert.equal(await page.evaluate(([x,y,id])=>!!document.elementFromPoint(x,y)?.closest('#'+id),[...cursor,id]),true,`Off target: ${name} ${id} ${cursor}`);await page.mouse.click(...cursor);lastClick=t;
   if(id==='layerBtn')locations.light=await get('light');
   if(id==='printBtn'){locations.scale=await get('scale',.9);locations.previewBtn=await get('previewBtn')}
   if(id==='scale')locations.hundred=await get('hundred',.25);
  }
  assert.deepEqual(errors,[]);await page.evaluate(args=>pointer(...args),[...position,(t-lastClick)/fps]);
  if(stills&&!(t in screenshots))continue;
  const {data}=await cdp.send('Page.captureScreenshot',{format:'png',optimizeForSpeed:true,clip:{x:0,y:0,...view,scale:1.2},captureBeyondViewport:true});
  const png=Buffer.from(data,'base64');if(t===0||!frame){assert.equal(png.readUInt32BE(16),1920);assert.equal(png.readUInt32BE(20),1080)}
  if(!stills)fs.writeFileSync(file(frame),png);
  if(t in screenshots)fs.writeFileSync(path.join(base,`${name}-${screenshots[t]}.png`),png);
 }
 assert.equal(await page.locator('#preview').isVisible(),true);assert.ok(await page.locator('#preview .sheet svg path').count()>40);
 if(!stills){const output=path.join(temp,'movie.mp4');execFileSync('ffmpeg',['-y','-v','error','-framerate',String(fps),'-i',path.join(temp,'%04d.png'),'-i',voice,'-af','apad','-t',String(end/fps),'-c:v','libx264','-preset','fast','-crf','14','-threads','4','-pix_fmt','yuv420p','-c:a','aac','-b:a','128k','-ar','48000','-movflags','+faststart',output]);fs.copyFileSync(output,path.join(base,name+'.mp4'))}
 console.log({name,wav,first:first/fps,duration:end/fps,clicks:Object.entries(clicks).map(([t,id])=>[id,(+t+first)/fps,locations[id]||locations.out])});
 }finally{await page.close();fs.rmSync(temp,{recursive:true,force:true})}
}
(async()=>{const browser=await chromium.launch({headless:true,executablePath:chrome,args:['--disable-background-networking']});try{await Promise.all(['zh','en'].map(l=>render(browser,l)))}finally{await browser.close()}})().catch(e=>{console.error(e);process.exitCode=1});
