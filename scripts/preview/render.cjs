// Record English and Chinese reply drafts in an offline sample inbox.
// Run NODE_PATH="/tmp/cd-mail-capture/node_modules:$HOME/.agents/skills/pptx/node_modules" node scripts/preview/render.cjs
// Requires Chrome, Playwright, lucide-static@0.468.0, FFmpeg, ffprobe and the local mail WAVs.
'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const {pathToFileURL} = require('node:url');
const {execFileSync} = require('node:child_process');
const {chromium} = require('playwright');
const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const icons = path.dirname(require.resolve('lucide-static/icons/inbox.svg'));
const output = process.env.BASE_OUT || '/tmp/crossdive-v3/base';
fs.mkdirSync(output,{recursive:true});
const fps = 30, delay = .15, viewport={width:1280,height:720};
const replies = {en:'Hi Grace, Tuesday at 10 works for me. Thanks!',zh:'Grace，你好！周二上午十点我可以，到时见。'};
const ease = x => (x=Math.min(1,Math.max(0,x)), x*x*(3-2*x));
function move(a,b,t){const k=ease(t);return [a[0]+(b[0]-a[0])*k,a[1]+(b[1]-a[1])*k-12*Math.sin(k*Math.PI)]}
async function record(browser,lang){
  const name=lang==='zh'?'mail-zh':'mail', voice=path.join(__dirname,`voice/${name}.wav`);
  const audioSeconds=Number(execFileSync('ffprobe',['-v','error','-show_entries','format=duration','-of','csv=p=0',voice]));
  const start=Math.ceil((audioSeconds+delay+.25)*fps);
  const open=start+29, reply=open+43, edit=reply+19, type=edit+9, frames=type+64;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crossdive-'+name+'-'));
  const page=await browser.newPage({viewport,deviceScaleFactor:1,offline:true,locale:lang==='zh'?'zh-CN':'en-US'});
  try {
    const url=pathToFileURL(path.join(__dirname,'mail.html'));url.searchParams.set('lang',lang);
    await page.goto(url.href);
    const names=await page.locator('i').evaluateAll(nodes=>[...new Set(nodes.map(n=>n.textContent.trim()))]);
    const images=Object.fromEntries(names.map(n=>[n,fs.readFileSync(path.join(icons,n+'.svg'),'utf8')]));
    await page.evaluate(async images=>{document.querySelectorAll('i').forEach(i=>i.innerHTML=images[i.textContent.trim()]);await document.fonts.ready},images);
    const session=await page.context().newCDPSession(page);
    const point=async sel=>{const r=await page.locator(sel).boundingBox();return [r.x+r.width/2,r.y+r.height/2]};
    const target=await page.locator('#m1>span:first-of-type').evaluate(el=>{
      const text=new Range(); text.selectNodeContents(el); const r=text.getBoundingClientRect();
      return [r.right-5,r.y+r.height*.75];
    });
    const rest=[976,612];let button,field,contact,downAt=-100;
    const file=i=>path.join(dir,`${String(i).padStart(3,'0')}.png`);
    for(let i=0;i<frames;i++){
      // The inbox is static while the voice request is being made.
      if(i>0 && i<start){fs.linkSync(file(0),file(i));continue}
      const cursor=i<=open+4 ? move(rest,target,(i-start)/23)
        : i<=reply+4 ? move(target,button,(i-open-14)/21)
        : i<=edit+6 ? move(button,field,(i-reply-6)/11)
        : move(field,[885,561],(i-edit-6)/18);
      await page.mouse.move(...cursor);
      if(i===open||i===reply||i===edit){
        await page.mouse.down(); contact=cursor; downAt=i;
      }
      if(i===downAt+4){
        await page.mouse.up();
        if(downAt===open)button=await point('#reply');
        if(downAt===reply)field=await point('#body');
      }
      if(i===type)await page.keyboard.insertText(replies[lang]);
      // Match CDFlashView's 26 steps, 420 ms duration and NSCursor hotspot.
      const d=Math.min(1,Math.floor((i-downAt)*26/(fps*.42))/26);
      await page.evaluate(({cursor,contact,d,caret})=>{
        const el=id=>document.getElementById(id);
        el('cursor').style.transform=`translate(${cursor[0]-6.5}px,${cursor[1]-6.5}px)`;
        const ring=el('ring');
        ring.style.opacity=.9*(1-d);
        if(d<1){
          const stroke=Math.max(2,4*(1-d)),diameter=2*Math.max(6,70*d)-stroke;
          Object.assign(ring.style,{left:contact[0]+'px',top:contact[1]+'px',width:diameter+'px',height:diameter+'px',borderWidth:stroke+'px'});
        }
        el('body').style.setProperty('--caret',caret);
      },{cursor,contact,d,caret:i<type||Math.cos((i-type)*.2)>0?1:0});
      const {data}=await session.send('Page.captureScreenshot',{format:'png',optimizeForSpeed:true,clip:{x:0,y:0,...viewport,scale:1.5},captureBeyondViewport:true});
      fs.writeFileSync(file(i),data,'base64');
    }
    if((await page.locator('#body').innerText())!==replies[lang]||await page.locator('#drafts').innerText()!=='1')throw Error('Draft text or state does not match');
    const ff=(...args)=>execFileSync('ffmpeg',['-y','-v','error',...args],{cwd:dir});
    ff('-framerate',String(fps),'-i','%03d.png','-i',voice,'-af',`adelay=${delay*1000}:all=1,apad`,'-t',String(frames/fps),'-c:v','libx264','-pix_fmt','yuv420p','-preset','fast','-crf','16','-c:a','aac','-b:a','96k','-ar','48000','-movflags','+faststart','out.mp4');
    ff('-i',file(type+16),'-frames:v','1','-compression_level','9','cover.png');
    ff('-i','out.mp4','-vf',`select='eq(n,${open+3})+eq(n,${reply+3})+eq(n,${edit+3})+eq(n,${frames-1})',scale=800:-2,tile=2x2`,'-frames:v','1',`/tmp/crossdive-${name}-review.png`);
    fs.copyFileSync(path.join(dir,'out.mp4'),path.join(output,name+'.mp4'));
    fs.copyFileSync(path.join(dir,'cover.png'),path.join(output,name+'.png'));
    console.log(name,{audioEnd:audioSeconds+delay,firstMove:start/fps,firstClick:open/fps,reply:reply/fps,edit:edit/fps,duration:frames/fps});
  } finally {await page.close();fs.rmSync(dir,{recursive:true,force:true})}
}
async function main(){
  const browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking']});
  try{await Promise.all(['en','zh'].map(lang=>record(browser,lang)))}finally{await browser.close()}
}
main().catch(error=>{console.error(error);process.exitCode=1});
