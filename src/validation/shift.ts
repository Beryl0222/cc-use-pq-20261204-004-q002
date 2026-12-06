
import { cell,integer,number,ordered,requireThat,type Model } from '../data/contract.js';
import { type Observations } from '../data/samples.js';
import { Predictor,usable,type Prediction } from '../operator/kriging.js';
import { quantiles } from '../operator/surface.js';
import { areas,classify,type Cell,type CellState } from './front.js';

export type EvidenceCategory='paired'|'independent'|'unverifiable'|'only-before'|'only-after';

export interface Evidence {
  station:string;
  category:EvidenceCategory;
  weightBefore:number|null;
  weightAfter:number|null;
  shared:number|null;
}

export interface VarianceParts {
  model:number;
  paired:number;
  independent:number;
  unverifiable:number;
  single:number;
  total:number;
}

export interface ShiftCell extends Cell {
  method:'paired'|'default'|null;
  defaultState:CellState;
  defaultBounds:[number,number]|null;
  variance:VarianceParts|null;
  evidence:Evidence[]|null;
}

export const assumptions=[
  '成对站点为同一仪器两次实测，差值方差按申报共同方差扣减',
  '未申报配对的双侧站按两次读数相互独立处理',
  '申报但无法核验的站点按两侧标准差保守相加，不享受相关扣减',
  '仅单侧观测的站只进入对应时刻，按自身方差计入',
  '模型场误差在两时刻间未知相关，按边际标准差保守相加',
  '区间半宽不超过默认方法 z·(σ前+σ后)',
] as const;

type Estimate=Extract<Prediction,{temperature:number}>;

interface Context {
  z:number;
  threshold:number;
  paired:ReadonlyMap<string,{instrument:string;shared:number}>;
  failed:ReadonlySet<string>;
  beforeIds:ReadonlySet<string>;
  afterIds:ReadonlySet<string>;
}

function idle(state:'outside'|'unsupported'):ShiftCell {
  return {state,difference:null,bounds:null,stationOverlap:null,method:null,
    defaultState:state,defaultBounds:null,variance:null,evidence:null};
}

function measure(a:Estimate,b:Estimate,ctx:Context):ShiftCell {
  const difference=b.temperature-a.temperature;
  const h0=ctx.z*(a.deviation+b.deviation);
  const defaultBounds:[number,number]=[difference-h0,difference+h0];
  const certain=a.state==='estimated' && b.state==='estimated';
  const defaultState=classify(defaultBounds,difference,ctx.threshold,certain);
  const wa=new Map(a.contributions.map(row=>[row.station,row]));
  const wb=new Map(b.contributions.map(row=>[row.station,row]));
  const ids=ordered(new Set([...wa.keys(),...wb.keys()]));
  const overlap=ids.filter(id=>wa.has(id) && wb.has(id)).length;
  const evidence:Evidence[]=[];
  const parts:VarianceParts={model:0,paired:0,independent:0,unverifiable:0,single:0,total:0};
  let noiseA=0;
  let noiseB=0;
  let unverifiableA=0;
  let unverifiableB=0;
  let touched=false;
  for(const row of a.contributions) {
    noiseA+=row.weight*row.weight*row.variance;
  }
  for(const row of b.contributions) {
    noiseB+=row.weight*row.weight*row.variance;
  }
  for(const id of ids) {
    const ca=wa.get(id);
    const cb=wb.get(id);
    const pair=ctx.paired.get(id);
    const both=ctx.beforeIds.has(id) && ctx.afterIds.has(id);
    const category:EvidenceCategory=pair?'paired'
      :ctx.failed.has(id) && both?'unverifiable'
      :both?'independent'
      :ctx.beforeIds.has(id)?'only-before':'only-after';
    evidence.push({station:id,category,weightBefore:ca?.weight??null,weightAfter:cb?.weight??null,
      shared:pair?.shared??null});
    const termA=ca?ca.weight*ca.weight*ca.variance:0;
    const termB=cb?cb.weight*cb.weight*cb.variance:0;
    if(pair) {
      // Verified same-instrument pair: the declared common error cancels in
      // the difference, termA+termB-2·wA·wB·shared stays ≥ 0 since shared ≤ noise.
      parts.paired+=termA+termB-(ca && cb?2*ca.weight*cb.weight*pair.shared:0);
      touched=touched || Boolean(ca && cb);
    } else if(category==='unverifiable') {
      unverifiableA+=termA;
      unverifiableB+=termB;
    } else if(category==='independent') {
      parts.independent+=termA+termB;
    } else {
      parts.single+=termA+termB;
    }
  }
  if(!touched) {
    // No verified pair reaches this cell: keep the original conservative sum.
    return {state:defaultState,difference,bounds:defaultBounds,stationOverlap:overlap,
      method:'default',defaultState,defaultBounds,variance:null,evidence};
  }
  // Kriging variance decomposes exactly into a latent-field part plus the
  // propagated measurement noise, so the model part is never negative.
  const modelA=Math.max(0,a.variance-noiseA);
  const modelB=Math.max(0,b.variance-noiseB);
  parts.model=(Math.sqrt(modelA)+Math.sqrt(modelB))**2;
  parts.unverifiable=(Math.sqrt(unverifiableA)+Math.sqrt(unverifiableB))**2;
  parts.total=parts.model+parts.paired+parts.independent+parts.unverifiable+parts.single;
  // total ≤ (σ前+σ后)² holds by Cauchy-Schwarz on each component; the min only
  // guards floating-point drift, so the interval never exceeds the default.
  const half=Math.min(h0,ctx.z*Math.sqrt(Math.max(0,parts.total)));
  const bounds:[number,number]=[difference-half,difference+half];
  return {state:classify(bounds,difference,ctx.threshold,certain),difference,bounds,
    stationOverlap:overlap,method:'paired',defaultState,defaultBounds,variance:parts,evidence};
}

interface Options {
  threshold:number;
  z:number;
  minimum:number;
  diagonal:boolean;
}

export function shift(obs:Observations,model:Model,from:string,to:string,options:Partial<Options>={}) {
  requireThat(from<to,'time','起始时刻须早于结束时刻');
  const threshold=number(options.threshold??8,.01,70,'threshold');
  const z=number(options.z??1.96,.1,8,'z');
  const grid=obs.dataset.grid;
  const minimum=integer(options.minimum??1,1,grid.terrain.length,'minimum');
  const before=obs.frame(from);
  const after=obs.frame(to);
  const plan=obs.pairing(from,to);
  const ctx:Context={
    z,threshold,
    paired:new Map(plan.paired.map(row=>[row.station,{instrument:row.instrument,shared:row.shared}])),
    failed:new Set(plan.skipped.filter(row=>row.reason!=='time-mismatch').map(row=>row.station)),
    beforeIds:new Set(before.samples.map(row=>row.station.id)),
    afterIds:new Set(after.samples.map(row=>row.station.id)),
  };
  const engineBefore=new Predictor(before,model);
  const engineAfter=new Predictor(after,model);
  const counts:Record<CellState,number>={outside:0,unsupported:0,'possible-cooling':0,cooling:0,
    'possible-warming':0,warming:0,quiet:0};
  const defaultCounts:Record<CellState,number>={...counts};
  const confirmed:ReadonlySet<CellState>=new Set(['cooling','warming']);
  const possible:ReadonlySet<CellState>=new Set(['possible-cooling','possible-warming']);
  const widths:number[]=[];
  const defaultWidths:number[]=[];
  let narrowed=0;
  let confirmedByPaired=0;
  let clearedByPaired=0;
  const cells=grid.terrain.map((_,offset)=>{
    const point=cell(grid,offset);
    const a=engineBefore.evaluate(point);
    const b=engineAfter.evaluate(point);
    const row:ShiftCell=a.state==='outside' || b.state==='outside'?idle('outside')
      :!usable(a) || !usable(b)?idle('unsupported')
      :measure(a,b,ctx);
    counts[row.state]++;
    defaultCounts[row.defaultState]++;
    if(row.bounds && row.defaultBounds) {
      const width=row.bounds[1]-row.bounds[0];
      const defaultWidth=row.defaultBounds[1]-row.defaultBounds[0];
      widths.push(width);
      defaultWidths.push(defaultWidth);
      narrowed+=Number(width<defaultWidth-1e-9);
      confirmedByPaired+=Number(confirmed.has(row.state) && row.defaultState!==row.state);
      clearedByPaired+=Number(possible.has(row.defaultState) && row.state==='quiet');
    }
    return row;
  });
  return {
    data:obs.signature,model:model.id,from,to,threshold,z,
    pairing:{declared:obs.dataset.links.length,applied:plan.paired,skipped:plan.skipped},
    assumptions:[...assumptions],
    counts,defaultCounts,
    comparison:{narrowedCells:narrowed,confirmedByPaired,clearedByPaired,
      width:{paired:quantiles(widths,[0,.5,1]),default:quantiles(defaultWidths,[0,.5,1])}},
    cells,
    ...areas(grid,cells,minimum,options.diagonal??false),
  };
}
