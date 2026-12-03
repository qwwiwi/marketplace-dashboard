'use client';

import { useState } from 'react';

import { DeviceForm } from '@/app/device/device-form.tsx';

/** «Код подключения»: the steps of /device inside this page; «Ввести другой код» starts them anew. */
export function ConnectCode({ email }: { email: string }) {
  const [round, setRound] = useState(0);
  return <DeviceForm key={round} initialCode="" email={email} onAgain={() => setRound((n) => n + 1)} />;
}
