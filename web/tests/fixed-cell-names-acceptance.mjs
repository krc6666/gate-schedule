import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

export async function fixedCellNamesAcceptance({command,state,evaluate,reload,call}) {
  const blank=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json())");
  const names=['合成甲','合成乙','合成丙'];
  const roles=['验收单人岗','验收多人岗'];
  const flights=[{id:'A',flightNo:'A101',windowStart:'10:00',windowEnd:'11:00'}, {id:'B',flightNo:'B202',windowStart:'12:00',windowEnd:'13:00'}];
  const s=await command('A','import-complete-configuration',{rotationEnabled:false,rotationMinutes:60,
    day:{serviceDate:'2063-08-24',title:'固定格子大字验收',flights,roleNames:roles,roster:names,
      remarks:[],remarksReviewed:true,extraOccupancies:[],releasePolicy:'task',attendanceMode:'duty',
      roleConfigs:roles.map(roleName=>({roleName,requiredCount:1,workMode:'arrival'})),
      memberConfigs:names.map(memberName=>({memberName,eligibleRoleNames:roles})),memberAvailability:names.map(memberName=>({memberName,participating:true})),
      cells:flights.flatMap(f=>roles.map((roleName,i)=>({id:f.id+i,flightId:f.id,flightNo:f.flightNo,roleName,requiredCountOverride:i?2:1,
        rawValue:'',internalNames:[],externalLabels:[],semantics:'empty'})))}});
  const pid=s.selectedPlanId;
  for(const role of s.configuration.roleConfigs)if(!roles.includes(role.roleName))await command('A','save-role',{...role,requiredCount:0});
  for(const f of flights){await command('A','edit-cell',{cellId:f.id+'0',text:names[0]},pid);await command('A','edit-cell',{cellId:f.id+'1',text:names.slice(1).join(' / ')},pid);}
  assert.equal((await state('A')).plans[pid].draft.length,6,'真实人员安排，含双人格');
  const refresh=()=>evaluate("(async()=>{for(const name of ['B','A']){const g=document.querySelector('#active-group');g.value=name;await g.onchange({target:g})}document.querySelector('[data-view=schedule]').click()})()");
  const read=()=>evaluate(`(()=>{const t=document.querySelector('[data-zoom-sheet] table');return {cells:[...t.querySelectorAll('th,td')].map(c=>[c.offsetWidth,c.offsetHeight]),names:[...t.querySelectorAll('.schedule-cell')].map(c=>({text:c.textContent,font:parseFloat(getComputedStyle(c).fontSize),fits:c.scrollWidth<=c.clientWidth&&c.scrollHeight<=c.clientHeight}))}})()`);
  for(const width of [1440,390]) {
    await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    for(const layout of ['flights','matrix']) {
      await command('A','save-display-preferences',{layout,zoom:100,cellSize:80});await refresh();
      const before=await read();
      assert.ok(before.names.length>=4);
      for(const cellSize of [100,130,400]) {
        await command('A','save-display-preferences',{layout,zoom:100,cellSize});await refresh();
        const after=await read();
        assert.deepEqual(after.cells,before.cells,`${width}/${layout}/${cellSize}: 调字号不得改变格子`);
        assert.deepEqual(after.names.map(n=>n.text),before.names.map(n=>n.text),'全部姓名保留');
        assert.ok(after.names.every(n=>n.fits),`${width}/${layout}/${cellSize}: 不裁切、不溢出 ${JSON.stringify(after.names)}`);
        assert.ok(after.names.some((n,i)=>n.font>before.names[i].font),'格子不变时姓名确实放大');
      }
      // Compare against the original natural grid, not only our own fixed grid.
      const natural=await evaluate(`(()=>{const t=document.querySelector('[data-zoom-sheet] table');t.style.removeProperty('width');t.style.removeProperty('min-width');t.querySelector('colgroup')?.remove();if(t.classList.contains('flight-grid')){const group=document.createElement('colgroup');group.innerHTML='<col class="schedule-role-column">'+Array(t.tHead.rows[0].cells.length-1).fill('<col class="schedule-person-column">').join('');t.prepend(group);t.style.minWidth=Math.max(420,140+(t.tHead.rows[0].cells.length-1)*160)+'px'}t.style.setProperty('--schedule-cell-font-scale','1');t.classList.remove('schedule-fixed-cells');t.querySelectorAll('.schedule-cell').forEach(c=>c.style.removeProperty('font-size'));t.querySelectorAll('tr').forEach(r=>r.style.removeProperty('height'));return [...t.querySelectorAll('th,td')].map(c=>[c.offsetWidth,c.offsetHeight])})()`);
      assert.ok(natural.every((c,i)=>c.every((v,j)=>Math.abs(v-before.cells[i][j])<=1)), `${width}/${layout}: 与原格子尺寸相同 ${JSON.stringify({natural,fixed:before.cells})}`);
      await refresh();
      await evaluate("document.querySelector('[data-zoom-sheet]').scrollIntoView({block:'start'})");
      await writeFile(fileURLToPath(new URL(`../../.tmp/fixed-names-${width}-${layout}.png`,import.meta.url)),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'));
    }
  }
  const bytes=await evaluate(`fetch('/api/groups/A/workspace/configuration/export/${pid}').then(async r=>Array.from(new Uint8Array(await r.arrayBuffer())))`);
  const revision=(await state('A')).revision;
  const groupsRevision=await evaluate("fetch('/api/groups/A/workspace/backup').then(r=>r.json()).then(b=>b.revision)");
  assert.equal(await evaluate(`fetch('/api/groups/A/workspace/restore?expectedRevision=${revision}&expectedGroupsRevision=${groupsRevision}',{method:'POST',body:JSON.stringify(${JSON.stringify(blank)})}).then(r=>r.status)`),200);
  assert.equal((await state('A')).people.length,0);
  const preview=await evaluate(`fetch('/api/groups/A/workspace/configuration/preview',{method:'POST',body:new Uint8Array(${JSON.stringify(bytes)})}).then(r=>r.json())`);
  assert.equal(preview.payload.displayPreferences.cellSize,400);
  await command('A','import-complete-configuration',preview.payload);
  await reload();await refresh();
  assert.equal((await state('A')).displayPreferences.cellSize,400);
  assert.ok((await read()).names.every(n=>n.fits),'保存云资料、重开后仍实际适配');
  assert.equal(await evaluate("document.querySelector('[data-display-adjust=\"cellSize:+10\"]').disabled"),true);
}
