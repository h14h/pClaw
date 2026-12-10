// Preloaded into `astro build` / `astro preview` on CPUs without AVX2 (mp1's Ivy Bridge Xeon): Astro's native
// compiler binary dies there with SIGILL before it can report anything. Hiding it makes
// @astrojs/compiler-binding fall back to its WebAssembly build, which `pinchy-page setup` installs. Slower, same output.
const Module = require("node:module");

const NATIVE = /^@astrojs\/compiler-binding-linux-x64-(gnu|musl)$|[\\/]astro\.linux-x64-(gnu|musl)\.node$|^\.\/astro\.linux-x64-(gnu|musl)\.node$/;
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (NATIVE.test(request)) {
    const error = new Error(`${request} skipped: this CPU has no AVX2`);
    error.code = "MODULE_NOT_FOUND";
    throw error;
  }
  return resolve.call(this, request, ...rest);
};
