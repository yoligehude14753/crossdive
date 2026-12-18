// Add voice-synced dictation and waveform to the cursor-equipped CrossDive footage.
// NODE_PATH="$HOME/.agents/skills/pptx/node_modules" node scripts/preview/captions.cjs mac-video-zh watch win-cad  (no names runs all, --sample uses old footage only in /tmp).
// Needs Chrome, Playwright, FFmpeg, ffprobe, voice WAVs and 30 fps base films under CAPTION_BASE (default /tmp/crossdive-v3/base).
'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {execFileSync,execFile}=require('node:child_process');
const exec=require('node:util').promisify(execFile);
const {chromium}=require('playwright');
const root=path.resolve(__dirname,'../../site/media'), base=path.resolve(process.env.CAPTION_BASE||'/tmp/crossdive-v3/base');
const temp=path.resolve(process.env.CAPTION_TEMP||'/tmp/crossdive-v3'), fps=30;
const sample=process.argv.includes('--sample'), stills=process.argv.includes('--stills');
const output=sample?temp:path.resolve(process.env.CAPTION_OUT||root);
const cues={
 'mac-video-zh':[[0,'把'],[.22,'开头'],[.63,'两秒'],[1.12,'剪掉，'],[1.88,'再加'],[2.27,'一秒'],[2.72,'淡入。']],
 'mac-video':[[0,'Trim'],[.23,' the'],[.4,' first'],[.69,' two'],[.89,' seconds'],[1.4,' and'],[1.58,' add'],[1.78,' a'],[1.92,' one-second'],[2.41,' fade-in.']],
 'mail-zh':[[0,'帮我'],[.39,'给'],[.61,' Grace'],[1.02,' 写'],[1.25,'一封'],[1.68,'回信，'],[2.44,'周二'],[2.84,'上午'],[3.24,'十点'],[3.68,'我'],[3.91,'可以。']],
 mail:[[0,'Draft'],[.3,' a'],[.4,' reply'],[.79,' to'],[.93,' Grace.'],[1.71,' Tuesday'],[2.04,' at'],[2.27,' 10'],[2.56,' works'],[2.86,' for'],[3.02,' me.']],
 'win-cad-zh':[[0,'关'],[.12,'掉'],[.34,'家'],[.54,'具'],[.78,'图'],[1.04,'层，'],[1.69,'按'],[1.88,'一'],[1.98,'比'],[2.14,'一'],[2.34,'百'],[2.52,'预'],[2.72,'览'],[2.88,'打'],[3.06,'印'],[3.26,'这'],[3.46,'张'],[3.66,'图。']],
 'win-cad':[[0,'Hide'],[.22,' the'],[.36,' furniture'],[.70,' layer'],[1.08,' and'],[1.28,' preview'],[1.62,' this'],[1.88,' plan'],[2.14,' at'],[2.34,' a'],[2.42,' scale'],[2.66,' of'],[2.86,' one'],[3.02,' to'],[3.20,' a'],[3.38,' hundred.']],
 'watch-zh':[[0,'把'],[.16,'西'],[.28,'湖'],[.56,'群'],[.82,'山'],[1,'这'],[1.22,'条'],[1.5,'徒'],[1.74,'步'],[1.9,'路'],[2.04,'线'],[2.32,'发'],[2.54,'到'],[2.78,'我'],[2.93,'的'],[3.08,'手'],[3.28,'表'],[3.52,'上。']],
 watch:[[0,'Send'],[.26,' the'],[.40,' Ridge'],[.58,' Loop'],[.80,' hiking'],[1.16,' course'],[1.54,' to'],[1.72,' my'],[1.90,' watch.']],
 train:[[0,'查一下'],[.57,' 21'],[1.14,' 号'],[1.36,'北京南'],[1.95,'到'],[2.14,'天津南，'],[3.19,'上午'],[3.53,'九点半'],[4.14,'左右'],[4.48,'的'],[4.68,'高铁'],[5.04,'二等座。']],
 'flight-en':[[0,'Find'],[.22,' me a'],[.5,' nonstop'],[.95,' flight'],[1.25,' from'],[1.46,' New York'],[1.97,' to'],[2.12,' Boston'],[2.61,' this'],[2.89,' Friday'],[3.26,' morning.']]
};
// Explicit line breaks avoid shifting earlier words during dictation.
const breaks={'win-cad':['this'],watch:['hiking'],'watch-zh':['发'],train:['到','左右'],'flight-en':['from','this']};
const delays={'mac-video':.1,'mac-video-zh':.1,mail:.15,'mail-zh':.15};
function audio(name){
 const wav=path.join(__dirname,'voice',(name==='train'?'rail':name)+'.wav');
 const raw=execFileSync('ffmpeg',['-v','error','-i',wav,'-ac','1','-ar','16000','-f','s16le','-']);
 const signal=new Int16Array(raw.buffer,raw.byteOffset,raw.length/2), levels=[];
 for(let i=0;i<signal.length;i+=160){let energy=0;for(let j=i;j<Math.min(i+160,signal.length);j++)energy+=signal[j]**2;levels.push(Math.sqrt(energy/160));}
 const peak=[...levels].sort((x,y)=>x-y)[Math.floor(levels.length*.96)];
 return {levels:levels.map(x=>Math.min(1,(x/peak)**.73)),duration:signal.length/16000};
}
function setup({W,H,name,cue,breaks,levels,duration,delay,fps}){
 const phone=W<H,cn=name.endsWith('-zh')||name==='train',scale=phone?W/864:W/1920;
 const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
 const ax=phone?864:1920, edge=phone?34:100, padX=phone?32:42, padY=phone?29:28, waveW=phone?63:76, gap=phone?25:31;
 const maxWidth=ax-edge*2, cursor=phone?19:23, fontFamily=cn?'"PingFang SC", "Hiragino Sans GB", sans-serif':'-apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif';
 const font=x=>`550 ${x}px ${fontFamily}`;
 let size=phone?48:(cn?55:54), pieces=[],lines=[''];
 for(const [time,word] of cue){if(breaks.includes(word.trim()))lines.push(''); const i=lines.length-1; const part=lines[i]?word:word.trimStart();lines[i]+=part; pieces.push({time,part,i});}
 const maxText=maxWidth-padX*2-waveW-gap-cursor;
 ctx.font=font(size);while(lines.some(l=>ctx.measureText(l).width>maxText)&&size>27)ctx.font=font(--size);
 const lineHeight=Math.ceil(size*(phone?1.31:1.25)), margin=phone?30:44, cropH=lineHeight*lines.length+2*padY+2*margin;
 canvas.width=W;canvas.height=Math.ceil(cropH*scale/2)*2;
 const top=Math.round((H-(phone?H*.11:H*.127)-canvas.height+margin*scale)/2)*2;
 ctx.scale(scale,scale);ctx.font=font(size);ctx.textBaseline='middle';ctx.lineCap='round';
 function ease(t){t=Math.max(0,Math.min(1,t));return t*t*(3-2*t)}
 function box(x,y,w,h,r){ctx.beginPath();ctx.roundRect(x,y,w,h,r)}
 function rms(t){const i=Math.round(t*100);return ((levels[i-1]||0)+2*(levels[i]||0)+(levels[i+1]||0))/4}
 // Transcription arrives in short groups with Chinese characters revealed within each group.
 const seq=[];
 pieces.forEach(({time,part,i},n)=>{const next=pieces[n+1]?.time??duration, span=next-time;
   const units=cn && /^[\u4e00-\u9fff，。]+$/.test(part)?part.match(/[\u4e00-\u9fff][，。]?/g):[part];
   units.forEach((s,j)=>seq.push({text:s,line:i,at:time+span*j/units.length+Math.min(.11,span*.28)}));
 });
 const widths=seq.map((_,index)=>{const rows=lines.map(()=> '');for(const s of seq.slice(0,index+1))rows[s.line]+=s.text;return Math.max(...rows.map(l=>ctx.measureText(l).width));});
 window.render=i=>{
  ctx.clearRect(0,0,ax,cropH);const t=i/fps-delay,fade=1-ease((t-duration-.62)/.22), data=lines.map(()=> '');
  let textWidth=0,last=0;for(const [k,s] of seq.entries()){if(t>=s.at){data[s.line]+=s.text;last=s.line;}textWidth+=((widths[k]||0)-(widths[k-1]||0))*ease((t-s.at+.09)/.11);}
  const visible=last+1, width=Math.min(maxWidth,padX*2+waveW+gap+Math.max(20,textWidth)+cursor), height=2*padY+visible*lineHeight;
  const x=(ax-width)/2,y=cropH-margin-height+10*(1-fade);const rad=Math.min(height/2,phone?45:53);
  ctx.save();ctx.globalAlpha=fade;ctx.shadowColor='rgba(0,0,0,.35)';ctx.shadowOffsetY=7;ctx.shadowBlur=21;
  box(x,y,width,height,rad);ctx.fillStyle='rgba(21,23,27,.955)';ctx.fill();ctx.shadowColor='transparent';ctx.strokeStyle='rgba(255,255,255,.26)';ctx.lineWidth=1.7;ctx.stroke();
  const cy=y+height/2,gx=x+padX,thick=phone?7:8;
  for(let k=0;k<7;k++){
   const wave=rms(t+(k-3)*.034),envelope=Math.sin((k+1)*Math.PI/8)**.7;
   const h=thick+(phone?51:59)*envelope*(.2+.8*wave)*(.65+.35*Math.sin(k*2+t*21)**2);
   const wx=gx+thick/2+(waveW-thick)*k/6;
   ctx.beginPath();ctx.strokeStyle=k<4?'#FF684B':'#FF8B56';ctx.lineWidth=thick;ctx.moveTo(wx,cy-(h-thick)/2);ctx.lineTo(wx,cy+(h-thick)/2);ctx.stroke();
  }
  const tx=gx+waveW+gap;
  for(let l=0;l<visible;l++){
   const row=data[l];const ty=y+padY+lineHeight*(l+.5);
   ctx.fillStyle='#FCFCFB';ctx.fillText(row,tx,ty+(cn?1:2));
   if(l===last){const cx=tx+ctx.measureText(row).width+8;ctx.fillStyle=`rgba(255,125,82,${.7+.3*Math.cos(t*9)})`;box(cx,ty-size*.47,4.5,size*.97,2.25);ctx.fill();}
  }
  ctx.restore();return canvas.toDataURL('image/png').split(',')[1];
 };
 return {size,top,lines,bounds:[W,canvas.height],frames:Math.ceil((duration+delay+.85)*fps),poster:Math.round((duration+delay+.08)*fps)};
}
async function render(browser,name){
 if(!cues[name])throw Error('Unknown film '+name);
 const input=path.join(sample?root:base,name+'.mp4'), final=path.join(output,(sample?'sample-':'')+name);
 const video=JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-of','json',input])).streams;
 const {width:W,height:H,avg_frame_rate}=video.find(s=>s.codec_type==='video');
 if(!video.some(s=>s.codec_type==='audio')||avg_frame_rate!=='30/1')throw Error('Expected 30fps and audio: '+name);
 const page=await browser.newPage({offline:true});const work=fs.mkdtempSync(path.join(os.tmpdir(),'cd-caption-'));
 const ff=(...args)=>exec('ffmpeg',['-nostdin','-v','error','-y',...args],{cwd:work});
 try{
  const timing=audio(name),params={W,H,name,cue:cues[name],breaks:breaks[name]||[],...timing,delay:delays[name]||0,fps};
  const stats=await page.evaluate(setup,params);console.log(name,stats);
  const frames=Array.from({length:stats.frames},(_,i)=>i), poster=stats.poster;
  const use=stills?[Math.round(stats.poster*.49),poster]:frames;
  for(let j=0;j<use.length;j+=10){const batch=use.slice(j,j+10);const pngs=await page.evaluate(ns=>ns.map(window.render),batch);pngs.forEach((s,k)=>fs.writeFileSync(path.join(work,`${batch[k]}.png`),s,'base64'));}
  await page.close();
  const overlay=`[0:v][1:v]overlay=0:${stats.top}:eof_action=pass:repeatlast=0:format=auto,format=yuv420p[v]`;
  if(stills){for(const t of use)await ff('-ss',String(t/fps),'-i',input,'-i',`${t}.png`,'-filter_complex',overlay,'-map','[v]','-frames:v','1',path.join(temp,`sample-${name}-${t}.png`));return;}
  await ff('-i',input,'-framerate',String(fps),'-i','%d.png','-filter_complex',overlay,'-map','[v]','-map','0:a:0','-c:a','copy','-c:v','libx264','-threads','4','-preset','fast','-crf','15','-pix_fmt','yuv420p','-movflags','+faststart','film.mp4');
  await ff('-ss',String(poster/fps),'-i','film.mp4','-frames:v','1','cover.png');
  fs.renameSync(path.join(work,'film.mp4'),final+'.mp4');fs.renameSync(path.join(work,'cover.png'),final+'.png');console.log('Rendered',final);
 }finally{if(!page.isClosed())await page.close();fs.rmSync(work,{recursive:true,force:true})}
}
(async()=>{const names=process.argv.slice(2).filter(x=>!x.startsWith('--'));if(!names.length)names.push(...Object.keys(cues));fs.mkdirSync(output,{recursive:true});fs.mkdirSync(temp,{recursive:true});
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--disable-background-networking']});
 try{const workers=Array.from({length:Math.min(3,names.length)},async()=>{while(names.length)await render(browser,names.shift())});await Promise.all(workers)}finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
