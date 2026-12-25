import { useEffect, useState } from 'react';

export function useSlowOperation(pending: boolean, waitMs = 6_000): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!pending) return;
    const timer = window.setTimeout(() => setSlow(true), waitMs);
    return () => window.clearTimeout(timer);
  }, [pending, waitMs]);
  return pending && slow;
}
