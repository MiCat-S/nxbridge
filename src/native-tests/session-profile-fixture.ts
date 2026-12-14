import {readSessionProfile,type SessionProfile} from '../hosts/codex/codex-session-profile.js';


export async function waitForNativeProfile(file:string,id:string,wait:(check:()=>Promise<boolean>,description:string)=>Promise<void>,matches:(profile:SessionProfile)=>boolean,description:string){
  let profile:SessionProfile;
  await wait(async()=>{
    profile=await readSessionProfile(file,id);
    return profile.verified&&profile.complete&&matches(profile);
  },description);
  return profile!;
}
