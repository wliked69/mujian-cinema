// Runs in a fresh JS context for every server version. The host keeps the
// desktop control pipe and can start the old code again if this boot fails.
import { parentPort, workerData } from 'node:worker_threads';
import { createApp } from '../server.mjs';
import { startListening } from './network.mjs';
import { startDiscovery } from './discovery.mjs';

let app, ready = false, stopping = false, pending = false, activating = !!workerData.installResult;
const send = message => parentPort.postMessage(message);
async function stop(force, upgrade) {
  if (stopping) return;
  if (!ready) { pending = true; return; }
  if (!force && app.getJob().status === 'running') { send({type:'busy'}); return; }
  stopping = true;
  try {
    await app.shutdown();
    send(upgrade ? { type:'upgrade', ...upgrade } : { type:'stopped' });
  } catch { send({type:'error',code:'save'}); }
  finally { parentPort.close(); }
}
parentPort.on('message', command => {
  if (command === 'activate') activating = false;
  if (command === 'stop' || command === 'shutdown') void stop(command === 'shutdown');
});
try {
  app = await createApp({
    ...workerData, onShutdown:()=>void stop(true),
    onInstall: workerData.watch ? undefined : change => void stop(true,change),
    activating:()=>activating
  });
  const port = await startListening(app);
  await startDiscovery({ ...app.listenConfig, httpPort:port, state:app.discovery });
  ready = true;
  if (pending) await stop(true);
  else send({type:'ready',port, config:app.listenConfig, version:app.updates.snapshot().currentVersion,
    discoveryError:app.discovery.status==='error'});
} catch (error) {
  await app?.shutdown().catch(()=>{});
  const code = error.code === 'EADDRINUSE' ? 'port'
    : ['EAFNOSUPPORT','EADDRNOTAVAIL','EPROTONOSUPPORT'].includes(error.code) ? 'network'
    : /^片库文件/.test(error.message) ? 'library' : 'startup';
  send({type:'error',code});
  parentPort.close();
}
