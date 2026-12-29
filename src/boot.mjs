import './esm-shim-register.mjs';
import { ensureRuntimeInstalledForBoot } from './runtime-setup.mjs';

await ensureRuntimeInstalledForBoot();
const { runServerMain, handleFatalStartupError } = await import('./server.mjs');
runServerMain().catch(handleFatalStartupError);
