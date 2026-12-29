import './esm-shim-register.mjs';
import { ensureRuntimeInstalledForBoot } from './runtime-setup.mjs';

await ensureRuntimeInstalledForBoot();
await import('./server.mjs');
