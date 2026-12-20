#version 300 es
precision highp float;
in vec2 uv;
uniform float time, phase, amplitude, aspect, projectionScale;
out vec3 pos;
out vec3 normal;
out vec2 thread;
const float tau=6.28318530718;
vec3 surface(float a,float u){
 float r=46.+26.*u+amplitude*sin(2.*a+phase+u*3.1)+5.*sin(3.*a+u*4.);
 float twist=a+.6*u+.18*sin(a+phase);
 vec2 p=r*vec2(cos(twist),sin(twist));
 vec2 xy=vec2(1.14*p.x+.45*p.y+15.*sin(u*3.14159265)-10.,-.66*p.y+.29*p.x-14.*(u-.5)+5.)*.01;
 float z=.30*sin(a+.42)+.18*cos(2.*a+phase+2.6*u)+.19*(u-.5)*cos(a-.8);
 // A wave runs along the ribbon; its crest reaches adjacent threads a little later.
 float wave=sin(2.*a-time-1.10*u), tremor=sin(3.*a+3.*time-.8*u);
 xy.y+=.072*wave+.021*tremor;
 xy.x+=.030*cos(2.*a-time-.8*u);
 z+=.115*wave+.027*tremor;
 float pitch=.115*sin(time), yaw=.145*cos(time);
 vec3 q=vec3(xy.x,xy.y,z);
 q=vec3(cos(yaw)*q.x+sin(yaw)*q.z,q.y,cos(yaw)*q.z-sin(yaw)*q.x);
 return vec3(q.x,cos(pitch)*q.y-sin(pitch)*q.z,sin(pitch)*q.y+cos(pitch)*q.z);
}
void main(){
 float a=uv.x*tau;
 pos=surface(a,uv.y);
 vec3 along=surface(a+.001,uv.y)-surface(a-.001,uv.y);
 vec3 across=surface(a,uv.y+.001)-surface(a,uv.y-.001);
 normal=normalize(cross(along,across));
 thread=uv;
 float w=1.-.085*pos.z;
 gl_Position=vec4(projectionScale*pos.x/aspect,projectionScale*pos.y,-.35*pos.z,w);
}
