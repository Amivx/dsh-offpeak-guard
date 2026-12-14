import os from 'node:os';
import { mock } from 'node:test';

// The guard also mirrors status.json under the OS home, independently of DSH_HOME.
mock.method(os, 'homedir', () => {
  if (!process.env.DSH_HOME) throw new Error('Set a temporary DSH_HOME before mounting the guard');
  return process.env.DSH_HOME;
});
