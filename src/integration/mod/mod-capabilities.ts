
const beforeReservation=new Set([
  '1dc379f322b0603e','20b75eb76cf1bb43','2226b098f8c70e6f','23816b06cff63e84','25d8a11d7f094590',
  '2e2fb9d918ee5976','2ec6bba68ed8b7b6','2ffbc74912728221','30fda553f5e820dc','34b11fd4616720fa',
  '37dd2051c5f953fc','38f2e4c7179680e5','427a44ec961bfa92','4ff7d78a415f4f57','53dc130badbad11c',
  '6030cf43aa66f0f6','7b2728a27625865d','7f5bcd706b99b9b5','8955b3fa8fac9fa8','8a22dd1fc3c97607',
  '8c610e17c509e28d','8dc59f40b1025240','95e86da6dcc77c49','a569b6bcd3bdcd2a','aaef71bbb8c5dbf8',
  'ad1bb92f14694345','b6ec458ebecb92e5','c007d0e79da3236d','c1514ec0d2d4c6e8','c7373c9b6919962b',
  'd782e1d36ab120df','dc4faf24764b23b0','dd62694fc0248138','e1beb91f3dae4b03','e2180a3dfac0f4bd',
  'e37e0c784322a541','efe80cecae4694ad','f05dbcd86a24ec77','f7ffdb8a255926c3',
]);

export const requiresManualReload=(revision?:string)=>!!revision&&beforeReservation.has(revision);


export function manualReloadAdvice(supported?:boolean,window:'本窗口'|'那个窗口'='本窗口'){

  const later=(window==='本窗口'?'这个':'那个')+'会话下次启动时加载新版插件';
  if(supported===false)return{
    zh:window+'不支持手动重载，'+later+'。',
    en:'Manual reload is unavailable in that Claude window. Keep the current session; the new plugin loads when it next starts.',
  };
  if(supported===true)return{zh:'可在'+window+'空闲时输入 /reload-plugins。',en:'Ask the user to run native /reload-plugins there when idle.'};
  return{
    zh:'若'+window+'支持手动重载，可在空闲时输入 /reload-plugins；不支持的话，'+later+'。',
    en:'If that Claude window supports manual reload, ask the user to run native /reload-plugins there when idle; otherwise the new plugin loads when its session next starts.',
  };
}
