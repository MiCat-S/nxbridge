import {serveMcp} from '../../integration/mcp/server.js';
import {BrokerSession,connectBroker} from '../../ipc/ipc.js';


const home=process.env.NXBRIDGE_HOME!;
await serveMcp('codex',{
  connection:new BrokerSession(home,()=>connectBroker(home)),
  codexRuntime:Promise.resolve({pid:process.pid,procStart:'stdio-test',appServer:true,managedDaemon:false}),
});
