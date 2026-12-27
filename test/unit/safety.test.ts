import { expect, test } from 'vitest';
import { looksLikeProduction } from '../../src/cli/safety.ts';

test.each([
  'http://localhost:3000', 'http://127.0.0.1', 'http://127.8.8.8', 'http://[::1]:80', 'http://0.0.0.0:3000', 'http://10.1.2.3', 'http://172.20.0.1', 'http://192.168.1.9', 'http://[fd00::1]', 'http://api:8080', 'http://shop.localhost', 'http://printer.local', 'http://shop.test', 'http://db.internal',
  'https://dev.example.com', 'https://api.staging.example.com', 'https://api-qa.example.com', 'https://test_api.example.com', 'https://sandbox.example.com', 'https://qa2.example.com', 'https://UAT.example.com', 'https://shop-preview.example.co.uk',
])('%s is not production', (url) => expect(looksLikeProduction(url)).toBe(false));

test.each(['https://example.com', 'https://api.example.com', 'https://latest.example.com', 'https://test.com', 'https://api.qa.com', 'https://device.example.com', 'https://8.8.8.8', 'http://172.32.0.1', 'https://contest.example.com', 'https://www.dev.co.uk'])('%s looks like production', (url) => expect(looksLikeProduction(url)).toBe(true));
