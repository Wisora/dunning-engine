import { createServerClient } from '@supabase/ssr';
import {
  createClient as createSupabaseClient,
  type SupabaseClient,
} from '@supabase/supabase-js';
import { cookies, headers } from 'next/headers';
import type { Database } from '@/types/database.types';

async function getBearerTokenFromHeaders(): Promise<string | null> {
  try {
    const headerStore = await headers();
    const authHeader = headerStore.get('authorization');
    const match = authHeader?.match(/^Bearer\s+(.+)$/i);
    return match?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

function getSupabasePublicEnv(): { supabaseUrl: string; supabaseAnonKey: string } {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();

  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error(
      'Missing NEXT_PUBLIC_SUPABASE_URL or NEXT_PUBLIC_SUPABASE_ANON_KEY environment variable.'
    );
  }

  return { supabaseUrl, supabaseAnonKey };
}

export async function createClient(
  accessToken?: string | null
): Promise<SupabaseClient<Database>> {
  const { supabaseUrl, supabaseAnonKey } = getSupabasePublicEnv();
  const resolvedToken = accessToken?.trim() || (await getBearerTokenFromHeaders());

  if (resolvedToken) {
    return createSupabaseClient<Database>(supabaseUrl, supabaseAnonKey, {
      global: {
        headers: {
          Authorization: `Bearer ${resolvedToken}`,
        },
      },
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });
  }

  const cookieStore = await cookies();

  return createServerClient<Database>(supabaseUrl, supabaseAnonKey, {
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        try {
          cookiesToSet.forEach(({ name, value, options }) =>
            cookieStore.set(name, value, options)
          );
        } catch {
          // Safe to ignore when invoked from a read-only Server Component context
        }
      },
    },
  });
}