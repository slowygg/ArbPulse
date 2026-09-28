import { existsSync, mkdirSync, readFileSync, unlinkSync, openSync, closeSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function acquireReceiverLock({ file = 'data/telegram-inbound.lock', pid = process.pid, runtimePort = null, startedAt = Date.now(), isAlive = (value) => { try { process.kill(Number(value), 0); return true; } catch { return false; } } } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  const metadata = { pid, runtimePort, startedAt };
  try { const fd = openSync(file, 'wx'); writeFileSync(fd, JSON.stringify(metadata)); closeSync(fd); return { acquired: true, status: 'OWNED', metadata, release: () => releaseReceiverLock({ file, pid, startedAt }) }; }
  catch (error) {
    if (error.code !== 'EEXIST') return { acquired: false, status: 'DISABLED', error: error.code };
    let owner = null; try { owner = JSON.parse(readFileSync(file, 'utf8')); } catch { return { acquired: false, status: 'BLOCKED', owner: null }; }
    if (owner?.pid && isAlive(owner.pid)) return { acquired: false, status: 'BLOCKED', owner };
    try { unlinkSync(file); } catch { return { acquired: false, status: 'BLOCKED', owner }; }
    try { const fd = openSync(file, 'wx'); writeFileSync(fd, JSON.stringify(metadata)); closeSync(fd); return { acquired: true, status: 'STALE_RECOVERED', metadata, previousOwner: owner, release: () => releaseReceiverLock({ file, pid, startedAt }) }; }
    catch { return { acquired: false, status: 'BLOCKED', owner }; }
  }
}

export function releaseReceiverLock({ file = 'data/telegram-inbound.lock', pid = process.pid, startedAt } = {}) {
  try { const owner = JSON.parse(readFileSync(file, 'utf8')); if (Number(owner.pid) !== Number(pid) || (startedAt && owner.startedAt !== startedAt)) return false; unlinkSync(file); return true; } catch { return false; }
}
