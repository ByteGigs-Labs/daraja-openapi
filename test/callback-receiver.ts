import { createServer } from "node:http";

/** A tiny local server that records the callbacks the mock sends. */
export async function callbackReceiver(status = 200) {
  const received: unknown[] = [];
  /** The path each callback was sent to, in the same order as `received`. */
  const paths: string[] = [];
  const waiters: ((body: unknown) => void)[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    received.push(body);
    paths.push(new URL(req.url ?? "/", "http://receiver.local").pathname);
    waiters.shift()?.(body);
    res.writeHead(status).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mpesa/callback`,
    received,
    paths,
    /** A URL on this receiver with its own path, e.g. at("/b2c/result"). */
    at: (path: string) => `http://127.0.0.1:${port}${path}`,
    next: () =>
      new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no callback arrived")), 5000);
        waiters.push((body) => {
          clearTimeout(timer);
          resolve(body);
        });
      }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
