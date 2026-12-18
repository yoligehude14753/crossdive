// Original alpine forest trail footage, rendered from a moving camera, no external assets.
// c++ -std=c++17 -O3 -ffast-math youtube-hike.cpp -o /tmp/hike && /tmp/hike | ffmpeg -y -f rawvideo -pixel_format rgb24 -video_size 1280x720 -framerate 30 -i - -c:v libx264 -preset fast -crf 18 -pix_fmt yuv420p youtube-hike.mp4
// Requires C++17, ffmpeg with libx264. Optional first argument selects frame count.
#include <cmath>
#include <cstdint>
#include <algorithm>
#include <vector>
#include <cstdio>
#include <cstdlib>
#include <random>
using namespace std;
constexpr int W=1280,H=720;
using u8=unsigned char;
struct C {float r,g,b; C operator*(float s)const{return {r*s,g*s,b*s};}C operator+(C d)const{return {r+d.r,g+d.g,b+d.b};}};
struct P{u8 r,g,b;};
static P im[H][W],bg[H][W];
float clamp01(float x){return min(1.f,max(0.f,x));}
C mix(C a,C b,float s){s=clamp01(s);return a*(1-s)+b*s;}
P rgb(C c){return {(u8)min(255.f,max(c.r,0.f)),(u8)min(255.f,max(c.g,0.f)),(u8)min(255.f,max(c.b,0.f))};}
uint32_t h(uint32_t a){a^=a>>16;a*=0x7feb352du;a^=a>>15;a*=0x846ca68bu;a^=a>>16;return a;}
float hikeNoise(int x,int y){return (h(uint32_t(x)*15249311u+uint32_t(y)*57417013u)>>8)*(1.f/16777216.f);}
float n(float x,float y){int i=floorf(x),j=floorf(y);float a=x-i,b=y-j;a=a*a*(3-2*a);b=b*b*(3-2*b);return (1-b)*((1-a)*hikeNoise(i,j)+a*hikeNoise(i+1,j))+b*((1-a)*hikeNoise(i,j+1)+a*hikeNoise(i+1,j+1));}
float fb(float x,float y,int oct=5){float s=0,a=.55;for(int k=0;k<oct;++k){s+=a*n(x,y);float tmp=x;x=1.92*x-.79*y+17;y=.79*tmp+1.92*y+7;a*=.51;}return s;}
float trail(float z){return 1.45f*sinf(z*.243f-.94f)+.94f*sinf(z*.119f+1.0f);}
void sky(){for(int x=0;x<W;x++)for(int y=0;y<H;y++){
 float t=y/355.f,q=(x-888)/300.f,e=(y-121)/163.f;float cloud=fb(x*.005f,y*.015f,7);float sun=expf(-q*q-e*e);C a=mix({69,145,192},{255,242,207},t*.94);a=mix(a,{255,252,234},(cloud-.525)*5.5f);a=mix(a,{255,241,191},.55*sun);bg[y][x]=rgb(a);}
 // Orthographic distant ridges, with a separate rock and snow field per depth slice.
 for(int k=0;k<5;k++){float p[W];for(int x=0;x<W;x++){
  float off=x-630.f,side=fabsf(off/630.f);float m=fb(x*.0053f,k*13.4f+1.2f,9);float peaks=expf(-powf((x-577.f)/187.f,2.f))+.57f*expf(-powf((x-904.f)/98.f,2.f));
  p[x]=k<2?235+23*k-118*peaks-153*(m-.45f)+14*sinf(x*.02f+k):278+30*(k-2)-(80+35*k)*side-130*(m-.5f)+23*sinf(x*.008f+k*2.4f);
 }for(int x=0;x<W;x++){int u=int(p[x]);for(int y=max(u,0);y<390;y++){
  float depth=y-p[x],ridge=p[min(W-1,x+4)]-p[max(0,x-4)];float s=fb((x+y*.38f)*.047f,(y-x*.82f)*.015f+k*42,6),q=fb(x*.006f+k,y*.009f,6);
  C col;if(k<2){float sun=clamp01(.46f+.043f*ridge+(s-.52f)*2.8f);col=mix({72,99,118},{189,178,150},sun);if(y<155+k*10+45*(q-.4f)+30*(s-.5f) && (s>.47f||depth<1.5f))col=mix({186,205,217},{255,242,219},sun);col=mix(col,{199,210,213},.21f+.43f*clamp01(depth/200.f));}
  else{float br=.62f*s+.38f*q+.15f*hikeNoise(x,y);col=mix({23,60,54},{106,135,85},(br-.3f)*2);col=mix(col,{184,203,195},.17f*(5-k)+.18f*clamp01(depth/112.f));}
  bg[y][x]=rgb(col);
 }} }
}
void line(float x,float y,float X,float Y,float radius,P col){float dx=X-x,dy=Y-y;int steps=max(1,int(max(fabs(dx),fabs(dy))));if(max(x,X)<-radius||min(x,X)>W+radius||max(y,Y)<-radius||min(y,Y)>H+radius)return;float ddx=dx/steps,ddy=dy/steps;int r=max(0,int(radius));for(int i=0;i<=steps;i++,x+=ddx,y+=ddy){int ix=int(x),iy=int(y);if(ix< -r||ix>=W+r)continue;for(int py=max(0,iy-r);py<=min(H-1,iy+r);++py)fill(im[py]+max(0,ix-r),im[py]+min(W,ix+r+1),col);}}
struct Item {float x,z,height; int seed,kind;};vector<Item>items;
void generate(){mt19937 gen(29);auto r=[&](){return gen()/4294967296.f;};for(int i=0;i<1650;i++){float z=1+r()*118,x=(r()-.5)*z*1.98f+trail(z);float d=fabsf(x-trail(z));if(d<2.3f|| (z<20&&d<3.3f) ||(z>24&&x>-z*.21f&&x<z*.24f))continue;float height=3+r()*9;items.push_back({x,z,height,i,0});}
 for(int i=0;i<136000;++i){float z=2+r()*35,x=(r()-.5f)*min(29.f,z*2.14f)+trail(z);float d=fabsf(x-trail(z));if(d<.67f+(n(x*3,z*2)-.4f)*.25f)continue;items.push_back({x,z,(.026f+.23f*powf(r(),2))*(.35f+n(x*.8f,z)),i+4312,(i%47==0)?2:1});}
 sort(items.begin(),items.end(),[](auto a,auto b){return a.z>b.z;});}
void render(int frame){float t=frame/30.f,cz=t*1.05f+1.15f,cx=trail(cz)+.035f*sinf(4.6f*t),eye=1.52f+.023f*sinf(t*9.2f),aim=(trail(cz+7.5f)-cx)*.100f;const float f=744,hor=319+2.5f*sinf(4.6f*t+.75f);float center=W*.5f-f*aim;
 for(int y=0;y<H;y++){
 if(y<=hor+12){int sy=max(0,int(y+319-hor));for(int x=0;x<W;x++)im[y][x]=bg[sy][min(W-1,max(0,int(x+(640-center)*.52f)))];continue;}
 float d=eye*f/(y-hor),z=cz+d,scale=d/f;float centerTrail=trail(z);float fog=clamp01((d-16)/76);for(int ix=0;ix<W;ix++){float x=cx+(ix-center)*scale;float grass=n(x*3.3f,z*4.9f),rough=n(x*32.f,z*34.f),grit=hikeNoise(int(x*93+2300),int(z*99));float dirt=fabsf(x-centerTrail)+.14f*(grass-.5f)+.092f*(rough-.5f)+.17f*(n(z*.57f,1)-.5f);float shade=.65f+.40f*clamp01((n(x*.27f-z*.43f,z*.13f)-.21f)*3.2f)+.17f*(grass-.5f);float green=n(x*.55f+33,z*.69f);C c=mix({69,87,33},{174,176,78},green*.83f+rough*.29f);float peb=(rough-.5f)*.3f+(grit-.5f)*.22f;
 if(dirt<.82f){C path=mix({153,114,74},{238,204,151},.28f+grass*.52f+.15f*sinf(dirt*7.8f));path=path*(1+peb);c=mix(path,c,(dirt-.60f)*5.4f);}else c=c*(.74f+grit*.40f+rough*.15f);c=c*shade;im[y][ix]=rgb(mix(c,{145,161,129},fog));}}
 for(auto ob:items){float z=ob.z-cz;if(z<.73f)continue;float s=f/z,X=center+(ob.x-cx)*s,Y=hor+eye*s,hg=ob.height*s;if(X<-.34f*hg||X>W+.34f*hg||Y-hg>H)continue;
 uint32_t seed=ob.seed*7231u;auto r=[&](){seed=seed*1664525u+1013904223u;return (seed>>8)*(1.f/16777216.f);};float sunlight=clamp01((n(ob.x*.27f-ob.z*.43f,ob.z*.13f)-.21f)*3.2f);
 if(ob.kind){float q=r(),bend=(r()-.5f)*hg;C leaves=mix({29,63,29},{172,178,58},q*.67f+.35f*sunlight);line(X,Y,X+bend*.53f,Y-hg*.62f,hg*.026f,rgb(leaves*.74f));line(X+bend*.53f,Y-hg*.62f,X+bend,Y-hg,0,rgb(leaves));if(ob.kind==2)line(X+bend,Y-hg,X+bend+hg*.04f,Y-hg-1,hg*.043f,rgb(q>.44f?C{243,196,69}:C{234,230,216}));continue;}
 float fog=clamp01((z-6.f)/102.f)*.77f;C haze={164,188,182};float trunk=hg*.011f;C bark=mix({69,46,28},{122,95,62},r());float lean=(r()-.5f)*hg*.068f;line(X,Y,X+lean,Y-hg,trunk,rgb(mix(bark*.67f,haze,fog)));line(X+trunk*.65f,Y,X+lean,Y-hg,trunk*.32f,rgb(mix(bark,haze,fog)));
 float tone=r(),half=(.099f+r()*.11f)*hg,low=.61f+.31f*r();C base=mix({12,39,33},{48,79,38},tone);int branches=80+min(178,int(hg*.32f));for(int j=0;j<branches;++j){float v=low*(1-j/float(branches)),u=1-v;float side=(r()<.5f?1.f:-1.f),a=X+lean*u,b=Y-hg*u;float w=half*side*(.44f+.56f*r())*powf(v,.78f);float drop=fabsf(w)*(.14f+.38f*r());C c=mix(base,{133,157,68},(.045f+.38f*r())*(side>0?.99f:.35f));c=c*(.62f+.6f*r());P shade=rgb(mix(c,haze,fog));line(a,b,a+w,b+drop,max(.0f,hg*.0029f),shade);
 int clumps=3+min(17,int(fabsf(w)*.23f));for(int l=0;l<clumps;l++){float g=.10f+.90f*r();float px=a+w*g,py=b+drop*g;float blade=(.017f+.056f*r())*hg*(.3f+v);float bend=blade*side*(.28f+.5f*r());P tip=rgb(mix(c*(.69f+.80f*r()),haze,fog));line(px,py,px+bend,py+blade*(.92f-r()*1.4f),hg*.0022f,tip);}
 }}
 fwrite(im,1,sizeof(im),stdout);}
int main(int argc,char**argv){sky();generate();int frames=argc>1?atoi(argv[1]):210;for(int i=0;i<frames;i++)render(i);}
