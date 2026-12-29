import { register } from 'node:module';

register('./esm-shim.mjs', import.meta.url);
