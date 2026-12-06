import { useRef, useState } from 'react';

export function usePracticumFormError() {
  const version = useRef(0);
  const [message, setMessage] = useState<string | null>(null);

  function reset() {
    version.current += 1;
    setMessage(null);
    return version.current;
  }

  function isCurrent(operation: number) {
    return operation === version.current;
  }

  function report(operation: number, error: unknown) {
    if (isCurrent(operation)) {
      setMessage(error instanceof Error ? error.message : 'Terjadi kesalahan pada operasi data.');
    }
  }

  return { message, reset, isCurrent, report };
}
