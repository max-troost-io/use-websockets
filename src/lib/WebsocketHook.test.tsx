import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { createElement, StrictMode, type ReactNode } from 'react';
import { useSelector } from '@tanstack/react-store';
import { WebsocketClient } from './WebsocketClient';
import { WebsocketClientProvider } from './WebsocketProvider';
import { useWebsocketMessage, useWebsocketSubscription } from './WebsocketHook';

class ControlledWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: ControlledWebSocket[] = [];

  readyState = 0;
  sent: string[] = [];

  constructor(public readonly url: string) {
    super();
    ControlledWebSocket.instances.push(this);
  }

  open() {
    this.readyState = ControlledWebSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }

  receive(uri: string, body: unknown) {
    this.dispatchEvent(
      new MessageEvent('message', { data: JSON.stringify({ uri, body }) })
    );
  }

  send(message: string) {
    this.sent.push(message);
  }

  close() {
    this.readyState = 3;
  }
}

describe('WebSocket hooks', () => {
  let client: WebsocketClient;

  beforeEach(() => {
    vi.useFakeTimers();
    ControlledWebSocket.instances = [];
    vi.stubGlobal('WebSocket', ControlledWebSocket);
    client = new WebsocketClient({});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(WebsocketClientProvider, { client }, children);
  const strictWrapper = ({ children }: { children: ReactNode }) =>
    createElement(
      StrictMode,
      null,
      createElement(WebsocketClientProvider, { client }, children)
    );

  it('propagates responseTimeoutMs change to the api after re-render', async () => {
    const { rerender } = renderHook(
      ({ timeout }: { timeout: number }) =>
        useWebsocketMessage({ url: 'wss://localhost', key: 'msg-timeout-key', responseTimeoutMs: timeout }),
      { wrapper, initialProps: { timeout: 10000 } }
    );

    const api = client.getListener('msg-timeout-key', 'message')!;
    expect(api).toBeDefined();

    rerender({ timeout: 100 });

    const mockSend = vi.fn();
    api.setSendToConnection(mockSend);
    const promise = api.sendMessage('/test', 'post');
    vi.advanceTimersByTime(100);
    await expect(promise).rejects.toThrow('WebSocket response timeout');
  });

  it('propagates enabled=false to the api after re-render', () => {
    const { rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useWebsocketMessage({ url: 'wss://localhost', key: 'msg-enabled-key', enabled }),
      { wrapper, initialProps: { enabled: true } }
    );

    const api = client.getListener('msg-enabled-key', 'message')!;
    expect(api.isEnabled).toBe(true);

    rerender({ enabled: false });

    expect(api.isEnabled).toBe(false);
  });

  it('migrates shared subscriptions to a new URL and ignores late messages from the old URL', () => {
    const subscriptionUris = ['pilots/calendar', 'pilots'];
    const { result, rerender } = renderHook(
      ({ url }: { url: string }) => {
        const calendarApi = useWebsocketSubscription<{ region: string }>({
          key: 'migration-pilots-calendar',
          url,
          uri: subscriptionUris[0],
        });
        const calendarState = useSelector(calendarApi.store, (state) => state);
        const pilotsApi = useWebsocketSubscription<{ region: string }>({
          key: 'migration-pilots',
          url,
          uri: subscriptionUris[1],
        });
        const pilotsState = useSelector(pilotsApi.store, (state) => state);
        return [calendarState, pilotsState];
      },
      { wrapper, initialProps: { url: 'wss://region-a.example/ws' } }
    );

    const socketA = ControlledWebSocket.instances[0];
    expect(ControlledWebSocket.instances).toHaveLength(1);
    act(() => {
      socketA.open();
      subscriptionUris.forEach((uri) =>
        socketA.receive(uri, { region: 'A' })
      );
    });
    expect(result.current.map((state) => state.message?.region)).toEqual([
      'A',
      'A',
    ]);

    rerender({ url: 'wss://region-b.example/ws' });

    expect(
      result.current.map(({ connected, subscribed, message }) => ({
        connected,
        subscribed,
        message,
      }))
    ).toEqual([
      { connected: false, subscribed: false, message: undefined },
      { connected: false, subscribed: false, message: undefined },
    ]);

    const socketB = ControlledWebSocket.instances[1];
    expect(socketB.url).toBe('wss://region-b.example/ws');
    act(() => socketB.open());

    expect(
      socketB.sent
        .map((message) => {
          const parsed = JSON.parse(message);
          return [parsed.uri, parsed.method];
        })
        .sort(([uriA], [uriB]) => uriA.localeCompare(uriB))
    ).toEqual(
      subscriptionUris
        .map((uri) => [uri, 'subscribe'])
        .sort(([uriA], [uriB]) => uriA.localeCompare(uriB))
    );

    act(() => {
      subscriptionUris.forEach((uri) =>
        socketB.receive(uri, { region: 'B' })
      );
    });
    expect(result.current.map((state) => state.message?.region)).toEqual([
      'B',
      'B',
    ]);

    act(() => {
      subscriptionUris.forEach((uri) =>
        socketA.receive(uri, { region: 'late-A' })
      );
    });
    expect(result.current.map((state) => state.message?.region)).toEqual([
      'B',
      'B',
    ]);
  });

  it('handles a rapid URL reversal before the intermediate socket opens', () => {
    const { result, rerender } = renderHook(
      ({ url }: { url: string }) => {
        const api = useWebsocketSubscription<{ region: string }>({
          key: 'rapid-migration',
          url,
          uri: 'rotations',
        });
        return useSelector(api.store, (state) => state);
      },
      { wrapper, initialProps: { url: 'wss://region-a.example/ws' } }
    );
    const socketA = ControlledWebSocket.instances[0];
    act(() => socketA.open());

    rerender({ url: 'wss://region-b.example/ws' });
    const socketB = ControlledWebSocket.instances[1];
    rerender({ url: 'wss://region-a.example/ws' });

    expect(ControlledWebSocket.instances).toHaveLength(2);
    expect(result.current.connected).toBe(true);
    expect(socketA.sent.map((message) => JSON.parse(message).method)).toEqual([
      'subscribe',
      'subscribe',
    ]);

    act(() => socketB.open());
    expect(socketB.sent).toEqual([]);
    act(() => {
      socketB.receive('rotations', { region: 'B' });
      socketA.receive('rotations', { region: 'A-again' });
    });
    expect(result.current.message).toEqual({ region: 'A-again' });
  });

  it('does not duplicate subscriptions when shared-key hooks migrate together', () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { rerender } = renderHook(
      ({ url }: { url: string }) => {
        const firstApi = useWebsocketSubscription({
          key: 'shared-migration',
          url,
          uri: 'rotations',
        });
        const secondApi = useWebsocketSubscription({
          key: 'shared-migration',
          url,
          uri: 'rotations',
        });
        return [firstApi, secondApi];
      },
      { wrapper, initialProps: { url: 'wss://region-a.example/ws' } }
    );
    const socketA = ControlledWebSocket.instances[0];
    act(() => socketA.open());
    expect(socketA.sent).toHaveLength(1);

    rerender({ url: 'wss://region-b.example/ws' });
    const socketB = ControlledWebSocket.instances[1];
    act(() => socketB.open());
    expect(socketB.sent.map((message) => JSON.parse(message))).toEqual([
      { uri: 'rotations', method: 'subscribe' },
    ]);
    expect(consoleWarn).toHaveBeenCalled();
  });

  it('keeps one subscription through StrictMode setup and removes it on unmount', () => {
    const url = 'wss://strict.example/ws';
    const { unmount } = renderHook(
      () =>
        useWebsocketSubscription({
          key: 'strict-migration',
          url,
          uri: 'rotations',
        }),
      { wrapper: strictWrapper }
    );
    const socket = ControlledWebSocket.instances[0];
    expect(ControlledWebSocket.instances).toHaveLength(1);
    act(() => socket.open());
    expect(socket.sent.map((message) => JSON.parse(message).method)).toEqual([
      'subscribe',
    ]);

    unmount();
    act(() => vi.runAllTimers());
    expect(client.getListener('strict-migration', 'subscription')).toBeUndefined();
    expect(client.getConnection(url)).toBeUndefined();
  });

  it('cancels pending requests and routes new requests only through the migrated URL', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { result, rerender } = renderHook(
      ({ url }: { url: string }) =>
        useWebsocketMessage({ url, key: 'message-migration' }),
      { wrapper, initialProps: { url: 'wss://region-a.example/ws' } }
    );
    const socketA = ControlledWebSocket.instances[0];
    act(() => socketA.open());
    const pendingA = result.current.sendMessage<{ region: string }>(
      'rotation/details',
      'get'
    );
    const pendingARejection = expect(pendingA).rejects.toBeUndefined();

    rerender({ url: 'wss://region-b.example/ws' });
    await pendingARejection;

    const socketB = ControlledWebSocket.instances[1];
    act(() => socketB.open());
    let responseReceived = false;
    const pendingB = result.current
      .sendMessage<{ region: string }>('rotation/details', 'get')
      .then((response) => {
        responseReceived = true;
        return response;
      });
    expect(socketB.sent.map((message) => JSON.parse(message))).toContainEqual({
      uri: 'rotation/details',
      method: 'get',
    });
    act(() => socketA.receive('rotation/details', { region: 'A' }));
    await Promise.resolve();
    expect(responseReceived).toBe(false);

    act(() => socketB.receive('rotation/details', { region: 'B' }));
    await expect(pendingB).resolves.toEqual({ region: 'B' });
    expect(consoleError).toHaveBeenCalled();
  });
});
