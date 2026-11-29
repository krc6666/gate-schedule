import type {HandoffPreference} from './workbench-model';

export type HandoffRoute = {indices:number[];flightNo:string;paths:number[][]};

/** Keep alternatives as branches and number shared continuations within each visible path. */
export function handoffRoutes(rows:HandoffPreference[]):HandoffRoute[] {
  const ordinary=rows.map((row,index)=>({row,index})).filter(({row})=>row.mode!=='chain');
  const next=new Map<number,number[]>(),incoming=new Set<number>(),preferredIncoming=new Set<number>();
  for(const {row,index} of ordinary){
    const children:number[]=[];
    if(row.enabled)row.boardingRoles.forEach((role,order)=>{
      const scope=row.targetFlightScopeList?.[order]??row.targetFlightScopes?.[role];
      if(!scope||!['same-flight','later-overlap','earlier-overlap'].includes(scope))return;
      const target=handoffContinuation(rows,index,order)?.index??-1;
      if(target>=0&&target!==index&&!children.includes(target))children.push(target);
    });
    next.set(index,children);
    children.filter(child=>rows[child].flightNo===row.flightNo).forEach(child=>incoming.add(child));
    // A backup pointing back into the route must not move its starting card.
    const primary=handoffContinuation(rows,index,0)?.index??-1;
    if(children.includes(primary)&&rows[primary].flightNo===row.flightNo)preferredIncoming.add(primary);
  }
  const routes:HandoffRoute[]=[],shown=new Set<number>();
  const append=(root:number)=>{
    const paths:number[][]=[];
    const visit=(path:number[])=>{
      const index=path.at(-1)!;paths.push(path);shown.add(index);
      for(const child of next.get(index)??[])if(!path.includes(child))visit([...path,child]);
    };
    visit([root]);
    routes.push({indices:[...new Set(paths.map(path=>path.at(-1)!))],flightNo:rows[root].flightNo,paths});
  };
  for(const {index} of ordinary)if(!incoming.has(index))append(index);
  for(const {index} of ordinary)if(!preferredIncoming.has(index)&&!shown.has(index))append(index);
  for(const {index} of ordinary)if(!shown.has(index))append(index);
  return routes.sort((a,b)=>Math.min(...a.indices)-Math.min(...b.indices));
}

/** Resolve the next source without copying rules or applying a source flight to another flight. */
export function handoffContinuation(rows:HandoffPreference[], sourceIndex:number, targetIndex:number) {
  const source=rows[sourceIndex],role=source?.boardingRoles[targetIndex];
  if(!source||!role)return undefined;
  const scope=source.targetFlightScopeList?.[targetIndex]??source.targetFlightScopes?.[role]??'same-flight';
  const flightNo=scope==='same-flight'?source.flightNo:'*';
  let index=rows.findIndex(row=>row.mode!=='chain'&&row.flightNo===flightNo&&row.arrivalRole===role);
  if(index<0&&flightNo!=='*'){
    const matching=rows.map((row,index)=>({row,index})).filter(({row})=>row.mode!=='chain'&&row.arrivalRole===role&&row.flightNo!=='*'&&row.flightNo.endsWith('*')&&flightNo.startsWith(row.flightNo.slice(0,-1)));
    index=matching.sort((a,b)=>b.row.flightNo.length-a.row.flightNo.length)[0]?.index??-1;
  }
  if(index<0&&flightNo!=='*')index=rows.findIndex(row=>row.mode!=='chain'&&row.flightNo==='*'&&row.arrivalRole===role);
  return {role,flightNo:index>=0?rows[index].flightNo:flightNo,index};
}
