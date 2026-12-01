import { useEffect, useSyncExternalStore } from 'react';

import { getJimengKeyStatus, type JimengKeyStatus } from '@/api/toolKeys';

// 画布浮层与设置页共用一份状态：任一处保存或移除，另一处立即跟着变。
let current: JimengKeyStatus | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach(listener => listener());
}

export function setJimengKeyStatus(status: JimengKeyStatus) {
  current = status;
  emit();
}

export function refreshJimengKeyStatus(): Promise<void> {
  loading ??= getJimengKeyStatus()
    .then(setJimengKeyStatus, () => undefined)
    .finally(() => { loading = null; });
  return loading;
}

/** null = 还没读到。 */
export function useJimengKeyStatus(): JimengKeyStatus | null {
  const status = useSyncExternalStore(
    listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => current,
  );
  useEffect(() => { if (current === null) void refreshJimengKeyStatus(); }, []);
  return status;
}
