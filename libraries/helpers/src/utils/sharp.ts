import type sharp from 'sharp';

let cached: typeof sharp | undefined;

// Load libvips on first image transform and disable its pixel/operation cache
// so small single-host deployments do not retain native memory after uploads.
export function getSharp(): typeof sharp {
  if (!cached) {
    const mod = require('sharp');
    cached = (mod.default || mod) as typeof sharp;
    cached.cache(false);
    cached.concurrency(1);
  }
  return cached;
}
