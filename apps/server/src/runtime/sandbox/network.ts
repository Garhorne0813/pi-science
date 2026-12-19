import { lookup, type LookupAddress } from "node:dns";
import {
  createServer as httpServer,
  request as httpRequest,
  type IncomingHttpHeaders,
} from "node:http";
import { BlockList, connect, createServer, isIP, type Socket } from "node:net";
import {
  createResolvedAddressGuard,
  ResolvedAddressDeniedError,
  type ResolvedAddressGuardOptions,
} from "@anthropic-ai/sandbox-runtime/dist/sandbox/resolved-address-guard.js";
import type { NetworkTransport } from "./network-grant-state.js";
import type { SandboxPolicy } from "./policy.js";

const rfc1918 = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"];
const privateIPv4 = new BlockList();
for (const cidr of rfc1918) {
  const [range, prefix] = cidr.split("/");
  privateIPv4.addSubnet(range!, Number(prefix));
}

const normalizeHost = (host: string) => host.toLowerCase().replace(/\.$/, "");
type Network = SandboxPolicy["network"];

function hasLiteralAllow(host: string, port: number, allowed: readonly string[]) {
  return allowed.some((pattern) => {
    const [name, rawPort] = pattern.split(":");
    return name === host && (!rawPort || Number(rawPort) === port);
  });
}

function urlRuleMatches(
  rule: { host: string; port: number; transport: NetworkTransport },
  host: string,
  port: number,
  transport: NetworkTransport,
) {
  return rule.host === normalizeHost(host) && rule.port === port && rule.transport === transport;
}

/** The URL exception applies only to RFC1918 IPv4 answers for the approved
 * endpoint. The second SRT guard still enforces address denies and protects
 * loopback, link-local, metadata and this host's own interfaces. */
export function sandboxAddressGuard(
  network: Network,
  resolver: Pick<ResolvedAddressGuardOptions, "resolve" | "localAddresses"> = {},
  transport: NetworkTransport = "https",
) {
  const urlRules = network.mode === "allowlist" ? (network.urlRules ?? []) : [];
  const deniedDomains =
    network.mode === "allowlist"
      ? [
          ...network.deniedDomains,
          ...urlRules
            .filter((rule) => rule.decision === "deny" && rule.transport === transport)
            .map((rule) => `${rule.host}:${rule.port}`),
        ]
      : [];
  const allowedDomains = network.mode === "allowlist" ? network.allowedDomains : [];
  const base = createResolvedAddressGuard({
    ...resolver,
    allowedDomains,
    deniedDomains,
    deniedResolvedAddresses: rfc1918,
  });
  if (!urlRules.some((rule) => rule.decision === "allow" && rule.transport === transport))
    return base;
  const urlGuard = createResolvedAddressGuard({ ...resolver, deniedDomains });
  const hasUrlAllow = (host: string, port: number) =>
    urlRules.some(
      (rule) => rule.decision === "allow" && urlRuleMatches(rule, host, port, transport),
    );
  const permits = (host: string, address: string, port: number) => {
    if (!hasUrlAllow(host, port)) return base.permits(host, address, port);
    // Legacy IP grants keep their existing behavior. URL-only literals
    // pass the hard address guard even though they skip DNS.
    const literal = normalizeHost(host);
    if (isIP(literal) && !hasLiteralAllow(literal, port, allowedDomains))
      return urlGuard.permits("url-target.invalid", address, port);
    return (
      base.permits(host, address, port) ||
      (isIP(address) === 4 && privateIPv4.check(address) && urlGuard.permits(host, address, port))
    );
  };
  const lookupFor =
    (port: number): ReturnType<typeof base.lookupFor> =>
    (host, options, callback) => {
      if (!hasUrlAllow(host, port)) return base.lookupFor(port)(host, options, callback);
      (resolver.resolve ?? lookup)(host, { ...options, all: true }, (error, addresses) => {
        if (error) return callback(error, []);
        const checked = addresses.filter(({ address }) => permits(host, address, port));
        const first = checked[0];
        if (!first) {
          return callback(
            new ResolvedAddressDeniedError(
              host,
              "no permitted address",
              addresses.map(({ address }) => address),
            ),
            [],
          );
        }
        if (options.all) callback(null, checked);
        else callback(null, first.address, first.family);
      });
    };
  return { permits, lookupFor };
}

/** TLS ClientHello parser. Fragmented records are assembled before parsing;
 * malformed, duplicate and encrypted-only server names are refused. A valid
 * hello without SNI returns an empty string, accepted only for explicit IP targets. */
export function clientHelloServerName(records: Buffer): string | null | undefined {
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < records.length) {
    if (records.length - offset < 5) return undefined;
    if (records[offset] !== 22 || records[offset + 1] !== 3) return null;
    const size = records.readUInt16BE(offset + 3);
    if (size > 18432) return null;
    if (offset + 5 + size > records.length) return undefined;
    chunks.push(records.subarray(offset + 5, offset + 5 + size));
    offset += 5 + size;
    const hello = Buffer.concat(chunks);
    if (hello.length < 4) continue;
    if (hello[0] !== 1) return null;
    const length = hello.readUIntBE(1, 3);
    if (length > 65536) return null;
    if (hello.length < length + 4) continue;
    try {
      const end = length + 4;
      let position = 38;
      position += 1 + hello.readUInt8(position);
      position += 2 + hello.readUInt16BE(position);
      position += 1 + hello.readUInt8(position);
      const extensionEnd = position + 2 + hello.readUInt16BE(position);
      position += 2;
      if (extensionEnd !== end) return null;
      let name: string | null = null;
      while (position < end) {
        const kind = hello.readUInt16BE(position),
          size = hello.readUInt16BE(position + 2);
        position += 4;
        if (position + size > end) return null;
        if (kind === 0xfe0d) return null; // Encrypted ClientHello hides the authority being checked.
        if (kind === 0) {
          if (
            name ||
            size < 5 ||
            hello.readUInt16BE(position) !== size - 2 ||
            hello[position + 2] !== 0 ||
            hello.readUInt16BE(position + 3) !== size - 5
          )
            return null;
          const bytes = hello.subarray(position + 5, position + size);
          if (!/^[a-zA-Z0-9.-]+$/.test(bytes.toString("ascii")) || bytes.some((byte) => byte > 127))
            return null;
          name = bytes.toString("ascii").toLowerCase();
        }
        position += size;
      }
      return name ?? "";
    } catch {
      return null;
    }
  }
  return undefined;
}

export function matchesNetworkDomain(host: string, port: number, pattern: string) {
  const [name = "", rawPort] = pattern.toLowerCase().split(":");
  if (rawPort && Number(rawPort) !== port) return false;
  if (name === "*" || name === host) return true;
  if (name.startsWith("*.")) return host.endsWith(name.slice(1)) && host !== name.slice(2);
  const parts = name.split(".*.");
  if (parts.length !== 2) return false;
  const prefix = `${parts[0]}.`;
  const suffix = `.${parts[1]}`;
  return (
    host.startsWith(prefix) && host.endsWith(suffix) && host.length > prefix.length + suffix.length
  );
}

export function domainAllowed(
  host: string,
  port: number,
  network: Network,
  transport: NetworkTransport = "https",
): boolean {
  if (network.mode !== "allowlist") return false;
  host = normalizeHost(host);
  if (!/^[a-z0-9.-]+$/.test(host) || !host.includes(".")) return false;
  const matches = (pattern: string) => matchesNetworkDomain(host, port, pattern);
  const rules = (network.urlRules ?? []).filter((rule) =>
    urlRuleMatches(rule, host, port, transport),
  );
  if (network.deniedDomains.some(matches) || rules.some((rule) => rule.decision === "deny"))
    return false;
  if (rules.some((rule) => rule.decision === "allow")) return true;
  // Wildcards and legacy HTTPS grants never authorize literal endpoints.
  if (isIP(host)) return hasLiteralAllow(host, port, network.allowedDomains);
  return (
    network.allowedDomains.some(matches) ||
    (transport === "https" && (network.httpsOnlyDomains ?? []).some(matches)) ||
    (transport === "http" && (network.httpOnlyDomains ?? []).some(matches))
  );
}

/** Per-launch proxies: no shared mutable global policy and no host proxy inheritance.
 * SRT exposes only these ports (or their socat bridges) to the workload. */
export async function startSandboxNetwork(
  network: Network,
  source?: () => Promise<Network>,
  approve?: (
    host: string,
    port: number,
    transport: NetworkTransport,
    signal: AbortSignal,
  ) => Promise<boolean>,
  resolver?: Pick<ResolvedAddressGuardOptions, "resolve" | "localAddresses">,
) {
  // Reads precede every new connection. Polling also tears down already-open
  // tunnels on revocation without killing the owning Python/R kernel.
  let refreshing: Promise<void> | undefined;
  let policyValid = true;
  const bindings = new Map<
    Socket,
    { host: string; port: number; transport: NetworkTransport; address?: string }
  >();
  let closed = false;
  const refresh = () => {
    if (!source || closed) return Promise.resolve();
    const next = (refreshing ?? Promise.resolve()).then(async () => {
      try {
        network = await source();
        policyValid = true;
      } catch {
        network = { mode: "none" };
        policyValid = false;
      } // Corrupt/unreadable state never widens access.
      const guards = {
        http: sandboxAddressGuard(network, resolver, "http"),
        https: sandboxAddressGuard(network, resolver, "https"),
      };
      for (const [socket, target] of bindings) {
        if (
          !domainAllowed(target.host, target.port, network, target.transport) ||
          (target.address &&
            !guards[target.transport].permits(target.host, target.address, target.port))
        )
          socket.destroy();
      }
    });
    refreshing = next;
    const clear = () => {
      if (refreshing === next) refreshing = undefined;
    };
    void next.then(clear, clear);
    return next;
  };
  await refresh();
  const timer = source
    ? setInterval(() => {
        if (!refreshing) void refresh();
      }, 200)
    : undefined;
  timer?.unref();
  const addressesFor = async (host: string, port: number, transport: NetworkTransport) => {
    const guard = sandboxAddressGuard(network, resolver, transport);
    const family = isIP(host);
    const addresses = family
      ? [{ address: host, family }]
      : await new Promise<LookupAddress[]>((resolve, reject) => {
          guard.lookupFor(port)(host, { all: true }, (error, result) => {
            if (error) reject(error);
            else resolve(result as LookupAddress[]);
          });
        });
    // DNS can finish after a grant is revoked. Recheck the same numeric
    // addresses against the latest decision before giving them to the socket.
    await refresh();
    if (closed || !domainAllowed(host, port, network, transport)) return [];
    const current = sandboxAddressGuard(network, resolver, transport);
    return addresses.filter(({ address }) => current.permits(host, address, port));
  };
  const sockets = new Set<Socket>();
  const watch = (socket: Socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      sockets.delete(socket);
      bindings.delete(socket);
    });
    socket.setTimeout(120_000, () => socket.destroy());
  };
  const authorizeConnectedPeer = async (
    socket: Socket,
    client: Socket,
    host: string,
    port: number,
    transport: NetworkTransport,
  ) => {
    const connected = await new Promise<boolean>((resolve) => {
      socket.once("connect", () => resolve(true));
      socket.once("close", () => resolve(false));
    });
    const address = socket.remoteAddress;
    if (!connected || !address || closed || socket.destroyed || client.destroyed) return false;

    // Register the actual peer before refreshing. Both HTTP and tunnels
    // must wait for the latest decision before handing any data to the socket.
    bindings.set(socket, { host, port, transport, address });
    await refresh();
    return (
      !closed &&
      !socket.destroyed &&
      !client.destroyed &&
      domainAllowed(host, port, network, transport) &&
      sandboxAddressGuard(network, resolver, transport).permits(host, address, port)
    );
  };
  const authorize = async (
    client: Socket,
    host: string,
    port: number,
    transport: NetworkTransport,
  ) => {
    await refresh();
    if (
      closed ||
      client.destroyed ||
      !policyValid ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    )
      return false;
    if (domainAllowed(host, port, network, transport)) return true;
    // Check policy denials and transport before asking for a new grant.
    const shared = network.mode === "allowlist" && network.preset === "shared-analysis";
    const publicTls = transport === "https" && (port === 443 || (shared && port === 8443));
    if (
      !approve ||
      !/^[a-zA-Z0-9.-]+$/.test(host) ||
      !host.includes(".") ||
      (!publicTls && !isIP(host)) ||
      (shared && !!isIP(host))
    )
      return false;
    if (
      network.mode === "allowlist" &&
      !domainAllowed(
        host,
        port,
        { ...network, allowedDomains: [`${host}:${port}`], httpsOnlyDomains: [] },
        transport,
      )
    )
      return false;
    const controller = new AbortController();
    const onClose = () => controller.abort();
    client.once("close", onClose);
    client.once("end", onClose);
    try {
      const granted = await approve(
        normalizeHost(host),
        port,
        transport,
        AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]),
      );
      await refresh();
      return (
        granted &&
        !closed &&
        !client.destroyed &&
        policyValid &&
        domainAllowed(host, port, network, transport)
      );
    } catch {
      return false;
    } finally {
      client.off("close", onClose);
      client.off("end", onClose);
    }
  };
  const tunnel = (
    client: Socket,
    host: string,
    port: number,
    initial: Buffer = Buffer.alloc(0),
  ) => {
    let buffered: Buffer = initial;
    client.setTimeout(10_000, () => client.destroy());
    const received = async (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length > 128 * 1024) {
        client.destroy();
        return;
      }
      const sni = clientHelloServerName(buffered);
      if (sni === undefined) return;
      client.off("data", onData);
      client.pause();
      if (!(isIP(host) && sni === "") && sni !== normalizeHost(host)) {
        client.destroy();
        return;
      }
      const [destination] = await addressesFor(host, port, "https").catch(() => []);
      if (client.destroyed || !destination) {
        client.destroy();
        return;
      }
      const upstream = connect({ host: destination.address, port });
      watch(upstream);
      upstream.once("error", () => client.destroy());
      upstream.once("close", () => client.destroy());
      client.once("close", () => upstream.destroy());
      if (!(await authorizeConnectedPeer(upstream, client, host, port, "https"))) {
        upstream.destroy();
        return;
      }
      // This is a destination-bounded TCP tunnel after ClientHello inspection.
      // The proxy does not terminate TLS or verify the subsequent handshake.
      client.setTimeout(120_000);
      upstream.write(buffered);
      upstream.pipe(client);
      client.pipe(upstream);
      client.resume();
    };
    const onData = (chunk: Buffer) => {
      void received(chunk).catch(() => client.destroy());
    };
    client.on("data", onData);
    if (initial.length) {
      buffered = Buffer.alloc(0);
      onData(initial);
    }
  };
  const http = httpServer(async (req, res) => {
    let upstreamSocket: Socket | undefined;
    try {
      await refresh();
      if (closed || req.socket.destroyed) return;
      const url = new URL(req.url ?? "");
      const port = Number(url.port || 80);
      if (
        url.protocol !== "http:" ||
        url.username ||
        url.password ||
        !(await authorize(req.socket, url.hostname, port, "http"))
      ) {
        res.writeHead(403).end("Blocked by sandbox network policy");
        return;
      }
      const host = url.hostname;
      bindings.set(req.socket, { host, port, transport: "http" });
      const addresses = await addressesFor(host, port, "http").catch(() => []);
      if (req.socket.destroyed) return;
      if (!addresses.length) {
        res.writeHead(502).end("Sandbox upstream connection failed");
        return;
      }
      const socket = connect({
        host,
        port,
        // Keep fallback across checked addresses without resolving the host again.
        lookup: (_hostname, options, callback) => {
          if (options.all) callback(null, addresses);
          else callback(null, addresses[0]!.address, addresses[0]!.family);
        },
      });
      upstreamSocket = socket;
      watch(socket);
      socket.setTimeout(30_000);
      res.once("close", () => socket.destroy());
      if (!(await authorizeConnectedPeer(socket, req.socket, host, port, "http"))) {
        socket.destroy();
        if (!res.destroyed) res.writeHead(502).end("Sandbox upstream connection failed");
        return;
      }
      const headers: IncomingHttpHeaders = { ...req.headers, host: url.host };
      for (const key of Object.keys(headers))
        if (
          /^(?:connection|proxy-.*|forwarded|x-forwarded-.*|x-host|x-original-host|upgrade|http2-settings|te|keep-alive|trailer)$/i.test(
            key,
          )
        )
          delete headers[key];
      const upstream = httpRequest(
        {
          hostname: host,
          port,
          createConnection: () => socket,
          method: req.method,
          path: url.pathname + url.search,
          headers,
        },
        (response) => {
          res.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(res);
        },
      );
      socket.once("close", () => {
        if (!res.writableEnded) res.destroy();
      });
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502).end("Sandbox upstream connection failed");
        else res.destroy();
      });
      req.pipe(upstream);
    } catch {
      upstreamSocket?.destroy();
      if (!res.destroyed) res.writeHead(400).end("Invalid proxy request");
    }
  });
  http.on("connection", watch);
  http.on("connect", async (req, rawClient, head) => {
    const client = rawClient as Socket;
    await refresh();
    if (closed || client.destroyed) return;
    const match = /^([a-zA-Z0-9.-]+):(\d+)$/.exec(req.url ?? "");
    if (!match || !(await authorize(client, match[1]!, Number(match[2]), "https"))) {
      client.end(
        "HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nBlocked by sandbox network policy",
      );
      return;
    }
    bindings.set(client, { host: match[1]!, port: Number(match[2]), transport: "https" });
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    tunnel(client, match[1]!, Number(match[2]), head);
  });
  const socks = createServer((client) => {
    watch(client);
    let buffer: Buffer = Buffer.alloc(0),
      greeted = false;
    let processing = false;
    const received = async (chunk: Buffer) => {
      if (processing) {
        client.destroy();
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 4096) {
        client.destroy();
        return;
      }
      if (!greeted) {
        if (buffer.length < 2) return;
        const size = 2 + buffer[1]!;
        if (buffer.length < size) return;
        if (buffer[0] !== 5 || !buffer.subarray(2, size).includes(0)) {
          client.end(Buffer.from([5, 255]));
          return;
        }
        client.write(Buffer.from([5, 0]));
        buffer = buffer.subarray(size);
        greeted = true;
      }
      if (buffer.length < 5) return;
      if (buffer[0] !== 5 || buffer[1] !== 1 || buffer[2] !== 0 || ![1, 3].includes(buffer[3]!)) {
        client.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]));
        return;
      }
      const size = buffer[3] === 1 ? 8 : 5 + buffer[4]!;
      if (buffer.length < size + 2) return;
      processing = true;
      client.pause();
      await refresh();
      if (client.destroyed) return;
      const host =
          buffer[3] === 1
            ? [...buffer.subarray(4, 8)].join(".")
            : buffer.subarray(5, size).toString("ascii"),
        port = buffer.readUInt16BE(size);
      if (!(await authorize(client, host, port, "https"))) {
        client.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]));
        return;
      }
      bindings.set(client, { host, port, transport: "https" });
      client.off("data", received);
      client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
      tunnel(client, host, port, buffer.subarray(size + 2));
      client.resume();
    };
    client.on("data", received);
  });
  http.maxConnections = socks.maxConnections = 256;
  const listen = (server: typeof http | typeof socks) =>
    new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
    });
  const close = async () => {
    closed = true;
    if (timer) clearInterval(timer);
    await refreshing;
    for (const socket of sockets) socket.destroy();
    await Promise.all(
      [http, socks].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
  };
  try {
    const httpPort = await listen(http),
      socksPort = await listen(socks);
    return { httpPort, socksPort, close };
  } catch (error) {
    await close();
    throw error;
  }
}
