
import { createHash } from 'node:crypto';
import { type Dataset, type Observation, type Station, ordered, requireThat } from './contract.js';

export interface Sample {
  station:Station;
  temperature:number;
  variance:number;
  quality:'normal'|'estimated';
}

export interface Frame {
  time:string;
  samples:Sample[];
  missing:string[];
  duplicates:number;
}

export type PairFailure='missing-reading'|'not-measured'|'instrument-unknown'|'instrument-mismatch';

export interface Pairing {
  station:string;
  instrument:string;
  shared:number;
}

export interface Skipped {
  station:string;
  from:string;
  to:string;
  reason:PairFailure|'time-mismatch';
  detail:string;
}

export function stable(value:unknown):string {
  return JSON.stringify(value,(_,v)=>{
    if(v===null || typeof v!=='object' || Array.isArray(v)) {
      return v;
    }
    return Object.fromEntries(ordered(Object.keys(v)).map(key=>[key,v[key]]));
  });
}

export function hash(value:unknown):string {
  return createHash('sha256').update(stable(value)).digest('hex');
}

function key(obs:Observation):string {
  return obs.time+'/'+obs.station;
}

export class Observations {
  readonly times:string[];
  readonly signature:string;
  readonly duplicates:number;
  private readonly byTime=new Map<string,Map<string,Observation>>();
  private readonly repeated=new Map<string,number>();
  private readonly stations=new Map<string,Station>();

  constructor(readonly dataset:Dataset) {
    dataset.stations.forEach(site=>this.stations.set(site.id,site));
    const exact=new Map<string,Observation>();
    let duplicates=0;
    for(const row of dataset.observations) {
      const index=key(row);
      const old=exact.get(index);
      if(old) {
        requireThat(old.temperature===row.temperature && old.quality===row.quality && old.instrument===row.instrument,
          'observations','同站同一时刻有冲突 '+index);
        duplicates++;
        this.repeated.set(row.time,(this.repeated.get(row.time)??0)+1);
        continue;
      }
      exact.set(index,row);
      let time=this.byTime.get(row.time);
      if(!time) {
        time=new Map();
        this.byTime.set(row.time,time);
      }
      time.set(row.station,row);
    }
    this.times=ordered(this.byTime.keys());
    this.duplicates=duplicates;
    this.signature=hash({id:dataset.id,stations:dataset.stations,grid:dataset.grid,links:dataset.links,
      observations:ordered(exact.keys()).map(id=>exact.get(id))});
  }

  frame(time:string,excluded:ReadonlySet<string>=new Set()):Frame {
    const records=this.byTime.get(time);
    requireThat(records,'time','采集中未登记该时刻');
    const samples:Sample[]=[];
    const missing:string[]=[];
    for(const key of ordered(this.stations.keys())) {
      if(excluded.has(key)) {
        continue;
      }
      const obs=records.get(key);
      const station=this.stations.get(key)!;
      if(!obs || obs.quality==='missing' || obs.temperature===null) {
        missing.push(key);
        continue;
      }
      samples.push({station,temperature:obs.temperature,variance:station.noise*(obs.quality==='estimated'?4:1),
        quality:obs.quality});
    }
    return {time,samples,missing,duplicates:this.repeated.get(time)??0};
  }

  zones():string[] {
    return ordered(new Set([...this.stations.values()].map(station=>station.zone)));
  }

  pairing(from:string,to:string):{paired:Pairing[];skipped:Skipped[]} {
    const before=this.byTime.get(from);
    const after=this.byTime.get(to);
    requireThat(before && after,'time','采集中未登记该时刻');
    const absent=(row:Observation|undefined)=>!row || row.quality==='missing' || row.temperature===null;
    const paired:Pairing[]=[];
    const skipped:Skipped[]=[];
    for(const link of this.dataset.links) {
      if(link.from!==from || link.to!==to) {
        skipped.push({station:link.station,from:link.from,to:link.to,reason:'time-mismatch',
          detail:'配对窗口与本次比对不一致'});
        continue;
      }
      const a=before.get(link.station);
      const b=after.get(link.station);
      const base={station:link.station,from,to};
      if(!a || !b || absent(a) || absent(b)) {
        const both=(!a || absent(a)) && (!b || absent(b));
        skipped.push({...base,reason:'missing-reading',detail:both?'两侧均无实测':'仅一侧有实测'});
        continue;
      }
      if(a.quality!=='normal' || b.quality!=='normal') {
        skipped.push({...base,reason:'not-measured',detail:'存在估测读数，不是两次实测'});
        continue;
      }
      if(a.instrument===undefined || b.instrument===undefined) {
        skipped.push({...base,reason:'instrument-unknown',detail:'读数未登记仪器，无法核验'});
        continue;
      }
      if(a.instrument!==b.instrument || a.instrument!==link.instrument) {
        skipped.push({...base,reason:'instrument-mismatch',
          detail:'登记仪器 '+a.instrument+' 与 '+b.instrument+'，申报 '+link.instrument});
        continue;
      }
      paired.push({station:link.station,instrument:link.instrument,shared:link.shared});
    }
    return {paired,skipped};
  }

  exclusions(zone:string):Set<string> {
    const ids=new Set<string>();
    for(const station of this.stations.values()) {
      if(station.zone===zone) {
        ids.add(station.id);
      }
    }
    requireThat(ids.size,'zone','未登记该分区');
    return ids;
  }
}
