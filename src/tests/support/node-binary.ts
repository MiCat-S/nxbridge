import { copyFileSync, existsSync, symlinkSync } from 'node:fs';
import path from 'node:path';

// Keep the executable a real copy: process identity tests depend on its new image path.
export function copyNodeBinary(destination:string):void{
  copyFileSync(process.execPath,destination);
  if(process.platform!=='darwin')return;
  // Homebrew's shared Node resolves libnode through @loader_path after relocation.
  const nodeLibrary=(process.report.getReport() as {sharedObjects:string[]}).sharedObjects.find(file=>/^libnode\..*\.dylib$/.test(path.basename(file)));
  if(nodeLibrary){
    const library=path.join(path.dirname(destination),path.basename(nodeLibrary));
    if(!existsSync(library))symlinkSync(nodeLibrary,library);
  }
}
