
export const HOSTS=['claude','codex','agy'] as const;
export type Host=(typeof HOSTS)[number];

export const HOST_INSTALLATION={
  claude:{kind:'marketplace',checks:['plugin marketplace list','plugin list']},
  codex:{kind:'marketplace',checks:['App Server initialize','config/read','configRequirements/read','plugin marketplace list','plugin list','命名空间策略']},
  agy:{kind:'native',checks:['plugin list','plugin validate --strict']},
} as const satisfies Record<Host,{kind:'marketplace'|'native';checks:readonly string[]}>;
export type PluginHost={[H in Host]:(typeof HOST_INSTALLATION)[H]['kind'] extends 'marketplace'?H:never}[Host];
export const MARKETPLACE_HOSTS=HOSTS.filter((host):host is PluginHost=>HOST_INSTALLATION[host].kind==='marketplace');


export const legacyManagedPeerName=(host:Host)=>`nxbridge · ${host} 搭档`;

export function memberDisplayName({host,name,owner}:{host:Host;name?:string|null;owner?:string|null}):string{
  return !name||owner==='nxbridge'&&name===legacyManagedPeerName(host)?HOST_METADATA[host].label:name;
}


export function statusMemberName({host,name,label,owner}:{host?:string;name?:string;label?:string;owner?:string}):string{
  return host==='codex'||host==='claude'||host==='agy'?memberDisplayName({host,name:label??name,owner}):label??name??host??'成员';
}


export function memberIsForeground(member:{in_foreground?:boolean;user_window?:string;worker?:{phase?:string}}):boolean{
  return Boolean(member.in_foreground||member.user_window==='here'||member.worker?.phase==='user'||member.worker?.phase==='handoff');
}


export const CLAUDE_RULE_CARRIER_MIN_VERSION='2.1.332';

type HostMetadata={
  [H in Host]:{
    label:string;
    binaryKey:`${H}Binary`;
    homeKey:`${H}Home`;
    commandKey:`${H}Command`;
    homeVariable:string|null;
    homeDirectory:string;
    backgroundOnly:boolean;
  };
};


export const HOST_METADATA={
  claude:{
    label:'Claude',
    binaryKey:'claudeBinary',homeKey:'claudeHome',commandKey:'claudeCommand',
    homeVariable:'CLAUDE_CONFIG_DIR',homeDirectory:'.claude',
    backgroundOnly:false,
  },
  codex:{
    label:'Codex',
    binaryKey:'codexBinary',homeKey:'codexHome',commandKey:'codexCommand',
    homeVariable:'CODEX_HOME',homeDirectory:'.codex',
    backgroundOnly:false,
  },
  agy:{
    label:'Gemini',
    binaryKey:'agyBinary',homeKey:'agyHome',commandKey:'agyCommand',
    homeVariable:null,homeDirectory:'.gemini/antigravity-cli',
    backgroundOnly:false,
  },
} as const satisfies HostMetadata;
