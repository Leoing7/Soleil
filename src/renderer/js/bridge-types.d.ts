interface Window {
  deck: {
    platform: 'darwin' | 'win32' | 'linux';
    invoke(channel: string, ...args: any[]): Promise<any>;
    core(method: string, params?: any): Promise<any>;
    on(channel: string, listener: (...args: any[]) => void): () => void;
    pathForFile(file: File): string;
  };
  lockScreen?: {
    onLite(apply: (lite: boolean) => void): void;
    status(): Promise<LockScreenState>;
    password(value: string): Promise<LockScreenState>;
    touch(): Promise<LockScreenState>;
    quit(): Promise<boolean>;
  };
  __go(page: string, argument?: any): void;
}

interface LockScreenState {
  lite?: boolean;
  locked: boolean;
  touchAvailable: boolean;
  touchId: boolean;
  retryAfter: number;
}
