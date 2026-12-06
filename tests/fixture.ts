
import { readDataset,readModel } from '../src/data/contract.js';
import { Observations } from '../src/data/samples.js';

export const times=['2026-12-04T00:00:00Z','2026-12-04T06:00:00Z','2026-12-04T12:00:00Z','2026-12-05T06:00:00Z'];
export const profile=readModel({id:'local',rangeKm:23,crossRangeKm:18,sill:9,nugget:.08,
  neighbors:5,minNeighbors:3,horizonKm:25,maxStdDev:5});
export function input() {
  const stations=[
    {id:'A',x:0,y:0,elevation:100,zone:'low',noise:.04},
    {id:'B',x:10,y:0,elevation:300,zone:'low',noise:.04},
    {id:'C',x:0,y:10,elevation:500,zone:'low',noise:.09},
    {id:'D',x:10,y:10,elevation:600,zone:'high',noise:.05},
    {id:'E',x:16,y:4,elevation:100,zone:'high',noise:.08},
    {id:'F',x:4,y:16,elevation:800,zone:'high',noise:.06},
    {id:'Z',x:90,y:70,elevation:150,zone:'far',noise:.06},
  ];
  const observations=times.flatMap((time,t)=>stations.map((s,i)=>({
    station:s.id,time,
    temperature:i===6&&t===1?null:20-t*10+Math.cos(i)*.4-profile.lapsePerKm*-s.elevation/1000,
    quality:i===6&&t===1?'missing':i===4&&t===2?'estimated':'normal',
  })));
  observations.push({...observations[0]});
  const grid={x:0,y:0,columns:7,rows:5,dx:4,dy:4,
    terrain:Array.from({length:35},(_,i)=>i===3||i===29?null:100+(i%5)*100)};
  return {id:'test-valley',stations,observations,grid};
}
export function data() {
  return new Observations(readDataset(input()));
}

export const shiftTimes=['2026-12-04T00:00:00Z','2026-12-04T06:00:00Z'];
export const shiftProfile=readModel({id:'shift-local',rangeKm:26,crossRangeKm:20,sill:4,nugget:.05,
  neighbors:10,minNeighbors:3,horizonKm:32,maxStdDev:5});
// Two times with shared stations, stations missing on either side, one
// instrument swap in the gap, and links that cannot all be verified.
export function pairedInput(step=4) {
  const stations=[
    {id:'P1',x:2,y:2,elevation:200,zone:'basin',noise:.64},
    {id:'P2',x:14,y:3,elevation:400,zone:'basin',noise:.64},
    {id:'P3',x:4,y:14,elevation:600,zone:'hill',noise:.64},
    {id:'P4',x:15,y:15,elevation:300,zone:'hill',noise:.64},
    {id:'Q1',x:9,y:8,elevation:500,zone:'basin',noise:.25},
    {id:'R1',x:6,y:5,elevation:250,zone:'basin',noise:.25},
    {id:'R2',x:11,y:11,elevation:450,zone:'hill',noise:.25},
    {id:'SW',x:8,y:1,elevation:150,zone:'basin',noise:.25},
    {id:'UN',x:1,y:9,elevation:550,zone:'hill',noise:.64},
    {id:'ES',x:13,y:8,elevation:350,zone:'hill',noise:.64},
  ];
  const instruments:Record<string,[string|undefined,string|undefined]>={
    P1:['therm-a','therm-a'],P2:['therm-a','therm-a'],P3:['therm-a','therm-a'],P4:['therm-a','therm-a'],
    Q1:['therm-b','therm-b'],R1:['therm-c',undefined],R2:[undefined,'therm-d'],
    SW:['therm-e','therm-f'],UN:[undefined,undefined],ES:['therm-g','therm-g'],
  };
  const absent=(id:string,t:number)=>(id==='R1'&&t===1)||(id==='R2'&&t===0);
  type Row={station:string;time:string;temperature:number|null;quality:string;instrument?:string};
  const observations:Row[]=[];
  for(const [t,time] of shiftTimes.entries()) {
    for(const [i,s] of stations.entries()) {
      if(absent(s.id,t)) {
        observations.push({station:s.id,time,temperature:null,quality:'missing'});
        continue;
      }
      const row:Row={station:s.id,time,
        temperature:15-6.5*s.elevation/1000+(s.x-s.y)*.05-t*6+i*.03,
        quality:s.id==='ES'&&t===1?'estimated':'normal'};
      const instrument=instruments[s.id][t];
      if(instrument!==undefined) {
        row.instrument=instrument;
      }
      observations.push(row);
    }
  }
  const links=[
    ...['P1','P2','P3','P4'].map(station=>({station,from:shiftTimes[0],to:shiftTimes[1],
      instrument:'therm-a',shared:.5})),
    {station:'R1',from:shiftTimes[0],to:shiftTimes[1],instrument:'therm-c',shared:.15},
    {station:'SW',from:shiftTimes[0],to:shiftTimes[1],instrument:'therm-e',shared:.15},
    {station:'UN',from:shiftTimes[0],to:shiftTimes[1],instrument:'therm-h',shared:.4},
    {station:'ES',from:shiftTimes[0],to:shiftTimes[1],instrument:'therm-g',shared:.4},
    {station:'P1',from:shiftTimes[0],to:'2026-12-04T12:00:00Z',instrument:'therm-a',shared:.5},
  ];
  const columns=Math.round(16/step)+1;
  const terrain=Array.from({length:columns*columns},(_,i)=>
    i===0||i===columns*columns-1?null:100+((i*3)%4)*150);
  return {id:'paired-valley',stations,observations,links,
    grid:{x:0,y:0,columns,rows:columns,dx:step,dy:step,terrain}};
}
export function pairedData(step=4) {
  return new Observations(readDataset(pairedInput(step)));
}
