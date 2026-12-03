/** True only under `vite dev` / Vitest (`command === 'serve'`); baked `false` into every `vite build`. */
export const isDevBuild: boolean = __EPOCH_DEV_SERVER__;
