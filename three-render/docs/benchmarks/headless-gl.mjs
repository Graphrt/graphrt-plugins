// Benchmark (b): headless-gl in Node (WebGL 1, so three r162), frames drawn one per timestamp.
// Not part of the plugin; kept so the numbers in ../render-path-benchmark.md can be reproduced:
//   mkdir /tmp/bench-gl && cd /tmp/bench-gl && cp <this folder>/{scene,headless-gl}.mjs . && npm init -y
//   npm i three@0.162.0 gl@8.1.6
//   xvfb-run -a env LIBGL_ALWAYS_SOFTWARE=1 __GLX_VENDOR_LIBRARY_NAME=mesa FRAMES=300 node headless-gl.mjs   # Linux without a GPU
// Without a display (no DISPLAY, no Xvfb) `gl()` returns null: headless-gl needs an X server on Linux.
import createGL from 'gl';
import * as THREE from 'three';
import { buildScene } from './scene.mjs';
import { spawn } from 'node:child_process';
const W=1080,H=1920,FPS=30,N=+process.env.FRAMES||300;
const gl=createGL(W,H,{preserveDrawingBuffer:true,alpha:true,antialias:false});
if(!gl){console.error('no gl');process.exit(2);}
console.log('gl:',gl.getParameter(gl.VERSION),gl.getParameter(gl.RENDERER));
const canvas={width:W,height:H,style:{},addEventListener(){},removeEventListener(){},clientWidth:W,clientHeight:H,getContext:()=>gl};
const r=new THREE.WebGLRenderer({canvas,context:gl,alpha:true,preserveDrawingBuffer:true});
r.setSize(W,H,false);
const s=buildScene(THREE,W,H);
const ff=spawn('ffmpeg',['-y','-loglevel','error','-f','rawvideo','-pix_fmt','rgba','-s',`${W}x${H}`,'-framerate',String(FPS),'-i','-','-vf','vflip','-c:v','libx264','-preset','veryfast','-pix_fmt','yuv420p','out-gl.mp4'],{stdio:['pipe','inherit','inherit']});
const buf=Buffer.alloc(W*H*4);let tr=0,tc=0;const t0=performance.now();
for(let i=0;i<N;i++){const a=performance.now();s.set(i/FPS);r.render(s.scene,s.camera);const b=performance.now();gl.readPixels(0,0,W,H,gl.RGBA,gl.UNSIGNED_BYTE,buf);const c=performance.now();tr+=b-a;tc+=c-b;
 if(!ff.stdin.write(Buffer.from(buf))) await new Promise(r=>ff.stdin.once('drain',r));}
ff.stdin.end();await new Promise(r=>ff.on('close',r));
const tot=performance.now()-t0;console.log(JSON.stringify({engine:'headless-gl',frames:N,total_ms:Math.round(tot),per_frame_ms:+(tot/N).toFixed(1),render_ms:+(tr/N).toFixed(1),readpixels_ms:+(tc/N).toFixed(1)}));
