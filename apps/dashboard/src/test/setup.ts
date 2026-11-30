import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

afterEach(() => {
  cleanup();
  // Absent in suites that opt into the node environment.
  if (typeof window !== 'undefined') window.localStorage.clear();
});
