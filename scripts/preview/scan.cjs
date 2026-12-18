// Capture the two-page receipt scanner in Chinese and English. Both receipts are fictional.
// Run NODE_PATH="$HOME/.agents/skills/pptx/node_modules" node scripts/preview/scan.cjs
// Requires Playwright, Chrome, FFmpeg, ffprobe and voice/scan{,-zh}.wav or macOS say.
'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{pathToFileURL}=require('node:url');
const {execFileSync:exec}=require('node:child_process'),{chromium}=require('playwright');
const fps=30, output=path.resolve(__dirname,'../../site/media'), chrome=process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
async function render(browser,zh){
  const id=zh?'scan-zh':'scan', dir=fs.mkdtempSync(path.join(os.tmpdir(),`crossdive-${id}-`));
  const ff=(...args)=>exec('ffmpeg',['-v','error','-y',...args],{cwd:dir});
  const page=await browser.newPage({viewport:{width:432,height:960},deviceScaleFactor:2,offline:true,isMobile:true,hasTouch:true,locale:zh?'zh-CN':'en-US'});
  try {
    let voice=path.join(__dirname,'voice',id+'.wav');
    if(!fs.existsSync(voice)){
      exec('say',['-v',zh?'Tingting':'Samantha','-r',zh?'180':'170','-o',path.join(dir,'voice.aiff'),zh?'把这两张报销单扫成一个 PDF。':'Scan these two receipts into a single PDF.']);
      voice=path.join(dir,'voice.wav');ff('-i','voice.aiff','-ac','1','-ar','16000',voice);
    }
    const duration=Number(exec('ffprobe',['-v','error','-show_entries','format=duration','-of','csv=p=0',voice],{encoding:'utf8'}));
    const first=Math.ceil((duration+.32)*fps), actions=new Map([[0,'next'],[1.71,'next'],[3.01,'enhance'],[4.46,'export'],[5.94,'save']].map(([seconds,button])=>[first+Math.round(seconds*fps),button]));
    const frames=first+Math.round(8.24*fps), url=pathToFileURL(path.join(__dirname,'scan.html'));url.searchParams.set('lang',zh?'zh':'en');
    page.on('pageerror',e=>console.error(e)); await page.goto(url.href);await page.evaluate(()=>document.fonts.ready);
    let prior=null;
    for(let k=0;k<frames;k++){
      const t=k/fps, offset=(k-first)/fps;
      if(actions.has(k)){
        await page.evaluate(t=>window.tick(t),t);
        const b=await page.locator('#'+actions.get(k)).boundingBox({timeout:1000});if(!b)throw Error('Action target missing '+actions.get(k));
        await page.touchscreen.tap(b.x+b.width/2,b.y+b.height/2);
      }
      const changing=k===0||actions.has(k)||t<2.74||(offset>=0&&offset<1.72)||(offset>=4.46&&offset<4.8)||(offset>=5.94&&offset<7.48);
      const file=path.join(dir,String(k).padStart(3,'0')+'.png');
      if(changing){const data=await page.evaluate(t=>{window.tick(t);return document.querySelector('canvas').toDataURL('image/png').split(',')[1]},t);fs.writeFileSync(file,data,'base64');prior=file}else fs.linkSync(prior,file);
    }
    if(await page.evaluate(()=>window.screenStep())!==5)throw Error('Missing final PDF view');
    ff('-framerate','30','-i','%03d.png','-i',voice,'-af','apad','-t',String(frames/fps),'-c:v','libx264','-preset','fast','-crf','17','-pix_fmt','yuv420p','-c:a','aac','-ar','48000','-b:a','96k','-movflags','+faststart',id+'.mp4');
    ff('-i','042.png','-frames:v','1','-compression_level','9',id+'.png');
    const checks=[1.4,first/fps+1,first/fps+2.5,first/fps+3.6,first/fps+5.2,first/fps+7.9];
    ff('-i',id+'.mp4','-vf',`select='${checks.map(s=>`eq(n,${Math.round(s*fps)})`).join('+')}',scale=245:-2,tile=3x2`,'-frames:v','1',`/tmp/cd-${id}-sheet.png`);
    for(const file of [id+'.mp4',id+'.png'])fs.copyFileSync(path.join(dir,file),path.join(output,file));
    console.log(id,{duration,firstAction:first/fps,total:frames/fps,bytes:fs.statSync(path.join(output,id+'.mp4')).size,voice});
  } finally {await page.close();fs.rmSync(dir,{recursive:true,force:true})}
}
(async()=>{const browser=await chromium.launch({headless:true,executablePath:chrome,args:['--disable-background-networking']});try{await Promise.all([render(browser,false),render(browser,true)])}finally{await browser.close()}})().catch(e=>{console.error(e);process.exitCode=1});
