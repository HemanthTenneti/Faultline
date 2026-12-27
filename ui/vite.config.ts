import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { tokens } from '../src/reporter/brand.ts';

/** The colours live in one place, for this interface, the web report and the PDF. */
const brand: Plugin = {
  name: 'faultline-brand',
  resolveId: (id) => (id === 'virtual:brand.css' ? '\0brand.css' : undefined),
  load: (id) => (id === '\0brand.css' ? tokens() : undefined),
};

export default defineConfig({ plugins: [brand, react()], build: { outDir: '../dist/ui', emptyOutDir: true } });
