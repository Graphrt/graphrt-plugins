// Benchmark (a): Chromium headless with ANGLE/SwiftShader (software Vulkan), frames driven by hand, one per timestamp.
// Not part of the plugin; kept so the numbers in ../render-path-benchmark.md can be reproduced:
//   mkdir /tmp/bench && cd /tmp/bench && cp <this folder>/{scene,chromium-swiftshader}.mjs . && npm init -y
//   npm i three@0.170.0 playwright@1.65.1 && npx playwright install chromium
//   MODE=dataurl|png|raw FRAMES=300 SAMPLES=0 node chromium-swiftshader.mjs      # output: one JSON line, out-chromium-<MODE>.mp4
// (three r170 here: Chromium has WebGL 2, so it is not held back to r162.) Rename the import path in the `readFileSync` calls if scene.mjs moves.
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const W=1080,H=1920,FPS=30; const N=+process.env.FRAMES||300; const MODE=process.env.MODE||'raw'; const SSAA=+process.env.SAMPLES||0;
const three = readFileSync('node_modules/three/build/three.module.js','utf8');
const scene = readFileSync('scene.mjs','utf8');
const html = `<!doctype html><html><body style="margin:0"><canvas id=c width=${W} height=${H}></canvas>
<script type=importmap>{"imports":{"three":"https://x/three.js","scene":"https://x/scene.js"}}</script>
<script type=module>
import * as THREE from 'three'; import {buildScene} from 'scene';
const canvas=document.getElementById('c');
const r=new THREE.WebGLRenderer({canvas,antialias:${SSAA>0},preserveDrawingBuffer:true,alpha:true});
r.setPixelRatio(1); r.setSize(${W},${H},false);
const s=buildScene(THREE,${W},${H});
window.__info=r.getContext().getParameter(r.getContext().VERSION)+' | '+(r.getContext().getExtension('WEBGL_debug_renderer_info')?r.getContext().getParameter(0x9246):'');
window.__render=(t)=>{s.set(t);r.render(s.scene,s.camera);};
window.__raw=()=>{const gl=r.getContext();const b=new Uint8Array(${W}*${H}*4);gl.readPixels(0,0,${W},${H},gl.RGBA,gl.UNSIGNED_BYTE,b);let o='';const CH=0x8000;let bin=[];for(let i=0;i<b.length;i+=CH)bin.push(String.fromCharCode.apply(null,b.subarray(i,i+CH)));return btoa(bin.join(''));};
window.__ready=true;
</script></body></html>`;
const browser = await chromium.launch({ args:['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader','--ignore-gpu-blocklist','--disable-gpu-sandbox'] });
const page = await browser.newPage({ viewport:{width:W,height:H}});
await page.route('https://x/**', r=>{const u=r.request().url(); if(u.endsWith('three.js')) return r.fulfill({body:three,contentType:'text/javascript'}); if(u.endsWith('scene.js')) return r.fulfill({body:scene,contentType:'text/javascript'}); return r.fulfill({body:html,contentType:'text/html'});});
page.on('console',m=>console.error('console:',m.text())); page.on('pageerror',e=>console.error('pageerror',e.message));
await page.goto('https://x/index.html'); await page.waitForFunction('window.__ready===true',null,{timeout:30000});
console.log('gl:', await page.evaluate('window.__info'));
const ff = spawn('ffmpeg',['-y','-loglevel','error',...(MODE==='raw'?['-f','rawvideo','-pix_fmt','rgba','-s',`${W}x${H}`,'-framerate',String(FPS),'-i','-','-vf','vflip']:['-f','image2pipe','-framerate',String(FPS),'-i','-']),'-c:v','libx264','-preset','veryfast','-pix_fmt','yuv420p',`out-chromium-${MODE}.mp4`],{stdio:['pipe','inherit','inherit']});
const t0=performance.now(); let tr=0,tc=0;
for(let i=0;i<N;i++){
  const a=performance.now(); await page.evaluate(`window.__render(${i/FPS})`); const b=performance.now();
  let buf;
  if(MODE==='raw'){ const s=await page.evaluate('window.__raw()'); buf=Buffer.from(s,'base64'); }
  else if(MODE==='png'){ buf=await page.locator('#c').screenshot({type:'png',omitBackground:true}); }
  else if(MODE==='dataurl'){ const s=await page.evaluate("document.getElementById('c').toDataURL('image/png')"); buf=Buffer.from(s.split(',')[1],'base64'); }
  const c=performance.now(); tr+=b-a; tc+=c-b;
  if(!ff.stdin.write(buf)) await new Promise(r=>ff.stdin.once('drain',r));
}
ff.stdin.end(); await new Promise(r=>ff.on('close',r));
const tot=performance.now()-t0; console.log(JSON.stringify({engine:'chromium',MODE,frames:N,total_ms:Math.round(tot),per_frame_ms:+(tot/N).toFixed(1),render_ms:+(tr/N).toFixed(1),capture_ms:+(tc/N).toFixed(1)}));
await browser.close();
