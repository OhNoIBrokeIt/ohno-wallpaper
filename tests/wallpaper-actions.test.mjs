import assert from 'node:assert/strict';
import test from 'node:test';
import {WallpaperActions} from '../wallpaperActions.js';

test('paused actions retain the newest choice per display and resume without changing other displays', async () => {
 const applied=[],status=[];
 const actions=new WallpaperActions({execute:async r=>{applied.push([r.monitor,r.path]);return 'Wallpaper applied';},publish:s=>status.push(s)});
 actions.setPaused('fullscreen');
 actions.submit({id:'one',action:'apply',monitor:'DP-1',path:'/pictures/old.png'});
 actions.submit({id:'two',action:'apply',monitor:'DP-1',path:'/pictures/new.png'});
 actions.submit({id:'three',action:'apply',monitor:'DP-2',path:'/pictures/other.png'});
 assert.deepEqual(applied,[]);
 assert.equal(status.at(-1).state,'queued');
 actions.setPaused('');
 await actions.idle();
 assert.deepEqual(applied,[['DP-1','/pictures/new.png'],['DP-2','/pictures/other.png']]);
 assert.equal(status.at(-1).state,'done');
 actions.destroy();
});

test('a replaced or destroyed in-flight request cannot commit after async I/O', async () => {
 let release;
 const gate=new Promise(r=>release=r),commits=[];
 const actions=new WallpaperActions({publish:()=>{},execute:async (r,c)=>{
  if(r.id==='old')await gate;
  if(c.canCommit())commits.push(r.id);
 }});
 actions.submit({id:'old',action:'next',monitor:'DP-1'});
 actions.submit({id:'new',action:'next',monitor:'DP-1'});
 release();await actions.idle();assert.deepEqual(commits,['new']);
 actions.destroy();actions.submit({id:'after',action:'next',monitor:'DP-1'});
 await actions.idle();assert.deepEqual(commits,['new']);
});
