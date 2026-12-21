import type { LoginResponseDto } from '@frameleaf/sdk';
import { expect, type Page, test } from '@playwright/test';
import { utils } from 'src/utils.js';

const verifySocketHandshake = async (page: Page, destination: string) => {
  const pendingSocket = page.waitForEvent('websocket', (ws) => ws.url().includes('/api/socket.io'));
  await page.goto(destination);
  const ws = await pendingSocket;

  const openPacket = await ws.waitForEvent('framereceived', (msg) => String(msg.payload).startsWith('0'));
  expect(String(openPacket.payload)).toContain('"sid"');
  expect(ws.isClosed()).toBe(false);
};

test.describe('WebSocket transport', () => {
  let owner: LoginResponseDto;

  test.beforeAll(async () => {
    utils.initSdk();
    await utils.resetDatabase();
    owner = await utils.adminSetup();
  });

  test('establishes socket handshake over IPv4 loopback', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken);
    await verifySocketHandshake(page, 'http://127.0.0.1:2285/');
  });

  test('establishes socket handshake over IPv6 loopback', async ({ context, page }) => {
    await utils.setAuthCookies(context, owner.accessToken, '[::1]');
    await verifySocketHandshake(page, 'http://[::1]:2285/');
  });
});
