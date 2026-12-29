import { lookup } from "node:dns";
import { BlockList, isIP } from "node:net";
import { Agent } from "undici";
import { isPrivateOrReservedAddress, parseOutboundHttpUrl } from "../security/outbound-security.js";

const nonPublicRanges = new BlockList();
nonPublicRanges.addSubnet("100.64.0.0", 10); // Carrier-grade NAT.
nonPublicRanges.addSubnet("192.0.0.0", 24);
nonPublicRanges.addSubnet("192.0.2.0", 24);
nonPublicRanges.addSubnet("198.18.0.0", 15);
nonPublicRanges.addSubnet("198.51.100.0", 24);
nonPublicRanges.addSubnet("203.0.113.0", 24);
nonPublicRanges.addSubnet("2001::", 23, "ipv6"); // Protocol assignments, including Teredo.
nonPublicRanges.addSubnet("2001:db8::", 32, "ipv6");
nonPublicRanges.addSubnet("2002::", 16, "ipv6"); // 6to4.
nonPublicRanges.addSubnet("3fff::", 20, "ipv6");

function isBlocked(address: string): boolean {
  if (isIP(address) === 6) {
    // Accept only global unicast IPv6. This excludes local, mapped and NAT64 addresses.
    return !/^[23]/.test(address) || nonPublicRanges.check(address, "ipv6");
  }
  return isPrivateOrReservedAddress(address) || nonPublicRanges.check(address);
}

const publicDispatcher = new Agent({
  connect: {
    lookup(hostname, options, callback) {
      // Use only the verified DNS answers for the connection, including when
      // Node tries multiple addresses. A separate preflight cannot guarantee that.
      lookup(
        hostname,
        { all: true, family: options.family, hints: options.hints },
        (error, addresses) => {
          if (error) return callback(error, "", 0);
          if (!addresses.length || addresses.some(({ address }) => isBlocked(address))) {
            return callback(new Error("Web fetch requires a public destination address"), "", 0);
          }
          const first = addresses[0]!;
          if (options.all) return callback(null, addresses);
          callback(null, first.address, first.family);
        },
      );
    },
  },
});

export const publicWebFetch: typeof fetch = async (input, init) => {
  const url = parseOutboundHttpUrl(input instanceof Request ? input.url : String(input));
  const hostname = url.hostname
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/\.$/, "");
  // IP literals are connected directly and do not invoke the socket lookup.
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    (isIP(hostname) && isBlocked(hostname))
  ) {
    throw new Error("Web fetch requires a public destination address");
  }
  const request = { ...init, redirect: "manual" as const, dispatcher: publicDispatcher };
  return fetch(url, request);
};
