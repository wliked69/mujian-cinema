import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runHost } from '../lib/service-host.mjs';

// Keep the control pipe alive across a website update. ScreenRoom.exe is
// never replaced or launched by code downloaded from a release.
export function runDesktopServer({ dataDir, portOverride = process.env.PORT } = {}) {
  return runHost({ desktop:true, dataDir, portOverride });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runDesktopServer();
}
