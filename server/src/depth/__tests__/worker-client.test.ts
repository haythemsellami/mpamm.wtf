import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { advanceTimersAsync, freshImport, mockModule, restoreModules } from '@shared/test-utils';


/** what the client passes to fork(): the tests read the child's env and execArgv */
type ForkCall = [file: string, args: readonly string[], options: { env: Record<string, string | undefined>; execArgv: string[] }];
const forkMock = mock<(...call: ForkCall) => ChildProcess>(() => { throw new Error('fork() not primed by this test'); });
const rpcConfig = {
  depthEnabled: true,
  rpcDepth: 'https://depth.invalid',
  rpcHttp: 'https://hot.invalid',
  rpcWs: 'wss://hot.invalid',
  rpcBackups: ['https://hot-backup.invalid', 'https://http-only.invalid'],
  rpcWsBackups: ['wss://hot-backup.invalid', ''],
  rpcDepthWs: '',
  rpcDepthBackups: [] as string[],
  rpcDepthWsBackups: [] as string[],
};

await mockModule(import.meta, 'node:child_process', (real) => ({ ...real, fork: forkMock }));
await mockModule(import.meta, '../../config.js', (real) => ({ ...real, config: rpcConfig }));
afterAll(restoreModules);

const { DepthWorkerClient } = await freshImport<typeof import('../worker-client.js')>(fileURLToPath(new URL('../worker-client.js', import.meta.url)));

class FakeChild extends EventEmitter {
  connected = true;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  send = mock((_message: unknown): void => {});
  kill = mock((_signal?: NodeJS.Signals | number): boolean => true);
}

describe('DepthWorkerClient lifecycle', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    forkMock.mockReset();
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it.each(['inherit', 'dedicated', 'explicit-shared', 'no-backups'] as const)('forwards paired backup lists for a %s depth pool', async (mode) => {
    const original = { ...rpcConfig };
    const child = new FakeChild();
    forkMock.mockReturnValue(child as unknown as ChildProcess);
    const client = new DepthWorkerClient(() => {});
    try {
      rpcConfig.rpcDepth = mode === 'inherit' ? '' : mode === 'explicit-shared' ? rpcConfig.rpcHttp : 'https://depth.invalid';
      rpcConfig.rpcDepthBackups = mode === 'inherit' || mode === 'no-backups' ? [] : ['https://depth-backup.invalid'];
      rpcConfig.rpcDepthWsBackups = mode === 'inherit' || mode === 'no-backups' ? [] : ['wss://depth-backup.invalid'];
      client.setDemand('MON/USDC', true);
      expect(forkMock).toHaveBeenCalledOnce();
      expect(forkMock.mock.calls[0][2].env).toMatchObject({
        RPC_HTTP_URL: rpcConfig.rpcDepth || rpcConfig.rpcHttp,
        RPC_WS_URL: mode === 'inherit' || mode === 'explicit-shared' ? rpcConfig.rpcWs : '',
        RPC_HTTP_BACKUP_URLS: mode === 'inherit' ? 'https://hot-backup.invalid,https://http-only.invalid' : rpcConfig.rpcDepthBackups.join(','),
        RPC_WS_BACKUP_URLS: mode === 'inherit' ? 'wss://hot-backup.invalid,' : rpcConfig.rpcDepthWsBackups.join(','),
      });
    } finally {
      Object.assign(rpcConfig, original);
      child.exitCode = 0;
      await client.stop();
    }
  });

  it('forks the depth child with --smol and no NODE_OPTIONS heap cap', async () => {
    const child = new FakeChild();
    forkMock.mockReturnValue(child as unknown as ChildProcess);
    const client = new DepthWorkerClient(() => {});
    client.setDemand('MON/USDC', true);
    expect(forkMock.mock.calls[0][2].execArgv).toContain('--smol');
    expect(forkMock.mock.calls[0][2].env.NODE_OPTIONS).toBeUndefined();
    child.exitCode = 0;
    await client.stop();
  });

  it('force-kills a worker that does not stop after becoming idle', async () => {
    const child = new FakeChild();
    forkMock.mockReturnValue(child as unknown as ChildProcess);
    const client = new DepthWorkerClient(() => {});

    client.setDemand('MON/USDC', true);
    client.setDemand('MON/USDC', false);
    await advanceTimersAsync(30_000);

    expect(child.send.mock.calls.at(-1)?.[0]).toEqual({ type: 'stop' });
    expect(child.kill).not.toHaveBeenCalled();

    await advanceTimersAsync(2_000);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('force-kills a worker that does not stop during service shutdown', async () => {
    const child = new FakeChild();
    forkMock.mockReturnValue(child as unknown as ChildProcess);
    const client = new DepthWorkerClient(() => {});
    client.setDemand('MON/USDC', true);

    const stopping = client.stop();
    await advanceTimersAsync(2_000);

    expect(child.kill).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    await stopping;
  });

  it('does not wait for an exit event that already happened', async () => {
    const child = new FakeChild();
    child.exitCode = 0;
    forkMock.mockReturnValue(child as unknown as ChildProcess);
    const client = new DepthWorkerClient(() => {});
    client.setDemand('MON/USDC', true);

    await expect(client.stop()).resolves.toBeUndefined();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('cancels a pending restart when the last viewer leaves', async () => {
    const child = new FakeChild();
    forkMock.mockReturnValue(child as unknown as ChildProcess);
    const client = new DepthWorkerClient(() => {});
    client.setDemand('MON/USDC', true);

    child.exitCode = 1;
    child.emit('exit', 1, null);
    client.setDemand('MON/USDC', false);
    await advanceTimersAsync(1_000);

    expect(forkMock).toHaveBeenCalledOnce();
  });

  it('retries a synchronous fork failure without throwing into the API process', async () => {
    const child = new FakeChild();
    forkMock
      .mockImplementationOnce(() => { throw new Error('EMFILE'); })
      .mockReturnValue(child as unknown as ChildProcess);
    const onStatus = mock((_level: 'info' | 'warn', _message: string): void => {});
    const client = new DepthWorkerClient(() => {}, onStatus);

    expect(() => client.setDemand('MON/USDC', true)).not.toThrow();
    expect(onStatus).toHaveBeenCalledWith('warn', 'depth worker failed to start: EMFILE');

    await advanceTimersAsync(1_000);
    expect(forkMock).toHaveBeenCalledTimes(2);
  });

  it('contains an IPC-close race while forwarding demand', () => {
    const child = new FakeChild();
    child.send.mockImplementation(() => { throw new Error('IPC channel closed'); });
    forkMock.mockReturnValue(child as unknown as ChildProcess);
    const client = new DepthWorkerClient(() => {});

    expect(() => client.setDemand('MON/USDC', true)).not.toThrow();
  });
});
