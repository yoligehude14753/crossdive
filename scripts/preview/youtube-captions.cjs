// Render the two spoken YouTube requests as on-video dictation, preserving the base audio.
// NODE_PATH="$HOME/.agents/skills/pptx/node_modules" node scripts/preview/youtube-captions.cjs [--stills]
// Needs Playwright, Chrome, FFmpeg, voice/youtube*.wav and CAPTION_BASE/youtube{,-zh}.mp4.
'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {execFileSync,execFile}=require('node:child_process');
const exec=require('node:util').promisify(execFile);
const {chromium}=require('playwright');
const base=path.resolve(process.env.CAPTION_BASE||'/tmp/crossdive-v3/base');
const output=path.resolve(process.env.CAPTION_OUT||path.join(__dirname,'../../site/media'));
const temp=path.resolve(process.env.CAPTION_TEMP||'/tmp/crossdive-v3'), fps=30;
const stills=process.argv.includes('--stills'), second=7.3;
const scripts={
 'youtube-zh':[
  [[0,'在'],[.19,' YouTube'],[.85,' 上'],[1.04,'播放'],[1.49,'太浩湖'],[2.17,'的'],[2.34,'风景'],[2.81,'视频。']],
  [[0,'换成'],[.41,'右边'],[.85,'那条'],[1.26,'山间'],[1.77,'徒步'],[2.18,'的。']]
 ],
 youtube:[
  [[0,'Play'],[.23,' the'],[.34,' Lake'],[.54,' Tahoe'],[.94,' scenery'],[1.38,' video'],[1.83,' on'],[2,' YouTube.']],
  [[0,'Switch'],[.28,' to'],[.43,' the'],[.54,' mountain'],[.94,' hike'],[1.23,' on'],[1.40,' the'],[1.56,' right.']]
 ]
};
function audio(name){
 const wav=path.join(__dirname,'voice',name+'.wav');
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
  ctx.clearRect(0,0,ax,cropH);const t=i/fps-delay,fade=1-ease((t-duration-.48)/.18), data=lines.map(()=> '');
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
 return {size,top,lines,bounds:[W,canvas.height],frames:Math.ceil((duration+delay+.67)*fps),poster:Math.round((duration+delay+.08)*fps)};
}
async function render(browser,name){
 const input=path.join(base,name+'.mp4');
 const page=await browser.newPage({offline:true});
 const work=fs.mkdtempSync(path.join(os.tmpdir(),'cd-yt-sub-'));
 const ff=(...args)=>exec('ffmpeg',['-nostdin','-v','error','-y',...args],{cwd:work});
 const layers=[];
 try{
  for(const [n,cue] of scripts[name].entries()){
   const timing=audio(name+'-'+(n+1));
   const stats=await page.evaluate(setup,{W:1920,H:1080,name,cue,breaks:[],...timing,delay:0,fps});
   layers.push(stats);
   const indexes=stills?[Math.floor(stats.poster*.50),stats.poster]:Array.from({length:stats.frames},(_,i)=>i);
   for(let j=0;j<indexes.length;j+=12){
    const chunk=indexes.slice(j,j+12);
    const pngs=await page.evaluate(ids=>ids.map(window.render),chunk);
    pngs.forEach((data,k)=>fs.writeFileSync(path.join(stills?temp:work,`${name}-${n}-${chunk[k]}.png`),data,'base64'));
   }
   console.log(name,n+1,stats.lines.join(' '),timing.duration,stats.size,stats.top);
  }
  if(stills)return;
  const streams=JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-of','json',input])).streams;
  const v=streams.find(s=>s.codec_type==='video');
  if(v.width!==1920||v.height!==1080||v.avg_frame_rate!=='30/1'||!streams.some(s=>s.codec_type==='audio'))throw Error('Expected 1080p30 with audio');
  const over=i=>`overlay=0:${layers[i].top}:eof_action=pass:repeatlast=0:format=auto`;
  const graph=`[2:v]setpts=PTS+${second}/TB[late];[0:v][1:v]${over(0)}[first];[first][late]${over(1)},format=yuv420p[film]`;
  await ff('-i',input,'-framerate',String(fps),'-i',name+'-0-%d.png','-framerate',String(fps),'-i',name+'-1-%d.png','-filter_complex',graph,'-map','[film]','-map','0:a:0','-c:a','copy','-c:v','libx264','-threads','4','-preset','fast','-crf','15','-movflags','+faststart','film.mp4');
  await ff('-ss',String(layers[0].poster/fps),'-i','film.mp4','-frames:v','1','cover.png');
  fs.renameSync(path.join(work,'film.mp4'),path.join(output,name+'.mp4'));
  fs.renameSync(path.join(work,'cover.png'),path.join(output,name+'.png'));
  console.log('Rendered',name);
 }finally{await page.close();fs.rmSync(work,{force:true,recursive:true})}
}
(async()=>{
 const names=process.argv.slice(2).filter(s=>!s.startsWith('--'));
 fs.mkdirSync(stills?temp:output,{recursive:true});
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--disable-background-networking']});
 try{await Promise.all((names.length?names:Object.keys(scripts)).map(name=>render(browser,name)))}finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
