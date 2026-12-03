'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';

import { cancelApprovedDevice, revokeConnection } from '@mpdash/queries';

import { db } from '@/lib/db.ts';
import { clientKey } from '@/lib/login-limit.ts';
import { requireAllowed } from '@/lib/session.ts';

const RevokeForm = z.object({ id: z.string().uuid() });

/** «Отключить»: the device key stops working at once (REST and MCP check it on every request). */
export async function revokeDevice(form: FormData): Promise<void> {
  const viewer = await requireAllowed();
  const p = RevokeForm.safeParse({ id: form.get('id') });
  if (!p.success) return;
  await revokeConnection(db(), p.data.id, viewer.email);
  revalidatePath('/connections');
}

/**
 * «Отменить» an approved login whose key the device has not collected yet: the
 * device then gets access_denied and no key. Bound to the viewer's GoTrue id in SQL (0025).
 */
export async function cancelApproved(form: FormData): Promise<void> {
  const viewer = await requireAllowed();
  const p = RevokeForm.safeParse({ id: form.get('id') });
  if (!p.success) return;
  const ip = clientKey((await headers()).get('x-forwarded-for'));
  const outcome = await cancelApprovedDevice(db(), { id: p.data.id, actor: viewer.email, actorId: viewer.userId, ip });
  revalidatePath('/connections');
  // The outcome is shown above the devices: «уже выдан» needs «Отключить», «занято» a retry.
  redirect(`/connections?cancel=${outcome}#devices-h`);
}
