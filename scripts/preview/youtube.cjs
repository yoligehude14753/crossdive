// Render the two-request YouTube demo in Chinese and English, with the native macOS pointer.
// NODE_PATH="/tmp/cd-mail-capture/node_modules:$HOME/.agents/skills/pptx/node_modules" node scripts/preview/youtube.cjs [--stills]
// Requires Playwright, lucide-static, macOS desktop thumbnails, Chrome, FFmpeg, and the adjacent footage and WAVs.
'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{pathToFileURL}=require('node:url');
const {execFileSync,execFile}=require('node:child_process'),{promisify}=require('node:util'), exec=promisify(execFile);
const {chromium}=require('playwright');
const root=process.env.YT_WORK||'/tmp/crossdive-v3',out=process.env.YT_OUTPUT||path.join(root,'base'),still=process.argv.includes('--stills'),fps=30,total=450;
const chrome=process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const names='panel-left chevron-left chevron-right panels-top-left lock-keyhole rotate-cw share plus copy menu search mic bell house clapperboard square-play circle-user-round history pause skip-forward volume-2 captions settings picture-in-picture-2 rectangle-horizontal maximize route mountain-snow sun trees waves aperture map ellipsis-vertical thumbs-up thumbs-down forward bookmark ellipsis'.split(' ');
const icons=Object.fromEntries(names.map(n=>[n,fs.readFileSync(require.resolve('lucide-static/icons/'+n+'.svg'),'utf8')]));
const loc=p=>pathToFileURL(p).href;
const imageFiles={coast:'Big Sur Coastline',desert:'The Desert Light',sunset:'Catalina Sunset',island:'Catalina Light',road:'Big Sur Road'};
const ff=(...args)=>exec('ffmpeg',['-nostdin','-y','-v','error',...args]);
async function assets(temp){
 const images={},frames={};
 await Promise.all(Object.entries(imageFiles).map(async([id,name])=>{const file=path.join(temp,id+'.jpg');await exec('sips',['-s','format','jpeg','-s','formatOptions','95','/System/Library/Desktop Pictures/.thumbnails/'+name+'.heic','--out',file]);images[id]=loc(file)}));
 await Promise.all(['lake','hike'].map(async key=>{const src=path.join(__dirname,key==='lake'?'mac-video-source.mp4':'youtube-hike.mp4');
 if(!fs.existsSync(src)&&still){images.hike=images.road;frames.hike=Array(200).fill(images.road);return}
 await ff('-i',src,'-t',still?'0.25':key==='lake'?'7.0':'4.8','-vf','fps=30,scale=1230:692:force_original_aspect_ratio=increase,crop=1230:692','-q:v','2','-start_number','0',path.join(temp,key+'-%03d.jpg'));
 frames[key]=fs.readdirSync(temp).filter(f=>f.startsWith(key+'-')).sort().map(f=>loc(path.join(temp,f)));images[key]=frames[key][3];if(!images[key])throw Error('No frames for '+key);
 }));return {images,frames};
}
const mix=(a,b,t,arc=0)=>{t=Math.min(1,Math.max(t,0));const u=t*t*(3-2*t);return [a[0]+(b[0]-a[0])*u,a[1]+(b[1]-a[1])*u+Math.sin(u*Math.PI)*arc]};
async function render(browser,zh,temp,{images,frames}){
 const name=zh?'youtube-zh':'youtube',dir=path.join(temp,name);fs.mkdirSync(dir);
 const voice=n=>path.join(__dirname,'voice',`${name}-${n}.wav`),file=n=>path.join(dir,String(n).padStart(3,'0')+'.jpg');
 const page=await browser.newPage({viewport:{width:1280,height:720},deviceScaleFactor:1,offline:true,locale:zh?'zh-CN':'en-US'});page.on('pageerror',err=>console.log(err));
 await page.goto(loc(path.join(__dirname,'youtube.html'))+'?lang='+(zh?'zh':'en'));await page.evaluate(a=>window.setup(a),{images,icons});
 const cdp=await page.context().newCDPSession(page),point=async sel=>{const b=await page.locator(sel).boundingBox();if(!b)throw Error(sel);return [b.x+.52*b.width,b.y+.51*b.height]};
 const f1=zh?132:108,f2=zh?327:311,first=await point('#tile-1 .thumb'),origin=[318,433],idle=[773,490],rest=[945,480];let second;
 const captures=new Map([[0,'home'],[f1-2,'select'],[f1+5,'lake-click'],[f1+45,'lake'],[f2-2,'switch'],[f2+5,'hike-click'],[f2+51,'hike']]);
 for(let n=0;n<total;n++){
  if(still&&!captures.has(n)&&![f1,f2].includes(n))continue;
  if(n>0&&n<f1-24){fs.linkSync(file(0),file(n));continue}
  const pt=n<f1+15?mix(origin,first,(n-f1+21)/18,-24):n<f2-22?mix(first,idle,(n-f1-15)/18,13):n<f2+14?mix(idle,second,(n-f2+22)/19,-19):mix(second,rest,(n-f2-14)/20,14);
  const click=n>=f2?second:first, f=n>=f2?f2:f1;
  if(n===f1||n===f2){await page.mouse.click(...pt);if(n===f1)second=await point('#rec-3 .thumb');console.log(name,'click',n,pt)}
  const stream=n>=f2?frames.hike:frames.lake,source=n>=f1?stream[(n-f)%stream.length]:null;
  const actual=await page.evaluate(o=>window.tick(o),{source,t:(n-f)/fps,x:pt[0],y:pt[1],p:(n-f)/(.42*fps),rx:click[0],ry:click[1]});
  if(actual!==(n<f1?-1:n<f2?1:3))throw Error(`Wrong thumbnail at ${n}: ${actual}`);
  const {data}=await cdp.send('Page.captureScreenshot',{format:'jpeg',quality:96,optimizeForSpeed:true,clip:{x:0,y:0,width:1280,height:720,scale:1.5},captureBeyondViewport:true});fs.writeFileSync(file(n),Buffer.from(data,'base64'));
  if(captures.has(n))fs.copyFileSync(file(n),path.join(root,`${name}-${captures.get(n)}.jpg`));
 }
 await page.close();if(still)return;
 await ff('-framerate','30','-i',path.join(dir,'%03d.jpg'),'-i',voice(1),'-i',voice(2),'-filter_complex','[2:a]adelay=7300:all=1[b];[1:a][b]amix=inputs=2:duration=longest:normalize=0,apad[a]','-map','0:v','-map','[a]','-t','15','-c:v','libx264','-preset','fast','-threads','4','-pix_fmt','yuv420p','-crf','16','-c:a','aac','-ar','48000','-b:a','128k','-movflags','+faststart',path.join(dir,'out.mp4'));
 const dest=path.join(out,name+'.mp4');fs.renameSync(path.join(dir,'out.mp4'),dest);console.log(name,execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_name,width,height,duration,nb_frames','-of','compact',dest],{encoding:'utf8'}));
}
(async()=>{fs.mkdirSync(out,{recursive:true});const temp=fs.mkdtempSync(path.join(os.tmpdir(),'yt-take-'));let browser;try{const data=await assets(temp);browser=await chromium.launch({headless:true,executablePath:chrome,args:['--disable-background-networking','--allow-file-access-from-files']});await Promise.all([true,false].map(zh=>render(browser,zh,temp,data)))}finally{if(browser)await browser.close();fs.rmSync(temp,{recursive:true,force:true})}})().catch(e=>{console.error(e);process.exitCode=1});
