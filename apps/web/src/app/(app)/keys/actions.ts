'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { issueApiKey, MAX_KEY_DAYS, revokeApiKey } from '@mpdash/queries';

import { db } from '@/lib/db.ts';
import { requireAllowed } from '@/lib/session.ts';

export interface IssueState {
  /** Full key, shown once in the response of this action; never stored or logged. */
  key: string | null;
  prefix: string | null;
  error: string | null;
}

const IssueForm = z.object({
  name: z.string().trim().min(1).max(100),
  days: z.coerce.number().int().min(1).max(MAX_KEY_DAYS),
});

export async function issueKey(_prev: IssueState, form: FormData): Promise<IssueState> {
  const viewer = await requireAllowed();
  const p = IssueForm.safeParse({ name: form.get('name'), days: form.get('days') });
  if (!p.success) return { key: null, prefix: null, error: `Укажите имя и срок от 1 до ${MAX_KEY_DAYS} дней.` };
  try {
    const k = await issueApiKey(db(), { name: p.data.name, days: p.data.days, createdBy: viewer.email });
    revalidatePath('/keys');
    return { key: k.key, prefix: k.prefix, error: null };
  } catch {
    return { key: null, prefix: null, error: 'Не удалось создать ключ.' };
  }
}

const RevokeForm = z.object({ id: z.string().uuid() });

export async function revokeKey(form: FormData): Promise<void> {
  await requireAllowed();
  const p = RevokeForm.safeParse({ id: form.get('id') });
  if (!p.success) return;
  // A DB failure goes to the cabinet error boundary ((app)/error.tsx) with a generic message.
  // Only manual keys here: a device is disconnected on «Подключения и API» (journaled).
  await revokeApiKey(db(), p.data.id, { manualOnly: true });
  revalidatePath('/keys');
}
