// Offline, illustrative terrain and hiking course for the phone demo.
// Load this script in watch.html, then insert window.routeMap(zh) into the map view.
// Requires browser Canvas 2D and SVG. Both locales use the same synthetic terrain.
(() => {
  'use strict';
  const W = 432, H = 330, S = 2;
  let terrain;
  function shadedRelief() {
    if (terrain) return terrain;
    const canvas = document.createElement('canvas');
    canvas.width=W*S; canvas.height=H*S;
    const ctx = canvas.getContext('2d'), image = ctx.createImageData(canvas.width, canvas.height);
    let seed=87893;
    const rand=()=>((seed=(Math.imul(1664525,seed)+1013904223)>>>0)/4294967296);
    const noise=Float32Array.from({length:65536},()=>rand()-.5);
    function field(x,y) {
      const a=Math.floor(x), b=Math.floor(y), k=(a&255)+(b&255)*256;
      let u=x-a,v=y-b; u=u*u*(3-2*u); v=v*v*(3-2*v);
      const j=((a+1)&255)+(b&255)*256;
      return ((1-u)*noise[k]+u*noise[j])*(1-v)+((1-u)*noise[(k+256)&65535]+u*noise[(j+256)&65535])*v;
    }
    const stride=canvas.width+2, heights=new Float32Array(stride*(canvas.height+2));
    for(let j=0;j<canvas.height+2;j++) for(let i=0;i<stride;i++) {
      const x=(i-1)/S,y=(j-1)/S;
      const u=x+.42*y+17*field(x/43,y/46),v=y-.26*x+14*field(x/66,y/61);
      const ridges=90*field(u/59,v/104)+39*field(u/29,v/57)+14*field(u/15,v/20)+5*field(x/6,y/10)+1.1*field(x/3,y/4);
      const peak=(a,b,d,e)=>Math.exp(-(((x-a)/d)**2+((y-b)/e)**2));
      const top=61+205*peak(111,111,83,86)+177*peak(208,62,68,67)+132*peak(122,235,72,73)+139*peak(32,306,72,67)+91*peak(269,295,41,57)-95*peak(181,169,54,43)-50*peak(28,187,40,54);
      const coast=Math.max(.025,Math.min(1,(348-x+.18*(y-155)+9*Math.sin(.04*y))/76));
      heights[j*stride+i]=Math.max(3,(top+ridges)*coast+4);
    }
    for(let y=0;y<canvas.height;y++)for(let x=0;x<canvas.width;x++){
      const i=(y+1)*stride+x+1, z=heights[i], dx=heights[i+1]-heights[i-1],dy=heights[i+stride]-heights[i-stride];
      const light= Math.max(-24,Math.min(22,(dx+.76*dy)*4.35));
      const woods=Math.max(0,Math.min(1,(z-36+44*field(x/39,y/42)+12*field(x/10,y/8))/35));
      const rock= Math.min(1,z/330), grain=rand()*4-2+field(x/8,y/8)*4;
      const iso=Math.abs((z+7.5)%15-7.5), step=Math.max(.2,Math.hypot(dx,dy)/2);
      const contour=z>36?Math.max(0,1-iso/(.07+step*.98))*(Math.round(z/15)%5===0?21:12):0;
      const p=(y*canvas.width+x)*4, tone=light*woods+grain-contour;
      image.data[p]=241-woods*(40+13*rock)+tone;
      image.data[p+1]=240-woods*(13+8*rock)+tone;
      image.data[p+2]=229-woods*(38+14*rock)+tone;
      image.data[p+3]=255;
    }
    ctx.putImageData(image,0,0);ctx.scale(S,S);ctx.lineCap='round';ctx.lineJoin='round';
    // Hillside villages follow the lower contours of the valley.
    for(const [x,y,w,h,r] of [[199,174,51,16,-.53],[293,141,20,38,.8],[111,295,23,51,.63],[88,28,35,26,.38],[311,254,20,39,.83],[378,27,60,47,-.22],[388,303,59,38,-.32],[15,176,43,31,.1],[426,162,46,61,-.4]]) {
      ctx.save();ctx.translate(x,y);ctx.rotate(r);ctx.fillStyle='#f4f1e5b5';ctx.beginPath();ctx.ellipse(0,0,w,h,0,0,Math.PI*2);ctx.fill();
      for(let j=-h+3;j<h;j+=6+rand()*6){for(let i=-w;i<w;i+=4.6+rand()*5){if((i/w)**2+(j/h)**2>1||rand()<.18)continue;ctx.fillStyle=rand()<.5?'#d7d6c8':'#dfd9cd';ctx.fillRect(i,j,2.3+rand()*3,1.8+rand()*3.4)} }
      ctx.restore();
    }
    terrain=canvas.toDataURL('image/png');return terrain;
  }
  const roads=[
    'M-9 184 Q25 167 41 176T79 207Q85 215 107 209Q126 199 142 201L159 196L173 179L190 182L220 166L230 155L255 155L275 146L308 169L318 173',
    'M-8 27L28 38L55 39L71 42L99 53L112 50L131 25L167 11L176 -7',
    'M284 -7Q276 23 303 44L309 65L336 77L354 51L382 45L445 48',
    'M30 345L55 295L59 287L70 285L83 275L96 250L112 244L134 254L155 255L192 239L206 217L200 192L185 181',
    'M405 345L390 307L358 285L329 254L298 258L277 271L255 277Q231 277 209 293L169 292L138 308L130 340',
    'M245 350L263 318L265 298L257 278L262 259L250 240L258 230L274 223L301 218',
    'M305 167L299 154L300 137L308 127L313 112L309 96L322 79L341 79L360 70L379 67L391 72L413 71L428 59',
    'M288 245L315 263L327 278L361 296L365 332','M322 243L332 246L339 260L362 277L381 282L406 299L441 296',
    'M249 4L259 14L264 37L283 55L286 68L296 81L313 87','M-7 156L16 160L44 151L50 132L75 128L73 113L65 82L57 62L66 50L85 48',
    'M81 342L94 317L100 315L121 284L138 272L143 255','M320 37L357 37L378 22L407 16L432 19','M340 -9L343 39L350 52L359 65L382 80',
    'M268 154L272 164L265 181L251 196L245 207L227 207L213 217M145 206L148 221L164 231L173 244M62 22L100 31L111 50M90 -6L77 26L65 41',
    'M166 177L189 169L197 160L209 160L217 168L221 178L242 171L253 156M157 195L174 196L188 185L195 190L218 181L221 166',
    'M-3 190L18 186L41 193L54 189L68 201M5 208L18 186L25 168L22 158M16 160L10 176L41 181L46 199',
    'M376 -10L389 37L394 50L400 63L406 74M395 -5L410 47L417 59L435 68M414 -5L436 46M354 13L398 4L438 7M314 14L307 32L301 41L322 38L336 62',
    'M309 275L294 294L278 313L285 337M319 285L304 308L316 330M325 287L342 311L345 343M403 283L388 304L373 326M418 284L405 311L391 331M437 290L429 309L416 334M345 325L390 307L425 319L445 324M300 323L324 332L365 322L393 313L430 318',
  ].join(' ');
  const highway='M80 348C96 331 97 304 120 284Q137 259 162 254C190 243 216 264 238 256L265 244Q285 227 305 229Q319 227 312 207L292 182Q283 174 287 158L296 140L288 129Q284 115 293 102Q309 84 325 76L335 65Q360 52 388 61L420 53L440 35';
  const trails='M20 -5L45 24L48 38L80 66L109 67L116 76L109 94L79 116L66 133L76 159L58 179L42 187L47 213L29 247L9 265M-2 103L12 93L41 100L67 94L86 75L116 72L133 81L146 77L158 55L163 29L183 16L223 18L245 4M23 324L35 302L63 278L78 254L81 224L89 216L110 195L104 181L137 162L144 153L157 154L165 175L171 187L192 208L201 208L217 180L252 153L267 123L253 111L244 79L260 69L279 72L310 63M76 151L96 154L101 166L113 165L136 159L144 142L153 142L191 105L213 114L231 111L273 93L294 102M158 345L189 314L196 289L218 272L224 251L209 239L201 207L178 210L168 222L130 230L117 216L133 179L119 163M300 316L287 301L248 288L236 306L229 328L216 339M123 295L135 283L155 278L181 261L204 253M330 45L306 26L295 25L265 6L246 24L205 43L208 57L209 73L195 83L190 116L185 139L191 159L181 179M9 6L36 20L44 46L48 75L37 99L8 116L11 149L36 168L52 177L69 175L107 144L150 117L169 94L163 78L150 70';
  const lake='M452 72L423 78Q414 86 398 79L386 81L378 76L354 83Q337 84 332 94L318 99L315 110L324 117Q355 113 346 131L332 134L322 147L326 155L339 166L362 169L369 178L358 185L333 175L316 179L308 184L315 191L330 194L333 204L326 208L322 219L328 229L339 232L347 229Q353 235 370 237L374 246L390 251L392 266L403 276L415 272L429 280L447 275Z M373 127L389 123L396 135L390 144L384 142L380 134Z M364 207L375 199L382 203L380 211L367 217Z M310 154L319 160L317 169L306 166L302 160Z M279 210L292 198L301 204L304 214L287 219L275 217Z';
  const loop='M298 227L289 228L278 234L264 235L259 241L245 242L240 247L227 248L222 243L209 241L202 245L193 245L187 253L176 256L164 265L152 263L149 267L141 264L128 270L115 270L109 261L101 260L96 249L90 249L85 239L76 236L78 227L67 215L69 206L62 201L66 190L61 180L65 168L70 166L68 156L78 149L80 137L89 135L96 124L104 123L105 116L112 115L112 105L120 99L119 93L129 90L139 80L148 81L156 72L164 75L170 68L183 67L189 59L198 62L205 56L216 56L223 65L237 70L235 79L246 86L246 94L253 100L250 109L257 114L257 126L266 132L261 143L255 144L255 151L242 162L237 162L233 169L223 177L221 183L224 189L216 194L223 201L234 203L241 209L252 207L259 216L268 217L270 222L284 221L298 227Z';
  window.routeMap=function routeMap(zh=true){
    const name=(cn,en)=>zh?cn:en, lines=(d,c,w,extra='')=>`<path d="${d}" fill="none" stroke="${c}" stroke-width="${w}" ${extra}/>`;
    const label=(x,y,cn,en,size=10,c='#485a49',r=0)=>`<text transform="translate(${x} ${y}) rotate(${r})" fill="${c}" font-size="${size}" font-weight="500" stroke="#f9fcf4" stroke-width="2.6" paint-order="stroke" stroke-opacity=".92" text-anchor="middle">${name(cn,en)}</text>`;
    const peak=(x,y,cn,en)=>`<path d="M${x-4} ${y}l4 -7 4 7z" fill="#768477" stroke="white" stroke-width="1"/>`+label(x,y+11,cn,en,9.5);
    const arrow=(x,y,r)=>`<path d="M-4 -3.5L1 0L-4 3.5" transform="translate(${x} ${y}) rotate(${r})" fill="none" stroke="white" stroke-width="2.2"/>`;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="0 0 432 330" preserveAspectRatio="xMidYMid slice" style="display:block;overflow:hidden;font-family:Arial,'PingFang SC',sans-serif" stroke-linejoin="round" stroke-linecap="round">
    <image href="${shadedRelief()}" width="432" height="330"/>
    ${lines('M20 145Q30 165 61 169T113 203L156 199L184 184L213 172L251 152L276 157L293 149L303 159L329 164M31 335L53 296L82 278L97 290L112 291L134 281L176 257L229 268L277 238L300 224L317 220M141 103L163 119L186 147L194 167L209 175M117 48L145 33L180 17L222 18L280 45L327 71L344 86','#8bc5da',1.8)}
    ${lines(trails,'#f7f4e6',1.8)}${lines(trails,'#b69872',.97,'stroke-dasharray="3 2"')}
    <path d="${lake}" fill-rule="evenodd" fill="#9fd7ed" stroke="#7ec8e4" stroke-width=".95"/>
    ${lines(roads,'#c9c6b9',3.9)}${lines(roads,'#fffefa',2.6)}${lines(highway,'#e1bc78',5.7)}${lines(highway,'#fff4c7',3.8)}
    ${lines('M315 190L333 181M353 83L363 122L371 159L389 200L407 273M387 82L397 93L424 114L442 121','#f6f2db',2.5)}
    ${label(380,174,'西 湖','West Lake',14,'#267eab',-8)}${label(205,18,'天竺山','Cedar Ridge',11)}${label(85,23,'北高峰','North Peak',10.5)}
    ${label(222,145,'龙井村','Tea Village',11.2,'#525c4e')}${label(137,184,'翁家山','Oak Glen',10.5)}${label(45,268,'梅家坞','Meadow',10.5)}
    ${label(204,300,'九溪','Nine Creeks',11)}${label(359,290,'玉皇山','Jade Hill',10.5)}${label(342,131,'杨公堤','Causeway',8.7,'#476b73',-8)}
    ${label(383,38,'北山街','North Shore Rd',8.6,'#80776a',-10)}${label(300,94,'灵隐路','Temple Rd',8.5,'#706d61',-44)}${label(104,306,'之江路','River Rd',9,'#7d786a',-59)}
    ${label(28,123,'天竺路','Forest Rd',8.6,'#746e63',-36)}${label(217,114,'龙井茶园','Tea Gardens',10.7,'#48724d')}
    ${peak(125,120,'五云山','Cloud Hill')}${peak(213,41,'十里琅珰','Ridge Trail')}${peak(141,221,'龟岩峰','Turtle Peak')}${peak(44,85,'天门山','West Peak')}${peak(262,297,'虎跑山','Pine Hill')}
    ${lines(loop,'#ffffff',7.7,'stroke-opacity=".95"')}${lines(loop,'#0053bc',5.45)}${lines(loop,'#087af6',3.8)}
    ${arrow(220,243,196)}${arrow(105,261,201)}${arrow(66,167,-38)}${arrow(143,80,-2)}${arrow(244,85,33)}${arrow(228,173,144)}
    <g transform="translate(291 226)"><circle r="8.5" fill="white" stroke="#596b70" stroke-width=".7"/><circle r="6.8" fill="#1bb665"/><path d="M-2.3 -3.8L3.6 0L-2.3 3.8Z" fill="white"/></g>
    <g transform="translate(305 222)"><circle r="8.5" fill="white" stroke="#596b70" stroke-width=".7"/><circle r="6.9" fill="#ee4945"/><rect x="-3" y="-3" width="6" height="6" rx=".7" fill="white"/></g>
    </svg>`;
  };
})();
