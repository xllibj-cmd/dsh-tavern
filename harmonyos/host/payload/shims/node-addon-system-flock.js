// DSH_OHOS_FLOCK_STUB
import { fstat } from 'node:fs';

export async function tryLockExclusive(fd) {
  await new Promise((resolve, reject) => {
    fstat(fd, (error) => {
      if (!error) return resolve();
      reject(
        Object.assign(new Error(`${error.code}: flock failed`), {
          code: error.code,
          errno: -error.errno,
          syscall: 'flock',
        }),
      );
    });
  });
}

export const __esModule = true;
export default { tryLockExclusive };
