// Picks the team library backend: the claude.ai artifact runtime, or Supabase (public web version), or none (desktop).
import * as claudeBackend from './cloud.js';
import * as supaBackend from './supa.js';
import { SUPABASE_URL, SUPABASE_KEY } from '../config.js';

const native = typeof window !== 'undefined' && window.native;
export const team = native ? null : claudeBackend.isWeb ? claudeBackend : SUPABASE_URL && SUPABASE_KEY ? supaBackend : null;
