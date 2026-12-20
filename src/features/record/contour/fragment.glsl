#version 300 es
precision highp float;
in vec3 pos,normal;
in vec2 thread;
uniform float time;
out vec4 outColor;
void main(){
 vec3 n=normalize(normal), eye=normalize(vec3(0.,0.,8.)-pos);
 if(dot(n,eye)<0.)n=-n;
 vec3 refl=reflect(-eye,n);
 float h=clamp(.56+.36*pos.x+.32*pos.y+.20*pos.z,0.,1.);
 vec3 moss=vec3(.31,.38,.28), willow=vec3(.81,.87,.70);
 vec3 ink=mix(moss,willow,h);
 float nd=clamp(dot(n,normalize(vec3(-.2,.72,.68))),0.,1.);
 ink*=.71+.34*nd;
 float pearl=smoothstep(.52,.98,dot(refl,normalize(vec3(.35,.68,.68))));
 float rim=pow(1.-max(0.,dot(n,eye)),2.);
 ink+=vec3(.29,.30,.23)*pearl+vec3(.10,.12,.095)*rim;
 ink+=vec3(.044,.064,.071)*smoothstep(.64,.99,dot(refl,normalize(vec3(-.7,-.12,.69))));
 // Band-limit the thread pattern at the actual pixel footprint. When shrinking
 // the figure, fine lines approach their average coverage instead of sparkling.
 float r=thread.y*56.;
 float w=max(.0001,fwidth(r));
 float integral=sin(3.14159*min(w,1.))/(3.14159*min(w,1.));
 float fiber=.5+.5*cos(r*6.2831853)*integral*(1.-smoothstep(.65,1.,w));
 float angleTint=smoothstep(.25,.9,1.-dot(n,eye));
 ink+=mix(vec3(.028,.025,.014),vec3(.047,.075,.078),angleTint);
 ink*=.94+.08*cos(6.28318*(thread.y-.67));
 float silk=.52+.48*fiber;
 float weave=.5+.5*cos(r*1.570796+.22*sin(thread.x*6.28318));
 silk*=.92+.08*weave;
 float groove=smoothstep(.03,.46,fiber);
 ink=mix(vec3(.082,.091,.077), ink*silk, .46+.54*groove);

 outColor=vec4(ink,1.);
}
