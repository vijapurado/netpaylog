/**
 * Cloudflare Pages Functions catch-all handler for /api/*
 * Reuses the shared backend logic in worker/index.js so NetPayLog runs natively
 * on netpaylog.pages.dev with D1 cloud sync and Gmail allowlist authentication.
 */

import worker from '../../worker/index.js';

export async function onRequest(context) {
  return worker.fetch(context.request, context.env, context);
}
