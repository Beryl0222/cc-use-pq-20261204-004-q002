
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { data,pairedInput,profile,shiftProfile,shiftTimes,times } from './fixture.js';
import { readDataset } from '../src/data/contract.js';
import { Observations } from '../src/data/samples.js';
import { explain,surface } from '../src/operator/surface.js';
import { changes } from '../src/validation/front.js';
import { shift } from '../src/validation/shift.js';
import { validation } from '../src/validation/cross.js';
import { Reports } from '../src/storage/reports.js';
const obs=data();
const before=surface(obs,profile,times[0],{tile:2,cache:4});
const again=surface(obs,profile,times[0],{tile:12,cache:0});
assert.equal(before.resultHash,again.resultHash);
const after=surface(obs,profile,times[1]);
const front=changes(before,after,{threshold:7,z:.4});
assert.ok(front.counts.cooling>0);
assert.equal(front.counts.outside,2);
const trusted=validation(obs,profile,times[1],'station');
assert.equal(trusted.complete.measured,6);
const probe=explain(obs,profile,times[1],{x:4,y:4,elevation:100});
assert.equal(probe.prediction.state,'estimated');
// 区域变化分析：两时刻含共站、各缺站，且 SW 在间隙更换仪器
const z=1.96;
const regional=shift(new Observations(readDataset(pairedInput(4))),shiftProfile,shiftTimes[0],shiftTimes[1],
  {threshold:4,z});
// 核对真实区间宽度：每格半宽等于 min(默认半宽, z·√申报方差分解）
for(const row of regional.cells) {
  if(row.method==='paired') {
    const half=(row.bounds![1]-row.bounds![0])/2;
    const fallback=(row.defaultBounds![1]-row.defaultBounds![0])/2;
    assert.ok(Math.abs(half-Math.min(fallback,z*Math.sqrt(row.variance!.total)))<1e-9);
  }
}
// 确认结果：配对证据确认的降温多于保守求和
assert.ok(regional.counts.cooling>regional.defaultCounts.cooling);
assert.equal(regional.comparison.confirmedByPaired,regional.counts.cooling-regional.defaultCounts.cooling);
assert.ok(regional.pairing.skipped.some(row=>row.station==='SW' && row.reason==='instrument-mismatch'));
// 不同尺度格网重放，比较默认方法与使用站点共同资料的变化
const replay=[8,4,2].map(step=>{
  const report=shift(new Observations(readDataset(pairedInput(step))),shiftProfile,shiftTimes[0],shiftTimes[1],
    {threshold:4,z});
  assert.ok(report.comparison.narrowedCells>0);
  assert.ok(report.counts.cooling>report.defaultCounts.cooling);
  return {step,cooling:report.counts.cooling,defaultCooling:report.defaultCounts.cooling,
    medianWidth:report.comparison.width.paired[1],defaultMedianWidth:report.comparison.width.default[1]};
});
const root=mkdtempSync(join(tmpdir(),'cold-grid-demo-'));
try {
  new Reports(root).save('first-surface',before);
  const checked=new Reports(root);
  assert.equal(checked.get('first-surface').resultHash,before.resultHash);
  assert.deepEqual(checked.audit(),{entries:1,objects:1});
  console.log(JSON.stringify({cooling:front.counts.cooling,outside:front.counts.outside,regions:front.regions.length,
    stationsValidated:trusted.complete.measured,cacheIndependent:before.resultHash===again.resultHash,
    archiveVerified:checked.get('first-surface').resultHash,
    shift:{pairedCooling:regional.counts.cooling,defaultCooling:regional.defaultCounts.cooling,
      confirmedByPaired:regional.comparison.confirmedByPaired,replay}},null,2));
} finally {
  rmSync(root,{recursive:true,force:true});
}
