import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    // Keep retry backoff tiny so 5xx tests stay fast (production default is 1500 ms).
    env: { LLM_RETRY_BASE_MS: '100' },
  },
});
