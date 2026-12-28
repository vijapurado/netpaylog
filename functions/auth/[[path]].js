/**
 * Cloudflare Pages Functions catch-all handler for /auth/*
 * Handles /auth/google, /auth/google/callback, and /auth/logout.
 */

import worker from '../../worker/index.js';

export async function onRequest(context) {
  return worker.fetch(context.request, context.env, context);
}
