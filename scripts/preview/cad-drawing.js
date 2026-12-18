// Original two-layer architectural drawing for the Windows demonstration.
// Load before win-cad.html's renderer, then call cadDrawing({ zh, furniture, print }).
// Requires a browser with SVG support. One drawing unit represents 20 mm in the model.
window.cadDrawing = function cadDrawing({zh = false, furniture = true, print = false} = {}) {
  const t = (cn,en) => zh ? cn : en;
  const [wall,cut,windowLine,door,fixture,fit,dim,axis,room,deck,ink,back] = print ?
    ['#151515','#555','#222','#333','#333','#222','#333','#777','#111','#777','#111','#fff'] :
    ['#e5edf2','#99aeba','#38e6f3','#81d8ff','#65c0eb','#ffba61','#a3e67b','#c16f77','#fcf0a1','#688d9b','#e8f2f6','#1f2c36'];
  let s='';
  const group=(a,fn)=>{s+=`<g ${a}>`;fn();s+='</g>'};
  const path=(d,c,w=1,a='')=>s+=`<path d="${d}" stroke="${c}" stroke-width="${w}" ${a}/>`;
  const line=(x,y,X,Y,c,w=1,a='')=>path(`M${x} ${y}L${X} ${Y}`,c,w,a);
  const rect=(x,y,w,h,c,sw=1,r=0,b='none')=>s+=`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" stroke="${c}" stroke-width="${sw}" fill="${b}"/>`;
  const circle=(x,y,r,c,w=1,b='none')=>s+=`<circle cx="${x}" cy="${y}" r="${r}" stroke="${c}" stroke-width="${w}" fill="${b}"/>`;
  const label=(x,y,str,size=13,color=room,anchor='middle',extra='')=>s+=`<text x="${x}" y="${y}" font-size="${size}" fill="${color}" text-anchor="${anchor}" ${extra}>${str}</text>`;
  const local=(x,y,rot,fn)=>group(`transform="translate(${x} ${y}) rotate(${rot})"`,fn);
  const stamp=(x,y,z,name)=>label(x,y,t(z,name),zh?16:14,room,'middle',`font-weight="500" letter-spacing="${zh?'2':'.65'}" stroke="${back}" stroke-width="4" paint-order="stroke"`);
  const id=print?'paperHatch':'modelHatch';
  const masonry=(x,y,l,vertical=false,thick=10)=>local(x,y,vertical?90:0,()=>rect(0,-thick/2,l,thick,wall,1.8,0,`url(#${id})`));
  const glazing=(x,y,len,v=false,n=3)=>local(x,y,v?90:0,()=>{
    rect(0,-4,len,8,windowLine,1.25);line(0,0,len,0,windowLine,1.4);
    for(let a=0;a<=n;a++)rect(a*len/n-1.6,-5,3.2,10,windowLine,1,0,back);
  });
  function span(x,y,l,openings,v=false,thick=10){let k=0;for(const [a,b,n] of openings){if(a>k)masonry(x+(v?0:k),y+(v?k:0),a-k,v,thick);if(n)glazing(x+(v?0:a),y+(v?a:0),b-a,v,n);k=b}if(l>k)masonry(x+(v?0:k),y+(v?k:0),l-k,v,thick)}
  const swing=(x,y,a,w=45,flip=1)=>local(x,y,a,()=>group(`transform="scale(1 ${flip})"`,()=>{rect(-1.5,0,3,w,door,1.2);path(`M${w} 0 A${w} ${w} 0 0 1 0 ${w}`,door,1.2);rect(-2,-4,3,8,door);rect(w-1,-4,3,8,door)}));
  function chain(x,y,rot,xs,ofs){local(x,y,rot,()=>{
    const shift=ofs<0?-1:1;line(xs[0]-6,ofs,xs.at(-1)+6,ofs,dim,.95);
    xs.forEach((p,i)=>{line(p,shift*10,p,ofs+shift*7,dim,.75);line(p-4,ofs+4,p+4,ofs-4,dim,2.1);if(i)label((p+xs[i-1])/2,ofs-4,(p-xs[i-1])*20,12.6,dim,'middle',`stroke="${back}" stroke-width="3" paint-order="stroke"`)});
  })}
  const axesX=[0,285,515,710,880,1030,1260], axesY=[0,220,300,555];
  const dotted='stroke-dasharray="26 7 4 7" opacity=".68"';
  function axes(){
    axesX.forEach((x,i)=>{line(x,-116,x,712,axis,.9,dotted);for(const y of [-130,726]){circle(x,y,13.5,axis,1.5,back);label(x,y+5,i+1,15,ink)}});
    axesY.forEach((y,i)=>{line(-126,y,1386,y,axis,.9,dotted);for(const x of [-140,1400]){circle(x,y,13.5,axis,1.5,back);label(x,y+5,'DCBA'[i],15,ink)}});
    chain(0,0,0,[0,45,145,180,245,285,355,445,515,565,665,710,765,825,880,915,995,1030,1095,1205,1260],-32);
    chain(0,0,0,axesX,-61);chain(0,0,0,[0,1260],-91);
    chain(0,555,0,[0,45,240,285,330,480,515,710,880,985,1030,1075,1215,1260],100);
    chain(0,555,0,axesX,129);chain(0,555,0,[0,1260],150);
    for(const x of [0,1260]){const sign=x?1:-1;chain(x,555,-90,[0,55,200,255,335,385,500,555],sign*38);chain(x,555,-90,[0,255,335,555],sign*70);chain(x,555,-90,[0,555],sign*101)}
  }
  function walls(){
    span(0,0,515,[[45,145,2],[180,245,2],[355,445,2]]);span(710,0,550,[[55,115,2],[205,285,2],[385,495,3]]);
    span(0,0,555,[[55,170,2],[355,500,3]],true);span(1260,0,555,[[55,170,2],[355,500,3]],true);
    span(0,555,1260,[[45,240,4],[330,480,3],[515,710,4],[710,880,4],[880,985,2],[1075,1215,3]]);
    span(515,65,195,[[18,50,1],[50,150,0],[150,177,1]]);swing(565,65,0,50);swing(665,65,180,50,-1);
    for(const x of [515,710])masonry(x,0,65,true);
    span(285,0,555,[[229,274,0]],true,8);swing(285,229,90,45);
    span(0,220,285,[[74,114,0],[199,239,0]],false,8);swing(74,220,0,40,-1);swing(239,220,180,40);
    masonry(157,0,220,true,7);span(285,220,230,[[163,208,0]],false,8);swing(493,220,180);
    masonry(515,65,155,true,8);masonry(710,65,155,true,8);masonry(880,0,220,true,8);
    span(710,220,170,[[23,65,0]],false,8);swing(733,220,0,42,-1);
    span(880,220,150,[[18,130,0]],false,8);span(1030,0,555,[[152,197,0],[325,370,0]],true,8);
    swing(1030,152,90,45,-1);swing(1030,325,90,45,-1);masonry(1030,270,230,false,8);
    span(0,300,285,[[184,229,0]],false,8);swing(184,300,0);masonry(285,300,180,false,7);
    for(const [x,y] of [[0,0],[285,0],[515,0],[710,0],[880,0],[1030,0],[1260,0],[0,555],[285,555],[515,555],[710,555],[880,555],[1030,555],[1260,555],[285,220],[515,220],[710,220],[880,220],[1030,220]])rect(x-7,y-7,14,14,wall,1,0,cut);
  }
  function builtins(){
    for(const [x,y,w,h] of [[5,5,148,211],[714,5,162,211],[289,304,190,195]])group('opacity=".38"',()=>{for(let a=20;a<w;a+=25)line(x+a,y,x+a,y+h,deck,.85);for(let b=20;b<h;b+=25)line(x,y+b,x+w,y+b,deck,.85)});
    function toilet(x,y,a){local(x,y,a,()=>{rect(-11,0,22,7,fixture,1.4,1);rect(-9,7,18,24,fixture,1.4,8);rect(-6,10,12,18,fixture,1,6);circle(0,3,1.4,fixture)})}
    function sink(x,y,a){local(x,y,a,()=>{rect(-21,0,42,27,fixture,1.3);rect(-15,5,30,17,fixture,1.2,7);circle(0,11,1.6,fixture);line(0,1,0,8,fixture,2)})}
    function shower(x,y,w,h){rect(x,y,w,h,fixture,1.2);path(`M${x} ${y}l${w} ${h}m0 -${h}l-${w} ${h}`,fixture,.8);circle(x+w/2,y+h/2,3,fixture,1,back)}
    shower(6,6,57,65);shower(815,7,60,64);toilet(7,112,-90);toilet(873,115,90);sink(152,91,90);sink(152,133,90);sink(716,71,-90);sink(716,113,-90);
    rect(68,7,81,40,fixture,1.4);rect(72,11,73,32,fixture,1.4,12);circle(81,27,2,fixture);
    for(const [x,y,w,h] of [[162,7,118,32],[162,39,31,126],[250,39,30,126],[292,8,30,151],[1036,232,218,32],[7,307,28,100]]){
      rect(x,y,w,h,fixture,1);let v=h>w;local(v?x+w:x,y,v?90:0,()=>{let l=v?h:w,d=v?w:h;for(let i=0;i<l-2;i+=l/Math.round(l/31)) {const p=l/Math.round(l/31);path(`M${i} 0l${p/2} ${d}l${p/2} -${d}v${d}`,fixture,.85)}})
    }
    rect(291,305,173,31,fixture,1.4);rect(291,336,31,153,fixture,1.4);for(let a=326;a<464;a+=34)line(a,306,a,335,fixture,1);for(let a=370;a<489;a+=30)line(291,a,322,a,fixture,1);
    rect(355,309,45,23,fixture,1,3);rect(358,312,18,17,fixture,1,3);rect(378,312,18,17,fixture,1,3);line(377,305,377,315,fixture,2);
    rect(294,383,25,33,fixture,1);for(const a of [300,312])for(const b of [391,407])circle(a,b,4.5,fixture);
    rect(377,385,105,42,fixture,1.5);rect(381,389,97,34,fixture,1);line(424,389,424,423,fixture,1);
    rect(890,10,130,202,wall,1.4);rect(951,60,8,152,wall,1.4);for(let i=0;i<=10;i++){line(890,60+15*i,951,60+15*i,wall,.9);line(959,60+15*i,1020,60+15*i,wall,.9)}
    path('M919 198V33H989V194m-7 -14l7 14l7 -14',fixture,1.6);circle(919,198,3,fixture);label(918,235,t('上','UP'),13,fixture);
    for(let i=0;i<4;i++)line(536,12+i*13,688,12+i*13,wall,1.2);path('M536 51V-2H688V51',wall,1.1);path('M612 -15v55m-6 -10l6 10l6 -10',door,1.4);
    rect(285,561,745,70,deck,1.5);for(let i=1;i<8;i++)line(286,561+i*8.7,1029,561+i*8.7,deck,.85);for(let x=310;x<1030;x+=60)line(x,561,x,631,deck,.55);
    for(let x of [285,515,710,880,1030])rect(x-6,625,12,12,wall,1.2,0,back);
    for(let x of [10,1210]){line(x,565,x,596,door);line(x+35,565,x+35,596,door);line(x,596,x+35,596,door);label(x+17,610,'W-03',11,door)}
  }
  function furnishings(){
    const box=(x,y,w,h,r=1)=>rect(x,y,w,h,fit,1.5,r);
    const bed=(x,y,w=90,h=106,angle=0)=>local(x,y,angle,()=>{box(0,0,w,h,2);box(3,3,w-6,h-6,5);box(8,6,w/2-11,22,6);box(w/2+3,6,w/2-11,22,6);path(`M3 35H${w-3} M3 43H${w-3} M${w-23} 35l20 22`,fit,1.5);for(let u of [-30,w+4]){box(u,0,26,26);circle(u+13,13,6,fit,1.3);circle(u+13,13,1.6,fit)}});
    const chair=(x,y,angle)=>local(x,y,angle,()=>{box(-12,-10,24,23,5);path('M-12 -5q12 -4 24 0M-15 6v-16q15 -8 30 0V6',fit,1.6)});
    const pot=(x,y,r=20)=>local(x,y,0,()=>{circle(0,0,r,fit,1);circle(0,0,r*.45,fit,1);for(let i=0;i<9;i++)local(0,0,40*i,()=>path(`M0 0Q-10 -9 0 -${r-1}Q9 -10 0 0`,fit,1.1))});
    bed(66,309,82,114);bed(363,10,82,101);bed(1115,10,90,107);pot(256,515);pot(31,527,15);pot(482,37,15);pot(1233,208,15);
    box(46,475,122,28);line(107,475,107,503,fit);box(246,372,24,97);line(251,383,251,456,fit,2.6);
    for(let i=0;i<3;i++)chair(394+i*35,445,180);
    box(562,356,108,151,3);box(566,360,100,143,2);for(let i=0;i<3;i++){chair(546,379+52*i,-90);chair(686,379+52*i,90)}chair(616,340,0);chair(616,523,180);circle(616,431,13,fit,1.4);circle(616,431,9,fit,1);
    box(749,340,233,174,1);box(755,346,221,162,1);box(765,351,54,151,7);box(770,356,13,141,5);for(let y of [357,404,451])box(786,y,29,45,5);
    box(819,449,86,53,5);box(822,486,80,12,4);box(822,453,39,30,4);box(862,453,39,30,4);
    box(843,384,73,43,9);circle(897,401,9,fit,1.2);box(854,394,20,24);box(995,342,23,156);line(993,376,993,464,fit,3.2);
    for(let x of [855,927])local(x,322,x===855?-14:14,()=>{box(-24,-19,48,41,8);box(-18,-12,36,31,6);line(-18,-7,18,-7,fit)});
    pot(991,525,18);pot(725,521,17);pot(738,324,14);
    box(1090,287,151,37);box(1138,292,53,16);line(1144,304,1186,304,fit,2.8);box(1147,313,37,7);chair(1166,344,180);box(1217,380,33,121);for(let y=411;y<501;y+=30)line(1217,y,1250,y,fit,1);
    box(1060,418,55,62,6);box(1066,424,43,49,4);line(1072,424,1072,473,fit,2);circle(1143,473,19,fit,1.5);pot(1232,525);pot(1073,301,15);
    box(536,125,30,76);box(658,125,30,76);for(let y of [147,175]){line(536,y,566,y,fit);line(658,y,688,y,fit)}
  }
  function sheet(){
    rect(0,0,2100,1485,'none',0,0,'white');rect(65,42,1993,1401,ink,3);rect(74,51,1975,1383,ink,1);
    for(let i=1;i<8;i++){const x=65+1993/8*i;line(x,42,x,64,ink,1.1);line(x,1421,x,1443,ink,1.1)}
    for(let i=0;i<8;i++)label(65+(i+.5)*1993/8,35,i+1,14,ink);
    line(65,1232,2058,1232,ink,2.8);for(let x of [507,1270,1585,1798])line(x,1232,x,1443,ink,1.8);
    for(let x of [1270,1585,1798])line(x,1329,x===1270?1585:x===1585?1798:2058,1329,ink,1.3);
    label(104,1323,'N / W',60,ink,'start','font-weight="700" letter-spacing="5"');label(105,1377,t('北岸建筑设计工作室','NORTHSHORE ARCHITECTS'),21,ink,'start','letter-spacing="2"');
    label(545,1282,t('湖畔住宅   /   建筑施工图','LAKE HOUSE   /   ARCHITECTURAL'),22,ink,'start','letter-spacing="3"');label(545,1370,t('一层平面图','GROUND FLOOR PLAN'),43,ink,'start','font-weight="600" letter-spacing="2"');
    for(const [x,y,a,b] of [[1290,1260,t('项目编号','PROJECT NO.'),'LH – 024'],[1290,1356,t('日期','DATE'),'2026.09.18'],[1605,1260,t('比例','SCALE'),'1 : 100'],[1605,1356,t('图幅','SHEET SIZE'),'A3'],[1820,1260,t('版本','REVISION'),'03'],[1820,1356,t('图号','DRAWING NO.'),'A-101']]){label(x,y,a,16,ink,'start');label(x,y+47,b,31,ink,'start','font-weight="600"')}
    local(1885,221,17,()=>{circle(0,0,49,ink,2);path('M0 -68L-18 37L0 22L18 37Z',ink,2);path('M0 -68L-18 37L0 22Z',ink,1,'fill="#111"');label(0,-83,'N',24,ink)});
    for(let i=0;i<5;i++)rect(157+i*50,1150,50,11,ink,1.4,0,i%2?'white':'#111');
    label(157,1141,'0',16,ink);label(207,1141,'1',16,ink);label(407,1141,'5 m',16,ink);
    circle(798,1125,28,ink,2.3);label(798,1133,'01',23,ink);line(826,1148,1310,1148,ink,1.5);label(854,1138,t('一层平面图','GROUND FLOOR PLAN'),27,ink,'start','letter-spacing="1.2"');label(1310,1138,'1 : 100',20,ink,'end');
  }
  if(print)sheet();
  group(`transform="translate(${print?'420 298':'0 0'})"`,()=>{
    axes();builtins();walls();if(furniture)group('data-layer="A-FURN"',furnishings);
    for(const args of [[78,164,'主卫','BATH'],[221,184,'衣帽间','W.I.C.'],[402,161,'次卧','BEDROOM 02'],[612,177,'玄关','ENTRY'],[793,164,'卫生间','BATH'],[1144,167,'客卧','GUEST ROOM'],[155,266,'过道','HALL'],[157,456,'主卧','PRIMARY BEDROOM'],[404,493,'厨房','KITCHEN'],[616,304,'餐厅','DINING'],[866,273,'客厅','LIVING ROOM'],[1140,403,'书房','STUDY'],[613,603,'露台','TERRACE']])stamp(...args);
    path('M626 235h48m-34 0l9 11l9 -11Z',dim,1.2);label(652,228,'±0.000',12,dim);
    for(let x of [0,1260])for(let y of [220,300]){line(x-5,y,x+5,y,wall,1.7)}
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="${print?'0 0 2100 1485':'-164 -154 1588 910'}" preserveAspectRatio="xMidYMid meet" fill="none" stroke-linecap="square" font-family="Arial, PingFang SC, Microsoft YaHei, sans-serif"><defs><pattern id="${id}" patternUnits="userSpaceOnUse" width="5" height="5"><rect width="5" height="5" fill="${back}"/><path d="M0 5L5 0" stroke="${cut}" stroke-width="1.5"/></pattern></defs>${s}</svg>`;
};
