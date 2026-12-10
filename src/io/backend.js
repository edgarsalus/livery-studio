// Picks the team library backend: the claude.ai artifact runtime, or Supabase (public web version), or none (desktop).
import * as claudeBackend from './cloud.js';
import { SUPABASE_URL, SUPABASE_KEY } from '../config.js';

const native = typeof window !== 'undefined' && window.native;
// The Supabase client is large: only the web version loads it (the desktop app never needs it).
const useSupa = !native && !claudeBackend.isWeb && !!(SUPABASE_URL && SUPABASE_KEY);
const supaBackend = useSupa ? await import('./supa.js') : null;
export const team = native ? null : claudeBackend.isWeb ? claudeBackend : supaBackend;
