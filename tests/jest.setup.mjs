// Windows shared runners are slower and can transiently hold ports, child
// processes or temp-file handles. Retry failed tests twice; persistent failures
// still fail the suite. POSIX runs are unaffected.
import { jest } from '@jest/globals';

// AB: 每次 durable 写包含真实 fsync，旧用例批量 seed 数较多时需要更宽裕的单测预算。
jest.setTimeout(30000);

if (process.platform === 'win32') {
  jest.retryTimes(2, { logErrorsBeforeRetry: true });
}
