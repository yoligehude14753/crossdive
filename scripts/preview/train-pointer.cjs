// Add the three recorded taps to the clean 12306 clip from train.sh, leaving its audio intact.
// Run node scripts/preview/train-pointer.cjs [path/to/clean-train.mp4] before captioning.
// Requires Node 20+, sharp, FFmpeg and ffprobe. Set PREVIEW_BASE to change the output folder.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const sharp = require(require.resolve('sharp',{paths:[__dirname, path.join(os.homedir(),'.agents/skills/pptx')]}));
const input = path.resolve(process.argv[2] || path.join(__dirname,'../../site/media/train.mp4'));
const output = process.env.PREVIEW_BASE || '/tmp/crossdive-v3/base';
// Tip coordinates in the 864 × 1920 capture. Finish the press just before each UI transition.
const taps = [
  {start:178, hit:193, end:202, from:[581,916], tip:[802,746]}, // November 21
  {start:249, hit:268, end:275, from:[636,941], tip:[456,806]}, // Search trains
  {start:391, hit:413, end:425, from:[489,861], tip:[297,626]} // G1063
];
const clamp = n => Math.max(0, Math.min(1,n));
function sprite(frame,tap){
  const {start,hit,end,from,tip}=tap;
  const dt=frame-hit;
  const u=clamp((frame-start)/(hit-start-3)), k=u*u*(3-2*u);
  const x=from[0]+(tip[0]-from[0])*k, y=from[1]+(tip[1]-from[1])*k-22*Math.sin(Math.PI*u);
  const opacity=clamp((frame-start)/3)*clamp((end-frame)/4);
  const scale=2*(1-.13*Math.max(0,1-Math.abs(dt)/3));
  const pulse=clamp((dt+1)/11), radius=11+43*(1-(1-pulse)**2);
  const ripple=dt<0?'':`<g opacity="${Math.min(1,(1-pulse)*1.9)}"><circle r="${radius}" stroke="white" stroke-opacity=".7" stroke-width="9" fill="#fa492d" fill-opacity=".12"/><circle r="${radius}" stroke="#fa492d" stroke-width="5.8" fill="none"/></g>`;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="864" height="580" viewBox="0 500 864 580"><defs><filter id="shade" x="-55%" y="-40%" width="220%" height="210%"><feGaussianBlur stdDeviation="1.3"/></filter></defs><g opacity="${opacity}" transform="translate(${x} ${y})">${ripple}<g transform="scale(${scale})" stroke-linejoin="round" stroke-width="1.8"><path filter="url(#shade)" transform="translate(0 1.45)" opacity=".42" stroke="#182334" fill="#182334" d="M0 0 .6 26 7.6 19.1 12.8 30.2 18.4 27.5 13.1 16.5 23 16.1Z"/><path fill="white" stroke="#111317" d="M0 0 .6 26 7.6 19.1 12.8 30.2 18.4 27.5 13.1 16.5 23 16.1Z"/></g></g></svg>`);
}
(async()=>{
 const meta=JSON.parse(execFileSync('ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=width,height,nb_frames,r_frame_rate','-of','json',input])).streams[0];
 if(meta.width!==864||meta.height!==1920||Number(meta.nb_frames)!==486||meta.r_frame_rate!=='30/1') throw Error('Use the original 16.2 s train.sh cut.');
 fs.mkdirSync(output,{recursive:true});
 const temp=fs.mkdtempSync(path.join(output,'.rail-'));
 const run=args=>execFileSync('ffmpeg',['-v','error','-y',...args],{stdio:'inherit'});
 try{
  const blank=path.join(temp,'blank.png');
  await sharp({create:{width:864,height:580,channels:4,background:'#00000000'}}).png().toFile(blank);
  for(let i=0;i<Number(meta.nb_frames);i++){
    const png=path.join(temp,`${i}.png`),event=taps.find(t=>i>t.start&&i<t.end);
    if(!event){fs.linkSync(blank,png);continue;}
    await sharp(sprite(i,event)).ensureAlpha().png().toFile(png);
  }
  const movie=path.join(temp,'train.mp4');
  run(['-i',input,'-framerate','30','-i',path.join(temp,'%d.png'),'-filter_complex','[0:v][1:v]overlay=0:500:format=yuv420:shortest=1[v]','-map','[v]','-map','0:a:0','-c:v','libx264','-preset','fast','-crf','15','-c:a','copy','-movflags','+faststart',movie]);
  run(['-i',movie,'-vf',"select='eq(n,196)+eq(n,271)+eq(n,416)',crop=864:640:0:400,scale=480:-2,tile=3x1:padding=4:color=black",'-frames:v','1','-q:v','2',path.join(output,'../train-clicks.jpg')]);
  run(['-i',movie,'-ss','14.4','-frames:v','1',path.join(output,'train.png')]);
  fs.renameSync(movie,path.join(output,'train.mp4'));
 }finally{fs.rmSync(temp,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exitCode=1});
