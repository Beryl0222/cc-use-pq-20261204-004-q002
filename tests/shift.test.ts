
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test,{type TestContext} from 'node:test';
import { pairedData,pairedInput,shiftProfile,shiftTimes } from './fixture.js';
import { cell,readDataset } from '../src/data/contract.js';
import { Observations } from '../src/data/samples.js';
import { explain,surface } from '../src/operator/surface.js';
import { usable } from '../src/operator/kriging.js';
import { changes } from '../src/validation/front.js';
import { assumptions,shift } from '../src/validation/shift.js';

const folder=(t:TestContext)=>{
  const path=mkdtempSync(join(tmpdir(),'shift-tests-'));
  t.after(()=>rmSync(path,{force:true,recursive:true}));
  return path;
};

const options={threshold:4,z:1.96};

test('pairing resolution separates verified pairs from mismatched, unknown, one-sided and out-of-window links',()=>{
  const plan=pairedData().pairing(shiftTimes[0],shiftTimes[1]);
  assert.deepEqual(plan.paired.map(row=>row.station),['P1','P2','P3','P4']);
  assert.ok(plan.paired.every(row=>row.instrument==='therm-a' && row.shared===.5));
  const byReason=(reason:string)=>plan.skipped.filter(row=>row.reason===reason).map(row=>row.station);
  assert.deepEqual(byReason('missing-reading'),['R1']);
  assert.deepEqual(byReason('not-measured'),['ES']);
  assert.deepEqual(byReason('instrument-mismatch'),['SW']);
  assert.deepEqual(byReason('instrument-unknown'),['UN']);
  assert.deepEqual(byReason('time-mismatch'),['P1']);
  assert.equal(plan.skipped.find(row=>row.reason==='time-mismatch')!.to,'2026-12-04T12:00:00Z');
});

test('link declarations are validated against stations, windows, instruments and noise',()=>{
  const raw=pairedInput();
  assert.throws(()=>readDataset({...raw,links:[...raw.links,raw.links[0]]}),/重复配对/);
  const shared=raw.links[0].shared;
  assert.throws(()=>readDataset({...raw,links:[{...raw.links[0],to:shiftTimes[0]}]}),/早于结束/);
  assert.throws(()=>readDataset({...raw,links:[{...raw.links[0],station:'XX'}]}),/未注册的站点/);
  assert.throws(()=>readDataset({...raw,links:[{...raw.links[0],shared:shared+10}]}),/shared/);
  assert.throws(()=>readDataset({...raw,links:[{...raw.links[0],instrument:'坏 仪器'}]}),/instrument/);
  const bare=pairedInput();
  delete (bare as {links?:unknown}).links;
  assert.doesNotThrow(()=>readDataset(bare));
});

test('cell evidence separates paired, independent, unverifiable and single-sided contributions',()=>{
  const report=shift(pairedData(),shiftProfile,shiftTimes[0],shiftTimes[1],options);
  const row=report.cells.find(item=>item.method==='paired')!;
  const category=Object.fromEntries(row.evidence!.map(item=>[item.station,item.category]));
  assert.equal(category.P1,'paired');
  assert.equal(category.Q1,'independent');
  assert.equal(category.SW,'unverifiable');
  assert.equal(category.UN,'unverifiable');
  assert.equal(category.ES,'unverifiable');
  assert.equal(category.R1,'only-before');
  assert.equal(category.R2,'only-after');
  const single=row.evidence!.find(item=>item.station==='R1')!;
  assert.equal(single.weightAfter,null);
  assert.ok(single.weightBefore!==null);
  const pair=row.evidence!.find(item=>item.station==='P1')!;
  assert.equal(pair.shared,.5);
  assert.ok(pair.weightBefore!==null && pair.weightAfter!==null);
  assert.ok(report.assumptions.length>=5);
  assert.deepEqual(report.assumptions,[...assumptions]);
});

test('confirmed and possible states follow one interval that never exceeds the default width',()=>{
  const report=shift(pairedData(),shiftProfile,shiftTimes[0],shiftTimes[1],options);
  assert.ok(report.counts.cooling>report.defaultCounts.cooling);
  assert.equal(report.comparison.confirmedByPaired,report.counts.cooling-report.defaultCounts.cooling);
  assert.ok(report.comparison.narrowedCells>0);
  for(const row of report.cells) {
    if(!row.bounds) {
      assert.equal(row.method,null);
      continue;
    }
    const width=row.bounds[1]-row.bounds[0];
    const defaultWidth=row.defaultBounds![1]-row.defaultBounds![0];
    assert.ok(width<=defaultWidth+1e-9,'interval wider than default');
    if(row.state==='cooling') {
      assert.ok(row.bounds[1]<=-options.threshold);
    }
    if(row.state==='possible-cooling') {
      assert.ok(row.bounds[0]<=-options.threshold && row.bounds[1]>-options.threshold);
    }
    if(row.method==='paired') {
      const parts=row.variance!;
      assert.ok(Math.abs(parts.total-(parts.model+parts.paired+parts.independent+parts.unverifiable+parts.single))<1e-9);
      assert.ok(Math.abs(width/2-Math.min(defaultWidth/2,options.z*Math.sqrt(parts.total)))<1e-9);
    } else {
      assert.equal(row.variance,null);
      assert.equal(width,defaultWidth);
    }
  }
});

test('a reviewer recomputes a paired interval from public weights and the declared shared variance',()=>{
  const obs=pairedData();
  const report=shift(obs,shiftProfile,shiftTimes[0],shiftTimes[1],options);
  const grid=obs.dataset.grid;
  let checked=0;
  for(const [index,row] of report.cells.entries()) {
    if(row.method!=='paired') {
      continue;
    }
    const point=cell(grid,index)!;
    const a=explain(obs,shiftProfile,shiftTimes[0],point).prediction;
    const b=explain(obs,shiftProfile,shiftTimes[1],point).prediction;
    assert.ok(usable(a) && usable(b));
    const noise=(side:typeof a)=>side.contributions.reduce((n,item)=>n+item.weight*item.weight*item.variance,0);
    const model=(Math.sqrt(Math.max(0,a.variance-noise(a)))+Math.sqrt(Math.max(0,b.variance-noise(b))))**2;
    const wa=new Map(a.contributions.map(item=>[item.station,item]));
    const wb=new Map(b.contributions.map(item=>[item.station,item]));
    let paired=0;
    let independent=0;
    let single=0;
    let unA=0;
    let unB=0;
    for(const item of row.evidence!) {
      const ca=wa.get(item.station);
      const cb=wb.get(item.station);
      const termA=ca?ca.weight*ca.weight*ca.variance:0;
      const termB=cb?cb.weight*cb.weight*cb.variance:0;
      if(item.category==='paired') {
        paired+=termA+termB-(ca && cb?2*ca.weight*cb.weight*item.shared!:0);
      } else if(item.category==='unverifiable') {
        unA+=termA;
        unB+=termB;
      } else if(item.category==='independent') {
        independent+=termA+termB;
      } else {
        single+=termA+termB;
      }
    }
    const total=model+paired+independent+(Math.sqrt(unA)+Math.sqrt(unB))**2+single;
    const half=Math.min(options.z*(a.deviation+b.deviation),options.z*Math.sqrt(Math.max(0,total)));
    assert.ok(Math.abs(half-(row.bounds![1]-row.bounds![0])/2)<1e-9,'cell '+index);
    checked++;
  }
  assert.ok(checked>0);
});

test('data without declared links keeps the original conservative comparison',()=>{
  const raw=pairedInput();
  delete (raw as {links?:unknown}).links;
  const obs=new Observations(readDataset(raw));
  const report=shift(obs,shiftProfile,shiftTimes[0],shiftTimes[1],options);
  assert.equal(report.pairing.declared,0);
  assert.ok(report.cells.every(row=>row.method===null || row.method==='default'));
  const legacy=changes(surface(obs,shiftProfile,shiftTimes[0]),surface(obs,shiftProfile,shiftTimes[1]),options);
  assert.equal(report.cells.length,legacy.cells.length);
  for(const [index,row] of report.cells.entries()) {
    assert.equal(row.state,legacy.cells[index].state);
    assert.equal(row.difference,legacy.cells[index].difference);
    assert.deepEqual(row.bounds,legacy.cells[index].bounds);
    assert.equal(row.stationOverlap,legacy.cells[index].stationOverlap);
  }
});

test('links that cannot be verified leave every interval at the conservative default',()=>{
  const raw=pairedInput();
  for(const row of raw.observations) {
    delete row.instrument;
  }
  const report=shift(new Observations(readDataset(raw)),shiftProfile,shiftTimes[0],shiftTimes[1],options);
  assert.equal(report.pairing.applied.length,0);
  assert.ok(report.pairing.skipped.some(row=>row.reason==='instrument-unknown'));
  assert.ok(report.cells.every(row=>row.method===null || row.method==='default'));
  assert.equal(report.comparison.narrowedCells,0);
});

test('an instrument swap in the gap removes the pairing credit for that station only',()=>{
  const broken=shift(pairedData(),shiftProfile,shiftTimes[0],shiftTimes[1],options);
  assert.ok(broken.pairing.skipped.some(row=>row.station==='SW' && row.reason==='instrument-mismatch'));
  const raw=pairedInput();
  for(const row of raw.observations) {
    if(row.station==='SW' && row.time===shiftTimes[1]) {
      row.instrument='therm-e';
    }
  }
  const fixed=shift(new Observations(readDataset(raw)),shiftProfile,shiftTimes[0],shiftTimes[1],options);
  assert.ok(fixed.pairing.applied.some(row=>row.station==='SW'));
  let narrower=0;
  for(const [index,row] of fixed.cells.entries()) {
    if(!row.bounds) {
      continue;
    }
    const width=row.bounds[1]-row.bounds[0];
    const before=broken.cells[index].bounds!;
    assert.ok(width<=before[1]-before[0]+1e-9);
    narrower+=Number(width<before[1]-before[0]-1e-9);
  }
  assert.ok(narrower>0);
});

test('the analysis replays on coarser and finer grids with the same evidence rules',()=>{
  const runs=[8,4,2].map(step=>shift(pairedData(step),shiftProfile,shiftTimes[0],shiftTimes[1],options));
  for(const report of runs) {
    assert.ok(report.comparison.narrowedCells>0);
    assert.ok(report.counts.cooling>report.defaultCounts.cooling);
    assert.deepEqual(report.pairing.applied.map(row=>row.station),['P1','P2','P3','P4']);
    for(const row of report.cells) {
      if(row.bounds) {
        assert.ok(row.bounds[1]-row.bounds[0]<=row.defaultBounds![1]-row.defaultBounds![0]+1e-9);
      }
    }
  }
  assert.deepEqual(shift(pairedData(4),shiftProfile,shiftTimes[0],shiftTimes[1],options),runs[1]);
});

test('CLI runs the regional shift analysis and rejects unknown options',t=>{
  const dir=folder(t);
  const source=join(dir,'data.json');
  const chosen=join(dir,'profile.json');
  writeFileSync(source,JSON.stringify(pairedInput()));
  writeFileSync(chosen,JSON.stringify(shiftProfile));
  const command=(...args:string[])=>spawnSync(process.execPath,['dist/src/cli.js',...args],{encoding:'utf8'});
  const ok=command('shift','--data',source,'--profile',chosen,'--from',shiftTimes[0],'--to',shiftTimes[1],
    '--threshold','4');
  assert.equal(ok.status,0,ok.stderr);
  const report=JSON.parse(ok.stdout);
  assert.ok(report.counts.cooling>report.defaultCounts.cooling);
  assert.equal(report.pairing.applied.length,4);
  const bad=command('shift','--data',source,'--profile',chosen,'--from',shiftTimes[0],'--to',shiftTimes[1],
    '--unknown','1');
  assert.equal(bad.status,2);
  const reversed=command('shift','--data',source,'--profile',chosen,'--from',shiftTimes[1],'--to',shiftTimes[0]);
  assert.equal(reversed.status,2);
});
