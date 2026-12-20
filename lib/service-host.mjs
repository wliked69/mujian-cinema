import { Worker } from 'node:worker_threads';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { accessUrls } from './network.mjs';
import { applyPackage } from './update-package.mjs';

const root = fileURLToPath(new URL('../',import.meta.url));
const workerURL = new URL('./service-worker.mjs',import.meta.url);
const send = line => process.stdout.write(line+'\n');
const failures = {
  port:'端口已占用，已停止全部监听。请关闭旧进程或更换端口。',
  network:'当前系统无法启用所选网络协议，请检查网络设置。',
  library:'片库数据无法读取，未覆盖原文件。',
  save:'保存或清理失败，请检查数据目录权限。',
  rollback:'更新恢复失败，请从 backups 中的更新备份恢复后再启动。'
};

export async function runHost({desktop=false, dataDir=path.join(root,'data'), portOverride=process.env.PORT, open=false}={}) {
  const input = desktop ? createInterface({input:process.stdin, terminal:false}) : null;
  // A watch-mode restart on the first changed file would interrupt the transaction.
  const watch = process.execArgv.some(arg=>/^--watch(?:$|=|-path)/.test(arg));
  let child, exiting=false, switching=false, originalPort, installedVersion, transaction, result;
  function requestStop(force=true) {
    if (force) exiting=true;
    if (switching) {
      if (!force && desktop) send('BUSY');
      return;
    }
    child?.postMessage(force?'shutdown':'stop');
  }
  input?.on('line',line=>{
    if (line==='stop'||line==='shutdown') requestStop(line==='shutdown');
  });
  input?.on('close',requestStop);
  process.on('SIGINT',requestStop);
  process.on('SIGTERM',requestStop);

  function announce({port,config,discoveryError}) {
    if (desktop) { send('READY '+port); return; }
    const url='http://127.0.0.1:'+port;
    console.log('\n  幕间 SCREEN ROOM\n  电影网站已启动：'+url+'\n  '+
      (config.allowLan?'允许网络访问（所有 IPv4'+(config.enableIpv6?' / IPv6':'')+' 接口，可能包含公网地址），请检查防火墙':'仅限本机访问')+
      ' · IPv6 '+(config.enableIpv6?'已启用':'未启用')+' · Ctrl+C 停止\n');
    for (const address of accessUrls({...config,port}).slice(1)) console.log('  访问地址：'+address);
    if (discoveryError) console.warn('  App 自动搜索不可用，请手动填写服务器地址。');
    if (open && process.platform==='win32')
      spawn('explorer.exe',[url],{detached:true,stdio:'ignore',windowsHide:true}).unref();
  }

  function serve() {
    return new Promise(resolve=>{
      const worker = child = new Worker(workerURL,{execArgv:[],workerData:{dataDir,portOverride,installResult:result,watch}});
      let outcome, settled=false;
      const timer=result ? setTimeout(()=>void worker.terminate(),60000) : null;
      worker.on('error',()=>{outcome={type:'error',code:'startup'};});
      worker.on('message',async message=>{
        if (message.type==='busy') { if (desktop) send('BUSY'); return; }
        if (message.type!=='ready') { outcome=message; return; }
        try {
          if (result) {
            // Do not release the backup until the new HTTP listener is usable
            // on the same port, and the server reports the exact target version.
            if (message.port!==originalPort || message.version!==installedVersion) throw Error();
            const res=await fetch('http://127.0.0.1:'+message.port+'/api/auth/me',{
              redirect:'error',credentials:'omit',signal:AbortSignal.timeout(5000)
            });
            if (!res.ok || (await res.json()).needsSetup!==false || settled) throw Error();
            worker.postMessage('activate');
            transaction=null;
            switching=false;
            if (exiting) worker.postMessage('shutdown');
          } else {
            originalPort=message.port;
            installedVersion=message.version;
            announce(message);
          }
          clearTimeout(timer);
        } catch { await worker.terminate(); }
      });
      worker.on('exit',()=>{
        clearTimeout(timer);
        settled=true;
        child=null;
        resolve(outcome || {type:'error',code:'startup'});
      });
    });
  }

  try {
    while (true) {
      const event=await serve().catch(()=>({type:'error',code:'startup'}));
      if (transaction) {
        // The replacement never passed its health check. Its worker has exited.
        await transaction.rollback();
        installedVersion=transaction.original;
        result={phase:'rolledBack',target:transaction.target,backup:transaction.folder};
        transaction=null;
        if (exiting) break;
        continue;
      }
      if (event.type==='stopped' || (exiting && event.type==='upgrade')) break;
      if (event.type!=='upgrade') throw Object.assign(Error(),{reason:event.code});
      switching=true;
      try {
        transaction=await applyPackage({root,dataDir,files:event.files,target:event.target});
        transaction.original=installedVersion;
        transaction.target=event.target;
        installedVersion=event.target;
        result={phase:'installed',target:event.target,backup:transaction.folder};
      } catch (error) {
        if (error.rollbackFailed) throw error;
        result={phase:'rolledBack',target:event.target,
          error:'未能备份或替换网站程序，仍在使用旧版。请检查安装目录的写入权限、文件占用和剩余空间。'};
      }
    }
  } catch (error) {
    const code=error.rollbackFailed?'rollback':error.reason || 'startup';
    if (desktop) send('ERROR '+code);
    else console.error(failures[code] || '服务启动失败，请检查项目文件和网络设置。');
    process.exitCode=1;
  } finally {
    process.off('SIGINT',requestStop);
    process.off('SIGTERM',requestStop);
    input?.removeListener('close',requestStop);
    input?.close();
    if (desktop) process.stdin.destroy();
  }
}
