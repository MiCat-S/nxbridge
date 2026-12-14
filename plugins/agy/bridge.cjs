const path = require('node:path');
const { home } = require('./runtime.json');
process.env.NXBRIDGE_HOME = home;
process.env.NXBRIDGE_AGY_GLOBAL_PLUGIN = '1';
delete process.env.NXBRIDGE_AGY_MCP_TOKEN;
delete process.env.NXBRIDGE_AGY_MCP_SCOPE;
delete process.env.NXBRIDGE_AGY_HOOK_TOKEN;
if (process.argv[2] === 'agy-hook') process.env.NXBRIDGE_HOOK_STARTED_AT = String(performance.timeOrigin);
require(path.join(home, 'bin', 'nxbridge.cjs'));
