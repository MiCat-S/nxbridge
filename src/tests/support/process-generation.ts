export function differentGeneration(startedAt:string,offset=1):string{
  if(/^\d+$/.test(startedAt))return(BigInt(startedAt)+BigInt(offset)).toString();

  const generation=new Date(Date.parse(startedAt+' UTC')+offset*1000);
  const [weekday,,month,year,time]=generation.toUTCString().split(' ');
  return `${weekday!.slice(0,-1)} ${month} ${String(generation.getUTCDate()).padStart(2,' ')} ${time} ${year}`;
}
