import { createServer } from "node:tls";
import { readFile } from "node:fs/promises";
export async function startTLSMailbox(port: number) {
  const key = process.env.OSC_TEST_SMTP_KEY,
    cert = process.env.OSC_TEST_SMTP_CERT;
  if (!key || !cert)
    throw new Error("TLS SMTP test fixture requires its private certificate");
  const messages = new Map<string, string>(),
    sockets = new Set<import("node:tls").TLSSocket>();
  const server = createServer(
    { key: await readFile(key), cert: await readFile(cert) },
    (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {});
      socket.setTimeout(15000, () => socket.destroy());
      let buffer = "",
        recipient = "",
        data = false,
        body = "";
      socket.write("220 localhost ESMTP fixture\r\n");
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        if (buffer.length > 100_000) {
          socket.destroy();
          return;
        }
        for (;;) {
          const i = buffer.indexOf("\r\n");
          if (i < 0) break;
          const line = buffer.slice(0, i);
          buffer = buffer.slice(i + 2);
          if (data) {
            if (line === ".") {
              messages.set(recipient, body);
              body = "";
              data = false;
              socket.write("250 accepted\r\n");
            } else body += line + "\r\n";
            continue;
          }
          if (/^EHLO|^HELO/.test(line))
            socket.write("250-localhost\r\n250 SIZE 100000\r\n");
          else if (line.startsWith("MAIL FROM:")) socket.write("250 ok\r\n");
          else if (line.startsWith("RCPT TO:")) {
            recipient = line.match(/<([^>]+)>/)?.[1] ?? "";
            socket.write("250 ok\r\n");
          } else if (line === "DATA") {
            data = true;
            socket.write("354 send message\r\n");
          } else if (line === "QUIT") {
            socket.end("221 bye\r\n");
          } else socket.write("250 ok\r\n");
        }
      });
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    verificationURL(email: string) {
      const text = (messages.get(email) ?? "")
        .replace(/=\r\n/g, "")
        .replace(/=3D/g, "=");
      return (
        text.match(
          /https?:\/\/[^\s<>]+\/api\/auth\/verify-email\?[^\s<>]+/,
        )?.[0] ?? null
      );
    },
    async stop() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
