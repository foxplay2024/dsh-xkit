// 跨进程 bootstrap 锁：两个 DSH 进程/profile 共用同一 dataDir
// 同时首调时，只许一个进程装 uv/venv，另一个轮询等待后复用结果。
// 锁文件 dataDir/.bootstrap.lock，O_EXCL 创建，内容 {pid, startedAt}。
import { open, readFile, stat, unlink, utimes } from "node:fs/promises";
import { join } from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code === "EPERM"; }
}

// 返回 { acquired, reused, release }：
// - acquired=true：拿到锁，release() 释放（只删自己 pid 的锁）
// - reused 非 null：等待期间 tryReuse() 给出了就绪结果，没拿锁直接复用
export async function acquireBootstrapLock(dataDir, {
  timeoutMs = 600_000, staleMs = 15 * 60_000, pollMs = 250,
  pid = process.pid, isPidAlive = pidAlive, tryReuse = null, signal = null,
} = {}) {
  const lockPath = join(dataDir, ".bootstrap.lock");
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    if (signal?.aborted) {
      throw Object.assign(new Error("已取消"), { code: "aborted" });
    }
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify({ pid, startedAt: new Date().toISOString() }));
      } finally {
        await handle.close();
      }
      // 持锁期间定期 touch，表明还在推进（陈旧判定看 mtime）。
      const heartbeat = setInterval(() => {
        const now = new Date();
        utimes(lockPath, now, now).catch(() => {});
      }, 60_000);
      heartbeat.unref?.();
      let released = false;
      return {
        acquired: true,
        reused: null,
        lockPath,
        async release() {
          if (released) return;
          released = true;
          clearInterval(heartbeat);
          try {
            const content = JSON.parse(await readFile(lockPath, "utf8"));
            if (content?.pid === pid) await unlink(lockPath);
          } catch { /* 锁已被回收/删除，忽略 */ }
        },
      };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }

    // 锁被别人占着：先看就绪结果能不能直接复用。
    if (tryReuse) {
      const reused = await tryReuse().catch(() => null);
      if (reused) return { acquired: false, reused, lockPath, release: async () => {} };
    }

    // 陈旧回收：pid 已不存在，或内容不可解析且 mtime 超时。
    // pid 还活着时绝不回收（哪怕装得久），避免两个进程同时写。
    let stale = false;
    try {
      const [info, text] = await Promise.all([stat(lockPath), readFile(lockPath, "utf8")]);
      let holderPid = null;
      try { holderPid = JSON.parse(text)?.pid ?? null; } catch { holderPid = null; }
      if (holderPid !== null && holderPid !== pid && !isPidAlive(holderPid)) stale = true;
      else if (holderPid === null && Date.now() - info.mtimeMs > staleMs) stale = true;
      if (stale) {
        // 删前复核 inode，防误删刚被新持有者重建的锁。
        // Windows 上 ino 可能为 0，退化为 mtime+size 双复核。
        const again = await stat(lockPath).catch(() => null);
        const same = again && (info.ino
          ? again.ino === info.ino
          : again.mtimeMs === info.mtimeMs && again.size === info.size);
        if (same) await unlink(lockPath).catch(() => {});
        continue;
      }
    } catch { continue; /* 锁刚被释放，重试创建 */ }

    if (Date.now() >= deadline) {
      const err = new Error("等待另一个 DSH 进程完成首次安装超时（10 分钟），请稍后重试；若确认没有其他 DSH 在装，可删掉数据目录里的 .bootstrap.lock");
      err.code = "env_missing";
      err.retryable = true;
      throw err;
    }
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
}
