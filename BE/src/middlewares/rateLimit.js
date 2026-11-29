// Security sprint — giới hạn tần suất (fixed window) dùng chung Redis giữa các instance backend.
// Redis lỗi -> đếm tạm trong bộ nhớ của tiến trình (vẫn chặn được dò/spam trên 1 instance),
// không chặn toàn bộ người dùng chỉ vì Redis trục trặc.
const redis = require("../config/redis");

const memoryCounters = new Map();

function memoryIncrement(key, windowSeconds) {
  const now = Date.now();
  const entry = memoryCounters.get(key);
  if (!entry || entry.resetAt <= now) {
    const fresh = { count: 1, resetAt: now + windowSeconds * 1000 };
    memoryCounters.set(key, fresh);
    // Dọn dần để Map không phình vô hạn.
    if (memoryCounters.size > 50_000) {
      for (const [k, v] of memoryCounters) if (v.resetAt <= now) memoryCounters.delete(k);
    }
    return { count: 1, ttl: windowSeconds };
  }
  entry.count += 1;
  return { count: entry.count, ttl: Math.ceil((entry.resetAt - now) / 1000) };
}

async function increment(key, windowSeconds) {
  try {
    const [[, count], [, ttl]] = await redis
      .multi()
      .incr(key)
      .expire(key, windowSeconds, "NX")
      .ttl(key)
      .exec()
      .then((rows) => [rows[0], rows[2]]);
    return { count: Number(count), ttl: Number(ttl) > 0 ? Number(ttl) : windowSeconds };
  } catch {
    return memoryIncrement(key, windowSeconds);
  }
}

const MESSAGE = "Bạn thao tác quá nhanh. Vui lòng thử lại sau ít phút.";

/**
 * @param {{ name: string, windowSeconds: number, max: number,
 *           key?: (req: import("express").Request) => string | null, message?: string }} options
 *   key: định danh người gọi (mặc định IP). Trả null = bỏ qua giới hạn cho request này.
 */
function rateLimit({ name, windowSeconds, max, key = (req) => req.ip, message = MESSAGE }) {
  return async (req, res, next) => {
    try {
      const id = key(req);
      if (id === null || id === undefined) return next();
      const { count, ttl } = await increment(`rl:${name}:${id}`, windowSeconds);
      res.setHeader("RateLimit-Limit", String(max));
      res.setHeader("RateLimit-Remaining", String(Math.max(0, max - count)));
      if (count > max) {
        res.setHeader("Retry-After", String(ttl));
        return res.status(429).json({ error: "RATE_LIMITED", message, retry_after_seconds: ttl });
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}

/**
 * Giới hạn số việc NẶNG chạy đồng thời trong 1 tiến trình (VD dò mặt selfie bằng ONNX — vài
 * trăm ms CPU mỗi lượt). Quá hàng chờ -> 503 để client thử lại, thay vì làm treo cả server.
 */
function concurrencyLimit({ max, maxQueue, code = "SERVER_BUSY", message = "Máy chủ đang bận, vui lòng thử lại sau giây lát." }) {
  let active = 0;
  const waiting = [];
  const release = () => {
    active -= 1;
    const nextWaiter = waiting.shift();
    if (nextWaiter) {
      active += 1;
      nextWaiter();
    }
  };
  return (req, res, next) => {
    let released = false;
    const done = () => {
      if (released) return;
      released = true;
      release();
    };
    const start = () => {
      res.on("finish", done);
      res.on("close", done);
      next();
    };
    if (active < max) {
      active += 1;
      return start();
    }
    if (waiting.length >= maxQueue) {
      res.setHeader("Retry-After", "5");
      return res.status(503).json({ error: code, message });
    }
    waiting.push(start);
  };
}

/** Định danh khách trên Client Portal: album + SĐT trong phiên (fallback IP). */
function clientKey(req) {
  return req.client?.clientPhone ? `${req.params.albumId}:${req.client.clientPhone}` : req.ip;
}

function photographerKey(req) {
  return req.photographer?.photographerId ?? req.ip;
}

module.exports = { rateLimit, concurrencyLimit, clientKey, photographerKey };
