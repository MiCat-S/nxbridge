
export const HOSTS=['claude','codex','agy'] as const;
export type Host=(typeof HOSTS)[number];

export type PluginHost=Exclude<Host,'agy'>;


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
