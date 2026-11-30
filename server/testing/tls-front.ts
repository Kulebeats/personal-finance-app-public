/**
 * The production runtime's TLS front: the one trusted proxy hop a deploy puts
 * before the app (TRUST_PROXY=1). It owns the manifest's https origin, ends
 * TLS with the job's generated certificate, and forwards plain HTTP to the app
 * on its loopback port with X-Forwarded-Proto: https, so the app decides
 * secure cookies, HSTS and redirects exactly as it does behind the real proxy.
 *
 * X-Forwarded-For: the specs give each browser context its own client address
 * in that header (e2e/utils/production-profile.ts). The front passes it on as
 * the address it saw, standing in for a proxy that writes the client's
 * address; with no header it writes the socket's. That keeps per-address
 * limits testable from one loopback browser. It does not prove what the
 * deploy's own proxy writes there.
 */
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { TlsFiles } from "./production-profile";

const BAD_GATEWAY = 502;

/**
 * A free port on the loopback host, for the app behind the front. The app's
 * env validation requires PORT in 1-65535, so the port is chosen here rather
 * than by listen(0). The port is released before the app binds it; a clash
 * in that gap fails the boot loudly (EADDRINUSE), never silently.
 */
export function freeLoopbackPort(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen({ host, port: 0 }, () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

export interface TlsFrontOptions {
  /** The manifest origin's loopback host and port. */
  host: string;
  port: number;
  /** The address and port returned by the app's listening socket. */
  appHost: string;
  appPort: number;
  tls: Pick<TlsFiles, "certFile" | "keyFile">;
}

function forwardedFor(req: http.IncomingMessage): string {
  const header = req.headers["x-forwarded-for"];
  const given = (Array.isArray(header) ? header.join(",") : header ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  return given.at(-1) ?? req.socket.remoteAddress ?? "";
}

function forward(options: TlsFrontOptions, req: http.IncomingMessage, res: http.ServerResponse): void {
  const headers = { ...req.headers, "x-forwarded-proto": "https", "x-forwarded-for": forwardedFor(req) };
  const upstream = http.request({ host: options.appHost, port: options.appPort, method: req.method, path: req.url, headers },
    (response) => {
      res.writeHead(response.statusCode ?? BAD_GATEWAY, response.statusMessage, response.headers);
      response.pipe(res);
    });
  upstream.on("error", (error) => {
    console.error("TLS FRONT UPSTREAM ERROR", error.message);
    if (!res.headersSent) res.writeHead(BAD_GATEWAY);
    res.end();
  });
  req.pipe(upstream);
}

/** Starts the front; resolves once it is listening on the manifest origin. */
export function startTlsFront(options: TlsFrontOptions): Promise<https.Server> {
  const server = https.createServer(
    { cert: fs.readFileSync(options.tls.certFile), key: fs.readFileSync(options.tls.keyFile) },
    (req, res) => forward(options, req, res),
  );
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => resolve(server));
  });
}
