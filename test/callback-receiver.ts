import { createServer } from "node:http";

/** A tiny local server that records the callbacks the mock sends. */
export async function callbackReceiver(status = 200) {
  const received: unknown[] = [];
  const waiters: ((body: unknown) => void)[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    received.push(body);
    waiters.shift()?.(body);
    res.writeHead(status).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mpesa/callback`,
    received,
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
