import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const port = Number(process.env.PORT || 8787);
const publicUrl = process.env.PHONE_BRIDGE_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
if (!publicUrl) { console.error('RENDER_EXTERNAL_URL missing'); process.exit(1); }
const hash = process.env.HARNESS_TOKEN_SHA256 || 'c3c893860ecdc79d48d1887ef9d0e73e50a7e4e06c46f4277d9c9bb995a1d754';
const config = { host:'0.0.0.0', port, publicUrl, harnessToken:'sha256:'+hash, stateFile:'/tmp/bridge-state.json', requestTimeoutMs:30000, allowInsecureLan:false, behindProxy:true };
writeFileSync('/tmp/bridge.config.json', JSON.stringify(config), {mode:0o600});
const child = spawn('node', ['dist/cli.js','serve','--config','/tmp/bridge.config.json'], {stdio:'inherit'});
child.on('exit', c => process.exit(c ?? 1));
process.on('SIGTERM', () => child.kill('SIGTERM'));
